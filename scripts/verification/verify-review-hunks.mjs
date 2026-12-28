import {useProfessionalMode} from './professional-mode.mjs';
import assert from 'node:assert/strict';
import {mkdir, readFile, writeFile} from 'node:fs/promises';
import {isAbsolute, join, resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {git} from '../../src/projects/git.mjs';
import {startDeliveryFixture} from '../../test/delivery-fixture.mjs';

const moduleName = process.env.APIX_PLAYWRIGHT_MODULE ?? 'playwright';
const {chromium} = await import(isAbsolute(moduleName) ? pathToFileURL(moduleName).href : moduleName);
const output = resolve('.tmp/verification/review-hunks');
await mkdir(output, {recursive: true});

const fixture = await startDeliveryFixture({name: '审查块控制验收', startupMs: 45000, requestMs: 30000});
const {project, projectId, request, origin} = fixture;
let browser;

function makeBaseLines() {
  return Array.from({length: 30}, (_, i) => `line ${String(i + 1).padStart(2, '0')}`).join('\n') + '\n';
}

try {
  const file = 'multi.txt';
  const fullFile = join(project, file);
  const baseText = makeBaseLines();
  await writeFile(fullFile, baseText, 'utf8');
  for (const args of [
    ['init', '-b', 'main'],
    ['config', 'user.name', 'Fixture'],
    ['config', 'user.email', 'fixture@example.invalid'],
    ['add', '--', file],
    ['commit', '-m', 'init'],
  ]) {
    await git(project, args);
  }

  // 两处独立修改产生两个 hunk
  const twoEditLines = baseText.split('\n');
  twoEditLines[1] = 'line 02 EDIT_A';
  twoEditLines[25] = 'line 26 EDIT_B';
  await writeFile(fullFile, twoEditLines.join('\n'), 'utf8');

  // 准备一个只读对照项目
  const roDir = join(fixture.dir, 'readonly-hunk');
  await mkdir(roDir);
  await writeFile(join(roDir, file), baseText, 'utf8');
  for (const args of [
    ['init', '-b', 'main'],
    ['config', 'user.name', 'Fixture'],
    ['config', 'user.email', 'fixture@example.invalid'],
    ['add', '--', file],
    ['commit', '-m', 'init'],
  ]) {
    await git(roDir, args);
  }
  await writeFile(join(roDir, file), twoEditLines.join('\n'), 'utf8');
  const roProject = await request('/api/projects', {name: '只读块验收', path: roDir});
  await request('/api/permissions', {projectId: roProject.id, subject: 'apix', mode: 'read_only', version: 0});

  browser = await chromium
    .launch({headless: true, channel: process.env.APIX_BROWSER_CHANNEL})
    .catch(() => chromium.launch({headless: true, channel: 'msedge'}));

  const page = await browser.newPage({viewport: {width: 1366, height: 900}, reducedMotion: 'reduce'});
  page.setDefaultTimeout(12000);
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));

  await fixture.authorize(page);
  await page.goto(origin);
  await useProfessionalMode(page);

  const loc = s => page.locator(s);
  const switchProject = async id => {
    if (await loc('#main-navigation').evaluate(el => el.inert)) await loc('#navigation-toggle').click();
    await loc(`#sidebar-projects [data-select-project="${id}"]`).click();
    await page.waitForFunction(expected => localStorage.getItem('apix.selectedProject') === expected, id);
  };
  const openReview = async () => {
    const tab = loc('.workspace-view-switch [data-workspace-view-target="C"]');
    await tab.click();
    assert.equal(await tab.getAttribute('aria-selected'), 'true');
    await loc('[data-wv-view="C"]').waitFor();
  };
  const shot = name => page.screenshot({path: join(output, `${name}.png`), animations: 'disabled'});

  await switchProject(projectId);
  await openReview();
  await loc('.wv-hunk-bar').first().waitFor();
  assert.equal(await loc('.wv-hunk-bar').count(), 2);

  // 桌面明暗主题截图 + 检查按钮可见与无横向页面溢出
  await loc('#workspace-appearance-open').click();
  await loc('#theme-card-light').click();
  await page.keyboard.press('Escape');
  await shot('desktop-light');

  await loc('#workspace-appearance-open').click();
  await loc('#theme-card-midnight').click();
  await page.keyboard.press('Escape');
  await shot('desktop-dark');

  // 390px 移动端明暗检查
  await page.setViewportSize({width: 390, height: 844});
  const overflow390 = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1);
  assert.equal(overflow390, false, '390px 页面不应横向溢出');
  await shot('mobile-390-dark');
  await loc('#workspace-appearance-open').click();
  await loc('#theme-card-light').click();
  await page.keyboard.press('Escape');
  await shot('mobile-390-light');

  // 回到桌面执行真实 hunk 操作流程
  await page.setViewportSize({width: 1366, height: 900});

  // 1. 暂存第 1 个块（EDIT_A），确认第 2 个块（EDIT_B）仍在工作区更改中
  await loc('.wv-hunk-bar').nth(0).getByRole('button', {name: '暂存此块'}).click();
  await loc('.wv-banner-info').filter({hasText: '已暂存代码块'}).waitFor();
  await loc('.wv-q-main[data-key="staged|multi.txt"]').click();
  await loc('.wv-diff-code').filter({hasText: 'EDIT_A'}).waitFor();
  assert.equal((await loc('.wv-diff-code').innerText()).includes('EDIT_B'), false);
  await shot('desktop-staged-hunk');

  // 2. 取消暂存第 1 个块
  await loc('.wv-hunk-bar').nth(0).getByRole('button', {name: '取消暂存此块'}).click();
  await loc('.wv-banner-info').filter({hasText: '已取消暂存代码块'}).waitFor();
  await loc('.wv-hunk-bar').first().waitFor();
  assert.equal(await loc('.wv-hunk-bar').count(), 2);

  // 3. 外部修改导致 diff 过期，点击暂存应被服务端拒绝并提示刷新
  const staleLines = twoEditLines.slice();
  staleLines[1] = 'line 02 EDIT_A_STALE';
  await writeFile(fullFile, staleLines.join('\n'), 'utf8');
  await loc('.wv-hunk-bar').nth(0).getByRole('button', {name: '暂存此块'}).click();
  await loc('.wv-banner-error').filter({hasText: /过期|变化/}).waitFor();

  // 4. 刷新后确认撤销第 2 个块（EDIT_B），保留第 1 个块（EDIT_A_STALE）
  await loc('[data-wv-action="refresh-git"]').click();
  await loc('.wv-diff-code').filter({hasText: 'EDIT_A_STALE'}).waitFor();
  assert.equal(await loc('.wv-hunk-bar').count(), 2);
  await loc('.wv-hunk-bar').nth(1).getByRole('button', {name: '撤销此块'}).click();
  await loc('#confirm-dialog').getByText('确认撤销此未暂存代码块').waitFor();
  await loc('#confirm-dialog').getByText('EDIT_B').waitFor();
  await shot('desktop-revert-confirm');
  await loc('#confirm-dialog').getByRole('button', {name: '确认撤销此块'}).click();
  await loc('.wv-banner-info').filter({hasText: '已撤销代码块'}).waitFor();
  const contentAfter = await readFile(fullFile, 'utf8');
  assert.match(contentAfter, /EDIT_A_STALE/);
  assert.doesNotMatch(contentAfter, /EDIT_B/);

  // 5. 只读项目权限检查：按块按钮禁用
  await switchProject(roProject.id);
  await loc('.wv-hunk-bar').first().waitFor();
  assert.equal(await loc('.wv-hunk-bar').nth(0).getByRole('button', {name: '暂存此块'}).isDisabled(), true);
  assert.equal(await loc('.wv-hunk-bar').nth(0).getByRole('button', {name: '撤销此块'}).isDisabled(), true);

  assert.deepEqual(errors, [], `页面不应出现未捕获异常: ${errors.join('; ')}`);
  console.log('verify-review-hunks PASS');
} finally {
  await browser?.close();
  await fixture.close();
}
