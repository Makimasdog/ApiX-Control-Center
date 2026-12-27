import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  createFlowBuilder,
  validateFlowDefinition,
  flowCapabilities,
  runtimeNodeCapabilities,
  resolveNodeExecutionPolicy,
  applyFlowExecutorArgs,
  extractStructuredOutputs,
  FLOW_MAX_RETRY,
} from '../dist/src/coordination/flow-builder.js';
import { ensureModuleSchema } from '../dist/src/infrastructure/schema.js';
import { createPermissions } from '../dist/src/coordination/permissions.js';
import { createDecisionGates } from '../src/coordination/decision-gates.mjs';
import { createTaskScheduler } from '../src/coordination/task-scheduler.mjs';

function setupFixture(overrides = {}) {
  const db = new DatabaseSync(':memory:');
  db.exec(`
    PRAGMA foreign_keys=ON;
    CREATE TABLE projects(id TEXT PRIMARY KEY, name TEXT NOT NULL, path TEXT NOT NULL UNIQUE, description TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL);
    CREATE TABLE employees(id TEXT PRIMARY KEY, name TEXT NOT NULL, runtime TEXT NOT NULL, role TEXT NOT NULL, department TEXT NOT NULL DEFAULT '', enabled INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, deleted_at TEXT);
    CREATE TABLE plans(id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id), goal TEXT NOT NULL, status TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, pack_id TEXT, pack_version INTEGER, mode TEXT NOT NULL DEFAULT 'director');
    CREATE TABLE tasks(id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id), runtime TEXT NOT NULL, prompt TEXT NOT NULL, status TEXT NOT NULL, result TEXT NOT NULL DEFAULT '', queue_reason TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, employee_id TEXT REFERENCES employees(id), plan_id TEXT REFERENCES plans(id), kind TEXT NOT NULL DEFAULT 'work');
    CREATE TABLE task_dependencies(task_id TEXT NOT NULL REFERENCES tasks(id), depends_on_id TEXT NOT NULL REFERENCES tasks(id), PRIMARY KEY(task_id, depends_on_id));
    CREATE TABLE approvals(id TEXT PRIMARY KEY, task_id TEXT NOT NULL REFERENCES tasks(id), action TEXT NOT NULL, status TEXT NOT NULL, created_at TEXT NOT NULL, resolved_at TEXT, target_path TEXT, prompt_hash TEXT);
    CREATE TABLE meeting_items(id TEXT PRIMARY KEY, task_id TEXT);
    CREATE TABLE workflow_packs(id TEXT NOT NULL, version INTEGER NOT NULL, name TEXT NOT NULL, definition TEXT NOT NULL, created_at TEXT NOT NULL, PRIMARY KEY(id, version));
    CREATE TABLE events(body TEXT);
    INSERT INTO projects VALUES ('proj-a', '项目 A', '/tmp/a', '', '2026-12-22T00:00:00Z');
    INSERT INTO projects VALUES ('proj-b', '项目 B', '/tmp/b', '', '2026-12-22T00:00:00Z');
    INSERT INTO employees VALUES ('emp-claude', 'Claude 开发员', 'claude', 'dev', '', 1, '2026-12-22T00:00:00Z', '2026-12-22T00:00:00Z', NULL);
    INSERT INTO employees VALUES ('emp-codex', 'Codex 开发员', 'codex', 'dev', '', 1, '2026-12-22T00:00:00Z', '2026-12-22T00:00:00Z', NULL);
    INSERT INTO employees VALUES ('emp-gemini', 'Gemini 执行员', 'gemini', 'dev', '', 1, '2026-12-22T00:00:00Z', '2026-12-22T00:00:00Z', NULL);
    INSERT INTO employees VALUES ('emp-acp', 'ACP 代理', 'omp', 'dev', '', 1, '2026-12-22T00:00:00Z', '2026-12-22T00:00:00Z', NULL);
    INSERT INTO workflow_packs VALUES ('development', 1, '软件开发协作', '{"steps":[{"prompt":"分析：{goal}","dependsOn":[]},{"prompt":"实现：{goal}","dependsOn":[0]}]}', '2026-12-22T00:00:00Z');
  `);
  ensureModuleSchema(db, 'coordination-autonomy');
  const store = {
    db,
    row: (sql, ...args) => db.prepare(sql).get(...args),
    rows: (sql, ...args) => db.prepare(sql).all(...args),
    now: () => '2026-12-22T12:00:00.000Z',
  };
  const permissions = createPermissions(store, {
    append(...args) { db.prepare('INSERT INTO events VALUES (?)').run(JSON.stringify(args)); },
  });
  const decisionGates = createDecisionGates(store);
  const resolvedApprovals = [];
  const scheduled = [];
  let pumped = 0;
  const builder = createFlowBuilder(store, {
    permissions,
    availableEmployees: () => [
      { id: 'emp-claude', name: 'Claude 开发员', runtime: 'claude', role: 'dev' },
      { id: 'emp-codex', name: 'Codex 开发员', runtime: 'codex', role: 'dev' },
      { id: 'emp-gemini', name: 'Gemini 执行员', runtime: 'gemini', role: 'dev' },
      { id: 'emp-acp', name: 'ACP 代理', runtime: 'omp', role: 'dev' },
    ],
    employeeModel: (id) => (id === 'emp-codex' ? 'gpt-5' : id === 'emp-claude' ? 'claude-sonnet' : ''),
    employeeBackend: (id) => (id === 'emp-acp' ? 'acp' : 'cli'),
    employeeProvider: overrides.employeeProvider,
    estimateNodeCost: overrides.estimateNodeCost,
    nodeSpentCost: overrides.nodeSpentCost,
    decisionGates,
    async resolveApproval(approvalId, approved) {
      resolvedApprovals.push({ approvalId, approved });
      db.prepare('UPDATE approvals SET status=?, resolved_at=? WHERE id=?').run(approved ? 'approved' : 'rejected', store.now(), approvalId);
      const apr = db.prepare('SELECT task_id FROM approvals WHERE id=?').get(approvalId);
      if (apr) db.prepare('UPDATE tasks SET status=? WHERE id=?').run(approved ? 'queued' : 'rejected', apr.task_id);
    },
    scheduleDependents(taskId) { scheduled.push(taskId); },
    pumpTasks() { pumped++; },
  });
  return { db, store, permissions, decisionGates, builder, resolvedApprovals, scheduled, getPumped: () => pumped, close: () => db.close() };
}

