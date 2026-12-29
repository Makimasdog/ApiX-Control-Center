import {redactRelayText} from '../../dist/src/coordination/team-relay/handoff.js';
import {relayPreview, relayDigest} from './task-relay.mjs';
import {redactHandoffText} from '../../dist/src/agents/session-handoff.js';
import {isSubagent} from '../../dist/src/coordination/permissions.js';

/**
 * 任务异常恢复与就地处理 - 把「状态未知 / 失败 / 阻塞 / 冲突 / 待交互」收敛到可核实的后端动作
 *
 * 安全边界：
 * 1. 绝不凭失联假定进程已停止；自动收敛只认「本服务不再管理 + 退出码已记录或 OS ESRCH」硬证据。
 * 2. 绝不向 PID 发送任何信号：仅用 process.kill(pid, 0) 做存活探测（PID 仍存活可能是复用，需人工确认）。
 *    真正停止运行只走既有 stopRun（中断本服务持有的活跃句柄），不按 PID 杀进程。
 * 3. 确认停止 / 放弃 / 重试前校验本服务仍活跃句柄（running / preparingRuns / runtime handles），拒绝伪造停止。
 * 4. 所有写操作受只读权限与目标员工 deny 权限约束；状态迁移用 CAS，重复调用幂等返回 alreadyHandled。
 * 5. 旧运行结束后拒收未投递指导与队列投递，避免把旧消息重放进新运行产生副作用。
 */
const RETRYABLE = new Set(['failed', 'unknown', 'needs_revision', 'blocked', 'cancelled']);
const ABANDONABLE = new Set(['failed', 'unknown', 'stopping', 'needs_revision', 'blocked', 'planned', 'queued', 'awaiting_approval']);
const OPEN_GATE_CAP = 200;

