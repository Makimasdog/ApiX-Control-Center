import {test} from 'node:test';
import assert from 'node:assert/strict';
import {decisionGatesView, sortDecisionGates, timeAgo} from '../dist/web/decision-gate-view.js';

const gate = (overrides = {}) => ({
  id: 'g1', kind: 'question', source: 'test', title: '问题', body: {}, options: [], recommend: null,
  taskId: null, state: 'open', attempts: 1, answer: null, answeredBy: null, givenUp: false,
  version: 1, createdAt: '2026-12-02T00:00:00.000Z', decidedAt: null, ...overrides,
});
const view = (overrides = {}) => ({attentionCount: 1, total: 1, visible: [gate()], hidden: [], folds: 0, policy: {tell: 'needed', foldCap: 5}, ...overrides});

test('审批类恒排最前，同类按创建时间升序', () => {
  const late = gate({id: 'approval-late', kind: 'approval', createdAt: '2026-12-02T09:00:00.000Z'});
  const early = gate({id: 'question-early', kind: 'question', createdAt: '2026-12-02T01:00:00.000Z'});
  const older = gate({id: 'question-older', kind: 'question', createdAt: '2026-12-02T00:30:00.000Z'});
  assert.deepEqual(sortDecisionGates([late, early, older]).map(item => item.id), ['approval-late', 'question-older', 'question-early']);
});

test('计数徽标与折叠摘要按投影值渲染', () => {
  const html = decisionGatesView(view({attentionCount: 7, folds: 2, hidden: [gate({id: 'h1'}), gate({id: 'h2'})]}));
  assert.match(html, /class="decision-gates-count"[^>]*>7</);
  assert.match(html, /还有 2 条已折叠/);
  assert.match(html, /data-gate="h1"/);
});

test('零待办时给出空态，不渲染徽标', () => {
  const html = decisionGatesView(view({attentionCount: 0, total: 0, visible: [], hidden: [], folds: 0}));
  assert.match(html, /没有需要你处理的决策/);
  assert.doesNotMatch(html, /decision-gates-count/);
});

test('标题与选项一律转义，不能把模型文本当标记渲染', () => {
  const html = decisionGatesView(view({visible: [gate({title: '<img src=x onerror=alert(1)>', options: ['<script>bad</script>']})]}));
  assert.doesNotMatch(html, /<img/);
  assert.doesNotMatch(html, /<script>/);
  assert.match(html, /&lt;img/);
  assert.match(html, /&lt;script/);
});

test('推荐选项带标记，已停止提醒的门显示说明', () => {
  const html = decisionGatesView(view({visible: [gate({options: ['retry', 'abandon'], recommend: 'retry', givenUp: true, attempts: 9})]}));
  assert.match(html, /retry · 推荐/);
  assert.match(html, /已停止提醒/);
});

test('timeAgo 在边界上给出可读时间', () => {
  const now = Date.parse('2026-12-02T12:00:00.000Z');
  assert.equal(timeAgo('2026-12-02T11:59:40.000Z', now), '刚刚');
  assert.equal(timeAgo('2026-12-02T11:30:00.000Z', now), '30 分钟前');
  assert.equal(timeAgo('2026-12-02T09:00:00.000Z', now), '3 小时前');
  assert.equal(timeAgo('2026-11-30T12:00:00.000Z', now), '2 天前');
});

test('已回答的门显示答案与确认按钮，不再渲染回答表单', () => {
  const html = decisionGatesView(view({visible: [gate({state: 'answered', answer: 'allow', answeredBy: 'person'})]}));
  assert.match(html, /已回答：allow/);
  assert.doesNotMatch(html, /data-gate-free/);
  assert.match(html, /确认并收起/);
});
