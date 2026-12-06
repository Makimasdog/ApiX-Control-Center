import assert from 'node:assert/strict';
import {test} from 'node:test';
import {DatabaseSync} from 'node:sqlite';
import {applyAllModuleSchemas} from '../dist/src/infrastructure/schema.js';
import {createBotItems, BotItemError} from '../dist/src/bots/item-store.js';
import {createBotMessaging} from '../dist/src/bots/bot-messaging.js';
import {createBotWakeQueue} from '../dist/src/messaging/agent-mailbox.js';

/**
 * Bot 消息回归：真实 SQLite + 真实 item-store / 唤醒队列，只替换 Bot 存在性与工作项归属校验。
 * 覆盖 question→reply 路由、handoff 挂工作项、单次回复幂等和跨 Bot 不可读。
 */

function fresh() {
  const db = new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys=ON');
  applyAllModuleSchemas(db);
  const store = {db, row: (sql, ...params) => db.prepare(sql).get(...params), rows: (sql, ...params) => db.prepare(sql).all(...params), now: () => new Date().toISOString()};
  for (const [id, name, template] of [['bot-a', 'A', 'developer'], ['bot-b', 'B', 'notes'], ['bot-c', 'C', 'study']]) {
    db.prepare("INSERT INTO bots(id,name,purpose,template,home_dir,status,model_binding,created_at,updated_at) VALUES (?,?,'',?,?,'active',NULL,'t','t')")
      .run(id, name, template, `bots/${id}`);
  }
  const assertBot = id => {
    const bot = store.row('SELECT * FROM bots WHERE id=?', id);
    if (!bot) throw new BotItemError('BOT_NOT_FOUND', 'Bot 不存在', 404);
    if (bot.status !== 'active') throw new BotItemError('BOT_ARCHIVED', 'Bot 已归档', 409);
    return bot;
  };
  const wakes = createBotWakeQueue(store);
  const items = createBotItems({store, assertBot, wake: input => wakes.enqueue(input)});
  const messages = createBotMessaging({
    store,
    assertBot,
    itemOwner: id => {
      const saved = store.row('SELECT bot_id FROM bot_items WHERE id=?', id);
      return saved ? {botId: saved.bot_id} : null;
    },
    wake: input => wakes.enqueue(input),
  });
  return {store, items, messages, wakes};
}

const wakeCount = (wakes, botId, reason) => wakes.pending(botId).filter(wake => wake.reason === reason).length;

test('A 向 B 发 question，B 回复按 message id 路由回 A 的原会话', () => {
  const {messages, wakes} = fresh();
  const question = messages.send('bot-a', {toBotId: 'bot-b', type: 'question', body: '这份改动可以合并吗？'});
  assert.equal(question.from_bot_id, 'bot-a');
  assert.equal(question.to_bot_id, 'bot-b');
  assert.equal(question.type, 'question');
  assert.equal(question.state, 'pending');
  assert.match(question.chat_id, /.+/);
  assert.equal(wakeCount(wakes, 'bot-b', 'bot-message'), 1, '收件消息进入目标 Bot 的唤醒队列');

  assert.equal(messages.get('bot-b', question.id).id, question.id, '收件方能读');
  assert.equal(messages.get('bot-a', question.id).id, question.id, '发送方能读自己的消息');
  assert.equal(messages.markDelivered(question.id), true);
  assert.equal(messages.get('bot-a', question.id).state, 'delivered');

  const replied = messages.reply('bot-b', question.id, {body: '可以，测试已通过。'});
  assert.equal(replied.duplicate, false);
  assert.equal(replied.message.type, 'reply');
  assert.equal(replied.message.from_bot_id, 'bot-b');
  assert.equal(replied.message.to_bot_id, 'bot-a');
  assert.equal(replied.message.chat_id, question.chat_id, '回复回到原会话');
  assert.equal(replied.message.reply_to_id, question.id);
  assert.equal(messages.get('bot-a', question.id).state, 'replied');

  const inboxA = messages.list('bot-a', {box: 'inbox'});
  assert.equal(inboxA.length, 1);
  assert.equal(inboxA[0].id, replied.message.id);
  assert.equal(inboxA[0].body, '可以，测试已通过。');
  const wake = wakes.pending('bot-a').find(item => item.reason === 'bot-message-reply');
  assert.equal(wake.payload.messageId, replied.message.id);
  assert.equal(wake.payload.noAutoReply, true, '普通回复要求接收方不要再次回复');
});

