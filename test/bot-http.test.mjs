import assert from 'node:assert/strict';
import {test} from 'node:test';
import {startDeliveryFixture} from './delivery-fixture.mjs';

test('Bot HTTP 路由支持创建、改名、归档，创建会话按 botId 归属且省略时落到默认 Bot', {timeout: 90000}, async () => {
  const fixture = await startDeliveryFixture({
    startupMs: 30000,
    decide() { throw new Error('本轮只验证 Bot 路由，不应触发模型推理'); },
  });
  try {
    const {request, projectId} = fixture;
    const initial = await request('/api/bots');
    assert.match(initial.defaultBotId, /^[0-9a-f]{8}-/);
    assert(initial.bots.some(bot => bot.id === initial.defaultBotId && bot.name === 'ApiX'));
    assert(!initial.templates.some(template => template.id === 'default'), '默认模板不开放普通创建');

    const created = await request('/api/bots', {name: '路由测试 Bot', purpose: '验证 HTTP 路由', template: 'developer'});
    assert.match(created.id, /^[0-9a-f]{8}-/);
    assert.equal(created.status, 'active');
    assert.equal(created.purpose, '验证 HTTP 路由');

    const renamed = await request('/api/bots/' + created.id, {name: '路由测试 Bot 改名', purpose: '改名后用途'});
    assert.equal(renamed.name, '路由测试 Bot 改名');
    assert.equal(renamed.purpose, '改名后用途');

    const scoped = await request('/api/assistant/sessions', {projectId, botId: created.id});
    assert.equal(scoped.bot_id, created.id);
    assert.equal(scoped.bot.name, '路由测试 Bot 改名');

    const fallback = await request('/api/assistant/sessions', {projectId});
    assert.equal(fallback.bot_id, initial.defaultBotId);
    assert.equal(fallback.bot.name, 'ApiX');

    const listed = await request('/api/assistant/sessions?projectId=' + encodeURIComponent(projectId) + '&botId=' + created.id);
    assert.deepEqual(listed.map(session => session.id), [scoped.id]);

    const archived = await request('/api/bots/' + created.id + '/delete', {});
    assert.equal(archived.status, 'archived');
    assert(!(await request('/api/bots')).bots.some(bot => bot.id === created.id), '归档后不出现在可用列表');

    const rejected = await request('/api/assistant/sessions', {projectId, botId: created.id}, 400);
    assert.match(rejected.error, /已归档/);
  } finally {
    await fixture.close();
  }
});
