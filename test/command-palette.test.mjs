import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildPaletteActions,
  buildProjectItems,
  buildSessionItems,
  filterPaletteItems,
  groupPaletteItems,
  paletteEmptyMessage,
  truncateMiddlePath,
} from '../dist/web/command-palette.js';

const projects = [
  {id: 'p1', name: 'Alpha', path: 'E:/work/alpha'},
  {id: 'p2', name: 'Beta Service', path: 'E:/very/long/nested/directory/beta-service'},
];

const sessions = [
  {id: 's1', project_id: 'p1', kind: 'assistant', title: '核对导航', project: 'Alpha', agent: 'ApiX 主对话', status: 'idle', updated_at: '2026-12-22T01:00:00Z'},
  {id: 's2', project_id: 'p2', kind: 'workspace', title: '排查 <img src=x>', project: 'Beta Service', agent: '外部直聊 Codex CLI', status: 'awaiting_approval', updated_at: '2026-12-22T02:00:00Z'},
];

const statusLabel = s => ({idle: '等待消息', awaiting_approval: '待审批'})[s] ?? s;

test('command palette searches projects, sessions, and actions in one list', () => {
  const items = [
    ...buildProjectItems(projects, 'p1'),
    ...buildSessionItems(sessions, statusLabel),
    ...buildPaletteActions(),
  ];

  const allBeta = filterPaletteItems(items, {query: 'beta', scope: 'all'});
  assert.deepEqual(allBeta.map(i => i.type), ['project', 'session']);

  const projectsOnly = filterPaletteItems(items, {query: 'beta', scope: 'projects'});
  assert.equal(projectsOnly.length, 1);
  assert.equal(projectsOnly[0].type, 'project');

  const boardAction = filterPaletteItems(items, {query: '看板', scope: 'actions'});
  assert.ok(boardAction.some(i => i.id === 'view:B'));

  const reviewAction = filterPaletteItems(items, {query: 'git diff', scope: 'all'});
  assert.ok(reviewAction.some(i => i.id === 'view:C'));
});

test('command palette status filter narrows to matching sessions only', () => {
  const items = [
    ...buildProjectItems(projects, 'p1'),
    ...buildSessionItems(sessions, statusLabel),
    ...buildPaletteActions(),
  ];
  const filtered = filterPaletteItems(items, {query: '', scope: 'all', status: 'awaiting_approval'});
  assert.equal(filtered.length, 1);
  assert.equal(filtered[0].type, 'session');
  assert.equal(filtered[0].id, 'session:workspace:p2:s2');
});

test('command palette groups results in stable order with contiguous flat indices', () => {
  const items = [
    ...buildProjectItems(projects, 'p1'),
    ...buildSessionItems(sessions, statusLabel),
    ...buildPaletteActions().slice(0, 2),
  ];
  const groups = groupPaletteItems(items);
  assert.deepEqual(groups.map(g => g.type), ['project', 'session', 'action']);
  const indices = groups.flatMap(g => g.items.map(entry => entry.flatIndex));
  assert.deepEqual(indices, [0, 1, 2, 3, 4, 5]);
});

test('command palette ranks exact and prefix title matches first', () => {
  const items = [
    ...buildProjectItems([{id: 'a', name: 'My Board Helper'}, {id: 'b', name: 'Board'}], ''),
    ...buildPaletteActions(),
  ];
  const ranked = filterPaletteItems(items, {query: 'board', scope: 'all'});
  assert.equal(ranked[0].title, 'Board');
});

test('command palette exposes the IDE view (Alt+4) and workflow builder entries', () => {
  const actions = buildPaletteActions();
  const ide = actions.find(item => item.id === 'view:IDE');
  assert.ok(ide, '命令面板缺少 IDE 视图入口');
  assert.equal(ide.shortcut, 'Alt+4');
  assert.deepEqual(ide.action, {kind: 'view', view: 'IDE'});

  const flowBuilder = actions.find(item => item.id === 'page:flow-builder');
  assert.ok(flowBuilder, '命令面板缺少工作流编排入口');
  assert.deepEqual(flowBuilder.action, {kind: 'page', page: 'flow-builder'});

  const items = [
    ...buildProjectItems(projects, 'p1'),
    ...buildSessionItems(sessions, statusLabel),
    ...actions,
  ];
  assert.ok(filterPaletteItems(items, {query: 'IDE', scope: 'actions'}).some(item => item.id === 'view:IDE'));
  assert.ok(filterPaletteItems(items, {query: '工作流编排', scope: 'actions'}).some(item => item.id === 'page:flow-builder'));
});

test('command palette formats empty states and truncates long paths', () => {
  assert.match(paletteEmptyMessage('sessions', 'abc', ''), /没有匹配的会话/);
  assert.match(paletteEmptyMessage('projects', '', ''), /没有匹配的项目/);
  assert.match(paletteEmptyMessage('actions', 'xyz', ''), /没有匹配的视图或操作/);
  assert.match(paletteEmptyMessage('all', 'xyz', ''), /没有匹配的项目、会话或操作/);

  const longPath = 'C:\\Users\\1\\AppData\\Local\\Temp\\very-long-workspace-folder-name\\nested-directory\\beta-project';
  const truncated = truncateMiddlePath(longPath, 42);
  assert.equal(truncated.length, 42);
  assert.ok(truncated.includes('…'));
  assert.ok(truncated.endsWith('beta-project'));
  assert.equal(truncateMiddlePath('short/path', 42), 'short/path');
});
