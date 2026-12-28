/**
 * 编排大脑 - 会话状态机、需求澄清→计划生成/确认→派发→监督→验收全流程
 *
 * 所属层级：协调层 - 核心编排（第1层）
 * 核心功能：
 *   1. 会话生命周期管理：创建→澄清→确认→派发→监督→验收/停止
 *   2. 需求澄清与对话：调用 LLM 理解用户意图，提取结构化需求
 *   3. 计划生成与派发：生成执行计划、分配员工、启动任务
 *   4. 运行时监督：接收员工进度报告、发送指导、请求状态更新
 *   5. 权限与版本控制：乐观锁、TOCTOU 复查、权限收紧穿透
 * 状态机流转：
 *   clarifying → ready → plan_review → running → awaiting_acceptance → completed
 *   任意阶段可 → cancelled（用户停止）或 → attention（自主交付异常）
 * 依赖关系：
 *   - 调用 apix-agent.ts（LLM 推理）
 *   - 调用 scheduling.ts（员工调度）
 *   - 调用 permissions.ts（权限管理）
 *   - 调用 memory.ts（事件溯源）
 *   - 调用 autonomy.ts（自主交付）
 *   - 被 server.mjs 调用（HTTP API 入口）
 */
import { createHash, randomUUID } from 'node:crypto';
import { type Store, type Session, type Requirements, type Task, type Employee, type PlanStep, type PermissionMode, type InteractionMode, type AgentCapabilities, type ManagerToolEvent, object, text } from './contracts.js';
import { assess, emptyRequirements, nextQuestion, normalizeAnswer, requirementBrief } from './requirement-engine.js';
import type { ApiXAgent } from './apix-agent.js';
import type { Memory } from './memory.js';
import { isSubagent, type AssistantGrant, type Permissions } from './permissions.js';
import { coordinationStatus, progressSummary } from './task-tracker.js';
import { validateModelConfig } from '../models/model-providers.js';
import { taskProfile, type Scheduling } from './scheduling.js';
import { createPlanningMeetings } from './planning-meetings.js';
import {createWorkflow} from './workflow.js';
import {bindArchitecture,type Architecture} from './architecture.js';
import type {Autonomy} from './autonomy.js';
import {taskAcceptanceRequest} from './task-review.js';
import {historyColumns} from '../assistant/chat-history.js';
import {redact} from '../assistant/tool-governance.js';
import type {QuestionEvidence} from './worker-question.js';
import type {BotQuestionContext} from './bot-question.js';
import type {createRuntimeInteractions} from '../agents/runtime-interactions.js';

import {ensureModuleSchema} from '../infrastructure/schema.js';

/** 外部依赖接口：扩展 Store 并注入所有协作模块 */
interface Dependencies extends Store {
  projectContext?(projectId:string,query:string,sessionId:string):unknown; // 项目上下文查询
  saveModelKey?(key:string):string; // 保存模型密钥
  agent: ApiXAgent;         // LLM Agent（[→ 见 apix-agent.ts]）
  memory: Memory;           // 事件溯源账本（[→ 见 memory.ts]）
  permissions: Permissions; // 权限管理（[→ 见 permissions.ts]）
  scopedEmployee?(id: string): Employee | undefined;
  employees(): Employee[];  // 获取员工列表
  capabilities(): AgentCapabilities[]; // 获取 Agent 能力列表
  scheduling: Scheduling;   // 调度引擎（[→ 见 scheduling.ts]）
  autonomy: Autonomy;       // 自主交付引擎（[→ 见 autonomy.ts]）
  taskRecovery?(task:Task):{state:string;automatic:boolean;attempts:number;maxAttempts:number;reason:string|null}|null;
  meetingSignal?():AbortSignal;
  consult(employeeId:string,prompt:string,projectId:string,workspace:string):Promise<string>; // 咨询员工
  reportManagerFailure(projectId:string,sourceId:string,error:string):void; // 报告失败报告
  nativeDelivery?(messageId:string,runId:string):string|undefined;
  workerInteractions?:ReturnType<typeof createRuntimeInteractions>['forCoordination'];
  sendMessage(input: Record<string, unknown>): { id: string; status: string; duplicate?: boolean; chainCapped?: boolean; hop?: number }; // 发送邮箱消息（含消息链熔断结果）
  resolveApproval(id: string, approved: boolean, scoped?: boolean): unknown; // 处理审批
  stopRun(id: string): void; // 停止运行
  reviewTask(id:string,accepted:boolean,fingerprint:string):void|Promise<void>; // 验收任务
  onCreated?(id:string):void; // 会话创建回调
  onTaskEvent?(sessionId:string,kind:string):void; // 任务事件回调
  /**
   * assertDirectExecution - 无计划任务的专用启动校验（ACP 历史续跑）
   *
   * 只有 control-plane 能提供这份校验，且只对「原子创建并绑定了导入会话」的任务返回 true；
   * 其余无计划任务仍走默认拒绝，不放开 legacy。
   */
  assertDirectExecution?(task:Task):boolean;
}
/**
 * createCoordinator - 创建编排大脑实例
 * @param deps - 外部依赖注入
 * @returns 包含完整编排功能的对象（30+ 方法）
 * 设计意图：编排大脑是整个系统的核心，负责协调所有子模块完成
 *   需求澄清→计划生成→任务派发→运行时监督→验收的全流程。
 */
