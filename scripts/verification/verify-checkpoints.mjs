import {useProfessionalMode} from './professional-mode.mjs';
import assert from 'node:assert/strict';
import {mkdir, writeFile} from 'node:fs/promises';
import {isAbsolute, join, resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {git} from '../../src/projects/git.mjs';
import {startDeliveryFixture} from '../../test/delivery-fixture.mjs';

const moduleName = process.env.APIX_PLAYWRIGHT_MODULE ?? 'playwright';
const {chromium} = await import(isAbsolute(moduleName) ? pathToFileURL(moduleName).href : moduleName);
const output = resolve('.tmp/verification/checkpoints');
await mkdir(output, {recursive: true});

const fixture = await startDeliveryFixture({name: '检查点验收', startupMs: 45000, requestMs: 30000});
const {project, projectId, request, origin} = fixture;
let browser;

try {
  await writeFile(join(project, 'app.txt'), 'version-0\n');
  await writeFile(join(project, '.env'), 'APIX_TEST_SECRET=never-expose\n');
  for (const args of [
    ['init', '-b', 'main'],
    ['config', 'user.name', 'Fixture'],
    ['config', 'user.email', 'fixture@example.invalid'],
    ['add', '--', 'app.txt'],
    ['commit', '-m', 'init'],
  ]) {
    await git(project, args);
  }
  await request('/api/permissions', {projectId, subject: 'apix', mode: 'full_access', version: 1});
  const session = await request('/api/assistant/sessions', {projectId});

  // 通过真实后端创建两个检查点并制造差异
  const cp1 = await request(`/api/assistant/sessions/${session.id}/checkpoints`, {projectId, label: '改动前基线'});
  await writeFile(join(project, 'app.txt'), 'version-1\n');
  await writeFile(join(project, 'extra.txt'), 'untracked-file\n');
  const cp2 = await request(`/api/assistant/sessions/${session.id}/checkpoints`, {projectId, label: '改动后快照'});
  assert.ok(cp1.id && cp2.id);

  browser = await chromium.launch({headless: true, channel: process.env.APIX_BROWSER_CHANNEL})
    .catch(() => chromium.launch({headless: true, channel: 'msedge'}));
  const page = await browser.newPage({viewport: {width: 1366, height: 900}, reducedMotion: 'reduce'});
  page.setDefaultTimeout(12000);
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  page.on('console', msg => { if (msg.type() === 'error') errors.push(msg.text()); });

  await fixture.authorize(page);
  await page.goto(origin);
  await useProfessionalMode(page);
  const loc = s => page.locator(s);
  if (await loc('#main-navigation').evaluate(el => el.inert)) await loc('#navigation-toggle').click();
  await loc(`#sidebar-projects [data-select-project="${projectId}"]`).click();
  await loc('#ws-side-project-name').filter({hasText: '检查点验收'}).waitFor();
  await page.evaluate(({p, s}) => {
    localStorage.setItem(`apix.assistant.${p}`, s);
  }, {p: projectId, s: session.id});
  await page.reload();
  await loc('#ws-side-project-name').filter({hasText: '检查点验收'}).waitFor();

  await loc('#assistant-checkpoints-toggle').waitFor();
  await loc('#assistant-checkpoints-toggle').click();
  await loc('#assistant-checkpoints-pane').waitFor({state: 'visible'});

  // 时间线可见，且包含两个检查点
  await loc('.cp-item').nth(1).waitFor().catch(async err => {
    const bodyText = await loc('#assistant-checkpoints-pane').innerText().catch(() => '');
    throw new Error(`${err.message}\nPANEL_TEXT=${bodyText}\nERRORS=${errors.join(' | ')}`);
  });
  const count = await loc('.cp-item').count();
  assert.equal(count, 2, `期望 2 个检查点，实际 ${count}`);
  const panelText = await loc('#assistant-checkpoints-pane').innerText();
  assert.ok(panelText.includes('改动前基线'));
  assert.ok(panelText.includes('改动后快照'));
  assert.ok(!panelText.includes('APIX_TEST_SECRET'), '敏感内容不得泄露到检查点面板');

  // 切换到差异对比标签并比较任意两点
  await loc('[data-cp-tab="diff"]').click();
  await loc('[data-cp-action="run-diff"]').click();
  await loc('.cp-diff-file').first().waitFor();
  const diffText = await loc('#cp-body').innerText();
  assert.ok(diffText.includes('app.txt'));
  assert.ok(diffText.includes('extra.txt'));

  // 预览单文件恢复
  await loc(`.cp-diff-file [data-cp-action="preview-file"][data-file="app.txt"]`).click();
  await loc('.cp-preview-card').waitFor();
  assert.ok((await loc('.cp-preview-card').innerText()).includes('单文件恢复预览'));
  await loc('[data-cp-action="cancel-preview"]').first().click();

  // 回到时间线测试“开新会话”表单打开并取消
  await loc('[data-cp-tab="timeline"]').click();
  await loc(`.cp-item[data-cp-id="${cp1.id}"] [data-cp-action="fork"]`).click();
  await loc('.cp-fork-card').waitFor();
  await loc('[data-cp-action="confirm-fork"]').click();
  await loc('.cp-status[data-tone="ok"]').waitFor();
  await page.screenshot({path: join(output, 'desktop-timeline.png'), animations: 'disabled'});

  // 13 套主题 + 390px 移动端检查（确认无水平溢出、无脚本报错）
  await loc('#workspace-appearance-open').click();
  const themes = await loc('.wa-theme-card').evaluateAll(cards => cards.map(c => c.dataset.theme));
  assert.equal(new Set(themes).size, 13);
  await page.keyboard.press('Escape');

  for (const width of [1366, 390]) {
    await page.setViewportSize({width, height: width === 390 ? 844 : 900});
    for (const theme of themes) {
      await loc('#workspace-appearance-open').click();
      await loc(`#theme-card-${theme}`).click();
      await page.keyboard.press('Escape');
      if (width === 390 && theme === 'graphite') {
        await page.screenshot({path: join(output, 'mobile-390-graphite.png'), animations: 'disabled'});
      }
      if (width === 390 && theme === 'midnight') {
        await page.screenshot({path: join(output, 'mobile-390-midnight.png'), animations: 'disabled'});
      }
      const overflow = await page.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth + 1);
      assert.equal(overflow, false, `视口 ${width}px 主题 ${theme} 出现水平溢出`);
    }
  }

  assert.deepEqual(errors, [], `浏览器出现错误：${errors.join(' | ')}`);
  console.log('verify-checkpoints PASS (13 themes × 1366/390px, timeline/diff/preview/fork verified)');
} finally {
  await browser?.close();
  await fixture.close();
}
