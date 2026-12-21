import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { git } from '../../src/projects/git.mjs';
import { startDeliveryFixture } from '../../test/delivery-fixture.mjs';

const moduleName = process.env.APIX_PLAYWRIGHT_MODULE ?? 'playwright';
const { chromium } = await import(isAbsolute(moduleName) ? pathToFileURL(moduleName).href : moduleName);

const output = resolve('.tmp/verification/project-git-stash-merge');
await mkdir(output, { recursive: true });

const repoDirs = [];
const h = await startDeliveryFixture({ startupMs: 30000 });
let browser;

async function createIsolatedRepo(label) {
  const dir = await mkdtemp(join(tmpdir(), `apix-git-sm-${label}-`));
  repoDirs.push(dir);
  await mkdir(join(dir, 'src'), { recursive: true });
  await writeFile(join(dir, 'src', 'app.txt'), 'base line\n', 'utf8');
  await git(dir, ['init', '-b', 'main']);
  await git(dir, ['config', 'user.name', 'test']);
  await git(dir, ['config', 'user.email', 'test@example.org']);
  await git(dir, ['config', 'core.autocrlf', 'false']);
  await git(dir, ['add', '--', 'src/app.txt']);
  await git(dir, ['commit', '-m', '初始基线']);

  // 准备一个可快进分支
  await git(dir, ['switch', '-c', 'feat/ff']);
  await writeFile(join(dir, 'ff.txt'), 'fast-forward file\n', 'utf8');
  await git(dir, ['add', 'ff.txt']);
  await git(dir, ['commit', '-m', 'ff commit']);

  // 准备一个分叉冲突分支
  await git(dir, ['switch', 'main']);
  await git(dir, ['switch', '-c', 'feat/conflict']);
  await writeFile(join(dir, 'src', 'app.txt'), 'theirs version\n', 'utf8');
  await git(dir, ['add', 'src/app.txt']);
  await git(dir, ['commit', '-m', 'theirs change']);

  await git(dir, ['switch', 'main']);
  await writeFile(join(dir, 'src', 'app.txt'), 'ours version\n', 'utf8');
  await git(dir, ['add', 'src/app.txt']);
  await git(dir, ['commit', '-m', 'ours change']);

  const created = await h.request('/api/projects', { name: `仓库-${label}`, path: dir });
  await h.request('/api/permissions', { projectId: created.id, subject: 'apix', mode: 'full_access', version: 0 });
  return { dir, projectId: created.id };
}

