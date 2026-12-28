import test from 'node:test';
import assert from 'node:assert/strict';
import {buildPaletteActions, filterPaletteItems} from '../dist/web/command-palette.js';

const actions = buildPaletteActions();
test('中文问句只返回已注册入口，保留精确标题优先级', () => {
  for (const [query, expected] of [
    ['我想开个新任务', 'action:start'], ['任务 做到哪了？', 'view:B'],
    ['在哪验收交付？', 'action:review'], ['这次改了哪些文件', 'view:C'],
    ['还有谁在等我处理', 'action:task-center'], ['这个月花了多少', 'action:activity'],
    ['在哪里换模型', 'page:settings'], ['怎么打开夜间模式', 'action:appearance'],
    ['协作进度', 'page:coordinator'], ['我想比较方案', 'action:arena'],
  ]) {
    const [item] = filterPaletteItems(actions, {query, scope: 'all'});
    assert.equal(item?.id, expected, query);
    assert.ok(actions.includes(item));
  }
});

test('意图检索遵守范围、状态筛选和验收确认边界', () => {
  const query = '帮我自动通过验收';
  assert.deepEqual(filterPaletteItems(actions, {query, scope: 'sessions'}), []);
  assert.deepEqual(filterPaletteItems(actions, {query, scope: 'all', status: 'idle'}), []);
  assert.deepEqual(filterPaletteItems(actions, {query, scope: 'actions'}).map(item => item.action), [
    {kind: 'click', selector: '.workspace-toolbar [data-task-path="review"]'},
  ]);
  assert.deepEqual(filterPaletteItems(actions, {query: '删除全部项目并推送', scope: 'actions'}), []);
});
