import {test} from 'node:test';
import assert from 'node:assert/strict';
import {publishGateCount, readGateCount, subscribeGateCount, resetGateCounts} from '../dist/web/decision-gate-store.js';

test('没有发布者时读数为 null，调用方可以回退', () => {
  resetGateCounts();
  assert.equal(readGateCount('p1'), null);
});

test('发布、更新与退场只影响自己的 token', () => {
  resetGateCounts();
  const panel = Symbol('panel');
  const sidebar = Symbol('sidebar');
  publishGateCount('p1', panel, 3);
  assert.equal(readGateCount('p1'), 3);
  publishGateCount('p1', sidebar, 5);
  // 多个发布者时读任意一个（它们看的是同一份来源）
  assert.ok([3, 5].includes(readGateCount('p1')));
  publishGateCount('p1', sidebar, null);
  assert.equal(readGateCount('p1'), 3, '退场后仍保留其它发布者');
  publishGateCount('p1', panel, null);
  assert.equal(readGateCount('p1'), null, '全部退场后回到 null');
});

test('项目之间互不影响，空项目 ID 被忽略', () => {
  resetGateCounts();
  const token = Symbol('panel');
  publishGateCount('p1', token, 2);
  publishGateCount('p2', token, 7);
  publishGateCount('', token, 9);
  assert.equal(readGateCount('p1'), 2);
  assert.equal(readGateCount('p2'), 7);
  assert.equal(readGateCount(''), null);
});

test('相同计数不重复通知订阅者，退订后不再收到', () => {
  resetGateCounts();
  const token = Symbol('panel');
  let calls = 0;
  const off = subscribeGateCount(() => { calls += 1; });
  publishGateCount('p1', token, 1);
  assert.equal(calls, 1);
  publishGateCount('p1', token, 1);
  assert.equal(calls, 1, '幂等发布不触发');
  publishGateCount('p1', token, 2);
  assert.equal(calls, 2);
  off();
  publishGateCount('p1', token, 3);
  assert.equal(calls, 2, '退订后不再通知');
});

test('单个订阅者抛错不影响其它订阅者', () => {
  resetGateCounts();
  const token = Symbol('panel');
  let good = 0;
  subscribeGateCount(() => { throw new Error('boom'); });
  subscribeGateCount(() => { good += 1; });
  publishGateCount('p1', token, 4);
  assert.equal(good, 1);
});
