import {useProfessionalMode} from './professional-mode.mjs';
import assert from 'node:assert/strict';
import {isAbsolute, resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {startDeliveryFixture} from '../../test/delivery-fixture.mjs';
import {groupRunEvents} from '../../dist/web/agent-run-model.js';

/**
 * 前端交互与状态验收：真实服务 + 真实 SQLite，只走 HTTP 和页面点击。
 * 覆盖：
 *   1. 共享基元：弹窗焦点陷阱、Esc 关闭与焦点归还、出场动画、reduced-motion 只做透明度
 *   2. Bot 面板：切换 / 新建、工作项骨架 / 错误 / 重试、自动化删除二次确认可取消
 *   3. 用量条的 progressbar 语义
 *   4. B4 过程分组的纯函数守恒、工具配对、异常常驻、未知 kind 兜底
 *   5. 390px 不横向溢出、助手标题栏不互相遮挡
 */
const moduleName = process.env.APIX_PLAYWRIGHT_MODULE ?? 'playwright';
const {chromium} = await import(isAbsolute(moduleName) ? pathToFileURL(moduleName).href : moduleName);

function checkGrouping() {
  const at = '2026-12-07T00:00:00.000Z';
  const event = (id, kind, payload = {}) => ({id, runId: 'run-b4', kind, occurredAt: at, payload});
  const events = [
    event(1, 'tool.started', {turnId: 't1', toolCallId: 'c1', name: 'shell'}),
    event(2, 'tool.finished', {turnId: 't1', toolCallId: 'c1', name: 'shell', status: 'ok'}),
    event(3, 'usage.updated', {totalTokens: 10}),
    event(4, 'output.delta', {turnId: 't1', nodeId: 'n1', text: '你'}),
    event(5, 'output.delta', {turnId: 't1', nodeId: 'n1', text: '好'}),
    event(6, 'turn.started', {turnId: 't1'}),
    event(7, 'turn.finished', {turnId: 't1', status: 'completed'}),
    event(8, 'interaction.opened', {interactionId: 'i1', question: '选哪个'}),
    event(9, 'interaction.resolved', {interactionId: 'i1', answer: 'A'}),
    event(10, 'message.delivery', {state: 'delivered', summary: '已投递'}),
    event(11, 'runtime.error', {message: '模型连接失败'}),
    event(12, 'custom.unknown', {value: 1}),
    event(1, 'tool.started', {turnId: 't1', toolCallId: 'c1', name: 'shell'}),
  ];
  const result = groupRunEvents('run-b4', events);
  assert.equal(result.total, 12, '重复事件应按 id 去重');
  assert.equal(result.usageCount, 1);
  assert.equal(result.groups.reduce((sum, group) => sum + group.count, 0) + result.usageCount, result.total, '分组条数与用量更新必须守恒');
  const tool = result.groups.find(group => group.kind === 'tool');
  assert.equal(tool?.count, 2, 'tool.started / tool.finished 应配成一组');
  assert.equal(tool?.running, false);
  const output = result.groups.find(group => group.kind === 'output');
  assert.equal(output?.count, 2);
  assert.equal(output?.body, '你好', '连续输出增量应合并正文');
  const error = result.groups.find(group => group.kind === 'error');
  assert.equal(error?.count, 1);
  assert.equal(error?.error, true, 'runtime.error 必须独立成组并标记异常');
  assert.equal(result.errorCount, 1);
  assert.equal(result.groups.find(group => group.kind === 'delivery')?.count, 1, '投递消息必须常驻');
  assert.equal(result.groups.find(group => group.kind === 'unknown')?.title, 'custom.unknown', '未知 kind 走兜底');
  assert.equal(result.groups.filter(group => group.kind === 'interaction').length, 1, '交互提问与回答应配对');
}

const fixture = await startDeliveryFixture({startupMs: 30000, decide() { throw new Error('交互验收不应触发模型推理'); }});
let browser;
try {
  checkGrouping();
  const catalog = await fixture.request('/api/bots');
  const defaultBot = catalog.bots.find(bot => bot.id === catalog.defaultBotId);

  browser = await chromium.launch({headless: true, channel: process.env.APIX_BROWSER_CHANNEL});
  const page = await browser.newPage({viewport: {width: 1440, height: 960}});
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await fixture.authorize(page);
  await page.goto(fixture.origin);
  await useProfessionalMode(page);
  await page.locator('[data-page-target="assistant"]').first().click();
  await page.waitForSelector('#assistant-input');

  // 1. Bot 弹窗：焦点陷阱、新建与切换、Esc 焦点归还、出场动画。
  const botTrigger = page.locator('#bot-open');
  await botTrigger.click();
  const botDialog = page.locator('#bot-dialog[open]');
  await botDialog.waitFor();
  await page.locator('#bot-create select[name=template] option').first().waitFor({state: 'attached'});
  assert(await page.evaluate(() => document.querySelector('#bot-dialog').contains(document.activeElement)), '弹窗打开后焦点应在弹窗内');
  for (let index = 0; index < 6; index += 1) {
    await page.keyboard.press('Tab');
    assert(await page.evaluate(() => document.querySelector('#bot-dialog').contains(document.activeElement)), 'Tab 不应把焦点移出弹窗');
  }

  await page.locator('#bot-create input[name=name]').fill('验收 Bot');
  await page.locator('#bot-create input[name=purpose]').fill('浏览器交互验收');
  await page.locator('#bot-create button[type=submit]').click();
  await page.getByText('智能体已创建',{exact:true}).waitFor();
  const newBotOption = page.locator('#bot-list [data-bot-id]', {hasText: '验收 Bot'});
  await newBotOption.waitFor();
  await newBotOption.click();
  await page.locator('#bot-status').getByText(/新对话将使用 验收 Bot/).waitFor();
  assert.equal(await page.locator('#assistant-bot .action-label').innerText(), '智能体 · 验收 Bot');

  await page.evaluate(() => {
    window.__sawClosing = false;
    const dialog = document.querySelector('#bot-dialog');
    new MutationObserver(() => {
      if (dialog.classList.contains('is-closing')) window.__sawClosing = true;
    }).observe(dialog, {attributes: true, attributeFilter: ['class']});
  });
  await page.keyboard.press('Escape');
  await page.waitForFunction(() => window.__sawClosing === true, null, {timeout: 1000});
  await page.locator('#bot-dialog[open]').waitFor({state: 'detached'});
  assert.equal(await page.evaluate(() => document.activeElement?.id), 'bot-open', 'Esc 关闭后焦点应回到触发按钮');

  const created = await fixture.request('/api/bots');
  const uiBot = created.bots.find(bot => bot.name === '验收 Bot');
  assert(uiBot, '界面创建的 Bot 应写入服务端');
  assert.notEqual(uiBot.id, defaultBot.id);
  await fixture.request('/api/bot-automations', {
    botId: uiBot.id, name: '验收自动化', prompt: '检查状态',
    trigger: {kind: 'cron', expression: '0 8 * * *', timeZone: 'UTC'},
  });

  // 2. 工作项：骨架、空态、模拟失败与重试。
  let itemCalls = 0;
  const itemRoute = '**/api/bot-items?*';
  await page.route(itemRoute, async route => {
    itemCalls += 1;
    if (itemCalls === 1) {
      await new Promise(done => setTimeout(done, 350));
      return route.continue();
    }
    if (itemCalls === 2) {
      return route.fulfill({status: 500, contentType: 'application/json', body: JSON.stringify({error: '验收模拟读取失败'})});
    }
    return route.continue();
  });
  if (!await page.locator('#assistant-tools').evaluate(el => el.open)) await page.locator('#assistant-tools summary').click();
  await page.locator('#assistant-items').click();
  const itemsDialog = page.locator('#bot-items-dialog[open]');
  await itemsDialog.waitFor();
  await itemsDialog.locator('.apix-skeleton-list').waitFor();
  await itemsDialog.getByText('这个智能体还没有工作项').waitFor();
  await page.keyboard.press('Escape');
  await itemsDialog.waitFor({state: 'detached'});

  if (!await page.locator('#assistant-tools').evaluate(el => el.open)) await page.locator('#assistant-tools summary').click();
  await page.locator('#assistant-items').click();
  await itemsDialog.waitFor();
  await itemsDialog.getByRole('alert').getByText('读取工作项失败').waitFor();
  await itemsDialog.getByText('验收模拟读取失败').first().waitFor();
  await page.unroute(itemRoute);
  await itemsDialog.getByRole('button', {name: '重新读取'}).click();
  await itemsDialog.getByText('这个智能体还没有工作项').waitFor();
  await page.keyboard.press('Escape');
  await itemsDialog.waitFor({state: 'detached'});
  assert.equal(await page.evaluate(() => document.activeElement?.id), 'assistant-items');

  // 3. 消息与自动化：删除走站内二次确认，取消后保留，Esc 关闭归还焦点。
  await page.locator('#assistant-bot-ops').click();
  const opsDialog = page.locator('#bot-ops-dialog[open]');
  await opsDialog.waitFor();
  await opsDialog.getByRole('button', {name: /^自动化/}).click();
  const automation = opsDialog.locator('.bot-ops-automation', {hasText: '验收自动化'});
  await automation.waitFor();
  await automation.getByRole('button', {name: '删除'}).click();
  const confirm = page.locator('#confirm-dialog[open]');
  await confirm.waitFor();
  assert.equal(await page.evaluate(() => document.activeElement?.id), 'confirm-cancel', '破坏性操作默认焦点在取消');
  await page.locator('#confirm-cancel').click();
  await confirm.waitFor({state: 'detached'});
  await automation.waitFor();
  await page.keyboard.press('Escape');
  await opsDialog.waitFor({state: 'detached'});
  assert.equal(await page.evaluate(() => document.activeElement?.id), 'assistant-bot-ops');

  // 4. 用量条：role=progressbar 与可访问名称。
  const usage = await page.evaluate(async () => {
    const {usageBar} = await import('/dist/web/ui.js');
    const host = document.createElement('div');
    document.body.append(host);
    host.innerHTML = usageBar({label: '验收用量', used: 30, max: 100, detail: '30 / 100'});
    const bar = host.querySelector('[role="progressbar"]');
    const result = {
      label: bar?.getAttribute('aria-label'),
      now: bar?.getAttribute('aria-valuenow'),
      max: bar?.getAttribute('aria-valuemax'),
      text: bar?.getAttribute('aria-valuetext'),
      fill: bar?.firstElementChild?.style.width,
    };
    host.remove();
    return result;
  });
  assert.deepEqual(usage, {label: '验收用量', now: '30', max: '100', text: '验收用量：已用 30，上限 100，30%', fill: '30%'});

  // 4b. B4 渲染：异常组常驻可见，事件条数写在 DOM 上且可加总。
  const rendering = await page.evaluate(async () => {
    const [{groupRunEvents}, {runGroupsView}] = await Promise.all([
      import('/dist/web/agent-run-model.js'),
      import('/dist/web/run-group-view.js'),
    ]);
    const at = '2026-12-07T00:00:00.000Z';
    const event = (id, kind, payload = {}) => ({id, runId: 'render-run', kind, occurredAt: at, payload});
    const events = [
      event(1, 'tool.started', {turnId: 't1', toolCallId: 'c1', name: 'shell'}),
      event(2, 'tool.finished', {turnId: 't1', toolCallId: 'c1', name: 'shell', status: 'ok'}),
      event(3, 'usage.updated'),
      event(4, 'runtime.error', {message: '渲染层异常'}),
    ];
    const host = document.createElement('div');
    document.body.append(host);
    host.innerHTML = runGroupsView(groupRunEvents('render-run', events));
    const counts = [...host.querySelectorAll('[data-run-group]')].map(node => Number(node.dataset.eventCount));
    const errorGroup = host.querySelector('.run-group.is-error');
    const toolGroup = host.querySelector('[data-run-group^="tool:"]');
    const result = {
      counts,
      sum: counts.reduce((total, value) => total + value, 0),
      usageText: host.querySelector('.run-group-total')?.textContent ?? '',
      errorTag: errorGroup?.tagName ?? '',
      errorOpen: errorGroup ? (errorGroup.tagName === 'DETAILS' ? errorGroup.open : true) : false,
      toolOpen: toolGroup?.tagName === 'DETAILS' ? toolGroup.open : null,
      toolBody: toolGroup?.querySelector('.run-group-body')?.textContent ?? '',
    };
    host.remove();
    return result;
  });
  assert.deepEqual(rendering.counts, [2, 1], '每组事件条数应写在 data-event-count');
  assert.equal(rendering.sum + 1, 4, '分组条数加用量更新应等于源事件数');
  assert.match(rendering.usageText, /共 4 条事件/);
  assert.equal(rendering.errorTag, 'ARTICLE', 'runtime.error 不能用 details 折叠');
  assert.equal(rendering.errorOpen, true);
  assert.match(rendering.toolBody, /开始 · shell[\s\S]*结束 · shell/);

  // 5. 390px：标题栏不遮挡、不横向溢出；reduced-motion 只保留透明度。
  await page.emulateMedia({reducedMotion: 'reduce'});
  await page.setViewportSize({width: 390, height: 844});
  await page.goto(fixture.origin);
  await useProfessionalMode(page);
  await page.waitForSelector('#page-assistant.active-page');
  await page.waitForSelector('#assistant-input');
  assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), '助手页在 390px 不应横向溢出');
  const header = await page.evaluate(() => {
    const actions = [...document.querySelectorAll('.assistant-header-actions .text-action')]
      .filter(button => button.checkVisibility())
      .map(button => {
        const rect = button.getBoundingClientRect();
        return {id: button.id, left: rect.left, right: rect.right, width: rect.width};
      });
    for (let index = 1; index < actions.length; index += 1) {
      if (actions[index].left < actions[index - 1].right - 0.5) return {overlap: [actions[index - 1], actions[index]]};
    }
    const menu = document.querySelector('#assistant-menu');
    return {actions, menuVisible: menu.checkVisibility()};
  });
  assert.equal(header.overlap, undefined, '标题栏按钮不应互相遮挡');
  assert(header.menuVisible, '窄屏应显示导航菜单按钮');
  assert(header.actions.every(action => action.width >= 44), '窄屏标题栏按钮至少 44px');

  if (!await page.locator('#assistant-tools').evaluate(el => el.open)) await page.locator('#assistant-tools summary').click();
  await page.locator('#assistant-items').click();
  const narrowDialog = page.locator('#bot-items-dialog[open]');
  await narrowDialog.waitFor();
  assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), '弹窗在 390px 不应横向溢出');
  assert.equal(await page.evaluate(() => getComputedStyle(document.querySelector('#bot-items-dialog')).animationName), 'apix-fade-in', 'reduced-motion 弹窗只应做透明度动画');
  await page.locator('#bot-items-dialog [data-close]').click();
  await narrowDialog.waitFor({state: 'detached'});

  assert.deepEqual(errors, []);
  console.log('通过前端交互与状态验收：弹窗焦点、Bot 新建切换、工作项骨架与重试、删除二次确认、用量条语义、B4 分组、390px 布局与 reduced-motion。');
} finally {
  await browser?.close();
  await fixture.close();
}
