import assert from 'node:assert/strict';
import test from 'node:test';
import {
  createDraftStore,
  createFailedDraftStore,
  createWorkspaceStateStore,
  externalTargetCandidates,
  externalDraftId,
  looksLikeSecret,
  sanitizeRelativePath,
} from '../dist/web/workspace-continuity.js';

function memoryStorage() {
  const map = new Map();
  return {
    getItem(key) { return map.has(key) ? map.get(key) : null; },
    setItem(key, value) { map.set(key, String(value)); },
    removeItem(key) { map.delete(key); },
    dump() { return Object.fromEntries(map); },
  };
}

test('未发队列仅在原标签页按项目、接收方和目标取回一次，敏感及超长文本只留内存', () => {
  const storage = memoryStorage();
  const queue = createFailedDraftStore(storage);
  const item = {agentId: 'runtime:pi', target: 'thread:1', requestId: 'one', text: '第一条'};
  assert(queue.add('A', item));
  for (const text of ['password=abcdefgh', 'API_TOKEN=abc', 'Bearer abc', 'x'.repeat(20001)]) {
    assert.equal(queue.add('A', {...item, requestId: 'unsafe', text}), false);
    assert(!JSON.stringify(storage.dump()).includes(text));
  }
  const unavailable = createFailedDraftStore({setItem() { throw new Error('quota'); }});
  assert.equal(unavailable.add('A', item), false);
  assert.deepEqual(unavailable.list('A'), [item]);
  const restored = createFailedDraftStore(storage);
  assert.deepEqual(restored.list('A'), [item]);
  assert.deepEqual(restored.list('B'), []);
  assert.deepEqual(createFailedDraftStore(memoryStorage()).list('A'), []);
  for (const id of [externalDraftId('runtime:omp', item.target), externalDraftId(item.agentId, ''), externalDraftId(item.agentId, 'legacy:1')]) {
    assert.equal(restored.take('A', id, 'one'), undefined);
  }
  const id = externalDraftId(item.agentId, item.target);
  assert.equal(restored.take('A', id, 'one'), item.text);
  assert.equal(restored.take('A', id, 'one'), undefined);
  assert.deepEqual(createFailedDraftStore(storage).list('A'), []);
});

test('外部草稿按接收方和目标隔离，旧无主草稿保留且不会自动填入', () => {
  const storage = memoryStorage();
  const store = createDraftStore(storage);
  for (const key of ['', 'dc:new']) store.set('external', 'p', key, '旧稿' + key);
  for (const agent of ['runtime:pi', 'runtime:omp']) {
    for (const target of ['', 'thread:1', 'thread:2', 'legacy:1']) {
      const key = externalDraftId(agent, target);
      assert.equal(store.get('external', 'p', key), '');
      store.set('external', 'p', key, agent + target);
      assert.equal(store.get('external', 'q', key), '');
    }
  }
  const reload = createDraftStore(storage);
  assert.equal(reload.get('external', 'p', externalDraftId('runtime:pi', '')), 'runtime:pi');
  for (const key of ['', 'dc:new']) assert.equal(reload.get('external', 'p', key), '旧稿' + key);
  const oldKey = store.keyFor('external', 'q', 'dc:new');
  const secret = 'sk-' + 'x'.repeat(24);
  storage.setItem(oldKey, secret);
  assert.equal(reload.get('external', 'q', 'dc:new'), secret);
  assert.equal(storage.getItem(oldKey), null);
  assert.equal(reload.get('external', 'q', externalDraftId('runtime:pi', '')), '');
});

