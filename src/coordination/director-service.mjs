import { createHash, randomUUID } from 'node:crypto';
import { sensitiveMemory } from '../../dist/src/assistant/project-memory.js';
import { directorPrompt, normalizeDirectorSteps } from './plan-store.mjs';

export function createDirectorService({ db, now, row, rows }, { runtimes, projectMemory, createCollaborativePlan, resolveApproval, inferManager }) {
  /**
   * sendDirectorMessage - 发送 Director 对话消息
   *
   * @param {Object} input - { projectId, content }
   * @returns {Promise<Object>} { threadId, proposalId, mode }
   *
   * Director 是主 Agent，负责理解用户需求并生成可编辑的执行提案
   * 调用 LLM 生成结构化响应（reply/goal/steps/memoryCandidates）
   * 如果 LLM 失败，回退到规则引擎生成草案
   */
  async function sendDirectorMessage(input) {
    const project = row("SELECT * FROM projects WHERE id=?", input.projectId);
    const content = String(input.content ?? "").trim();
    if (!project || !content || content.length > 10000) throw new Error("请选择项目并输入不超过一万字的消息");
    let thread = row("SELECT * FROM director_threads WHERE project_id=? ORDER BY updated_at DESC LIMIT 1", project.id);
    if (!thread) {
      const id = randomUUID();
      db.prepare("INSERT INTO director_threads(id,project_id,created_at,updated_at) VALUES (?,?,?,?)").run(id, project.id, now(), now());
      thread = row("SELECT * FROM director_threads WHERE id=?", id);
    }
    if (row("SELECT id FROM director_messages WHERE thread_id=? AND status='processing'", thread.id)) throw new Error("ApiX 正在整理上一条消息，请稍候");
    const history = rows("SELECT role,content FROM director_messages WHERE thread_id=? AND status='complete' ORDER BY created_at DESC,id DESC LIMIT 10", thread.id).reverse();
    const employees = rows("SELECT * FROM employees WHERE enabled=1 AND deleted_at IS NULL").filter((employee) => runtimes().some((runtime) => runtime.id === employee.runtime && runtime.available && runtime.managed));
    const progress = rows("SELECT p.id,p.goal,t.prompt,t.status,e.name AS employee FROM plans p JOIN tasks t ON t.plan_id=p.id LEFT JOIN employees e ON e.id=t.employee_id WHERE p.project_id=? ORDER BY p.created_at DESC,t.created_at LIMIT 24", project.id).map((item) => ({ ...item, prompt: item.prompt.slice(0, 250) }));
    const userMessageId = randomUUID(); const assistantMessageId = randomUUID();
    db.prepare("INSERT INTO director_messages(id,thread_id,role,content,created_at) VALUES (?,?,?,?,?)").run(userMessageId, thread.id, "user", content, now());
    db.prepare("INSERT INTO director_messages(id,thread_id,role,content,status,created_at) VALUES (?,?,?,?,?,?)").run(assistantMessageId, thread.id, "assistant", "ApiX 正在整理需求与计划…", "processing", now());
    db.prepare("UPDATE director_threads SET updated_at=? WHERE id=?").run(now(), thread.id);
    let result;
    let fallbackReason = "";
    try {
      // 只补遗留入口的用量归属，保持其冻结的模型选择、权限与执行生命周期。
      const raw = await inferManager(directorPrompt(project, history, employees, progress, content),undefined,undefined,{projectId:project.id,sessionId:thread.id,purpose:'legacy_director'});
      const parsed = JSON.parse(raw.replace(/^```(?:json)?\s*|\s*```$/g, ""));
      if (!parsed || typeof parsed !== "object") throw new Error("答复格式无效");
      result = parsed;
    } catch (error) {
      fallbackReason = String(error.message).slice(0, 180);
      result = { reply: `模型未返回可用的结构化规划（${fallbackReason}）。ApiX 已按规则生成可编辑草案，请先审查。`, goal: content, steps: [] };
    }
    const goal = String(result.goal ?? content).trim().slice(0, 20000) || content;
    const steps = Array.isArray(result.steps) && result.steps.length === 0 && !fallbackReason ? [] : normalizeDirectorSteps(result.steps, goal, employees);
    const reply = String(result.reply ?? "已整理目标和可编辑的执行提案，请检查后决定是否创建计划。").trim().slice(0, 4000);
    db.exec("BEGIN");
    try {
      db.prepare("UPDATE director_messages SET content=?,status='complete' WHERE id=?").run(reply, assistantMessageId);
      const proposalId = steps.length ? randomUUID() : null;
      if (proposalId) db.prepare("INSERT INTO director_proposals(id,thread_id,source_message_id,goal,steps_json,created_at,updated_at) VALUES (?,?,?,?,?,?,?)").run(proposalId, thread.id, assistantMessageId, goal, JSON.stringify(steps), now(), now());
      for (const candidate of Array.isArray(result.memoryCandidates) ? result.memoryCandidates.slice(0, 4) : []) {
        const evidence = String(candidate.evidence ?? "").trim();
        const category = String(candidate.category ?? "需求").trim().slice(0, 50);
        const title = String(candidate.title ?? "").trim().slice(0, 120);
        const memoryContent = String(candidate.content ?? "").trim().slice(0, 10000);
        if (!/记住|偏好|约定|以后|始终|总是|纠正|习惯|不要|remember|prefer|always|convention|from now on/i.test(content) || !evidence || !content.includes(evidence) || !category || !title || !memoryContent || sensitiveMemory(memoryContent+' '+title)||projectMemory.list(project.id).some(n=>n.title===title)||!projectMemory.settings(project.id).enabled) continue;
        projectMemory.save(project.id,{title,content:memoryContent,category},'director');
      }
      db.exec("COMMIT");
      return { threadId: thread.id, proposalId, mode: fallbackReason ? "rules" : "pi" };
    } catch (error) { db.exec("ROLLBACK"); throw error; }
  }

  function checkedProposal(id, input) {
    const proposal = row("SELECT p.*,t.project_id FROM director_proposals p JOIN director_threads t ON t.id=p.thread_id WHERE p.id=?", id);
    if (!proposal || proposal.status !== "draft" || proposal.version !== Number(input.version)) throw new Error("提案已变化，请刷新后再操作");
    const goal = String(input.goal ?? "").trim().slice(0, 20000);
    if (!goal || !Array.isArray(input.steps) || input.steps.length < 2 || input.steps.length > 12) throw new Error("目标或步骤无效");
    const steps = input.steps.map((step, index) => ({ prompt: String(step.prompt ?? "").trim(), employeeId: step.employeeId, dependsOn: Array.isArray(step.dependsOn) ? step.dependsOn : [] }));
    if (steps.some((step, index) => !step.prompt || step.prompt.length > 20000 || !Array.isArray(step.dependsOn) || step.dependsOn.some((value) => !Number.isInteger(value) || value < 0 || value >= index))) throw new Error("步骤、依赖或任务内容无效");
  return { proposal, goal, steps };
  }

  function saveDirectorProposal(id, input) {
    const { proposal, goal, steps } = checkedProposal(id, input);
    const version = proposal.version + 1;
    db.prepare("UPDATE director_proposals SET goal=?,steps_json=?,version=?,updated_at=? WHERE id=?").run(goal, JSON.stringify(steps), version, now(), id);
  return { version };
  }

  function approveDirectorProposal(id, input) {
    const { proposal, goal, steps } = checkedProposal(id, input);
    const created = createCollaborativePlan({ projectId: proposal.project_id, goal, steps });
    db.prepare("UPDATE director_proposals SET goal=?,steps_json=?,status='approved',plan_id=?,version=version+1,updated_at=? WHERE id=?").run(goal, JSON.stringify(steps), created.id, now(), id);
  return { planId: created.id, taskIds: created.taskIds };
  }

  function revisePendingPlanTask(id, input) {
    const task = row("SELECT * FROM tasks WHERE id=? AND plan_id IS NOT NULL AND status IN ('awaiting_approval','queued')", id);
    const employee = row("SELECT * FROM employees WHERE id=? AND enabled=1 AND deleted_at IS NULL", input.employeeId);
    const prompt = String(input.prompt ?? "").trim();
    if (!task || !employee || !runtimes().some((runtime) => runtime.id === employee.runtime && runtime.available && runtime.managed) || !prompt || prompt.length > 20000) throw new Error("只能修改尚未运行的计划步骤，并指派可用员工");
    const approval = row("SELECT * FROM approvals WHERE task_id=? ORDER BY created_at DESC LIMIT 1", id);
    if (!approval || !["pending", "approved"].includes(approval.status)) throw new Error("步骤的启动审批已不可修改");
    db.exec("BEGIN");
    try {
      db.prepare("UPDATE tasks SET employee_id=?,runtime=?,prompt=?,status='awaiting_approval',updated_at=? WHERE id=?").run(employee.id, employee.runtime, prompt, now(), id);
      db.prepare("UPDATE approvals SET status='pending',resolved_at=NULL,prompt_hash=? WHERE id=?").run(createHash("sha256").update(prompt).digest("hex"), approval.id);
      db.prepare("UPDATE plans SET updated_at=? WHERE id=?").run(now(), task.plan_id);
      db.exec("COMMIT");
    } catch (error) { db.exec("ROLLBACK"); throw error; }
  return { updated: true };
  }

  async function approveDirectorPlan(id, input) {
    const plan = row("SELECT * FROM plans WHERE id=? AND mode='collaboration'", id);
    if (!plan || plan.updated_at !== input.version) throw new Error("计划已变化，请刷新后重新审查");
    const tasks = rows("SELECT t.*,a.id AS approval_id,a.status AS approval_status,a.target_path,a.prompt_hash,p.path AS project_path,r.path AS repository_path FROM tasks t JOIN approvals a ON a.task_id=t.id JOIN projects p ON p.id=t.project_id LEFT JOIN project_repositories r ON r.id=t.repository_id WHERE t.plan_id=? AND t.kind='work' ORDER BY t.created_at,t.id", id);
    if (!tasks.length || tasks.some((task) => task.status !== "awaiting_approval" || task.approval_status !== "pending" || task.target_path !== (task.repository_path ?? task.project_path) || task.prompt_hash !== createHash("sha256").update(task.prompt).digest("hex"))) throw new Error("计划包含已处理或已变化的步骤，请逐项审查");
    const failed = [];
    for (const task of tasks) {
      try { (await resolveApproval(task.approval_id, true)); }
      catch (error) { failed.push({ taskId: task.id, error: error.message }); }
    }
  return { approved: tasks.length - failed.length, failed };
  }

  function cancelPendingDirectorPlan(id) {
    if (!row("SELECT id FROM director_proposals WHERE plan_id=?", id)) throw new Error("这不是 ApiX 主对话创建的计划");
    const pending = rows("SELECT id FROM tasks WHERE plan_id=? AND kind='work' AND status IN ('awaiting_approval','queued','blocked')", id);
    if (!pending.length) throw new Error("计划没有可取消的未启动步骤");
    db.exec("BEGIN");
    try {
      for (const task of pending) {
        db.prepare("UPDATE tasks SET status='cancelled',updated_at=? WHERE id=?").run(now(), task.id);
        db.prepare("UPDATE approvals SET status='revoked',resolved_at=? WHERE task_id=? AND status IN ('pending','approved')").run(now(), task.id);
      }
      db.prepare("UPDATE plans SET updated_at=? WHERE id=?").run(now(), id);
      db.exec("COMMIT");
    } catch (error) { db.exec("ROLLBACK"); throw error; }
  return { cancelled: pending.length };
  }

  return { sendDirectorMessage, saveDirectorProposal, approveDirectorProposal, revisePendingPlanTask, approveDirectorPlan, cancelPendingDirectorPlan };
}
