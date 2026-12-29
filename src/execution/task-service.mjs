import { createHash, randomUUID } from 'node:crypto';
import { changeBus } from '../infrastructure/change-bus.mjs';
import {rejectUnsupportedLimits} from '../../dist/src/execution/task-limits.js';
import { isSubagent } from '../../dist/src/coordination/permissions.js';

export function createTaskService({ db, row, rows, now }, {
  running, preparingRuns, permissions, executorPolicy, runtimeController, runBackendAvailable, codeHandoffs, globalStop,
  decisionGates, event, admission, scheduleDependents, pumpTasks, launch, assertExecution, recordTask, grantFlowApproval, assertAcceptable,
}) {
  // ===== 任务创建与审批 =====
  /**
   * createTask - 创建新任务
   *
   * @param {Object} input - { projectId, employeeId, prompt, conversationId, resumesTaskId }
   * @returns {Object} { taskId, approvalId, conversationId }
   *
   * 权限判定为 allow（默认 full_access）时任务直接进 'queued'，审批行同时写成 'approved'，
   * 调度器原样放行，不需要人再点一次；只有用户显式选了逐次确认（decision='ask'）或只读时，
   * 才保留 'awaiting_approval' 与 pending 审批，并开一张「待你拍板」的决策门。
   * 审批记录始终包含目标路径和提示词哈希，防止篡改后再批准。
   *
   * withinTransaction 仅供内部调用者（如 ACP 续跑）在同一个事务里追加绑定；
   * HTTP 路由只传请求体，不会从这个位置拿到第二个参数。
   */
  const sessionTurnApproval = 'start-agent-session-turn';
  function createTask(input, withinTransaction, {approvalAction = 'start-agent-in-project', acpContinuation = false} = {}) {
    globalStop?.assertOpen();
    rejectUnsupportedLimits(input);
    const project = row("SELECT id,path FROM projects WHERE id=?", input.projectId);
    const employee = row("SELECT * FROM employees WHERE id=? AND enabled=1 AND deleted_at IS NULL", input.employeeId);
    // ACP 员工不依赖本机旧 CLI；其它运行时仍要求本机命令可用。
    const runtime = employee && runBackendAvailable(employee.runtime, employee.id) ? {id: employee.runtime} : null;
    const prompt = String(input.prompt ?? "").trim();
    if (!project || !runtime || !prompt || prompt.length > 20000) throw new Error("请选择可用员工和项目，并填写任务内容");
    executorPolicy.assertEmployee(project.id, employee.id);
    const conversation = input.conversationId ? row("SELECT * FROM conversations WHERE id=? AND project_id=?", input.conversationId, project.id) : null;
    if (input.conversationId && !conversation) throw new Error("对话不属于当前项目");
    if (conversation && row("SELECT id FROM tasks WHERE conversation_id=? AND status IN ('awaiting_approval','queued','running','stopping') LIMIT 1", conversation.id)) throw new Error("当前对话还有待审批或运行中的任务，请先处理该任务");
    const resumed = input.resumesTaskId && conversation ? row("SELECT * FROM tasks WHERE id=? AND conversation_id=? AND project_id=? AND plan_id IS NULL", input.resumesTaskId, conversation.id, project.id) : null;
    if (input.resumesTaskId && (!resumed || !["failed", "cancelled", "unknown", "needs_revision"].includes(resumed.status))) throw new Error("只能从当前对话中已中断或失败的普通任务继续");
    const id = randomUUID(); const approvalId = randomUUID();
    const conversationId = conversation?.id ?? randomUUID();
    // 首次导入 ACP 历史必须人工确认。仅服务端核对过绑定的续轮可随事务自动批准。
    const autoRun = (!withinTransaction || acpContinuation) && permissions.decision(project.id, employee.id) === 'allow';
    const status = autoRun ? 'queued' : 'awaiting_approval';
    {
      // 任务行、审批行与（可选）同事务的后续写入一起提交；任何一步失败都整体回滚。
      const commit = () => {
        db.prepare("INSERT INTO approvals(id,task_id,action,status,created_at,resolved_at,target_path,prompt_hash) VALUES (?,?,?,?,?,?,?,?)").run(approvalId, id, approvalAction, autoRun ? "approved" : "pending", now(), autoRun ? now() : null, project.path, createHash("sha256").update(prompt).digest("hex"));
        withinTransaction?.(id);
        if (autoRun && (approvalAction === sessionTurnApproval || acpContinuation)) permissions.grant(id, project.id, employee.id, 'policy');
      };
      db.exec("BEGIN");
      try {
        if (!conversation) db.prepare("INSERT INTO conversations(id,project_id,title,created_at,updated_at) VALUES (?,?,?,?,?)").run(conversationId, project.id, prompt.slice(0, 80), now(), now());
        else db.prepare("UPDATE conversations SET title=CASE WHEN title='新对话' THEN ? ELSE title END,updated_at=? WHERE id=?").run(prompt.slice(0, 80), now(), conversationId);
        db.prepare("INSERT INTO tasks(id,project_id,runtime,prompt,status,created_at,updated_at,employee_id,conversation_id,resumes_task_id) VALUES (?,?,?,?,?,?,?,?,?,?)").run(id, project.id, runtime.id, prompt, status, now(), now(), employee.id, conversationId, resumed?.id ?? null);
        commit();
        db.exec("COMMIT");
      } catch (error) { db.exec("ROLLBACK"); throw error; }
    }
    // 自动放行的任务补一条与调度器同口径的状态事件，投影重建时能重放出 queued，
    // 并立即触发一次队列复核：用户不点任何按钮也应该马上看到运行开始，而不是等下一个 5 秒轮询。
    if (autoRun) {
      recordTask(id, 'task.status_changed', {status: 'queued', reason: 'auto-allow'});
      // 与 5 秒轮询同口径：派发失败由调度器自己记 task.launch_failed，不能把已建好的任务变成请求错误。
      try { pumpTasks(); } catch (error) { process.stderr.write(`任务队列复核失败：${error instanceof Error ? error.message : error}\n`); }
    }
    // 需要人工审批的任务同时开一张决策门，让它在「待你拍板」里可见可直接处理。
    // 决策门写在任务提交之后：门失败不能回滚已建任务，也不能吞掉审批记录。
    if (!autoRun) {
      try {
        decisionGates.open({projectId: project.id, key: `approval:${id}`, kind: 'approval', source: 'task', title: `任务等待批准：${prompt.replace(/\s+/g, ' ').slice(0, 60)}`, taskId: id, options: ['allow', 'deny'], recommend: 'allow'});
      } catch (error) { process.stderr.write(`决策门未能登记待审批任务：${error instanceof Error ? error.message : error}\n`); }
    }
    return { taskId: id, approvalId, conversationId, status };
  }
  /** 对外暴露的入口只接受请求体；同事务回调仅限内部调用者（如 ACP 续跑），不读 HTTP body。 */
  function createTaskFromRequest(input) { return createTask(input); }

  /**
   * resolveApproval - 处理任务审批
   *
   * @param {string} id - 审批 ID
   * @param {boolean} approved - 是否批准
   * @returns {Promise<string|null>} 运行 ID（批准并启动时）或 null（等待/拒绝）
   *
   * 审批流程：
   * 1. 检查审批状态和任务内容是否被篡改
   * 2. 检查依赖任务状态（前置任务必须完成）
   * 3. 检查额度配额（是否允许启动）
   * 4. 调用 launch() 启动 Agent
   */
  async function resolveApproval(id, approved, scoped = false, source = 'user') {
    if(approved) globalStop?.assertOpen();
    const approval = row("SELECT * FROM approvals WHERE id=?", id);
    if (!approval || approval.status !== "pending") throw new Error("审批已处理或不存在");
    const task = row("SELECT * FROM tasks WHERE id=?", approval.task_id);
    if (approved && isSubagent(task.employee_id) && !scoped) throw new Error('子代理只能通过主助手委派启动');

    const project = row("SELECT * FROM projects WHERE id=?", task.project_id);
    const repository = task.repository_id ? row("SELECT path FROM project_repositories WHERE id=? AND project_id=?", task.repository_id, task.project_id) : null;
    if (approved && (approval.target_path !== (repository?.path ?? project?.path) || approval.prompt_hash !== createHash("sha256").update(task.prompt).digest("hex"))) throw new Error("任务内容或项目目录已变化，请重新创建任务并审批");
    // 审批结果与任务状态、账本证据同事务；launch（spawn）在提交后执行
    let deferred = false;
    db.exec("BEGIN");
    try {
      if (approved) {
        if (!scoped) grantFlowApproval?.(id, source);
        assertExecution(task);
      }
      db.prepare("UPDATE approvals SET status=?,resolved_at=? WHERE id=?").run(approved ? "approved" : "rejected", now(), id);
      if (!approved) { db.prepare("UPDATE tasks SET status='rejected',updated_at=? WHERE id=?").run(now(), task.id); recordTask(task.id, "task.status_changed", { status: "rejected", approvalId: id }); deferred = true; }
      else {
        const dependencies = rows("SELECT t.status FROM tasks t JOIN task_dependencies d ON d.depends_on_id=t.id WHERE d.task_id=?", task.id);
        if (dependencies.some((dependency) => ["failed", "cancelled", "blocked", "unknown", "rejected", "needs_revision"].includes(dependency.status))) {
          db.prepare("UPDATE tasks SET status='blocked',updated_at=? WHERE id=?").run(now(), task.id);
          recordTask(task.id, "task.status_changed", { status: "blocked", reason: "前置任务失败" });
          deferred = true;
        } else {
          const requiresAcceptance = ['collaboration','coordinator','flow-builder'].includes(row("SELECT mode FROM plans WHERE id=?", task.plan_id)?.mode) || !!row("SELECT id FROM meeting_items WHERE task_id=?", task.id);
          if (!dependencies.every((dependency) => requiresAcceptance ? dependency.status === "accepted" : ["completed", "accepted"].includes(dependency.status))) {
            db.prepare("UPDATE tasks SET status='queued',queue_reason='等待前置任务验收',updated_at=? WHERE id=?").run(now(), task.id);
            recordTask(task.id, "task.status_changed", { status: "queued", reason: "等待前置任务验收" });
            deferred = true;
          } else {
            const queueReason = admission(task);
            if (queueReason) { db.prepare("UPDATE tasks SET status='queued',queue_reason=?,updated_at=? WHERE id=?").run(queueReason, now(), task.id); recordTask(task.id, "task.status_changed", { status: "queued", reason: queueReason }); deferred = true; }
          }
        }
      }
      db.exec("COMMIT");
    } catch (error) { db.exec("ROLLBACK"); throw error; }
    if (!task.plan_id) {
      const gate = row("SELECT id FROM decision_gates WHERE project_id=? AND gate_key=? AND state='open'", task.project_id, `approval:${task.id}`);
      if (gate) {
        try {
          decisionGates.resolve(gate.id,{answeredBy:'person',note:approved?'已在会话中批准':'已在会话中拒绝'});
          changeBus.emit({projectId:task.project_id,kind:'decision-gate',gateId:gate.id});
        } catch (error) { process.stderr.write(`未能关闭已处理的审批卡：${error.message}\n`); }
      }
    }
    if (deferred) { if (!approved) scheduleDependents(task.id); return null; }
    try { return (await launch(task)); }
    catch (error) {
      if(['cancelled','stopping'].includes(row('SELECT status FROM tasks WHERE id=?',task.id)?.status))throw error;
      const failedStatus = ['HANDOFF_CONFLICT','WORKER_CREDENTIAL_CONFLICT'].includes(error.code) ? 'blocked' : 'failed';
      db.exec("BEGIN");
      try {
        db.prepare("UPDATE tasks SET status=?,result=?,updated_at=? WHERE id=?").run(failedStatus, error.message, now(), task.id);
        recordTask(task.id, "task.launch_failed", { error: error.message, status: failedStatus, result: error.message });
        db.exec("COMMIT");
      } catch (rollbackError) { db.exec("ROLLBACK"); throw rollbackError; }
      scheduleDependents(task.id);
      throw error;
    }
  }
  function stopRun(id,source='user') {
    const preparing=preparingRuns.get(id);
    // 停止状态与账本证据同事务；进程终止（外部副作用）在提交后执行
    const recordStopping=(runSource,kind,payload)=>{
      db.exec('SAVEPOINT stop_run');
      try{
        db.prepare("UPDATE runs SET status='stopping',status_source=?,stop_requested_at=? WHERE id=?").run(runSource,now(),id);
        db.prepare("UPDATE tasks SET status='stopping',updated_at=? WHERE id=(SELECT task_id FROM runs WHERE id=?)").run(now(),id);
        event(id,'apix',kind,payload);
        const run=row("SELECT task_id FROM runs WHERE id=?",id);
        if(run)recordTask(run.task_id,'task.status_changed',{status:'stopping',runId:id,source:runSource});
        db.exec('RELEASE stop_run');
      }catch(error){db.exec('ROLLBACK TO stop_run');db.exec('RELEASE stop_run');throw error;}
    };
    if(preparing){recordStopping('preparation-cancelled','preparation_cancelled',{agentStarted:false});preparing.cancelled=true;return;}
    const active = running.get(id);
    if(source==='user'&&active)active.healthStop=false;
    if (!active) throw new Error("此 Run 已不受当前服务管理，无法确认停止");
    if (active.stopped) return;
    recordStopping('apix-request','stop_requested');
    active.stopped = true;
    db.prepare("UPDATE runs SET status='stopping',status_source='apix-request',stop_requested_at=? WHERE id=?").run(now(), id);
    db.prepare("UPDATE tasks SET status='stopping',updated_at=? WHERE id=(SELECT task_id FROM runs WHERE id=?)").run(now(), id);
    event(id, "apix", "stop_requested");
    runtimeController.stopped(id);
  }
  async function acceptTask(id, accepted, fingerprint, source='user') {
    const task = row("SELECT * FROM tasks WHERE id=?", id);
    if (accepted && task && assertAcceptable) assertAcceptable(task);
    if (!task || task.status !== "completed") throw new Error("只有已完成的任务可以验收");
    const assertAllowed=()=>{if(permissions.get(task.project_id).mode==='read_only')throw new Error('只读模式不能冻结交付');if(source==='apix')assertExecution(task);};
    if(accepted && task.plan_id){assertAllowed();await codeHandoffs.freeze(task,fingerprint,assertAllowed);}
    // 验收状态与账本证据同事务；依赖推进在提交后执行
    const run = row("SELECT id FROM runs WHERE task_id=? ORDER BY started_at DESC LIMIT 1", id);
    db.exec('SAVEPOINT accept_task');
    try{
      db.prepare("UPDATE tasks SET status=?,updated_at=? WHERE id=?").run(accepted ? "accepted" : "needs_revision", now(), id);
      if (run) event(run.id, source, "task_reviewed", { accepted, ...(source==='apix'?{type:'autonomous_quality',reviewMode:'apix_self_review'}:{}) });
      recordTask(id,'task.status_changed',{status:accepted?'accepted':'needs_revision',source});
      db.exec('RELEASE accept_task');
    }catch(error){db.exec('ROLLBACK TO accept_task');db.exec('RELEASE accept_task');throw error;}
    await scheduleDependents(id);
  }

  function resumeTask(id, input) {
    rejectUnsupportedLimits(input);
    const previous = row("SELECT * FROM tasks WHERE id=? AND plan_id IS NULL AND conversation_id IS NOT NULL", id);
    if (!previous || !["failed", "cancelled", "unknown", "needs_revision"].includes(previous.status)) throw new Error("只有中断或失败的普通对话任务可继续");
    if (previous.status === "unknown") {
      const activeRun = row("SELECT id FROM runs WHERE task_id=? AND status IN ('starting','running','stopping') LIMIT 1", previous.id)
        || row("SELECT r.id FROM runs r WHERE r.task_id=? ORDER BY r.rowid DESC LIMIT 1", previous.id);
      if (input.confirmedStopped !== true) throw new Error("原进程状态未知，须确认原进程已停止（confirmedStopped）后才能续接，避免并发副作用");
      if (activeRun && (running.has(activeRun.id) || preparingRuns.has(activeRun.id) || runtimeController.isActive(activeRun.id))) throw new Error("原运行仍由本服务管理，请先停止并等待退出后再续接");
    }
    const instruction = String(input.instruction ?? "").trim().slice(0, 4000);
    const prompt = `继续上次未完成的目标：${previous.prompt}\n补充要求：${instruction || "核对已有结果和项目当前状态后继续；不要假设上次操作未执行。"}`;
    return createTask({ projectId: previous.project_id, conversationId: previous.conversation_id, employeeId: input.employeeId ?? previous.employee_id, prompt, resumesTaskId: previous.id });
  }

  return { createTaskFromRequest, resolveApproval, stopRun, acceptTask, resumeTask, createTask, sessionTurnApproval };
}
