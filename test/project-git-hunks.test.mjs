import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { git } from '../src/projects/git.mjs';
import { startDeliveryFixture } from './delivery-fixture.mjs';

async function gitConfig(dir) {
  await git(dir, ['config', 'user.name', 'test']);
  await git(dir, ['config', 'user.email', 'test@example.org']);
}

function makeBaseLines() {
  return Array.from({ length: 30 }, (_, i) => `line ${String(i + 1).padStart(2, '0')}`).join('\n') + '\n';
}

test('按 Git hunk 暂存、取消暂存、确认后撤销、过期拒绝、权限与安全降级', async t => {
  const h = await startDeliveryFixture({ startupMs: 30000, serverEnv: { APIX_OWNER_TOKEN_REQUIRED: '0' } });
  t.after(() => h.close());

  const base = `/api/projects/${h.projectId}/git`;
  const get = (path, expectedStatus = 200) => h.request(`${base}${path}`, undefined, expectedStatus);
  const post = (path, body, expectedStatus = 200) => h.request(`${base}${path}`, body, expectedStatus);

  // 初始化隔离测试仓库并提交包含两处独立修改空间的文件
  await git(h.project, ['init', '-b', 'main']);
  await gitConfig(h.project);

  const filePath = 'multi.txt';
  const fullFile = join(h.project, filePath);
  const baseText = makeBaseLines();
  await writeFile(fullFile, baseText, 'utf8');
  const initStatus = await get('/status');
  await post('/stage', { paths: [filePath] });
  await post('/commit', { message: '初始多行文件', expectedState: (await get('/status')).stateToken });
  assert.ok(initStatus.isRepo);

  // 两处相隔足够远的独立修改，确保 git diff 产生 2 个独立 hunk
  const twoEditLines = baseText.split('\n');
  twoEditLines[1] = 'line 02 EDIT_A';
  twoEditLines[25] = 'line 26 EDIT_B';
  await writeFile(fullFile, twoEditLines.join('\n'), 'utf8');

  const status1 = await get('/status');
  const diff1 = await get(`/diff?path=${encodeURIComponent(filePath)}&scope=unstaged`);
  assert.equal(diff1.binary, false);
  assert.equal(diff1.truncated, false);
  assert.equal(diff1.hunkInfo.actionable, true);
  assert.equal(diff1.hunkInfo.hunks.length, 2);
  const [hunkA, hunkB] = diff1.hunkInfo.hunks;
  assert.match(hunkA.rangeLabel, /原 L1–L5/);
  assert.match(hunkB.rangeLabel, /原 L23–L29/);

  // 1. 严格所有者认证拦截未授权 hunk 写入
  const unauth = await fetch(`${h.origin}${base}/hunk`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      projectId: h.projectId,
      path: filePath,
      scope: 'unstaged',
      action: 'stage',
      expectedState: status1.stateToken,
      expectedDiffHash: diff1.hunkInfo.diffHash,
      expectedHunkHash: hunkA.hunkHash,
    }),
  });
  assert.equal(unauth.status, 401);

  // 2. 拒绝任意补丁字段
  const patchRejected = await post('/hunk', {
    projectId: h.projectId,
    path: filePath,
    scope: 'unstaged',
    action: 'stage',
    patch: '@@ -1,1 +1,1 @@\n-x\n+y\n',
    expectedState: status1.stateToken,
    expectedDiffHash: diff1.hunkInfo.diffHash,
    expectedHunkHash: hunkA.hunkHash,
  }, 400);
  assert.match(patchRejected.error, /不接收任意补丁/);

  // 3. 拒绝跨项目 ID 伪造
  const wrongProject = await post('/hunk', {
    projectId: 'other-project-id',
    path: filePath,
    scope: 'unstaged',
    action: 'stage',
    expectedState: status1.stateToken,
    expectedDiffHash: diff1.hunkInfo.diffHash,
    expectedHunkHash: hunkA.hunkHash,
  }, 400);
  assert.match(wrongProject.error, /项目与当前请求不匹配/);

  // 4. 拒绝未确认的撤销操作
  const unconfirmedRevert = await post('/hunk', {
    projectId: h.projectId,
    path: filePath,
    scope: 'unstaged',
    action: 'revert',
    expectedState: status1.stateToken,
    expectedDiffHash: diff1.hunkInfo.diffHash,
    expectedHunkHash: hunkB.hunkHash,
  }, 400);
  assert.match(unconfirmedRevert.error, /明确确认/);

  // 5. 只暂存第 1 个块（EDIT_A），第 2 个块（EDIT_B）保持未暂存
  const stageRes = await post('/hunk', {
    projectId: h.projectId,
    path: filePath,
    scope: 'unstaged',
    action: 'stage',
    expectedState: status1.stateToken,
    expectedDiffHash: diff1.hunkInfo.diffHash,
    expectedHunkHash: hunkA.hunkHash,
  });
  assert.equal(stageRes.applied, true);
  assert.equal(stageRes.status.staged.some(f => f.path === filePath), true);
  assert.equal(stageRes.status.changes.some(f => f.path === filePath), true);

  const stagedAfterStage = await get(`/diff?path=${encodeURIComponent(filePath)}&scope=staged`);
  assert.match(stagedAfterStage.diff, /EDIT_A/);
  assert.doesNotMatch(stagedAfterStage.diff, /EDIT_B/);
  const unstagedAfterStage = await get(`/diff?path=${encodeURIComponent(filePath)}&scope=unstaged`);
  assert.doesNotMatch(unstagedAfterStage.diff, /EDIT_A/);
  assert.match(unstagedAfterStage.diff, /EDIT_B/);

  // 6. 过期状态 / 过期 diffHash / 伪造 hunkHash 均被拒绝
  const staleState = await post('/hunk', {
    projectId: h.projectId,
    path: filePath,
    scope: 'unstaged',
    action: 'stage',
    expectedState: status1.stateToken,
    expectedDiffHash: unstagedAfterStage.hunkInfo.diffHash,
    expectedHunkHash: unstagedAfterStage.hunkInfo.hunks[0].hunkHash,
  }, 400);
  assert.match(staleState.error, /仓库状态已变化/);

  const forgedHunk = await post('/hunk', {
    projectId: h.projectId,
    path: filePath,
    scope: 'staged',
    action: 'unstage',
    expectedState: stageRes.status.stateToken,
    expectedDiffHash: stagedAfterStage.hunkInfo.diffHash,
    expectedHunkHash: 'a'.repeat(64),
  }, 400);
  assert.match(forgedHunk.error, /目标代码块已变化/);

  // 7. 取消暂存第 1 个块（EDIT_A）
  const unstageRes = await post('/hunk', {
    projectId: h.projectId,
    path: filePath,
    scope: 'staged',
    action: 'unstage',
    expectedState: stageRes.status.stateToken,
    expectedDiffHash: stagedAfterStage.hunkInfo.diffHash,
    expectedHunkHash: stagedAfterStage.hunkInfo.hunks[0].hunkHash,
  });
  assert.equal(unstageRes.applied, true);
  assert.equal(unstageRes.status.staged.length, 0);
  assert.equal(unstageRes.status.changes.some(f => f.path === filePath), true);

  // 8. 外部修改导致 diffHash 过期，应拒绝撤销
  const diffBeforeExt = await get(`/diff?path=${encodeURIComponent(filePath)}&scope=unstaged`);
  const extLines = twoEditLines.slice();
  extLines[1] = 'line 02 EDIT_A_EXT';
  await writeFile(fullFile, extLines.join('\n'), 'utf8');
  const staleDiff = await post('/hunk', {
    projectId: h.projectId,
    path: filePath,
    scope: 'unstaged',
    action: 'revert',
    confirm: true,
    expectedState: unstageRes.status.stateToken,
    expectedDiffHash: diffBeforeExt.hunkInfo.diffHash,
    expectedHunkHash: diffBeforeExt.hunkInfo.hunks[1].hunkHash,
  }, 400);
  assert.match(staleDiff.error, /文件差异已过期/);

  // 9. 确认后撤销第 2 个块（EDIT_B），第 1 个块（EDIT_A_EXT）必须保留
  const diffFresh = await get(`/diff?path=${encodeURIComponent(filePath)}&scope=unstaged`);
  const revertRes = await post('/hunk', {
    projectId: h.projectId,
    path: filePath,
    scope: 'unstaged',
    action: 'revert',
    confirm: true,
    expectedState: (await get('/status')).stateToken,
    expectedDiffHash: diffFresh.hunkInfo.diffHash,
    expectedHunkHash: diffFresh.hunkInfo.hunks[1].hunkHash,
  });
  assert.equal(revertRes.applied, true);
  const finalContent = await readFile(fullFile, 'utf8');
  assert.match(finalContent, /EDIT_A_EXT/);
  assert.doesNotMatch(finalContent, /EDIT_B/);
  assert.match(finalContent, /line 26\r?\n/);

  // 10. 二进制文件与未跟踪文件安全降级
  await writeFile(join(h.project, 'untracked.txt'), 'hello\n', 'utf8');
  const untrackedDiff = await get('/diff?path=untracked.txt&scope=untracked');
  assert.equal(untrackedDiff.hunkInfo.actionable, false);
  assert.match(untrackedDiff.hunkInfo.disabledReason, /暂存或工作区更改/);

  await writeFile(join(h.project, 'img.bin'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01]));
  await post('/stage', { paths: ['img.bin'] });
  await post('/commit', { message: '添加二进制', expectedState: (await get('/status')).stateToken });
  await writeFile(join(h.project, 'img.bin'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x02]));
  const binDiff = await get('/diff?path=img.bin&scope=unstaged');
  assert.equal(binDiff.binary, true);
  assert.equal(binDiff.hunkInfo.actionable, false);
  assert.match(binDiff.hunkInfo.disabledReason, /二进制/);

  // 11. 截断差异安全降级
  const longBase = Array.from({ length: 1700 }, (_, i) => `row ${i + 1}`).join('\n') + '\n';
  await writeFile(join(h.project, 'big.txt'), longBase, 'utf8');
  await post('/stage', { paths: ['big.txt'] });
  await post('/commit', { message: '添加大文件', expectedState: (await get('/status')).stateToken });
  const longMod = Array.from({ length: 1700 }, (_, i) => `row ${i + 1} changed`).join('\n') + '\n';
  await writeFile(join(h.project, 'big.txt'), longMod, 'utf8');
  const bigDiff = await get('/diff?path=big.txt&scope=unstaged');
  assert.equal(bigDiff.truncated, true);
  assert.equal(bigDiff.hunkInfo.actionable, false);
  assert.match(bigDiff.hunkInfo.disabledReason, /截断/);

  // 12. 降级为 ask_approval / read_only 权限后拒绝按块写入
  const currentPerm = await h.request(`/api/permissions?projectId=${h.projectId}&subject=apix`);
  await h.request('/api/permissions', { projectId: h.projectId, subject: 'apix', mode: 'ask_approval', version: currentPerm.version });
  const askStatus = await get('/status');
  assert.equal(askStatus.canWrite, false);
  const freshMulti = await get(`/diff?path=${encodeURIComponent(filePath)}&scope=unstaged`);
  const askDenied = await post('/hunk', {
    projectId: h.projectId,
    path: filePath,
    scope: 'unstaged',
    action: 'stage',
    expectedState: askStatus.stateToken,
    expectedDiffHash: freshMulti.hunkInfo.diffHash,
    expectedHunkHash: freshMulti.hunkInfo.hunks[0].hunkHash,
  }, 400);
  assert.match(askDenied.error, /完全访问权限/);

  const afterAskPerm = await h.request(`/api/permissions?projectId=${h.projectId}&subject=apix`);
  await h.request('/api/permissions', { projectId: h.projectId, subject: 'apix', mode: 'read_only', version: afterAskPerm.version });
  const readOnlyStatus = await get('/status');
  assert.equal(readOnlyStatus.canWrite, false);
  const roDenied = await post('/hunk', {
    projectId: h.projectId,
    path: filePath,
    scope: 'unstaged',
    action: 'revert',
    confirm: true,
    expectedState: readOnlyStatus.stateToken,
    expectedDiffHash: freshMulti.hunkInfo.diffHash,
    expectedHunkHash: freshMulti.hunkInfo.hunks[0].hunkHash,
  }, 400);
  assert.match(roDenied.error, /完全访问权限/);
});
