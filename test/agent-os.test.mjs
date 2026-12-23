import {fetch} from './local-fetch.mjs';
import { test } from "node:test";
import {startModelFixture} from './fake-model-http.mjs';
import {serviceDiagnostics,stopService,waitServiceReady} from './service-diagnostics.mjs';
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { mkdtemp, rm, writeFile, readFile, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { createServer } from "node:net";
import { ensureModuleSchema } from '../dist/src/infrastructure/schema.js';

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
async function isolatedProject(dataDir) {
  const project = join(dataDir, 'project');
  await mkdir(project);
  execFileSync('git', ['-c','core.autocrlf=false','init', '-q', project]);
  await writeFile(join(project, 'README.md'), 'Isolated ApiX test project\n');
  execFileSync('git', ['-c','core.autocrlf=false','add', 'README.md'], {cwd: project});
  execFileSync('git', ['-c','core.autocrlf=false','-c', 'user.name=ApiX Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'fixture'], {cwd: project});
  return project;
}
const serverErrors = new Map();
const post = async (port, path, body, expected = 200) => {
  const response = await fetch(`http://127.0.0.1:${port}${path}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  const data = await response.json();
  assert.equal(response.status, expected, JSON.stringify(data));
  return data;
};
const snapshot = async (port) => {
  try { return await (await fetch(`http://127.0.0.1:${port}/api/snapshot`)).json(); }
  catch (error) { throw new Error(`ApiX snapshot failed: ${error.message}; cause: ${error.cause?.code ?? error.cause ?? "unknown"}; server stderr: ${serverErrors.get(port) ?? ""}`); }
};
async function waitFor(predicate, timeout = 10000) {
  const started = Date.now();
  while (Date.now() - started < timeout) {
    const result = await predicate();
    if (result) return result;
    await new Promise((done) => setTimeout(done, 50));
  }
  throw new Error("Timed out waiting for Agent state");
}
async function freePort() {
  return new Promise((resolvePort, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const port = server.address().port;
      server.close(() => resolvePort(port));
    });
  });
}
async function startServer(port, dataDir) {
  const model=await startModelFixture();
  const child = spawn(process.execPath, [join(root, "server.mjs")], { cwd: root, env: { ...process.env, APIX_LEGACY_API: "1", APIX_CLAUDE_ENTRY: join(root, "test", "fake-claude.mjs"), PORT: String(port), APIX_DATA_DIR: dataDir, APIX_PI_ENTRY: join(root, "test", "fake-pi.mjs"), APIX_CODEX_ENTRY: join(root, "test", "fake-codex.mjs") }, stdio: ["ignore", "ignore", "pipe"] });
  let stderr = "";
  child.stderr.on("data", (chunk) => { stderr = (stderr + chunk.toString()).slice(-4000); serverErrors.set(port, stderr); });
  const diagnostics = serviceDiagnostics(child);
  let closingModel;
  const closeModel = () => closingModel ??= model.close();
  child.once('close', () => void closeModel());
  try {
    await waitServiceReady(diagnostics, `http://127.0.0.1:${port}/api/snapshot`, { timeoutMs: 30000 });
    await post(port, '/api/manager/settings', {baseUrl:model.baseUrl,model:'fixture-model',apiType:'openai-completions',apiKeyEnv:''});
    return child;
  } catch (error) {
    try { await stopService(child); }
    finally { await closeModel(); }
    throw error;
  }
}

test("P0 task lifecycle, both adapters, stop, review, and restart history", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "apix-os-test-"));
  const port = await freePort();
  let server;
  try {
    server = await startServer(port, dataDir);
    const initial = await snapshot(port);
    assert(["pi", "codex", "claude"].every((id) => initial.runtimes.some((item) => item.id === id && item.available && item.managed)));
    const { id: projectId } = await post(port, "/api/projects", { name: "Test project", path: root });
    // 本用例验证人工审批链路：显式选择逐次确认，保持每个任务都要点一次批准
    await post(port, "/api/permissions", { projectId, subject: "apix", mode: "ask_approval", version: 0 });
    const employees = {};
    for (const runtime of ["pi", "codex"]) {
      employees[runtime] = (await post(port, "/api/employees", { name: `${runtime} reviewer`, runtime, role: "Reviewer", department: "Engineering" })).id;
    }
    assert.equal((await snapshot(port)).employees.length, 2);
    for (const runtime of ["pi", "codex"]) {
      const { taskId, approvalId } = await post(port, "/api/tasks", { projectId, employeeId: employees[runtime], prompt: "inspect" });
      const before = await snapshot(port);
      assert.equal(before.tasks.find((item) => item.id === taskId).status, "awaiting_approval");
      assert.equal(before.tasks.find((item) => item.id === taskId).employee_name, `${runtime} reviewer`);
      assert.equal(before.runs.length, runtime === "pi" ? 0 : 1);
      const pathChange = await fetch(`http://127.0.0.1:${port}/api/projects/${projectId}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ name: "Test project", path: join(root, "test") }) });
      assert.equal(pathChange.status, 400);
      await post(port, `/api/approvals/${approvalId}`, { approved: true });
      await waitFor(async () => (await snapshot(port)).tasks.find((item) => item.id === taskId)?.status === "completed");
      const done = await snapshot(port);
      assert.match(done.tasks.find((item) => item.id === taskId).result, /result: inspect/);
      assert(done.artifacts.some((item) => item.run_id === done.runs.find((run) => run.task_id === taskId).id));
      const details = (await (await fetch(`http://127.0.0.1:${port}/api/tasks/${taskId}/details`)).json());
      assert(details.events.some((item) => item.kind === "run_exited"));
      if (runtime === "codex") assert.equal(details.events.find((item) => item.kind === "run_started").payload.gitRepoCheckSkipped, false);
      assert.equal(details.artifacts.length, 1);
      await post(port, `/api/tasks/${taskId}/review`, { accepted: true });
      assert.equal((await snapshot(port)).tasks.find((item) => item.id === taskId).status, "accepted");
    }
    const errorTask = await post(port, "/api/tasks", { projectId, employeeId: employees.pi, prompt: "provider-error" });
    await post(port, `/api/approvals/${errorTask.approvalId}`, { approved: true });
    await waitFor(async () => (await snapshot(port)).tasks.find((item) => item.id === errorTask.taskId)?.status === "failed");
    const many = await post(port, "/api/tasks", { projectId, employeeId: employees.pi, prompt: "many-events" });
    await post(port, `/api/approvals/${many.approvalId}`, { approved: true });
    await waitFor(async () => (await snapshot(port)).tasks.find((item) => item.id === many.taskId)?.status === "completed");
    const manyDetails = await (await fetch(`http://127.0.0.1:${port}/api/tasks/${many.taskId}/details`)).json();
    assert(manyDetails.events.length >= 350);
    assert.equal((await snapshot(port)).events.length, 300);
    const { taskId, approvalId } = await post(port, "/api/tasks", { projectId, employeeId: employees.pi, prompt: "hold" });
    const { runId } = await post(port, `/api/approvals/${approvalId}`, { approved: true });
    await post(port, `/api/runs/${runId}/stop`, {});
    await waitFor(async () => (await snapshot(port)).tasks.find((item) => item.id === taskId)?.status === "cancelled");
    const pending = await post(port, "/api/tasks", { projectId, employeeId: employees.codex, prompt: "reject" });
    await post(port, `/api/approvals/${pending.approvalId}`, { approved: false });
    assert.equal((await snapshot(port)).tasks.find((item) => item.id === pending.taskId).status, "rejected");
    const interrupted = await post(port, "/api/tasks", { projectId, employeeId: employees.pi, prompt: "hold" });
    const active = await post(port, `/api/approvals/${interrupted.approvalId}`, { approved: true });
    assert.equal((await snapshot(port)).runs.find((item) => item.id === active.runId).status, "running");
    await stopService(server);
    server = await startServer(port, dataDir);
    const restored = await snapshot(port);
    assert.equal(restored.tasks.length, 7);
    assert.equal(restored.events.some((item) => item.kind === "stop_requested"), true);
    assert.equal(restored.approvals.filter((item) => item.status === "approved").length, 6);
    assert.equal(restored.tasks.find((item) => item.id === interrupted.taskId).status, "unknown");
    assert.equal(restored.runs.find((item) => item.id === active.runId).status_confidence, "unavailable");
    assert.equal(restored.employees.length, 2);
    await post(port, `/api/employees/${employees.pi}`, { name: "Pi reviewer", role: "Reviewer", department: "Engineering", enabled: false });
    const disabledTask = await fetch(`http://127.0.0.1:${port}/api/tasks`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ projectId, employeeId: employees.pi, prompt: "unavailable" }) });
    assert.equal(disabledTask.status, 400);
  } finally {
    await stopService(server);
    const absolute = resolve(dataDir);
    assert(absolute.startsWith(resolve(tmpdir()) + (process.platform === "win32" ? "\\" : "/")));
    await rm(absolute, { recursive: true, force: true });
  }
});

