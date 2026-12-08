import {test} from 'node:test';
import assert from 'node:assert/strict';
import {resolve} from 'node:path';
import {answerBotQuestion} from '../dist/src/coordination/bot-question.js';
import {startDeliveryFixture} from './delivery-fixture.mjs';

/**
 * Bot 代答的回归：模块层直接验证依据校验与升级路径，
 * 端到端用真实服务、真实 SQLite 和原生运行时夹具验证「提问不再落到 owner」。
 */

const context = {
  bot: {name: '验收 Bot', purpose: '核对项目约定', template: 'developer'},
  soul: '# SOUL.md\n\n## 约定\n- 交付报告统一使用中文。\n- 换行统一使用 LF。',
  memory: [],
  task: '工作项：实现内容接口\n\n说明：只读核对 README 后再写入。',
  project: '夹具项目：用于本地验收',
};
const inference = {projectId: 'isolated-project', purpose: 'bot_answer'};

function backendOf(result, prompts = []) {
  return {infer: async prompt => { prompts.push(prompt); return typeof result === 'function' ? result(prompt) : JSON.stringify(result); }};
}

test('Bot 用 SOUL 的逐字依据回答，并按运行时格式返回答案', async () => {
  const request = {answerFormat: 'claude', questions: [{id: 'language', question: '报告用什么语言？', options: [{label: '中文'}, {label: '英文'}]}]};
  const prompts = [];
  const reply = await answerBotQuestion(backendOf({action: 'answer', items: [{id: 'language', basis: '交付报告统一使用中文。', answer: '中文'}]}, prompts), request, context, inference);
  assert.deepEqual(reply, {answer: {answers: {language: '中文'}}, sources: ['bot:SOUL.md']});
  assert.match(prompts[0], /^APIX_BOT_ANSWER_JSON\n/);

  const codex = await answerBotQuestion(backendOf({action: 'answer', items: [{id: 'language', basis: '交付报告统一使用中文。', answer: '中文'}]}), {...request, answerFormat: 'codex'}, context, inference);
  assert.deepEqual(codex.answer, {answers: {language: {answers: ['中文']}}});

  const cli = await answerBotQuestion(backendOf({action: 'answer', items: [{id: 'text', basis: '换行统一使用 LF。', answer: 'LF'}]}), {answerFormat: 'cli', questions: [{id: 'text', question: '换行用什么？'}]}, context, inference);
  assert.deepEqual(cli.answer, {answers: {text: 'LF'}});
});

test('依据必须逐字出现在材料里，猜出来的答案与越权语义都按不确定处理', async () => {
  const request = {answerFormat: 'claude', questions: [{id: 'language', question: '报告用什么语言？', options: [{label: '中文'}, {label: '英文'}]}]};
  const cases = [
    {action: 'answer', items: [{id: 'language', basis: '交付报告统一使用日文。', answer: '中文'}]},
    {action: 'answer', items: [{id: 'language', basis: '交付报告统一使用中文。', answer: '日文'}]},
    {action: 'answer', items: [{id: 'language', basis: '交付报告统一使用中文。', answer: '可以执行中文输出'}]},
    {action: 'answer', items: [{id: 'language', basis: '交付报告统一使用中文。', answer: '中文'}, {id: 'language', basis: '交付报告统一使用中文。', answer: '中文'}]},
    {action: 'answer', items: [{id: 'other', basis: '交付报告统一使用中文。', answer: '中文'}]},
    {action: 'escalate'},
  ];
  for (const value of cases) assert.equal(await answerBotQuestion(backendOf(value), request, context, inference), null, JSON.stringify(value));
  // 模型回复不可解析时同样不能当成答案。
  assert.equal(await answerBotQuestion(backendOf('不是 JSON'), request, context, inference), null);
});

test('不可逆外发与凭据类问题不交给 Bot 判断，也不调用模型', async () => {
  const prompts = [];
  const backend = backendOf({action: 'answer', items: []}, prompts);
  for (const question of ['可以推送到 main 吗？', '现在合并这个分支吗？', '部署到生产环境吗？', '请提供 API key', '是否授权绕过审批？']) {
    assert.equal(await answerBotQuestion(backend, {answerFormat: 'claude', questions: [{id: 'q', question}]}, context, inference), null, question);
  }
  assert.equal(await answerBotQuestion(backend, {answerFormat: 'claude', questions: [{id: 'q', question: '选哪个？', options: [{label: '推送分支'}]}]}, context, inference), null);
  assert.equal(prompts.length, 0);
});

test('没有可交付的材料、格式不合法或材料含敏感内容时不代答', async () => {
  const request = {answerFormat: 'claude', questions: [{id: 'q', question: '选哪个？'}]};
  const answer = {action: 'answer', items: [{id: 'q', basis: '选 A。', answer: 'A'}]};
  assert.equal(await answerBotQuestion(backendOf(answer), request, {...context, soul: null, memory: [], task: '', project: ''}, inference), null);
  assert.equal(await answerBotQuestion(backendOf(answer), request, {...context, soul: '选 A。\n联系 owner@example.com'}, inference), null);
  assert.equal(await answerBotQuestion(backendOf(answer), {answerFormat: 'xml', questions: [{id: 'q', question: '选哪个？'}]}, context, inference), null);
  assert.equal(await answerBotQuestion(backendOf(answer), {answerFormat: 'claude', questions: []}, context, inference), null);
  assert.equal(await answerBotQuestion(backendOf(answer), {answerFormat: 'claude', questions: Array.from({length: 7}, (_, index) => ({id: 'q' + index, question: '选哪个？'}))}, context, inference), null);
});

