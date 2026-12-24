import {test} from 'node:test';
import assert from 'node:assert/strict';
import {closeSync, ftruncateSync, openSync, readFileSync, writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {codingFixture, action, finish} from './coding-harness.mjs';

const content = '请你阅读这个项目的agent.md文件，并向我讲清楚约束';
const read = action('read_file', {path:'Agent.md'});
function exceedScanLimit(root) {
  const fd = openSync(join(root, 'large.bin'), 'w');
  try { ftruncateSync(fd, 256 * 1024 * 1024 + 1); } finally { closeSync(fd); }
}

for (const large of [false, true]) test(`阅读项目约束直接回复，扫描超限=${large}`, () => codingFixture(async h => {
  if (large) exceedScanLimit(h.root);
  writeFileSync(join(h.root, 'Agent.md'), '提交前运行单元测试');
  h.queue(action('list_files', {path:'.'}), read, (_h, prompt) => ({...finish, message:prompt.includes('提交前运行单元测试') ? '约束是提交前运行单元测试' : '未读到'}));
  await h.service.message(h.id, {content});
  const s = await h.idle();
  assert(h.result('list_files'));
  assert.equal(h.result('read_file').content, '提交前运行单元测试');
  assert.equal(s.status, 'completed');
  assert.equal(s.events.at(-1).body.content, '约束是提交前运行单元测试');
  assert.equal(s.completionReview, null);
  assert.equal(s.review.latestDelivery, null);
  assert.deepEqual(s.events.filter(e => /^(task_baseline$|task_baseline_limited|review_snapshot|delivery_|completion_)/.test(e.kind)).map(e => e.kind), []);
}));

test('咨询如何运行项目与实际要求运行分开处理', () => codingFixture(async h => {
  exceedScanLimit(h.root);
  writeFileSync(join(h.root, 'README.md'), '启动方式为本地启动器');
  for (const question of ['阅读 README.md，解释怎么运行项目', '请阅读 README.md 并告诉我如何安装和部署', 'Read README.md and explain how to run the project']) {
    h.queue(action('read_file', {path:'README.md'}), {...finish, message:'使用本地启动器'});
    await h.service.message(h.id, {content:question});
    const state = await h.idle();
    assert.equal(state.status, 'completed', question);
    assert.equal(state.events.at(-1).body.content, '使用本地启动器');
    assert(!state.events.some(e => ['task_baseline_required', 'task_baseline_limited', 'review_snapshot'].includes(e.kind)));
  }
  h.queue(finish);
  await h.service.message(h.id, {content:'阅读 README.md，说明怎么运行项目，再运行测试'});
  const state = await h.idle();
  assert.equal(state.status, 'attention');
  assert(state.events.some(e => e.kind === 'task_baseline_limited'));
}));

test('旧版超限误拦的文件阅读可在原会话重答', () => codingFixture(async h => {
  exceedScanLimit(h.root);
  writeFileSync(join(h.root, 'Agent.md'), 'original');
  h.queue(action('list_files'), read, finish);
  await h.service.message(h.id, {content:'请执行检查'});
  assert.equal((await h.idle()).status, 'attention');
  h.db.prepare("UPDATE assistant_events SET body=json_set(body,'$.content',?) WHERE kind='message'").run(content);
  h.db.prepare("UPDATE assistant_events SET body=json_set(body,'$.description',?) WHERE kind='task_started'").run(content);
  h.restart();
  assert.equal((await h.idle()).chatRecoveryAvailable, true);
  h.queue(read, {...finish, message:'已读到 original'});
  await h.service.message(h.id, {content:'只读文件，不要修改，重新回答'});
  const s = await h.idle();
  assert.equal(s.status, 'completed');
  assert.equal(s.events.at(-1).body.content, '已读到 original');
  assert.equal(s.acceptanceStatus, 'not_accepted');
}));

const write = action('write_file', {path:'Agent.md', content:'changed'});
for (const effect of [write, action('run_command', {executable:'node', args:['--version']}), action('run_check', {checkId:'unit'})]) {
  test(`读取后转 ${effect.tool}，基线超限时不得执行`, () => codingFixture(async h => {
    exceedScanLimit(h.root);
    writeFileSync(join(h.root, 'Agent.md'), 'original');
    h.queue(read, effect, finish);
    await h.service.message(h.id, {content});
    const s = await h.idle();
    assert.equal(h.result('read_file').content, 'original');
    assert.equal(s.status, 'attention');
    assert.equal(s.acceptanceStatus, 'not_accepted');
    assert.match(s.completionReview, /256 MiB/);
    assert.match(s.events.at(-1).body.content, /未执行/);
    assert.deepEqual(s.events.filter(e => e.kind==='tool_started').map(e => e.body.tool), ['read_file']);
    assert.equal(readFileSync(join(h.root, 'Agent.md'), 'utf8'), 'original');
  }));
}

test('读取转写须批准，基线先于写入，缺证据时保留失败详情', () => codingFixture(async h => {
  h.policy({mode:'ask_approval', version:2});
  writeFileSync(join(h.root, 'Agent.md'), 'original');
  h.queue(read, write);
  await h.service.message(h.id, {content});
  const pending = await h.idle();
  assert.equal(pending.pending.tool, 'write_file');
  assert.equal(readFileSync(join(h.root, 'Agent.md'), 'utf8'), 'original');
  const s = await h.approve(finish);
  const baseline = s.events.find(e => e.kind==='task_baseline');
  const tools = s.events.filter(e => e.kind==='tool_started');
  assert(tools[0].id < baseline.id && baseline.id < tools[1].id);
  assert.equal(readFileSync(join(h.root, 'Agent.md'), 'utf8'), 'changed');
  assert.equal(s.status, 'attention');
  assert.equal(s.needs_verification, 1);
  assert.equal(s.acceptanceStatus, 'not_accepted');
  assert.match(s.completionReview, /证据/);
  assert.match(s.events.at(-1).body.content, /无法确认修改/);
  assert.doesNotMatch(s.events.at(-1).body.content, /基线|契约|可信|已完成/);
}));