test("schema migration releases a pending task from version 1 exactly once", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "apix-os-migrate-"));
  const port = await freePort();
  const legacyPath = await isolatedProject(dataDir);
  const projectId = "legacy-project";
  const taskId = "legacy-task";
  const approvalId = "legacy-approval";
  const gateId = "legacy-gate";
  const dbPath = join(dataDir, "apix.sqlite");
  const old = new DatabaseSync(dbPath);
  old.exec(`CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY);
    INSERT INTO schema_migrations(version) VALUES (1);
    CREATE TABLE projects (id TEXT PRIMARY KEY, name TEXT NOT NULL, path TEXT NOT NULL UNIQUE, description TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL);
    CREATE TABLE tasks (id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id), runtime TEXT NOT NULL, prompt TEXT NOT NULL, status TEXT NOT NULL, result TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
    CREATE TABLE approvals (id TEXT PRIMARY KEY, task_id TEXT NOT NULL REFERENCES tasks(id), action TEXT NOT NULL, status TEXT NOT NULL, created_at TEXT NOT NULL, resolved_at TEXT);`);
  old.prepare("INSERT INTO projects VALUES (?,?,?,?,?)").run(projectId, "Legacy", legacyPath, "", new Date().toISOString());
  old.prepare("INSERT INTO tasks VALUES (?,?,?,?,?,?,?,?)").run(taskId, projectId, "pi", "inspect", "awaiting_approval", "", new Date().toISOString(), new Date().toISOString());
  old.prepare("INSERT INTO approvals VALUES (?,?,?,?,?,?)").run(approvalId, taskId, "start-agent-in-project", "pending", new Date().toISOString(), null);
  // 用真实模块建表语句补出决策门，避免在测试里抄一份 DDL；迁移必须关掉这张历史卡。
  ensureModuleSchema(old, "coordination-decision-gates");
  old.prepare("INSERT INTO decision_gates(id,project_id,gate_key,kind,source,title,task_id,state,created_at,updated_at) VALUES (?,?,?,?,?,?,?,'open',?,?)")
    .run(gateId, projectId, `approval:${taskId}`, "approval", "task", "任务等待批准", taskId, new Date().toISOString(), new Date().toISOString());
  old.close();
  const readLegacy = () => {
    const db = new DatabaseSync(dbPath, { readOnly: true });
    try {
      return {
        approval: db.prepare("SELECT status,resolved_at FROM approvals WHERE id=?").get(approvalId),
        gate: db.prepare("SELECT state,answered_by FROM decision_gates WHERE id=?").get(gateId),
        events: db.prepare("SELECT COUNT(*) AS n FROM apix_ledger WHERE aggregate_id=? AND kind='task.status_changed' AND json_extract(payload,'$.reason')='migration-auto-allow'").get(taskId).n,
        queued: db.prepare("SELECT json_extract(payload,'$.status') AS status FROM apix_ledger WHERE aggregate_id=? AND kind='task.status_changed' AND json_extract(payload,'$.reason')='migration-auto-allow'").get(taskId)?.status,
        version: db.prepare("SELECT COUNT(*) AS n FROM schema_migrations WHERE version=17").get().n,
      };
    } finally { db.close(); }
  };
  let server;
  try {
    server = await startServer(port, dataDir);
    const migrated = await snapshot(port);
    // 历史待审任务按默认全自动放行：审批通过并留下放行时间、审批卡关闭、账本记 queued。
    // 迁移后的队列复核会立刻派发这个任务（本夹具的运行时可用），所以线上状态可能已越过 queued。
    assert.notEqual(migrated.tasks.find((item) => item.id === taskId).status, "awaiting_approval");
    const current = migrated.tasks.find(item => item.id === taskId);
    assert(["queued", "running", "completed", "accepted"].includes(current.status), `迁移后状态 ${current.status} ${current.result?.slice(0,120)}`);
    assert.equal(migrated.approvals.find((item) => item.id === approvalId).target_path, legacyPath);
    const released = readLegacy();
    assert.equal(released.approval.status, "approved");
    assert.ok(released.approval.resolved_at, "审批应补上 resolved_at");
    assert.equal(released.gate.state, "closed");
    assert.equal(released.gate.answered_by, "auto");
    assert.equal(released.events, 1, "迁移应只写一条放行事件");
    assert.equal(released.queued, "queued");
    assert.equal(released.version, 1);
    assert.equal(migrated.employees.length, 0);
    assert.equal(migrated.conversations.length, 1);
    assert.equal(migrated.tasks.find((item) => item.id === taskId).conversation_id, migrated.conversations[0].id);
    // 重复启动不再执行迁移，也不重复写放行事件。
    await stopService(server);
    server = await startServer(port, dataDir);
    const restarted = readLegacy();
    assert.equal(restarted.events, 1, "迁移重复执行会重复写事件");
    assert.equal(restarted.gate.state, "closed");
    assert.equal(restarted.version, 1);
  } finally {
    await stopService(server);
    const absolute = resolve(dataDir);
    assert(absolute.startsWith(resolve(tmpdir()) + (process.platform === "win32" ? "\\" : "/")));
    await rm(absolute, { recursive: true, force: true });
  }
});

