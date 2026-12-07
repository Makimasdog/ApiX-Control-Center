import {test} from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {resolve} from 'node:path';
import {createRuntimeController} from '../dist/src/agents/runtime-controller.js';
import {createAcpProviders} from '../dist/src/agents/acp-providers.js';

// ACP 切片只覆盖：未配置拒绝、只读拒绝、provider 进入快照、命令漂移阻断延续。
// 真实审批/取消行为由 acp-backend.test.mjs 用真进程验证。
function fixture(work, {provider = null} = {}) {
  const db = new DatabaseSync(':memory:');
  db.exec(`PRAGMA foreign_keys=ON;CREATE TABLE employees(id TEXT PRIMARY KEY,runtime TEXT,deleted_at TEXT);INSERT INTO employees VALUES ('e','codex',NULL);
    CREATE TABLE tasks(id TEXT PRIMARY KEY,employee_id TEXT,status TEXT);INSERT INTO tasks VALUES ('t','e','idle');
    CREATE TABLE runs(id TEXT PRIMARY KEY,task_id TEXT,status TEXT,started_at TEXT);INSERT INTO runs VALUES ('r','t','running',datetime('now')),('other','t','failed',datetime('now'));
    CREATE TABLE agent_messages(id TEXT PRIMARY KEY,status TEXT);
    CREATE TABLE agent_acp_session_imports(task_id TEXT PRIMARY KEY,employee_id TEXT NOT NULL,source_task_id TEXT,native_session_id TEXT NOT NULL,cwd TEXT NOT NULL,provider_command TEXT NOT NULL,provider_args_json TEXT NOT NULL,provider_version INTEGER NOT NULL,created_at TEXT NOT NULL);
    CREATE TABLE events(id INTEGER PRIMARY KEY AUTOINCREMENT,run_id TEXT,source TEXT,kind TEXT,payload TEXT,created_at TEXT);
    CREATE TABLE apix_run_usage(run_id TEXT PRIMARY KEY,input_tokens INTEGER,output_tokens INTEGER,cached_tokens INTEGER,source TEXT,updated_at TEXT);`);
  db.prepare('UPDATE runs SET started_at=?').run(new Date().toISOString());
  let state = {permission: 1};
  const store = {db, row: (q, ...p) => db.prepare(q).get(...p), rows: (q, ...p) => db.prepare(q).all(...p), now: () => new Date().toISOString()};
  const providers = createAcpProviders(store);
  const controller = createRuntimeController(store);
  const hooks = {
    snapshot: () => state, assert: () => {},
    message: () => ({id: 'm1'}), claimed: () => {},
    record: (id, name, payload) => db.prepare("INSERT INTO events(run_id,source,kind,payload,created_at) VALUES (?,'agent-runtime-v1',?,?,?)").run(id, name, JSON.stringify(payload), store.now()),
    queueCliReply: () => {},
    acpProvider: id => providers.get(id),
  };
  controller.setHooks(hooks);
  if (provider) providers.save('e', provider);
  const fakeCommand = process.execPath;
  const input = {command: {executable: process.execPath, prefix: [resolve('test/fake-acp-agent.mjs')]}, args: [], cwd: process.cwd(), env: {...process.env}, runtime: 'acp', format: 'jsonl', prompt: '普通任务', runId: 'r', fullAccess: true, readOnly: false};
  return Promise.resolve().then(() => work({db, store, controller, hooks, input, providers, change: () => state = {permission: 2}, fakeCommand})).finally(() => db.close());
}
const provider = (command = process.execPath, args = [resolve('test/fake-acp-agent.mjs')]) => ({name: 'fake-acp', command, args, env: {FAKE_ACP_FLAG: '1'}});

test('ACP cannot be selected without a provider and only read-only runs are refused', () => fixture(async h => {
  assert.equal(h.controller.options('e').find(o => o.backend === 'acp').enabled, false);
  assert.throws(() => h.controller.saveSettings('e', {backend: 'acp', expectedVersion: 0, acknowledgeExperimental: true}), e => e.code === 'RUNTIME_UNSUPPORTED');
  h.providers.save('e', provider(process.execPath));
  assert.equal(h.controller.options('e').find(o => o.backend === 'acp').enabled, true);
  h.controller.saveSettings('e', {backend: 'acp', expectedVersion: 0, acknowledgeExperimental: true});
  // 只读才是拒绝条件；逐次确认（fullAccess=false 但非只读）与全自动都允许启动。
  assert.throws(() => h.controller.open({...h.input, readOnly: true}, 'e'), e => e.code === 'RUNTIME_INCOMPATIBLE');
  const handle = h.controller.open({...h.input, fullAccess: false, readOnly: false}, 'e');
  try {
    for await (const event of handle.events) {
      if (event.kind === 'runtime' && event.name === 'interaction.opened') await handle.answer(event.payload.interactionId, {decision: 'approve'});
    }
  } finally { await handle.close(); }
  assert.equal(h.controller.details('r').backend, 'acp');
}));

test('ACP native continuation is refused when the configured provider command changed', () => fixture(async h => {
  h.providers.save('e', provider(h.fakeCommand));
  h.controller.saveSettings('e', {backend: 'acp', expectedVersion: 0, acknowledgeExperimental: true});
  const first = h.controller.open(h.input, 'e');
  try {
    for await (const event of first.events) {
      if (event.kind === 'runtime' && event.name === 'interaction.opened') await first.answer(event.payload.interactionId, {decision: 'approve'});
      if (event.kind === 'runtime') h.controller.observe('r', event.name, event.payload);
      if (event.kind === 'closed') h.controller.finish('r', event.outcome === 'completed' ? 'completed' : 'failed', event.evidence);
    }
  } finally { await first.close(); }
  assert.equal(h.controller.details('r').recoveryAvailable, true);
  h.db.prepare("UPDATE runs SET status='completed' WHERE id='r'").run();
  h.controller.continuation('t', 'r', 'e');
  h.db.prepare("UPDATE agent_run_bindings SET provider_command='C:/other/agent.exe' WHERE run_id='r'").run();
  h.db.prepare('INSERT INTO runs VALUES (?,?,?,?)').run('new-run', 't', 'running', h.store.now());
  assert.throws(() => h.controller.open({...h.input, runId: 'new-run'}, 'e'), e => e.code === 'RUNTIME_INCOMPATIBLE');
}));

test('ACP provider env rejects credential-shaped keys', () => fixture(async h => {
  assert.throws(() => h.providers.save('e', {name: 'x', command: process.execPath, args: [], env: {OPENAI_API_KEY: 'sk-test'}}), /凭据/);
  assert.throws(() => h.providers.save('e', {name: 'x', command: process.execPath, args: [], env: {FAKE: 1}}), /字符串/);
}));
