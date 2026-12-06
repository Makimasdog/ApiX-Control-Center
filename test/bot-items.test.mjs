import assert from 'node:assert/strict';
import {test} from 'node:test';
import {DatabaseSync} from 'node:sqlite';
import {applyAllModuleSchemas} from '../dist/src/infrastructure/schema.js';
import {createBotItems, BotItemError} from '../dist/src/bots/item-store.js';
import {createBotWorkerStart} from '../dist/src/bots/worker-start.js';
import {createBotWakeQueue} from '../dist/src/messaging/agent-mailbox.js';

/**
 * Bot 工作项的直接模块回归：真实 SQLite + 最小假存储，不复制状态机逻辑。
 * HTTP 409 映射另有一条夹具用例，覆盖 owner 实际会看到的响应。
 */

function fresh() {
  const db = new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys=ON');
  applyAllModuleSchemas(db);
  const store = {db, row: (sql, ...params) => db.prepare(sql).get(...params), rows: (sql, ...params) => db.prepare(sql).all(...params), now: () => new Date().toISOString()};
  db.prepare("INSERT INTO bots(id,name,purpose,template,home_dir,status,model_binding,created_at,updated_at) VALUES ('bot-a','A','','developer','bots/a','active',NULL,'t','t')").run();
  db.prepare("INSERT INTO bots(id,name,purpose,template,home_dir,status,model_binding,created_at,updated_at) VALUES ('bot-b','B','','notes','bots/b','active',NULL,'t','t')").run();
  const wakes = createBotWakeQueue(store);
  const items = createBotItems({
    store,
    assertBot: id => {
      const bot = store.row('SELECT * FROM bots WHERE id=?', id);
      if (!bot) throw new BotItemError('BOT_NOT_FOUND', 'Bot 不存在', 404);
      return bot;
    },
    wake: input => wakes.enqueue(input),
  });
  return {store, items, wakes};
}

const create = (items, botId = 'bot-a', title = '验证工作项') => items.create(botId, {title, description: '把这件事做完', doneMeans: '测试通过并写回评论'});

test('工作项状态机：合法流转通过，非法流转与终态写入被拒绝', () => {
  const {items} = fresh();
  const item = create(items);
  assert.equal(item.status, 'planned');
  assert.equal(item.version, 1);
  const started = items.transition('bot-a', item.id, {status: 'in-progress', version: item.version});
  assert.equal(started.status, 'in-progress');
  const waiting = items.transition('bot-a', item.id, {status: 'needs-you', version: started.version});
  assert.equal(waiting.status, 'needs-you');
  const continued = items.transition('bot-a', item.id, {status: 'in-progress', version: waiting.version});
  const done = items.transition('bot-a', item.id, {status: 'done', version: continued.version});
  assert.equal(done.status, 'done');
  assert.throws(() => items.transition('bot-a', item.id, {status: 'in-progress', version: done.version}), /不能从 done/);
  assert.throws(() => items.transition('bot-a', item.id, {status: 'canceled', version: done.version}), /不能从 done/);

  const planned = create(items, 'bot-a', '不能跳步');
  assert.throws(() => items.transition('bot-a', planned.id, {status: 'done', version: planned.version}), /不能从 planned/);
  assert.throws(() => items.transition('bot-a', planned.id, {status: 'finished', version: planned.version}), /状态无效/);
  assert.throws(() => items.ask('bot-a', planned.id, {question: '还没开始就问'}), /先开始/);
  assert.deepEqual(items.get('bot-a', planned.id).asks, [], '被拒绝的提问不留下孤儿记录');
});

