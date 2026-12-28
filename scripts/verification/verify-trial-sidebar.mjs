import {useProfessionalMode} from './professional-mode.mjs';
import assert from 'node:assert/strict';
import {mkdir} from 'node:fs/promises';
import {join} from 'node:path';
import {chromium} from 'playwright';
import {startDeliveryFixture} from '../../test/delivery-fixture.mjs';

const h = await startDeliveryFixture({name: 'Alpha', startupMs: 45000});
let browser;
try {
  const path = join(h.dir, 'beta');
  await mkdir(path);
  const beta = await h.request('/api/projects', {name: 'Beta', path});
  const sessions = new Map();
  for (const projectId of [h.projectId, beta.id]) {
    for (let i = 0; i < 12; i++) {
      const session = await h.request('/api/assistant/sessions', {projectId});
      sessions.set(projectId, session.id);
    }
  }
  browser = await chromium.launch({channel: process.env.APIX_BROWSER_CHANNEL});
  const page = await browser.newPage({viewport: {width: 1440, height: 900}});
  page.setDefaultTimeout(10000);
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await h.authorize(page);
  await page.goto(h.origin);
  await useProfessionalMode(page);
  const projects = page.locator('#sidebar-projects [data-select-project]');
  const positions = () => projects.evaluateAll(nodes => nodes.map(n => n.getBoundingClientRect().y));
  async function select(index) {
    const row = projects.nth(index);
    await row.click();
    const id = sessions.get(await row.getAttribute('data-select-project'));
    await page.locator(`[data-history-open="${id}"]`).waitFor();
    assert.equal(await row.getAttribute('aria-pressed'), 'true');
    return id;
  }
  await select(1);
  const before = await positions();
  await projects.first().hover();
  const hover = await positions();
  const id = await select(0);
  const after = await positions();
  console.log({before, hover, after});
  assert.deepEqual(hover, before);
  assert.deepEqual(after, before);
  assert.ok(after[1] < 900);
  const title = page.locator('#sidebar-projects-section + #sidebar-history .sidebar-group-title');
  assert.equal(await title.innerText(), `对话 · ${await projects.first().innerText()}`);

  const thread = page.locator(`[data-history-open="${id}"]`);
  await page.locator(`[data-thread-menu="${id}"] summary`).click();
  await page.locator(`[data-history-action="archive"][data-history-id="${id}"]`).click();
  await thread.waitFor({state: 'detached'});
  await page.locator('#sidebar-archived-popover > summary').click();
  await page.locator(`[data-archived-action="restore"][data-archived-id="${id}"]`).click();
  await thread.waitFor();
  await page.keyboard.press('Escape');

  const more = page.locator('#sidebar-more-popover > summary');
  for (const mode of ['inline', 'compact', 'all', 'projects']) {
    await more.click();
    await page.locator(`button[data-sidebar-mode="${mode}"]`).click();
    await page.reload();
    await projects.first().waitFor({state: 'attached'});
    assert.equal(await page.locator('#main-navigation').getAttribute('data-sidebar-mode'), mode);
    assert.equal(await projects.first().isHidden(), mode === 'compact');
    if (mode === 'inline' || mode === 'all') {
      await select(1);
      await page.locator('#sidebar-projects .selected + #sidebar-history').waitFor();
    } else await title.waitFor();
  }

  const activity = page.locator('#activity-open');
  const dialog = page.locator('#activity-insights');
  const nav = page.locator('#main-navigation');
  for (const width of [1440, 390]) {
    const mobile = width === 390;
    await page.setViewportSize({width, height: mobile ? 844 : 900});
    const toggle = page.locator('#navigation-toggle:visible, #assistant-menu:visible').first();
    if (mobile) {
      await toggle.click();
      await nav.evaluate(el => Promise.all(el.getAnimations().map(a => a.finished)));
      const close = nav.getByRole('button', {name:'关闭导航',exact:true});
      await nav.evaluate(el => { el.scrollTop = el.scrollHeight; });
      assert.ok(await close.evaluate(el => {
        const b = el.getBoundingClientRect();
        return b.y >= 0 && b.bottom <= innerHeight && el.contains(document.elementFromPoint(b.x+b.width/2, b.y+b.height/2));
      }), '长列表滚动到底后，关闭按钮仍可见且可点击');
      await nav.getByRole('button', {name: '关闭导航', exact: true}).click();
      assert.ok(await nav.evaluate(n => n.inert));
      await toggle.click();
      await page.mouse.click(width - 10, 420);
      assert.ok(await nav.evaluate(n => n.inert));
      await toggle.click();
      await page.keyboard.press('Escape');
      assert.ok(await nav.evaluate(n => n.inert));
      for (const escape of [false, true]) {
        await toggle.click();
        await page.locator('#agent-center-open').click();
        await page.locator('#agent-center[open]').waitFor();
        if (escape) await page.keyboard.press('Escape');
        else await page.locator('#agent-center [data-close]').click();
        await page.locator('#agent-center').waitFor({state:'hidden'});
        assert.ok(await nav.evaluate(n => n.inert));
        assert.ok(await page.locator('#navigation-backdrop').isHidden());
        assert.ok(await toggle.evaluate(el => el === document.activeElement));
      }
    }
    for (const escape of [false, true]) {
      if (mobile) await toggle.click();
      await activity.click();
      await dialog.waitFor();
      assert.ok(await dialog.evaluate(el => el.contains(document.activeElement)));
      if (escape) await page.keyboard.press('Escape');
      else await page.locator('#activity-close').click();
      await dialog.waitFor({state: 'hidden'});
      assert.equal(await nav.evaluate(n => n.inert), mobile);
      assert.ok(await page.locator('#navigation-backdrop').isHidden());
      assert.ok(await page.locator('#page-assistant.active-page').isVisible());
      assert.ok(await page.locator('#main-content').evaluate(el => !el.inert));
      assert.ok(await (mobile ? toggle : activity).evaluate(el => el === document.activeElement));
    }
    const pane = page.locator('#assistant-files-pane');
    if (!await pane.isVisible()) await page.locator('#assistant-files-toggle').click();
    const tools = pane.locator('[data-tree-new-file], [data-tree-new-dir]');
    await tools.first().waitFor();
    assert.deepEqual(await tools.allInnerTexts(), ['新建文件', '新建文件夹']);
    assert.deepEqual(await tools.locator('use').evaluateAll(nodes => nodes.map(n => n.getAttribute('href'))), ['#icon-file', '#icon-folder']);
    const overflow = await pane.locator('.file-tree-head, .file-tree-actions, .file-tree-tool').evaluateAll(nodes =>
      nodes.filter(n => n.scrollWidth > n.clientWidth || n.scrollHeight > n.clientHeight).map(n => n.className));
    assert.deepEqual(overflow, [], `${width}px 文件树工具栏溢出`);
    await pane.locator('[data-files-close]').click();
  }
  assert.deepEqual(errors, []);
} finally {
  await browser?.close();
  await h.close();
}