test('capabilities honestly declare per-runtime enforcement', () => {
  const caps = flowCapabilities();
  assert.equal(caps.dagValidation, true);
  assert.equal(caps.humanGate, true);
  assert.equal(caps.modelOverride, true);
  assert.equal(caps.perTaskPermissionOverride, true);
  assert.equal(caps.allowedTools, true);
  assert.equal(caps.costLimitMode, 'hard_gate');
  assert.equal(caps.inputOutputMode, 'json_top_level_key');
  assert.equal(caps.retryMaxLimit, FLOW_MAX_RETRY);

  assert.equal(runtimeNodeCapabilities('claude', 'cli').allowedTools, true);
  assert.equal(runtimeNodeCapabilities('codex', 'cli').allowedTools, false);
  assert.equal(runtimeNodeCapabilities('codex', 'cli').modelOverride, true);
  assert.equal(runtimeNodeCapabilities('pi', 'cli').readOnlyFlag, 'no_tools');
  assert.equal(runtimeNodeCapabilities('omp', 'acp').modelOverride, false);
  assert.equal(runtimeNodeCapabilities('omp', 'acp').permissionModes.includes('read_only'), false);
  assert.equal(runtimeNodeCapabilities('gemini', 'cli').modelOverride, false);
});

test('policy resolver enforces permission ceiling, rejects unsupported executor options, and never loosens auth', () => {
  // Never loosen read_only employee to full_access
  const capped = resolveNodeExecutionPolicy({
    runtime: 'claude',
    backend: 'cli',
    projectDecision: 'deny',
    employeeModel: 'claude-sonnet',
    node: { label: 'N', type: 'agent', model: 'claude-opus', allowedTools: ['Read'], permissionMode: 'full_access', costLimitMinor: 100, currency: 'CNY' },
  });
  assert.equal(capped.ok, true);
  assert.equal(capped.effectivePermission, 'deny');
  assert.equal(capped.effectiveModel, 'claude-opus');
  assert(capped.warnings.some((w) => w.includes('绝不放宽授权')));

  // Reject write tools under read_only
  const writeInReadOnly = resolveNodeExecutionPolicy({
    runtime: 'claude',
    backend: 'cli',
    projectDecision: 'allow',
    node: { label: 'N', type: 'agent', model: '', allowedTools: ['Read', 'Write'], permissionMode: 'read_only', costLimitMinor: null, currency: '' },
  });
  assert.equal(writeInReadOnly.ok, false);
  assert(writeInReadOnly.errors.some((e) => e.includes('只读权限')));

  // Reject allowedTools on Codex
  const codexTools = resolveNodeExecutionPolicy({
    runtime: 'codex',
    backend: 'cli',
    projectDecision: 'allow',
    node: { label: 'N', type: 'agent', model: '', allowedTools: ['Read'], permissionMode: 'inherit', costLimitMinor: null, currency: '' },
  });
  assert.equal(codexTools.ok, false);
  assert(codexTools.errors.some((e) => e.includes('工具白名单')));

  // Reject model override on ACP and Gemini
  const acpModel = resolveNodeExecutionPolicy({
    runtime: 'omp',
    backend: 'acp',
    projectDecision: 'allow',
    node: { label: 'N', type: 'agent', model: 'm1', allowedTools: [], permissionMode: 'inherit', costLimitMinor: null, currency: '' },
  });
  assert.equal(acpModel.ok, false);

  const acpReadOnly = resolveNodeExecutionPolicy({
    runtime: 'omp',
    backend: 'acp',
    projectDecision: 'allow',
    node: { label: 'N', type: 'agent', model: '', allowedTools: [], permissionMode: 'read_only', costLimitMinor: null, currency: '' },
  });
  assert.equal(acpReadOnly.ok, false);

  // Reject model outside bound provider catalog
  const badProviderModel = resolveNodeExecutionPolicy({
    runtime: 'codex',
    backend: 'cli',
    projectDecision: 'allow',
    provider: { providerModel: 'gpt-5', models: ['gpt-5', 'gpt-5-mini'] },
    node: { label: 'N', type: 'agent', model: 'unknown-model', allowedTools: [], permissionMode: 'inherit', costLimitMinor: null, currency: '' },
  });
  assert.equal(badProviderModel.ok, false);
  assert(badProviderModel.errors.some((e) => e.includes('模型目录')));
});