test("Director creates a matched dependency plan and advances the DAG", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "apix-os-plan-"));
  const port = await freePort();
  let server;
  try {
    const project = await isolatedProject(dataDir);
    server = await startServer(port, dataDir);
    const { id: projectId } = await post(port, "/api/projects", { name: "Plan project", path: project });
    const developer = (await post(port, "/api/employees", { name: "Developer", runtime: "pi", role: "开发工程师", department: "研发" })).id;
    const reviewer = (await post(port, "/api/employees", { name: "Reviewer", runtime: "codex", role: "代码审查", department: "质量" })).id;
    const plan = await post(port, "/api/director/plans", { projectId, goal: "实现登录功能；代码审查" });
    const planned = await snapshot(port);
    assert.equal(planned.plans.find((item) => item.id === plan.id).task_count, 2);
    const planTasks = planned.tasks.filter((item) => item.plan_id === plan.id);
    assert.equal(planTasks.length, 2);
    const dependentId = planned.dependencies[0].task_id;
    assert.equal(planTasks.find((item) => item.id !== dependentId).employee_id, developer);
    assert.equal(planTasks.find((item) => item.id === dependentId).employee_id, reviewer);
    assert.equal(planned.dependencies.length, 1);
    const approvals = planned.approvals.filter((item) => planTasks.some((task) => task.id === item.task_id));
    const dependentApproval = approvals.find((item) => item.task_id === dependentId);
    const rootId = planTasks.find((item) => item.id !== dependentId).id;
    const rootApproval = approvals.find((item) => item.task_id === rootId);
    await post(port, `/api/approvals/${dependentApproval.id}`, { approved: true });
    let queued = await snapshot(port);
    assert.equal(queued.tasks.find((item) => item.id === dependentId).status, "queued");
    await post(port, `/api/approvals/${rootApproval.id}`, { approved: true });
    await waitFor(async () => (await snapshot(port)).tasks.filter((item) => item.plan_id === plan.id).every((item) => item.status === "completed"));
    const finished = await snapshot(port);
    assert.equal(finished.workspaces.filter((item) => planTasks.some((task) => task.id === item.task_id)).length, 2);
    assert(finished.tasks.filter((item) => item.plan_id === plan.id).every((item) => item.workspace_path));
  } finally {
    await stopService(server);
    const absolute = resolve(dataDir);
    assert(absolute.startsWith(resolve(tmpdir()) + (process.platform === "win32" ? "\\" : "/")));
    await rm(absolute, { recursive: true, force: true });
  }
});

