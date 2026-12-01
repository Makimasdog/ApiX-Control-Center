/**
 * 受控委托（A2）- 让运行中的员工通过 MCP 桥异步发起一次本项目内的子任务，并取回句柄。
 *
 * 边界：
 *   1. 身份只来自运行令牌：调用方是「正在运行的那次 run」，不能指定 projectId/agentId；
 *   2. 只复用已确认执行合同：子任务走既有「协调会话 → 需求澄清 → 计划 → 审批/派发」链路，
 *      不新建调度、不代批审批、不放宽权限或预算准入；
 *   3. 委托深度默认 1：父 run 深度 0，子运行深度 1；超过上限直接拒绝；
 *   4. 只允许同项目、已授权员工与完全授权；只读、重复派发、幂等冲突都回结构化错误；
 *   5. 派发立即返回句柄，计划生成在后台进行；失败写回委托记录，不把未完成记成完成。
 */
import {randomUUID} from 'node:crypto';
import type {Store} from './contracts.js';

export type DelegationStatus = 'preparing' | 'awaiting_approval' | 'running' | 'blocked' | 'completed' | 'failed' | 'cancelled';

export interface DelegationActor {project_id: string; agent_id: string; run_id: string; task_id: string}
interface DelegationDeps {
  store: Store;
  /** coordinator.assertExecution：父任务仍在有效需求/授权/强化策略下 */
  assertExecution(task: unknown): void;
  sessionDetails(id: string): any;
  createSession(input: Record<string, unknown>): any;
  answerSession(id: string, input: Record<string, unknown>): any;
  confirmSession(id: string, input: Record<string, unknown>): Promise<any>;
  /** 计划生成失败时清理无归属的草稿会话；缺省时保留草稿，不阻断错误返回。 */
  discardSession?(id: string): void;
  permissions: {get(projectId: string, subject?: string): {mode: string; version: number}; decision(projectId: string, employeeId: string): 'allow' | 'ask' | 'deny'};
  workflow(projectId: string): {enabled: boolean; version: number; employeeIds: string[]};
  autonomy(projectId: string): {enabled: boolean; checks: unknown[]};
  employees(): {id: string; enabled: number; runtime: string; name?: string}[];
  record(projectId: string, kind: string, actor: string, payload: Record<string, unknown>): void;
  maxDepth: number;
}

const HANDLE_PREFIX = 'delegation:';
const IDEMPOTENCY = /^[A-Za-z0-9:_-]{8,200}$/;
const ACTIVE = "('preparing','awaiting_approval','running')";
const REPORT_STATUSES = new Set(['progress', 'blocked', 'completed', 'failed']);

/** 结构化拒绝：控制面包装成 ToolError，交给 HTTP 层映射状态码，不进入业务状态。 */
export class DelegationError extends Error {
  constructor(public code: string, message: string, public status = 409, public details: unknown = {}) { super(message); this.name = 'DelegationError'; }
}

function text(value: unknown, max: number, name: string) {
  const result = typeof value === 'string' ? value.trim() : '';
  if (!result) throw new DelegationError('INVALID_ARGUMENTS', `委托需要有效${name}`, 400);
  if (result.length > max) throw new DelegationError('INVALID_ARGUMENTS', `${name}超过 ${max} 字符`, 400);
  return result;
}

/** 写入范围与调度画像同一套规则：项目内相对路径，不允许通配符。 */
function writePaths(value: unknown) {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value) || value.length > 30) throw new DelegationError('INVALID_ARGUMENTS', '写入范围应为最多 30 项的字符串数组', 400);
  return value.map(item => {
    if (typeof item !== 'string' || !item.trim()) throw new DelegationError('INVALID_ARGUMENTS', '写入范围必须是非空字符串', 400);
    const path = item.trim();
    if (path.startsWith('/') || path.includes('\\') || /[*?[\]{}]/.test(path) || path.split('/').some(part => part === '..' || part === '.' || !part) || /^[a-z]:/i.test(path))
      throw new DelegationError('INVALID_ARGUMENTS', '写入范围应为项目内相对路径，不支持通配符：' + path, 400);
    return path;
  });
}