test('工作项任务的中途提问由 Bot 代答，不确定时退回「待你拍板」', {timeout: 180000}, async () => {
  const asked = [];
  const h = await startDeliveryFixture({
    startupMs: 30000,
    requestMs: 30000,
    runtimeEntries: {APIX_CODEX_ENTRY: resolve('test/fake-native-runtime.mjs')},
    botAnswer: async prompt => {
      const {questions, evidence} = JSON.parse(prompt.split('\n').at(-1));
      asked.push({questions, evidence});
      // 第一轮按任务说明作答；第二轮模拟 Bot 找不到依据，必须升级给 owner。
      const basis = evidence.find(item => item.source === 'task:prompt' && item.text.includes('只读核对 README'));
      return basis ? {action: 'answer', items: [{id: questions[0].id, basis: '说明：只读核对 README', answer: '只读'}]} : {action: 'escalate'};
    },
  });
  const until = async check => {for (let index = 0; index < 900; index++) {const value = await check(); if (value) return value; await new Promise(done => setTimeout(done, 20));} throw new Error('等待 Bot 代答超时');};
  try {
    const employee = await h.request('/api/employees', {name: '代答员工', runtime: 'codex', role: '只读核查'});
    await h.request('/api/employees/' + employee.id + '/runtime-settings', {expectedVersion: 0, backend: 'codex-app-server', acknowledgeExperimental: true});
    await h.request('/api/permissions', {projectId: h.projectId, subject: employee.id, mode: 'full_access', version: 0});
    const bot = await h.request('/api/bots', {name: '代答验收 Bot', template: 'developer'});
    const item = await h.request('/api/bot-items', {botId: bot.id, title: 'ask 代答验收', description: '只读核对 README', doneMeans: '回答正确'});
    const started = await h.request('/api/bots/' + bot.id + '/workers', {itemId: item.id, projectId: h.projectId, employeeId: employee.id});
    const runId = await until(async () => (await h.request('/api/tasks/' + started.taskId + '/details')).runs[0]?.id);
    const base = '/api/runs/' + runId;
    // 提问不再停给 owner：交互被 apix 代答，工作项不进入 needs-you。
    const answered = await until(async () => {const items = await h.request(base + '/interactions'); return items.find(entry => entry.answerSource === 'apix' && entry.answerDelivery === 'accepted');});
    assert.equal(answered.state, 'answered');
    assert.equal(asked.length, 1);
    assert.equal(asked[0].questions[0].question, '请选择范围');
    assert(asked[0].evidence.some(entry => entry.source === 'bot:SOUL.md'));
    assert(asked[0].evidence.some(entry => entry.source === 'task:prompt'));
    const saved = await until(async () => {const details = await h.request('/api/bot-items/' + item.id); return details.status !== 'in-progress' ? details : null;});
    assert.deepEqual(saved.asks, []);
    const events = (await h.request(base + '/runtime-events')).items;
    assert(events.some(entry => entry.kind === 'interaction.auto_answered' && entry.payload.sources.includes('task:prompt')));
    const done = await until(async () => {const details = await h.request('/api/tasks/' + started.taskId + '/details'); return details.task.status === 'completed' && details;});
    assert(done.task.result.includes('中文公开输出'));

    // 第二轮：Bot 找不到依据，问题写进工作项并转 needs-you，owner 仍能在原路径看到。
    const second = await h.request('/api/bot-items', {botId: bot.id, title: 'ask 升级验收', description: '直接开始', doneMeans: '交回 owner'});
    const escalated = await h.request('/api/bots/' + bot.id + '/workers', {itemId: second.id, projectId: h.projectId, employeeId: employee.id});
    const escalatedRun = await until(async () => (await h.request('/api/tasks/' + escalated.taskId + '/details')).runs[0]?.id);
    const pending = await until(async () => {const items = await h.request('/api/runs/' + escalatedRun + '/interactions'); return items.find(entry => entry.state === 'pending' && !entry.reviewing);});
    const escalatedItem = await until(async () => {const details = await h.request('/api/bot-items/' + second.id); return details.status === 'needs-you' ? details : null;});
    assert.equal(escalatedItem.asks.length, 1);
    assert.equal(escalatedItem.asks[0].question, '请选择范围');
    assert.deepEqual(escalatedItem.asks[0].options, ['只读']);
    assert.equal(asked.length, 2);
    assert.equal(asked[1].evidence.some(entry => entry.source === 'task:prompt' && entry.text.includes('只读核对 README')), false);
    assert.equal((await h.request('/api/tasks/' + escalated.taskId + '/details')).task.status, 'running');
    await h.request('/api/runs/' + escalatedRun + '/interactions/' + pending.id + '/answer', {requestId: 'owner-scope-choice', expectedPermissionVersion: pending.permissionVersion, answer: {answers: {choice: {answers: ['只读']}}}});
  } finally {
    await h.close();
  }
});