test('DAG validator detects cycles, self-loops, missing cost currency, and invalid input/retry refs', () => {
  const valid = validateFlowDefinition({
    nodes: [
      { id: 'a', type: 'agent', label: 'A', x: 0, y: 0, employeeId: 'emp-claude', prompt: 'step A', model: 'claude-opus', allowedTools: ['Read', 'Grep'], permissionMode: 'ask_approval', outputs: [{ key: 'plan', description: '' }] },
      { id: 'b', type: 'agent', label: 'B', x: 200, y: 0, employeeId: 'emp-codex', prompt: 'step B', inputs: [{ name: 'p', sourceNodeId: 'a', sourceOutputKey: 'plan' }], retryMaxAttempts: 2 },
      { id: 'c', type: 'gate', label: 'Gate', x: 400, y: 0, acceptance: 'ok' },
    ],
    edges: [{ from: 'a', to: 'b' }, { from: 'b', to: 'c' }, { from: 'a', to: 'b' }],
  });
  assert.equal(valid.valid, true);
  assert.deepEqual(valid.order, ['a', 'b', 'c']);
  assert.equal(valid.normalized.edges.length, 2);

  const missingCurrency = validateFlowDefinition({
    nodes: [{ id: 'a', type: 'agent', label: 'A', prompt: 'a', costLimitMinor: 500 }],
    edges: [],
  });
  assert.equal(missingCurrency.valid, false);
  assert(missingCurrency.errors.some((e) => e.code === 'MISSING_COST_CURRENCY'));

  const cyclic = validateFlowDefinition({
    nodes: [{ id: 'a', type: 'agent', label: 'A', prompt: 'a' }, { id: 'b', type: 'agent', label: 'B', prompt: 'b' }],
    edges: [{ from: 'a', to: 'b' }, { from: 'b', to: 'a' }],
  });
  assert.equal(cyclic.valid, false);
  assert(cyclic.errors.some((e) => e.code === 'CYCLE_DETECTED'));
});