test("Phase 3 parallel work, meeting review, integration approval, conflict, and restart", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "apix-os-team-data-"));
  const repo = await mkdtemp(join(tmpdir(), "apix-os-team-repo-"));
  const repo2 = await mkdtemp(join(tmpdir(), "apix-os-team-second-"));
  const port = await freePort();
  let server;
  try {
    execFileSync("git", ["init", "-q"], { cwd: repo });
    execFileSync("git", ["config", "user.name", "ApiX test"], { cwd: repo });
    execFileSync("git", ["config", "user.email", "apix@example.test"], { cwd: repo });
    await writeFile(join(repo, "a.txt"), "base a");
    await writeFile(join(repo, "b.txt"), "base b");
    execFileSync("git", ["add", "a.txt", "b.txt"], { cwd: repo });
    execFileSync("git", ["commit", "-qm", "base"], { cwd: repo });
    execFileSync("git", ["init", "-q"], { cwd: repo2 });
    execFileSync("git", ["config", "user.name", "ApiX test"], { cwd: repo2 });
    execFileSync("git", ["config", "user.email", "apix@example.test"], { cwd: repo2 });
    await writeFile(join(repo2, "a.txt"), "secondary base");
    execFileSync("git", ["add", "a.txt"], { cwd: repo2 });
    execFileSync("git", ["commit", "-qm", "base"], { cwd: repo2 });
    server = await startServer(port, dataDir);
    const projectId = (await post(port, "/api/projects", { name: "Team", path: repo })).id;
    const alpha = (await post(port, "/api/employees", { name: "Alpha", runtime: "pi", role: "Developer", department: "Engineering" })).id;
    const beta = (await post(port, "/api/employees", { name: "Beta", runtime: "pi", role: "Reviewer", department: "Quality" })).id;
    const departmentId = (await post(port, "/api/departments", { name: "Engineering", managerId: alpha })).id;
    const pack = await post(port, "/api/packs", { id: "parallel", name: "Parallel", steps: [{ prompt: "write-file:a.txt:first", dependsOn: [] }, { prompt: "write-file:b.txt:second", dependsOn: [] }, { prompt: "Review both changes", dependsOn: [0, 1] }] });
    const plan = await post(port, "/api/collaboration/plans", { projectId, goal: "parallel work", packId: pack.id, packVersion: pack.version, steps: [{ employeeId: alpha, departmentId }, { employeeId: beta }, { employeeId: alpha }] });
    const planned = await snapshot(port);
    assert.equal(planned.dependencies.filter((item) => plan.taskIds.includes(item.task_id)).length, 2);
    assert.equal(planned.tasks.find((item) => item.id === plan.taskIds[0]).department_id, departmentId);
    const approvals = planned.approvals.filter((item) => plan.taskIds.includes(item.task_id));
    for (const approval of approvals) await post(port, `/api/approvals/${approval.id}`, { approved: true });
    await waitFor(async () => (await snapshot(port)).tasks.filter((item) => plan.taskIds.slice(0, 2).includes(item.id)).every((item) => item.status === "completed"));
    assert.equal((await snapshot(port)).tasks.find((item) => item.id === plan.taskIds[2]).status, "queued");
    for (const id of plan.taskIds.slice(0, 2)) await post(port, `/api/tasks/${id}/review`, { accepted: true });
    await waitFor(async () => (await snapshot(port)).tasks.find((item) => item.id === plan.taskIds[2])?.status === "completed");
    const handoff = await snapshot(port);
    const reviewInput = handoff.tasks.find((item) => item.id === plan.taskIds[2]).result;
    assert.match(reviewInput, /前置交付物/);
    for (const artifact of handoff.sharedArtifacts.filter(item => plan.taskIds.slice(0,2).includes(item.task_id))) assert(reviewInput.includes(artifact.id), 'dependency artifacts must retain their source references');
    await post(port, `/api/tasks/${plan.taskIds[2]}/review`, { accepted: true });
    const managerReview = await post(port, "/api/manager-reviews", { planId: plan.id, departmentId });
    await post(port, `/api/approvals/${managerReview.approvalId}`, { approved: true });
    await waitFor(async () => (await snapshot(port)).tasks.find((item) => item.id === managerReview.taskId)?.status === "completed");
    assert.equal((await snapshot(port)).tasks.find((item) => item.id === managerReview.taskId).kind, "manager_review");
    await post(port, `/api/tasks/${managerReview.taskId}/review`, { accepted: true });
    const integration = await post(port, "/api/integrations", { planId: plan.id });
    assert.equal(integration.status, "ready");
    assert.deepEqual(integration.report.changedFiles.sort(), ["a.txt", "b.txt"]);
    assert.equal(await readFile(join(repo, "a.txt"), "utf8"), "base a");
    await post(port, `/api/integrations/${integration.id}/apply`, {});
    assert.equal(await readFile(join(repo, "a.txt"), "utf8"), "first");
    assert.equal(await readFile(join(repo, "b.txt"), "utf8"), "second");
    const meetingId = (await post(port, "/api/meetings", { planId: plan.id, sourceTaskId: plan.taskIds[0], topic: "Code review", reviewerIds: [alpha, beta] })).id;
    const meetingItems = (await snapshot(port)).meetingItems.filter((item) => item.meeting_id === meetingId);
    assert.equal(meetingItems.length, 2);
    const meetingApprovals = (await snapshot(port)).approvals.filter((item) => meetingItems.some((entry) => entry.task_id === item.task_id));
    for (const approval of meetingApprovals) await post(port, `/api/approvals/${approval.id}`, { approved: true });
    await waitFor(async () => (await snapshot(port)).meetings.find((item) => item.id === meetingId)?.derived_status === "completed");
    const meetingResult = (await snapshot(port)).sharedArtifacts.filter((item) => meetingItems.some((entry) => entry.task_id === item.task_id));
    assert.equal(meetingResult.length, 2);
    await stopService(server);
    server = await startServer(port, dataDir);
    assert.equal((await snapshot(port)).integrations.find((item) => item.id === integration.id).status, "applied");
    assert.equal((await snapshot(port)).meetings.find((item) => item.id === meetingId).derived_status, "completed");
    execFileSync("git", ["add", "a.txt", "b.txt"], { cwd: repo });
    execFileSync("git", ["commit", "-qm", "integrated"], { cwd: repo });
    const conflictPlan = await post(port, "/api/collaboration/plans", { projectId, goal: "conflict", steps: [{ prompt: "write-file:a.txt:left", employeeId: alpha, dependsOn: [] }, { prompt: "write-file:a.txt:right", employeeId: beta, dependsOn: [] }] });
    const conflictApprovals = (await snapshot(port)).approvals.filter((item) => conflictPlan.taskIds.includes(item.task_id));
    for (const approval of conflictApprovals) await post(port, `/api/approvals/${approval.id}`, { approved: true });
    await waitFor(async () => (await snapshot(port)).tasks.filter((item) => conflictPlan.taskIds.includes(item.id)).every((item) => item.status === "completed"));
    for (const id of conflictPlan.taskIds) await post(port, `/api/tasks/${id}/review`, { accepted: true });
    const conflict = await post(port, "/api/integrations", { planId: conflictPlan.id });
    assert.equal(conflict.status, "conflict");
    assert.equal(conflict.report.conflicts.length, 1);
    const rejected = await fetch(`http://127.0.0.1:${port}/api/integrations/${conflict.id}/apply`, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
    assert.equal(rejected.status, 400);
    assert.equal(await readFile(join(repo, "a.txt"), "utf8"), "first");
    const repositoryId = (await post(port, "/api/repositories", { projectId, name: "Secondary", path: repo2 })).id;
    const multi = await post(port, "/api/collaboration/plans", { projectId, goal: "two repositories", steps: [{ prompt: "write-file:b.txt:main", employeeId: alpha, dependsOn: [] }, { prompt: "write-file:a.txt:secondary", employeeId: beta, repositoryId, dependsOn: [] }] });
    for (const approval of (await snapshot(port)).approvals.filter((item) => multi.taskIds.includes(item.task_id))) await post(port, `/api/approvals/${approval.id}`, { approved: true });
    await waitFor(async () => (await snapshot(port)).tasks.filter((item) => multi.taskIds.includes(item.id)).every((item) => item.status === "completed"));
    for (const id of multi.taskIds) await post(port, `/api/tasks/${id}/review`, { accepted: true });
    const mainReview = await post(port, "/api/integrations", { planId: multi.id });
    const secondReview = await post(port, "/api/integrations", { planId: multi.id, repositoryId });
    assert.equal(mainReview.status, "ready");
    assert.equal(secondReview.status, "ready");
    await post(port, `/api/integrations/${mainReview.id}/apply`, {});
    await post(port, `/api/integrations/${secondReview.id}/apply`, {});
    assert.equal(await readFile(join(repo, "b.txt"), "utf8"), "main");
    assert.equal(await readFile(join(repo2, "a.txt"), "utf8"), "secondary");
  } finally {
    await stopService(server);
    execFileSync("git", ["worktree", "prune"], { cwd: repo });
    execFileSync("git", ["worktree", "prune"], { cwd: repo2 });
    for (const path of [dataDir, repo, repo2]) {
      const absolute = resolve(path);
      assert(absolute.startsWith(resolve(tmpdir()) + (process.platform === "win32" ? "\\" : "/")));
      await rm(absolute, { recursive: true, force: true });
    }
  }
});

