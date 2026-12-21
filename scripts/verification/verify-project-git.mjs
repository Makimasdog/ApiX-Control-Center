import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { git } from '../../src/projects/git.mjs';
import { startDeliveryFixture } from '../../test/delivery-fixture.mjs';

const moduleName = process.env.APIX_PLAYWRIGHT_MODULE ?? 'playwright';
const { chromium } = await import(isAbsolute(moduleName) ? pathToFileURL(moduleName).href : moduleName);

const output = resolve('.tmp/verification/project-git');
await mkdir(output, { recursive: true });

const nonRepoDir = await mkdtemp(join(tmpdir(), 'apix-nonrepo-'));
const h = await startDeliveryFixture({ startupMs: 30000 });
let browser;

try {
  await git(h.project, ['init', '-b', 'main']);
  await git(h.project, ['config', 'user.name', 'test']);
  await git(h.project, ['config', 'user.email', 'test@example.org']);
  await git(h.project, ['add', '--', 'src/add.cjs']);
  await git(h.project, ['commit', '-m', '初始基线']);

  const nonRepoProject = await h.request('/api/projects', { name: '非仓库项目', path: nonRepoDir });

  browser = await chromium.launch({ headless: true }).catch(() => chromium.launch({ headless: true, channel: 'msedge' }));
  const context = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  page.setDefaultTimeout(15000);

  await page.addInitScript(projectId => {
    localStorage.setItem('apix.selectedProject', projectId);
  }, h.projectId);
  await h.authorize(page);
  await page.goto(h.origin);

  // 1. 常驻入口可见并可打开源代码管理面板
  const gitToggle = page.locator('#assistant-git-toggle');
  await gitToggle.waitFor({ state: 'visible' });
  await gitToggle.click();

  const gitPane = page.locator('#assistant-git-pane');
  await gitPane.waitFor({ state: 'visible' });
  await gitPane.locator('[data-git-branch-pill]').getByText('main').waitFor();

  // 2. 产生修改和未跟踪文件，刷新后验证分组、彩色 diff、逐个与批量暂存/取消暂存
  await writeFile(join(h.project, 'src', 'add.cjs'), 'module.exports = (a, b) => a + b + 2;\n', 'utf8');
  await writeFile(join(h.project, 'notes.txt'), '浏览器验证新增文件\n', 'utf8');
  await gitPane.locator('[data-git-refresh]').click();

  await gitPane.locator('[data-git-group="unstaged"] [data-git-diff-path="src/add.cjs"]').waitFor();
  await gitPane.locator('[data-git-group="untracked"] [data-git-diff-path="notes.txt"]').waitFor();

  // 打开逐文件彩色 diff，并截取真实变更与 diff 的 1440px / 390px 视图
  await gitPane.locator('[data-git-group="unstaged"] [data-git-diff-path="src/add.cjs"]').click();
  const diffPreview = page.locator('[data-git-diff-preview]');
  await diffPreview.locator('.git-diff-code').waitFor();
  assert((await diffPreview.locator('.git-diff-line.is-add').count()) > 0);
  assert((await diffPreview.locator('.git-diff-line.is-del').count()) > 0);

  for (const width of [1440, 390]) {
    await page.setViewportSize({ width, height: 1000 });
    assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 2), `repo viewport ${width} overflowed`);
    await page.screenshot({ path: join(output, `git-panel-changes-${width}.png`), animations: 'disabled' });
  }
  await page.setViewportSize({ width: 1440, height: 1000 });
  if (!(await gitPane.isVisible())) {
    await gitToggle.click();
    await gitPane.waitFor({ state: 'visible' });
  }
  await diffPreview.locator('[data-git-diff-close]').click();

  // 重命名取消暂存覆盖两端（origPath + path）
  await writeFile(join(h.project, 'rename-src.txt'), 'rename content\n', 'utf8');
  await git(h.project, ['add', 'rename-src.txt']);
  await git(h.project, ['commit', '-m', 'add rename-src']);
  await rename(join(h.project, 'rename-src.txt'), join(h.project, 'rename-dst.txt'));
  await git(h.project, ['add', '--', 'rename-src.txt', 'rename-dst.txt']);
  await gitPane.locator('[data-git-refresh]').click();
  await gitPane.locator('[data-git-group="staged"] [data-git-diff-path="rename-dst.txt"]').waitFor();
  await gitPane.locator('[data-git-unstage="rename-dst.txt"]').click();
  await gitPane.locator('[data-git-group="staged"]').waitFor({ state: 'detached' });
  await rename(join(h.project, 'rename-dst.txt'), join(h.project, 'rename-src.txt'));
  await gitPane.locator('[data-git-refresh]').click();

  // 逐个暂存与取消暂存
  await gitPane.locator('[data-git-stage="src/add.cjs"]').click();
  await gitPane.locator('[data-git-group="staged"] [data-git-diff-path="src/add.cjs"]').waitFor();
  await gitPane.locator('[data-git-unstage="src/add.cjs"]').click();
  await gitPane.locator('[data-git-group="unstaged"] [data-git-diff-path="src/add.cjs"]').waitFor();

  // 批量暂存并仅提交已暂存
  await gitPane.locator('[data-git-stage-all="unstaged"]').click();
  await gitPane.locator('[data-git-group="staged"] [data-git-diff-path="src/add.cjs"]').waitFor();
  await gitPane.locator('[data-git-commit-message]').fill('浏览器提交已暂存改动');
  await gitPane.locator('[data-git-commit]').click();
  await gitPane.locator('[data-git-group="staged"]').waitFor({ state: 'detached' });
  await gitPane.locator('[data-git-group="untracked"] [data-git-diff-path="notes.txt"]').waitFor();
  assert.equal(await gitPane.locator('[data-git-group="staged"]').count(), 0);

  // 3. 历史记录验证
  await gitPane.locator('[data-git-tab="history"]').click();
  await gitPane.getByText('浏览器提交已暂存改动').waitFor();

  // 4. 分支列表、创建切换与脏树拒绝切换
  await gitPane.locator('[data-git-tab="changes"]').click();
  await gitPane.locator('[data-git-stage-all="untracked"]').click();
  await gitPane.locator('[data-git-commit-message]').fill('提交 notes.txt');
  await gitPane.locator('[data-git-commit]').click();
  await gitPane.getByText('工作区干净，暂无未提交变更').waitFor();

  await gitPane.locator('[data-git-tab="branches"]').click();
  await gitPane.locator('[data-git-new-branch]').fill('feat/browser-test');
  await gitPane.locator('[data-git-create-branch]').click();
  await gitPane.locator('[data-git-branch-pill]').getByText('feat/browser-test').waitFor();

  // 制造脏树后尝试切换分支，应被拒绝并提示
  await writeFile(join(h.project, 'dirty.txt'), 'dirty\n', 'utf8');
  await gitPane.locator('[data-git-refresh]').click();
  await gitPane.locator('[data-git-switch-branch="main"]').click();
  await gitPane.locator('[data-git-banner]').getByText('未提交或未跟踪').waitFor();
  await gitPane.locator('[data-git-branch-pill]').getByText('feat/browser-test').waitFor();

  // 5. 切项目测试非仓库态与响应隔离（丢弃陈旧响应）
  const delayed = Promise.withResolvers();
  await page.route(`**/api/projects/${h.projectId}/git/status`, async route => {
    const payload = await delayed.promise;
    await route.fulfill({ json: payload });
  });
  await gitPane.locator('[data-git-refresh]').click();
  // 切换至非仓库项目
  await page.evaluate(id => {
    document.dispatchEvent(new CustomEvent('apix:select-project', { detail: id }));
  }, nonRepoProject.id);
  await gitPane.getByText('当前项目不是 Git 仓库').waitFor();
  // 释放旧项目的延迟响应，面板必须保持非仓库项目状态不被污染
  delayed.resolve({
    projectId: h.projectId,
    isRepo: true,
    canWrite: true,
    branch: 'stale-branch-should-ignore',
    conflicts: [],
    staged: [],
    changes: [],
    untracked: [],
    branches: [],
  });
  await page.waitForTimeout(150);
  assert.equal(await gitPane.getByText('stale-branch-should-ignore').count(), 0);
  await gitPane.getByText('当前项目不是 Git 仓库').waitFor();
  await page.unroute(`**/api/projects/${h.projectId}/git/status`);

  // 5.5 写请求竞态验证：A -> B -> A 延迟写响应必须被丢弃且不卡死 busy
  await page.evaluate(id => {
    document.dispatchEvent(new CustomEvent('apix:select-project', { detail: id }));
  }, h.projectId);
  await gitPane.locator('[data-git-branch-pill]').getByText('feat/browser-test').waitFor();
  await gitPane.locator('[data-git-tab="changes"]').click();
  await gitPane.locator('[data-git-stage="dirty.txt"]').waitFor();
  const delayedWrite = Promise.withResolvers();
  let stageIntercepted = false;
  await page.route(`**/api/projects/${h.projectId}/git/stage`, async route => {
    if (!stageIntercepted) {
      stageIntercepted = true;
      const payload = await delayedWrite.promise;
      await route.fulfill({ json: payload });
      return;
    }
    await route.continue();
  });
  await gitPane.locator('[data-git-stage="dirty.txt"]').click();
  // 立即切换至 B 再切回 A
  await page.evaluate(id => {
    document.dispatchEvent(new CustomEvent('apix:select-project', { detail: id }));
  }, nonRepoProject.id);
  await gitPane.getByText('当前项目不是 Git 仓库').waitFor();
  await page.evaluate(id => {
    document.dispatchEvent(new CustomEvent('apix:select-project', { detail: id }));
  }, h.projectId);
  await gitPane.locator('[data-git-branch-pill]').getByText('feat/browser-test').waitFor();
  // 释放第一次 A 的延迟写响应，必须被 writeGen 丢弃
  delayedWrite.resolve({
    projectId: h.projectId,
    isRepo: true,
    canWrite: true,
    branch: 'stale-write-should-ignore',
    conflicts: [],
    staged: [],
    changes: [],
    untracked: [],
    branches: [],
  });
  await page.waitForTimeout(150);
  assert.equal(await gitPane.getByText('stale-write-should-ignore').count(), 0);
  await gitPane.locator('[data-git-branch-pill]').getByText('feat/browser-test').waitFor();

  // 6. 窄屏与宽屏响应检查
  for (const width of [1440, 390]) {
    await page.setViewportSize({ width, height: 1000 });
    assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 2), `viewport ${width} overflowed`);
    await page.screenshot({ path: join(output, `git-panel-${width}.png`), animations: 'disabled' });
  }

  assert.deepEqual(errors, []);
  console.log(JSON.stringify({ passed: true, output }));
} finally {
  await browser?.close();
  await h.close();
  await rm(nonRepoDir, { recursive: true, force: true });
}
