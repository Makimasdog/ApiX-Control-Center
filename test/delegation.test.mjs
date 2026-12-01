import {test} from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {applyAllModuleSchemas} from '../dist/src/infrastructure/schema.js';
import {createDelegations} from '../dist/src/coordination/delegation.js';
import {apixMcpServers, acceptsMcp} from '../dist/src/agents/mcp-delegation.js';

/**
 * 委托域的规则测试：直接驱动模块，用真实 SQLite 与最小假存储，不复制业务逻辑。
 * 重点覆盖：深度上限、只读/未授权、幂等冲突、跨运行越权、目标列表。
 */

function freshStore() {
  const db = new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys=OFF');
  applyAllModuleSchemas(db);
  db.exec(`CREATE TABLE projects(id TEXT PRIMARY KEY,path TEXT NOT NULL);
    CREATE TABLE employees(id TEXT PRIMARY KEY,name TEXT NOT NULL,runtime TEXT NOT NULL,enabled INTEGER NOT NULL DEFAULT 1);
    CREATE TABLE tasks(id TEXT PRIMARY KEY,project_id TEXT NOT NULL,plan_id TEXT,employee_id TEXT,status TEXT NOT NULL);
    CREATE TABLE runs(id TEXT PRIMARY KEY,task_id TEXT NOT NULL,status TEXT NOT NULL);
    CREATE TABLE coordination_plan_briefs(plan_id TEXT PRIMARY KEY,session_id TEXT NOT NULL,revision INTEGER NOT NULL,requirements_json TEXT NOT NULL);`);
  const row = (sql, ...params) => db.prepare(sql).get(...params);
  const rows = (sql, ...params) => db.prepare(sql).all(...params);
  return {db, row, rows, now: () => '2026-12-01T00:00:00.000Z'};
}

const EMPLOYEES = [{id: 'parent', enabled: 1, runtime: 'codex', name: '父'}, {id: 'child', enabled: 1, runtime: 'codex', name: '子'}, {id: 'out', enabled: 1, runtime: 'codex', name: '外部'}];

function setup({mode = 'full_access', workflowEmployees = ['parent', 'child'], autonomyEnabled = true, depth = 0} = {}) {
  const store = freshStore();
  const {db} = store;
  db.prepare("INSERT INTO projects VALUES ('p1','C:/project')").run();
  for (const id of ['parent', 'child', 'out']) db.prepare('INSERT INTO employees VALUES (?,?,?,1)').run(id, id, 'codex');
  db.prepare("INSERT INTO tasks VALUES ('parent-task','p1','plan-parent','parent','running')").run();
  db.prepare("INSERT INTO runs VALUES ('parent-run','parent-task','running')").run();
  if (depth) {
    db.prepare("INSERT INTO tasks VALUES ('deep-task','p1','plan-child','child','running')").run();
    db.prepare("INSERT INTO runs VALUES ('deep-run','deep-task','running')").run();
    db.prepare("INSERT INTO runs VALUES ('earlier-run','parent-task','completed')").run();
    // 父计划的深度来自「它作为子计划」的记录：历史运行结束后仍要计入层级。
    db.prepare(`INSERT INTO agent_delegations(id,project_id,parent_run_id,parent_task_id,parent_plan_id,child_session_id,child_plan_id,depth,target_employee_id,task,write_paths_json,idempotency_key,request_digest,status,note,error,manager_version,employee_version,created_at,updated_at)
      VALUES ('d0','p1','earlier-run','parent-task','plan-root','s0','plan-parent',?,'child','t','[]','k0','x','completed',NULL,NULL,0,0,'t','t')`).run(depth);
  }
  const sessions = [];
  let sessionSeq = 0;
  const deps = {
    store,
    assertExecution: () => {},
    sessionDetails: id => ({id, revision: 1, status: 'plan_review', derivedStatus: 'plan_review', tasks: []}),
    createSession: () => { const id = 's' + (++sessionSeq); sessions.push(id); return {id, revision: 1}; },
    answerSession: (id, input) => ({id, revision: input.revision + 1}),
    confirmSession: async () => ({id: sessions.at(-1), revision: 5, status: 'plan_review', plan_id: 'plan-' + sessions.at(-1)}),
    permissions: {get: () => ({mode, version: 3}), decision: (projectId, employeeId) => employeeId === 'parent' ? 'allow' : mode === 'read_only' ? 'deny' : employeeId === 'child' ? 'allow' : 'ask'},
    workflow: () => ({enabled: true, version: 2, employeeIds: workflowEmployees}),
    autonomy: () => ({enabled: autonomyEnabled, checks: autonomyEnabled ? [{}] : []}),
    employees: () => EMPLOYEES,
    record: (projectId, kind, actor, payload) => { if (!projectId) throw new Error('record 需要项目'); return {kind, actor, payload}; },
    maxDepth: 1,
  };
  const delegations = createDelegations(deps);
  return {store, delegations, sessions, deps};
}