test("Codex runs in an approved non-Git project and keeps CLI failures visible", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "apix-os-nongit-data-"));
  const projectPath = await mkdtemp(join(tmpdir(), "apix-os-nongit-project-"));
  const port = await freePort();
  let server;
  try {
    assert.throws(() => execFileSync("git", ["rev-parse", "--show-toplevel"], { cwd: projectPath, stdio: "ignore" }));
    server = await startServer(port, dataDir);
    const projectId = (await post(port, "/api/projects", { name: "Non-Git project", path: projectPath })).id;
    const employeeId = (await post(port, "/api/employees", { name: "Codex", runtime: "codex", role: "Analyst" })).id;
    // 默认全自动：不点审批，任务直接排队并启动
    const first = await post(port, "/api/tasks", { projectId, employeeId, prompt: "inspect" });
    await waitFor(async () => (await snapshot(port)).tasks.find((item) => item.id === first.taskId)?.status === "completed");
    const details = await (await fetch(`http://127.0.0.1:${port}/api/tasks/${first.taskId}/details`)).json();
    assert.equal(details.events.find((item) => item.kind === "run_started").payload.gitRepoCheckSkipped, true);
    const failed = await post(port, "/api/tasks", { projectId, employeeId, prompt: "cli-error" });
    await waitFor(async () => (await snapshot(port)).tasks.find((item) => item.id === failed.taskId)?.status === "failed");
    assert.match((await snapshot(port)).tasks.find((item) => item.id === failed.taskId).result, /fixture failed before a response/);
  } finally {
    await stopService(server);
    for (const path of [dataDir, projectPath]) {
      const absolute = resolve(path);
      assert(absolute.startsWith(resolve(tmpdir()) + (process.platform === "win32" ? "\\" : "/")));
      await rm(absolute, { recursive: true, force: true });
    }
  }
});

