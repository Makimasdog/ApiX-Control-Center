import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { git } from '../../src/projects/git.mjs';
import { startDeliveryFixture } from '../../test/delivery-fixture.mjs';

const moduleName = process.env.APIX_PLAYWRIGHT_MODULE ?? 'playwright';
const { chromium } = await import(isAbsolute(moduleName) ? pathToFileURL(moduleName).href : moduleName);

const output = resolve('.tmp/verification/project-git-sync');
await mkdir(output, { recursive: true });

const tempDirs = [];
const h = await startDeliveryFixture({ startupMs: 30000 });
let browser;

async function gitConfig(dir) {
  await git(dir, ['config', 'user.name', 'test']);
  await git(dir, ['config', 'user.email', 'test@example.org']);
}

async function createIsolatedSyncPair(label) {
  const bareDir = await mkdtemp(join(tmpdir(), `apix-bare-${label}-`));
  const repoDir = await mkdtemp(join(tmpdir(), `apix-sync-${label}-`));
  const peerDir = await mkdtemp(join(tmpdir(), `apix-peer-${label}-`));
  tempDirs.push(bareDir, repoDir, peerDir);

  await git(bareDir, ['init', '--bare', '-b', 'main']);
  await mkdir(join(repoDir, 'src'), { recursive: true });
  await writeFile(join(repoDir, 'src', 'index.js'), 'export const v = 1;\n', 'utf8');
  await git(repoDir, ['init', '-b', 'main']);
  await gitConfig(repoDir);
  await git(repoDir, ['add', '--', 'src/index.js']);
  await git(repoDir, ['commit', '-m', '初始同步基线']);
  await git(repoDir, ['remote', 'add', 'origin', bareDir]);

  const created = await h.request('/api/projects', { name: `同步项目-${label}`, path: repoDir });
  await h.request('/api/permissions', { projectId: created.id, subject: 'apix', mode: 'full_access', version: 0 });
  return { bareDir, repoDir, peerDir, projectId: created.id };
}