const actor = {project_id: 'p1', agent_id: 'parent', run_id: 'parent-run', task_id: 'parent-task'};

test('delegate 立即返回 preparing 句柄，计划在后台完成后写回子计划', async () => {
  const {delegations, store} = setup();
  const first = delegations.delegate(actor, {employeeId: 'child', task: '写 note.txt', idempotencyKey: 'delegate-one'});
  assert.equal(first.depth, 1);
  assert.equal(first.status, 'preparing');
  assert.match(first.handle, /^delegation:/);
  assert.equal(first.targetEmployeeId, 'child');
  await new Promise(done => setTimeout(done, 30));
  const saved = store.row('SELECT * FROM agent_delegations WHERE id=?', first.delegationId);
  assert.equal(saved.child_plan_id, 'plan-s1');
  assert.equal(saved.status, 'awaiting_approval');
});

test('同一幂等键返回同一条委托，不同内容回 409 类冲突', async () => {
  const {delegations} = setup();
  const first = delegations.delegate(actor, {employeeId: 'child', task: '写 note.txt', idempotencyKey: 'delegate-one'});
  const duplicate = delegations.delegate(actor, {employeeId: 'child', task: '写 note.txt', idempotencyKey: 'delegate-one'});
  assert.equal(duplicate.delegationId, first.delegationId);
  assert.equal(duplicate.duplicate, true);
  assert.throws(() => delegations.delegate(actor, {employeeId: 'child', task: '写别的', idempotencyKey: 'delegate-one'}), error => error.code === 'IDEMPOTENCY_CONFLICT' && error.status === 409);
});

test('未完成的委托不允许再派发第二条', async () => {
  const {delegations, store} = setup();
  delegations.delegate(actor, {employeeId: 'child', task: '写 note.txt', idempotencyKey: 'delegate-one'});
  assert.throws(() => delegations.delegate(actor, {employeeId: 'child', task: '另一件事', idempotencyKey: 'delegate-two'}), error => error.code === 'DELEGATION_EXISTS' && error.status === 409);
  assert.equal(store.row("SELECT COUNT(*) AS n FROM agent_delegations WHERE parent_run_id='parent-run'").n, 1);
});

test('超过委托深度上限时直接拒绝，并给出结构化错误', () => {
  const {delegations} = setup({depth: 1});
  assert.throws(() => delegations.delegate(actor, {employeeId: 'child', task: '写 note.txt', idempotencyKey: 'delegate-deep'}), error => error.code === 'DELEGATION_DEPTH' && error.status === 409 && error.details.maxDepth === 1);
});

test('子任务在 confirm 返回 child_plan_id 前已启动时，深度按已绑定的 child_session_id 推导', () => {
  // 竞态路径：协调会话已经派发（计划写入 coordination_plan_briefs），但委托记录尚未回填 child_plan_id。
  const {store, delegations} = setup();
  store.db.prepare("INSERT INTO coordination_plan_briefs VALUES ('plan-raced','s-raced',1,'{}')").run();
  store.db.prepare("INSERT INTO tasks VALUES ('raced-task','p1','plan-raced','child','running')").run();
  store.db.prepare("INSERT INTO runs VALUES ('raced-run','raced-task','running')").run();
  store.db.prepare("INSERT INTO runs VALUES ('earlier-run','parent-task','completed')").run();
  store.db.prepare(`INSERT INTO agent_delegations(id,project_id,parent_run_id,parent_task_id,parent_plan_id,child_session_id,child_plan_id,depth,target_employee_id,task,write_paths_json,idempotency_key,request_digest,status,note,error,manager_version,employee_version,created_at,updated_at)
    VALUES ('d-raced','p1','earlier-run','parent-task','plan-root','s-raced',NULL,1,'child','t','[]','k0','x','running',NULL,NULL,0,0,'t','t')`).run();
  // child_plan_id 仍为 NULL，但计划已能通过会话关联：任何实际子任务启动前就必须看见深度。
  assert.equal(store.row("SELECT child_plan_id FROM agent_delegations WHERE id='d-raced'").child_plan_id, null);
  assert.equal(delegations.depthOf('plan-raced'), 1);
  assert.equal(delegations.taskDepth('raced-task'), 1);
  // 深度已满：子运行再发起委托被拒，也不会被注入委托桥。
  const childActor = {project_id: 'p1', agent_id: 'child', run_id: 'raced-run', task_id: 'raced-task'};
  assert.throws(() => delegations.delegate(childActor, {employeeId: 'child', task: '再委托', idempotencyKey: 'delegate-raced'}), error => error.code === 'DELEGATION_DEPTH');
  assert.equal(delegations.depthOf('plan-raced') >= delegations.maxDepth, true);
});

