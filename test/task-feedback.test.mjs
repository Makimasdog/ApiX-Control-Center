import {test} from 'node:test';
import assert from 'node:assert/strict';
import {
  applyFeedbackSnapshot,
  clearReadFeedback,
  createEmptyFeedbackState,
  formatTelemetrySummary,
  markAllFeedbackRead,
  markFeedbackRead,
  notificationPermissionLabel,
  parseFeedbackState,
  serializeFeedbackState,
  truncateSummary,
  unreadFeedbackCount,
} from '../dist/web/task-feedback-model.js';

const baseSnapshot = {
  projects: [
    {id: 'proj-a', name: '项目 Alpha'},
    {id: 'proj-b', name: '项目 Beta'},
  ],
  tasks: [
    {id: 'task-hist-done', project_id: 'proj-a', status: 'completed', prompt: '历史已完成任务', updated_at: '2026-12-22T01:00:00Z'},
    {id: 'task-hist-fail', project_id: 'proj-b', status: 'failed', prompt: '历史失败任务', updated_at: '2026-12-22T01:05:00Z'},
    {id: 'task-pending', project_id: 'proj-b', status: 'awaiting_approval', prompt: '后台等待审批任务', updated_at: '2026-12-22T01:10:00Z'},
  ],
  runs: [
    {id: 'run-12345678', task_id: 'task-hist-fail', status: 'failed', pending_interactions: 0},
    {id: 'run-87654321', task_id: 'task-pending', status: 'running', pending_interactions: 1},
  ],
  approvals: [
    {id: 'appr-1', task_id: 'task-pending', action: 'run_command', status: 'pending', created_at: '2026-12-22T01:10:00Z'},
  ],
};

test('首次加载只建立基线不弹历史轰炸，但待审批/待确认可出现在收件箱', () => {
  const initial = applyFeedbackSnapshot(createEmptyFeedbackState(), baseSnapshot, false, '2026-12-22T02:00:00Z');
  assert.equal(initial.seeded, true);
  assert.equal(initial.added.length, 0);
  // 历史 completed / failed 不入收件箱骚扰，仅当前 pending approval / interaction 保留
  assert.ok(initial.next.items.some(item => item.dedupeKey === 'approval:appr-1'));
  assert.ok(initial.next.items.some(item => item.dedupeKey === 'interaction:run-87654321:1'));
  assert.ok(!initial.next.items.some(item => item.dedupeKey === 'task:task-hist-done:completed'));
  assert.ok(!initial.next.items.some(item => item.dedupeKey === 'task:task-hist-fail:failed'));
  // 相同快照再次到达也不会重复触发
  const repeated = applyFeedbackSnapshot(initial.next, baseSnapshot, true, '2026-12-22T02:01:00Z');
  assert.equal(repeated.added.length, 0);
});

test('跨项目新增完成、失败、待审批时触发去重提醒并正确归属项目与运行', () => {
  const seeded = applyFeedbackSnapshot(createEmptyFeedbackState(), baseSnapshot, false, '2026-12-22T02:00:00Z').next;
  const nextSnapshot = {
    ...baseSnapshot,
    tasks: [
      ...baseSnapshot.tasks,
      {id: 'task-bg-ok', project_id: 'proj-b', status: 'completed', prompt: '后台编译完成', employee_name: 'Builder', updated_at: '2026-12-22T02:05:00Z'},
      {id: 'task-cur-err', project_id: 'proj-a', status: 'failed', prompt: '当前项目测试失败', updated_at: '2026-12-22T02:06:00Z'},
    ],
    runs: [
      ...baseSnapshot.runs,
      {id: 'run-bg-ok-1111', task_id: 'task-bg-ok', status: 'completed', pending_interactions: 0},
    ],
  };

  const updated = applyFeedbackSnapshot(seeded, nextSnapshot, true, '2026-12-22T02:07:00Z');
  assert.equal(updated.added.length, 2);
  const bg = updated.added.find(item => item.taskId === 'task-bg-ok');
  assert.equal(bg.projectId, 'proj-b');
  assert.equal(bg.projectName, '项目 Beta');
  assert.equal(bg.runId, 'run-bg-ok-1111');
  assert.equal(bg.kind, 'completed');

  const cur = updated.added.find(item => item.taskId === 'task-cur-err');
  assert.equal(cur.projectId, 'proj-a');
  assert.equal(cur.kind, 'failed');

  // 重复快照不产生重复提醒
  const dup = applyFeedbackSnapshot(updated.next, nextSnapshot, true, '2026-12-22T02:08:00Z');
  assert.equal(dup.added.length, 0);
});