test("Phase 4 conversations, memory lifecycle, employee removal, and explicit recovery survive restart", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "apix-os-phase4-"));
  const port = await freePort();
  let server;
  try {
    server = await startServer(port, dataDir);
    const projectId = (await post(port, "/api/projects", { name: "Continuity", path: root })).id;
    const otherProjectId = (await post(port, "/api/projects", { name: "Other", path: join(root, "test") })).id;
    const firstEmployee = (await post(port, "/api/employees", { name: "Analyst", runtime: "pi", role: "Analyst" })).id;
    const secondEmployee = (await post(port, "/api/employees", { name: "Replacement", runtime: "pi", role: "Reviewer" })).id;
    const firstConversation = (await post(port, "/api/conversations", { projectId })).id;
    const secondConversation = (await post(port, "/api/conversations", { projectId, title: "Independent thread" })).id;
    const first = await post(port, "/api/tasks", { projectId, conversationId: firstConversation, employeeId: firstEmployee, prompt: "alpha secret context" });
    const second = await post(port, "/api/tasks", { projectId, conversationId: secondConversation, employeeId: secondEmployee, prompt: "beta task" });
    const activeDuplicate = await fetch(`http://127.0.0.1:${port}/api/tasks`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ projectId, conversationId: firstConversation, employeeId: firstEmployee, prompt: "too early" }) });
    assert.equal(activeDuplicate.status, 400);
    await waitFor(async () => (await snapshot(port)).tasks.filter((item) => [first.taskId, second.taskId].includes(item.id)).every((item) => item.status === "completed"));
    assert.doesNotMatch((await snapshot(port)).tasks.find((item) => item.id === second.taskId).result, /alpha secret context/);
    const taskMemory = (await post(port, "/api/memories", { projectId, taskId: first.taskId, scope: "task", category: "decision", title: "Private thread decision", content: "Use the alpha-only approach" })).id;
    const projectMemory = (await post(port, "/api/memories", { projectId, scope: "project", category: "architecture", title: "Architecture", content: "Use layered architecture" })).id;
    const duplicateTarget = (await post(port, "/api/memories", { projectId, scope: "project", category: "architecture", title: "Alternative", content: "Keep separate" })).id;
    const profile = await post(port, `/api/projects/${projectId}/profile`, { version: 0, summary: "Project continuity", goals: "Ship safely", constraints: "No secrets", decisions: "Use SQLite" });
    assert.equal(profile.version, 1);
    const search = await (await fetch(`http://127.0.0.1:${port}/api/memories/search?projectId=${projectId}&q=architecture`)).json();
    assert.deepEqual(search.map((item) => item.id), [projectMemory]);
    const followUp = await post(port, "/api/tasks", { projectId, conversationId: firstConversation, employeeId: firstEmployee, prompt: "follow up" });
    await waitFor(async () => (await snapshot(port)).tasks.find((item) => item.id === followUp.taskId)?.status === "completed");
    const followUpResult = (await snapshot(port)).tasks.find((item) => item.id === followUp.taskId).result;
    assert.doesNotMatch(followUpResult, /alpha secret context/);
    assert.doesNotMatch(followUpResult, /Private thread decision/);
    assert.match(followUpResult, /Project continuity/);
    assert.doesNotMatch(followUpResult, /beta task/);
    const crossProject = await post(port, "/api/tasks", { projectId: otherProjectId, employeeId: secondEmployee, prompt: "other project" });
    await waitFor(async () => (await snapshot(port)).tasks.find((item) => item.id === crossProject.taskId)?.status === "completed");
    assert.doesNotMatch((await snapshot(port)).tasks.find((item) => item.id === crossProject.taskId).result, /layered architecture|Project continuity/);
    const changed = await post(port, `/api/memories/${projectMemory}`, { version: 1, title: "Architecture", content: "Use modular architecture" });
    assert.equal(changed.version, 2);
    const duplicateEdit=await post(port, `/api/memories/${duplicateTarget}`, {version:1,title:'Architecture',content:'Must not replace original'},400);
    assert.match(duplicateEdit.error,/同范围已有同名/);
    const retained=(await (await fetch(`http://127.0.0.1:${port}/api/memories/search?projectId=${projectId}&q=Alternative`)).json()).find(m=>m.id===duplicateTarget);
    assert.equal(retained.version,1);assert.equal(retained.content,'Keep separate');
    assert.equal((await (await fetch(`http://127.0.0.1:${port}/api/memories/search?projectId=${projectId}&q=layered`)).json()).length, 0);
    assert.equal((await (await fetch(`http://127.0.0.1:${port}/api/memories/search?projectId=${projectId}&q=modular`)).json()).length, 1);
    await post(port, `/api/memories/${projectMemory}/delete`, { version: 2 });
    await post(port, `/api/memories/${taskMemory}/delete`, { version: 1 });
    await post(port, `/api/memories/${duplicateTarget}/delete`, {version:1});
    assert.equal((await (await fetch(`http://127.0.0.1:${port}/api/memories/search?projectId=${projectId}&q=modular`)).json()).length, 0);
    const departmentId = (await post(port, "/api/departments", { name: "Continuity department", managerId: firstEmployee })).id;
    const blockedDeletion = await fetch(`http://127.0.0.1:${port}/api/employees/${firstEmployee}/delete`, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
    assert.equal(blockedDeletion.status, 400);
    await post(port, `/api/departments/${departmentId}`, { name: "Continuity department", managerId: secondEmployee });
    await post(port, `/api/employees/${firstEmployee}/delete`, {});
    assert.equal((await snapshot(port)).employees.some((item) => item.id === firstEmployee), false);
    assert.equal((await snapshot(port)).tasks.find((item) => item.id === first.taskId).employee_name, "Analyst");
    const failure = await post(port, "/api/tasks", { projectId, conversationId: secondConversation, employeeId: secondEmployee, prompt: "provider-error" });
    await waitFor(async () => (await snapshot(port)).tasks.find((item) => item.id === failure.taskId)?.status === "failed");
    const resumed = await post(port, `/api/tasks/${failure.taskId}/resume`, { employeeId: secondEmployee, instruction: "check existing work" });
    assert.equal((await snapshot(port)).tasks.find((item) => item.id === resumed.taskId).resumes_task_id, failure.taskId);
    // 默认全自动：续跑任务不再停在待审批，创建后直接排队或被调度器立刻拉起。
    assert.ok(["queued", "running"].includes((await snapshot(port)).tasks.find((item) => item.id === resumed.taskId).status));
    await waitFor(async () => (await snapshot(port)).tasks.find((item) => item.id === resumed.taskId)?.status === "completed");
    await stopService(server);
    server = await startServer(port, dataDir);
    const restored = await snapshot(port);
    assert.equal(restored.conversations.filter((item) => item.project_id === projectId).length, 2);
    assert.equal(restored.profiles.find((item) => item.project_id === projectId).version, 1);
    assert.equal(restored.memories.length, 0);
    assert.equal(restored.tasks.find((item) => item.id === resumed.taskId).status, "completed");
    const database = new DatabaseSync(join(dataDir, "apix.sqlite"));
    assert.equal(database.prepare("SELECT COUNT(*) AS count FROM memory_revisions").get().count, 0);
    assert.equal(database.prepare("SELECT COUNT(*) AS count FROM memory_fts").get().count, 0);
    database.close();
  } finally {
    await stopService(server);
    const absolute = resolve(dataDir);
    assert(absolute.startsWith(resolve(tmpdir()) + (process.platform === "win32" ? "\\" : "/")));
    await rm(absolute, { recursive: true, force: true });
  }
});

