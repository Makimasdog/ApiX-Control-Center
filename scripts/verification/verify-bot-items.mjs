import assert from 'node:assert/strict';
import {isAbsolute} from 'node:path';
import {pathToFileURL} from 'node:url';
import {startDeliveryFixture} from '../../test/delivery-fixture.mjs';

/**
 * Bot 工作项面板的浏览器回归：真实服务 + 真实 SQLite，只走 HTTP 和页面点击。
 * 覆盖新建、状态页签、评论、回答提问回到进行中、移动端不横向溢出。
 */
const moduleName = process.env.APIX_PLAYWRIGHT_MODULE ?? 'playwright';
const {chromium} = await import(isAbsolute(moduleName) ? pathToFileURL(moduleName).href : moduleName);
const fixture = await startDeliveryFixture({startupMs: 30000, decide() { throw new Error('工作项面板验收不应触发模型推理'); }});
let browser;
try {
  const catalog = await fixture.request('/api/bots');
  const botId = catalog.defaultBotId;
  assert.equal(catalog.bots.find(bot => bot.id === botId).name, 'ApiX');
  const item = await fixture.request('/api/bot-items', {
    botId,
    title: '浏览器验收工作项',
    description: '从面板完成评论和回答',
    doneMeans: '面板显示正确状态',
  });
  const started = await fixture.request('/api/bot-items/' + item.id + '/transition', {status: 'in-progress', version: item.version});
  await fixture.request('/api/bot-items/' + item.id + '/asks', {question: '先做 A 还是 B？', options: ['A', 'B']});

  browser = await chromium.launch({headless: true});
  const page = await browser.newPage({viewport: {width: 1440, height: 960}});
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await fixture.authorize(page);
  await page.goto(fixture.origin);
  await page.locator('[data-page-target="assistant"]').first().click();

  const open = page.locator('#assistant-items');
  if (!await page.locator('#assistant-tools').evaluate(el => el.open)) await page.locator('#assistant-tools summary').click();
  await open.click();
  const dialog = page.locator('#bot-items-dialog[open]');
  await dialog.waitFor();
  assert.equal(await page.locator('#bot-items-bot').innerText(), `当前智能体：ApiX 助手`);

  // 提问把工作项推到「需要你」，默认的「进行中」页签应显示空态。
  await dialog.getByText(/「进行中」下没有工作项/).waitFor();
  await dialog.getByRole('button', {name: /^需要你/}).click();
  const card = dialog.locator('.bot-item', {hasText: '浏览器验收工作项'});
  await card.waitFor();
  assert.match(await card.locator('.bot-item-status').innerText(), /需要你/);
  assert.match(await card.locator('.bot-item-ask').innerText(), /先做 A 还是 B/);

  // 候选项按钮直接提交回答，工作项回到进行中并保留回答评论。
  await card.getByRole('button', {name: 'A', exact: true}).click();
  await page.locator('#bot-items-status').getByText(/回答已提交/).waitFor();
  // 回答后工作项回到「进行中」，卡片随页签重新渲染。
  await dialog.getByRole('button', {name: /^进行中/}).click();
  await card.waitFor();
  assert.equal(await card.locator('.bot-item-ask').count(), 0);
  await card.getByText('回答：A').waitFor();

  // 评论写入后出现在卡片里。
  await card.locator('summary', {hasText: '评论'}).click();
  await card.locator('textarea[name=body]').fill('面板评论');
  await card.getByRole('button', {name: '发表评论'}).click();
  await card.getByText('面板评论').waitFor();

  // 已完成页签此时为空，给出空态文案而不是空白。
  await dialog.getByRole('button', {name: /^已完成/}).click();
  await dialog.getByText(/「已完成」下没有工作项/).waitFor();
  await dialog.getByRole('button', {name: /^全部/}).click();
  await card.waitFor();

  // 键盘可达：Esc 关闭弹窗。
  await page.keyboard.press('Escape');
  await page.locator('#bot-items-dialog[open]').waitFor({state: 'detached'});

  // 移动端不横向溢出。
  await page.setViewportSize({width: 390, height: 844});
  if (!await page.locator('#assistant-tools').evaluate(el => el.open)) await page.locator('#assistant-tools summary').click();
  await open.click();
  await page.locator('#bot-items-dialog[open]').waitFor();
  assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1));
  assert.deepEqual(errors, []);

  const saved = await fixture.request('/api/bot-items/' + item.id);
  assert.equal(saved.status, 'in-progress');
  assert.equal(saved.version, started.version + 2, '提问与回答各推进一次版本');
  assert(saved.comments.some(comment => comment.body === '面板评论'));
  console.log('通过 Bot 工作项面板浏览器回归，覆盖新建、状态页签、评论、回答与移动端布局。');
} finally {
  await browser?.close();
  await fixture.close();
}