test('draft store isolates scopes, projects, and sessions across reloads', () => {
  const storage = memoryStorage();
  const store1 = createDraftStore(storage);

  assert.equal(store1.set('assistant', 'p1', 's1', 'p1 主对话草稿').persisted, true);
  assert.equal(store1.set('assistant', 'p1', 's2', 'p1 会话2草稿').persisted, true);
  assert.equal(store1.set('assistant', 'p2', 's1', 'p2 主对话草稿').persisted, true);
  assert.equal(store1.set('external', 'p1', 'c1', 'p1 外部直聊草稿').persisted, true);
  assert.equal(store1.set('git-commit', 'p1', 'default', 'feat: 提交 p1').persisted, true);
  assert.equal(store1.set('git-commit', 'p2', 'default', 'fix: 提交 p2').persisted, true);

  // 模拟刷新后重新构造 store
  const store2 = createDraftStore(storage);
  assert.equal(store2.get('assistant', 'p1', 's1'), 'p1 主对话草稿');
  assert.equal(store2.get('assistant', 'p1', 's2'), 'p1 会话2草稿');
  assert.equal(store2.get('assistant', 'p2', 's1'), 'p2 主对话草稿');
  assert.equal(store2.get('external', 'p1', 'c1'), 'p1 外部直聊草稿');
  assert.equal(store2.get('git-commit', 'p1', 'default'), 'feat: 提交 p1');
  assert.equal(store2.get('git-commit', 'p2', 'default'), 'fix: 提交 p2');
  assert.equal(store2.get('external', 'p2', 'c1'), '');
});

test('draft store clears only matching draft and preserves edited or failed drafts', () => {
  const storage = memoryStorage();
  const store = createDraftStore(storage);

  store.set('assistant', 'p1', 's1', '原始草稿');
  assert.equal(store.clear('assistant', 'p1', 's1', '不同的内容'), false);
  assert.equal(store.get('assistant', 'p1', 's1'), '原始草稿');

  assert.equal(store.clear('assistant', 'p1', 's1', '原始草稿'), true);
  assert.equal(store.get('assistant', 'p1', 's1'), '');
  assert.equal(storage.getItem(store.keyFor('assistant', 'p1', 's1')), null);
});

test('draft store refuses to persist likely secrets and purges previous persisted copy', () => {
  const storage = memoryStorage();
  const store = createDraftStore(storage);
  const key = store.keyFor('assistant', 'p1', 's1');

  assert.equal(store.set('assistant', 'p1', 's1', '普通草稿').persisted, true);
  assert.equal(storage.getItem(key), '普通草稿');

  const secret = '请用这个 key: sk-1234567890abcdefghijklmnop';
  assert.equal(looksLikeSecret(secret), true);
  const result = store.set('assistant', 'p1', 's1', secret);
  assert.deepEqual(result, {persisted: false, reason: 'secret'});
  // 当前页内存保留，但本地存储被彻底清除，防止刷新或磁盘泄露。
  assert.equal(store.get('assistant', 'p1', 's1'), secret);
  assert.equal(storage.getItem(key), null);

  const afterReload = createDraftStore(storage);
  assert.equal(afterReload.get('assistant', 'p1', 's1'), '');
});

test('draft store handles oversized drafts and throwing storage safely', () => {
  const throwing = {
    getItem() { throw new Error('denied'); },
    setItem() { throw new Error('quota'); },
    removeItem() { throw new Error('denied'); },
  };
  const store = createDraftStore(throwing);
  assert.deepEqual(store.set('assistant', 'p1', 's1', 'hello'), {persisted: false, reason: 'storage'});
  assert.equal(store.get('assistant', 'p1', 's1'), 'hello');

  const storage = memoryStorage();
  const store2 = createDraftStore(storage);
  assert.deepEqual(store2.set('assistant', 'p1', 's1', 'x'.repeat(25_000)), {persisted: false, reason: 'too_large'});
  assert.equal(storage.getItem(store2.keyFor('assistant', 'p1', 's1')), null);
});

