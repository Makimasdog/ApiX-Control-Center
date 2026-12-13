import { createHash, randomUUID } from 'node:crypto';

function matchEmployee(employees, hint) {
  const text = hint.toLowerCase();
  const scored = employees.map((employee) => {
    let score = 0;
    for (const keyword of ["代码", "code", "实现", "开发"]) if (text.includes(keyword) && /开发|工程|code|implement/i.test(`${employee.role} ${employee.name}`)) score += 3;
    for (const keyword of ["测试", "test", "验证"]) if (text.includes(keyword) && /测试|test|qa/i.test(`${employee.role} ${employee.name}`)) score += 3;
    for (const keyword of ["审查", "review", "安全"]) if (text.includes(keyword) && /审查|review|安全/i.test(`${employee.role} ${employee.name}`)) score += 3;
    for (const keyword of ["文档", "研究", "报告", "research"]) if (text.includes(keyword) && /文档|研究|报告|research/i.test(`${employee.role} ${employee.name}`)) score += 3;
    if (/(审查|review|安全)/i.test(text) && /(审查|review|安全)/i.test(`${employee.role} ${employee.name}`)) score += 8;
    if (/(实现|开发|implement)/i.test(text) && /(开发|工程|developer|implement)/i.test(`${employee.role} ${employee.name}`)) score += 5;
    return { employee, score };
  }).sort((a, b) => b.score - a.score);
  return scored[0]?.employee;
}

function splitGoal(goal) {
  const clean = String(goal ?? "").trim();
  if (!clean) throw new Error("请输入 Director 目标");
  const parts = clean.split(/(?:\n|。|；|;)/).map((part) => part.trim()).filter(Boolean);
  if (parts.length >= 2) return parts.slice(0, 4);
  return [
    `分析目标与现状：${clean}`,
    `实施主要变更：${clean}`,
    `验证结果并整理交付物：${clean}`,
  ];
}
export function normalizeDirectorSteps(rawSteps, goal, employees) {
  const candidate = Array.isArray(rawSteps) && rawSteps.length >= 2 && rawSteps.length <= 8 ? rawSteps : splitGoal(goal).map((prompt, index) => ({ prompt, dependsOn: index ? [index - 1] : [] }));
  return candidate.map((item, index) => {
    const prompt = String(item.prompt ?? "").trim().slice(0, 20000) || `完成目标的第 ${index + 1} 步：${goal}`;
    const chosen = employees.find((employee) => employee.id === item.employeeId) ?? matchEmployee(employees, prompt);
    return { prompt, employeeId: chosen?.id ?? null, dependsOn: Array.isArray(item.dependsOn) ? [...new Set(item.dependsOn.filter((value) => Number.isInteger(value) && value >= 0 && value < index))] : [] };
  });
}

export function directorPrompt(project, history, employees, progress, message) {
  return `APIX_DIRECTOR_JSON\n你是 ApiX 主 Agent（Director）。只负责理解用户、整理需求、设计可修改的多 Agent 提案，不运行工具，也不声称任务已经完成。只返回一个 JSON 对象，不要 Markdown。格式：{"reply":"给用户的简短中文答复","goal":"可检查的目标","steps":[{"prompt":"具体任务","employeeId":"可用员工 ID 或空字符串","dependsOn":[前序步骤的零基索引]}],"memoryCandidates":[{"category":"需求或决策","title":"短标题","content":"整理后的事实","evidence":"用户原话中的准确片段"}]}。需要新计划时 steps 为 2 至 8 项；仅回答问题、解释进度或澄清时 steps=[]，不要重复创建计划。无依赖步骤可以并行。未确定的内容在 reply 中提出，不能擅自启动任务。记忆候选必须有可在用户原话中逐字找到的 evidence，不要编造。对于正在执行的计划，先根据下列真实状态向用户说明进展；如需调整，只提新草案，不声称已改变运行中任务。\n项目：${project.name}\n项目描述：${project.description}\n可用员工：${JSON.stringify(employees.map((item) => ({ id: item.id, name: item.name, role: item.role, department: item.department })))}\n当前计划与任务状态：${JSON.stringify(progress)}\n最近对话：${JSON.stringify(history.map((item) => ({ role: item.role, content: item.content.slice(0, 1500) })))}\n用户最新消息：${message}`;
}

