import {useProfessionalMode} from './professional-mode.mjs';
import assert from 'node:assert/strict';
import {isAbsolute} from 'node:path';
import {pathToFileURL} from 'node:url';
import {startDeliveryFixture} from '../../test/delivery-fixture.mjs';

const moduleName = process.env.APIX_PLAYWRIGHT_MODULE ?? 'playwright';
const {chromium} = await import(isAbsolute(moduleName) ? pathToFileURL(moduleName).href : moduleName);
const app = await startDeliveryFixture({
  startupMs: 45000,
  usage: {prompt_tokens: 64, completion_tokens: 42},
  decide: () => ({action: 'finish', outcome: 'completed', message: '本地布局校验完成'}),
});
const errors = [];
let browser;
try {
  browser = await chromium.launch({headless: true, channel: process.env.APIX_BROWSER_CHANNEL});
  const page = await browser.newPage({viewport: {width: 1440, height: 900}});
  page.setDefaultTimeout(18000);
  page.on('pageerror', error => errors.push(error.message));
  await page.route('**/*', route => new URL(route.request().url()).origin === app.origin ? route.continue() : route.abort());
  await app.authorize(page);
  await page.goto(app.origin);
  await useProfessionalMode(page);
  await page.locator('[data-tree-dir="src"]').waitFor();
  const widths = [390, 320, 1440];
  async function resize(width) {
    await page.setViewportSize({width, height: width === 1440 ? 900 : 844});
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `${width} 页面横向溢出`);
  }
  // Check both edges against clipping ancestors, including scrollports inside the page.
  async function readable(locator) {
    await locator.waitFor();
    const result = await locator.evaluate(el => {
      const box = el.getBoundingClientRect();
      const hit = (x, y) => el.contains(document.elementFromPoint(x, y));
      return {text: el.innerText, width: box.width, fits: el.scrollWidth <= el.clientWidth + 1 && el.scrollHeight <= el.clientHeight + 1
        && hit(box.left + 5, box.top + box.height / 2) && hit(box.right - 5, box.top + box.height / 2)};
    });
    assert(result.fits, JSON.stringify(result));
    return result.text;
  }
  const view = id => page.locator(`.workspace-view-switch [data-workspace-view-target="${id}"]`).click();
  await view('B');
  const columns = page.locator('.wv-board-grid-six [data-board-column]');
  const empty = page.getByText('当前项目还没有任务', {exact: false});
  await empty.waitFor();
  for (const width of widths) {
    await resize(width);
    assert.equal(await columns.count(), 6);
    const fourth = columns.nth(3);
    assert.equal(await fourth.getAttribute('data-board-column'), 'confirm');
    await fourth.scrollIntoViewIfNeeded();
    await readable(fourth.locator('.wv-col-empty'));
    const gap = async () => (await empty.boundingBox()).y - await columns.evaluateAll(nodes => Math.max(...nodes.map(n => n.getBoundingClientRect().bottom)));
    const before = await gap();
    await empty.scrollIntoViewIfNeeded();
    await readable(empty);
    const after = await gap();
    console.log({width, fourth: 'confirm', before, after});
    assert(before >= -1 && after >= -1 && Math.abs(before - after) <= 1, '空态应跟随六列滚动且不遮挡');
  }
  await view('A');
  await resize(390);
  await page.locator('#assistant-input').fill('你好');
  await page.locator('#assistant-form .send-button').click();
  await page.locator('#assistant-transcript').getByText('本地布局校验完成', {exact: false}).first().waitFor();
  await page.locator('[data-telemetry-tokens]').filter({hasText: '64'}).waitFor();
  for (const width of widths) {
    await resize(width);
    const model = await page.locator('#assistant-model input').evaluate(el => {
      const style = getComputedStyle(el);
      const box = el.getBoundingClientRect();
      const inset = ['paddingLeft', 'paddingRight', 'borderLeftWidth', 'borderRightWidth']
        .reduce((sum, key) => sum + parseFloat(style[key]), 0);
      return {width: box.width, usable: box.width - inset, value: el.value};
    });
    console.log({width, model});
    assert(model.value && model.width >= 128 && model.usable >= 76, '模型文字可用宽度不足');
    const tokens = await readable(page.locator('[data-telemetry-tokens]'));
    const cost = await readable(page.locator('[data-telemetry-cost]'));
    assert.match(tokens, /Token 输入 64 \/ 输出 42/);
    assert.match(cost, /费用 未知/);
    console.log({width, tokens, cost});
  }
  await page.locator('#sidebar-more-popover > summary').click();
  await page.locator('#sidebar-more-popover [data-page-target="settings"]').click();
  const tabs = page.locator('#application-settings [data-settings-tab]');
  await tabs.first().waitFor();
  for (const width of widths) {
    await resize(width);
    await page.locator('#application-settings .settings-tabs').scrollIntoViewIfNeeded();
    assert.equal(await tabs.count(), 4);
    const labels = [];
    for (const tab of await tabs.all()) labels.push((await readable(tab)).trim());
    assert.deepEqual(labels, ['供应商管理', '模型与角色路由', '执行与并发', '预算与配额']);
    await tabs.last().click();
    assert.equal(await tabs.last().getAttribute('aria-selected'), 'true');
    await tabs.first().click();
    console.log({width, labels});
  }
  assert.deepEqual(errors, []);
} finally {
  await browser?.close();
  await app.close();
}