test('版本冲突返回 409，跨 Bot 的工作项不可见', () => {
  const {items} = fresh();
  const item = create(items);
  assert.throws(() => items.update('bot-a', item.id, {title: '旧版本写入', version: item.version + 1}), error => {
    assert.equal(error.status, 409);
    assert.equal(error.code, 'ITEM_VERSION_CONFLICT');
    return true;
  });
  const updated = items.update('bot-a', item.id, {title: '新标题', version: item.version});
  assert.equal(updated.title, '新标题');
  assert.equal(updated.version, item.version + 1);
  assert.throws(() => items.get('bot-b', item.id), /工作项不存在/);
  assert.throws(() => items.transition('bot-b', item.id, {status: 'in-progress', version: updated.version}), /工作项不存在/);
  assert.deepEqual(items.list('bot-b'), []);
});

test('needs-you 提问回答后回到 in-progress，并唤醒 Bot 主循环', () => {
  const {items, wakes} = fresh();
  const item = create(items);
  const started = items.transition('bot-a', item.id, {status: 'in-progress', version: item.version});
  const asked = items.ask('bot-a', item.id, {question: '先做 A 还是 B？', options: ['A', 'B']});
  assert.equal(asked.item.status, 'needs-you');
  assert.equal(asked.ask.options.length, 2);
  assert.equal(wakes.pending('bot-a').filter(wake => wake.reason === 'comment').length, 0, '提问本身不冒充评论唤醒');

  const answered = items.answer('bot-a', item.id, asked.ask.id, {answer: 'A', version: started.version + 1});
  assert.equal(answered.status, 'in-progress');
  assert.equal(answered.asks[0].answer, 'A');
  assert(answered.comments.some(comment => comment.body === '回答：A'));
  assert(wakes.pending('bot-a').some(wake => wake.reason === 'answer' && wake.item_id === item.id));
  assert.throws(() => items.answer('bot-a', item.id, asked.ask.id, {answer: 'B'}), /已有人回答/);
});

test('worker 与工作项双向关联，run 启动后补写关联', () => {
  const {items} = fresh();
  const item = create(items);
  const started = [];
  const worker = createBotWorkerStart({
    items,
    assertBot: id => ({id}),
    pickEmployee: (_projectId, employeeId) => ({id: employeeId ?? 'emp-1', name: '员工一', runtime: 'codex'}),
    createTask: input => {
      assert.equal(input.itemId, item.id);
      assert.match(input.prompt, /完成标准/);
      return {taskId: 'task-1'};
    },
    start: taskId => started.push(taskId),
    activeTask: () => false,
  });
  const result = worker.startWorker('bot-a', item.id, {projectId: 'project-1'});
  assert.equal(result.taskId, 'task-1');
  assert.deepEqual(started, ['task-1'], '创建后交给既有队列启动');
  const saved = items.get('bot-a', item.id);
  assert.equal(saved.status, 'in-progress');
  assert.deepEqual(saved.links.filter(link => link.kind === 'worker').map(link => link.ref), ['emp-1']);
  assert.deepEqual(saved.links.filter(link => link.kind === 'task').map(link => link.ref), ['task-1']);
  assert.equal(items.itemsForTask('task-1')[0].id, item.id, '任务侧能反查工作项');

  items.attachRun('task-1', 'run-1');
  assert.deepEqual(items.get('bot-a', item.id).links.filter(link => link.kind === 'run').map(link => link.ref), ['run-1']);
  assert.equal(items.itemsForRun('run-1')[0].id, item.id);
});

test('同一工作项已有活跃 worker 时拒绝重复开工', () => {
  const {items} = fresh();
  const item = create(items);
  items.link('bot-a', item.id, {kind: 'task', ref: 'task-live'});
  const worker = createBotWorkerStart({
    items,
    assertBot: id => ({id}),
    pickEmployee: () => ({id: 'emp-1', runtime: 'codex'}),
    createTask: () => ({taskId: 'should-not-create'}),
    start: () => {},
    activeTask: taskId => taskId === 'task-live',
  });
  assert.throws(() => worker.startWorker('bot-a', item.id, {projectId: 'project-1'}), error => error.code === 'ITEM_WORKER_ACTIVE' && error.status === 409);
});