async function runViewportFlow(width) {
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

    await page.locator('#assistant-git-toggle').click();
    const gitPane = page.locator('#assistant-git-pane');
    await gitPane.waitFor({ state: 'visible' });

    // 1. 储藏区：保存（含未跟踪）、应用并保留记录
    await writeFile(join(repoDir, 'src', 'app.txt'), 'ours version\nstash line\n', 'utf8');
    await writeFile(join(repoDir, 'stash-note.txt'), 'untracked stash\n', 'utf8');
    await gitPane.locator('[data-git-refresh]').click();
    await gitPane.locator('[data-git-tab="stashes"]').click();

    await gitPane.locator('[data-git-stash-message]').fill('浏览器储藏测试');
    await gitPane.locator('[data-git-stash-untracked]').check();
    await gitPane.locator('[data-git-stash-save]').click();

    const stashRow = gitPane.locator('[data-git-stash-row="stash@{0}"]');
    await stashRow.waitFor({ state: 'visible' });
    await stashRow.getByText('浏览器储藏测试').waitFor({ state: 'visible' });
    const firstStashOid = await stashRow.getAttribute('data-git-stash-oid');
    assert.ok(firstStashOid && /^[a-f0-9]{40,64}$/i.test(firstStashOid), 'stash row should carry OID');

    // 外部新增储藏导致 stash@{0} 序号漂移，点击旧列表中的 stash@{0} 必须被拒绝
    await writeFile(join(repoDir, 'src', 'app.txt'), 'ours version\nexternal-drift\n', 'utf8');
    await git(repoDir, ['stash', 'push', '-m', '外部漂移储藏']);
    await gitPane.locator('[data-git-stash-apply="stash@{0}"]').click();
    await gitPane.locator('[data-git-banner]').getByText('储藏记录已发生变化').waitFor({ state: 'visible' });

    // 刷新后原储藏移至 stash@{1}（OID 不变），应用它并保留记录
    await gitPane.locator('[data-git-refresh]').click();
    const driftedRow = gitPane.locator(`[data-git-stash-row="stash@{1}"][data-git-stash-oid="${firstStashOid}"]`);
    await driftedRow.waitFor({ state: 'visible' });
    await gitPane.locator('[data-git-stash-apply="stash@{1}"]').click();
    await gitPane.locator('[data-git-banner]').getByText('已应用储藏 stash@{1}').waitFor({ state: 'visible' });
    await driftedRow.waitFor({ state: 'visible' });
    assert.equal(await readFile(join(repoDir, 'stash-note.txt'), 'utf8'), 'untracked stash\n');

    // 定点恢复夹具自建文件内容并移除自建未跟踪文件，不使用 git checkout 丢弃变更
    await writeFile(join(repoDir, 'src', 'app.txt'), 'ours version\n', 'utf8');
    await rm(join(repoDir, 'stash-note.txt'));
    await gitPane.locator('[data-git-refresh]').click();

    // 2. 分支合并：确认目标 OID、同名分支变化拦截、分叉冲突 + 三方解决 + 完成合并
    await gitPane.locator('[data-git-tab="branches"]').click();
    await gitPane.locator('[data-git-merge-request="feat/conflict"]').click();
    await gitPane.locator('[data-git-merge-confirm-box]').waitFor({ state: 'visible' });
    const oldConflictOid = await gitPane.locator('[data-git-merge-confirm="feat/conflict"]').getAttribute('data-git-merge-oid');
    assert.ok(oldConflictOid && /^[a-f0-9]{40,64}$/i.test(oldConflictOid), 'merge confirm should carry target OID');

    // 外部移动同名分支指向新提交后，直接点确认合并必须被拒绝
    await git(repoDir, ['branch', '-f', 'feat/conflict', 'feat/ff']);
    await gitPane.locator('[data-git-merge-confirm="feat/conflict"]').click();
    await gitPane.locator('[data-git-banner]').getByText('目标分支指向已发生变化').waitFor({ state: 'visible' });

    // 恢复 feat/conflict 指向原冲突提交并刷新重新确认合并
    await git(repoDir, ['branch', '-f', 'feat/conflict', oldConflictOid]);
    await gitPane.locator('[data-git-refresh]').click();
    await gitPane.locator('[data-git-merge-request="feat/conflict"]').click();
    await gitPane.locator('[data-git-merge-confirm-box]').waitFor({ state: 'visible' });
    await gitPane.locator('[data-git-merge-confirm="feat/conflict"]').click();

    // 冲突后自动切到变更视图并展示冲突文件与合并状态条
    await gitPane.locator('[data-git-merge-bar]').waitFor({ state: 'visible' });
    const conflictFileBtn = gitPane.locator('[data-git-group="conflict"] [data-git-diff-path="src/app.txt"]');
    await conflictFileBtn.waitFor({ state: 'visible' });

    // 打开三方冲突解决器
    await conflictFileBtn.click();
    const diffPreview = page.locator('[data-git-diff-preview]');
    await diffPreview.locator('[data-git-conflict-side="ours"]').waitFor({ state: 'visible' });
    await diffPreview.locator('[data-git-conflict-side="theirs"]').waitFor({ state: 'visible' });
    await diffPreview.locator('[data-git-conflict-side="base"]').waitFor({ state: 'visible' });

    assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 2), `conflict viewport ${width} overflowed`);
    await page.screenshot({ path: join(output, `git-conflict-${width}.png`), animations: 'disabled' });

    // 采用传入版本并编辑补充后标记已解决
    await diffPreview.locator('[data-git-conflict-pick="theirs"]').click();
    await diffPreview.locator('[data-git-conflict-editor]').fill('merged both sides\n');
    await diffPreview.locator('[data-git-conflict-resolve]').click();

    // 完成合并
    await gitPane.locator('[data-git-merge-continue]').waitFor({ state: 'visible' });
    await gitPane.locator('[data-git-merge-continue]').click();
    await gitPane.getByText('工作区干净，暂无未提交变更').waitFor({ state: 'visible' });

    assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 2), `final viewport ${width} overflowed`);
    await page.screenshot({ path: join(output, `git-merged-${width}.png`), animations: 'disabled' });
    assert.deepEqual(errors, []);
  } finally {
    await context.close();
  }
}

try {
  browser = await chromium.launch({ headless: true }).catch(() => chromium.launch({ headless: true, channel: 'msedge' }));
  for (const width of [390, 1440]) {
    await runViewportFlow(width);
  }
  console.log(JSON.stringify({ passed: true, viewports: [390, 1440], output }));
} finally {
  await browser?.close();
  await h.close();
  for (const dir of repoDirs) {
    await rm(dir, { recursive: true, force: true });
  }
}