export function createTaskRecoveryActions(deps) {
  const {
    db, row, rows, now, permissions, runtimeController, isManagedActive,
    createTask, recoverTask, inspectTaskDelivery, decisionGates, scheduling,
    changeBus, recordTask, appendMessageEvent, scheduleDependents, pumpTasks,
  } = deps;

  function fail(message, code = 'RECOVERY_REJECTED', statusCode = 400) {
    const error = new Error(message);
    error.statusCode = statusCode;
    error.code = code;
    throw error;
  }

  function getTask(taskId) {
    const task = row('SELECT t.*,e.name AS employee_name FROM tasks t LEFT JOIN employees e ON e.id=t.employee_id WHERE t.id=?', taskId);
    if (!task) fail('任务不存在', 'TASK_NOT_FOUND', 404);
    return task;
  }

  function assertWritable(projectId) {
    if (permissions.get(projectId).mode === 'read_only') fail('当前项目处于只读模式，不能执行恢复、放弃或重试操作', 'PROJECT_READ_ONLY', 403);
  }

  function assertEmployeeAllowed(projectId, employeeId) {
    const employee = row('SELECT id,runtime,name,enabled,deleted_at FROM employees WHERE id=?', employeeId);
    if (!employee || !employee.enabled || employee.deleted_at) fail('所选执行 Agent 不存在或已停用', 'EMPLOYEE_UNAVAILABLE');
    if (permissions.decision(projectId, employeeId) === 'deny') fail('所选 Agent 在当前项目权限为拒绝或只读，不能用于执行恢复任务', 'EMPLOYEE_DENIED', 403);
    return employee;
  }

  function probePid(pid) {
    if (!pid || !Number.isInteger(Number(pid)) || Number(pid) <= 0) return null;
    try {
      process.kill(Number(pid), 0);
      return true;
    } catch (error) {
      return error && error.code === 'ESRCH' ? false : true;
    }
  }

  function latestRunOf(taskId) {
    return row('SELECT * FROM runs WHERE task_id=? ORDER BY rowid DESC LIMIT 1', taskId) ?? null;
  }

  function handoffOf(taskId) {
    const h = row('SELECT status,report FROM code_handoffs WHERE task_id=?', taskId);
    if (!h) return {status: null, conflicts: []};
    let report = {};
    try { report = JSON.parse(h.report || '{}'); } catch { report = {}; }
    return {status: h.status, conflicts: Array.isArray(report.conflicts) ? report.conflicts.map(String).slice(0, 50) : []};
  }

  function parseJson(value, fallback) {
    try { return value ? JSON.parse(value) : fallback; } catch { return fallback; }
  }

  function pendingInteractionsOf(runId) {
    if (!runId) return [];
    return rows("SELECT * FROM agent_runtime_interactions WHERE run_id=? AND state='pending' AND expires_at>? ORDER BY rowid LIMIT 20", runId, now())
      .map(item => ({
        id: item.id,
        kind: item.kind,
        permissionVersion: item.permission_version,
        expiresAt: item.expires_at,
        request: parseJson(item.payload_json, {}),
      }));
  }

  function getState(taskId) {
    const task = getTask(taskId);
    const run = latestRunOf(taskId);
    const managedActive = run ? Boolean(isManagedActive(run.id)) : false;
    const processMayExist = probePid(run && run.pid);
    const hasExitCode = Boolean(run && run.exit_code !== null && run.exit_code !== undefined);
    const definitelyExited = Boolean(run && !managedActive && (hasExitCode || processMayExist === false));
    const handoff = handoffOf(task.id);
    const binding = row('SELECT session_id,revision FROM coordination_plan_briefs WHERE plan_id=?', task.plan_id || '');
    const pendingApprovals = rows("SELECT id,action,status,created_at FROM approvals WHERE task_id=? AND status='pending' ORDER BY rowid", task.id);
    const interactions = run && ['running', 'starting', 'stopping'].includes(run.status) ? pendingInteractionsOf(run.id) : [];

    let stopAssessment = '';
    if (managedActive) stopAssessment = '本服务仍在运行并管理该进程，不能直接标记为已停止；请先点击「停止本轮」并等待进程退出。';
    else if (!run) stopAssessment = '该任务尚无运行记录，可直接重试、换 Agent 或取消。';
    else if (definitelyExited) stopAssessment = hasExitCode
      ? '原运行已记录真实退出码（exit code ' + run.exit_code + '）且当前无活跃托管进程，可以安全结束。'
      : '操作系统探测确认原进程 PID 已不存在（ESRCH）且本服务无活跃句柄，可以安全结束。';
    else if (processMayExist === true) stopAssessment = '原进程 PID 仍在响应探测：可能仍在运行，也可能是 PID 已被系统复用。请勿直接重试，请先人工核实或确认已停止。';
    else stopAssessment = '原运行缺少 PID 与退出码等硬证据（常见于旧数据或启动前中断），仅凭失联不能假定停止，需要人工确认已停止。';

    const superseding = row('SELECT id,status FROM tasks WHERE resumes_task_id=? ORDER BY rowid DESC LIMIT 1', task.id);
    return {
      taskId: task.id,
      projectId: task.project_id,
      status: task.status,
      conversationId: task.conversation_id ?? null,
      planId: task.plan_id ?? null,
      employeeId: task.employee_id ?? null,
      employeeName: task.employee_name ?? null,
      runtime: task.runtime,
      prompt: task.prompt,
      updatedAt: task.updated_at,
      latestRun: run ? {
        id: run.id,
        status: run.status,
        statusSource: run.status_source ?? null,
        pid: run.pid ?? null,
        exitCode: run.exit_code ?? null,
        stopEvidence: run.stop_evidence ?? null,
        startedAt: run.started_at ?? null,
        endedAt: run.ended_at ?? null,
        runtimePhase: run.runtime_phase ?? null,
      } : null,
      managedActive,
      processMayExist,
      definitelyExited,
      stopAssessment,
      autoConcludable: (task.status === 'unknown' || task.status === 'stopping') && definitelyExited,
      pendingApprovals,
      pendingInteractions: interactions,
      handoffStatus: handoff.status,
      conflicts: handoff.conflicts,
      canPlanRecover: Boolean(task.plan_id && binding),
      canDirectRetry: Boolean(!task.plan_id && task.conversation_id),
      supersedingTaskId: superseding && superseding.id !== task.id ? superseding.id : null,
    };
  }

  function openGatesForTask(taskId) {
    return rows("SELECT id FROM decision_gates WHERE task_id=? AND state='open' ORDER BY created_at LIMIT ?", taskId, OPEN_GATE_CAP);
  }

  function closeGatesForTask(taskId, note, projectId) {
    let closed = 0;
    for (const gate of openGatesForTask(taskId)) {
      try {
        const result = decisionGates.resolve(gate.id, {answeredBy: 'person', note});
        if (result && result.changed) closed += 1;
      } catch { /* 单张门并发已被处理时继续收尾其余 */ }
    }
    try { decisionGates.clearFailures(taskId); } catch { /* 计数清理不影响主结果 */ }
    changeBus.emit({projectId, kind: 'decision-gate'});
    return closed;
  }

  function rejectStaleDeliveries(taskId, runId, at) {
    db.prepare("UPDATE agent_messages SET status='rejected',error='原运行已结束，不再重放旧指导',completed_at=? WHERE target_task_id=? AND status IN ('queued','delivered','processing')").run(at, taskId);
    if (runId) {
      db.prepare("UPDATE agent_runtime_deliveries SET state='cancelled',updated_at=? WHERE run_id=? AND state IN ('saved','queued')").run(at, runId);
      db.prepare("UPDATE agent_runtime_interactions SET state='invalidated' WHERE run_id=? AND state='pending'").run(runId);
    }
  }

  function settleRunQuietly(runId) {
    try { scheduling.settle(runId, null); } catch { /* 结算异常不回滚已确认的状态 */ }
  }

  function notifyTaskStatus(task, status, runId, reason) {
    const payload = {taskId: task.id, runId: runId ?? null, status, reason};
    try { recordTask(task.id, 'task.status_changed', {status, reason, ...(runId ? {runId} : {})}); } catch { /* 账本失败不回滚主状态 */ }
    if (appendMessageEvent) {
      try { appendMessageEvent(task.project_id, null, 'agent.status', task.employee_id || 'system', payload); } catch { /* SSE 唤醒失败不影响结果 */ }
    }
    changeBus.emit({projectId: task.project_id, kind: 'task', taskId: task.id});
  }

  /** 内部共用：把已核实/人工确认停止的任务收敛到 cancelled（退入历史并解锁直聊），幂等。 */
  function concludeStoppedTask(task, state, {source, note}) {
    if (state.managedActive) fail('本服务仍在运行该进程，请先停止并等待退出后再标记结束');
    const at = now();
    let changed = false;
    db.exec('BEGIN');
    try {
      const updated = db.prepare("UPDATE tasks SET status='cancelled',updated_at=? WHERE id=? AND status IN ('unknown','stopping')").run(at, task.id);
      if (!updated.changes) {
        db.exec('ROLLBACK');
        return false;
      }
      if (state.latestRun) {
        db.prepare("UPDATE runs SET status='cancelled',status_source=?,stop_evidence='user-confirmed',ended_at=COALESCE(ended_at,?),finalized_at=COALESCE(finalized_at,?) WHERE id=? AND status IN ('unknown','stopping','starting','running')")
          .run(source, at, at, state.latestRun.id);
      }
      rejectStaleDeliveries(task.id, state.latestRun ? state.latestRun.id : null, at);
      db.exec('COMMIT');
      changed = true;
    } catch (error) {
      try { db.exec('ROLLBACK'); } catch { /* 已回滚 */ }
      throw error;
    }
    if (changed) {
      if (state.latestRun) settleRunQuietly(state.latestRun.id);
      closeGatesForTask(task.id, note, task.project_id);
      notifyTaskStatus(task, 'cancelled', state.latestRun ? state.latestRun.id : null, source);
      if (task.plan_id) { try { Promise.resolve(scheduleDependents(task.id)).catch(() => {}); } catch { /* 忽略调度推进异常 */ } }
    }
    return changed;
  }

  async function doVerify(task, state) {
    if ((task.status === 'unknown' || task.status === 'stopping') && state.autoConcludable) {
      const changed = concludeStoppedTask(task, state, {
        source: 'verified-process-exited',
        note: '核实状态确认原进程已退出，任务已自动安全结束',
      });
      return {
        ok: true, action: 'verify', changed, autoResolved: true,
        message: changed ? '已核实原进程确实退出，已自动安全结束任务、消退提醒并解锁对话。' : '任务已被并发请求处理，当前状态已同步。',
        state: getState(task.id),
      };
    }
    return {ok: true, action: 'verify', changed: false, autoResolved: false, message: state.stopAssessment, state: getState(task.id)};
  }

  function doConfirmStopped(task, input, state) {
    if (task.status === 'cancelled' && !state.managedActive) {
      return {ok: true, action: 'confirm-stopped', changed: false, alreadyHandled: true, message: '该任务此前已安全结束，重复确认不会重复改写记录。', state: getState(task.id)};
    }
    if (!['unknown', 'stopping'].includes(task.status)) fail('当前任务不在待确认停止状态，请刷新查看最新状态');
    if (input.runId && (!state.latestRun || input.runId !== state.latestRun.id)) fail('最新运行记录已变化，请重新核实后再确认');
    if (state.managedActive) fail('本服务仍在运行该进程，请先点击「停止本轮」并等待退出，不能直接标记已停止', 'PROCESS_STILL_ACTIVE', 409);
    if (input.confirmedStopped !== true) fail('请明确确认原进程已停止后再继续；系统不会仅凭失联假定停止', 'CONFIRMATION_REQUIRED');
    const changed = concludeStoppedTask(task, state, {
      source: 'user-confirmed-stopped',
      note: '人工确认原进程已停止，任务安全结束并解锁对话',
    });
    return {
      ok: true, action: 'confirm-stopped', changed,
      alreadyHandled: !changed,
      message: changed ? '已确认原进程停止，任务已安全结束并移入历史，对话与决策门已同步解锁。' : '该任务已被并发请求结束，当前状态已同步。',
      state: getState(task.id),
    };
  }

  function doAbandon(task, input, state) {
    if (task.status === 'cancelled') {
      return {ok: true, action: 'abandon', changed: false, alreadyHandled: true, message: '该任务已取消，无需重复放弃。', state: getState(task.id)};
    }
    if (task.status === 'rejected') {
      return {ok: true, action: 'abandon', changed: false, alreadyHandled: true, message: '该任务审批已被拒绝并退入历史，无需重复操作。', state: getState(task.id)};
    }
    if (state.managedActive) fail('该任务仍有活跃进程由本服务管理，请先停止运行再放弃', 'PROCESS_STILL_ACTIVE', 409);
    if (!ABANDONABLE.has(task.status)) fail('当前状态不能直接放弃，请先停止运行中的进程');
    const confirmedWay = task.status === 'unknown' || task.status === 'stopping';
    if (confirmedWay && input.confirmedStopped !== true && !state.definitelyExited) {
      fail('状态未知的任务放弃前须确认原进程已停止（可先点「核实状态」自动核实）', 'CONFIRMATION_REQUIRED');
    }
    return finishAbandon(task, state, confirmedWay ? 'confirmed' : 'direct');
  }

  function finishAbandon(task, state, how) {
    const at = now();
    let changed = false;
    db.exec('BEGIN');
    try {
      const updated = db.prepare('UPDATE tasks SET status=\'cancelled\',updated_at=? WHERE id=? AND status=?').run(at, task.id, task.status);
      if (updated.changes) {
        db.prepare("UPDATE approvals SET status='revoked',resolved_at=? WHERE task_id=? AND status='pending'").run(at, task.id);
        if (state.latestRun && state.latestRun.status === 'unknown') {
          db.prepare("UPDATE runs SET status='cancelled',status_source='abandon-confirmed',ended_at=COALESCE(ended_at,?),finalized_at=COALESCE(finalized_at,?) WHERE id=?").run(at, at, state.latestRun.id);
        }
        rejectStaleDeliveries(task.id, state.latestRun ? state.latestRun.id : null, at);
        changed = true;
      }
      db.exec('COMMIT');
    } catch (error) {
      try { db.exec('ROLLBACK'); } catch { /* 已回滚 */ }
      throw error;
    }
    if (!changed) {
      return {ok: true, action: 'abandon', changed: false, alreadyHandled: true, message: '任务状态已变化，无需重复处理。', state: getState(task.id)};
    }
    if (state.latestRun) settleRunQuietly(state.latestRun.id);
    closeGatesForTask(task.id, '任务已取消或放弃，相关待办提醒同步收起', task.project_id);
    notifyTaskStatus(task, 'cancelled', state.latestRun ? state.latestRun.id : null, how === 'direct' ? 'user-abandoned' : 'abandon-confirmed');
    if (task.plan_id) {
      try { Promise.resolve(scheduleDependents(task.id)).catch(() => {}); } catch { /* 忽略 */ }
    }
    try { pumpTasks(); } catch { /* 队列复核失败不回滚取消 */ }
    return {ok: true, action: 'abandon', changed: true, message: '已放弃并退入历史归档，看板提醒和决策队列已同步消退。', state: getState(task.id)};
  }

  function assertRelayStopped(task, state) {
    if (state.managedActive) fail('原运行仍在执行', 'PROCESS_STILL_ACTIVE', 409);
    const run = state.latestRun;
    const terminal = !run || ['failed','cancelled','completed'].includes(run.status);
    const stopped = !run || state.definitelyExited || (!state.processMayExist && ['quiescent','user-confirmed'].includes(run.stopEvidence));
    if (['unknown','stopping'].includes(task.status) || !terminal || !stopped) {
      fail('请先核实原进程并安全结束，再从历史任务发起接力', 'STOP_UNVERIFIED', 409);
    }
  }

  function assertRelayReady(task, state, manual = false) {
    assertRelayStopped(task, state);
    const allowed = manual ? ['failed', 'cancelled', 'needs_revision', 'blocked', 'completed'] : ['failed', 'cancelled', 'needs_revision', 'blocked'];
    if (state.supersedingTaskId || !allowed.includes(task.status) ||
        (!state.canPlanRecover && !state.canDirectRetry) || isSubagent(task.employee_id)) {
      fail('任务已接续或不支持接力，请刷新看板', 'RELAY_UNAVAILABLE', 409);
    }
  }

  async function relay(task, input, state) {
    const manual = input.manual === true;
    assertRelayReady(task, state, manual);
    const employeeId = input.employeeId;
    if (typeof employeeId !== 'string' || employeeId === task.employee_id || isSubagent(employeeId)) fail('请选择其他可接手的 Agent');
    const target = assertEmployeeAllowed(task.project_id, employeeId);
    const delivery = await inspectTaskDelivery(task.id);
    if (!delivery.recoveryFingerprint) fail('无法核对交付指纹，请检查工作区和冲突');
    const structured = input.teamRelay === true;
    let git = null;
    if (!task.workspace_path) {
      try { git = await deps.gitStatus(task.project_id); } catch { /* 旧接力允许无清单预览 */ }
    }
    if (structured) {
      const noRepo = git?.isRepo === false && (git.reason === 'not_repo' || (!git.reason && !git.error));
      const complete = git?.isRepo === true && !git.error && Array.isArray(git.conflicts);
      const unverified = task.workspace_path ? delivery.inspection?.truncated : git?.probeFailed || git?.truncated || !(noRepo || complete);
      if (unverified) fail('无法完整核实 Git 状态，请人工检查工作区后重新预览', 'RELAY_GIT_UNVERIFIED', 409);
    }
    if (structured && (state.conflicts.length || delivery.inspection?.conflicts?.length || git?.conflicts?.length)) {
      fail('请先解决 Git 冲突，再重新预览接力', 'RELAY_CONFLICT', 409);
    }
    const check = row('SELECT body FROM autonomy_checks WHERE task_id=? AND run_id=? ORDER BY rowid DESC LIMIT 1', task.id, state.latestRun?.id ?? null);
    const teamChecks = structured && Array.isArray(input.teamChecks) ? input.teamChecks.filter(c=>typeof c?.command==='string').map(c=>({id:c.command,exitCode:Number.isInteger(c.exitCode)?c.exitCode:null})) : [];
    const brief = task.plan_id && row('SELECT requirements_json FROM coordination_plan_briefs WHERE plan_id=?', task.plan_id);
    const mandatory = task.plan_id ? await deps.relayContext(task, employeeId) : '';
    const preview = relayPreview({task, state, target, delivery, git, mandatory, structured, executorVersion:input.executorVersion, checks: teamChecks.length ? {tests:teamChecks} : parseJson(check?.body, null),
      requirements: parseJson(brief?.requirements_json, {}), instruction: typeof input.instruction === 'string' ? input.instruction : '', manual});
    if (structured) {
      const access = row('SELECT mode,version FROM apix_policies WHERE project_id=? AND subject=?', task.project_id, 'executor:' + employeeId);
      if ((access && access.mode !== 'full_access') || input.executorVersion !== (access?.version ?? 0)) {
        fail('执行器授权已变化，请重新预览', 'RELAY_STALE', 409);
      }
    }
    if (input.action === 'relay-preview') {
      const label = structured ? redactRelayText(target.name) : {text:target.name, count:0};
      return {...preview, redactionCount:preview.redactionCount + label.count, target:label.text, plan:Boolean(task.plan_id), ...(manual ? {manual:true} : {})};
    }
    if (input.authorized !== true) fail('请明确授权目标 Agent 接手', 'CONFIRMATION_REQUIRED');
    const current = getState(task.id);
    assertRelayReady(getTask(task.id), current, manual);
    if (input.fingerprint !== preview.fingerprint || current.updatedAt !== state.updatedAt || current.latestRun?.id !== state.latestRun?.id) fail('来源、目标或工作区已变化，请重新预览', 'RELAY_STALE', 409);
    const draft = typeof input.draft === 'string' ? (structured ? redactRelayText : redactHandoffText)(input.draft.trim()).text : '';
    if (!draft || draft.length > preview.maxLength) fail('请核对接力内容及长度');
    const prompt = preview.source + '\n\n' + draft;
    return doRetry(task, {employeeId}, current, {prompt, delivery, digest: relayDigest(employeeId, prompt, mandatory), manual});
  }

  async function doRetry(task, input, state, relayData) {
    if (state.managedActive) fail('原进程仍在本服务运行，请先停止原运行再重试，避免两个进程同时修改项目', 'PROCESS_STILL_ACTIVE', 409);
    if (!RETRYABLE.has(task.status) && !(relayData?.manual === true && task.status === 'completed')) fail('当前任务状态不支持重试，请先核实任务状态');
    if (isSubagent(task.employee_id)) fail('子代理任务请通过主助手重新委派，不能直接重试');
    assertWritable(task.project_id);
    const employeeId = typeof input.employeeId === 'string' && input.employeeId.trim() ? input.employeeId.trim() : task.employee_id;
    if (!employeeId) fail('请为任务选择一个可执行的 Agent');
    assertEmployeeAllowed(task.project_id, employeeId);

    if (!relayData && employeeId !== task.employee_id) assertRelayStopped(task, state);
    const needsStopConfirm = task.status === 'unknown' || task.status === 'stopping' || (state.latestRun && state.latestRun.status === 'unknown');
    if (needsStopConfirm && input.confirmedStopped !== true && !state.definitelyExited) {
      fail('原进程状态未知，重试前须确认已停止（可先点「核实状态」或勾选确认已停止）', 'CONFIRMATION_REQUIRED');
    }
    // 未获硬证据时这里已确认用户显式确认；自动可收敛时同样满足。recoverTask 内部会再次做进程与工作区检查。
    const confirmedForBackend = input.confirmedStopped === true || state.definitelyExited;
    const fresh = getState(task.id);
    const instruction = typeof input.instruction === 'string' ? input.instruction.trim().slice(0, 4000) : '';
    if (task.plan_id && fresh.canPlanRecover) {
      const checked = relayData?.delivery ?? await inspectTaskDelivery(task.id);
      const afterInspect = getTask(task.id);
      if (!['failed', 'unknown', 'needs_revision', 'blocked', 'cancelled', 'queued'].includes(afterInspect.status)) {
        fail('检查期间任务状态已变化，请刷新后重试');
      }
      if (checked.managedActive || isManagedActive(checked.latestRun && checked.latestRun.id)) {
        fail('代码检查期间检测到进程仍在运行，已中止重试', 'PROCESS_STILL_ACTIVE', 409);
      }
      if (!checked.recoveryFingerprint) fail('未能取得工作区恢复指纹，请先处理代码冲突或检查环境');
      const brief = row('SELECT session_id,revision FROM coordination_plan_briefs WHERE plan_id=?', task.plan_id);
      if (!brief) fail('该任务缺少协作会话绑定，不能按计划恢复');
      const prompt = relayData?.prompt ?? (instruction ? task.prompt + '\n补充说明：' + instruction : undefined);
      const result = await recoverTask(task.id, {
        revision: brief.revision,
        employeeId,
        runId: checked.latestRun ? checked.latestRun.id : null,
        fingerprint: checked.recoveryFingerprint,
        reviewed: true,
        confirmedStopped: confirmedForBackend,
        ...(input.continuation ? {continuation: input.continuation} : {}),
      }, 'user', prompt, relayData?.digest);
      closeGatesForTask(task.id, '已重新发起恢复任务，原失败待办收起', task.project_id);
      try { pumpTasks(); } catch { /* 调度泵失败由轮询兜底 */ }
      return {
        ok: true, action: 'retry', changed: true,
        retriedInPlace: true,
        failure: result && result.failure ? String(result.failure) : null,
        message: result && result.failure ? '恢复审批已提交，但启动未成功：' + result.failure : (employeeId !== task.employee_id ? '已换用所选 Agent 重新发起任务，原待办已同步收起。' : '已按原授权重新发起任务，原待办已同步收起。'),
        state: getState(task.id),
      };
    }

    if (!task.conversation_id) fail('该任务既没有协作计划绑定也没有直聊会话，无法自动重试；请新建任务');
    const sameAgent = employeeId === task.employee_id;
    const conversationId = sameAgent ? task.conversation_id : null;
    const canLinkResume = sameAgent && ['failed', 'cancelled', 'unknown', 'needs_revision'].includes(task.status);
    const prompt = relayData?.prompt ?? '继续上次未完成的目标：' + task.prompt + '\n补充要求：' + (instruction || '先核对当前目录已有改动与运行结果，不要重复执行已确认完成的副作用操作。');
    if (task.status === 'unknown' || task.status === 'stopping') {
      // 直聊旧任务确认结束后退入历史，保持会话内最新一条仍是新重试任务
      concludeStoppedTask(task, getState(task.id), {source: confirmedForBackend && input.confirmedStopped !== true ? 'retry-verified-exited' : 'retry-user-confirmed', note: '重试前确认原进程已结束'});
    }
    const created = createTask({
      projectId: task.project_id,
      conversationId,
      employeeId,
      prompt: prompt.length > 20000 ? prompt.slice(0, 19900) : prompt,
      ...(canLinkResume ? {resumesTaskId: task.id} : {}),
    }, relayData ? id => {
      // 跨会话只绑定来源，不复用旧会话凭证。事务回调同时要求新任务单独审批。
      db.prepare('UPDATE tasks SET resumes_task_id=? WHERE id=?').run(task.id, id);
    } : undefined);
    rejectStaleDeliveriesForRetryOnly(task.id, state.latestRun ? state.latestRun.id : null);
    closeGatesForTask(task.id, '原任务已由新的重试任务接续，旧提醒收起', task.project_id);
    const switched = !sameAgent;
    return {
      ok: true, action: 'retry', changed: true,
      taskId: created.taskId,
      approvalId: created.approvalId,
      conversationId: created.conversationId,
      status: created.status,
      message: (switched ? '已换用新 Agent 在新会话发起重试（原会话保持绑定原 Agent）。' : '已在本对话创建接续重试任务。') + (created.status === 'awaiting_approval' ? '按当前权限设置，需先批准启动。' : '已自动批准并排队执行。'),
      state: getState(task.id),
    };
  }

  function rejectStaleDeliveriesForRetryOnly(taskId, runId) {
    const at = now();
    db.prepare("UPDATE agent_messages SET status='rejected',error='旧运行已结束，重试时不重放旧指导',completed_at=? WHERE target_task_id=? AND status IN ('queued','delivered','processing')").run(at, taskId);
    if (runId) db.prepare("UPDATE agent_runtime_deliveries SET state='cancelled',updated_at=? WHERE run_id=? AND state IN ('saved','queued')").run(at, runId);
  }

  return {
    getState,
    async perform(taskId, input = {}) {
      const action = String(input.action || '');
      const task = getTask(taskId);
      assertWritable(task.project_id);
      const state = getState(taskId);
      if (action === 'relay-preview' || action === 'relay') return relay(task, input, state);
      if (action === 'verify') return doVerify(task, state);
      if (action === 'confirm-stopped') return doConfirmStopped(task, input, state);
      if (action === 'abandon' || action === 'cancel') return doAbandon(task, input, state);
      if (action === 'retry') return doRetry(task, input, state);
      fail('不支持的恢复操作类型：' + action);
    },
  };
}
