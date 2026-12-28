import assert from 'node:assert/strict';
import {startDeliveryFixture} from '../../test/delivery-fixture.mjs';
import {chromium} from 'playwright';

const app = await startDeliveryFixture({startupMs: 60000});
let browser;
try {
  browser = await chromium.launch({channel: 'msedge', headless: true, args: ['--disable-background-networking', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1']});
  const page = await browser.newPage({viewport: {width: 1366, height: 800}, reducedMotion: 'reduce', serviceWorkers: 'block'});
  page.setDefaultTimeout(10000);
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  await page.route('**/*', route => new URL(route.request().url()).origin === app.origin ? route.continue() : route.abort());
  await app.authorize(page);
  await page.goto(app.origin);
  const mode = page.locator('#workspace-mode');
  const ready = async value => page.locator(`body[data-workspace-mode="${value}"] [data-select-project]`).first().waitFor({state: 'attached'});
  await ready('simple');
  async function checkFocus() {
    await mode.focus();
    const issues = [];
    for (let i = 0; i < 100; i++) {
      await page.keyboard.press('Tab');
      const target = await page.evaluate(() => {
        const el = document.activeElement;
        if (el.id === 'workspace-mode') return 'end';
        if (el === document.body) return '';
        const box = el.getBoundingClientRect();
        const visible = el.checkVisibility({visibilityProperty: true, opacityProperty: true}) || el.closest('.attach-control')?.matches(':has(:focus-visible)');
        return !visible || el.closest('[hidden],[inert]') || box.width < 2 || box.height < 2 || box.right <= 0 || box.left >= innerWidth || box.top >= innerHeight || box.bottom <= 0 ? el.outerHTML.slice(0, 110) : '';
      });
      if (target === 'end') break;
      if (target) issues.push(target);
    }
    assert.deepEqual(issues, []);
  }
  await checkFocus();
  const path = page.locator('.workspace-toolbar .task-path');
  const input = page.locator('#assistant-input');
  await path.getByText('开任务').click();
  assert.ok(await input.evaluate(el => el === document.activeElement));
  await input.fill('保留草稿');
  await path.getByText('看进度').click();
  await page.locator('[data-board-column="doing"]').waitFor();
  await path.getByText('验收').press('Enter');
  await page.locator('[data-board-column="review"]').waitFor();
  assert.equal(await page.locator('[data-board-column]').count(), 1);
  await path.getByText('开任务').click();
  assert.equal(await input.inputValue(), '保留草稿');
  await mode.click();
  await page.locator('#sidebar-arena-open').waitFor();
  await page.reload();
  await ready('pro');
  await checkFocus();
  await mode.press('Space');
  await page.reload();
  await ready('simple');
  assert.equal(await page.locator('#sidebar-arena-open').evaluate(el => { el.focus(); return document.activeElement === el; }), false);
  console.log('desktop: task path, draft, hidden controls, saved preferences OK');
  await page.emulateMedia({colorScheme: 'dark'});
  await page.setViewportSize({width: 360, height: 740});
  await page.locator('#assistant-menu').click();
  await page.locator('#main-navigation .task-path').waitFor();
  for (let n = 0; n < 32; n++) {
    await page.keyboard.press('Tab');
    const issue = await page.evaluate(() => {
      const el = document.activeElement;
      return el.closest('#main-navigation') && !el.closest('[hidden],[inert]') && el.checkVisibility({opacityProperty:true,visibilityProperty:true}) ? '' : el.outerHTML.slice(0,120);
    });
    assert.equal(issue, '');
  }
  await page.locator('#main-navigation [data-task-path="progress"]').click();
  assert.equal(await page.locator('body[data-navigation-open]').count(), 0);
  await page.keyboard.press('Control+k');
  const search = page.locator('#agent-navigator input');
  await search.fill('我想验收交付');
  await search.press('Enter');
  await page.locator('[data-filter="review"][aria-pressed="true"]').waitFor();
  assert.ok(await mode.evaluate(el => el.getBoundingClientRect().right <= innerWidth));
  await page.keyboard.press('Control+k');
  await search.fill('任务做到哪了');
  await search.press('Enter');
  await page.locator('[data-filter="all"][aria-pressed="true"]').waitFor();
  await page.locator('[data-board-column="doing"]').waitFor();
  await page.keyboard.press('Control+k');
  await search.fill('我想开一个任务');
  await search.press('Enter');
  await page.waitForFunction(() => document.activeElement.id === 'assistant-input');
  await page.keyboard.press('Control+k');
  await search.press('Escape');
  await page.waitForFunction(() => document.activeElement.id === 'assistant-input');
  console.log('360px: drawer, Tab, Ctrl+K, Enter, Esc OK');
  await page.evaluate(() => {localStorage.removeItem('apix.workspaceMode'); localStorage.setItem('apix.sidebarMode','inline');});
  await page.reload();
  await ready('pro');
  assert.equal(await page.locator('#main-navigation').getAttribute('data-sidebar-mode'), 'inline');
  assert.deepEqual(errors, []);
  assert.ok(app.calls.every(c => c.phase === 'connection_test'));
  console.log('legacy mode OK, no page errors or task calls');
} finally {
  await browser?.close();
  await app.close();
}
