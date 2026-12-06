import assert from 'node:assert/strict';
import {test} from 'node:test';
import {DatabaseSync} from 'node:sqlite';
import {createToolGovernance} from '../dist/src/assistant/tool-governance.js';
import {createToolRegistry} from '../dist/src/assistant/tool-registry.js';

/**
 * Bot 消息工具的回归：schema 与权限走真实注册表和治理器；
 * 主循环路径用真实服务 + 真实 SQLite，模型只按协议返回预设动作。
 */

function store() {
  const db = new DatabaseSync(':memory:');
  db.exec("PRAGMA foreign_keys=ON;CREATE TABLE projects(id TEXT PRIMARY KEY);INSERT INTO projects VALUES ('p');CREATE TABLE employees(id TEXT PRIMARY KEY,deleted_at TEXT);INSERT INTO employees VALUES ('e',NULL);");
  return {db, row: (sql, ...params) => db.prepare(sql).get(...params), rows: (sql, ...params) => db.prepare(sql).all(...params), now: () => new Date().toISOString()};
}

test('send_bot_message / reply_bot_message 的 schema 与角色权限', () => {
  const tools = createToolRegistry();
  const send = tools.get('send_bot_message');
  const reply = tools.get('reply_bot_message');
  assert(send && reply, '两个 Bot 消息工具都应在内置工具里');
  assert.equal(send.readOnly, false, '发消息有副作用，不能标成只读');
  assert.equal(reply.readOnly, false);

  assert.doesNotThrow(() => tools.validate('send_bot_message', {to_bot_id: 'bot-b', type: 'question', body: '请确认'}));
  assert.doesNotThrow(() => tools.validate('send_bot_message', {to_bot_id: 'bot-b', type: 'handoff', body: '接手', item_id: 'item-1'}));
  assert.doesNotThrow(() => tools.validate('reply_bot_message', {message_id: 'message-1', body: '收到'}));
  for (const args of [
    {to_bot_id: 'bot-b', type: 'reply', body: '伪造回复'},
    {to_bot_id: 'bot-b', type: 'question'},
    {to_bot_id: 'bot-b', type: 'question', body: 'x', extra: true},
    {to_bot_id: '', type: 'question', body: 'x'},
  ]) assert.throws(() => tools.validate('send_bot_message', args), error => error.code === 'INVALID_ARGUMENTS');
  assert.throws(() => tools.validate('reply_bot_message', {body: '缺少消息 id'}), error => error.code === 'INVALID_ARGUMENTS');

  const database = store();
  try {
    const access = createToolGovernance(database);
    // planner 只能使用只读工具，executor 也不能调用管理者级的 Bot 消息工具。
    assert.throws(() => access.check('p', 'e', send, {to_bot_id: 'bot-b', type: 'question', body: 'x'}), error => error.code === 'TOOL_FORBIDDEN');
    access.save('p', {subject: 'e', role: 'executor', allow: [], deny: [], version: 0});
    assert.throws(() => access.check('p', 'e', send, {to_bot_id: 'bot-b', type: 'question', body: 'x'}), error => error.code === 'TOOL_FORBIDDEN');
    access.save('p', {subject: 'e', role: 'coordinator', allow: [], deny: ['reply_bot_message'], version: 1});
    assert.throws(() => access.check('p', 'e', reply, {message_id: 'm', body: 'x'}), error => error.code === 'TOOL_FORBIDDEN');
    assert.equal(access.check('p', 'e', send, {to_bot_id: 'bot-b', type: 'question', body: 'x'}).role, 'coordinator');
  } finally {
    database.db.close();
  }
});

