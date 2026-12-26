import assert from 'node:assert/strict';
import {mkdir} from 'node:fs/promises';
import {isAbsolute, join, resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {startDeliveryFixture} from '../../test/delivery-fixture.mjs';

const moduleName = process.env.APIX_PLAYWRIGHT_MODULE ?? 'playwright';
const {chromium} = await import(isAbsolute(moduleName) ? pathToFileURL(moduleName).href : moduleName);
const out = resolve('.tmp/verification/navigation-focus');
await mkdir(out, {recursive: true});

const h = await startDeliveryFixture({name: 'Alpha Workspace', startupMs: 45000});
let browser;
try {
  const betaPath = join(h.dir, 'very-long-workspace-folder-name/nested-directory/beta-project');
  await mkdir(betaPath, {recursive: true});
  const beta = await h.request('/api/projects', {name: 'Beta Service', path: betaPath});
  await h.request('/api/permissions', {projectId: beta.id, subject: 'runtime:codex', mode: 'ask_approval', version: 0});
  await h.request('/api/assistant/sessions', {projectId: h.projectId});
  await h.request('/api/assistant/sessions', {projectId: beta.id});
  await h.request('/api/coordination/sessions', {projectId: h.projectId, goal: '统一快捷操作'});
  const conv = await h.request('/api/conversations', {projectId: h.projectId, title: 'Codex 排查路径换行'});
  await h.request('/api/agent-sessions/turns', {projectId: h.projectId, conversationId: conv.id, agentId: 'runtime:codex', prompt: '检查导航焦点'});

  browser = await chromium.launch({headless: true, channel: process.env.APIX_BROWSER_CHANNEL});
  const page = await browser.newPage({viewport: {width: 1440, height: 900}, colorScheme: 'light', reducedMotion: 'reduce'});
  page.setDefaultTimeout(10000);
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));

  await h.authorize(page);
  await page.addInitScript(id => localStorage.setItem('apix.selectedProject', id), beta.id);
  await page.goto(h.origin);
  await page.locator(`[data-select-project="${beta.id}"]`).first().waitFor({state: 'attached'});
  await page.waitForTimeout(300);

  // 1. 桌面端：重复图标轨应隐藏，侧栏清晰分开「会话」与「任务与协作」。
  assert.equal(await page.locator('#workspace-rail').isVisible(), false, '桌面端不应再常驻重复左侧图标轨');
  const labels = await page.locator('#main-navigation .sidebar-nav-label').allInnerTexts();
  assert.deepEqual(labels, ['会话', '任务与协作']);

  // 2. 项目路径单行省略，完整路径保留在 title 属性。
  const pathCheck = await page.locator('#ws-side-project-path').evaluate(el => {
    const r = el.getBoundingClientRect();
    const lh = parseFloat(getComputedStyle(el).lineHeight);
    return {height: r.height, lineHeight: lh, title: el.getAttribute('title') || '', text: el.textContent || ''};
  });
  assert(pathCheck.height <= pathCheck.lineHeight * 1.45, `项目路径应保持单行，实测 ${pathCheck.height}px / 行高 ${pathCheck.lineHeight}px`);
  assert.equal(pathCheck.title, betaPath);

  await page.screenshot({path: join(out, 'desktop-1440-light.png'), animations: 'disabled'});

  // 3. 深色模式检查。
  await page.emulateMedia({colorScheme: 'dark'});
  await page.evaluate(() => document.documentElement.dataset.theme = 'dark');
  await page.waitForTimeout(150);
  await page.screenshot({path: join(out, 'desktop-1440-dark.png'), animations: 'disabled'});

  // 4. 统一 Ctrl+K 命令面板：搜项目、会话、视图/操作，键盘操作与焦点恢复。
  await page.locator('#assistant-input').focus();
  await page.keyboard.press('Control+k');
  const dialog = page.locator('#agent-navigator');
  const input = dialog.getByRole('combobox', {name: /搜索/});
  await dialog.waitFor({state: 'visible'});
  await dialog.locator('.navigator-group-label').nth(2).waitFor();
  assert(await input.evaluate(el => el === document.activeElement));
  await page.screenshot({path: join(out, 'desktop-1440-ctrlk.png'), animations: 'disabled'});

  // 切范围标签 + 空态 + 清空筛选
  await input.fill('definitely-no-such-item-xyz');
  await dialog.locator('.navigator-empty').waitFor({state: 'visible'});
  await page.screenshot({path: join(out, 'desktop-1440-ctrlk-empty.png'), animations: 'disabled'});
  await dialog.locator('[data-clear-filters]').click();
  assert.equal(await input.inputValue(), '');
  assert.equal(await dialog.locator('.navigator-empty').isVisible(), false);

  // Esc 关闭后恢复焦点至打开前元素 (#assistant-input)
  await input.press('Escape');
  await dialog.waitFor({state: 'hidden'});
  assert.equal(await page.evaluate(() => document.activeElement?.id), 'assistant-input');

  // Ctrl+K 执行视图切换 -> 任务看板
  await page.keyboard.press('Control+k');
  await input.fill('任务看板');
  await dialog.locator('[role=option][data-item-type=action]').first().waitFor();
  await input.press('End');
  await input.press('Home');
  await input.press('Enter');
  await dialog.waitFor({state: 'hidden'});
  assert.equal(await page.locator('body').getAttribute('data-workspace-view'), 'B');

  for(const [keyword,target] of [['工作流编排','#page-flow-builder.active-page'],['IDE 模式','body[data-workspace-view="IDE"]']]){
    await page.keyboard.press('Control+k');
    await input.fill(keyword);
    await dialog.locator('[role=option][data-item-type=action]').filter({hasText:keyword}).first().click();
    await page.locator(target).waitFor();
  }
  await page.keyboard.press('Alt+1');
  await page.locator('body[data-workspace-view="A"]').waitFor();
  await page.keyboard.press('Alt+4');
  await page.locator('body[data-workspace-view="IDE"]').waitFor();
  await page.keyboard.press('Alt+1');
  await page.locator('#open-about').click();
  const version=await h.request('/api/app-version');
  await page.locator('#about-dialog [data-about-version]').filter({hasText:'v'+version.currentVersion}).waitFor();
  await page.locator('[data-about-updates]').click();
  await page.locator('#page-settings.active-page #settings-app-updates').waitFor();
  await page.locator('[data-mode-jump=assistant]').click();
  // Ctrl+K 切换项目 -> Alpha Workspace
  await page.keyboard.press('Control+k');
  await input.fill('alpha workspace');
  await dialog.locator('[role=option][data-item-type=project]').first().waitFor();
  await input.press('Enter');
  await page.waitForFunction(id => localStorage.getItem('apix.selectedProject') === id, h.projectId);

  // 5. 窄屏 390px 检查（浅色 + 抽屉 + Ctrl+K 无横向溢出）
  await page.emulateMedia({colorScheme: 'light'});
  await page.evaluate(() => delete document.documentElement.dataset.theme);
  await page.setViewportSize({width: 390, height: 844});
  await page.keyboard.press('Control+k');
  await input.fill('开发工作台');
  await input.press('Enter');
  await page.waitForTimeout(200);
  assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), '390px 页面不得横向溢出');
  await page.screenshot({path: join(out, 'mobile-390-light.png'), animations: 'disabled'});

  await page.locator('#assistant-menu').click();
  await page.waitForTimeout(250);
  const mobileDrawerCheck = await page.locator('#main-navigation').evaluate(el => ({
    scrollWidth: el.scrollWidth,
    clientWidth: el.clientWidth,
    scrollLeft: el.scrollLeft,
  }));
  assert(mobileDrawerCheck.scrollWidth <= mobileDrawerCheck.clientWidth + 1, `390px 抽屉不得横向溢出: ${JSON.stringify(mobileDrawerCheck)}`);
  assert.equal(mobileDrawerCheck.scrollLeft, 0, '390px 抽屉不应发生横向滚动');
  const mobilePath = await page.locator('#ws-side-project-path').evaluate(el => ({
    h: el.getBoundingClientRect().height,
    lh: parseFloat(getComputedStyle(el).lineHeight),
  }));
  assert(mobilePath.h <= mobilePath.lh * 1.45, `390px 抽屉内项目路径也应保持单行，实测 ${mobilePath.h}px / ${mobilePath.lh}px`);
  await page.screenshot({path: join(out, 'mobile-390-drawer.png'), animations: 'disabled'});

  await page.locator('#agent-navigator-open').click();
  await dialog.waitFor({state: 'visible'});
  await dialog.locator('[role=option]').first().waitFor();
  assert(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth + 1 && el.getBoundingClientRect().right <= innerWidth + 1), '390px 命令面板不得横向溢出');
  await page.screenshot({path: join(out, 'mobile-390-ctrlk.png'), animations: 'disabled'});
  await input.press('Escape');
  await dialog.waitFor({state: 'hidden'});

  assert.deepEqual(errors, []);
  console.log('导航聚焦与统一命令面板验收通过：单行路径、无重复图标轨、会话与任务分组、Ctrl+K 全域搜索与执行、键盘与焦点恢复、390px 与明暗主题');
} finally {
  await browser?.close();
  await h.close();
}
