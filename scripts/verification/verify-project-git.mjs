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
const repoDirs = [];
const h = await startDeliveryFixture({ startupMs: 30000 });
let browser;

async function createIsolatedRepo(label) {
  const dir = await mkdtemp(join(tmpdir(), `apix-git-${label}-`));
  repoDirs.push(dir);
  await mkdir(join(dir, 'src'), { recursive: true });
  await writeFile(join(dir, 'src', 'add.cjs'), 'module.exports = (a, b) => a + b;\n', 'utf8');
  await git(dir, ['init', '-b', 'main']);
  await git(dir, ['config', 'user.name', 'test']);
  await git(dir, ['config', 'user.email', 'test@example.org']);
  await git(dir, ['add', '--', 'src/add.cjs']);
  await git(dir, ['commit', '-m', '初始基线']);
  const created = await h.request('/api/projects', { name: `仓库-${label}`, path: dir });
  await h.request('/api/permissions', { projectId: created.id, subject: 'apix', mode: 'full_access', version: 0 });
  return { dir, projectId: created.id };
}

async function switchProjectViaUi(page, targetProjectId) {
  const navInert = await page.locator('#main-navigation').evaluate(el => el.inert);
  if (navInert) {
    const menuBtn = page.locator('#assistant-menu');
    await menuBtn.waitFor({ state: 'visible' });
    await menuBtn.click();
    await page.waitForFunction(() => !document.querySelector('#main-navigation')?.inert);
  }
  const projectBtn = page.locator(`#sidebar-projects [data-select-project="${targetProjectId}"]`);
  await projectBtn.waitFor({ state: 'visible' });
  await projectBtn.click();
}