test("ApiX Director drafts an editable plan, records grounded memory, and keeps approvals after edits", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "apix-os-director-"));
  const port = await freePort();
  let server;
  try {
    const project = await isolatedProject(dataDir);
    server = await startServer(port, dataDir);
    const projectId = (await post(port, "/api/projects", { name: "Director project", path: project })).id;
    const designer = (await post(port, "/api/employees", { name: "Designer", runtime: "pi", role: "Designer" })).id;
    const developer = (await post(port, "/api/employees", { name: "Developer", runtime: "codex", role: "Developer" })).id;
    const unavailable = await fetch(`http://127.0.0.1:${port}/api/employees`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ name: "Qoder role", runtime: "qoder", role: "Developer" }) });
    assert.equal(unavailable.status, 400);
    const runtimes = (await snapshot(port)).runtimes;
    assert(runtimes.some((item) => item.id === "qoder" && !item.managed));
    const drafted = await post(port, "/api/director/messages", { projectId, content: "请记住项目约定：支持多语言，并实现多语言支持" });
    assert.equal(drafted.mode, "pi");
    const draftSnapshot = await snapshot(port);
    assert.equal(draftSnapshot.directorMessages.filter((item) => item.thread_id === drafted.threadId).length, 2);
    const proposal = draftSnapshot.directorProposals.find((item) => item.id === drafted.proposalId);
    assert.equal(proposal.status, "draft");
    assert.equal(proposal.steps.length, 2);
    assert.equal(draftSnapshot.memories.find((item) => item.title === "多语言目标")?.source, "director");
    const editedSteps = [{ prompt: "先设计语言资源", employeeId: designer, dependsOn: [] }, { prompt: "实现并验证切换", employeeId: developer, dependsOn: [0] }];
    const saved = await post(port, `/api/director/proposals/${proposal.id}`, { version: 1, goal: "支持中文和英文", steps: editedSteps });
    assert.equal(saved.version, 2);
    const outdated = await fetch(`http://127.0.0.1:${port}/api/director/proposals/${proposal.id}/approve`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ version: 1, goal: "旧版", steps: editedSteps }) });
    assert.equal(outdated.status, 400);
    const approved = await post(port, `/api/director/proposals/${proposal.id}/approve`, { version: 2, goal: "支持中文和英文", steps: editedSteps });
    const plan = (await snapshot(port)).plans.find((item) => item.id === approved.planId);
    assert.equal(plan.mode, "collaboration");
    const secondTask = (await snapshot(port)).tasks.find((item) => item.id === approved.taskIds[1]);
    const secondApproval = (await snapshot(port)).approvals.find((item) => item.task_id === secondTask.id);
    await post(port, `/api/approvals/${secondApproval.id}`, { approved: true });
    assert.equal((await snapshot(port)).tasks.find((item) => item.id === secondTask.id).status, "queued");
    await post(port, `/api/tasks/${secondTask.id}/revise`, { employeeId: designer, prompt: "重新安排实现与验证" });
    const revised = await snapshot(port);
    assert.equal(revised.tasks.find((item) => item.id === secondTask.id).status, "awaiting_approval");
    assert.equal(revised.approvals.find((item) => item.id === secondApproval.id).status, "pending");
    assert.equal(revised.tasks.find((item) => item.id === secondTask.id).employee_id, designer);
    const bulk = await post(port, `/api/director/plans/${plan.id}/approve`, { version: revised.plans.find((item) => item.id === plan.id).updated_at });
    assert.equal(bulk.approved, 2);
    assert.deepEqual(bulk.failed, []);
    await waitFor(async () => (await snapshot(port)).tasks.find((item) => item.id === approved.taskIds[0])?.status === "completed");
    assert.equal((await snapshot(port)).tasks.find((item) => item.id === secondTask.id).status, "queued");
    await post(port, `/api/tasks/${approved.taskIds[0]}/review`, { accepted: true });
    await waitFor(async () => (await snapshot(port)).tasks.find((item) => item.id === secondTask.id)?.status === "completed");
    const statusReply = await post(port, "/api/director/messages", { projectId, content: "现在进度如何？" });
    assert.equal(statusReply.proposalId, null);
    assert.match((await snapshot(port)).directorMessages.find((item) => item.thread_id === drafted.threadId && item.content.includes("状态摘要"))?.content, /状态摘要/);
    const replacement = await post(port, "/api/director/messages", { projectId, content: "请重新设计多语言验证方案" });
    const replacementProposal = (await snapshot(port)).directorProposals.find((item) => item.id === replacement.proposalId);
    const replacementPlan = await post(port, `/api/director/proposals/${replacement.proposalId}/approve`, { version: replacementProposal.version, goal: replacementProposal.goal, steps: replacementProposal.steps });
    const cancelled = await post(port, `/api/director/plans/${replacementPlan.planId}/cancel-pending`, {});
    assert.equal(cancelled.cancelled, 2);
    assert((await snapshot(port)).tasks.filter((item) => replacementPlan.taskIds.includes(item.id)).every((item) => item.status === "cancelled"));
  } finally {
    await stopService(server);
    const absolute = resolve(dataDir);
    assert(absolute.startsWith(resolve(tmpdir()) + (process.platform === "win32" ? "\\" : "/")));
    await rm(absolute, { recursive: true, force: true });
  }
});