export type Delegations = ReturnType<typeof createDelegations>;

export function createDelegations(deps: DelegationDeps) {
  const {db, row, rows, now} = deps.store;
  const background = new Set<Promise<unknown>>();

  const handleOf = (id: string) => HANDLE_PREFIX + id;

  /**
   * 一个计划在委托链里的深度：由「该计划作为子计划」的委托记录决定，未登记即 0。
   *
   * 子任务可能在 confirmSession 返回 child_plan_id 之前就被自动派发并启动。
   * 那时记录里只有 confirm 前就写好的 child_session_id，所以必须同时按会话关联：
   * 计划的 session 由 coordination_plan_briefs 给出；child_plan_id 命中作为兼容保留。
   */
  function depthOf(planId: string | null) {
    if (!planId) return 0;
    const depth = row<{depth: number | null}>(
      `SELECT MAX(d.depth) AS depth FROM agent_delegations d
       WHERE d.child_plan_id=? OR d.child_session_id IN (SELECT session_id FROM coordination_plan_briefs WHERE plan_id=?)`,
      planId, planId)?.depth;
    return Number(depth ?? 0);
  }

  /** 当前任务所在计划的委托深度（供 launch 决定是否继续注入委托能力）。 */
  function taskDepth(taskId: string) {
    return depthOf(row<{plan_id: string | null}>('SELECT plan_id FROM tasks WHERE id=?', taskId)?.plan_id ?? null);
  }

  /** 委托的前置授权：与 delegate 的准入一致，用于决定是否给员工挂 MCP 工具。 */
  function canDelegate(projectId: string) {
    if (deps.permissions.get(projectId).mode !== 'full_access') return false;
    const workflow = deps.workflow(projectId), autonomy = deps.autonomy(projectId);
    return workflow.enabled && workflow.employeeIds.length > 0 && autonomy.enabled && autonomy.checks.length > 0;
  }

  function load(idOrHandle: string) {
    const id = idOrHandle.startsWith(HANDLE_PREFIX) ? idOrHandle.slice(HANDLE_PREFIX.length) : idOrHandle;
    if (!/^[0-9a-f-]{36}$/i.test(id)) throw new DelegationError('INVALID_ARGUMENTS', '委托句柄无效', 400);
    return row<any>('SELECT * FROM agent_delegations WHERE id=?', id);
  }

  /** 读/汇报只允许发起它的那次运行，跨运行或跨项目一律拒绝。 */
  function owned(actor: DelegationActor, idOrHandle: string) {
    const record = load(idOrHandle);
    if (!record || record.project_id !== actor.project_id || record.parent_run_id !== actor.run_id)
      throw new DelegationError('DELEGATION_FORBIDDEN', '只能查询或汇报本运行发起的委托', 403);
    return record;
  }

  /** 委托的真实状态：以子协调会话为准；会话已结束就同步回记录，避免永远停在 running。 */
  function effectiveStatus(record: any): DelegationStatus {
    if (!record.child_session_id) return record.status;
    let session: any;
    try { session = deps.sessionDetails(record.child_session_id); } catch { return record.status; }
    let state: DelegationStatus = record.status;
    if (session.autonomy?.state === 'attention') state = 'blocked';
    else if (session.status === 'completed') state = 'completed';
    else if (session.status === 'cancelled') state = 'cancelled';
    else if (['running', 'plan_review', 'attention', 'awaiting_acceptance', 'planning'].includes(session.status)) state = record.child_plan_id ? 'running' : 'preparing';
    if (state !== record.status) db.prepare('UPDATE agent_delegations SET status=?,updated_at=? WHERE id=?').run(state, now(), record.id);
    return state;
  }

  function recordSummary(record: any) {
    const tasks: {id: string; status: string; employeeId: string | null; result: string}[] = record.child_plan_id ? rows<any>(
      'SELECT t.id,t.status,t.employee_id AS employeeId,t.result FROM tasks t WHERE t.plan_id=? ORDER BY t.rowid',
      record.child_plan_id).map(task => ({id: task.id, status: task.status, employeeId: task.employeeId ?? null, result: String(task.result ?? '').slice(0, 2000)})) : [];
    return {delegationId: record.id, handle: handleOf(record.id), status: record.status, depth: record.depth,
      childSessionId: record.child_session_id ?? null, planId: record.child_plan_id ?? null,
      targetEmployeeId: record.target_employee_id, task: record.task, note: record.note ?? null,
      error: record.error ?? null, tasks, updatedAt: record.updated_at};
  }

  function assertParent(actor: DelegationActor) {
    const task = row<any>('SELECT * FROM tasks WHERE id=? AND project_id=?', actor.task_id, actor.project_id);
    if (!task) throw new DelegationError('DELEGATION_FORBIDDEN', '父任务不存在或不属于当前项目', 403);
    if (!task.plan_id) throw new DelegationError('DELEGATION_FORBIDDEN', '只有已确认计划中的运行可以发起委托', 409);
    try { deps.assertExecution(task); }
    catch (error) { throw new DelegationError('DELEGATION_FORBIDDEN', (error as Error).message, 409); }
    return task;
  }

  /** 计划生成是后台的：等待既有 confirmSession 完成，成功与失败都写回委托记录。 */
  async function plan(delegationId: string, childSessionId: string, workflowVersion: number) {
    try {
      const child = await deps.confirmSession(childSessionId, {revision: deps.sessionDetails(childSessionId).revision, workflowVersion});
      const status: DelegationStatus = child.status === 'running' ? 'running' : 'awaiting_approval';
      db.prepare('UPDATE agent_delegations SET child_plan_id=?,status=?,updated_at=? WHERE id=?').run(child.plan_id ?? null, status, now(), delegationId);
      const record = row<any>('SELECT * FROM agent_delegations WHERE id=?', delegationId);
      deps.record(record.project_id, 'delegation.planned', record.target_employee_id, {delegationId, childSessionId, planId: child.plan_id ?? null, status});
    } catch (error) {
      const message = String((error as Error)?.message ?? error).slice(0, 600);
      db.prepare("UPDATE agent_delegations SET status='failed',error=?,updated_at=? WHERE id=?").run(message, now(), delegationId);
      deps.record(row<{project_id: string}>(`SELECT project_id FROM agent_delegations WHERE id=?`, delegationId)?.project_id ?? 'apix', 'delegation.failed', 'apix', {delegationId, error: message});
    }
  }

  /**
   * delegate - 父 run 发起一次受控委托。
   * 同步段完成全部校验、幂等与占位登记，并立刻返回句柄；计划生成进入后台。
   */
  function delegate(actor: DelegationActor, input: Record<string, unknown>) {
    const task = text(input.task, 10000, '任务内容');
    const employeeId = text(input.employeeId ?? input.agent, 100, '目标员工');
    const idempotencyKey = typeof input.idempotencyKey === 'string' ? input.idempotencyKey.trim() : '';
    if (!IDEMPOTENCY.test(idempotencyKey)) throw new DelegationError('INVALID_ARGUMENTS', '委托需要 8–200 位字母数字/冒号/下划线/短横线的幂等键', 400);
    const paths = writePaths(input.writePaths);
    const parent = assertParent(actor);
    const depth = depthOf(parent.plan_id) + 1;
    if (depth > deps.maxDepth) throw new DelegationError('DELEGATION_DEPTH', `委托深度已达上限（${deps.maxDepth}），不允许继续委托`, 409, {depth, maxDepth: deps.maxDepth});

    const employee = deps.employees().find(item => item.id === employeeId && item.enabled);
    if (!employee) throw new DelegationError('DELEGATION_FORBIDDEN', '目标员工不存在、已停用或不在本项目', 403);
    if (deps.permissions.decision(actor.project_id, employeeId) !== 'allow')
      throw new DelegationError('DELEGATION_FORBIDDEN', '目标员工或管理者不是完全授权，不能接受委托', 403);
    const workflow = deps.workflow(actor.project_id);
    if (!workflow.enabled || !workflow.employeeIds.includes(employeeId))
      throw new DelegationError('DELEGATION_FORBIDDEN', '目标员工不在本项目已授权的协作员工中', 403);
    const autonomy = deps.autonomy(actor.project_id);
    if (!autonomy.enabled || !autonomy.checks.length)
      throw new DelegationError('DELEGATION_FORBIDDEN', '委托需要项目已开启自主交付并配置验收命令；不能自动提升权限或虚构检查', 409);

    const managerVersion = deps.permissions.get(actor.project_id).version;
    const employeeVersion = deps.permissions.get(actor.project_id, employeeId).version;
    const digest = JSON.stringify({task, employeeId, paths});
    let delegationId: string;
    let duplicate = false;
    db.exec('SAVEPOINT delegation_create');
    try {
      const prior = row<any>('SELECT * FROM agent_delegations WHERE project_id=? AND parent_run_id=? AND idempotency_key=?', actor.project_id, actor.run_id, idempotencyKey);
      if (prior) {
        if (prior.request_digest !== digest) throw new DelegationError('IDEMPOTENCY_CONFLICT', '相同幂等键已用于不同的委托内容', 409);
        delegationId = prior.id; duplicate = true;
      } else {
        const active = row<any>(`SELECT id FROM agent_delegations WHERE project_id=? AND parent_run_id=? AND status IN ${ACTIVE}`, actor.project_id, actor.run_id);
        if (active) throw new DelegationError('DELEGATION_EXISTS', '本运行已有未完成的委托，请先查询结果再继续', 409, {delegationId: active.id});
        delegationId = randomUUID();
        db.prepare('INSERT INTO agent_delegations(id,project_id,parent_run_id,parent_task_id,parent_plan_id,depth,target_employee_id,task,write_paths_json,idempotency_key,request_digest,status,manager_version,employee_version,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)')
          .run(delegationId, actor.project_id, actor.run_id, actor.task_id, parent.plan_id, depth, employeeId, task, JSON.stringify(paths), idempotencyKey, digest, 'preparing', managerVersion, employeeVersion, now(), now());
      }
      db.exec('RELEASE delegation_create');
    } catch (error) { db.exec('ROLLBACK TO delegation_create'); db.exec('RELEASE delegation_create'); throw error; }
    if (duplicate) return {...recordSummary(row<any>('SELECT * FROM agent_delegations WHERE id=?', delegationId)), duplicate: true};

    deps.record(actor.project_id, 'delegation.created', actor.agent_id, {delegationId, parentRunId: actor.run_id, targetEmployeeId: employeeId, depth});
    const requirements = {
      scope: typeof input.scope === 'string' && input.scope.trim() ? input.scope.trim().slice(0, 4000) : `仅处理委托任务：${task}`,
      constraints: typeof input.constraints === 'string' && input.constraints.trim() ? input.constraints.trim().slice(0, 4000) : `遵守项目现有权限、审批、预算与隔离；不扩大范围，不自行授权。${paths.length ? '写入范围（说明，非强制）：' + paths.join('、') : ''}`,
      deliverable: typeof input.deliverable === 'string' && input.deliverable.trim() ? input.deliverable.trim().slice(0, 4000) : '与任务一致的可检查成果和验证证据',
      acceptance: typeof input.acceptance === 'string' && input.acceptance.trim() ? input.acceptance.trim().slice(0, 4000) : '执行与任务相符的检查并保留证据，由宿主按既有冻结验收',
    };
    let child: any;
    try {
      child = deps.createSession({projectId: actor.project_id, goal: task});
      for (const field of ['scope', 'constraints', 'deliverable', 'acceptance'] as const)
        child = deps.answerSession(child.id, {revision: child.revision, field, value: requirements[field]});
    } catch (error) {
      const message = String((error as Error)?.message ?? error).slice(0, 600);
      db.prepare("UPDATE agent_delegations SET status='failed',error=?,updated_at=? WHERE id=?").run(message, now(), delegationId);
      // 需求填写失败会留下一个无从属的草稿会话；尽量清掉，清不掉也不阻断错误返回。
      if (child?.id) { try { deps.discardSession?.(child.id); } catch { /* 草稿会话保留可人工查看，不掩盖主错误 */ } }
      throw new DelegationError('DELEGATION_PLANNING_FAILED', message, 409, {delegationId});
    }
    db.prepare('UPDATE agent_delegations SET child_session_id=?,updated_at=? WHERE id=?').run(child.id, now(), delegationId);
    const pending = plan(delegationId, child.id, workflow.version);
    background.add(pending);
    void pending.finally(() => background.delete(pending));
    return recordSummary(row<any>('SELECT * FROM agent_delegations WHERE id=?', delegationId));
  }

  /** status - 从同一边界读取委托与子流程当前状态；子流程以协调会话的真实派生状态为准。 */
  function status(actor: DelegationActor, input: Record<string, unknown>) {
    const record = owned(actor, text(input.handle ?? input.delegationId, 100, '委托句柄'));
    const result = recordSummary(record);
    if (!record.child_session_id) return result;
    let session: any;
    try { session = deps.sessionDetails(record.child_session_id); } catch { return result; }
    const tasks = (session.tasks ?? []).map((task: any) => ({id: task.id, status: task.status, employeeId: task.employee_id ?? null, result: String(task.result ?? '').slice(0, 2000)}));
    return {...result, status: effectiveStatus(record), derivedStatus: session.derivedStatus ?? null, planVersion: session.planVersion ?? null,
      autonomy: session.autonomy ? {state: session.autonomy.state, reason: session.autonomy.reason ?? null} : null, tasks};
  }

  /** report - 父 run 对委托留下有界说明；只记事实，不改子任务结果或授权。 */
  function report(actor: DelegationActor, input: Record<string, unknown>) {
    const record = owned(actor, text(input.handle ?? input.delegationId, 100, '委托句柄'));
    const note = typeof input.note === 'string' ? input.note.trim() : '';
    if (!note) throw new DelegationError('INVALID_ARGUMENTS', '汇报需要说明内容', 400);
    if (note.length > 4000) throw new DelegationError('INVALID_ARGUMENTS', '汇报说明超过 4000 字符', 400);
    const state = input.status === undefined ? null : String(input.status);
    if (state !== null && !REPORT_STATUSES.has(state)) throw new DelegationError('INVALID_ARGUMENTS', '汇报状态无效', 400);
    db.prepare('UPDATE agent_delegations SET note=?,updated_at=? WHERE id=?').run(note, now(), record.id);
    deps.record(actor.project_id, 'delegation.reported', actor.agent_id, {delegationId: record.id, status: state, note: note.slice(0, 500)});
    return status(actor, {handle: handleOf(record.id)});
  }

  /** 可委托目标：只列本项目中满足准入的员工，供员工选择而不是靠猜。 */
  function targets(actor: DelegationActor) {
    const workflow = deps.workflow(actor.project_id);
    return deps.employees().filter(item => item.enabled && workflow.employeeIds.includes(item.id)).map(item => ({
      id: item.id, name: item.name ?? item.id, runtime: item.runtime,
      delegatable: deps.permissions.decision(actor.project_id, item.id) === 'allow',
    }));
  }

  /** 服务重启时把中断在「准备中」的委托如实标为失败，不留下永远不动的句柄。 */
  function recover() {
    const interrupted = db.prepare("UPDATE agent_delegations SET status='failed',error='服务重启中断了委托计划生成；请重新发起',updated_at=? WHERE status='preparing'").run(now()).changes;
    return Number(interrupted);
  }

  return {delegate, status, report, targets, depthOf, taskDepth, canDelegate, recover, maxDepth: deps.maxDepth};
}