test('只读权限、未授权员工、未开启自主交付都被拒绝', () => {
  assert.throws(() => setup({mode: 'read_only'}).delegations.delegate(actor, {employeeId: 'child', task: 'x', idempotencyKey: 'delegate-ro'}), error => error.code === 'DELEGATION_FORBIDDEN' && error.status === 403);
  assert.throws(() => setup({workflowEmployees: ['parent']}).delegations.delegate(actor, {employeeId: 'child', task: 'x', idempotencyKey: 'delegate-wf'}), error => error.code === 'DELEGATION_FORBIDDEN');
  assert.throws(() => setup({autonomyEnabled: false}).delegations.delegate(actor, {employeeId: 'child', task: 'x', idempotencyKey: 'delegate-au'}), error => error.code === 'DELEGATION_FORBIDDEN');
  assert.throws(() => setup().delegations.delegate(actor, {employeeId: 'out', task: 'x', idempotencyKey: 'delegate-out'}), error => error.code === 'DELEGATION_FORBIDDEN');
});

test('查询、汇报只对发起它的运行开放', () => {
  const {delegations} = setup();
  const first = delegations.delegate(actor, {employeeId: 'child', task: '写 note.txt', idempotencyKey: 'delegate-one'});
  assert.equal(delegations.status(actor, {handle: first.handle}).delegationId, first.delegationId);
  const stranger = {project_id: 'p1', agent_id: 'child', run_id: 'other-run', task_id: 'deep-task'};
  assert.throws(() => delegations.status(stranger, {handle: first.handle}), error => error.code === 'DELEGATION_FORBIDDEN');
  assert.throws(() => delegations.report(stranger, {handle: first.handle, note: 'x'}), error => error.code === 'DELEGATION_FORBIDDEN');
  assert.throws(() => delegations.report(actor, {handle: first.handle, note: ''}), error => error.code === 'INVALID_ARGUMENTS');
  const reported = delegations.report(actor, {handle: first.handle, note: '继续自己的任务', status: 'progress'});
  assert.equal(reported.note, '继续自己的任务');
});

test('list_agents 只列出已授权自动协作的员工并标注可委托性', () => {
  const {delegations} = setup({workflowEmployees: ['parent', 'child', 'out']});
  const targets = delegations.targets(actor);
  assert.deepEqual(targets.map(item => item.id), ['parent', 'child', 'out']);
  assert.equal(targets.find(item => item.id === 'child').delegatable, true);
  assert.equal(targets.find(item => item.id === 'out').delegatable, false);
});

test('canDelegate 与注入条件同源：只读或未开启自主交付时不给运行挂 MCP 工具', () => {
  assert.equal(setup().delegations.canDelegate('p1'), true);
  assert.equal(setup({mode: 'read_only'}).delegations.canDelegate('p1'), false);
  assert.equal(setup({autonomyEnabled: false}).delegations.canDelegate('p1'), false);
});

test('MCP 注入只认显式 acceptsMcp，且只接受本机员工通道地址', () => {
  const injection = {url: 'http://127.0.0.1:4173/api/agent', token: 'tok', employeeId: 'parent', taskId: 'parent-task'};
  assert.equal(acceptsMcp({capabilities: {}}), false);
  assert.equal(acceptsMcp(null), false);
  assert.deepEqual(apixMcpServers({capabilities: {}}, injection), []);
  const [server] = apixMcpServers({capabilities: {acceptsMcp: true}}, injection);
  assert.equal(server.name, 'apix');
  assert.equal(server.command, process.execPath);
  assert.match(server.args[0], /apix-mcp-bridge\.mjs$/);
  // env 是 {name,value} 数组；令牌只在这里出现。
  assert.deepEqual(server.env.map(entry => entry.name).sort(), ['APIX_MCP_TOKEN', 'APIX_MCP_URL']);
  assert.equal(apixMcpServers({capabilities: {acceptsMcp: true}}, {...injection, url: 'https://example.com/api/agent'}).length, 0);
  assert.equal(apixMcpServers({capabilities: {acceptsMcp: true}}, {...injection, token: ''}).length, 0);
});