test('新评论唤醒 Bot；worker 终态按 task/run 幂等写回', () => {
  const {items, wakes} = fresh();
  const item = create(items);
  items.transition('bot-a', item.id, {status: 'in-progress', version: item.version});
  items.link('bot-a', item.id, {kind: 'task', ref: 'task-9'});
  items.comment('bot-a', item.id, {author: 'owner', body: '先处理边界条件'});
  assert(wakes.pending('bot-a').some(wake => wake.reason === 'comment' && wake.item_id === item.id));

  const first = items.applyWorkerOutcome({taskId: 'task-9', runId: 'run-9', status: 'completed', result: '测试通过'});
  assert.equal(first.length, 1);
  assert.equal(first[0].status, 'needs-you');
  const second = items.applyWorkerOutcome({taskId: 'task-9', runId: 'run-9', status: 'completed', result: '测试通过'});
  assert.equal(second.length, 0, '同一 run 的同一终态不重复评论');
  const comments = items.get('bot-a', item.id).comments.filter(comment => comment.author === 'worker');
  assert.equal(comments.length, 1);

  const failed = create(items, 'bot-a', '失败也回写');
  items.transition('bot-a', failed.id, {status: 'in-progress', version: failed.version});
  items.link('bot-a', failed.id, {kind: 'task', ref: 'task-fail'});
  const outcome = items.applyWorkerOutcome({taskId: 'task-fail', runId: 'run-fail', status: 'failed', result: '编译失败'});
  assert.equal(outcome[0].status, 'waiting');
});

test('HTTP 路由把版本冲突与跨 Bot 读取映射为 409/404', {timeout: 120000}, async () => {
  const {startDeliveryFixture} = await import('./delivery-fixture.mjs');
  const fixture = await startDeliveryFixture({
    startupMs: 30000,
    decide() { throw new Error('工作项路由验收不应触发模型推理'); },
  });
  try {
    const {request} = fixture;
    const catalog = await request('/api/bots');
    const botA = await request('/api/bots', {name: '工作项 A', template: 'developer'});
    const botB = await request('/api/bots', {name: '工作项 B', template: 'notes'});
    const item = await request('/api/bot-items', {botId: botA.id, title: '路由工作项', description: '验证 HTTP 映射', doneMeans: '状态正确'});
    assert.equal(item.status, 'planned');

    const stale = await request('/api/bot-items/' + item.id, {title: '旧版本', version: item.version + 5}, 409);
    assert.equal(stale.code, 'ITEM_VERSION_CONFLICT');
    const illegal = await request('/api/bot-items/' + item.id + '/transition', {status: 'done', version: item.version}, 409);
    assert.equal(illegal.code, 'ITEM_TRANSITION_INVALID');

    const listedA = await request('/api/bot-items?botId=' + encodeURIComponent(botA.id));
    assert.deepEqual(listedA.items.map(saved => saved.id), [item.id]);
    const listedB = await request('/api/bot-items?botId=' + encodeURIComponent(botB.id));
    assert.deepEqual(listedB.items, []);
    const hidden = await request('/api/bot-items/00000000-0000-4000-8000-000000000000/transition', {status: 'in-progress', version: 1}, 404);
    assert.equal(hidden.code, 'ITEM_NOT_FOUND');

    const started = await request('/api/bot-items/' + item.id + '/transition', {status: 'in-progress', version: item.version});
    assert.equal(started.status, 'in-progress');
    const commented = await request('/api/bot-items/' + item.id + '/comments', {author: 'owner', body: '路由评论'});
    assert.equal(commented.item.comments.at(-1).body, '路由评论');
    assert.equal((await request('/api/bots/' + botA.id + '/workers')).botId, botA.id);
    assert.notEqual(botA.id, catalog.defaultBotId);
  } finally {
    await fixture.close();
  }
});
