import test from 'node:test';
import assert from 'node:assert/strict';
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { git } from '../src/projects/git.mjs';
import { startDeliveryFixture } from './delivery-fixture.mjs';

async function gitConfig(dir) {
  await git(dir, ['config', 'user.name', 'test']);
  await git(dir, ['config', 'user.email', 'test@example.org']);
}

test('工作台 Git 远程同步覆盖隔离 bare 仓、目标复核、首推、Fetch、仅快进 Pull、防强推与钩子/凭证保护', async t => {
  const h = await startDeliveryFixture({ startupMs: 30000, serverEnv: { APIX_OWNER_TOKEN_REQUIRED: '0' } });
  const bareDir = await mkdtemp(join(tmpdir(), 'apix-bare-remote-'));
  const peerDir = await mkdtemp(join(tmpdir(), 'apix-peer-clone-'));
  t.after(async () => {
    await h.close();
    await rm(bareDir, { recursive: true, force: true });
    await rm(peerDir, { recursive: true, force: true });
  });

  const base = `/api/projects/${h.projectId}/git`;
  const get = (path, expectedStatus = 200) => h.request(`${base}${path}`, undefined, expectedStatus);
  const post = (path, body, expectedStatus = 200) => h.request(`${base}${path}`, body, expectedStatus);

  // 1. 严格所有者鉴权
  assert.equal((await fetch(`${h.origin}${base}/sync`)).status, 401);
  assert.equal(
    (await fetch(`${h.origin}${base}/fetch`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ remote: 'origin', confirmed: true }),
    })).status,
    401,
  );

  // 2. 非仓库与父仓库隔离
  const nonRepo = await get('/sync');
  assert.equal(nonRepo.isRepo, false);
  assert.equal(nonRepo.reason, 'not_repo');

  await git(h.project, ['init', '-b', 'main']);
  await gitConfig(h.project);
  await writeFile(join(h.project, 'README.md'), 'init\n', 'utf8');
  await git(h.project, ['add', '-A']);
  await git(h.project, ['commit', '-m', 'init']);

  const subProject = await h.request('/api/projects', { name: '子目录', path: join(h.project, 'src') });
  const parentBlocked = await h.request(`/api/projects/${subProject.id}/git/sync`);
  assert.equal(parentBlocked.isRepo, false);
  assert.equal(parentBlocked.reason, 'parent_repo');

  // 3. 初始化隔离本地 bare 仓，并添加带敏感信息的假远端检验凭证脱敏
  await git(bareDir, ['init', '--bare', '-b', 'main']);
  await git(h.project, ['remote', 'add', 'origin', bareDir]);
  await git(h.project, ['remote', 'add', 'masked', 'https://alice:super-secret-token@example.invalid/org/repo.git?token=topsecret']);

  const initialSync = await get('/sync');
  assert.equal(initialSync.isRepo, true);
  assert.equal(initialSync.branch, 'main');
  assert.equal(initialSync.upstream, null);
  assert.equal(initialSync.defaultRemote, 'origin');
  const maskedEntry = initialSync.remotes.find(r => r.name === 'masked');
  assert.ok(maskedEntry);
  assert.equal(maskedEntry.fetchUrl.includes('super-secret-token'), false);
  assert.equal(maskedEntry.fetchUrl.includes('topsecret'), false);
  assert.equal(maskedEntry.targetFingerprint.includes('super-secret-token'), false);
  assert.equal(maskedEntry.targetFingerprint.includes('topsecret'), false);
  assert.match(maskedEntry.fetchUrl, /\*\*\*@example\.invalid/);
  await git(h.project, ['remote', 'remove', 'masked']);

  const originEntry = initialSync.remotes.find(r => r.name === 'origin');
  assert.ok(originEntry?.targetFingerprint);

  // 4. 服务端目标复核与危险参数拦截
  const validConfirm = {
    expectedProjectId: h.projectId,
    expectedBranch: initialSync.branch,
    expectedHead: initialSync.head,
    remote: 'origin',
    expectedRemote: 'origin',
    expectedUpstream: null,
    expectedTargetFingerprint: originEntry.targetFingerprint,
    confirmed: true,
  };
  await post('/push', { ...validConfirm, confirmed: false }, 400);
  await post('/push', { ...validConfirm, expectedProjectId: 'wrong-proj' }, 400);
  await post('/push', { ...validConfirm, expectedBranch: 'other-branch' }, 400);
  await post('/push', { ...validConfirm, expectedHead: '0000000000000000000000000000000000000000' }, 400);
  await post('/push', { ...validConfirm, expectedTargetFingerprint: '' }, 400);
  await post('/push', { ...validConfirm, expectedTargetFingerprint: 'sha256:bad' }, 400);
  await post('/push', { ...validConfirm, force: true }, 400);
  await post('/push', { ...validConfirm, tags: true }, 400);
  await post('/push', { ...validConfirm, followTags: true }, 400);
  await post('/push', { ...validConfirm, all: true }, 400);
  await post('/push', { ...validConfirm, mirror: true }, 400);
  await post('/push', { ...validConfirm, branches: ['main', 'other'] }, 400);
  await post('/fetch', { ...validConfirm, remote: 'https://example.invalid/evil.git' }, 400);
  await post('/fetch', { ...validConfirm, remote: '--upload-pack=evil' }, 400);
  await post('/fetch', { ...validConfirm, url: 'https://example.invalid/evil.git' }, 400);
  await post('/push', { ...validConfirm, refspec: '+refs/heads/main:refs/heads/main' }, 400);

  // 5. 首次推送（首推 -u）
  const afterFirstPush = await post('/push', validConfirm);
  assert.equal(afterFirstPush.firstPush, true);
  assert.equal(afterFirstPush.upstream?.ref, 'origin/main');
  assert.equal(afterFirstPush.ahead, 0);
  assert.equal(afterFirstPush.behind, 0);

  // 6. 普通 Push（ahead -> 0）且不附带标签
  await writeFile(join(h.project, 'local-1.txt'), 'v1\n', 'utf8');
  await git(h.project, ['add', 'local-1.txt']);
  await git(h.project, ['commit', '-m', 'local commit 1']);
  await git(h.project, ['config', 'push.followTags', 'true']);
  await git(h.project, ['tag', '-a', 'v1.0.0', '-m', 'annotated tag']);
  const aheadSync = await get('/sync');
  assert.equal(aheadSync.ahead, 1);
  assert.equal(aheadSync.behind, 0);

  const afterNormalPush = await post('/push', {
    expectedProjectId: h.projectId,
    expectedBranch: aheadSync.branch,
    expectedHead: aheadSync.head,
    remote: 'origin',
    expectedRemote: 'origin',
    expectedUpstream: aheadSync.upstream?.ref ?? null,
    expectedTargetFingerprint: aheadSync.remotes.find(r => r.name === 'origin')?.targetFingerprint,
    confirmed: true,
  });
  assert.equal(afterNormalPush.firstPush, false);
  assert.equal(afterNormalPush.ahead, 0);
  assert.equal((await git(bareDir, ['tag'])).trim(), '');

  // 7. 另一克隆向 bare 仓推送，不自动联网 -> GET /sync 仍为 0/0，显式 Fetch 后显示 behind=1
  await git(peerDir, ['clone', bareDir, '.']);
  await gitConfig(peerDir);
  await writeFile(join(peerDir, 'peer-1.txt'), 'from peer\n', 'utf8');
  await git(peerDir, ['add', 'peer-1.txt']);
  await git(peerDir, ['commit', '-m', 'peer commit 1']);
  await git(peerDir, ['push', 'origin', 'main']);

  const beforeFetch = await get('/sync');
  assert.equal(beforeFetch.ahead, 0);
  assert.equal(beforeFetch.behind, 0);

  const afterFetch = await post('/fetch', {
    expectedProjectId: h.projectId,
    expectedBranch: beforeFetch.branch,
    expectedHead: beforeFetch.head,
    remote: 'origin',
    expectedRemote: 'origin',
    expectedUpstream: beforeFetch.upstream?.ref ?? null,
    expectedTargetFingerprint: beforeFetch.remotes.find(r => r.name === 'origin')?.targetFingerprint,
    confirmed: true,
  });
  assert.equal(afterFetch.ahead, 0);
  assert.equal(afterFetch.behind, 1);

  // 8. 脏树拦截 Pull，清理后仅快进 Pull 成功
  await writeFile(join(h.project, 'dirty.tmp'), 'dirty\n', 'utf8');
  await post('/pull', {
    expectedProjectId: h.projectId,
    expectedBranch: afterFetch.branch,
    expectedHead: afterFetch.head,
    remote: 'origin',
    expectedRemote: 'origin',
    expectedUpstream: afterFetch.upstream?.ref ?? null,
    expectedTargetFingerprint: afterFetch.remotes.find(r => r.name === 'origin')?.targetFingerprint,
    confirmed: true,
  }, 400);
  await rm(join(h.project, 'dirty.tmp'), { force: true });

  const afterPull = await post('/pull', {
    expectedProjectId: h.projectId,
    expectedBranch: afterFetch.branch,
    expectedHead: afterFetch.head,
    remote: 'origin',
    expectedRemote: 'origin',
    expectedUpstream: afterFetch.upstream?.ref ?? null,
    expectedTargetFingerprint: afterFetch.remotes.find(r => r.name === 'origin')?.targetFingerprint,
    confirmed: true,
  });
  assert.equal(afterPull.ahead, 0);
  assert.equal(afterPull.behind, 0);
  assert.equal(existsSync(join(h.project, 'peer-1.txt')), true);

  // 8.5 远端同名但地址、pushurl、上游分支变化拦截 + 拒绝多推送目标与 mirror（用第二个本地 bare 仓实际证明未推送）
  const bareDir2 = await mkdtemp(join(tmpdir(), 'apix-bare2-remote-'));
  t.after(async () => {
    await rm(bareDir2, { recursive: true, force: true });
  });
  await git(bareDir2, ['init', '--bare', '-b', 'main']);
  await writeFile(join(h.project, 'retarget-check.txt'), 'not pushed\n', 'utf8');
  await git(h.project, ['add', 'retarget-check.txt']);
  await git(h.project, ['commit', '-m', 'retarget check']);

  // 8.5a 远端同名但 URL 被篡改为 bareDir2 -> 拦截且 bareDir2 无任何提交
  const beforeUrlChange = await get('/sync');
  const urlSnapFp = beforeUrlChange.remotes.find(r => r.name === 'origin')?.targetFingerprint;
  await git(h.project, ['remote', 'set-url', 'origin', bareDir2]);
  const urlChangedErr = await post('/push', {
    expectedProjectId: h.projectId,
    expectedBranch: beforeUrlChange.branch,
    expectedHead: beforeUrlChange.head,
    remote: 'origin',
    expectedRemote: 'origin',
    expectedUpstream: beforeUrlChange.upstream?.ref ?? null,
    expectedTargetFingerprint: urlSnapFp,
    confirmed: true,
  }, 400);
  assert.match(urlChangedErr.error ?? '', /发生变化|重新确认/);
  assert.equal((await git(bareDir2, ['show-ref']).catch(() => '')).trim(), '');
  await git(h.project, ['remote', 'set-url', 'origin', bareDir]);

  // 8.5b 远端同名但 pushurl 被修改为 bareDir2 -> 拦截且 bareDir2 无任何提交
  const beforePushUrlChange = await get('/sync');
  const pushUrlSnapFp = beforePushUrlChange.remotes.find(r => r.name === 'origin')?.targetFingerprint;
  await git(h.project, ['remote', 'set-url', '--push', 'origin', bareDir2]);
  const pushUrlChangedErr = await post('/push', {
    expectedProjectId: h.projectId,
    expectedBranch: beforePushUrlChange.branch,
    expectedHead: beforePushUrlChange.head,
    remote: 'origin',
    expectedRemote: 'origin',
    expectedUpstream: beforePushUrlChange.upstream?.ref ?? null,
    expectedTargetFingerprint: pushUrlSnapFp,
    confirmed: true,
  }, 400);
  assert.match(pushUrlChangedErr.error ?? '', /发生变化|重新确认/);
  assert.equal((await git(bareDir2, ['show-ref']).catch(() => '')).trim(), '');

  // 8.5c 多个推送目标（pushurl > 1）-> 拒绝推送且 bareDir2 无任何提交
  await git(h.project, ['remote', 'set-url', '--add', '--push', 'origin', bareDir]);
  const multiPushSync = await get('/sync');
  const multiOrigin = multiPushSync.remotes.find(r => r.name === 'origin');
  assert.equal(multiOrigin?.pushUrlCount, 2);
  const multiPushErr = await post('/push', {
    expectedProjectId: h.projectId,
    expectedBranch: multiPushSync.branch,
    expectedHead: multiPushSync.head,
    remote: 'origin',
    expectedRemote: 'origin',
    expectedUpstream: multiPushSync.upstream?.ref ?? null,
    expectedTargetFingerprint: multiOrigin?.targetFingerprint,
    confirmed: true,
  }, 400);
  assert.match(multiPushErr.error ?? '', /多个推送目标/);
  assert.equal((await git(bareDir2, ['show-ref']).catch(() => '')).trim(), '');
  await git(h.project, ['config', '--unset-all', 'remote.origin.pushurl']);

  // 8.5d mirror 配置 -> 拒绝推送
  await git(h.project, ['config', 'remote.origin.mirror', 'true']);
  const mirrorSync = await get('/sync');
  const mirrorOrigin = mirrorSync.remotes.find(r => r.name === 'origin');
  assert.equal(mirrorOrigin?.mirror, true);
  const mirrorErr = await post('/push', {
    expectedProjectId: h.projectId,
    expectedBranch: mirrorSync.branch,
    expectedHead: mirrorSync.head,
    remote: 'origin',
    expectedRemote: 'origin',
    expectedUpstream: mirrorSync.upstream?.ref ?? null,
    expectedTargetFingerprint: mirrorOrigin?.targetFingerprint,
    confirmed: true,
  }, 400);
  assert.match(mirrorErr.error ?? '', /mirror/);
  await git(h.project, ['config', '--unset-all', 'remote.origin.mirror']);

  // 8.5e 上游分支被改变 -> 拦截且 bareDir 未新增 other 分支
  const beforeUpChange = await get('/sync');
  const upSnapFp = beforeUpChange.remotes.find(r => r.name === 'origin')?.targetFingerprint;
  await git(h.project, ['config', 'branch.main.merge', 'refs/heads/other']);
  const upChangedErr = await post('/push', {
    expectedProjectId: h.projectId,
    expectedBranch: beforeUpChange.branch,
    expectedHead: beforeUpChange.head,
    remote: 'origin',
    expectedRemote: 'origin',
    expectedUpstream: beforeUpChange.upstream?.ref ?? null,
    expectedTargetFingerprint: upSnapFp,
    confirmed: true,
  }, 400);
  assert.match(upChangedErr.error ?? '', /上游分支已发生变化/);
  assert.equal((await git(bareDir, ['show-ref', 'refs/heads/other']).catch(() => '')).trim(), '');
  await git(h.project, ['config', 'branch.main.merge', 'refs/heads/main']);

  // 将 retarget-check 提交推送到 bareDir 以便后续分叉测试继续对齐
  const resync = await get('/sync');
  await post('/push', {
    expectedProjectId: h.projectId,
    expectedBranch: resync.branch,
    expectedHead: resync.head,
    remote: 'origin',
    expectedRemote: 'origin',
    expectedUpstream: resync.upstream?.ref ?? null,
    expectedTargetFingerprint: resync.remotes.find(r => r.name === 'origin')?.targetFingerprint,
    confirmed: true,
  });
  await git(peerDir, ['pull', '--ff-only', 'origin', 'main']);

  // 9. 分叉时仅快进 Pull 与普通 Push 均安全拒绝
  await writeFile(join(h.project, 'diverge-local.txt'), 'local\n', 'utf8');
  await git(h.project, ['add', 'diverge-local.txt']);
  await git(h.project, ['commit', '-m', 'local diverge']);

  await writeFile(join(peerDir, 'diverge-peer.txt'), 'peer\n', 'utf8');
  await git(peerDir, ['add', 'diverge-peer.txt']);
  await git(peerDir, ['commit', '-m', 'peer diverge']);
  await git(peerDir, ['push', 'origin', 'main']);

  const preDivFetch = await get('/sync');
  const divFetched = await post('/fetch', {
    expectedProjectId: h.projectId,
    expectedBranch: preDivFetch.branch,
    expectedHead: preDivFetch.head,
    remote: 'origin',
    expectedRemote: 'origin',
    expectedUpstream: preDivFetch.upstream?.ref ?? null,
    expectedTargetFingerprint: preDivFetch.remotes.find(r => r.name === 'origin')?.targetFingerprint,
    confirmed: true,
  });
  assert.equal(divFetched.ahead, 1);
  assert.equal(divFetched.behind, 1);

  const headBeforeDiv = divFetched.head;
  const divFp = divFetched.remotes.find(r => r.name === 'origin')?.targetFingerprint;
  const pullDivErr = await post('/pull', {
    expectedProjectId: h.projectId,
    expectedBranch: divFetched.branch,
    expectedHead: headBeforeDiv,
    remote: 'origin',
    expectedRemote: 'origin',
    expectedUpstream: divFetched.upstream?.ref ?? null,
    expectedTargetFingerprint: divFp,
    confirmed: true,
  }, 400);
  assert.match(pullDivErr.error ?? '', /分叉|fast-forward|快进/);
  assert.equal((await get('/sync')).head, headBeforeDiv);

  const pushDivErr = await post('/push', {
    expectedProjectId: h.projectId,
    expectedBranch: divFetched.branch,
    expectedHead: headBeforeDiv,
    remote: 'origin',
    expectedRemote: 'origin',
    expectedUpstream: divFetched.upstream?.ref ?? null,
    expectedTargetFingerprint: divFp,
    confirmed: true,
  }, 400);
  assert.match(pushDivErr.error ?? '', /拒绝|未拉取|Fetch/);

  // 10. 存在有效 pre-push 钩子时安全拒绝且不执行
  const hookMarker = join(h.project, 'push-hook.marker');
  const pushHookPath = join(h.project, '.git', 'hooks', 'pre-push');
  await writeFile(pushHookPath, `#!/bin/sh\ntouch "${hookMarker.replaceAll('\\', '/')}"\nexit 0\n`, 'utf8');
  await chmod(pushHookPath, 0o755);
  const hookErr = await post('/push', {
    expectedProjectId: h.projectId,
    expectedBranch: divFetched.branch,
    expectedHead: headBeforeDiv,
    remote: 'origin',
    expectedRemote: 'origin',
    expectedUpstream: divFetched.upstream?.ref ?? null,
    expectedTargetFingerprint: divFp,
    confirmed: true,
  }, 400);
  assert.match(hookErr.error ?? '', /钩子/);
  assert.equal(existsSync(hookMarker), false);
  await rm(pushHookPath, { force: true });

  // 11. 只读 / ask_approval 权限禁止远程写操作
  const perm = await h.request(`/api/permissions?projectId=${h.projectId}&subject=apix`);
  await h.request('/api/permissions', { projectId: h.projectId, subject: 'apix', mode: 'ask_approval', version: perm.version });
  const roSync = await get('/sync');
  assert.equal(roSync.canWrite, false);
  await post('/fetch', {
    expectedProjectId: h.projectId,
    expectedBranch: roSync.branch,
    expectedHead: roSync.head,
    remote: 'origin',
    expectedRemote: 'origin',
    expectedUpstream: roSync.upstream?.ref ?? null,
    expectedTargetFingerprint: roSync.remotes.find(r => r.name === 'origin')?.targetFingerprint,
    confirmed: true,
  }, 400);
});
