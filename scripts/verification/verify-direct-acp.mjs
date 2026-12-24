import assert from 'node:assert/strict';
import {isAbsolute, resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {startDeliveryFixture} from '../../test/delivery-fixture.mjs';

const moduleName = process.env.APIX_PLAYWRIGHT_MODULE ?? 'playwright';
const {chromium} = await import(isAbsolute(moduleName) ? pathToFileURL(moduleName).href : moduleName);
const fixture = await startDeliveryFixture({startupMs: 45000, runtimeEntries: {APIX_OMP_ENTRY: resolve('test/fake-acp-agent.mjs')}});
let browser;
try {
  const {projectId, request} = fixture;
  await request('/api/permissions', {projectId, subject: 'runtime:omp', mode: 'ask_approval', version: 0});
  browser = await chromium.launch({headless: true, channel: process.env.APIX_BROWSER_CHANNEL})
    .catch(() => chromium.launch({headless: true, channel: 'msedge'}));
  const page = await browser.newPage();
  const errors = [];
  page.on('pageerror', e => {errors.push(e.message); console.error(e.message);});
  await fixture.authorize(page);
  await page.goto(fixture.origin);
  const agent = page.locator('#assistant-agent-select');
  await agent.selectOption('runtime:omp');
  const header = page.locator('#assistant-bot');
  assert.match(await header.innerText(), /OMP/);
  await header.click();
  await page.locator('#bot-quick-current').filter({hasText: 'OMP'}).waitFor();
  await page.locator('#bot-quick-list [data-bot-id]').first().click();
  await page.waitForFunction(() => document.querySelector('#assistant-agent-select').value === 'builtin');
  await agent.selectOption('runtime:omp');
  await page.locator('#assistant-input').fill('从主入口读取项目约束');
  await page.locator('#assistant-form button[type=submit]').click();
  const workspace = page.locator('#page-workspace.active-page');
  await workspace.locator('[data-dc-approve]').click();
  await workspace.locator('[data-dc-permission][data-allow]').waitFor();
  assert.equal(await workspace.locator('#session-agent').inputValue(), 'runtime:omp');
  assert.match(await workspace.innerText(), /你好，开始执行/);
  await workspace.locator('[data-dc-permission][data-allow]').click();
  await workspace.locator('.dc-assistant-text').filter({hasText: '开始执行 通过'}).waitFor();
  await workspace.locator('#chat-input').fill('继续');
  await workspace.locator('#chat-form button[type=submit]').click();
  await workspace.locator('[data-dc-approve]').click();
  await workspace.getByRole('button', {name: '拒绝这次'}).click();
  await workspace.locator('.dc-assistant-text').filter({hasText: '延续自 sess-fixture。 被拒绝'}).waitFor();
  assert.equal((await request(`/api/projects/${projectId}/direct-chat/threads`)).threads.length, 1);
  assert.equal((await request('/api/snapshot')).tasks.length, 0);
  assert.deepEqual(errors, []);
  console.log('OMP 主入口联动、切回内置、流式正文、授权、直聊续接拒绝通过，1 会话 0 任务');
} finally {
  await browser?.close();
  await fixture.close();
}
