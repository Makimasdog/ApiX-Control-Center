import assert from 'node:assert/strict';
import {isAbsolute} from 'node:path';
import {pathToFileURL} from 'node:url';
import {startDeliveryFixture} from '../../test/delivery-fixture.mjs';

/**
 * Bot 消息与自动化面板的浏览器回归：真实服务 + 真实 SQLite，只走 HTTP 和页面点击。
 * 覆盖收件回复、向其他 Bot 发消息、自动化创建 / 暂停 / 删除、Esc 关闭与移动端不横向溢出。
 */
const moduleName = process.env.APIX_PLAYWRIGHT_MODULE ?? 'playwright';
const {chromium} = await import(isAbsolute(moduleName) ? pathToFileURL(moduleName).href : moduleName);
const fixture = await startDeliveryFixture({startupMs: 30000, decide() { throw new Error('Bot 消息面板验收不应触发模型推理'); }});
let browser;
try {
  const catalog = await fixture.request('/api/bots');
  const currentBot = catalog.bots.find(bot => bot.id === catalog.defaultBotId);
  assert.equal(currentBot.name, 'ApiX');
  const otherBot = await fixture.request('/api/bots', {name: '面板验收 Bot', template: 'notes'});

  // 预置一条发给当前 Bot 的消息，用于界面回复。
  const incoming = await fixture.request('/api/bot-messages', {
    botId: otherBot.id, toBotId: catalog.defaultBotId, type: 'question', body: '面板需要回复的消息',
  });

  browser = await chromium.launch({headless: true});
  const page = await browser.newPage({viewport: {width: 1440, height: 960}});
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await fixture.authorize(page);
  await page.goto(fixture.origin);
  await page.locator('[data-page-target="assistant"]').first().click();

  const open = page.locator('#assistant-bot-ops');
  if (!await page.locator('#assistant-tools').evaluate(el => el.open)) await page.locator('#assistant-tools summary').click();
  await open.click();
  const dialog = page.locator('#bot-ops-dialog[open]');
  await dialog.waitFor();
  assert.equal(await page.locator('#bot-ops-bot').innerText(), `当前智能体：ApiX 助手`);

  // 收件箱显示其他 Bot 的提问，回复后出现回复内容且表单消失。
  const incomingCard = dialog.locator('.bot-ops-message', {hasText: '面板需要回复的消息'});
  await incomingCard.waitFor();
  await incomingCard.locator('textarea[name=body]').fill('面板回复内容');
  await incomingCard.getByRole('button', {name: '回复这条消息'}).click();
  await page.locator('#bot-ops-status').getByText(/回复已发出/).waitFor();
  await incomingCard.getByText('面板回复内容').waitFor();
  await incomingCard.getByText('这条消息已有回复。').waitFor();

  // 发送表单：发给另一个 active Bot，发送后切到等待回复。
  const sendForm = dialog.locator('#bot-ops-send');
  await sendForm.locator('select[name=toBotId]').selectOption(otherBot.id);
  await sendForm.locator('select[name=type]').selectOption('question');
  await sendForm.locator('textarea[name=body]').fill('面板发出的提问');
  await sendForm.getByRole('button', {name: '发送消息'}).click();
  await page.locator('#bot-ops-status').getByText(/消息已发送/).waitFor();
  await dialog.getByRole('button', {name: /^等待回复/}).click();
  await dialog.getByText('面板发出的提问').waitFor();

  // 自动化：创建、暂停、删除（删除走原生确认框）。
  await dialog.getByRole('button', {name: /^自动化/}).click();
  const create = dialog.locator('#bot-ops-automation-create');
  await create.locator('input[name=name]').fill('面板验收自动化');
  await create.locator('textarea[name=prompt]').fill('检查面板状态');
  await create.getByRole('button', {name: '创建自动化'}).click();
  await page.locator('#bot-ops-status').getByText(/自动化已创建/).waitFor();
  const automation = dialog.locator('.bot-ops-automation', {hasText: '面板验收自动化'});
  await automation.waitFor();
  await automation.getByRole('button', {name: '暂停'}).click();
  await page.locator('#bot-ops-status').getByText(/自动化已暂停/).waitFor();
  await automation.getByText('已暂停').waitFor();
  // 删除走站内二次确认，默认焦点在“取消”。
  await automation.getByRole('button', {name: '删除'}).click();
  const confirm = page.locator('#confirm-dialog[open]');
  await confirm.waitFor();
  assert.match(await page.locator('#confirm-message').innerText(), /运行记录/);
  assert.equal(await page.evaluate(() => document.activeElement?.id), 'confirm-cancel');
  await page.locator('#confirm-accept').click();
  await page.locator('#bot-ops-status').getByText(/自动化已删除/).waitFor();
  await automation.waitFor({state: 'detached'});

  // 键盘可达：Esc 关闭弹窗。
  await page.keyboard.press('Escape');
  await page.locator('#bot-ops-dialog[open]').waitFor({state: 'detached'});

  // 移动端不横向溢出。
  await page.setViewportSize({width: 390, height: 844});
  if (!await page.locator('#assistant-tools').evaluate(el => el.open)) await page.locator('#assistant-tools summary').click();
  await open.click();
  await page.locator('#bot-ops-dialog[open]').waitFor();
  assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1));
  assert.deepEqual(errors, []);

  // 服务端状态与界面一致。
  const waiting = await fixture.request(`/api/bot-messages?botId=${encodeURIComponent(catalog.defaultBotId)}&box=waiting`);
  assert(waiting.messages.some(message => message.body === '面板发出的提问' && message.to_bot_id === otherBot.id));
  const otherInbox = await fixture.request(`/api/bot-messages?botId=${encodeURIComponent(otherBot.id)}&box=inbox`);
  assert(otherInbox.messages.some(message => message.reply_to_id === incoming.id && message.body === '面板回复内容'));
  const automations = await fixture.request(`/api/bot-automations?botId=${encodeURIComponent(catalog.defaultBotId)}`);
  assert.equal(automations.automations.length, 0, '删除后不再返回该自动化');

  console.log('通过 Bot 消息与自动化面板浏览器回归，覆盖回复、发送、自动化暂停删除与移动端布局。');
} finally {
  await browser?.close();
  await fixture.close();
}