test("two Codex roles run concurrently in separate project conversations", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "apix-os-codex-parallel-"));
  const port = await freePort();
  let server;
  try {
    server = await startServer(port, dataDir);
    const projectId = (await post(port, "/api/projects", { name: "Parallel roles", path: root })).id;
    const firstEmployee = (await post(port, "/api/employees", { name: "Builder", runtime: "codex", role: "Developer" })).id;
    const secondEmployee = (await post(port, "/api/employees", { name: "Verifier", runtime: "codex", role: "Tester" })).id;
    const first = await post(port, "/api/tasks", { projectId, employeeId: firstEmployee, prompt: "hold-codex:build" });
    const second = await post(port, "/api/tasks", { projectId, employeeId: secondEmployee, prompt: "hold-codex:verify" });
    assert.notEqual(first.conversationId, second.conversationId);
    await waitFor(async () => (await snapshot(port)).tasks.filter((item) => [first.taskId, second.taskId].includes(item.id)).every((item) => item.status === "running"));
    await waitFor(async () => (await snapshot(port)).tasks.filter((item) => [first.taskId, second.taskId].includes(item.id)).every((item) => item.status === "completed"), 7000);
  } finally {
    await stopService(server);
    const absolute = resolve(dataDir);
    assert(absolute.startsWith(resolve(tmpdir()) + (process.platform === "win32" ? "\\" : "/")));
    await rm(absolute, { recursive: true, force: true });
  }
});
