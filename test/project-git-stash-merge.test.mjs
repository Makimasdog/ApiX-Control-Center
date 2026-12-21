import test from 'node:test';
import assert from 'node:assert/strict';
import { chmod, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { git } from '../src/projects/git.mjs';
import { startDeliveryFixture } from './delivery-fixture.mjs';

async function gitConfig(dir) {
  await git(dir, ['config', 'user.name', 'test']);
  await git(dir, ['config', 'user.email', 'test@example.org']);
  await git(dir, ['config', 'core.autocrlf', 'false']);
}

test('本地分支合并（快进/分叉）、三方冲突解决、防覆盖新编辑与储藏应用保留记录', async t => {
  const h = await startDeliveryFixture({ startupMs: 30000, serverEnv: { APIX_OWNER_TOKEN_REQUIRED: '0' } });
  t.after(() => h.close());

  const base = `/api/projects/${h.projectId}/git`;
  const get = (path, expectedStatus = 200) => h.request(`${base}${path}`, undefined, expectedStatus);
  const post = (path, body, expectedStatus = 200) => h.request(`${base}${path}`, body, expectedStatus);

  // 1. 未授权请求拦截
  const unauthMerge = await fetch(`${h.origin}${base}/merge`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ branch: 'feat/a', confirm: true }),
  });
  assert.equal(unauthMerge.status, 401);

  // 初始化仓库与基线提交
  await git(h.project, ['init', '-b', 'main']);
  await gitConfig(h.project);
  await writeFile(join(h.project, 'shared.txt'), 'line1\nline2\n', 'utf8');
  await writeFile(join(h.project, 'other.txt'), 'base\n', 'utf8');
  await git(h.project, ['add', '--', '.']);
  await git(h.project, ['commit', '-m', '初始基线']);

  // 2. 储藏：保存（含未跟踪文件）、列出、脏树拒绝应用、干净树应用并保留记录
  await writeFile(join(h.project, 'shared.txt'), 'line1\nstashed-edit\n', 'utf8');
  await writeFile(join(h.project, 'untracked-stash.txt'), 'untracked content\n', 'utf8');
  const dirtyForStash = await get('/status');

  // 陈旧 stateToken 拒绝储藏
  await post('/stash/save', { message: 'bad', expectedState: 'stale-000' }, 400);

  const savedStash = await post('/stash/save', {
    message: '保存我的修改',
    includeUntracked: true,
    expectedState: dirtyForStash.stateToken,
  });
  assert.equal(savedStash.saved, true);
  assert.equal(savedStash.status.dirty, false, JSON.stringify({ staged: savedStash.status.staged, changes: savedStash.status.changes, untracked: savedStash.status.untracked }));
  assert.equal(savedStash.status.stashes.length, 1);
  assert.match(savedStash.status.stashes[0].message, /保存我的修改/);

  const stashList = await get('/stashes');
  assert.equal(stashList.stashes.length, 1);
  assert.equal(stashList.stashes[0].ref, 'stash@{0}');
  const firstStashHash = stashList.stashes[0].hash;

  // 脏树状态下拒绝应用储藏，保护未提交文件
  await writeFile(join(h.project, 'uncommitted.txt'), 'do not lose me\n', 'utf8');
  const dirtyBeforeApply = await get('/status');
  await post('/stash/apply', { ref: 'stash@{0}', expectedHash: firstStashHash, expectedState: dirtyBeforeApply.stateToken }, 400);
  assert.equal(await readFile(join(h.project, 'uncommitted.txt'), 'utf8'), 'do not lose me\n');
  await rm(join(h.project, 'uncommitted.txt'));

  // 缺少或错误 OID 时拒绝应用储藏
  const cleanBeforeApply = await get('/status');
  await post('/stash/apply', { ref: 'stash@{0}', expectedState: cleanBeforeApply.stateToken }, 400);
  await post('/stash/apply', { ref: 'stash@{0}', expectedHash: '0'.repeat(40), expectedState: cleanBeforeApply.stateToken }, 400);

  // stash 序号漂移测试：外部新压入一条储藏导致原 stash@{0} 漂移为 stash@{1}
  await writeFile(join(h.project, 'shared.txt'), 'line1\nsecond-stashed-edit\n', 'utf8');
  await git(h.project, ['stash', 'push', '-m', '外部新增储藏']);
  const afterDriftStatus = await get('/status');
  assert.equal(afterDriftStatus.stashes.length, 2);
  assert.equal(afterDriftStatus.stashes[1].hash, firstStashHash);
  // 用旧序号 stash@{0} + 旧 OID 必须被拒绝
  await post('/stash/apply', { ref: 'stash@{0}', expectedHash: firstStashHash, expectedState: afterDriftStatus.stateToken }, 400);
  assert.equal(await readFile(join(h.project, 'shared.txt'), 'utf8'), 'line1\nline2\n');

  // 使用刷新后的新序号 stash@{1} + 绑定的 OID 精确应用第一条储藏，且两条储藏记录均保留
  const applied = await post('/stash/apply', { ref: 'stash@{1}', expectedHash: firstStashHash, expectedState: afterDriftStatus.stateToken });
  assert.equal(applied.applied, true);
  assert.equal(applied.preserved, true);
  assert.equal(applied.status.stashes.length, 2);
  assert.equal(await readFile(join(h.project, 'shared.txt'), 'utf8'), 'line1\nstashed-edit\n');
  assert.equal(await readFile(join(h.project, 'untracked-stash.txt'), 'utf8'), 'untracked content\n');

  // 定点恢复夹具自建文件内容并移除自建未跟踪文件，不使用 git checkout 丢弃变更
  await writeFile(join(h.project, 'shared.txt'), 'line1\nline2\n', 'utf8');
  await rm(join(h.project, 'untracked-stash.txt'));

  // 3. 快进合并与明确确认/脏树/钩子检查
  await git(h.project, ['switch', '-c', 'feat/ff']);
  await writeFile(join(h.project, 'ff.txt'), 'fast forward\n', 'utf8');
  await git(h.project, ['add', 'ff.txt']);
  await git(h.project, ['commit', '-m', 'ff commit']);
  await git(h.project, ['switch', 'main']);

  const branchOid = status => status.branches.find(b => b.name === 'feat/ff')?.oid;

  // 脏树拒绝合并
  await writeFile(join(h.project, 'temp-dirty.txt'), 'dirty\n', 'utf8');
  const dirtyStatus = await get('/status');
  await post('/merge', { branch: 'feat/ff', confirm: true, expectedState: dirtyStatus.stateToken, expectedTargetHead: branchOid(dirtyStatus) }, 400);
  await rm(join(h.project, 'temp-dirty.txt'));

  const cleanStatus = await get('/status');
  const ffTargetOid = branchOid(cleanStatus);
  // 缺少 confirm: true 拒绝合并
  await post('/merge', { branch: 'feat/ff', confirm: false, expectedState: cleanStatus.stateToken, expectedTargetHead: ffTargetOid }, 400);
  // 陈旧 stateToken 拒绝合并
  await post('/merge', { branch: 'feat/ff', confirm: true, expectedState: 'stale-state', expectedTargetHead: ffTargetOid }, 400);
  // 缺少或错误 expectedTargetHead 拒绝合并
  await post('/merge', { branch: 'feat/ff', confirm: true, expectedState: cleanStatus.stateToken }, 400);
  await post('/merge', { branch: 'feat/ff', confirm: true, expectedState: cleanStatus.stateToken, expectedTargetHead: '0'.repeat(40) }, 400);

  // 存在提交钩子时拒绝合并
  const hookMarker = join(h.project, 'merge-hook.marker');
  const hookPath = join(h.project, '.git', 'hooks', 'pre-commit');
  await writeFile(hookPath, `#!/bin/sh\ntouch "${hookMarker.replaceAll('\\', '/')}"\nexit 0\n`, 'utf8');
  await chmod(hookPath, 0o755);
  await post('/merge', { branch: 'feat/ff', confirm: true, expectedState: cleanStatus.stateToken, expectedTargetHead: ffTargetOid }, 400);
  assert.equal(existsSync(hookMarker), false);
  await rm(hookPath, { force: true });

  // 同名分支变化后，即使 stateToken 未变也必须拒绝用旧 OID 合并
  await git(h.project, ['switch', 'feat/ff']);
  await writeFile(join(h.project, 'ff-extra.txt'), 'moved head\n', 'utf8');
  await git(h.project, ['add', 'ff-extra.txt']);
  await git(h.project, ['commit', '-m', 'ff moved commit']);
  await git(h.project, ['switch', 'main']);
  await post('/merge', { branch: 'feat/ff', confirm: true, expectedState: cleanStatus.stateToken, expectedTargetHead: ffTargetOid }, 400);
  assert.equal(existsSync(join(h.project, 'ff-extra.txt')), false);

  // 刷新拿到新 OID 后执行快进合并
  const refreshedForFf = await get('/status');
  const ffResult = await post('/merge', {
    branch: 'feat/ff',
    confirm: true,
    expectedState: refreshedForFf.stateToken,
    expectedTargetHead: refreshedForFf.branches.find(b => b.name === 'feat/ff')?.oid,
  });
  assert.equal(ffResult.merged, true);
  assert.equal(ffResult.fastForward, true);
  assert.equal(ffResult.conflicted, false);
  assert.equal(existsSync(join(h.project, 'ff.txt')), true);
  assert.equal(existsSync(join(h.project, 'ff-extra.txt')), true);

  // 4. 分叉无冲突合并
  await git(h.project, ['switch', '-c', 'feat/diverged-clean']);
  await writeFile(join(h.project, 'other.txt'), 'branch side\n', 'utf8');
  await git(h.project, ['add', 'other.txt']);
  await git(h.project, ['commit', '-m', 'branch other']);
  await git(h.project, ['switch', 'main']);
  await writeFile(join(h.project, 'main-only.txt'), 'main side\n', 'utf8');
  await git(h.project, ['add', 'main-only.txt']);
  await git(h.project, ['commit', '-m', 'main only']);

  const beforeDivMerge = await get('/status');
  const divResult = await post('/merge', {
    branch: 'feat/diverged-clean',
    confirm: true,
    expectedState: beforeDivMerge.stateToken,
    expectedTargetHead: beforeDivMerge.branches.find(b => b.name === 'feat/diverged-clean')?.oid,
  });
  assert.equal(divResult.merged, true);
  assert.equal(divResult.fastForward, false);
  assert.equal(divResult.conflicted, false);

  // 5. 分叉冲突合并、三方内容、防覆盖新编辑、解决与完成合并
  await git(h.project, ['switch', '-c', 'feat/conflict']);
  await writeFile(join(h.project, 'shared.txt'), 'line1\nfrom-theirs\n', 'utf8');
  await git(h.project, ['add', 'shared.txt']);
  await git(h.project, ['commit', '-m', 'theirs change']);
  await git(h.project, ['switch', 'main']);
  await writeFile(join(h.project, 'shared.txt'), 'line1\nfrom-ours\n', 'utf8');
  await git(h.project, ['add', 'shared.txt']);
  await git(h.project, ['commit', '-m', 'ours change']);

  const beforeConflictMerge = await get('/status');
  const conflictMerge = await post('/merge', {
    branch: 'feat/conflict',
    confirm: true,
    expectedState: beforeConflictMerge.stateToken,
    expectedTargetHead: beforeConflictMerge.branches.find(b => b.name === 'feat/conflict')?.oid,
  });
  assert.equal(conflictMerge.merged, false);
  assert.equal(conflictMerge.conflicted, true);
  assert.equal(conflictMerge.status.merging, true);
  assert.equal(conflictMerge.status.conflicts.some(c => c.path === 'shared.txt'), true);

  // 路径越界拒绝
  await get('/conflict?path=.git/config', 400);
  await get('/conflict?path=../outside.txt', 400);

  const conflictData = await get('/conflict?path=shared.txt');
  assert.equal(conflictData.base.exists, true);
  assert.equal(conflictData.base.content, 'line1\nline2\n');
  assert.equal(conflictData.ours.content, 'line1\nfrom-ours\n');
  assert.equal(conflictData.theirs.content, 'line1\nfrom-theirs\n');
  assert.match(conflictData.workingContent, /<<<<<<</);

  // 仍含冲突标记时禁止标记已解决
  await post('/conflict/resolve', {
    path: 'shared.txt',
    content: conflictData.workingContent,
    expectedWorkingHash: conflictData.workingHash,
    markResolved: true,
  }, 400);

  // 外部修改文件后，旧 workingHash 必须被拒绝，防止覆盖新编辑
  await writeFile(join(h.project, 'shared.txt'), 'external-newer-edit\n', 'utf8');
  await post('/conflict/resolve', {
    path: 'shared.txt',
    content: 'line1\nfrom-theirs\n',
    expectedWorkingHash: conflictData.workingHash,
    markResolved: true,
  }, 400);
  assert.equal(await readFile(join(h.project, 'shared.txt'), 'utf8'), 'external-newer-edit\n');

  // 重新读取最新 workingHash，先仅保存再标记已解决
  const refreshedConflict = await get('/conflict?path=shared.txt');
  const savedOnly = await post('/conflict/resolve', {
    path: 'shared.txt',
    content: 'line1\nboth-resolved\n',
    expectedWorkingHash: refreshedConflict.workingHash,
    markResolved: false,
  });
  assert.equal(savedOnly.markedResolved, false);
  assert.equal(savedOnly.status.conflicts.length, 1);

  const resolved = await post('/conflict/resolve', {
    path: 'shared.txt',
    content: 'line1\nboth-resolved\n',
    expectedWorkingHash: savedOnly.workingHash,
    markResolved: true,
  });
  assert.equal(resolved.markedResolved, true);
  assert.equal(resolved.status.conflicts.length, 0);
  assert.equal(resolved.status.merging, true);

  // 完成合并（验证陈旧 stateToken 拒绝与正常完成）
  await post('/merge/continue', { message: '完成合并', expectedState: 'stale-state' }, 400);
  const completed = await post('/merge/continue', { message: '完成冲突合并', expectedState: resolved.status.stateToken });
  assert.equal(completed.completed, true);
  assert.equal(completed.status.merging, false);
  assert.equal(completed.status.dirty, false);

  // 6. 权限降级为 read_only 后拒绝所有写入，保留只读查询
  const perm = await h.request(`/api/permissions?projectId=${h.projectId}&subject=apix`);
  await h.request('/api/permissions', { projectId: h.projectId, subject: 'apix', mode: 'read_only', version: perm.version });
  await get('/stashes');
  await post('/stash/apply', { ref: 'stash@{0}', expectedHash: afterDriftStatus.stashes[0].hash, expectedState: completed.status.stateToken }, 400);
  await post('/merge', {
    branch: 'feat/ff',
    confirm: true,
    expectedState: completed.status.stateToken,
    expectedTargetHead: completed.status.branches.find(b => b.name === 'feat/ff')?.oid,
  }, 400);
  await mkdir(join(h.project, 'tmp-ok'), { recursive: true });
});