test('templates are versioned and strictly isolated per project, while exposing builtin workflow_packs', () => {
  const f = setupFixture();
  try {
    const def = {
      nodes: [
        { id: 'n1', type: 'agent', label: '分析', prompt: '分析 {goal}', employeeId: 'emp-claude', retryMaxAttempts: 1 },
        { id: 'n2', type: 'gate', label: '确认', acceptance: '范围明确' },
      ],
      edges: [{ from: 'n1', to: 'n2' }],
    };
    const v1 = f.builder.saveTemplate('proj-a', { id: 'my-flow', name: '流程 V1', definition: def });
    const v2 = f.builder.saveTemplate('proj-a', { id: 'my-flow', name: '流程 V2', definition: def });
    assert.equal(v1.version, 1);
    assert.equal(v2.version, 2);

    const listA = f.builder.listTemplates('proj-a').templates;
    assert(listA.some((t) => t.id === 'my-flow' && t.version === 2 && t.source === 'project'));
    assert(listA.some((t) => t.id === 'pack-development' && t.source === 'builtin'));

    const listB = f.builder.listTemplates('proj-b').templates;
    assert(!listB.some((t) => t.id === 'my-flow'));
    assert.throws(() => f.builder.getTemplate('proj-b', 'my-flow'), /不存在/);
    assert.throws(() => f.builder.deleteTemplate('proj-b', 'my-flow'), /不存在/);
  } finally { f.close(); }
});