test('Bot 主循环通过受治理工具发送与回复消息', {timeout: 180000}, async () => {
  const decisions = [];
  const {startDeliveryFixture} = await import('./delivery-fixture.mjs');
  const fixture = await startDeliveryFixture({
    startupMs: 30000,
    decide(...args) {
      const next = decisions.shift();
      if (!next) throw new Error('没有预置的模型决策');
      return next(...args);
    },
  });
  try {
    const catalog = await fixture.request('/api/bots');
    const other = await fixture.request('/api/bots', {name: '工具验收 Bot', template: 'notes'});
    const session = await fixture.request('/api/assistant/sessions', {projectId: fixture.projectId, botId: other.id});
    await fixture.request(`/api/assistant/sessions/${session.id}/tasks`, {version: session.version, description: '通过 Bot 消息工具回复并发送交接'});

    // 唤醒内容应明确给出可回复的消息 id 和工具名。
    decisions.push(ctx => {
      const wake = ctx.history.filter(event => event.kind === 'bot_message').at(-1);
      assert(wake, '主循环应看到 Bot 消息唤醒');
      assert.match(wake.body.content, /reply_bot_message/);
      const messageId = /消息 ([0-9a-f-]{36})/.exec(wake.body.content)?.[1];
      assert(messageId, '唤醒内容应包含具体的消息 id');
      return {action: 'tool', tool: 'reply_bot_message', args: {message_id: messageId, body: '主循环已回复'}, message: '按消息 id 回复'};
    });
    decisions.push(() => ({action: 'tool', tool: 'send_bot_message', args: {to_bot_id: catalog.defaultBotId, type: 'handoff', body: '主循环发出的交接'}, message: '向另一个 Bot 发交接'}));
    decisions.push(() => ({action: 'finish', outcome: 'completed', message: '消息已处理'}));

    const incoming = await fixture.request('/api/bot-messages', {
      botId: catalog.defaultBotId, toBotId: other.id, type: 'question', body: '请用工具回复这条消息',
    });

    const end = Date.now() + 60000;
    let done;
    while (Date.now() < end) {
      const current = await fixture.request('/api/assistant/sessions/' + session.id);
      if (current.status === 'completed' && !current.busy) { done = current; break; }
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    if (!done) {
      try { await fixture.idle(session.id); } catch (error) { assert.fail('模型夹具失败：' + (error instanceof Error ? error.stack ?? error.message : String(error))); }
      const current = await fixture.request('/api/assistant/sessions/' + session.id);
      assert.fail('Bot 主循环应在超时前完成：' + JSON.stringify({status: current.status, pending: current.pending, events: current.events?.slice(-8)}, null, 2));
    }

    const inbox = await fixture.request(`/api/bot-messages?botId=${encodeURIComponent(catalog.defaultBotId)}&box=inbox`);
    const reply = inbox.messages.find(message => message.type === 'reply' && message.reply_to_id === incoming.id);
    assert(reply, '回复应回到原消息的会话');
    assert.equal(reply.from_bot_id, other.id);
    assert.equal(reply.body, '主循环已回复');
    const handoff = inbox.messages.find(message => message.type === 'handoff' && message.from_bot_id === other.id && message.body === '主循环发出的交接');
    assert(handoff, 'send_bot_message 应把交接发给目标 Bot');
    assert.equal((await fixture.request(`/api/bot-messages/${incoming.id}?botId=${encodeURIComponent(catalog.defaultBotId)}`)).state, 'replied');

    // 工具调用留在会话事件里；tool_audit 由治理器写库，这里校验可观察的事件。
    const tools = done.events.filter(event => event.kind === 'tool_result' && ['reply_bot_message', 'send_bot_message'].includes(event.body?.tool));
    assert.equal(tools.length, 2);
    assert(tools.every(event => event.body.ok === true), '两次工具调用都应成功');

    // 回复消息是终态，主循环再用 reply_bot_message 回复会被拒绝。
    const again = await fixture.request(`/api/bot-messages/${incoming.id}/reply`, {botId: other.id, body: '再次回复'}, 200);
    assert.equal(again.duplicate, true, '重复回复返回已有结果，不产生新的消息');
    const rejected = await fixture.request(`/api/bot-messages/${reply.id}/reply`, {botId: catalog.defaultBotId, body: '回复回复'}, 409);
    assert.equal(rejected.code, 'MESSAGE_REPLY_TERMINAL');
  } finally {
    await fixture.close();
  }
});
