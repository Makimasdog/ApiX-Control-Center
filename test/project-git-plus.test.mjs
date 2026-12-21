import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { git } from '../src/projects/git.mjs';
import { buildCommitGraph } from '../dist/web/project-git-graph.js';
import { startDeliveryFixture } from './delivery-fixture.mjs';

async function gitConfig(dir) {
  await git(dir, ['config', 'user.name', 'test']);
  await git(dir, ['config', 'user.email', 'test@example.org']);
}

test('工作台 Git 提交图、本地中文提交建议与权限隔离', async t => {
  const h = await startDeliveryFixture({ startupMs: 30000, serverEnv: { APIX_OWNER_TOKEN_REQUIRED: '0' } });
  t.after(() => h.close());

  const base = `/api/projects/${h.projectId}/git`;
  const get = (path, expectedStatus = 200) => h.request(`${base}${path}`, undefined, expectedStatus);
  const post = (path, body, expectedStatus = 200) => h.request(`${base}${path}`, body, expectedStatus);

  // 1. 未授权请求拦截
  const unauthSuggest = await fetch(`${h.origin}${base}/commit-suggestion`, { method: 'POST', body: '{}' });
  assert.equal(unauthSuggest.status, 401);

  // 2. 非仓库与子目录仓库拦截
  await post('/commit-suggestion', {}, 400);
  await git(h.project, ['init', '-b', 'main']);
  await gitConfig(h.project);

  const subProject = await h.request('/api/projects', { name: '子目录项目', path: join(h.project, 'src') });
  await h.request(`/api/projects/${subProject.id}/git/commit-suggestion`, {}, 400);

  // 3. 空暂存区建议返回 empty=true
  const emptySuggest = await post('/commit-suggestion', {});
  assert.equal(emptySuggest.empty, true);
  assert.equal(emptySuggest.suggestion, '');

  // 4. 根据暂存内容本地生成中文提交建议，且不自动提交
  await writeFile(join(h.project, 'README.md'), '# 测试文档\n', 'utf8');
  await post('/stage', { paths: ['README.md'] });
  const docSuggest = await post('/commit-suggestion', {});
  assert.equal(docSuggest.empty, false);
  assert.match(docSuggest.suggestion, /^docs\(/);
  assert.match(docSuggest.suggestion, /新增 README\.md/);
  assert.equal((await get('/log')).empty, true);

  await post('/commit', { message: docSuggest.suggestion, expectedState: (await get('/status')).stateToken });

  await mkdir(join(h.project, 'test'), { recursive: true });
  await writeFile(join(h.project, 'test', 'sample.test.mjs'), 'import assert from "node:assert";\n', 'utf8');
  await post('/stage', { paths: ['test/sample.test.mjs'] });
  const testSuggest = await post('/commit-suggestion', {});
  assert.match(testSuggest.suggestion, /^test\(/);
  assert.equal((await get('/status')).staged.length, 1);
  await post('/commit', { message: '测试提交', expectedState: (await get('/status')).stateToken });

  // 5. 多分支分叉合并图与引用（含标签、多分支）
  await git(h.project, ['tag', 'v0.1.0']);
  await git(h.project, ['checkout', '-b', 'feat/alpha']);
  await writeFile(join(h.project, 'alpha.txt'), 'alpha\n', 'utf8');
  await git(h.project, ['add', 'alpha.txt']);
  await git(h.project, ['commit', '-m', '分支 alpha 提交']);

  await git(h.project, ['checkout', 'main']);
  await git(h.project, ['checkout', '-b', 'feat/beta']);
  await writeFile(join(h.project, 'beta.txt'), 'beta\n', 'utf8');
  await git(h.project, ['add', 'beta.txt']);
  await git(h.project, ['commit', '-m', '分支 beta 提交']);

  await git(h.project, ['checkout', 'main']);
  await git(h.project, ['merge', '--no-ff', 'feat/alpha', '-m', '合并 feat/alpha']);

  const log = await get('/log?limit=20');
  assert.equal(log.empty, false);
  const mergeCommit = log.commits.find(c => c.subject === '合并 feat/alpha');
  assert.ok(mergeCommit, '应包含合并提交');
  assert.equal(mergeCommit.parents.length, 2);
  assert.equal(mergeCommit.isHead, true);
  assert.ok(mergeCommit.refs.some(r => r.name === 'main' && r.kind === 'branch' && r.current));

  const betaCommit = log.commits.find(c => c.subject === '分支 beta 提交');
  assert.ok(betaCommit, '多分支日志应包含未合并分支 feat/beta');
  assert.ok(betaCommit.refs.some(r => r.name === 'feat/beta' && r.kind === 'branch'));

  const taggedCommit = log.commits.find(c => c.refs?.some(r => r.name === 'v0.1.0' && r.kind === 'tag'));
  assert.ok(taggedCommit, '应包含标签引用');

  const graph = buildCommitGraph(log.commits);
  assert.ok(graph.totalLanes >= 2, `期望至少 2 条泳道，实际为 ${graph.totalLanes}`);
  assert.ok(graph.rows.some(r => r.edges.length > 0), '应存在分叉/合并连线');
});
