import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { git } from '../../src/projects/git.mjs';
import { startDeliveryFixture } from '../../test/delivery-fixture.mjs';

const moduleName = process.env.APIX_PLAYWRIGHT_MODULE ?? 'playwright';
const { chromium } = await import(isAbsolute(moduleName) ? pathToFileURL(moduleName).href : moduleName);

const output = resolve('.tmp/verification/project-git-plus');
await mkdir(output, { recursive: true });

const repoDirs = [];
const h = await startDeliveryFixture({ startupMs: 30000 });
let browser;

async function createIsolatedRepo(label) {
  const dir = await mkdtemp(join(tmpdir(), `apix-git-plus-${label}-`));
  repoDirs.push(dir);
  await mkdir(join(dir, 'src'), { recursive: true });
  await writeFile(join(dir, 'src', 'add.cjs'), 'module.exports = (a, b) => a + b;\n', 'utf8');
  await git(dir, ['init', '-b', 'main']);
  await git(dir, ['config', 'user.name', 'test']);
  await git(dir, ['config', 'user.email', 'test@example.org']);
  await git(dir, ['add', '--', 'src/add.cjs']);
  await git(dir, ['commit', '-m', '初始基线']);
  const created = await h.request('/api/projects', { name: `增强仓-${label}`, path: dir });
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

    const gitToggle = page.locator('#assistant-git-toggle');
    await gitToggle.waitFor({ state: 'visible' });
    await gitToggle.click();

    const gitPane = page.locator('#assistant-git-pane');
    await gitPane.waitFor({ state: 'visible' });
    await gitPane.locator('[data-git-branch-pill]').getByText('main').waitFor();

    // 1. 变更页本地生成可编辑中文提交建议，不自动提交
    await writeFile(join(repoDir, 'src', 'add.cjs'), 'module.exports = (a, b) => a + b + 3;\n', 'utf8');
    await gitPane.locator('[data-git-refresh]').click();
    await gitPane.locator('[data-git-stage="src/add.cjs"]').click();
    await gitPane.locator('[data-git-group="staged"] [data-git-diff-path="src/add.cjs"]').waitFor({ state: 'visible' });

    const suggestBtn = gitPane.locator('[data-git-suggest-commit]');
    await suggestBtn.waitFor({ state: 'visible' });
    await suggestBtn.click();

    const commitInput = gitPane.locator('[data-git-commit-message]');
    await page.waitForFunction(() => {
      const el = document.querySelector('#assistant-git-pane [data-git-commit-message]');
      return el && el.value.includes('修改') && el.value.includes('src/add.cjs');
    });
    // 确认未自动提交
    assert.equal(await gitPane.locator('[data-git-group="staged"]').count(), 1);
    const suggestedText = await commitInput.inputValue();
    await commitInput.fill(`${suggestedText}（已人工确认）`);
    await gitPane.locator('[data-git-commit]').click();
    await gitPane.locator('[data-git-group="staged"]').waitFor({ state: 'detached' });

    // 2. 历史页真实多分支分叉合并图与引用
    await git(repoDir, ['tag', 'v1.0.0']);
    await git(repoDir, ['checkout', '-b', 'feat/graph-a']);
    await writeFile(join(repoDir, 'a.txt'), 'a\n', 'utf8');
    await git(repoDir, ['add', 'a.txt']);
    await git(repoDir, ['commit', '-m', '分支 A 功能']);

    await git(repoDir, ['checkout', 'main']);
    await git(repoDir, ['checkout', '-b', 'feat/graph-b']);
    await writeFile(join(repoDir, 'b.txt'), 'b\n', 'utf8');
    await git(repoDir, ['add', 'b.txt']);
    await git(repoDir, ['commit', '-m', '分支 B 并行']);

    await git(repoDir, ['checkout', 'main']);
    await git(repoDir, ['merge', '--no-ff', 'feat/graph-a', '-m', '合并分支 A']);

    await gitPane.locator('[data-git-tab="history"]').click();
    const graphList = gitPane.locator('.git-graph-list');
    await graphList.waitFor({ state: 'visible' });
    const lanes = Number(await graphList.getAttribute('data-git-graph-lanes'));
    assert.ok(lanes >= 2, `viewport ${width} expected >= 2 graph lanes, got ${lanes}`);
    await graphList.locator('.git-graph-row.is-merge').waitFor({ state: 'visible' });
    await graphList.locator('.git-ref-badge').getByText('main').waitFor({ state: 'visible' });
    await graphList.locator('.git-ref-badge').getByText('feat/graph-b').waitFor({ state: 'visible' });
    await graphList.locator('.git-ref-badge').getByText('tag: v1.0.0').waitFor({ state: 'visible' });
    assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 2), `graph viewport ${width} overflowed`);
    await page.screenshot({ path: join(output, `git-graph-${width}.png`), animations: 'disabled' });

    // 3. 工作树页：列出、创建、导入并绑定 Agent，验证项目绑定且不自动启动付费任务
    await gitPane.locator('[data-git-tab="worktrees"]').click();
    await gitPane.locator('.git-worktree-list').waitFor({ state: 'visible' });

    const wtBranch = `feat/wt-${width}`;
    await gitPane.locator('[data-git-worktree-branch]').fill(wtBranch);
    await gitPane.locator('[data-git-worktree-create]').click();

    const newWtRow = gitPane.locator('.git-worktree-row', { hasText: wtBranch });
    await newWtRow.waitFor({ state: 'visible' });

    const agentSelect = gitPane.locator('[data-git-worktree-agent]');
    const agentValues = await agentSelect.locator('option').evaluateAll(opts => opts.map(o => o.value));
    const chosenAgent = agentValues.find(v => v.startsWith('runtime:')) ?? 'assistant';
    await agentSelect.selectOption(chosenAgent);

    await newWtRow.locator('[data-git-worktree-bind]').click();

    // 验证实际项目绑定已切换到新工作树项目，且没有自动启动付费任务
    await page.waitForFunction(origId => {
      const current = localStorage.getItem('apix.selectedProject');
      return current && current !== origId;
    }, projectId);

    const boundProjectId = await page.evaluate(() => localStorage.getItem('apix.selectedProject'));
    assert.ok(boundProjectId && boundProjectId !== projectId);

    if (chosenAgent.startsWith('runtime:')) {
      await page.locator('#page-workspace.active-page').waitFor({ state: 'visible' });
      assert.equal(await page.locator('#workspace-project').inputValue(), boundProjectId);
      assert.equal(await page.locator('#session-agent').inputValue(), chosenAgent);
    } else {
      await page.locator('#assistant-compose-project-name').getByText(wtBranch).waitFor({ state: 'visible' });
    }

    const snap = await h.request('/api/snapshot');
    const startedTasks = snap.tasks.filter(t => t.project_id === boundProjectId);
    assert.equal(startedTasks.length, 0, '绑定工作树后不能自动启动付费任务');

    await page.screenshot({ path: join(output, `git-worktrees-${width}.png`), animations: 'disabled' });
    assert.deepEqual(errors, []);
  } finally {
    await context.close();
  }
}

try {
  browser = await chromium.launch({ headless: true }).catch(() => chromium.launch({ headless: true, channel: 'msedge' }));
  await runViewportFlow(1440);
  await runViewportFlow(390);
  process.stdout.write(`verify-project-git-plus: PASS (1440 & 390)\n`);
} finally {
  await browser?.close();
  await h.close();
  for (const dir of repoDirs) {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}
