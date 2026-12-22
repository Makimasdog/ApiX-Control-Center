import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  applyContextBudget,
  createContextControl,
  estimateContextCost,
  listContextCandidates,
  resolveContextReference,
} from '../dist/src/assistant/context-control.js';

function createTempRepo() {
  const dir = mkdtempSync(join(tmpdir(), 'apix-ctx-ctrl-'));
  mkdirSync(join(dir, 'src'), { recursive: true });
  writeFileSync(join(dir, 'README.md'), '# Demo Project\n用于测试上下文控制。', 'utf8');
  writeFileSync(join(dir, 'src', 'app.ts'), 'export const answer = 42;\n', 'utf8');
  writeFileSync(join(dir, 'src', 'secret.txt'), 'OPENAI_API_KEY=sk-1234567890abcdefghijklmnop\n', 'utf8');
  execFileSync('git', ['init'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['add', 'README.md', 'src/app.ts'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'init demo repo'], { cwd: dir, stdio: 'ignore' });
  return dir;
}

function createMemoryStore() {
  const db = new DatabaseSync(':memory:');
  db.exec(`
    PRAGMA foreign_keys = ON;
    CREATE TABLE projects (id TEXT PRIMARY KEY, name TEXT NOT NULL, path TEXT NOT NULL);
    CREATE TABLE assistant_sessions (
      id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id),
      title TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'idle',
      version INTEGER NOT NULL DEFAULT 1, steps INTEGER NOT NULL DEFAULT 0,
      summary TEXT NOT NULL DEFAULT '', compacted_through INTEGER NOT NULL DEFAULT 0,
      archived_at TEXT, deleted_at TEXT, started_at TEXT NOT NULL, updated_at TEXT NOT NULL
    );
    CREATE TABLE assistant_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL REFERENCES assistant_sessions(id),
      role TEXT NOT NULL, kind TEXT NOT NULL, body TEXT NOT NULL, created_at TEXT NOT NULL
    );
  `);
  const ts = '2026-12-22T12:00:00.000Z';
  db.prepare('INSERT INTO projects VALUES (?,?,?)').run('proj-a', 'Project A', '/tmp/a');
  db.prepare('INSERT INTO projects VALUES (?,?,?)').run('proj-b', 'Project B', '/tmp/b');
  db.prepare('INSERT INTO assistant_sessions(id,project_id,title,started_at,updated_at) VALUES (?,?,?,?,?)').run('sess-a', 'proj-a', 'Session A', ts, ts);
  db.prepare('INSERT INTO assistant_sessions(id,project_id,title,started_at,updated_at) VALUES (?,?,?,?,?)').run('sess-b', 'proj-b', 'Session B', ts, ts);
  db.prepare('INSERT INTO assistant_events(session_id,role,kind,body,created_at) VALUES (?,?,?,?,?)').run('sess-a', 'user', 'message', JSON.stringify({ content: '第一条普通消息' }), ts);
  db.prepare('INSERT INTO assistant_events(session_id,role,kind,body,created_at) VALUES (?,?,?,?,?)').run('sess-a', 'system', 'verification_contract', JSON.stringify({ version: 'v1' }), ts);
  db.prepare('INSERT INTO assistant_events(session_id,role,kind,body,created_at) VALUES (?,?,?,?,?)').run('sess-a', 'assistant', 'answer', JSON.stringify({ content: '第一条回复' }), ts);
  return {
    db,
    now: () => ts,
    row: (sql, ...args) => db.prepare(sql).get(...args),
    rows: (sql, ...args) => db.prepare(sql).all(...args),
  };
}

test('resolveContextReference 支持文件、目录、Git 提交并拦截敏感内容与越界', () => {
  const repo = createTempRepo();
  try {
    const fileRef = resolveContextReference(repo, 'file', 'src/app.ts');
    assert.equal(fileRef.label, 'src/app.ts');
    assert.match(fileRef.content, /answer = 42/);

    const dirRef = resolveContextReference(repo, 'directory', 'src');
    assert.match(dirRef.content, /app\.ts/);

    const gitRef = resolveContextReference(repo, 'git_commit', 'HEAD');
    assert.match(gitRef.label, /init demo repo/);
    assert.match(gitRef.content, /README\.md/);

    const secretRef = resolveContextReference(repo, 'file', 'src/secret.txt');
    assert.ok(secretRef.protectedNotice);
    assert.doesNotMatch(secretRef.content, /sk-123456/);

    assert.throws(() => resolveContextReference(repo, 'file', '../etc/passwd'), /越界|无效/);
    assert.throws(() => resolveContextReference(repo, 'git_commit', 'HEAD; rm -rf /'), /无效/);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('listContextCandidates 可检索文件、目录与 Git 提交候选', () => {
  const repo = createTempRepo();
  try {
    const files = listContextCandidates(repo, 'file', 'app');
    assert.ok(files.items.some(i => i.target === 'src/app.ts'));
    const dirs = listContextCandidates(repo, 'directory', 'src');
    assert.ok(dirs.items.some(i => i.target === 'src'));
    const commits = listContextCandidates(repo, 'git_commit', 'init');
    assert.ok(commits.items.length >= 1);
    assert.match(commits.items[0].label, /init demo repo/);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('createContextControl 支持固定引用、历史排除、必要规则保护与项目隔离', () => {
  const repo = createTempRepo();
  const store = createMemoryStore();
  try {
    const ctrl = createContextControl(store);
    const pin = ctrl.upsertPin('sess-a', 'proj-a', repo, { kind: 'file', target: 'README.md', pinned: true });
    assert.equal(pin.pinned, 1);

    // 跨项目隔离校验
    assert.throws(() => ctrl.upsertPin('sess-a', 'proj-b', repo, { kind: 'file', target: 'README.md' }), /项目隔离/);
    assert.throws(() => ctrl.removePin('sess-a', 'proj-b', pin.id), /项目隔离/);

    // 历史排除：普通消息可排除，必要契约/系统事件不可排除
    const excluded = ctrl.setExcluded('sess-a', 'proj-a', 1, true);
    assert.equal(excluded.excluded, true);
    assert.throws(() => ctrl.setExcluded('sess-a', 'proj-a', 2, true), /不可排除/);

    // 自定义项目规则：必要规则不可禁用或删除
    const reqRule = ctrl.saveRule('proj-a', { title: '必须运行测试', content: '交付前运行单测', required: true });
    assert.equal(reqRule.required, 1);
    const updatedReq = ctrl.saveRule('proj-a', { id: reqRule.id, title: '必须运行测试', content: '交付前运行单测', enabled: false, required: false });
    assert.equal(updatedReq.required, 1);
    assert.equal(updatedReq.enabled, 1);
    assert.throws(() => ctrl.removeRule('proj-a', reqRule.id), /必要规则/);

    const optRule = ctrl.saveRule('proj-a', { title: '可选风格', content: '尽量使用中文注释', required: false });
    assert.equal(ctrl.listRules('proj-b').length, 0);
    assert.equal(ctrl.removeRule('proj-a', optRule.id).deleted, true);

    // 敏感规则禁止保存
    assert.throws(() => ctrl.saveRule('proj-a', { title: '密钥规则', content: 'api_key=sk-1234567890abcdef' }), /敏感/);

    // 费用估计与快照保护系统指令
    const cost = estimateContextCost(10000, 32768);
    assert.equal(cost.estimated, true);
    assert.ok(cost.estimatedInputCost > 0);
    const snap = ctrl.buildSnapshot({
      sessionId: 'sess-a',
      projectId: 'proj-a',
      root: repo,
      budget: { categories: { system: 1000, history: 500, tools: 300, memoryIndex: 100, skills: 50 }, usedTokens: 1950, windowTokens: 32768, targetTokens: 24576 },
      instructionMeta: [],
      memories: [{ title: '隐私测试', kind: 'project', version: 1, content: '普通偏好' }],
      memoryIndexContent: '# MEMORY.md',
      skills: [{ id: 's1', name: 'skill-a', description: 'desc' }],
      events: store.rows('SELECT id,role,kind,body FROM assistant_events WHERE session_id=? ORDER BY id', 'sess-a'),
      refs: ctrl.resolvePins('sess-a', 'proj-a', repo),
      rules: ctrl.listRules('proj-a'),
      truncatedItems: [],
      compressions: [{ reason: 'manual', preserve: '验收标准', estimatedBeforeTokens: 2000, estimatedAfterTokens: 900, summaryBefore: '旧摘要', summaryAfter: '新摘要', count: 5, through: 3 }],
    });
    assert.equal(snap.injected.systemInstruction.protected, true);
    assert.equal(snap.compressions[0].summaryBefore, '旧摘要');
    assert.equal(snap.compressions[0].summaryAfter, '新摘要');
    assert.equal(snap.shares.length, 8);
  } finally {
    rmSync(repo, { recursive: true, force: true });
    store.db.close();
  }
});

test('applyContextBudget 保留必要规则并按预算截断非固定引用与旧历史', () => {
  const result = applyContextBudget({
    targetTokens: 150,
    baseTokens: 80,
    rules: [
      { id: 'r1', project_id: 'p', title: '必要', content: 'A'.repeat(60), required: 1, enabled: 1, created_at: '', updated_at: '' },
      { id: 'r2', project_id: 'p', title: '可选超长', content: 'B'.repeat(400), required: 0, enabled: 1, created_at: '', updated_at: '' },
    ],
    refs: [
      { id: 'pin1', kind: 'file', target: 'a.ts', label: 'a.ts', pinned: true, sha256: null, content: 'X'.repeat(60), bytes: 60, tokens: 20, truncated: false },
      { id: 'tmp1', kind: 'file', target: 'b.ts', label: 'b.ts', pinned: false, sha256: null, content: 'Y'.repeat(600), bytes: 600, tokens: 200, truncated: false },
    ],
    history: [
      { id: 1, role: 'user', kind: 'message', body: JSON.stringify({ content: '旧消息'.repeat(100) }) },
      { id: 2, role: 'system', kind: 'verification_contract', body: JSON.stringify({ version: 'v1' }) },
      { id: 3, role: 'user', kind: 'message', body: JSON.stringify({ content: '最新消息' }) },
      { id: 4, role: 'assistant', kind: 'answer', body: JSON.stringify({ content: '最新回复' }) },
    ],
    excludedIds: new Set([1, 2]),
  });

  assert.ok(result.activeRules.some(r => r.id === 'r1'));
  assert.ok(!result.activeRules.some(r => r.id === 'r2'));
  assert.ok(result.activeRefs.some(r => r.id === 'pin1'));
  assert.ok(!result.activeRefs.some(r => r.id === 'tmp1'));
  // 事件 1 被排除，事件 2 是必要契约不可排除
  assert.ok(!result.activeHistory.some(e => e.id === 1));
  assert.ok(result.activeHistory.some(e => e.id === 2));
  assert.equal(result.excludedCount, 1);
  assert.ok(result.truncatedItems.length >= 2);
});
