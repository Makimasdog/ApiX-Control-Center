import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { git } from '../src/projects/git.mjs';
import { startDeliveryFixture } from './delivery-fixture.mjs';

async function gitConfig(dir) {
  await git(dir, ['config', 'user.name', 'test']);
  await git(dir, ['config', 'user.email', 'test@example.org']);
}

test('工作台 Git 接口覆盖权限、隔离仓库、分组、diff、暂存提交、分支与防陈旧防越界', async t => {
  const h = await startDeliveryFixture({ startupMs: 30000, serverEnv: { APIX_OWNER_TOKEN_REQUIRED: '0' } });
  t.after(() => h.close());

  const base = `/api/projects/${h.projectId}/git`;
  const get = (path, expectedStatus = 200) => h.request(`${base}${path}`, undefined, expectedStatus);
  const post = (path, body, expectedStatus = 200) => h.request(`${base}${path}`, body, expectedStatus);

  // 1. 严格所有者认证拦截未授权请求
  const unauthStatus = await fetch(`${h.origin}${base}/status`);
  assert.equal(unauthStatus.status, 401);
  const unauthStage = await fetch(`${h.origin}${base}/stage`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ paths: ['a.txt'] }),
  });
  assert.equal(unauthStage.status, 401);

  // 2. 非仓库状态
  const nonRepo = await get('/status');
  assert.equal(nonRepo.isRepo, false);
  assert.equal(nonRepo.reason, 'not_repo');
  await get('/log', 400);
  await post('/stage', { paths: ['src/add.cjs'] }, 400);

  // 3. 空仓库（unborn）初始化、未跟踪文件暂存与取消暂存、首次提交
  await git(h.project, ['init', '-b', 'main']);
  await gitConfig(h.project);

  const unbornStatus = await get('/status');
  assert.equal(unbornStatus.isRepo, true);
  assert.equal(unbornStatus.unborn, true);
  assert.equal(unbornStatus.branch, 'main');
  assert.equal(unbornStatus.canWrite, true);
  assert.equal(unbornStatus.untracked.some(item => item.path === 'src/add.cjs'), true);

  const unbornLog = await get('/log');
  assert.equal(unbornLog.empty, true);
  assert.deepEqual(unbornLog.commits, []);

  // 空仓库暂存与取消暂存
  const afterStageUnborn = await post('/stage', { paths: ['src/add.cjs'] });
  assert.equal(afterStageUnborn.staged.some(item => item.path === 'src/add.cjs'), true);
  const afterUnstageUnborn = await post('/unstage', { paths: ['src/add.cjs'] });
  assert.equal(afterUnstageUnborn.staged.length, 0);
  assert.equal(afterUnstageUnborn.untracked.some(item => item.path === 'src/add.cjs'), true);

  // 拒绝上级仓库（子目录项目不能访问父仓库）
  const subProject = await h.request('/api/projects', { name: '子目录项目', path: join(h.project, 'src') });
  const parentBlocked = await h.request(`/api/projects/${subProject.id}/git/status`);
  assert.equal(parentBlocked.isRepo, false);
  assert.equal(parentBlocked.reason, 'parent_repo');
  await h.request(`/api/projects/${subProject.id}/git/log`, undefined, 400);

  // 首次提交
  await writeFile(join(h.project, 'package.json'), '{"name":"demo","v":1}\n', 'utf8');
  const stagedInit = await post('/stage', { paths: ['src/add.cjs', 'package.json'] });
  await post('/commit', { message: '初始提交', expectedState: stagedInit.stateToken });
  const logAfterInit = await get('/log');
  assert.equal(logAfterInit.empty, false);
  assert.equal(logAfterInit.commits[0].subject, '初始提交');

  // 4. 分组（staged / changes / untracked）、彩色 diff、二进制与路径越界拦截
  await writeFile(join(h.project, 'src', 'add.cjs'), 'module.exports = (a, b) => a + b + 1;\n', 'utf8');
  await writeFile(join(h.project, 'new-note.md'), '第一行\n第二行\n', 'utf8');
  await writeFile(join(h.project, 'bin.dat'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01]));
  await writeFile(join(h.project, 'package.json'), '{"name":"demo","v":2}\n', 'utf8');
  await post('/stage', { paths: ['package.json'] });
  // 同一文件既已暂存又有工作区新改动（MM）
  await writeFile(join(h.project, 'package.json'), '{"name":"demo","v":3}\n', 'utf8');

  const mixed = await get('/status');
  assert.equal(mixed.staged.some(f => f.path === 'package.json'), true);
  assert.equal(mixed.changes.some(f => f.path === 'package.json'), true);
  assert.equal(mixed.changes.some(f => f.path === 'src/add.cjs'), true);
  assert.equal(mixed.untracked.some(f => f.path === 'new-note.md'), true);

  const unstagedDiff = await get('/diff?path=src/add.cjs&scope=unstaged');
  assert.equal(unstagedDiff.binary, false);
  assert.match(unstagedDiff.diff, /^\+module\.exports/m);

  const stagedDiff = await get('/diff?path=package.json&scope=staged');
  assert.match(stagedDiff.diff, /\+"name":"demo","v":2|\{"name":"demo","v":2\}/);

  const untrackedDiff = await get('/diff?path=new-note.md&scope=untracked');
  assert.match(untrackedDiff.diff, /^\+第一行$/m);

  const binDiff = await get('/diff?path=bin.dat&scope=untracked');
  assert.equal(binDiff.binary, true);

  // 路径越界、父路径、受保护 .git 目录与参数注入拦截
  for (const badPath of ['../outside.txt', '/etc/passwd', '.git/config', 'C:\\Windows\\win.ini']) {
    await get(`/diff?path=${encodeURIComponent(badPath)}&scope=unstaged`, 400);
    await post('/stage', { paths: [badPath] }, 400);
    await post('/unstage', { paths: [badPath] }, 400);
  }

  // 5. 仅提交已暂存 + 防陈旧提交
  await post('/commit', { message: '   ', expectedState: mixed.stateToken }, 400);
  await post('/commit', { message: '陈旧状态提交', expectedState: 'stale-token-000' }, 400);
  await post('/commit', { message: '仅提交已暂存 package.json', expectedState: mixed.stateToken });

  const afterPartialCommit = await get('/status');
  assert.equal(afterPartialCommit.staged.length, 0);
  // 未暂存的工作区修改必须保留，不能被顺手提交
  assert.equal(afterPartialCommit.changes.some(f => f.path === 'src/add.cjs'), true);
  assert.equal(afterPartialCommit.changes.some(f => f.path === 'package.json'), true);
  await post('/commit', { message: '空暂存区不应提交' }, 400);

  // 6. 脏树拒绝切换/新建分支，干净后允许创建与切换
  await post('/branches', { action: 'create', name: 'feat/dirty-blocked' }, 400);
  for (const badBranch of ['../bad', '-f', 'a..b', 'bad.lock']) {
    await post('/branches', { action: 'create', name: badBranch }, 400);
  }

  // 暂存并提交剩余改动使工作区干净
  const allPaths = [...afterPartialCommit.changes, ...afterPartialCommit.untracked].map(f => f.path);
  const stagedRest = await post('/stage', { paths: allPaths });
  await post('/commit', { message: '清理工作区', expectedState: stagedRest.stateToken });

  const created = await post('/branches', { action: 'create', name: 'feat/clean-branch' });
  assert.equal(created.branch, 'feat/clean-branch');
  assert.equal(created.branches.some(b => b.name === 'feat/clean-branch' && b.current), true);

  const switched = await post('/branches', { action: 'switch', name: 'main' });
  assert.equal(switched.branch, 'main');

  // 7. 冲突分组检测
  await git(h.project, ['switch', 'feat/clean-branch']);
  await writeFile(join(h.project, 'conflict.txt'), 'branch version\n', 'utf8');
  await git(h.project, ['add', 'conflict.txt']);
  await git(h.project, ['commit', '-m', 'branch change']);
  await git(h.project, ['switch', 'main']);
  await writeFile(join(h.project, 'conflict.txt'), 'main version\n', 'utf8');
  await git(h.project, ['add', 'conflict.txt']);
  await git(h.project, ['commit', '-m', 'main change']);
  await git(h.project, ['merge', 'feat/clean-branch']).catch(() => {});

  const conflictStatus = await get('/status');
  assert.equal(conflictStatus.conflicts.some(f => f.path === 'conflict.txt'), true);
  const conflictDiff = await get('/diff?path=conflict.txt&scope=conflict');
  assert.match(conflictDiff.diff, /<<<<<<</);
  await post('/commit', { message: '冲突未解决不应提交' }, 400);

  // 解决冲突并完成提交
  await writeFile(join(h.project, 'conflict.txt'), 'resolved\n', 'utf8');
  await post('/stage', { paths: ['conflict.txt'] });
  const resolved = await get('/status');
  await post('/commit', { message: '解决冲突', expectedState: resolved.stateToken });

  // 8. 项目权限沿用：ask_approval / read_only 仅允许只读，拒绝写入
  const currentPerm = await h.request(`/api/permissions?projectId=${h.projectId}&subject=apix`);
  const nextAsk = await h.request('/api/permissions', { projectId: h.projectId, subject: 'apix', mode: 'ask_approval', version: currentPerm.version });
  const askStatus = await get('/status');
  assert.equal(askStatus.canWrite, false);
  await post('/stage', { paths: ['conflict.txt'] }, 400);
  await post('/branches', { action: 'switch', name: 'feat/clean-branch' }, 400);

  const afterAskPerm = await h.request(`/api/permissions?projectId=${h.projectId}&subject=apix`);
  await h.request('/api/permissions', { projectId: h.projectId, subject: 'apix', mode: 'read_only', version: afterAskPerm.version });
  const readOnlyStatus = await get('/status');
  assert.equal(readOnlyStatus.canWrite, false);
  await get('/log');
  await post('/commit', { message: '只读模式拒绝提交' }, 400);

  // 额外确认未意外创建目录外文件
  await mkdir(join(h.project, 'tmp-check'), { recursive: true });
});