async function runViewportFlow(width, nonRepoProject) {
  const { dir: repoDir, projectId } = await createIsolatedRepo(String(width));
  const context = await browser.newContext({ viewport: { width, height: 1000 } });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  page.setDefaultTimeout(15000);

  try {
    await page.addInitScript(id => {
      localStorage.setItem('apix.selectedProject', id);
    }, projectId);
    await h.authorize(page);
    await page.goto(h.origin);

    // 1. 常驻入口可见并可打开源代码管理面板
    const gitToggle = page.locator('#assistant-git-toggle');
    await gitToggle.waitFor({ state: 'visible' });
    await gitToggle.click();

    const gitPane = page.locator('#assistant-git-pane');
    await gitPane.waitFor({ state: 'visible' });
    await gitPane.locator('[data-git-branch-pill]').getByText('main').waitFor();

    // 2. 产生修改和未跟踪文件，刷新后验证分组、彩色 diff
    await writeFile(join(repoDir, 'src', 'add.cjs'), 'module.exports = (a, b) => a + b + 2;\n', 'utf8');
    await writeFile(join(repoDir, 'notes.txt'), '浏览器验证新增文件\n', 'utf8');
    await gitPane.locator('[data-git-refresh]').click();

    await gitPane.locator('[data-git-group="unstaged"] [data-git-diff-path="src/add.cjs"]').waitFor({ state: 'visible' });
    await gitPane.locator('[data-git-group="untracked"] [data-git-diff-path="notes.txt"]').waitFor({ state: 'visible' });

    // 打开逐文件彩色 diff，验证无横向溢出并截图
    const changed = gitPane.locator('[data-git-group="unstaged"]');
    await changed.getByRole('button', { name: '查看差异 src/add.cjs', exact: true }).waitFor();
    await changed.locator('[data-git-row="unstaged:src/add.cjs"] .git-status-badge').click();
    const diffPreview = page.locator('[data-git-diff-preview]');
    await diffPreview.locator('.git-diff-code').waitFor({ state: 'visible' });
    assert((await diffPreview.locator('.git-diff-line.is-add').count()) > 0);
    assert((await diffPreview.locator('.git-diff-line.is-del').count()) > 0);
    assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 2), `diff viewport ${width} overflowed`);
    await page.screenshot({ path: join(output, `git-panel-changes-${width}.png`), animations: 'disabled' });

    // 关闭 diff 后，无论 390 还是 1440，源代码管理面板与暂存按钮都应直接可见可点
    await diffPreview.locator('[data-git-diff-close]').click();
    await gitPane.waitFor({ state: 'visible' });

    // 重命名取消暂存覆盖两端（origPath + path）
    await writeFile(join(repoDir, 'rename-src.txt'), 'rename content\n', 'utf8');
    await git(repoDir, ['add', 'rename-src.txt']);
    await git(repoDir, ['commit', '-m', 'add rename-src']);
    await rename(join(repoDir, 'rename-src.txt'), join(repoDir, 'rename-dst.txt'));
    await git(repoDir, ['add', '--', 'rename-src.txt', 'rename-dst.txt']);
    await gitPane.locator('[data-git-refresh]').click();
    await gitPane.locator('[data-git-group="staged"] [data-git-diff-path="rename-dst.txt"]').waitFor({ state: 'visible' });
    await gitPane.locator('[data-git-unstage="rename-dst.txt"]').click();
    await gitPane.locator('[data-git-group="staged"]').waitFor({ state: 'detached' });
    await rename(join(repoDir, 'rename-dst.txt'), join(repoDir, 'rename-src.txt'));
    await rm(join(repoDir, 'rename-src.txt'), { force: true });
    await git(repoDir, ['checkout', '--', 'rename-src.txt']);
    await gitPane.locator('[data-git-refresh]').click();

    // 逐个暂存与取消暂存（禁止强制点击）
    const stageBtn = gitPane.locator('[data-git-stage="src/add.cjs"]');
    await stageBtn.waitFor({ state: 'visible' });
    await stageBtn.click();
    await gitPane.locator('[data-git-group="staged"] [data-git-diff-path="src/add.cjs"]').waitFor({ state: 'visible' });
    await gitPane.locator('[data-git-unstage="src/add.cjs"]').click();
    await gitPane.locator('[data-git-group="unstaged"] [data-git-diff-path="src/add.cjs"]').waitFor({ state: 'visible' });

    // 批量暂存并仅提交已暂存（同时验证打开的差异标签在暂存/提交后联动更新并关闭）
    await gitPane.locator('[data-git-group="unstaged"] [data-git-diff-path="src/add.cjs"]').click();
    await diffPreview.locator('.file-preview-path').filter({ hasText: 'src/add.cjs' }).waitFor({ state: 'visible' });
    if (!(await gitPane.isVisible())) {
      await page.locator('#assistant-git-toggle').click();
      await gitPane.waitFor({ state: 'visible' });
    }
    await gitPane.locator('[data-git-stage-all="unstaged"]').click();
    await gitPane.locator('[data-git-group="staged"] [data-git-diff-path="src/add.cjs"]').waitFor({ state: 'visible' });
    await page.waitForFunction(() => !!document.querySelector('[data-tab="diff:staged:src/add.cjs"]'));
    await gitPane.locator('[data-git-commit-message]').fill('浏览器提交已暂存改动');
    await gitPane.locator('[data-git-commit]').click();
    await gitPane.locator('[data-git-group="staged"]').waitFor({ state: 'detached' });
    await page.waitForFunction(() => !document.querySelector('[data-tab^="diff:"][data-tab$="src/add.cjs"]'));
    await gitPane.locator('[data-git-group="untracked"] [data-git-diff-path="notes.txt"]').waitFor({ state: 'visible' });
    assert.equal(await gitPane.locator('[data-git-group="staged"]').count(), 0);

    // 3. 历史记录验证
    await gitPane.locator('[data-git-tab="history"]').click();
    await gitPane.getByText('浏览器提交已暂存改动').waitFor({ state: 'visible' });

    // 4. 分支列表、创建切换与脏树拒绝切换
    await gitPane.locator('[data-git-tab="changes"]').click();
    await gitPane.locator('[data-git-stage-all="untracked"]').click();
    await gitPane.locator('[data-git-commit-message]').fill('提交 notes.txt');
    await gitPane.locator('[data-git-commit]').click();
    await gitPane.getByText('工作区干净，暂无未提交变更').waitFor({ state: 'visible' });

    await gitPane.locator('[data-git-tab="branches"]').click();
    await gitPane.locator('[data-git-new-branch]').fill('feat/browser-test');
    await gitPane.locator('[data-git-create-branch]').click();
    await gitPane.locator('[data-git-branch-pill]').getByText('feat/browser-test').waitFor({ state: 'visible' });

    // 制造脏树后尝试切换分支，应被拒绝并提示
    await writeFile(join(repoDir, 'dirty.txt'), 'dirty\n', 'utf8');
    await gitPane.locator('[data-git-refresh]').click();
    await gitPane.locator('[data-git-switch-branch="main"]').click();
    await gitPane.locator('[data-git-banner]').getByText('未提交或未跟踪').waitFor({ state: 'visible' });
    await gitPane.locator('[data-git-branch-pill]').getByText('feat/browser-test').waitFor({ state: 'visible' });

    // 5. 使用真实可见入口切项目测试非仓库态与响应隔离（丢弃陈旧响应）
    const delayed = Promise.withResolvers();
    await page.route(`**/api/projects/${projectId}/git/status`, async route => {
      const payload = await delayed.promise;
      await route.fulfill({ json: payload });
    });
    await gitPane.locator('[data-git-refresh]').click();
    await switchProjectViaUi(page, nonRepoProject.id);
    await gitPane.getByText('当前项目不是 Git 仓库').waitFor({ state: 'visible' });
    delayed.resolve({
      projectId,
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
    await gitPane.getByText('当前项目不是 Git 仓库').waitFor({ state: 'visible' });
    await page.unroute(`**/api/projects/${projectId}/git/status`);

    // 5.5 写请求竞态验证：通过真实可见入口做 A -> B -> A 切换，延迟写响应必须被丢弃且不卡死 busy
    await switchProjectViaUi(page, projectId);
    await gitPane.locator('[data-git-branch-pill]').getByText('feat/browser-test').waitFor({ state: 'visible' });
    await gitPane.locator('[data-git-tab="changes"]').click();
    await gitPane.locator('[data-git-stage="dirty.txt"]').waitFor({ state: 'visible' });
    const delayedWrite = Promise.withResolvers();
    let stageIntercepted = false;
    await page.route(`**/api/projects/${projectId}/git/stage`, async route => {
      if (!stageIntercepted) {
        stageIntercepted = true;
        const payload = await delayedWrite.promise;
        await route.fulfill({ json: payload });
        return;
      }
      await route.continue();
    });
    await gitPane.locator('[data-git-stage="dirty.txt"]').click();
    await switchProjectViaUi(page, nonRepoProject.id);
    await gitPane.getByText('当前项目不是 Git 仓库').waitFor({ state: 'visible' });
    await switchProjectViaUi(page, projectId);
    await gitPane.locator('[data-git-branch-pill]').getByText('feat/browser-test').waitFor({ state: 'visible' });
    delayedWrite.resolve({
      projectId,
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
    await gitPane.locator('[data-git-branch-pill]').getByText('feat/browser-test').waitFor({ state: 'visible' });

    // 6. 当前视口无横向溢出并留存最终面板截图
    assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 2), `viewport ${width} overflowed`);
    await page.screenshot({ path: join(output, `git-panel-${width}.png`), animations: 'disabled' });
    assert.deepEqual(errors, []);
  } finally {
    await context.close();
  }
}

try {
  const nonRepoProject = await h.request('/api/projects', { name: '非仓库项目', path: nonRepoDir });
  browser = await chromium.launch({ headless: true }).catch(() => chromium.launch({ headless: true, channel: 'msedge' }));

  for (const width of [390, 1440]) {
    await runViewportFlow(width, nonRepoProject);
  }

  console.log(JSON.stringify({ passed: true, viewports: [390, 1440], output }));
} finally {
  await browser?.close();
  await h.close();
  await rm(nonRepoDir, { recursive: true, force: true });
  for (const dir of repoDirs) {
    await rm(dir, { recursive: true, force: true });
  }
}