test('刷新持久化保留已见键、已读状态与隐私截断，损坏数据安全回退', () => {
  const longPrompt = '敏感长文本 '.repeat(20) + '\n第二行日志';
  const snapshot = {
    projects: [{id: 'p1', name: '隐私项目'}],
    tasks: [{id: 't1', project_id: 'p1', status: 'completed', prompt: longPrompt, updated_at: '2026-12-22T03:00:00Z'}],
    runs: [],
    approvals: [],
  };
  const seeded = applyFeedbackSnapshot(createEmptyFeedbackState(), {projects: snapshot.projects, tasks: [], runs: [], approvals: []}, false).next;
  const triggered = applyFeedbackSnapshot(seeded, snapshot, true).next;
  assert.ok(triggered.items[0].title.length <= 60);
  assert.ok(!triggered.items[0].title.includes('\n'));

  const readState = markFeedbackRead({...triggered, systemEnabled: true}, triggered.items[0].id);
  assert.equal(unreadFeedbackCount(readState), 0);

  const restored = parseFeedbackState(serializeFeedbackState(readState));
  assert.equal(restored.systemEnabled, true);
  assert.equal(restored.items.length, 1);
  assert.equal(restored.items[0].read, true);

  // 刷新后重新建基线再收到同一任务，不重复弹窗
  const afterReload = applyFeedbackSnapshot(restored, snapshot, false).next;
  const nextPoll = applyFeedbackSnapshot(afterReload, snapshot, true);
  assert.equal(nextPoll.added.length, 0);

  // 全部已读与清空已读
  const unreadAdded = applyFeedbackSnapshot(restored, {
    ...snapshot,
    tasks: [{id: 't2', project_id: 'p1', status: 'failed', prompt: '新失败任务'}],
  }, true).next;
  assert.equal(unreadFeedbackCount(unreadAdded), 1);
  const cleared = clearReadFeedback(unreadAdded);
  assert.equal(cleared.items.length, 1);
  assert.equal(unreadFeedbackCount(markAllFeedbackRead(cleared)), 0);

  // 损坏 JSON 安全回退
  assert.deepEqual(parseFeedbackState('{broken json'), createEmptyFeedbackState());
  assert.deepEqual(parseFeedbackState('{"version":99}'), createEmptyFeedbackState());
  assert.equal(truncateSummary('   多余   空白   ', 20), '多余 空白');
});

test('系统通知权限标签准确映射包括拒绝与不支持状态', () => {
  assert.equal(notificationPermissionLabel('default'), '未开启');
  assert.equal(notificationPermissionLabel('granted'), '已开启');
  assert.equal(notificationPermissionLabel('denied'), '已拒绝');
  assert.equal(notificationPermissionLabel('unsupported'), '浏览器不支持');
});

test('执行信息透明化严格区分估算、已报告与未知，不虚构零值或费用', () => {
  const empty = formatTelemetrySummary(null);
  assert.equal(empty.contextText, '上下文 未知');
  assert.equal(empty.tokensText, 'Token 未知');
  assert.equal(empty.costText, '费用 未知');
  assert.equal(empty.costIsEstimate, false);

  const reported = formatTelemetrySummary({
    usedTokens: 1200,
    windowTokens: 120000,
    usage: {
      cost: null,
      task: {
        calls: 2,
        incomplete: 0,
        inputTokens: 1500,
        outputTokens: 320,
        cachedInputTokens: 400,
        cost: null,
      },
    },
  });
  assert.equal(reported.contextText, '上下文 估算 1,200 / 120,000 (1%)');
  assert.equal(reported.contextPercent, 1);
  assert.equal(reported.tokensText, 'Token 输入 1,500 / 输出 320 · 缓存 400');
  assert.equal(reported.costText, '费用 未知');

  const partial = formatTelemetrySummary({
    usedTokens: 500,
    windowTokens: null,
    usage: {
      task: {
        calls: 2,
        incomplete: 1,
        inputTokens: 800,
        outputTokens: null,
        cachedInputTokens: null,
        cost: {amount: 0.0125, currency: 'USD', estimated: true},
      },
    },
  });
  assert.equal(partial.contextText, '上下文 估算 500 / 未知');
  assert.equal(partial.tokensText, 'Token 输入 800 / 输出 未知（部分缺失）');
  assert.equal(partial.costText, '费用 估算 $0.0125');
  assert.equal(partial.costIsEstimate, true);
});

test('团队接管中的失败任务提示单次执行未成功，而不是最终失败', () => {
  const baseline = {
    projects: [{id: 'p', name: '项目 P'}],
    tasks: [
      {id: 'team-task', project_id: 'p', status: 'running', prompt: '团队步骤', updated_at: '2026-12-29T00:58:00Z'},
      {id: 'plain-task', project_id: 'p', status: 'running', prompt: '普通任务', updated_at: '2026-12-29T00:58:00Z'},
    ],
    runs: [], approvals: [],
  };
  const seeded = applyFeedbackSnapshot(createEmptyFeedbackState(), baseline, false, '2026-12-29T00:59:00Z').next;
  const snapshot = {
    ...baseline,
    tasks: [
      {id: 'team-task', project_id: 'p', status: 'failed', prompt: '团队步骤', updated_at: '2026-12-29T01:00:00Z', team_managed: true, employee_name: 'Pi'},
      {id: 'plain-task', project_id: 'p', status: 'failed', prompt: '普通任务', updated_at: '2026-12-29T01:01:00Z'},
    ],
    runs: [{id: 'run-1', task_id: 'team-task', status: 'failed', pending_interactions: 0}],
  };
  const state = applyFeedbackSnapshot(seeded, snapshot, true, '2026-12-29T01:02:00Z');
  const team = state.next.items.find(item => item.taskId === 'team-task');
  const plain = state.next.items.find(item => item.taskId === 'plain-task');
  assert.match(team.summary, /单次执行未成功，团队正在处理或等你决定/);
  assert.doesNotMatch(team.summary, /执行失败/);
  assert.match(plain.summary, /执行失败/);
});