test('isolated fake executor verifies real model override, permission/tool enforcement, upstream JSON inputs, acceptance, and human gate', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'apix-flow-fake-'));
  const fakeScript = join(dir, 'fake-executor.mjs');
  writeFileSync(fakeScript, `
    import { readFileSync } from 'node:fs';
    const prompt = readFileSync(0, 'utf8');
    console.log(JSON.stringify({ argv: process.argv.slice(2), prompt }));
  `);

  const f = setupFixture({
    employeeProvider: (id) => (id === 'emp-claude'
      ? { providerModel: 'claude-sonnet', models: ['claude-sonnet', 'claude-opus-override'] }
      : null),
  });
  try {
    f.permissions.save('proj-a', 'emp-claude', 'full_access', 0);
    f.permissions.save('proj-a', 'emp-codex', 'full_access', 0);

    const def = {
      nodes: [
        {
          id: 'n1',
          type: 'agent',
          label: '规划',
          employeeId: 'emp-claude',
          model: 'claude-opus-override',
          allowedTools: ['Read', 'Grep'],
          permissionMode: 'read_only',
          prompt: '输出方案：{goal}',
          outputs: [{ key: 'summary', description: '方案摘要' }],
          acceptance: '必须给出 summary 字段',
          retryMaxAttempts: 1,
        },
        {
          id: 'g1',
          type: 'gate',
          label: '人工审批门',
          acceptance: '确认继续',
        },
        {
          id: 'n2',
          type: 'agent',
          label: '实施',
          employeeId: 'emp-codex',
          model: 'gpt-5-codex',
          permissionMode: 'ask_approval',
          prompt: '根据输入实施',
          inputs: [{ name: 'plan_summary', sourceNodeId: 'n1', sourceOutputKey: 'summary' }],
          retryMaxAttempts: 1,
        },
      ],
      edges: [{ from: 'n1', to: 'g1' }, { from: 'g1', to: 'n2' }],
    };

    const res = await f.builder.createPlanRun('proj-a', { name: '端到端', goal: '交付 v3', definition: def, authorizeRun: true });
    assert.deepEqual(res.waitingGates, ['g1']);
    assert(res.blocked.some((b) => b.nodeId === 'n1')); // read_only blocks auto-launch
    assert.throws(() => f.builder.getRun('proj-b', res.run.id), /不存在|不属于/);

    const n1Task = f.db.prepare('SELECT * FROM tasks WHERE id=?').get(res.run.nodes.find((n) => n.nodeId === 'n1').taskId);
    const n1Ctx = f.builder.executionContext(n1Task);
    assert.equal(n1Ctx.effectiveModel, 'claude-opus-override');
    assert.equal(n1Ctx.effectivePermission, 'deny');
    assert.deepEqual(n1Ctx.allowedTools, ['Read', 'Grep']);

    const n1Args = applyFlowExecutorArgs('claude', ['-p', '--output-format', 'stream-json', '--model', 'claude-sonnet', '--dangerously-skip-permissions'], n1Ctx);
    assert(n1Args.includes('claude-opus-override'));
    assert(n1Args.includes('--permission-mode') && n1Args.includes('plan'));
    assert(n1Args.includes('--allowedTools') && n1Args.includes('Read,Grep'));
    assert(!n1Args.includes('--dangerously-skip-permissions'));

    // Spawn fake executor for node 1
    const exec1 = spawnSync(process.execPath, [fakeScript, ...n1Args], { input: n1Task.prompt, encoding: 'utf8' });
    assert.equal(exec1.status, 0);
    const obs1 = JSON.parse(exec1.stdout.trim());
    assert(obs1.argv.includes('claude-opus-override'));
    assert(obs1.argv.includes('Read,Grep'));
    assert(obs1.argv.includes('plan'));

    // Simulate node 1 completing with structured JSON output
    const out1 = '完成规划\n```json\n{"summary":"拆分 3 个子模块并补齐测试"}\n```';
    f.db.prepare("UPDATE tasks SET status='completed', result=? WHERE id=?").run(out1, n1Task.id);
    const comp1 = f.builder.onTaskCompleted(n1Task.id, out1);
    assert.equal(comp1.acceptanceStatus, 'pending_review');
    assert.equal(comp1.extracted.summary, '拆分 3 个子模块并补齐测试');
    assert.deepEqual(extractStructuredOutputs(out1, [{ key: 'summary', description: '' }]), { summary: '拆分 3 个子模块并补齐测试' });

    // Empty result fails acceptance
    const n2Task = f.db.prepare('SELECT * FROM tasks WHERE id=?').get(res.run.nodes.find((n) => n.nodeId === 'n2').taskId);

    // Downstream scheduler MUST hold g1/n2 while n1 is only completed (not accepted)
    const scheduler = createTaskScheduler({
      db: f.db,
      row: (sql, ...args) => f.db.prepare(sql).get(...args),
      rows: (sql, ...args) => f.db.prepare(sql).all(...args),
      now: f.store.now,
      launch: () => {},
    });
    f.db.prepare("UPDATE approvals SET status='approved' WHERE task_id=?").run(n2Task.id);
    f.db.prepare("UPDATE tasks SET status='queued' WHERE id=?").run(n2Task.id);
    await scheduler.scheduleDependents(n1Task.id);
    assert.equal(f.db.prepare('SELECT status FROM tasks WHERE id=?').get(n2Task.id).status, 'queued');

    // Accept node 1 and approve human gate
    await f.builder.acceptNode('proj-a', res.run.id, 'n1', { accepted: true, note: '范围清晰' });
    assert.equal(f.db.prepare('SELECT status FROM tasks WHERE id=?').get(n1Task.id).status, 'accepted');
    const afterGate = await f.builder.decideGate('proj-a', res.run.id, 'g1', { approved: true, note: '批准进入实施' });
    assert.equal(afterGate.nodes.find((n) => n.nodeId === 'g1').status, 'accepted');

    // Spawn fake executor for node 2 and verify injected upstream summary + model + ask sandbox
    const n2Ctx = f.builder.executionContext(n2Task);
    assert.equal(n2Ctx.effectiveModel, 'gpt-5-codex');
    assert.equal(n2Ctx.effectivePermission, 'ask');
    assert(n2Ctx.nodeInputsContext.includes('拆分 3 个子模块并补齐测试'));
    const n2Args = applyFlowExecutorArgs('codex', ['exec', '--json', '--dangerously-bypass-approvals-and-sandbox', '-'], n2Ctx);
    const exec2 = spawnSync(process.execPath, [fakeScript, ...n2Args], { input: `${n2Task.prompt}\n\n${n2Ctx.nodeInputsContext}`, encoding: 'utf8' });
    assert.equal(exec2.status, 0);
    const obs2 = JSON.parse(exec2.stdout.trim());
    assert(obs2.argv.includes('gpt-5-codex'));
    assert(obs2.argv.includes('--sandbox') && obs2.argv.includes('workspace-write'));
    assert(!obs2.argv.includes('--dangerously-bypass-approvals-and-sandbox'));
    assert(obs2.prompt.includes('拆分 3 个子模块并补齐测试'));
  } finally {
    f.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('ISS-019.1: DAG validation warns when nodes have no available employee instead of silently passing', () => {
  const definition = {
    nodes: [
      { id: 'plan-1', type: 'agent', label: '需求分析', x: 0, y: 0, employeeId: '', model: '', allowedTools: [], prompt: '分析：{goal}', permissionMode: 'inherit', inputs: [], outputs: [{ key: 'result', description: '输出文本' }], costLimitMinor: null, currency: '', retryMaxAttempts: 1, acceptance: '', humanGate: false },
      { id: 'exec-1', type: 'agent', label: '实现', x: 0, y: 0, employeeId: 'emp-gone', model: '', allowedTools: [], prompt: '实现：{goal}', permissionMode: 'inherit', inputs: [], outputs: [{ key: 'result', description: '输出文本' }], costLimitMinor: null, currency: '', retryMaxAttempts: 1, acceptance: '', humanGate: false },
    ],
    edges: [{ from: 'plan-1', to: 'exec-1' }],
  };
  const lookup = (id) => (id === 'emp-claude' ? { runtime: 'claude', backend: 'cli', projectDecision: 'allow' } : null);

  // 不传员工查询时保持原有纯结构校验口径。
  assert.equal(validateFlowDefinition(definition).warnings.length, 0);

  const gate = { ...definition.nodes[0], type: 'gate', humanGate: true };
  const gateCheck = validateFlowDefinition({nodes: [gate], edges: []}, lookup);
  assert.match(gateCheck.warnings.find(w => w.code === 'NODE_EMPLOYEE_UNBOUND').message, /自动使用首位可用员工建立任务记录/);
  const withEmployees = validateFlowDefinition(definition, lookup);
  assert.equal(withEmployees.valid, true, '未绑定员工属于可修复的警告，不应把结构校验判为无效');
  const codes = withEmployees.warnings.map((item) => item.code);
  assert.ok(codes.includes('NODE_EMPLOYEE_UNBOUND'), `未绑定员工的节点必须给出警告：${JSON.stringify(codes)}`);
  assert.ok(codes.includes('NODE_EMPLOYEE_UNAVAILABLE'), `绑定到已停用员工的节点必须给出警告：${JSON.stringify(codes)}`);
  const unbound = withEmployees.warnings.find((item) => item.code === 'NODE_EMPLOYEE_UNBOUND');
  assert.match(unbound.message, /尚未绑定员工/);
  assert.match(unbound.message, /团队/, '提示必须指向产品内真实存在的“团队”入口');
});

test('ISS-019.3: flow approval gates carry the plan name and goal so cards can be told apart', async () => {
  const fixture = setupFixture();
  try {
    const run = await fixture.builder.createPlanRun('proj-a', {
      name: '发布前检查',
      goal: '为发布流程补齐审批门与执行节点',
      definition: {
        nodes: [
          { id: 'gate-1', type: 'gate', label: '人工方案确认', x: 0, y: 0, employeeId: 'emp-claude', model: '', allowedTools: [], prompt: '', permissionMode: 'inherit', inputs: [], outputs: [{ key: 'result', description: '输出文本' }], costLimitMinor: null, currency: '', retryMaxAttempts: 0, acceptance: '', humanGate: true },
          { id: 'exec-1', type: 'agent', label: '执行', x: 0, y: 0, employeeId: 'emp-claude', model: '', allowedTools: [], prompt: '实现：{goal}', permissionMode: 'inherit', inputs: [], outputs: [{ key: 'result', description: '输出文本' }], costLimitMinor: null, currency: '', retryMaxAttempts: 1, acceptance: '', humanGate: false },
        ],
        edges: [{ from: 'gate-1', to: 'exec-1' }],
      },
    });
    const gate = fixture.db.prepare("SELECT title,body FROM decision_gates WHERE source='flow-builder'").get();
    assert.ok(gate, '工作流审批门必须登记到决策门，供「待你拍板」展示');
    const body = JSON.parse(gate.body);
    assert.equal(body.runName, '发布前检查', '审批门必须带可区分的计划名');
    assert.match(body.goal, /为发布流程补齐审批门与执行节点/, '审批门必须带目标摘要');
    assert.equal(body.planId, run.run.planId);
  } finally { fixture.close(); }
});

test('cost gate blocks over-budget launch and auto-retry honors retryMaxAttempts and fault policy', async () => {
  let spent = 0;
  let forecast = 300;
  const f = setupFixture({
    estimateNodeCost: () => ({ amountMinor: forecast, currency: 'CNY' }),
    nodeSpentCost: () => spent,
  });
  try {
    f.permissions.save('proj-a', 'emp-claude', 'full_access', 0);

    // Over-budget rejected at createPlanRun
    await assert.rejects(() => f.builder.createPlanRun('proj-a', {
      goal: '超预算',
      definition: {
        nodes: [{ id: 'n1', type: 'agent', label: 'A', employeeId: 'emp-claude', prompt: 'x', costLimitMinor: 200, currency: 'CNY' }],
        edges: [],
      },
    }), /费用门拦截/);

    // Within budget succeeds
    forecast = 100;
    const { run } = await f.builder.createPlanRun('proj-a', {
      goal: '自动重试',
      definition: {
        nodes: [{ id: 'n1', type: 'agent', label: 'A', employeeId: 'emp-claude', prompt: 'x', costLimitMinor: 250, currency: 'CNY', retryMaxAttempts: 1 }],
        edges: [],
      },
    });
    const taskId = run.nodes[0].taskId;

    // Non-repair auth failure is NOT auto-retried
    f.db.prepare("UPDATE tasks SET status='failed', result='401 unauthorized invalid api key' WHERE id=?").run(taskId);
    assert.equal(f.builder.onTaskFailed(taskId, '401 unauthorized invalid api key').retried, false);

    // Repairable failure auto-retries once
    f.db.prepare("UPDATE tasks SET status='failed', result='temporary crash' WHERE id=?").run(taskId);
    const r1 = f.builder.onTaskFailed(taskId, 'temporary crash');
    assert.equal(r1.retried, true);
    assert.equal(r1.attempt, 1);
    assert.equal(f.db.prepare('SELECT status FROM tasks WHERE id=?').get(taskId).status, 'queued');

    // Second failure hits retryMaxAttempts=1
    f.db.prepare("UPDATE tasks SET status='failed', result='temporary crash 2' WHERE id=?").run(taskId);
    const r2 = f.builder.onTaskFailed(taskId, 'temporary crash 2');
    assert.equal(r2.retried, false);
    assert(r2.blockedReason.includes('重试上限'));

    // Manual force retry blocked when cumulative spent + estimate exceeds cost limit
    spent = 200;
    await assert.rejects(() => f.builder.retryNode('proj-a', run.id, 'n1', { force: true }), /费用门拦截/);
  } finally { f.close(); }
});