test('handoff 可挂发送方的工作项，跨 Bot 工作项被拒绝', () => {
  const {items, messages} = fresh();
  const item = items.create('bot-a', {title: '交接给 B 的任务', description: '继续处理边界条件'});
  const handoff = messages.send('bot-a', {toBotId: 'bot-b', type: 'handoff', body: '接手这个工作项', itemId: item.id});
  assert.equal(handoff.type, 'handoff');
  assert.equal(handoff.item_id, item.id);
  assert.equal(messages.get('bot-b', handoff.id).item_id, item.id);

  const other = items.create('bot-b', {title: 'B 自己的工作项'});
  assert.throws(
    () => messages.send('bot-a', {toBotId: 'bot-b', type: 'handoff', body: '冒用工作项', itemId: other.id}),
    error => error.code === 'ITEM_NOT_FOUND' && error.status === 404,
  );
});

test('每条消息只回复一次，重复投递不产生新的唤醒或确认回环', () => {
  const {messages, wakes} = fresh();
  const question = messages.send('bot-a', {toBotId: 'bot-b', type: 'question', body: '请确认'});
  const first = messages.reply('bot-b', question.id, {body: '确认'});
  assert.equal(first.duplicate, false);
  const wakeAfterFirst = wakeCount(wakes, 'bot-a', 'bot-message-reply');

  const second = messages.reply('bot-b', question.id, {body: '确认'});
  assert.equal(second.duplicate, true);
  assert.equal(second.message.id, first.message.id, '重复投递返回同一条回复');
  assert.equal(wakeCount(wakes, 'bot-a', 'bot-message-reply'), wakeAfterFirst, '重复回复不再唤醒');
  assert.equal(messages.list('bot-a', {box: 'inbox'}).length, 1);

  // 回复本身是终态：不能再回复，避免两个 Bot 互相确认形成回环。
  assert.throws(
    () => messages.reply('bot-a', first.message.id, {body: '收到'}),
    error => error.code === 'MESSAGE_REPLY_TERMINAL' && error.status === 409,
  );
});

test('回复携带新工作项或新问题时允许接收方继续处理', () => {
  const {items, messages, wakes} = fresh();
  const question = messages.send('bot-a', {toBotId: 'bot-b', type: 'question', body: '选择方案'});
  const item = items.create('bot-b', {title: 'B 的后续工作项'});
  const replied = messages.reply('bot-b', question.id, {body: '选 A', question: '什么时候上线？', itemId: item.id});
  assert.equal(replied.message.item_id, item.id);
  assert.match(replied.message.body, /新问题：什么时候上线？/);
  const wake = wakes.pending('bot-a').find(entry => entry.reason === 'bot-message-reply');
  assert.equal(wake.payload.noAutoReply, false);
});

test('跨 Bot 不可读、不可回复，消息列表按 Bot 隔离', () => {
  const {messages} = fresh();
  const question = messages.send('bot-a', {toBotId: 'bot-b', type: 'question', body: '只给 B 看'});
  assert.throws(() => messages.get('bot-c', question.id), error => error.code === 'MESSAGE_NOT_FOUND' && error.status === 404);
  assert.throws(() => messages.reply('bot-c', question.id, {body: '偷看'}), error => error.code === 'MESSAGE_NOT_FOUND');
  assert.deepEqual(messages.list('bot-c', {box: 'all'}), []);
  assert.deepEqual(messages.list('bot-c', {box: 'inbox'}), []);
  assert.deepEqual(messages.list('bot-c', {box: 'waiting'}), []);
});

