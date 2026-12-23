import {test} from 'node:test';
import assert from 'node:assert/strict';
import {decisionGatesView, sortDecisionGates, timeAgo, foldGates, filterGates, matchGate} from '../dist/web/decision-gate-view.js';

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
  const rows = Array.from({length: 8}, (_, index) => gate({id: `r${index}`}));
  const html = decisionGatesView(view({attentionCount: 8, visible: rows.slice(0, 5), hidden: rows.slice(5), folds: 3}));
  assert.match(html, /class="decision-gates-count"[^>]*>8</);
  assert.match(html, /还有 3 条已折叠/);
  assert.match(html, /data-gate="r5"/);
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
  assert.match(html, /重试任务/);
  assert.match(html, /data-gate-value="retry"[^>]*>重试任务（retry） · 推荐</);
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

// ── 本轮新增：折叠保活 / 失败态 / 进行态 / 搜索 ──────────────────────

test('折叠时焦点行保活，审批超限时容量上浮，从不只隐藏一行', () => {
  const rows = Array.from({length: 9}, (_, index) => gate({id: `q${index}`, title: `问题 ${index}`}));
  const folded = foldGates(rows, {cap: 5});
  assert.equal(folded.visible.length, 5);
  assert.equal(folded.folds, 4);
  // 聚焦第 8 行（在折叠区里）也要可见
  const focused = foldGates(rows, {cap: 5, focusedKey: 'q8'});
  assert.ok(focused.visible.some(item => item.id === 'q8'));
  assert.equal(focused.folds, 3);
  // 只剩一行可折叠时不折叠
  const nearly = foldGates(rows.slice(0, 6), {cap: 5});
  assert.equal(nearly.folds, 0);
  assert.equal(nearly.visible.length, 6);
  // 审批多于上限时容量跟着涨
  const approvals = Array.from({length: 7}, (_, index) => gate({id: `a${index}`, kind: 'approval', title: `审批 ${index}`}));
  const dense = foldGates(approvals, {cap: 5});
  assert.equal(dense.folds, 0);
  assert.equal(dense.visible.length, 7);
});

test('刷新失败保留上次列表并给出重试，从未成功才整块错误', () => {
  const stale = decisionGatesView(view(), {stale: {at: new Date(Date.now() - 120_000).toISOString(), message: 'offline'}});
  assert.match(stale, /刷新失败/);
  assert.match(stale, /data-gate-retry/);
  assert.match(stale, /data-gate="g1"/, '旧列表仍渲染');
  const failed = decisionGatesView(view({visible: [], hidden: [], attentionCount: 0, total: 0}), {error: 'HTTP 500'});
  assert.match(failed, /读取失败/);
  assert.match(failed, /HTTP 500/);
  assert.match(failed, /data-gate-retry/);
});

test('回答进行态禁用按钮，失败只回显在那一行', () => {
  const rows = [gate({id: 'g1', title: '第一行'}), gate({id: 'g2', title: '第二行'})];
  const responding = decisionGatesView(view({visible: rows, attentionCount: 2}), {responding: 'g1'});
  assert.match(responding, /is-responding/);
  assert.match(responding, /处理中…/);
  assert.match(responding, /data-gate="g1"[\s\S]*?disabled|disabled[\s\S]*?data-gate="g1"/);
  const failed = decisionGatesView(view({visible: rows, attentionCount: 2}), {answerError: {id: 'g2', message: '网络中断'}});
  assert.match(failed, /role="alert">网络中断/);
  // 只有出错那行带错误，另一行不带
  const first = failed.split('data-gate="g2"')[0];
  assert.doesNotMatch(first, /网络中断/);
});

test('搜索按多词 AND 过滤，空结果区分无匹配与没有待办', () => {
  const rows = [
    gate({id: 'g1', title: '部署失败重试', source: 'run:recovery'}),
    gate({id: 'g2', title: '批准部署', kind: 'approval', source: 'task'}),
  ];
  assert.equal(matchGate(rows[0], '部署 重试'), true);
  assert.equal(matchGate(rows[0], '部署 批准'), false, 'AND 语义：任一不中即不匹配');
  assert.deepEqual(filterGates(rows, {kind: 'approval', query: ''}).map(item => item.id), ['g2']);
  assert.deepEqual(filterGates(rows, {kind: 'all', query: 'recovery'}).map(item => item.id), ['g1']);
  const noMatch = decisionGatesView(view({visible: rows, attentionCount: 2}), {filter: {kind: 'all', query: '不存在的词'}});
  assert.match(noMatch, /没有匹配当前筛选的决策/);
  assert.match(noMatch, /data-gate-clear/);
  const empty = decisionGatesView(view({visible: [], hidden: [], attentionCount: 0, total: 0}));
  assert.match(empty, /没有需要你处理的决策/);
});

test('有任务给入口，没有任务的行不可点并说明去哪看', () => {
  const withTask = decisionGatesView(view({visible: [gate({taskId: 'task-1'})]}));
  assert.match(withTask, /data-open-task="task-1"/);
  const without = decisionGatesView(view({visible: [gate({taskId: null})]}));
  assert.doesNotMatch(without, /data-open-task=/);
  assert.match(without, /在任务页查看/);
});

test('有筛选才重折，没筛选时沿用后端划分（避免把确认行折进去）', () => {
  const rows = Array.from({length: 9}, (_, index) => gate({id: `r${index}`}));
  // 后端已经算好 visible 5 / hidden 4：前端原样呈现
  const html = decisionGatesView(view({attentionCount: 9, visible: rows.slice(0, 5), hidden: rows.slice(5), folds: 4}));
  assert.match(html, /还有 4 条已折叠/);
  // 焦点落在折叠区时提到可见区，折叠数减一
  const focused = decisionGatesView(view({attentionCount: 9, visible: rows.slice(0, 5), hidden: rows.slice(5), folds: 4}), {focusedKey: 'r7'});
  assert.match(focused, /还有 3 条已折叠/);
});

test('行内草稿与面板提示会被渲染出来', () => {
  const html = decisionGatesView(view({visible: [gate({id: 'g1'})]}), {drafts: {g1: '先用方案 B'}, notice: '任务页还没准备好'});
  assert.match(html, /value="先用方案 B"/);
  assert.match(html, /role="status">任务页还没准备好/);
});