async function runViewportFlow(width) {
  const { bareDir, repoDir, peerDir, projectId } = await createIsolatedSyncPair(String(width));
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

    const syncSection = gitPane.locator('[data-git-sync-section]');
    await syncSection.waitFor({ state: 'visible' });
    await syncSection.locator('[data-git-sync-remote-name]').getByText('origin').waitFor();
    await syncSection.locator('[data-git-sync-upstream]').getByText('未设置上游').waitFor();

    // 1. 首推前展示目标确认框（含脱敏地址、目标指纹与仅单分支禁附标签提示），取消不执行，确认后完成首推 (-u)
    await syncSection.locator('[data-git-sync-action="push"]').click();
    const confirmBox = syncSection.locator('[data-git-sync-confirm]');
    await confirmBox.waitFor({ state: 'visible' });
    await confirmBox.getByText(`同步项目-${width}`).waitFor();
    await confirmBox.getByText('origin/main（新建上游，仅单分支，禁附标签）').waitFor();
    await confirmBox.locator('[data-git-sync-confirm-url]').waitFor();
    await confirmBox.locator('[data-git-sync-confirm-fingerprint]').waitFor();
    assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 2), `confirm viewport ${width} overflowed`);
    await page.screenshot({ path: join(output, `git-sync-confirm-${width}.png`), animations: 'disabled' });

    await confirmBox.locator('[data-git-sync-confirm-cancel]').click();
    await confirmBox.waitFor({ state: 'hidden' });
    await syncSection.locator('[data-git-sync-upstream]').getByText('未设置上游').waitFor();

    await syncSection.locator('[data-git-sync-action="push"]').click();
    await confirmBox.locator('[data-git-sync-confirm-submit]').click();
    await syncSection.locator('[data-git-sync-upstream]').getByText('上游 origin/main').waitFor();
    await syncSection.locator('[data-git-sync-counts]').getByText('已对齐').waitFor();

    // 2. peer 推送到 bare 仓，验证不自动联网（仍显示已对齐），显式 Fetch 后显示 ↓1，再仅快进 Pull
    await git(peerDir, ['clone', bareDir, '.']);
    await gitConfig(peerDir);
    await writeFile(join(peerDir, 'peer-sync.txt'), 'from peer\n', 'utf8');
    await git(peerDir, ['add', 'peer-sync.txt']);
    await git(peerDir, ['commit', '-m', '远端协作提交']);
    await git(peerDir, ['push', 'origin', 'main']);

    await gitPane.locator('[data-git-refresh]').click();
    await syncSection.locator('[data-git-sync-counts]').getByText('已对齐').waitFor();

    await syncSection.locator('[data-git-sync-action="fetch"]').click();
    await confirmBox.waitFor({ state: 'visible' });
    await confirmBox.locator('[data-git-sync-confirm-submit]').click();
    await syncSection.locator('[data-git-sync-counts]').getByText('↓1').waitFor();

    await syncSection.locator('[data-git-sync-action="pull"]').click();
    await confirmBox.waitFor({ state: 'visible' });
    await confirmBox.locator('[data-git-sync-confirm-submit]').click();
    await syncSection.locator('[data-git-sync-counts]').getByText('已对齐').waitFor();
    assert.equal(existsSync(join(repoDir, 'peer-sync.txt')), true);

    // 3. 本地提交后显示 ↑1，再安全普通 Push 到远端
    await writeFile(join(repoDir, 'local-sync.txt'), 'from local\n', 'utf8');
    await gitPane.locator('[data-git-refresh]').click();
    await gitPane.locator('[data-git-stage="local-sync.txt"]').click();
    await gitPane.locator('[data-git-commit-message]').fill('本地新增同步文件');
    await gitPane.locator('[data-git-commit]').click();
    await syncSection.locator('[data-git-sync-counts]').getByText('↑1').waitFor();

    await syncSection.locator('[data-git-sync-action="push"]').click();
    await confirmBox.waitFor({ state: 'visible' });
    await confirmBox.locator('[data-git-sync-confirm-submit]').click();
    await syncSection.locator('[data-git-sync-counts]').getByText('已对齐').waitFor();

    // 4. 打开确认框后远端同名改址到第二个 bare 仓 -> 浏览器点击确认执行被拦截，且第二个 bare 仓未收到推送
    const bareDir2 = await mkdtemp(join(tmpdir(), `apix-bare2-${width}-`));
    tempDirs.push(bareDir2);
    await git(bareDir2, ['init', '--bare', '-b', 'main']);
    await writeFile(join(repoDir, 'retarget.txt'), 'not pushed\n', 'utf8');
    await gitPane.locator('[data-git-refresh]').click();
    await gitPane.locator('[data-git-stage="retarget.txt"]').click();
    await gitPane.locator('[data-git-commit-message]').fill('改址拦截验证');
    await gitPane.locator('[data-git-commit]').click();
    await syncSection.locator('[data-git-sync-counts]').getByText('↑1').waitFor();

    await syncSection.locator('[data-git-sync-action="push"]').click();
    await confirmBox.waitFor({ state: 'visible' });
    await git(repoDir, ['remote', 'set-url', 'origin', bareDir2]);
    await confirmBox.locator('[data-git-sync-confirm-submit]').click();
    await confirmBox.waitFor({ state: 'hidden' });
    await gitPane.getByText(/发生变化|重新确认/).waitFor();
    assert.equal((await git(bareDir2, ['show-ref']).catch(() => '')).trim(), '');

    assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 2), `viewport ${width} overflowed`);
    await page.screenshot({ path: join(output, `git-sync-${width}.png`), animations: 'disabled' });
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
  for (const dir of tempDirs) {
    await rm(dir, { recursive: true, force: true });
  }
}