test('参数边界：不能发给自己，reply 只能由 reply 接口产生', () => {
  const {messages} = fresh();
  assert.throws(() => messages.send('bot-a', {toBotId: 'bot-a', type: 'question', body: '自言自语'}), error => error.code === 'MESSAGE_SELF');
  assert.throws(() => messages.send('bot-a', {toBotId: 'bot-b', type: 'reply', body: '伪造回复'}), /消息类型/);
  assert.throws(() => messages.send('bot-a', {toBotId: 'bot-b', type: 'question', body: ''}), /消息内容/);
  assert.throws(() => messages.list('bot-a', {box: 'other'}), /消息视图/);
});

test('只能发给存在且 active 的 Bot', () => {
  const {store, messages} = fresh();
  store.db.prepare("UPDATE bots SET status='archived' WHERE id='bot-b'").run();
  assert.throws(
    () => messages.send('bot-a', {toBotId: 'bot-b', type: 'question', body: '发给归档 Bot'}),
    error => error.code === 'BOT_ARCHIVED' && error.status === 409,
  );
  assert.throws(
    () => messages.send('bot-a', {toBotId: 'missing', type: 'question', body: '发给不存在的 Bot'}),
    error => error.code === 'BOT_NOT_FOUND' && error.status === 404,
  );
});

test('HTTP 路由：消息收发、回复、自动化暂停删除与事件投递', {timeout: 120000}, async () => {
  const {startDeliveryFixture} = await import('./delivery-fixture.mjs');
  const fixture = await startDeliveryFixture({
    startupMs: 30000,
    decide() { throw new Error('Bot 消息路由验收不应触发模型推理'); },
  });
  try {
    const {request} = fixture;
    const botA = await request('/api/bots', {name: '消息 A', template: 'developer'});
    const botB = await request('/api/bots', {name: '消息 B', template: 'notes'});
    const botC = await request('/api/bots', {name: '消息 C', template: 'study'});

    const question = await request('/api/bot-messages', {botId: botA.id, toBotId: botB.id, type: 'question', body: 'HTTP 提问'});
    assert.equal(question.state, 'pending');
    assert.equal((await request(`/api/bot-messages?botId=${encodeURIComponent(botA.id)}&box=waiting`)).messages.length, 1);
    assert.equal((await request(`/api/bot-messages?botId=${encodeURIComponent(botB.id)}&box=inbox`)).messages[0].id, question.id);
    const hidden = await request(`/api/bot-messages/${question.id}?botId=${encodeURIComponent(botC.id)}`, undefined, 404);
    assert.equal(hidden.code, 'MESSAGE_NOT_FOUND');

    const reply = await request(`/api/bot-messages/${question.id}/reply`, {botId: botB.id, body: 'HTTP 回复'});
    assert.equal(reply.message.type, 'reply');
    assert.equal(reply.duplicate, false);
    const duplicate = await request(`/api/bot-messages/${question.id}/reply`, {botId: botB.id, body: 'HTTP 回复'});
    assert.equal(duplicate.duplicate, true);
    const inboxA = await request(`/api/bot-messages?botId=${encodeURIComponent(botA.id)}&box=inbox`);
    assert.equal(inboxA.messages[0].id, reply.message.id);

    const automation = await request('/api/bot-automations', {
      botId: botA.id, name: 'HTTP 自动化', prompt: '检查状态', trigger: {kind: 'heartbeat', intervalSeconds: 60},
    });
    assert.equal((await request(`/api/bot-automations?botId=${encodeURIComponent(botA.id)}`)).automations.length, 1);
    assert.equal((await request(`/api/bot-automations/${automation.id}`, {botId: botA.id, status: 'paused'})).status, 'paused');

    await request('/api/bot-automations', {
      botId: botA.id, name: 'HTTP 事件', prompt: '处理推送', trigger: {kind: 'git.push', source: 'origin/main'},
    });
    const event = await request('/api/bot-automations/events', {kind: 'git.push', source: 'origin/main', eventId: 'http-1'});
    assert.equal(event.delivered, 1);
    assert.equal((await request('/api/bot-automations/events', {kind: 'git.push', source: 'origin/main', eventId: 'http-1'})).delivered, 0);

    await request(`/api/bot-automations/${automation.id}/delete`, {botId: botA.id});
    assert.equal((await request(`/api/bot-automations?botId=${encodeURIComponent(botA.id)}`)).automations.length, 1, '只删除指定自动化');
  } finally {
    await fixture.close();
  }
});