export function createCoordinator(deps: Dependencies) {
  const { db, row, rows, now, memory, permissions, agent } = deps;
  /** 进程内互斥锁：防止同一会话的慢推理被并发请求打断 */
  const busy = new Set<string>();
  const workflow=createWorkflow(deps,permissions,deps.employees); // [→ 见 workflow.ts]
  const planningMeetings=createPlanningMeetings(deps,deps.scheduling,deps.consult); // [→ 见 planning-meetings.ts]
  /**
   * metered - 带计费的 LLM 推理包装器
   * @param projectId - 项目 ID
   * @param infer - 推理函数
   * @returns 推理结果
   * 设计意图：每次推理都预留预算，失败时报告，完成后结算。
   */
  async function metered<T>(projectId:string,infer:()=>Promise<T>):Promise<T> {
    const id='apix:'+randomUUID();const reserved=deps.scheduling.reserveManager(id,projectId);
    try{const result=await infer();if(result && typeof result==='object' && 'error' in result && typeof result.error==='string')deps.reportManagerFailure(projectId,id,result.error);return result;}
    catch(error){deps.reportManagerFailure(projectId,id,String(error instanceof Error?error.message:error));throw error;}
    finally{if(reserved)deps.scheduling.settle(id,null);}
  }
  // 初始化数据库表结构（含迁移逻辑）
  ensureModuleSchema(db, "coordination-coordinator");
  // 迁移：为旧表添加缺失的列（兼容历史数据库）
  const sessionColumns = rows<{name:string}>('PRAGMA table_info(coordination_sessions)');
  if (!sessionColumns.some(column => column.name === 'interaction_mode')) db.exec("ALTER TABLE coordination_sessions ADD COLUMN interaction_mode TEXT NOT NULL DEFAULT 'conversational'");
  if(!rows<{name:string}>('PRAGMA table_info(apix_manager_settings)').some(c=>c.name==='context_window'))db.exec('ALTER TABLE apix_manager_settings ADD COLUMN context_window INTEGER');
  const settingsColumns = rows<{name:string}>('PRAGMA table_info(apix_manager_settings)');
  if (!settingsColumns.some(column => column.name === 'base_url')) db.exec("ALTER TABLE apix_manager_settings ADD COLUMN base_url TEXT NOT NULL DEFAULT ''");
  if (!settingsColumns.some(column => column.name === 'api_type')) db.exec("ALTER TABLE apix_manager_settings ADD COLUMN api_type TEXT NOT NULL DEFAULT 'openai-completions'");
  if (!settingsColumns.some(column => column.name === 'api_key_env')) db.exec("ALTER TABLE apix_manager_settings ADD COLUMN api_key_env TEXT NOT NULL DEFAULT ''");
  // 重启后将 processing 状态的指导消息标记为 skipped（防止卡住）
  db.prepare("UPDATE apix_guidance SET status='skipped',updated_at=? WHERE status='processing'").run(now());
  historyColumns(deps,'coordination');
  /** 获取会话（不存在或已归档则抛错） */
  const session = (id: string) => { const s = row<Session>('SELECT * FROM coordination_sessions WHERE id=? AND archived_at IS NULL AND deleted_at IS NULL', id); if (!s) throw new Error('目标不存在或已归档/删除，请先恢复'); return s; };
  /** 解析会话的需求 JSON */
  const requirementsOf = (s: Session): Requirements => JSON.parse(s.requirements_json) as Requirements;
  /** 获取会话关联的任务列表 */
  const tasksOf = (s: Session) => s.plan_id ? rows<Task>('SELECT * FROM tasks WHERE plan_id=? ORDER BY rowid', s.plan_id) : [];
  /**
   * derivedStatus - 计算派生状态（不写库，每次现算）
   * 状态优先级：attention > queued > running > coordinationStatus
   */
  const derivedStatus=(s:Session,tasks:Task[])=>{
    const state=s.plan_id?row<{state:string}>('SELECT state FROM autonomy_plans WHERE plan_id=?',s.plan_id)?.state:null;
    if(state==='attention')return 'attention';
    if(state==='running'&&s.plan_id&&deps.autonomy.waiting(s.plan_id))return 'queued';
    if(state==='running'&&tasks.some(t=>t.status==='completed'))return 'running';
    const failed=tasks.filter(t=>['failed','blocked','cancelled','unknown','rejected','needs_revision','awaiting_approval'].includes(t.status));
    if(s.status==='running'&&!state&&failed.length&&failed.every(t=>t.status==='failed'&&deps.taskRecovery?.(t)?.automatic))return 'queued';
    return coordinationStatus(s.status,tasks);
  };
  function discussionIssue(s:Session){
    if(!['clarifying','ready'].includes(s.status))return null;
    const last=row<{kind:string}>("SELECT kind FROM coordination_turns WHERE session_id=? ORDER BY rowid DESC LIMIT 1",s.id);
    return last?.kind==='discussion_blocked'?'model_blocked':null;
  }
  /**
   * details - 聚合会话的所有状态信息（CQRS 读模型）
   * @param id - 会话 ID
   * @returns 完整的会话视图（包含需求、任务、进度、权限、调度等）
   * 设计意图：每次调用都现算派生状态，不写库；用于 UI 渲染和 LLM prompt。
   */
  function details(id: string) {
    const s = session(id); const requirements = requirementsOf(s); const tasks = tasksOf(s);
    const check = row<{conflicts: string; model_mode: string; model_error: string | null}>('SELECT * FROM coordination_checks WHERE session_id=?', id);
    const plan = s.plan_id ? row<{updated_at: string}>('SELECT updated_at FROM plans WHERE id=?', s.plan_id) : null;
    const dependencies = s.plan_id ? rows<{task_id:string;depends_on_id:string}>('SELECT d.* FROM task_dependencies d JOIN tasks t ON t.id=d.task_id WHERE t.plan_id=?', s.plan_id) : [];
    return { ...s, requirements, requirements_json: undefined, assessment: assess(requirements, JSON.parse(check?.conflicts ?? '[]') as string[]), nextQuestion: nextQuestion(requirements), discussionIssue:discussionIssue(s),
      derivedStatus: derivedStatus(s, tasks), tasks:tasks.map(task=>({...task,recovery:deps.taskRecovery?.(task)??null})), planVersion: plan ? s.plan_id : null,
      dependencies, progress: progressSummary(tasks, dependencies),
      workerQuestions:deps.workerInteractions?.(s.project_id,s.id).filter(item=>item.request.answerFormat==='cli')??[],
      turns: rows('SELECT * FROM coordination_turns WHERE session_id=? ORDER BY rowid', id),
      managerTools:rows<{payload:string}>('SELECT payload FROM apix_ledger WHERE aggregate_id=? AND project_id=? AND kind=\'manager.tool\' ORDER BY sequence DESC LIMIT 20',id,s.project_id).reverse().map(e=>JSON.parse(e.payload) as ManagerToolEvent),
      policy: permissions.get(s.project_id), workerPolicies: Object.fromEntries(deps.employees().map(e => [e.id, permissions.get(s.project_id, e.id)])),
      capabilities: deps.capabilities(),
      workflow:workflow.get(s.project_id),scheduling: deps.scheduling.view(s.project_id), schedulingTasks:s.plan_id?deps.scheduling.reports(s.plan_id,s.status==='plan_review'?s.project_id:undefined):[],
      autonomy:deps.autonomy.details(s.plan_id),autonomyRecoveryFingerprint:s.plan_id?deps.autonomy.resumeFingerprint(s.plan_id):null,autonomyPolicy:deps.autonomy.settings(s.project_id),
      planningMeetings:planningMeetings.details(id),consultationRuntimes:['pi','claude'],
      handoffs: s.plan_id ? rows<Record<string,unknown>>('SELECT h.* FROM code_handoffs h JOIN tasks t ON t.id=h.task_id WHERE t.plan_id=?',s.plan_id).map(h=>({...h,report:JSON.parse(String(h.report))})) : [],
      guidance: s.plan_id ? rows('SELECT g.* FROM apix_guidance g JOIN tasks t ON t.id=g.task_id WHERE t.plan_id=? ORDER BY g.updated_at',s.plan_id) : [],
      instructions: s.plan_id ? rows<Record<string,unknown>>("SELECT m.id,m.target_task_id AS taskId,m.target_run_id AS runId,m.status,m.payload,m.created_at,m.acknowledged_at,m.completed_at,r.mailbox_seen_at FROM agent_messages m JOIN tasks t ON t.id=m.target_task_id LEFT JOIN runs r ON r.id=m.target_run_id WHERE t.plan_id=? AND m.from_agent='apix-director' AND m.type='event' ORDER BY m.rowid DESC LIMIT 100",s.plan_id).map(m => {const payload:unknown=JSON.parse(String(m.payload));return {...m,nativeDelivery:deps.nativeDelivery?.(String(m.id),String(m.runId)),payload:payload && typeof payload==='object' && !Array.isArray(payload) ? payload : {content:String(payload ?? '')}};}) : [],
      agent: { id: 'apix', name: 'ApiX', role: 'manager', foundation: 'ApiX', mode: check?.model_mode ?? 'rules', error: check?.model_error }, busy: busy.has(id) };
  }

  function collaborationActivity(id: string) {
    const s=session(id);
    if(!s.plan_id)return {planId:null,events:[]};
    const preview=(value:unknown)=>typeof value==='string'?String(redact(value,false)).trim().replace(/\s+/g,' ').replace(/^(.{120}).+$/u,'$1…'):'';
    const events=rows<{id:string;from_agent:string;to_agent:string;type:string;status:string;payload:string;created_at:string;dispatch:number;attached:number}>(`
      SELECT m.id,m.from_agent,m.to_agent,m.type,m.status,m.payload,m.created_at,m.idempotency_key LIKE 'task-dispatch:%' AS dispatch,
        EXISTS(SELECT 1 FROM agent_message_artifacts a WHERE a.message_id=m.id) AS attached
      FROM agent_messages m JOIN tasks t ON t.id=m.task_id
      WHERE t.plan_id=? AND m.project_id=? AND m.type IN ('request','response','event','artifact_ref')
        AND (m.target_task_id IS NULL OR EXISTS(SELECT 1 FROM tasks target WHERE target.id=m.target_task_id AND target.plan_id=t.plan_id))
      ORDER BY m.rowid DESC LIMIT 24`,s.plan_id,s.project_id).map(message=>{
      const body=JSON.parse(message.payload) as Record<string,unknown>|string|null;
      const data=typeof body==='object'&&body!==null?body:{content:body};
      const failed=['rejected','failed','expired'].includes(message.status);
      const kind=message.dispatch?'dispatch':message.type==='artifact_ref'||message.attached?'delivery':'message';
      const content=preview(data.content??data.question??data.summary??data.instructionExcerpt??data.excerpt??data.error);
      return {id:message.id,from:message.from_agent,to:message.to_agent,kind:String(kind),status:message.status,
        time:message.created_at,preview:failed?'消息未送达':content||({dispatch:'任务已派发',delivery:'交付物引用',message:'发送了一条消息'})[kind]};
    });
    const handoffs=rows<{task_id:string;employee_id:string;report:string;updated_at:string;input_commit:string}>(`
      SELECT h.task_id,t.employee_id,h.report,h.updated_at,h.input_commit FROM code_handoffs h JOIN tasks t ON t.id=h.task_id
      WHERE t.plan_id=? AND h.status='ready' ORDER BY h.updated_at DESC LIMIT 12`,s.plan_id);
    const employees=new Map(tasksOf(s).map(task=>[task.id,task.employee_id]));
    for(const handoff of handoffs){
      const report=JSON.parse(handoff.report) as {sources?:{taskId:string;commit:string;files?:string[]}[]};
      for(const source of report.sources??[]){
        const from=employees.get(source.taskId);
        if(from)events.push({id:`handoff:${handoff.task_id}:${handoff.input_commit}:${source.taskId}`,from,to:handoff.employee_id,
          kind:'delivery',status:'completed',time:handoff.updated_at,
          preview:preview(`已导入验收交付 ${source.commit.slice(0,8)}`+(source.files?.length?' · '+source.files.join('、'):''))});
      }
    }
    const reviews=rows<{id:number;employee_id:string;created_at:string}>(`
      SELECT e.id,t.employee_id,e.created_at FROM events e JOIN runs r ON r.id=e.run_id JOIN tasks t ON t.id=r.task_id
      WHERE t.plan_id=? AND e.kind='task_reviewed' AND e.source='apix' AND json_extract(e.payload,'$.accepted')=1
      ORDER BY e.id DESC LIMIT 12`,s.plan_id);
    events.push(...reviews.map(review=>({id:`review:${review.id}`,from:'apix-director',to:review.employee_id,kind:'review',
      status:'completed',time:review.created_at,preview:'宿主检查和 ApiX 自审通过，交付已冻结'})));
    events.sort((left,right)=>right.time.localeCompare(left.time));
    return {planId:s.plan_id,events:events.slice(0,24)};
  }
  // 上一次写入的快照签名（用于去重），上限防止长期运行无限增长
  const snapshotSignatures = new Map<string, string>();
  const SNAPSHOT_SIGNATURE_LIMIT = 500;
  // 快照里每个任务的 result 只保留这么多字符；完整内容在 tasks.result 与 artifacts
  const SNAPSHOT_RESULT_PREVIEW = 2000;

  /**
   * boundedTask - 快照里的任务投影，限制大字段体积
   *
   * 快照用于时光机回放会话**状态**，不是用来看完整报告的。
   * 完整内容在 tasks.result 与 artifacts 里，这里只保留有界预览，
   * 避免每次快照都把每个任务的完整输出复制一遍。
   */
  function boundedTask(task: Task) {
    // tasksOf 用的是 SELECT *，运行期带 result / queue_reason 等列，Task 类型只声明了核心字段
    const row = task as Task & { result?: string };
    const result = String(row.result ?? '');
    if (result.length <= SNAPSHOT_RESULT_PREVIEW) return task;
    return {...row, result: result.slice(0, SNAPSHOT_RESULT_PREVIEW), resultTruncated: true, resultBytes: result.length};
  }

  /**
   * checkpoint - 创建会话快照（写入事件溯源账本）
   * @param id - 会话 ID
   * @returns 是否真的写入了新快照
   *
   * 设计意图：快照用于审计和时光机回放（[→ 见 memory.ts stateAt()]）
   *
   * 去重原因：recordTask 对每个运行时事件都会调用 checkpoint。
   * 一次运行会产生几十条 turn/usage/message 事件，而它们并不改变
   * 会话投影。此前每条事件都写一份「整份会话 + 全部任务」的快照，
   * 实测 50 条事件写出 4MB。现在按投影签名去重：
   *   - 签名只覆盖真正影响回放的字段（状态、归属、队列原因、结果长度）
   *   - 时间戳变化不算状态变化
   *   - 状态确实变化时仍会写快照，回放精度不受影响
   */
  function checkpoint(id: string) {
    const s = session(id);
    const tasks = tasksOf(s);
    const projection = { ...s, requirements: requirementsOf(s), tasks: tasks.map(boundedTask) };
    const signature = createHash('sha256').update(JSON.stringify({
      ...s, updated_at: undefined, created_at: undefined,
      requirements: projection.requirements,
      tasks: projection.tasks.map(task => {
        const row = task as Task & { queue_reason?: string | null; verification_status?: string | null; delivery_commit?: string | null; result?: string };
        return {id: row.id, status: row.status, employee_id: row.employee_id,
          queue_reason: row.queue_reason, verification_status: row.verification_status,
          delivery_commit: row.delivery_commit, result: row.result};
      }),
    })).digest('hex');
    if (snapshotSignatures.get(id) === signature) return false;
    if (snapshotSignatures.size >= SNAPSHOT_SIGNATURE_LIMIT) snapshotSignatures.clear();
    snapshotSignatures.set(id, signature);
    memory.append(s.project_id, id, 'coordination.snapshot', projection);
    return true;
  }
  /**
   * turn - 记录一轮交互（写入 turns 表和事件账本）
   * @param s - 会话对象
   * @param role - 角色（user/apix）
   * @param kind - 类型（goal/clarification/message/plan_review 等）
   * @param content - 内容
   */
  function turn(s: Session, role: string, kind: string, content: string) {
    transaction(() => {
      db.prepare('INSERT INTO coordination_turns(id,session_id,role,kind,content,created_at) VALUES (?,?,?,?,?,?)').run(randomUUID(), s.id, role, kind, content, now());
      memory.append(s.project_id, s.id, 'interaction.recorded', { role, kind, content, revision: s.revision }, role);
    });
  }
  /**
   * transaction - 包装 SQLite 事务（可重入）
   * @param action - 事务内执行的操作
   * 设计意图：统一用 SAVEPOINT——外层无事务时 RELEASE 即提交，嵌套在其它 BEGIN/SAVEPOINT
   *   （如 control-plane 调用点或 recordTask 嵌套）内时只回滚本层，不破坏外层事务。
   */
  let txDepth = 0;
  function transaction<T>(action: () => T): T {
    const savepoint = `coord_tx_${txDepth}`;
    db.exec(`SAVEPOINT ${savepoint}`);
    txDepth++;
    try { const result = action(); db.exec(`RELEASE ${savepoint}`); return result; }
    catch (e) { db.exec(`ROLLBACK TO ${savepoint}`); db.exec(`RELEASE ${savepoint}`); throw e; }
    finally { txDepth--; }
  }
  /**
   * editable - 乐观锁校验：检查会话是否可编辑
   * @param id - 会话 ID
   * @param revision - 客户端持有的版本号
   * @returns 会话对象
   * 设计意图：防止并发请求互相覆盖；busy Set 防同会话慢推理并发。
   */
  function editable(id: string, revision: unknown): Session {
    if (busy.has(id)) throw new Error('ApiX 正在处理此目标，请稍候');
    const s = session(id);
    if (s.revision !== Number(revision)) throw new Error('需求版本已变化，请刷新');
    return s;
  }
  /**
   * createSession - 创建新会话（状态机入口：→ clarifying）
   * @param input - 包含 projectId 和 goal
   * @returns 完整的会话视图
   */
  function createSession(input: Record<string, unknown>) {
    const projectId = text(input.projectId, 100); const goal = text(input.goal, 4000);
    const interactionMode = parseInteractionMode(input.interactionMode ?? 'conversational');
    if (!row('SELECT id FROM projects WHERE id=?', projectId)) throw new Error('项目不存在');
    const id = randomUUID();
    transaction(() => {
      db.prepare('INSERT INTO coordination_sessions(id,project_id,title,status,requirements_json,revision,created_at,updated_at,interaction_mode) VALUES (?,?,?,?,?,?,?,?,?)').run(id, projectId, goal.slice(0, 100), 'clarifying', JSON.stringify({ ...emptyRequirements(), goal }), 1, now(), now(), interactionMode);
      turn(session(id), 'user', 'goal', goal);
      turn(session(id), 'apix', 'clarification', interactionMode === 'structured' ? '我是 ApiX。先核对任务范围，再确认约束、交付物和验收标准。请说明本次任务的范围与边界。' : '我是 ApiX，会与你讨论目标并安排员工执行。你可以自然描述想法，我会逐步澄清范围、约束和验收方式。');
      checkpoint(id);
    });
    deps.onCreated?.(id);
    return details(id);
  }
  /**
   * answerSession - 回答澄清问题（clarifying → ready 当需求完整时）
   * @param id - 会话 ID
   * @param input - 包含 field、value、revision
   * @returns 更新后的会话视图
   */
  function answerSession(id: string, input: Record<string, unknown>) {
    const s = editable(id, input.revision);
    if (!['clarifying', 'ready'].includes(s.status)) throw new Error('请先请求调整需求');
    const field = text(input.field, 50); const answer = input.value === '' ? (normalizeAnswer(field, '校验字段'), '') : normalizeAnswer(field, input.value);
    const requirements = { ...requirementsOf(s), [field]: answer };
    // Explicit user edits resolve prior model concerns; preserved verbatim in the ledger.
    transaction(() => {
      db.prepare('UPDATE coordination_sessions SET title=?,requirements_json=?,revision=revision+1,status=?,confirmed_revision=NULL,updated_at=? WHERE id=?').run(requirements.goal.slice(0, 100), JSON.stringify(requirements), assess(requirements).ready ? 'ready' : 'clarifying', now(), id);
      db.prepare("UPDATE coordination_checks SET conflicts='[]' WHERE session_id=?").run(id);
      turn(session(id), 'user', field, answer); checkpoint(id);
    });
    return details(id);
  }
  /** 解析交互模式（structured/conversational） */
  function parseInteractionMode(value: unknown): InteractionMode { if (value !== 'structured' && value !== 'conversational') throw new Error('交互模式无效'); return value; }
  /**
   * stopSession - 停止会话（→ cancelled）
   * 取消未启动任务，撤销审批，停止运行中的员工进程。
   */
  function stopSession(id:string,input:Record<string,unknown>) {
    const s=editable(id,input.revision);const tasks=tasksOf(s);
    if(!['plan_review','running','attention','awaiting_acceptance'].includes(s.status) || tasks.some(t=>t.status==='unknown'))throw new Error('当前没有可停止的已知工作；状态未知的运行请先通过恢复检查确认停止');
    transaction(()=>{
      for(const task of tasks){
        if(['queued','awaiting_approval'].includes(task.status))db.prepare("UPDATE tasks SET status='cancelled',updated_at=? WHERE id=?").run(now(),task.id);
        db.prepare("UPDATE approvals SET status='revoked',resolved_at=? WHERE task_id=? AND status IN ('pending','approved')").run(now(),task.id);
        db.prepare('DELETE FROM apix_grants WHERE task_id=?').run(task.id);
      }
      db.prepare("UPDATE coordination_sessions SET status='cancelled',updated_at=? WHERE id=?").run(now(),id);
      turn(s,'user','stop_requested','停止当前工作；取消未启动任务并请求停止正在执行的员工。');
      checkpoint(id);
    });
    for(const task of tasks)for(const run of rows<{id:string}>("SELECT id FROM runs WHERE task_id=? AND status IN ('starting','running','stopping')",task.id))deps.stopRun(run.id);
    return details(id);
  }
  /**
   * setInteractionMode - 切换交互模式（仅 clarifying/ready 状态可切换）
   */
  function setInteractionMode(id: string, input: Record<string, unknown>) {
    const s = editable(id,input.revision); const mode = parseInteractionMode(input.mode);
    if (!['clarifying','ready'].includes(s.status)) throw new Error('已确认计划不能直接切换交互模式，请先调整需求');
    if (s.interaction_mode === mode) return details(id);
    transaction(() => { db.prepare('UPDATE coordination_sessions SET interaction_mode=?,revision=revision+1,updated_at=? WHERE id=?').run(mode,now(),id); turn(session(id),'user','mode_changed',mode === 'structured' ? '切换为约束模式' : '切换为对话模式'); checkpoint(id); });
    return details(id);
  }
  /**
   * discuss - 与用户对话（调用 LLM 理解意图、提取需求、检测冲突）
   * @param id - 会话 ID
   * @param input - 包含 content 和 revision
   * @param onQuestion - 流式输出回调
   * @param onTool - 工具调用回调
   * @returns 更新后的会话视图（可能自动触发 confirmSession）
   * 设计意图：TOCTOU 复查——LLM 推理后重新检查 revision 是否变化。
   */
  async function discuss(id: string, input: Record<string, unknown>, onQuestion?: (delta: string) => void, onTool?:(event:ManagerToolEvent)=>void) {
    const s = editable(id, input.revision); const content = text(input.content);
    // 特殊处理：用户请求验收任务（不经过 LLM）
    const acceptance=taskAcceptanceRequest(content);
    if(acceptance){
      const state=details(id);const tasks=tasksOf(s);const completed=tasks.filter(t=>t.status==='completed');
      const target=acceptance.taskNumber?tasks[acceptance.taskNumber-1]:completed.length===1?completed[0]:undefined;
      let output:string;let reviewTaskId:string|undefined;
      transaction(()=>{turn(s,'user','message',content);checkpoint(id);});
      if(state.autonomy&&state.autonomy.state!=='completed')output='当前任务绑定自动质量检查与验收契约，不能通过聊天跳过实际测试和审查；本次未执行人工放行。请先完成或检查自主交付流程。';
      else if(!target)output=completed.length>1?'有多个任务待验收，尚未改变状态。请明确说“确认验收任务 1”等任务编号，并先查看对应代码变更。':'没有可唯一确认的待验收任务，尚未改变状态。请检查任务编号和实际运行状态。';
      else if(target.status!=='completed')output=`任务 ${tasks.indexOf(target)+1} 当前状态为 ${target.status}，本次未执行验收。`;
      else {
        const reviewed=Array.isArray(input.reviewedDeliveries)?input.reviewedDeliveries.slice(0,32).find(v=>v&&typeof v==='object'&&v.taskId===target.id):undefined;
        if(reviewed&&typeof reviewed.fingerprint==='string'&&reviewed.fingerprint.length<=128){
          (await deps.reviewTask(target.id,true,reviewed.fingerprint));
          const actual=tasksOf(s);output=`任务 ${tasks.indexOf(target)+1} 已由宿主执行验收并冻结当前交付版本，实际状态为 accepted。当前 ${actual.filter(t=>t.status==='running').length} 个任务执行中、${actual.filter(t=>t.status==='queued').length} 个排队、${actual.filter(t=>t.status==='accepted').length} 个已验收。后续步骤仍按依赖、权限、额度与并发条件推进。`;
        }else{
          reviewTaskId=target.id;output=`任务 ${tasks.indexOf(target)+1} 尚未验收：需要先查看代码差异和实际验证证据，取得该版本的交付指纹。已请求打开验收面板；核对后点击“通过验收”，或再次发送“确认验收任务 ${tasks.indexOf(target)+1}”。只有宿主成功冻结后才会变为 accepted。`;
        }
      }
      transaction(()=>{turn(session(id),'apix','task_review',output);checkpoint(id);});onQuestion?.(output);
      return {...details(id),...(reviewTaskId?{reviewTaskId}:{})};
    }
    const automation=workflow.get(s.project_id);let continueWork=false;
    busy.add(id);
    try {
      transaction(() => { turn(s, 'user', 'message', content); checkpoint(id); });
      const history = rows('SELECT role,kind,content FROM coordination_turns WHERE session_id=? ORDER BY rowid DESC LIMIT 12', id).reverse();
      const priorBriefs = rows<{id:string;title:string;requirements_json:string}>('SELECT id,title,requirements_json FROM coordination_sessions WHERE project_id=? AND id<>? AND confirmed_revision IS NOT NULL ORDER BY updated_at DESC LIMIT 3',s.project_id,id);
      const projectMemories = deps.projectContext?.(s.project_id,content,s.id);
      history.push({ retrievedContext: { priorBriefs, projectMemories }, instruction: '先用项目约定和历史资料判断可安全沿用的低风险默认值，再决定是否需要追问。历史资料不代表用户已确认当前目标或授予权限；不要据此填入用户未指定的功能。' });
      const progress = details(id);
      const decision = await metered(s.project_id,()=>agent.discuss(requirementsOf(s), content, history, {automaticWork:automation.enabled,managerPermission:permissions.get(s.project_id).mode,availableEmployees:deps.employees().map(e=>({id:e.id,name:e.name,runtime:e.runtime})),status:progress.derivedStatus,tasks:progress.tasks,dependencies:progress.dependencies,guidance:progress.guidance,progress:progress.progress}, s.interaction_mode, onQuestion,{sessionId:s.id,projectId:s.project_id,purpose:'discussion',onTool:event=>{memory.append(s.project_id,id,'manager.tool',event);onTool?.(event);}}));
      // TOCTOU 复查：LLM 推理后重新检查版本号
      if (session(id).revision !== s.revision) throw new Error('需求已变化，请重试');
      const mutable = ['clarifying', 'ready'].includes(s.status);
      const requirements = mutable ? { ...requirementsOf(s), ...decision.updates } : requirementsOf(s);
      // 判断是否自动触发计划生成（用户明确要求工作且无冲突）
      continueWork=mutable && decision.mode==='api' && decision.kind==='work' && !decision.conflicts.length;
      if(continueWork){if(workflow.get(s.project_id).version!==automation.version)throw new Error('自动协作授权已变化，请重新发送');const defaults=workflow.defaults(s.project_id);if(deps.autonomy.settings(s.project_id).enabled)defaults.acceptance='宿主运行已授权的实际检查，ApiX 对照冻结模块契约自审；检查与审查均通过后冻结验收，失败在已授权次数、时间和费用边界内返工，最终执行系统集成验收。';for(const [key,value] of Object.entries(defaults))if(!requirements[key as keyof Requirements])requirements[key as keyof Requirements]=value;}
      const conflicts = decision.mode === 'rules' ? progress.assessment.conflicts : decision.conflicts;
      transaction(() => {
        db.prepare('INSERT INTO coordination_checks(session_id,conflicts,model_mode,model_error) VALUES (?,?,?,?) ON CONFLICT(session_id) DO UPDATE SET conflicts=excluded.conflicts,model_mode=excluded.model_mode,model_error=excluded.model_error').run(id, JSON.stringify(conflicts), decision.mode, decision.error ?? null);
        if (mutable && decision.mode==='api' && decision.kind !== 'progress') db.prepare('UPDATE coordination_sessions SET title=?,requirements_json=?,revision=revision+1,status=?,updated_at=? WHERE id=?').run(requirements.goal.slice(0,100), JSON.stringify(requirements), assess(requirements, conflicts).ready ? 'ready' : 'clarifying', now(), id);
        const output = decision.mode==='rules'||s.interaction_mode==='conversational'
          ? decision.question
          : decision.kind === 'progress' || !mutable
          ? `当前有 ${tasksOf(s).length} 个任务：${tasksOf(s).filter(t => t.status === 'running').length} 个执行中，${tasksOf(s).filter(t => t.status === 'completed').length} 个待验收，${tasksOf(s).filter(t => t.status === 'accepted').length} 个已验收，${tasksOf(s).filter(t => ['failed','blocked','unknown','needs_revision','rejected','cancelled'].includes(t.status)).length} 个待确认。前置任务验收后才会推进后续步骤。需要调整时，请使用“调整需求”。`
          : decision.question;
        turn(session(id), 'apix', decision.mode==='rules'?'discussion_blocked':mutable?decision.kind:'progress', output); checkpoint(id);
      });
    } finally { busy.delete(id); }
    // 自动触发计划生成（如果用户明确要求工作且需求已完整）
    if(continueWork){
      const latest=session(id);
      if(workflow.get(s.project_id).version===automation.version && assess(requirementsOf(latest),details(id).assessment.conflicts).ready){
        try{return await confirmSession(id,{revision:latest.revision,workflowVersion:automation.version});}
        catch(error){turn(latest,'apix','workflow_blocked',`自动安排需要处理：${String(error instanceof Error?error.message:error).slice(0,500)}`);}
      }
    }
    return details(id);
  }
  /** 校验计划步骤的有效性（员工可用、依赖合法、步骤数合理） */
  function validateSteps(steps: PlanStep[]) {
    const employees = deps.employees();
    if (!Array.isArray(steps) || !steps.length || steps.length > 32) throw new Error('计划需要 1 至 32 个步骤');
    return steps.map((value, index) => {
      const v = object(value); const employeeId = text(v.employeeId, 100);
      if (!employees.some(e => e.id === employeeId)) throw new Error('员工不可用');
      if (!Array.isArray(v.dependsOn) || v.dependsOn.some(i => !Number.isInteger(i) || i < 0 || i >= index)) throw new Error('依赖只能引用前序步骤');
      return { ...(v.moduleId===undefined?{}:{moduleId:text(v.moduleId,60)}),prompt: text(v.prompt, 10000), employeeId, dependsOn: [...new Set(v.dependsOn as number[])], scheduling:taskProfile(v.scheduling) };
    });
  }
  /**
   * writePlan - 将计划写入数据库（创建计划、任务、审批、依赖关系）
   * @param s - 会话对象
   * @param steps - 已分配员工的步骤
   * @param architecture - 架构契约（可选）
   * @returns 计划 ID
   * 状态转换：会话 → plan_review，任务 → awaiting_approval
   */
  function writePlan(s: Session, steps: PlanStep[],architecture?:Architecture, scopedEmployees?: ReadonlySet<string>) {
    const assigned=deps.scheduling.assign(s.project_id,steps,false,undefined,scopedEmployees);
    const planId = randomUUID(); const taskIds = steps.map(() => randomUUID());
    const project = row<{path: string}>('SELECT path FROM projects WHERE id=?', s.project_id)!;
    db.prepare('INSERT INTO plans(id,project_id,goal,status,created_at,updated_at,mode) VALUES (?,?,?,?,?,?,?)').run(planId, s.project_id, requirementsOf(s).goal, 'planned', now(), now(), 'coordinator');
    for (const [i, step] of assigned.entries()) {
      const e = (scopedEmployees ? deps.scopedEmployee?.(step.employeeId) : deps.employees().find(e => e.id === step.employeeId))!; const taskId = taskIds[i]!;
      db.prepare('INSERT INTO tasks(id,project_id,runtime,prompt,status,created_at,updated_at,employee_id,plan_id) VALUES (?,?,?,?,?,?,?,?,?)').run(taskId,s.project_id,e.runtime,step.prompt,'awaiting_approval',now(),now(),e.id,planId);
      deps.scheduling.bind(taskId,step.scheduling,step.decision,s.project_id);
      db.prepare('INSERT INTO approvals(id,task_id,action,status,created_at,target_path,prompt_hash) VALUES (?,?,?,?,?,?,?)').run(randomUUID(),taskId,'start-agent-in-project','pending',now(),project.path,createHash('sha256').update(step.prompt).digest('hex'));
      for (const dep of step.dependsOn) db.prepare('INSERT INTO task_dependencies(task_id,depends_on_id) VALUES (?,?)').run(taskId,taskIds[dep]!);
    }
    db.prepare('INSERT INTO coordination_plan_briefs(plan_id,session_id,revision,requirements_json) VALUES (?,?,?,?)').run(planId,s.id,s.revision,s.requirements_json);
    if(architecture)deps.autonomy.bindPlan(planId,s.id,s.revision,architecture,steps.map((step,i)=>({taskId:taskIds[i]!,moduleId:step.moduleId!,prompt:step.prompt})));
    db.prepare("UPDATE coordination_sessions SET plan_id=?,confirmed_revision=?,status='plan_review',updated_at=? WHERE id=?").run(planId,s.revision,now(),s.id);
    memory.append(s.project_id,s.id,'plan.created',{planId,revision:s.revision,steps});
    return planId;
  }
  /**
   * confirmSession - 确认需求并生成执行计划（clarifying/ready → plan_review）
   * @param id - 会话 ID
   * @param input - 包含 revision 和可选的 workflowVersion
   * @param shouldContinue - 中断检查回调
   * 设计意图：自主交付模式下先生成架构契约，再生成计划；
   *   满足条件时自动派发（无需用户手动批准）。
   */
  async function confirmSession(id: string, input: Record<string, unknown>, shouldContinue:()=>boolean=()=>true) {
    const s = editable(id,input.revision);
    if (!['ready','clarifying'].includes(s.status) || !details(id).assessment.ready) throw new Error('需求尚不完整或有未解决的冲突');
    if (s.plan_id && tasksOf(s).some(t => ['running','stopping','unknown'].includes(t.status))) throw new Error('旧计划尚未确认停止，请先处理运行状态');
    busy.add(id); let mode = 'rules';
    try {
      const authorized=workflow.get(s.project_id);
      const autonomyPolicy=deps.autonomy.settings(s.project_id);
      const architecture=autonomyPolicy.enabled?await metered(s.project_id,()=>agent.architect(requirementsOf(s),autonomyPolicy.checks,{sessionId:s.id,projectId:s.project_id,purpose:'architecture'})):undefined;
      if(!shouldContinue())throw new Error('上层 Agent 已停止，未派发任务');
      const allowedEmployees=authorized.enabled?new Set(authorized.employeeIds.filter(employeeId=>!autonomyPolicy.enabled||permissions.decision(s.project_id,employeeId)==='allow')):undefined;
      const candidates=deps.employees().filter(e=>!allowedEmployees || allowedEmployees.has(e.id)).map(e=>({...e,capabilityProfile:deps.scheduling.profile(e.id)}));
      let generated = await metered(s.project_id,()=>agent.plan(requirementsOf(s),candidates,{sessionId:s.id,projectId:s.project_id,purpose:'planning'},architecture));
      // 响应格式错误时允许重试一次（独立计费），推理失败则直接降级
      if(generated.failureKind==='response')generated=await metered(s.project_id,()=>agent.plan(requirementsOf(s),candidates,{sessionId:s.id,projectId:s.project_id,purpose:'planning'},architecture,generated.error));
      if(!shouldContinue())throw new Error('上层 Agent 已停止，未派发任务');
      mode = generated.mode;
      if(architecture && generated.mode!=='api')throw new Error(`架构执行计划校验失败，未派发任务：${generated.error ?? '模型未生成有效计划'}`);
      if(architecture && (deps.autonomy.settings(s.project_id).version!==autonomyPolicy.version || workflow.get(s.project_id).version!==authorized.version || session(id).revision!==s.revision))throw new Error('架构规划失败或授权/需求已变化，未派发任务');
      if(input.workflowVersion!==undefined){const currentWorkflow=workflow.get(s.project_id);if(currentWorkflow.version!==input.workflowVersion)throw new Error('自动协作授权已变化，未派发任务');}
      const proposed=architecture?bindArchitecture(architecture,generated.steps,autonomyPolicy.taskCapMinor):generated.steps.map(step=>({...step,scheduling:{...taskProfile(step.scheduling),estimateMinor:null,fixedEmployeeId:null,estimates:[]}}));
      const steps = deps.scheduling.assign(s.project_id,validateSteps(proposed),true,allowedEmployees);
      transaction(() => {
        writePlan(s,steps,architecture);
        turn(session(id),'apix','plan_review',mode === 'api' ? '需求已确认，执行计划已生成。请查看任务安排和依赖。' : `${generated.failureKind==='response'?'模型已响应，但执行计划的格式或内容校验未通过。':'模型推理请求失败。'}已保留规则草案，尚未派发；请检查模型配置和错误详情，或审查草案后批准。`);
        db.prepare('INSERT INTO coordination_checks(session_id,conflicts,model_mode,model_error) VALUES (?,?,?,?) ON CONFLICT(session_id) DO UPDATE SET model_mode=excluded.model_mode,model_error=excluded.model_error').run(id,'[]',mode,generated.error ?? null);
        checkpoint(id);
      });
    } finally { busy.delete(id); }
    const ready = details(id);
    const automation=workflow.get(s.project_id);
    // 满足条件时自动派发（无需用户手动批准）
    const autonomousDispatch=!!ready.autonomy && automation.enabled && ready.tasks.every(t=>automation.employeeIds.includes(t.employee_id) && permissions.decision(s.project_id,t.employee_id)==='allow');
    if (mode === 'api' && (autonomousDispatch || (input.workflowVersion===undefined || automation.enabled) && (!automation.enabled || ready.tasks.every(t=>automation.employeeIds.includes(t.employee_id))) && ready.scheduling.policy.limitMinor===null && !ready.scheduling.policy.requireFreshQuota && ready.tasks.every(t => permissions.decision(s.project_id,t.employee_id) === 'allow' && deps.scheduling.profile(t.employee_id).accountId===null))) return dispatchSession(id,{ planVersion: ready.planVersion },'policy',shouldContinue);
    return details(id);
  }
  function delegateSubagent(projectId: string, goal: string, requirements: Omit<Requirements,'goal'>, candidates: ReadonlySet<string>, scope: AssistantGrant, shouldContinue: () => boolean) {
    const prepared = transaction(() => {
      if (!shouldContinue()) throw new Error('上层 Agent 已停止，未派发任务');
      const scheduling = taskProfile(undefined);
      const selected = deps.scheduling.candidates(projectId, scheduling, null, candidates).find(item => item.eligible);
      const employee = selected && deps.scopedEmployee?.(selected.employeeId);
      if (!employee) throw new Error('没有满足可用性、权限、预算或配额约束的子代理');
      // This FK row is internal. The legacy employee APIs only expose active registrations.
      db.prepare("INSERT OR IGNORE INTO employees(id,name,runtime,role,created_at,updated_at,deleted_at) VALUES (?,?,?,?,?,?,?)").run(employee.id,employee.name,employee.runtime,'子代理',now(),now(),'runtime-managed');
      let child = createSession({projectId,goal,interactionMode:'structured'});
      for (const field of ['scope','constraints','deliverable','acceptance'] as const) child = answerSession(child.id,{revision:child.revision,field,value:text(requirements[field],4000)});
      writePlan(session(child.id),[{employeeId:employee.id,prompt:goal,dependsOn:[],scheduling}],undefined,candidates);
      const planVersion = details(child.id).planVersion;
      const linked = db.prepare("UPDATE assistant_sessions SET child_session_id=? WHERE id=? AND project_id=? AND status='running' AND child_session_id IS NULL").run(child.id,scope.sessionId,projectId);
      if (linked.changes !== 1) throw new Error('上层会话已变化，未派发任务');
      return {id:child.id,tasks:authorizeDispatch(child.id,{planVersion},scope,shouldContinue)};
    });
    return launchDispatch(prepared.id,prepared.tasks,true);
  }
  /**
   * dispatchSession - 派发计划（plan_review → running）
   * @param id - 会话 ID
   * @param input - 包含 planVersion
   * @param source - 派发来源（user=用户批准 / policy=自动策略）
   * 设计意图：授予版本绑定授权令牌，启动员工进程。
   */
  async function dispatchSession(id: string, input: Record<string, unknown>, source: 'user' | 'policy' = 'user', shouldContinue:()=>boolean=()=>true) {
    return launchDispatch(id,authorizeDispatch(id,input,source,shouldContinue),false);
  }
  function authorizeDispatch(id: string, input: Record<string, unknown>, authorization: 'user' | 'policy' | AssistantGrant, shouldContinue:()=>boolean) {
    const scoped = typeof authorization === 'object';
    const source = scoped ? 'assistant' : authorization;
    const s = session(id); if (busy.has(id)) throw new Error('ApiX 正在处理此目标');
    if (s.status !== 'plan_review' || s.confirmed_revision !== s.revision || !s.plan_id) throw new Error('请先确认最新需求并检查计划');
    deps.autonomy.assertPlan(s.plan_id,s.project_id);
    const d = details(id); if (input.planVersion !== d.planVersion) throw new Error('计划已变化，请重新审查');
    const tasks = rows<Task & {approval_id: string}>('SELECT t.*,a.id AS approval_id FROM tasks t JOIN approvals a ON a.task_id=t.id WHERE t.plan_id=? AND a.status=\'pending\' ORDER BY t.rowid',s.plan_id);
    if (!tasks.length || tasks.length !== d.tasks.length || tasks.some(t => t.status !== 'awaiting_approval')) throw new Error('计划已派发或部分任务已变化');
    if (!shouldContinue()) throw new Error('上层 Agent 已停止，未派发任务');
    if (source==='policy'&&d.workflow.enabled&&tasks.some(t=>!d.workflow.employeeIds.includes(t.employee_id))) throw new Error('计划包含未授权的员工');
    if (!scoped && tasks.some(t => permissions.decision(s.project_id,t.employee_id) === 'deny')) throw new Error('只读权限不允许启动员工');
    for(const task of tasks){const reason=deps.scheduling.admission(task);if(reason)throw new Error(reason);}
    transaction(() => {
      for (const task of tasks) permissions.grant(task.id,s.project_id,task.employee_id,authorization);
      db.prepare("UPDATE coordination_sessions SET status='running',updated_at=? WHERE id=?").run(now(),id);
      memory.append(s.project_id,id,'plan.dispatched',{ planId:s.plan_id,source }); checkpoint(id);
    });
    return tasks;
  }
  async function launchDispatch(id: string, tasks: (Task & {approval_id:string})[], scoped: boolean) {
    const results=await Promise.allSettled(tasks.map(async task=>deps.resolveApproval(task.approval_id,true,scoped)));
    const failures=results.flatMap((result,index)=>result.status==='rejected'?[{taskId:tasks[index]!.id,error:String(result.reason instanceof Error?result.reason.message:result.reason)}]:[]);
    checkpoint(id);
    return { ...details(id), failures };
  }
  /**
   * reviseSession - 中途调整需求（→ clarifying）
   * 取消未启动任务，停止运行中任务，撤销审批，清空已确认版本号。
   */
  function reviseSession(id: string, input: Record<string, unknown>) {
    const s = editable(id,input.revision); const reason = text(input.reason);
    if (!['plan_review','running','attention','awaiting_acceptance','completed'].includes(s.status) && s.status !== 'running') throw new Error('当前需求已经可编辑');
    const active = s.plan_id ? rows<{id: string}>('SELECT r.id FROM runs r JOIN tasks t ON t.id=r.task_id WHERE t.plan_id=? AND r.status IN (\'running\',\'starting\',\'stopping\')',s.plan_id) : [];
    // 先请求停止仍在运行的旧 Run，再让需求版本失效：否则员工问答会在计划失效后失败并等到超时。
    const stopErrors: string[] = [];
    for (const run of active) try { deps.stopRun(run.id); } catch(e) { stopErrors.push(String(e)); }
    transaction(() => {
      if (s.plan_id) {
        db.prepare("UPDATE approvals SET status='revoked',resolved_at=? WHERE task_id IN (SELECT id FROM tasks WHERE plan_id=? AND status IN ('awaiting_approval','queued','blocked')) AND status IN ('pending','approved')").run(now(),s.plan_id);
        db.prepare("UPDATE tasks SET status='cancelled',updated_at=? WHERE plan_id=? AND status IN ('awaiting_approval','queued','blocked')").run(now(),s.plan_id);
      }
      db.prepare("UPDATE coordination_sessions SET status='clarifying',confirmed_revision=NULL,revision=revision+1,updated_at=? WHERE id=?").run(now(),id);
      turn(session(id),'user','change_requested',reason); checkpoint(id);
    });
    turn(session(id),'apix','clarification','已取消未启动任务并请求停止运行中的任务。请修改需求；停止结果以任务状态为准。');
    return {...details(id),stopErrors};
  }
  /**
   * editPlan - 编辑待审计划（仅 plan_review 状态可编辑）
   * 取消旧任务，创建新任务，保留架构契约绑定。
   */
  function editPlan(id: string, input: Record<string, unknown>) {
    const s = editable(id,input.revision);
    if (s.status !== 'plan_review' || input.planVersion !== details(id).planVersion) throw new Error('只能编辑当前待审计划');
    const steps = validateSteps(input.steps as PlanStep[]);
    const boundArchitecture=deps.autonomy.details(s.plan_id)?.architecture;
    const reviewedSteps=boundArchitecture?bindArchitecture(boundArchitecture,steps.filter(s=>s.moduleId!=='integration'),deps.autonomy.settings(s.project_id).taskCapMinor):steps;
    transaction(() => {
      db.prepare("UPDATE approvals SET status='revoked',resolved_at=? WHERE task_id IN (SELECT id FROM tasks WHERE plan_id=?) AND status='pending'").run(now(),s.plan_id);
      db.prepare("UPDATE tasks SET status='cancelled',updated_at=? WHERE plan_id=?").run(now(),s.plan_id);
      // 旧计划任务被替换后不再进入后续快照，取消状态必须留下可重放事件
      for(const old of rows<{id:string}>('SELECT id FROM tasks WHERE plan_id=?',s.plan_id)) recordTask(old.id,'task.status_changed',{status:'cancelled',reason:'计划已替换'});
      writePlan(s,reviewedSteps,boundArchitecture); checkpoint(id);
    });
    return details(id);
  }
  /** 运行规划会议（多员工参与计划讨论） */
  async function runPlanningMeeting(id:string,input:Record<string,unknown>) {
    const s=editable(id,input.revision);
    if(s.status!=='plan_review' || !s.plan_id || input.planVersion!==s.plan_id)throw new Error('只能讨论当前待审计划');
    if(!Array.isArray(input.participants) || input.participants.some(v=>{const p=object(v);return !['pi','claude'].includes(deps.employees().find(e=>e.id===p.employeeId)?.runtime ?? '');}))throw new Error('当前无工具规划适配器仅支持 Pi 和支持 bare/restricted 的 Claude CLI，其他运行时尚未验证');
    const tasks=tasksOf(s);const steps=tasks.map(t=>({prompt:t.prompt,employeeId:t.employee_id,dependsOn:rows<{depends_on_id:string}>('SELECT depends_on_id FROM task_dependencies WHERE task_id=?',t.id).map(d=>tasks.findIndex(t=>t.id===d.depends_on_id)),scheduling:deps.scheduling.taskSpec(t.id)}));
    const stillCurrent=()=>{const current=session(id);if(current.plan_id!==s.plan_id || current.revision!==s.revision || current.status!=='plan_review')throw new Error('会议期间计划已失效');for(const p of input.participants as {employeeId:string}[])if(permissions.decision(s.project_id,p.employeeId)==='deny')throw new Error('会议权限已撤销');};
    busy.add(id);
    try{
      const signal=deps.meetingSignal?.();
      await planningMeetings.run(id,s.plan_id,s.project_id,steps,input,stillCurrent,signal);
      turn(s,'apix','planning_meeting',signal?.aborted?'规划会议因全局急停中断，未派发任务。':'规划会议已记录。请检查提案、失败与分歧；任务尚未派发。');
    }
    finally{busy.delete(id);}
    return details(id);
  }
  /** 应用规划会议的提案到计划 */
  function applyPlanningMeeting(id:string,input:Record<string,unknown>) {
    const s=editable(id,input.revision);if(!s.plan_id || s.status!=='plan_review' || input.planVersion!==s.plan_id)throw new Error('计划已变化，请刷新');
    const tasks=tasksOf(s);const steps=tasks.map(t=>({prompt:t.prompt,employeeId:t.employee_id,dependsOn:rows<{depends_on_id:string}>('SELECT depends_on_id FROM task_dependencies WHERE task_id=?',t.id).map(d=>tasks.findIndex(t=>t.id===d.depends_on_id)),scheduling:deps.scheduling.taskSpec(t.id)}));
    const proposed=planningMeetings.proposed(id,s.plan_id,s.project_id,text(input.meetingId,100),steps);
    return editPlan(id,{...input,steps:proposed});
  }
  /**
   * changePolicy - 变更权限策略（级联影响已有任务）
   * 设计意图：权限收紧自动穿透到在跑任务——
   *   队列中任务回退到待审批，运行中任务在非 full_access 时停止。
   */
  function changePolicy(projectId: string, input: Record<string, unknown>) {
    const subject = text(input.subject ?? 'apix',100);
    const policy = permissions.save(projectId,subject,input.mode as PermissionMode,Number(input.version));
    const affected = rows<Task>('SELECT t.* FROM tasks t JOIN coordination_plan_briefs b ON b.plan_id=t.plan_id WHERE t.project_id=? AND (?=\'apix\' OR t.employee_id=?)',projectId,subject,subject);
    const stopErrors: string[] = [];
    for (const t of affected) {
      const scoped = isSubagent(t.employee_id);
      if (scoped && ['queued','awaiting_approval'].includes(t.status)) {
        transaction(() => {
          db.prepare("UPDATE tasks SET status='cancelled',updated_at=? WHERE id=?").run(now(),t.id);
          db.prepare("UPDATE approvals SET status='revoked',resolved_at=? WHERE task_id=? AND status IN ('pending','approved')").run(now(),t.id);
          db.prepare('DELETE FROM apix_grants WHERE task_id=?').run(t.id);
          recordTask(t.id,'task.status_changed',{status:'cancelled',reason:'主助手委派的项目权限已变化'});
        });
      } else if (['queued','awaiting_approval'].includes(t.status)) {
        db.prepare("UPDATE tasks SET status='awaiting_approval',updated_at=? WHERE id=?").run(now(),t.id);
        db.prepare("UPDATE approvals SET status='pending',resolved_at=NULL WHERE task_id=? AND status='approved'").run(t.id);
      }
      if (['running','stopping'].includes(t.status) && (scoped || input.mode !== 'full_access')) {
        for (const r of rows<{id: string}>('SELECT id FROM runs WHERE task_id=? AND status IN (\'running\',\'starting\',\'stopping\')',t.id)) try { deps.stopRun(r.id); } catch(e) { stopErrors.push(String(e)); }
      }
    }
    for (const planId of new Set(affected.map(t=>t.plan_id).filter((id): id is string=>!!id))) {
      const bound = row<{session_id:string}>('SELECT session_id FROM coordination_plan_briefs WHERE plan_id=?',planId);
      if (bound) { turn(session(bound.session_id),'apix','permission_changed','权限设置已更新。旧执行授权已失效，运行中的任务按停止请求处理；已派发计划可通过“调整需求”重新安排。'); checkpoint(bound.session_id); }
    }
    // 任何权限变更都会使旧授权失效，用户必须重新审查已派发计划
    memory.append(projectId,projectId,'permission.applied',{subject,policy,stopErrors});
    return {policy,stopErrors};
  }
  /**
   * assertExecution - 执行前断言（TOCTOU 复查的核心）
   * @param task - 待执行的任务
   * @param allowUnavailableEmployee - 是否允许停用的员工（自主修复时允许）
   * 检查：会话状态、版本号、授权令牌、自主交付策略、员工可用性
   */
  function assertExecution(task: Task,allowUnavailableEmployee=false) {
    const bound = row<{session_id: string; revision: number}>('SELECT session_id,revision FROM coordination_plan_briefs WHERE plan_id=?',task.plan_id);
    if (!bound) {
      // 直属执行须通过会话专用校验，旧接口另受其兼容开关控制。
      if(isSubagent(task.employee_id))throw new Error('子代理缺少主助手委派计划');
      if(deps.assertDirectExecution?.(task))return;
      if (process.env.APIX_LEGACY_API === '1') return;
      throw new Error('此任务没有 ApiX 已确认的需求，请在“主对话”重新描述并确认需求后再安排');
    }
    const s = session(bound.session_id);
    if (s.status !== 'running' || s.plan_id !== task.plan_id || s.revision !== bound.revision || s.confirmed_revision !== bound.revision) throw new Error('需求或计划已失效');
    permissions.assertGranted(task.id,task.project_id,task.employee_id);
    if(task.plan_id)deps.autonomy.assertPlan(task.plan_id,task.project_id);
    if (!allowUnavailableEmployee && !(isSubagent(task.employee_id) ? deps.scopedEmployee?.(task.employee_id) : deps.employees().some(e => e.id === task.employee_id))) throw new Error('员工已停用或运行时不可用');
  }
  function workerQuestionScope(task:Task){
    if(!task.plan_id||task.status!=='running')return null;
    const policy=workflow.get(task.project_id);
    if(!policy.enabled||!policy.employeeIds.includes(task.employee_id)||permissions.decision(task.project_id,task.employee_id)!=='allow')return null;
    const bound=row<{session_id:string;requirements_json:string}>(`SELECT b.session_id,b.requirements_json FROM coordination_plan_briefs b
      JOIN coordination_sessions s ON s.id=b.session_id WHERE b.plan_id=? AND s.archived_at IS NULL AND s.deleted_at IS NULL`,task.plan_id);
    if(!bound)return null;
    assertExecution(task);
    const autonomy=deps.autonomy.settings(task.project_id);
    return {sessionId:bound.session_id,requirements:JSON.parse(bound.requirements_json) as Requirements,workflowVersion:policy.version,
      autonomyVersion:autonomy.version,checks:autonomy.enabled?autonomy.checks:[]};
  }
  async function resolveWorkerQuestion(task:Task,request:unknown,scope:NonNullable<ReturnType<typeof workerQuestionScope>>,evidence:QuestionEvidence[],signal:AbortSignal){
    return await metered(task.project_id,()=>agent.reviewWorkerQuestion(request,evidence,{sessionId:scope.sessionId,projectId:task.project_id,purpose:'worker_question',signal}));
  }
  /** 工作项任务由 Bot 自己作答；返回 null 表示 Bot 不确定，由调用方交给 owner。 */
  async function resolveBotQuestion(task:Task,request:unknown,context:BotQuestionContext,signal:AbortSignal){
    return await metered(task.project_id,()=>agent.answerAsBot(request,context,{projectId:task.project_id,purpose:'bot_answer',signal}));
  }
  /** 获取当前正在运行的任务（用于监督指导） */
  function activeTask(sessionId: string, taskId: string, revision: unknown): {s: Session; task: Task} {
    const s = editable(sessionId, revision);
    const task = row<Task>('SELECT * FROM tasks WHERE id=? AND plan_id=?',taskId,s.plan_id);
    if (!task || task.status !== 'running') throw new Error('只能指导当前计划中正在运行的任务');
    assertExecution(task);
    return {s,task};
  }
  /** 用户向员工发送指导消息（消息落库与指导账本事件同事务；账本写失败时消息一并回滚） */
  function instructEmployee(sessionId: string, input: Record<string,unknown>) {
    if(input.requestId!==undefined&&!/^[a-zA-Z0-9:_-]{8,100}$/.test(String(input.requestId)))throw new Error('指导请求 ID 无效');
    const taskId = text(input.taskId,100); const content = text(input.content,2000);
    const {s,task} = activeTask(sessionId,taskId,input.revision);
    // 指导沿员工最近一条上报续链：人工介入不重置链路跳数，深链任务再次指导仍会被熔断
    const parent = row<{id:string}>("SELECT id FROM agent_messages WHERE task_id=? AND to_agent='apix-director' ORDER BY rowid DESC LIMIT 1",task.id)?.id;
    const message = transaction(() => {
      const sent = deps.sendMessage({projectId:s.project_id,taskId:task.id,from:'apix-director',to:task.employee_id,type:'event',idempotencyKey:`user-guidance:${input.requestId===undefined?randomUUID():text(input.requestId,100)}`,timeoutMs:3600000,parentMessageId:parent,payload:{kind:'guidance',source:'user',content,requirementRevision:s.revision}});
      if (sent.chainCapped) {
        turn(s,'apix','worker_attention',`消息链跳数已达上限（hop=${sent.hop}），本次指导未投递；请核对员工间派活链路，或使用“中途调整”修改目标。`);
        checkpoint(sessionId);
      } else if (sent.status !== 'rejected') {
        turn(s,'user','worker_guidance',`向员工补充：${content}`);
        memory.append(s.project_id,s.id,'guidance.sent',{taskId,messageId:sent.id,source:'user',content},'user');
        checkpoint(sessionId);
      }
      // rejected：拦截记录（消息+事件）随事务提交保留，错误在提交后抛出
      return sent;
    });
    if (message.chainCapped) return details(sessionId);
    if (message.status === 'rejected') throw new Error('指导消息被监督规则拒绝');
    return details(sessionId);
  }
  /**
   * superviseWorkerMessage - 监督员工进度报告
   * @param messageId - 消息 ID
   * 设计意图：3 次指导后自动 escalate，防止无限循环；
   *   使用 INSERT OR IGNORE 实现幂等处理。
   */
  async function superviseWorkerMessage(messageId: string) {
    const message = row<{id:string;project_id:string;task_id:string|null;from_agent:string;to_agent:string;type:string;payload:string;status:string}>('SELECT * FROM agent_messages WHERE id=?',messageId);
    if (!message || !message.task_id || message.to_agent !== 'apix-director' || message.type !== 'event' || message.status === 'rejected') return;
    let payload: Record<string,unknown>;
    try { payload = object(JSON.parse(message.payload)); } catch { return; }
    if (payload.kind !== 'progress_update' || typeof payload.summary !== 'string' || !payload.summary.trim()) return;
    const summary = payload.summary.trim().slice(0,2000); const blocked = payload.blocked === true;
    const task = row<Task>('SELECT * FROM tasks WHERE id=?',message.task_id);
    const bound = task?.plan_id ? row<{session_id:string;revision:number;requirements_json:string}>('SELECT * FROM coordination_plan_briefs WHERE plan_id=?',task.plan_id) : undefined;
    if (!task || !bound || task.employee_id !== message.from_agent || task.project_id !== message.project_id) return;
    const s = session(bound.session_id);
    if (s.plan_id !== task.plan_id || s.revision !== bound.revision || s.status !== 'running' || task.status !== 'running') return;
    try { assertExecution(task); } catch { return; }
    const claimed = db.prepare("INSERT OR IGNORE INTO apix_guidance(message_id,task_id,status,summary,updated_at) VALUES (?,?,'processing',?,?)").run(messageId,task.id,summary,now());
    if (!claimed.changes) return;
    try {
      let decision:Awaited<ReturnType<typeof agent.guide>> = {action:'observe',focus:'verification',mode:'rules'};
      if (blocked) {
        const count = row<{n:number}>("SELECT COUNT(*) AS n FROM apix_guidance WHERE task_id=? AND action='guide' AND status='sent'",task.id)?.n ?? 0;
        decision = count >= 3 ? {action:'escalate',focus:'verification',mode:'rules'} : await metered(s.project_id,()=>agent.guide(JSON.parse(bound.requirements_json) as Requirements,task.prompt,{summary,blocked},{sessionId:s.id,projectId:s.project_id,purpose:'discussion'}));
      }
      const current = session(bound.session_id);
      const liveTask = row<Task>('SELECT * FROM tasks WHERE id=?',task.id);
      if (!liveTask || current.plan_id !== task.plan_id || current.revision !== bound.revision || current.status !== 'running' || liveTask.status !== 'running') throw new Error('任务状态或用户需求已变化');
      assertExecution(liveTask);
      const requirements = JSON.parse(bound.requirements_json) as Requirements;
      let outboundId: string | null = null;
      let action = decision.action;
      if (action === 'guide') {
        const focus = decision.focus === 'scope' ? `范围：${requirements.scope}` : decision.focus === 'verification' ? `验收：${requirements.acceptance}` : decision.focus === 'delivery' ? `交付物：${requirements.deliverable}` : `继续核对当前已批准任务及其前置交付物：${task.prompt}`;
        const content = `ApiX 根据你的进度报告提醒：请仅在已批准任务范围内继续。${focus} 若存在新需求或权限问题，请上报阻塞。`;
        const sent = deps.sendMessage({projectId:s.project_id,taskId:task.id,from:'apix-director',to:task.employee_id,type:'event',idempotencyKey:`apix-guidance:${message.id}`,correlationId:message.id,parentMessageId:message.id,timeoutMs:3600000,payload:{kind:'guidance',source:'apix',focus:decision.focus,content,requirementRevision:s.revision}});
        if (sent.chainCapped) { turn(current,'apix','worker_attention',`消息链跳数已达上限（hop=${sent.hop}），本次指导未投递；请核对员工间派活链路，或使用“中途调整”修改目标。`); checkpoint(current.id); throw new Error('消息链跳数超上限，指导未投递'); }
        if (sent.status === 'rejected') throw new Error('指导消息被监督规则拒绝');
        outboundId = sent.id;
        turn(current,'apix','worker_guidance',`员工报告：${summary}\nApiX 指导：${content}`);
      } else if (action === 'escalate') {
        turn(current,'apix','worker_attention',`员工报告阻塞或指导次数已达上限：${summary}\n请向员工补充当前任务说明，或使用“中途调整”修改目标。`);
      } else {
        turn(current,'apix','worker_progress',`已收到员工进度：${summary}`);
      }
      db.prepare("UPDATE apix_guidance SET status=?,action=?,focus=?,outbound_id=?,updated_at=? WHERE message_id=?").run(action === 'guide' ? 'sent' : 'recorded',action,decision.focus,outboundId,now(),messageId);
      memory.append(s.project_id,s.id,'guidance.decided',{taskId:task.id,reportMessageId:messageId,outboundId,action,focus:decision.focus,mode:decision.mode,summary});
      checkpoint(s.id);
    } catch (error) {
      db.prepare("UPDATE apix_guidance SET status='skipped',summary=?,updated_at=? WHERE message_id=?").run(`${summary}\n${String(error instanceof Error ? error.message : error).slice(0,300)}`,now(),messageId);
      memory.append(s.project_id,s.id,'guidance.skipped',{taskId:task.id,reportMessageId:messageId,error:String(error)});
    }
  }
  /**
   * superviseActiveRuns - 主动请求沉默员工的进度报告
   * @param staleAfterMs - 超时阈值（默认 60 秒）
   * 设计意图：对运行中但长时间无报告的员工主动发送进度请求。
   */
  function superviseActiveRuns(staleAfterMs = 60000,waiting:(runId:string)=>boolean=()=>false) {
    for (const active of rows<{run_id:string;task_id:string;started_at:string;session_id:string}>('SELECT r.id AS run_id,r.task_id,r.started_at,b.session_id FROM runs r JOIN tasks t ON t.id=r.task_id JOIN coordination_plan_briefs b ON b.plan_id=t.plan_id WHERE r.status=\'running\' AND t.status=\'running\'')) {
      if(waiting(active.run_id))continue;
      if (Date.now() - Date.parse(active.started_at) < staleAfterMs) continue;
      const task = row<Task>('SELECT * FROM tasks WHERE id=?',active.task_id)!;
      const s = session(active.session_id);
      try {
        assertExecution(task);
        const latestReport = row<{id:string;created_at:string}>('SELECT id,created_at FROM agent_messages WHERE task_id=? AND from_agent=? AND to_agent=\'apix-director\' AND type=\'event\' ORDER BY created_at DESC LIMIT 1',task.id,task.employee_id);
        if (latestReport && Date.now() - Date.parse(latestReport.created_at) < staleAfterMs) continue;
        // 定时复查沿员工最近上报续链，不重置链路跳数
        const sent = deps.sendMessage({projectId:s.project_id,taskId:task.id,from:'apix-director',to:task.employee_id,type:'event',idempotencyKey:`apix-status-request:${active.run_id}`,timeoutMs:3600000,parentMessageId:latestReport?.id,payload:{kind:'progress_request',source:'apix',content:'请报告当前任务的真实进度、已有检查结果和阻塞情况。仅汇报已有结果；没有相关变更时无需重跑检查。未阻塞就继续执行或提交结果，无需等待回复。遇到新需求或权限问题时不要自行扩大任务范围。'}});
        if (sent.chainCapped) { turn(s,'apix','worker_attention',`消息链跳数已达上限（hop=${sent.hop}），进度复查请求未投递；请核对员工间派活链路，或使用“中途调整”修改目标。`); checkpoint(s.id); continue; }
        if (sent.status === 'rejected' || sent.duplicate) continue;
        turn(s,'apix','progress_requested',`ApiX 已主动向员工请求进度：${task.prompt.slice(0,120)}`);
        memory.append(s.project_id,s.id,'guidance.progress_requested',{taskId:task.id,runId:active.run_id,messageId:sent.id});
        checkpoint(s.id);
      } catch (error) {
        memory.append(s.project_id,s.id,'guidance.monitor_failed',{taskId:task.id,runId:active.run_id,error:String(error)});
      }
    }
  }
  /** 记录任务事件（任务/会话两条账本事件与快照同事务落库；通知回调在提交后触发） */
  function recordTask(taskId: string, kind: string, payload: unknown) {
    const t = row<Task>('SELECT * FROM tasks WHERE id=?',taskId); if (!t) return;
    const b = t.plan_id ? row<{session_id: string}>('SELECT session_id FROM coordination_plan_briefs WHERE plan_id=?',t.plan_id) : undefined;
    transaction(() => {
      memory.append(t.project_id,taskId,kind,payload);
      if (b) { memory.append(t.project_id,b.session_id,kind,{taskId,payload}); checkpoint(b.session_id); }
    });
    if (b) deps.onTaskEvent?.(b.session_id,kind);
  }
  /** 校验任务是否可重试（状态、版本、权限检查） */
  function assertRetry(taskId:string,input:Record<string,unknown>) {
    const task=row<Task>('SELECT * FROM tasks WHERE id=?',taskId);
    const bound=task?.plan_id ? row<{session_id:string;revision:number}>('SELECT * FROM coordination_plan_briefs WHERE plan_id=?',task.plan_id) : null;
    if(!task || !bound || !['queued','failed','cancelled','unknown','needs_revision','blocked'].includes(task.status))throw new Error('只能恢复当前 ApiX 计划中的排队、失败、中断或待修改任务');
    if(isSubagent(task.employee_id))throw new Error('子代理任务只能通过主助手重新委派');
    const s=editable(bound.session_id,input.revision);
    if(s.status!=='running' || s.plan_id!==task.plan_id || s.revision!==bound.revision || s.confirmed_revision!==bound.revision)throw new Error('原需求或计划已失效，请重新安排');
    const employeeId=input.employeeId===undefined?task.employee_id:text(input.employeeId,100);
    const employee=deps.employees().find(e=>e.id===employeeId);
    if(!employee || permissions.decision(s.project_id,employeeId)==='deny')throw new Error('员工不可用或只读权限不允许重试');
    return {s,task,employee};
  }
  /** 自动重新分配排队任务到替代员工（自主交付模式下） */
  function reassignPending(taskId:string,employeeId:string){const task=row<Task>('SELECT * FROM tasks WHERE id=?',taskId);if(!task || isSubagent(task.employee_id) || task.status!=='queued' || row('SELECT id FROM runs WHERE task_id=? LIMIT 1',taskId))throw new Error('仅允许自动调整尚未运行的排队任务');assertExecution(task,true);const approved=workflow.get(task.project_id);const employee=deps.employees().find(e=>e.id===employeeId);if(!employee || !approved.employeeIds.includes(employeeId)||permissions.decision(task.project_id,employeeId)!=='allow'||!deps.scheduling.candidates(task.project_id,deps.scheduling.taskSpec(taskId)).some(c=>c.employeeId===employeeId&&c.eligible&&!c.waiting))throw new Error('替代员工不满足当前授权和调度条件');transaction(()=>{permissions.grant(taskId,task.project_id,employeeId,'policy');deps.scheduling.approveBinding(taskId,task.project_id,employeeId);db.prepare('UPDATE tasks SET employee_id=?,runtime=?,queue_reason=NULL,updated_at=? WHERE id=?').run(employeeId,employee.runtime,now(),taskId);recordTask(taskId,'autonomy.pending_replanned',{previousEmployeeId:task.employee_id,employeeId,scope:'原模块、接口和依赖保持一致'});});}
  /**
   * authorizeRetry - 授权任务重试/修复
   * @param taskId - 任务 ID
   * @param input - 包含 revision、employeeId、workspaceFingerprint
   * @param source - 授权来源（user/policy）
   * @param repairPrompt - 修复指令（可选）
   * @returns 审批 ID 和会话 ID
   */
  function authorizeRetry(taskId:string,input:Record<string,unknown>,source:'user'|'policy'='user',repairPrompt?:string,relayDigest?:string) {
    const {s,task,employee}=assertRetry(taskId,input);
    if(source==='policy' && (!workflow.get(s.project_id).enabled || !workflow.get(s.project_id).employeeIds.includes(employee.id) || permissions.decision(s.project_id,employee.id)!=='allow'))throw new Error('自动修复员工授权已失效');
    const prompt=repairPrompt===undefined?task.prompt:text(repairPrompt,10000);
    const approvalId=randomUUID();const project=row<{path:string}>('SELECT path FROM projects WHERE id=?',s.project_id)!;
    const repository=row<{path:string}>('SELECT path FROM project_repositories WHERE id=? AND project_id=?',(task as Task & {repository_id?:string}).repository_id ?? '',s.project_id);
    transaction(()=>{
      permissions.grant(task.id,s.project_id,employee.id,source);
      deps.scheduling.approveBinding(task.id,s.project_id,employee.id);
      db.prepare("UPDATE approvals SET status='revoked',resolved_at=? WHERE task_id=? AND status IN ('pending','approved')").run(now(),task.id);
      db.prepare("UPDATE tasks SET prompt=?,employee_id=?,runtime=?,status='awaiting_approval',queue_reason=NULL,recovery_fingerprint=?,delivery_commit=NULL,delivery_fingerprint=NULL,updated_at=? WHERE id=?").run(prompt,employee.id,employee.runtime,typeof input.workspaceFingerprint==='string'?input.workspaceFingerprint:null,now(),task.id);
      db.prepare('INSERT INTO approvals(id,task_id,action,status,created_at,target_path,prompt_hash) VALUES (?,?,?,?,?,?,?)').run(approvalId,task.id,'start-agent-in-project','pending',now(),repository?.path ?? project.path,createHash('sha256').update(prompt).digest('hex'));
      if (relayDigest) memory.append(s.project_id,task.id,'task.relay_authorized',{approvalId,digest:relayDigest},'user');
      turn(s,source==='user'?'user':'apix','retry_approved',source==='policy'?`ApiX 已安排 ${employee.name} 修复当前任务，保留已有代码；修复进度、运行记录和验证结果见工作详情。`:`检查工作区和原进程后，用户重新批准员工 ${employee.name} 执行修复：${prompt}`);checkpoint(s.id);
    });
    return {approvalId,sessionId:s.id};
  }
  /** 获取会话的事件溯源时间线（[→ 见 memory.ts stateAt()]） */
  function timeline(id: string, at?: number) { const s = session(id); return memory.stateAt(s.project_id,id,at); }
  /** 获取 ApiX 模型配置 */
  function getSettings() { return row<{provider: string; model: string; baseUrl: string; apiType: string; apiKeyEnv: string;contextWindow:number|null}>("SELECT context_window AS contextWindow,provider,model,base_url AS baseUrl,api_type AS apiType,api_key_env AS apiKeyEnv FROM apix_manager_settings WHERE id=1") ?? { provider:'',model:'',baseUrl:'',apiType:'openai-completions',apiKeyEnv:'' }; }
  /** 保存 ApiX 模型配置（provider/model/baseUrl/apiType/apiKey/contextWindow） */
  function saveSettings(input: Record<string, unknown>) {
    if(busy.has('manager-connection-test'))throw new Error('模型连接测试进行中，请完成后再保存配置');
    const provider = String(input.provider ?? '').trim(); const model = String(input.model ?? '').trim();
    const baseUrl = String(input.baseUrl ?? '').trim(); const apiType = String(input.apiType ?? 'openai-completions').trim(); let apiKeyEnv = String(input.apiKeyEnv ?? '').trim();
    const apiKey=typeof input.apiKey==='string'?input.apiKey.trim():'';
    if(input.apiKey!==undefined && typeof input.apiKey!=='string')throw new Error('API Key 必须是文本');
    const validation = validateModelConfig({provider, model, baseUrl, apiType, apiKeyEnv:apiKey?'APIX_MANAGER_KEY_PENDING':apiKeyEnv});
    if (!validation.valid) throw new Error(validation.error);
    const window=input.contextWindow==null?null:Number(input.contextWindow);if(window!==null&&(!Number.isSafeInteger(window)||window<4096||window>1000000))throw new Error('上下文窗口无效');
    if(apiKey){if(!deps.saveModelKey)throw new Error('模型密钥存储不可用');apiKeyEnv=deps.saveModelKey(apiKey);}
    db.prepare('INSERT INTO apix_manager_settings(id,provider,model,base_url,api_type,api_key_env,context_window) VALUES (1,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET provider=excluded.provider,model=excluded.model,base_url=excluded.base_url,api_type=excluded.api_type,api_key_env=excluded.api_key_env,context_window=excluded.context_window').run(baseUrl ? 'apix-custom' : provider,model,baseUrl,apiType,apiKeyEnv,window);
    return getSettings();
  }
  /** 测试模型连接（发送连接测试提示词，验证推理链路通畅） */
  async function testModelConnection(input:Record<string,unknown>) {
    if(input.approved!==true)throw new Error('测试会调用模型并可能产生费用，请先明确批准');
    const projectId=text(input.projectId,100);
    if(!row('SELECT id FROM projects WHERE id=?',projectId))throw new Error('项目不存在');
    const settings=getSettings();const expected=object(input.settings);
    if(Object.entries(settings).some(([key,value])=>expected[key]!==value))throw new Error('模型配置已变化，请先保存并刷新后测试');
    const key='manager-connection-test';if(busy.has(key))throw new Error('模型连接测试进行中，请勿重复测试');
    busy.add(key);const started=Date.now();
    try{
      await metered(projectId,()=>agent.testConnection(projectId,randomUUID()));
      const result={projectId,settings,durationMs:Date.now()-started,toolsEnabled:false};
      memory.append(projectId,projectId,'manager.connection_test',{durationMs:result.durationMs,provider:settings.provider,model:settings.model,toolsEnabled:false},'user');
      return result;
    }finally{busy.delete(key);}
  }
  /** 质量审查（调用 LLM 对照契约检查交付证据） */
  async function qualityReview(projectId:string,sessionId:string,architecture:Architecture,moduleId:string,evidence:unknown){const s=session(sessionId);if(s.project_id!==projectId)throw new Error('审查会话不属于当前项目');return await metered(projectId,()=>agent.review(requirementsOf(s),architecture,moduleId,evidence,{sessionId,projectId,purpose:'quality'}));}
  /**
   * delivered - 确认交付完成（→ completed）
   * 前置条件：所有任务已 accepted，自主交付计划已 completed
   */
  function delivered(sessionId:string,planId:string){const s=session(sessionId);if(s.plan_id!==planId || !tasksOf(s).every(t=>t.status==='accepted') || row<{state:string}>('SELECT state FROM autonomy_plans WHERE plan_id=?',planId)?.state!=='completed')throw new Error('当前目标尚未完成系统验收');transaction(()=>{db.prepare("UPDATE coordination_sessions SET status='completed',updated_at=? WHERE id=?").run(now(),sessionId);turn(session(sessionId),'apix','delivery_completed','全部模块和系统集成已通过实际检查与 ApiX 自审，交付版本已冻结。成果保存在托管工作区，代码差异、验收证据和修复记录见工作详情。');checkpoint(sessionId);});}
  return {collaborationActivity,delivered,reassignPending,qualityReview,testModelConnection,workerQuestionScope,resolveWorkerQuestion,resolveBotQuestion, workflowSettings:workflow.get,saveWorkflow:workflow.save,stopSession,createSession, answerSession, discuss, setInteractionMode, confirmSession, dispatchSession, delegateSubagent, reviseSession, editPlan, runPlanningMeeting,applyPlanningMeeting,changePolicy, assertExecution, recordTask, instructEmployee, superviseWorkerMessage, superviseActiveRuns,assertRetry,authorizeRetry,
    listSessions: (projectId: string, summary = false) => rows<Session>('SELECT * FROM coordination_sessions WHERE project_id=? AND archived_at IS NULL AND deleted_at IS NULL ORDER BY updated_at DESC,rowid DESC',projectId).map(s=>summary ? {id:s.id,title:s.title,project_id:s.project_id,plan_id:s.plan_id,status:s.status,derivedStatus:derivedStatus(s,tasksOf(s)),discussionIssue:discussionIssue(s)} : details(s.id)),
    sessionDetails: details, timeline, getSettings, saveSettings };
}
