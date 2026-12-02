import {test} from 'node:test';
import assert from 'node:assert/strict';
import {startDeliveryFixture} from './delivery-fixture.mjs';

/**
 * 决策门的 HTTP 闭环：开卡 → 计数 → 回答（只认第一次）→ 静默策略 → 关闭
 * 走真实服务与真实 SQLite，不 mock 处理器。
 */
test('决策门 HTTP：开卡、计数、幂等回答、静默策略与关闭', {timeout:90000}, async () => {
  const h = await startDeliveryFixture({name:'决策门验收项目', startupMs:30000, requestMs:30000});
  try {
    const base = `/api/projects/${h.projectId}/decision-gates`;
    const opened = await h.request(base, {key:'approval:http', kind:'approval', source:'test', title:'是否允许执行', options:['allow','deny'], recommend:'allow'});
    assert.equal(opened.created, true);
    assert.equal(opened.gate.state, 'open');

    const duplicate = await h.request(base, {key:'approval:http', kind:'approval', source:'test', title:'重复'});
    assert.equal(duplicate.created, false);
    assert.equal(duplicate.gate.id, opened.gate.id);

    let list = await h.request(base);
    assert.equal(list.attentionCount, 1);
    assert.equal(list.visible[0].kind, 'approval');
    assert.equal(list.policy.tell, 'needed');

    const answered = await h.request(`/api/decision-gates/${opened.gate.id}/answer`, {decision:'allow', answeredBy:'person'});
    assert.equal(answered.changed, true);
    assert.equal(answered.gate.state, 'answered');
    const again = await h.request(`/api/decision-gates/${opened.gate.id}/answer`, {decision:'deny'});
    assert.equal(again.changed, false);
    assert.equal(again.reason, 'already-decided');
    assert.equal(again.gate.answer, 'allow');

    list = await h.request(base);
    assert.equal(list.attentionCount, 0);

    // 静默策略：门仍在册，但不进待办投影
    const policy = await h.request(`/api/projects/${h.projectId}/decision-gate-policy`);
    assert.equal(policy.tell, 'needed');
    await h.request(`/api/projects/${h.projectId}/decision-gate-policy`, {tell:'never', version:policy.version});
    await h.request(base, {key:'question:silent', kind:'question', source:'test', title:'静默问题'});
    const muted = await h.request(base);
    assert.equal(muted.attentionCount, 0);
    assert.equal(muted.muted, true);
    // 默认窗口含已回答的门：approval（answered）+ 静默问题（open）
    assert.equal(muted.total, 2);

    // 恢复策略后重新可见，并用关闭接口结单
    await h.request(`/api/projects/${h.projectId}/decision-gate-policy`, {tell:'needed', version:policy.version + 1});
    const visible = await h.request(base);
    assert.equal(visible.attentionCount, 1);
    const closed = await h.request(`/api/decision-gates/${visible.visible[0].id}/resolve`, {note:'已处理'});
    assert.equal(closed.changed, true);
    assert.equal(closed.gate.state, 'closed');
    assert.equal((await h.request(base)).attentionCount, 0);

    // 详情查询；不存在的门返回 null 而不是抛错（幂等查询）
    const details = await h.request(`/api/decision-gates/${opened.gate.id}`);
    assert.equal(details.id, opened.gate.id);
    assert.equal(await h.request('/api/decision-gates/gate_missing'), null);
  } finally {
    await h.close();
  }
});