export function createPlanStore({ db, row, rows, now, runtimes }) {
  // ===== Director 规划与协作计划 =====
  /**
   * createDirectorPlan - 创建 Director 规划（多步骤任务）
   *
   * @param {Object} input - { projectId, goal }
   * @returns {string} 计划 ID
   *
   * 将目标拆分为多个步骤，自动匹配员工，创建任务链
   * 步骤之间可以有依赖关系，支持并行执行
   */
  function createDirectorPlan(input) {
    const project = row("SELECT * FROM projects WHERE id=?", input.projectId);
    const employees = rows("SELECT * FROM employees WHERE enabled=1 AND deleted_at IS NULL").filter((employee) => runtimes().some((runtime) => runtime.id === employee.runtime && runtime.available));
    if (!project || employees.length === 0) throw new Error("请先选择项目并注册至少一个可用员工");
    const steps = splitGoal(input.goal);
    const planId = randomUUID();
    db.exec("BEGIN");
    try {
      db.prepare("INSERT INTO plans(id,project_id,goal,status,created_at,updated_at) VALUES (?,?,?,?,?,?)").run(planId, project.id, String(input.goal).trim().slice(0, 20000), "planned", now(), now());
      let previous = null;
      for (const [index, step] of steps.entries()) {
        const employee = matchEmployee(employees, step) ?? employees[index % employees.length];
        const taskId = randomUUID(); const approvalId = randomUUID();
        db.prepare("INSERT INTO tasks(id,project_id,runtime,prompt,status,created_at,updated_at,employee_id,plan_id) VALUES (?,?,?,?,?,?,?,?,?)").run(taskId, project.id, employee.runtime, step, "awaiting_approval", now(), now(), employee.id, planId);
        db.prepare("INSERT INTO approvals(id,task_id,action,status,created_at,target_path,prompt_hash) VALUES (?,?,?,?,?,?,?)").run(approvalId, taskId, "start-agent-in-project", "pending", now(), project.path, createHash("sha256").update(step).digest("hex"));
        if (previous) db.prepare("INSERT INTO task_dependencies(task_id,depends_on_id) VALUES (?,?)").run(taskId, previous);
        previous = taskId;
      }
      db.exec("COMMIT");
    } catch (error) { db.exec("ROLLBACK"); throw error; }
    return planId;
  }
  function plans() {
    return rows("SELECT p.*,pr.name AS project_name,(SELECT COUNT(*) FROM tasks t WHERE t.plan_id=p.id) AS task_count,CASE WHEN EXISTS (SELECT 1 FROM tasks t WHERE t.plan_id=p.id AND t.status IN ('failed','blocked','cancelled','unknown','rejected','needs_revision')) THEN 'blocked' WHEN (SELECT COUNT(*) FROM tasks t WHERE t.plan_id=p.id AND t.status IN ('completed','accepted'))=(SELECT COUNT(*) FROM tasks t WHERE t.plan_id=p.id) THEN 'completed' WHEN EXISTS (SELECT 1 FROM tasks t WHERE t.plan_id=p.id AND t.status IN ('running','stopping')) THEN 'running' WHEN EXISTS (SELECT 1 FROM tasks t WHERE t.plan_id=p.id AND t.status='queued') THEN 'queued' ELSE p.status END AS derived_status FROM plans p JOIN projects pr ON pr.id=p.project_id ORDER BY p.created_at DESC");
  }

  function saveWorkflowPack(input) {
    const id = String(input.id ?? "").trim();
    const name = String(input.name ?? "").trim().slice(0, 100);
    const steps = input.steps;
    if (!/^[a-z0-9-]{2,60}$/.test(id) || !name || !Array.isArray(steps) || steps.length < 2 || steps.length > 12) throw new Error("Pack 需要标识、名称及 2 至 12 个步骤");
    for (const [index, step] of steps.entries()) {
      if (!String(step.prompt ?? "").trim() || !Array.isArray(step.dependsOn) || step.dependsOn.some((value) => !Number.isInteger(value) || value < 0 || value >= index)) throw new Error(`Pack 步骤 ${index + 1} 无效或依赖不在前序步骤中`);
    }
    const version = (row("SELECT MAX(version) AS version FROM workflow_packs WHERE id=?", id)?.version ?? 0) + 1;
    db.prepare("INSERT INTO workflow_packs(id,version,name,definition,created_at) VALUES (?,?,?,?,?)").run(id, version, name, JSON.stringify({ steps }), now());
    return { id, version };
  }

  function workflowPack(id, version) {
    const pack = version ? row("SELECT * FROM workflow_packs WHERE id=? AND version=?", id, version) : row("SELECT * FROM workflow_packs WHERE id=? ORDER BY version DESC LIMIT 1", id);
    if (!pack) throw new Error("Workflow Pack 不存在");
    return { ...pack, definition: JSON.parse(pack.definition) };
  }

  function createCollaborativePlan(input) {
    const project = row("SELECT * FROM projects WHERE id=?", input.projectId);
    const goal = String(input.goal ?? "").trim().slice(0, 20000);
    const pack = input.packId ? workflowPack(input.packId, input.packVersion) : null;
    const steps = pack ? pack.definition.steps.map((step, index) => ({ ...step, employeeId: input.steps?.[index]?.employeeId, repositoryId: input.steps?.[index]?.repositoryId, departmentId: input.steps?.[index]?.departmentId })) : input.steps;
    if (!project || !goal || !Array.isArray(steps) || steps.length < 2 || steps.length > 12) throw new Error("请选择项目、目标及 2 至 12 个协作步骤");
    const prepared = steps.map((step, index) => {
      const employee = row("SELECT * FROM employees WHERE id=? AND enabled=1 AND deleted_at IS NULL", step.employeeId);
      const repository = step.repositoryId ? row("SELECT * FROM project_repositories WHERE id=? AND project_id=?", step.repositoryId, project.id) : null;
      const department = step.departmentId ? row("SELECT * FROM departments WHERE id=?", step.departmentId) : null;
      const prompt = String(step.prompt ?? "").replaceAll("{goal}", goal).trim();
      if (!employee || !runtimes().some((runtime) => runtime.id === employee.runtime && runtime.available) || !prompt || prompt.length > 20000 || (step.repositoryId && !repository) || (step.departmentId && (!department || (employee.department !== department.name && employee.id !== department.manager_id))) || !Array.isArray(step.dependsOn) || step.dependsOn.some((value) => !Number.isInteger(value) || value < 0 || value >= index)) throw new Error(`协作步骤 ${index + 1} 的员工、仓库、部门或依赖无效`);
      return { employee, repository, department, prompt, dependsOn: [...new Set(step.dependsOn)] };
    });
    const planId = randomUUID();
    const taskIds = prepared.map(() => randomUUID());
    db.exec("BEGIN");
    try {
      db.prepare("INSERT INTO plans(id,project_id,goal,status,created_at,updated_at,pack_id,pack_version,mode) VALUES (?,?,?,?,?,?,?,?,?)").run(planId, project.id, goal, "planned", now(), now(), pack?.id ?? null, pack?.version ?? null, "collaboration");
      for (const [index, step] of prepared.entries()) {
        const taskId = taskIds[index];
        db.prepare("INSERT INTO tasks(id,project_id,runtime,prompt,status,created_at,updated_at,employee_id,plan_id,repository_id,department_id) VALUES (?,?,?,?,?,?,?,?,?,?,?)").run(taskId, project.id, step.employee.runtime, step.prompt, "awaiting_approval", now(), now(), step.employee.id, planId, step.repository?.id ?? null, step.department?.id ?? null);
        db.prepare("INSERT INTO approvals(id,task_id,action,status,created_at,target_path,prompt_hash) VALUES (?,?,?,?,?,?,?)").run(randomUUID(), taskId, "start-agent-in-project", "pending", now(), step.repository?.path ?? project.path, createHash("sha256").update(step.prompt).digest("hex"));
        for (const dependency of step.dependsOn) db.prepare("INSERT INTO task_dependencies(task_id,depends_on_id) VALUES (?,?)").run(taskId, taskIds[dependency]);
      }
      db.exec("COMMIT");
    } catch (error) { db.exec("ROLLBACK"); throw error; }
    return { id: planId, taskIds };
  }

  return { createDirectorPlan, plans, saveWorkflowPack, workflowPack, createCollaborativePlan };
}