test('workspace state store ignores terminal tabs, sanitizes paths, and caps scroll positions', () => {
  const storage = memoryStorage();
  const store = createWorkspaceStateStore(storage);

  store.patch('p1', {
    assistantSessionId: 'sess-1',
    externalConversationId: 'conv-1',
    rightPanel: 'git',
    openFiles: ['src/app.ts', '../secret.txt', '/abs/path.ts', 'docs/a.md'],
  });
  store.setActiveTab('p1', {kind: 'file', id: 'src/app.ts', title: 'src/app.ts'});
  store.setActiveTab('p1', {kind: 'terminal', id: 'term-1', title: '终端 1'});

  const state = store.get('p1');
  assert.equal(state.assistantSessionId, 'sess-1');
  assert.equal(state.externalConversationId, 'conv-1');
  assert.equal(state.rightPanel, 'git');
  assert.deepEqual(state.openFiles, ['src/app.ts', 'docs/a.md']);
  assert.deepEqual(state.activeTab, {kind: 'file', id: 'src/app.ts', title: 'src/app.ts'});

  store.saveScroll('p1', 'file:src/app.ts', 240.6);
  store.saveScroll('p1', 'assistant:sess-1', Number.NaN);
  assert.equal(store.getScroll('p1', 'file:src/app.ts'), 241);
  assert.equal(store.getScroll('p1', 'assistant:sess-1'), 0);

  store.removeOpenFile('p1', 'src/app.ts');
  const afterRemove = store.get('p1');
  assert.deepEqual(afterRemove.openFiles, ['docs/a.md']);
  assert.equal(afterRemove.activeTab, null);
  assert.equal(store.getScroll('p1', 'file:src/app.ts'), 0);

  assert.equal(sanitizeRelativePath('../etc/passwd'), '');
  assert.equal(sanitizeRelativePath('a\\b.ts'), '');
  assert.equal(sanitizeRelativePath('src/index.ts'), 'src/index.ts');
});

test('workspace state store safely degrades corrupt JSON', () => {
  const storage = memoryStorage();
  storage.setItem('apix.continuity.state.v1:p1', '{not-json');
  const store = createWorkspaceStateStore(storage);
  assert.deepEqual(store.get('p1'), {
    assistantSessionId: '',
    externalConversationId: '',
    rightPanel: 'none',
    activeTab: null,
    openFiles: [],
    scrollPositions: {},
  });
});

test('externalTargetCandidates strictly scopes to same project and same agent', () => {
  const snapshot = {
    agentConnections: [
      {id: 'runtime:codex', backend: 'cli'},
      {id: 'runtime:pi', backend: 'cli'},
      {id: 'runtime:acp-x', backend: 'acp'},
    ],
    conversations: [
      {id: 'c-p1-codex', project_id: 'p1', title: 'P1 Codex'},
      {id: 'c-p1-pi', project_id: 'p1', title: 'P1 Pi'},
      {id: 'c-p2-codex', project_id: 'p2', title: 'P2 Codex'},
      {id: 'c-p1-acp-raw', project_id: 'p1', title: 'P1 ACP unimported'},
      {id: 'c-p1-acp-imp', project_id: 'p1', title: 'P1 ACP imported'},
    ],
    tasks: [
      {id: 't1', project_id: 'p1', conversation_id: 'c-p1-codex', employee_id: 'runtime:codex'},
      {id: 't2', project_id: 'p1', conversation_id: 'c-p1-pi', employee_id: 'runtime:pi'},
      {id: 't3', project_id: 'p2', conversation_id: 'c-p2-codex', employee_id: 'runtime:codex'},
      {id: 't4', project_id: 'p1', conversation_id: 'c-p1-acp-raw', employee_id: 'runtime:acp-x'},
      {id: 't5', project_id: 'p1', conversation_id: 'c-p1-acp-imp', employee_id: 'runtime:acp-x'},
    ],
    taskImports: [{task_id: 't5'}],
  };

  assert.deepEqual(externalTargetCandidates(snapshot, 'p1', 'runtime:codex'), [
    {id: 'c-p1-codex', title: 'P1 Codex', latestTaskId: 't1'},
  ]);
  assert.deepEqual(externalTargetCandidates(snapshot, 'p2', 'runtime:codex'), [
    {id: 'c-p2-codex', title: 'P2 Codex', latestTaskId: 't3'},
  ]);
  assert.deepEqual(externalTargetCandidates(snapshot, 'p1', 'runtime:acp-x'), [
    {id: 'c-p1-acp-imp', title: 'P1 ACP imported', latestTaskId: 't5'},
  ]);
  assert.deepEqual(externalTargetCandidates(snapshot, 'p1', 'runtime:missing'), []);
});
