import assert from 'node:assert/strict';
import { existsSync, readFileSync, mkdirSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { startDeliveryFixture } from '../../test/delivery-fixture.mjs';

const moduleName = process.env.APIX_PLAYWRIGHT_MODULE ?? 'playwright';
const { chromium } = await import(isAbsolute(moduleName) ? pathToFileURL(moduleName).href : moduleName);
const piEntry = resolve('test/fake-direct-pi.mjs');
const outDir = resolve('.tmp/verification/beta2-preview');
mkdirSync(outDir, { recursive: true });

const fixture = await startDeliveryFixture({
  name: 'Beta2 联调验收项目',
  runtimeEntries: { APIX_PI_ENTRY: piEntry },
  startupMs: 45000,
  requestMs: 30000,
});
assert(existsSync(fixture.project), '使用真实隔离项目目录');

async function setPolicy(subject, mode) {
  for (let version = 0; version < 120; version++) {
    try {
      await fixture.request('/api/permissions', { projectId: fixture.projectId, subject, mode, version });
      return;
    } catch { /* 版本变化时继续尝试下一版本 */ }
  }
  throw new Error(`无法设置权限 ${subject} -> ${mode}`);
}
await setPolicy('apix', 'full_access');
await setPolicy('runtime:pi', 'full_access');
await fixture.request(`/api/projects/${fixture.projectId}/execution`, { version: 0, projectLimit: 8, employeeLimit: 4, paused: false });

const sleep = ms => new Promise(r => setTimeout(r, ms));
const spawns = () => {
  const file = join(fixture.project, 'direct-pi-spawns.jsonl');
  return existsSync(file) ? readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line)) : [];
};
const spawnsForThread = threadId => spawns().filter(item => {
  const index = item.argv.indexOf('--session-dir');
  return index >= 0 && String(item.argv[index + 1]).endsWith(threadId);
});
const threadDetail = (threadId) => fixture.request(`/api/projects/${fixture.projectId}/direct-chat/threads/${threadId}`);
const taskInSnapshot = async (prompt) => (await fixture.request('/api/snapshot')).tasks.find(task => task.prompt === prompt);
const waitForTask = async (predicate, timeoutMs = 15000) => {
  const deadline = Date.now() + timeoutMs;
  let last;
  while (Date.now() < deadline) {
    last = await fixture.request('/api/snapshot');
    const found = last.tasks.find(predicate);
    if (found) return found;
    await sleep(60);
  }
  throw new Error(`等待任务超时：${JSON.stringify(last)?.slice(0, 500)}`);
};

let browser;
try {
  browser = await chromium.launch({ headless: true, channel: process.env.APIX_BROWSER_CHANNEL })
    .catch(() => chromium.launch({ headless: true, channel: 'msedge' }));
  const context = await browser.newContext({ viewport: { width: 1440, height: 960 } });
  const page = await context.newPage();
  page.setDefaultTimeout(30000);
  await page.addInitScript(id => { localStorage.setItem('apix.selectedProject', id); }, fixture.projectId);
  const pageErrors = [], consoleErrors = [], httpErrors = [], writes = [];
  page.on('pageerror', error => { pageErrors.push(error.message); console.error('PAGEERROR:', error.message); });
  page.on('console', message => {
    if (message.type() !== 'error') return;
    const text = message.text();
    if (/ERR_INTERNET_DISCONNECTED|Failed to load resource/.test(text)) return;
    consoleErrors.push(text);
  });
  page.on('response', response => {
    if (response.status() >= 400 && !(response.url().endsWith('/direct-chat/messages') && response.status() === 500)) {
      httpErrors.push(`${response.status()} ${response.url()}`);
    }
  });
  page.on('request', request => {
    if (request.method() === 'POST') writes.push(new URL(request.url()).pathname);
  });

  await fixture.authorize(page);
  await page.goto(fixture.origin);
  const loc = selector => page.locator(selector);
  const view = async name => {
    const tab = loc(`.workspace-view-switch [data-workspace-view-target="${name}"]`);
    await tab.click();
    assert.equal(await tab.getAttribute('aria-selected'), 'true');
    await loc(name === 'A' ? '#page-assistant' : '[data-wv-view]').first().waitFor({ state: 'attached' });
  };
  const openWorkspacePage = async () => {
    if (await loc('#page-workspace').evaluate(el => el.classList.contains('active-page'))) return;
    await loc('[data-mode-jump="workspace"]').click();
    await loc('#page-workspace.active-page').waitFor();
  };
  const gotoAssistant = async () => {
    if (await loc('#page-assistant').evaluate(el => el.classList.contains('active-page'))) return;
    const tab = loc('.workspace-view-switch [data-workspace-view-target="A"]');
    if (await tab.count()) await tab.click();
    else await loc('[data-mode-jump="assistant"]').click();
    await loc('#page-assistant.active-page').waitFor();
  };
  const assistantInput = loc('#assistant-input');
  const agentSelect = loc('#assistant-agent-select');
  const targetSelect = loc('#assistant-agent-target');
  const chatInput = loc('#chat-input');
  const chatSend = loc('#chat-form .send-button');
  const lastAssistantText = () => loc('#chat-list .chat-row.assistant .dc-assistant-text').last();
  const waitAssistantText = async (text, timeout = 20000) => {
    await page.waitForFunction(expected => {
      const rows = [...document.querySelectorAll('#chat-list .chat-row.assistant .dc-assistant-text')];
      return rows.at(-1)?.textContent?.includes(expected);
    }, text, { timeout });
  };
  const selectNewExternal = async (agent = 'runtime:pi') => {
    await gotoAssistant();
    await agentSelect.waitFor({ state: 'visible' });
    await agentSelect.selectOption(agent);
    await loc('#assistant-agent-target-wrap').waitFor({ state: 'visible' });
    if ((await targetSelect.inputValue()) !== '') await targetSelect.selectOption('');
  };

  // 1) 主工作台入口：慢响应首段实时可见 + 公开进度/工具摘要入消息流 + 不建任务
  await loc('#page-assistant.active-page').waitFor();
  await selectNewExternal();
  const slowPrompt = 'chat-slow 主入口慢响应验证';
  await assistantInput.fill(slowPrompt);
  const tSlow = Date.now();
  await assistantInput.press('Enter');
  assert.equal(await assistantInput.inputValue(), '', '主入口点击发送后输入框立即清空');
  await loc('#page-workspace.active-page').waitFor();
  await loc('#chat-list .chat-row.user .dc-user-text', { hasText: slowPrompt }).waitFor();
  await page.waitForFunction(() => {
    const rows = [...document.querySelectorAll('#chat-list .chat-row.assistant .dc-assistant-text')];
    return rows.at(-1)?.textContent?.includes('第一段已经实时可见');
  }, null, { timeout: 3000 });
  const firstChunkMs = Date.now() - tSlow;
  await lastAssistantText().filter({ hasText: '第三段马上完成。' }).waitFor({ timeout: 15000 });
  const slowRow = loc('#chat-list .chat-row.assistant').last();
  await slowRow.locator('.dc-turn-status', { hasText: '已完成' }).waitFor({ timeout: 15000 });
  assert(firstChunkMs < 2500, `主入口慢响应首段 ${firstChunkMs}ms 内实时可见`);
  let threads = (await fixture.request(`/api/projects/${fixture.projectId}/direct-chat/threads`)).threads;
  const slowThread = threads.find(thread => thread.title.includes('chat-slow'));
  assert(slowThread, '主入口新建消息创建外部直聊线程');
  assert.equal((await threadDetail(slowThread.id)).messages.filter(message => message.role === 'user').length, 1);
  assert.equal((await fixture.request('/api/snapshot')).tasks.length, 0, '主入口普通直聊不创建看板任务');

  await selectNewExternal();
  await assistantInput.fill('chat-tool 主入口工具与公开进度');
  await assistantInput.press('Enter');
  await loc('#page-workspace.active-page').waitFor();
  await page.waitForFunction(() => {
    const rows = [...document.querySelectorAll('#chat-list .chat-row.assistant')];
    return rows.at(-1)?.querySelectorAll('.dc-tool').length === 1 && rows.at(-1)?.querySelector('.dc-assistant-text')?.textContent?.includes('chat-tool');
  });
  const toolRow = loc('#chat-list .chat-row.assistant').last();
  assert.match(await toolRow.locator('.dc-tool summary').textContent(), /工具 · read · 已完成/);
  await toolRow.locator('.dc-turn-status', {hasText:'已完成'}).waitFor();
  await toolRow.locator('.dc-thinking > summary').click();
  const tool = toolRow.locator('.dc-tool');
  if (!await tool.evaluate(n => n.open)) await tool.locator('summary').press('Enter');
  await tool.locator('pre').waitFor();
  assert.equal(await tool.locator('pre').innerText(), 'README 内容摘要');
  const rawToolBubble = await toolRow.textContent();
  assert.match(await tool.locator('summary').innerText(), /README\.md/, '可见的工具摘要应展示项目相对路径');
  assert.doesNotMatch(rawToolBubble,/先理解用户意思|隐藏推理|隐藏输出/);
  assert(!rawToolBubble.includes(fixture.project), '不应展示本机项目绝对路径');
  assert(!/reasoning_content|"thinking"\s*:/.test(rawToolBubble), '普通外部消息不直接渲染协议内部推理原文');
  assert.equal(await loc('.composer-wrap .dc-tool, .composer-wrap .dc-thinking').count(), 0, '工具与思考在消息流内而非输入框上方');
  assert.equal((await fixture.request('/api/snapshot')).tasks.length, 0, '工具摘要直聊仍不创建任务');

  // 2) 主入口失败恢复：即发即清、未覆盖自动回填、已有新输入绝不覆盖
  await selectNewExternal();
  await page.route('**/api/projects/**/direct-chat/messages', async route => {
    await sleep(650);
    await route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ error: '模拟主入口失败500' }) });
  });
  await assistantInput.fill('主入口失败自动回填A');
  await assistantInput.press('Enter');
  assert.equal(await assistantInput.inputValue(), '', '失败请求未返回时主输入框已清空');
  await page.waitForFunction(() => document.querySelector('#assistant-input')?.value === '主入口失败自动回填A', null, { timeout: 6000 });
  assert.match(await loc('#assistant-error').innerText(), /模拟主入口失败500/);

  await assistantInput.fill('主入口失败原文B');
  await assistantInput.press('Enter');
  assert.equal(await assistantInput.inputValue(), '');
  await sleep(150);
  await assistantInput.fill('用户新输入C不覆盖');
  await sleep(900);
  assert.equal(await assistantInput.inputValue(), '用户新输入C不覆盖', '主入口失败恢复绝不覆盖新输入');
  assert.match(await loc('#assistant-error').innerText(), /模拟主入口失败500/);
  await page.unroute('**/api/projects/**/direct-chat/messages');
  await assistantInput.fill('');

  // 3) 外部直聊页入口：模拟 Pi 失败重试解除与畸形事件恢复
  await openWorkspacePage();
  await loc('#new-conversation').click();
  await loc('#session-agent').selectOption('runtime:pi');
  await chatInput.fill('chat-fail-once:cross1 Pi失败解除');
  await chatSend.click();
  assert.equal(await chatInput.inputValue(), '', '外部直聊页发送即发即清');
  const failRow = loc('#chat-list .chat-row.assistant').last();
  await failRow.locator('.dc-turn-status', { hasText: '运行失败' }).waitFor({ timeout: 15000 });
  await failRow.getByRole('button', { name: '重试本轮' }).click();
  await waitAssistantText('重试后成功回复');
  assert.equal(await loc('#chat-list .chat-row.user', { hasText: 'chat-fail-once:cross1 Pi失败解除' }).count(), 1, '重试不复制用户气泡');

  await chatInput.fill('chat-weird 畸形Pi事件');
  await chatSend.click();
  await waitAssistantText('异常事件后的正常增量');
  await chatInput.fill('chat-string-content 字符串正文');
  await chatSend.click();
  await waitAssistantText('字符串正文同样正常收口');
  await chatInput.fill('失败解除后的下一句');
  await chatSend.click();
  await waitAssistantText('失败解除后的下一句');

  // 4) 两个入口共同完成连续 20 轮：主入口新建 1 轮 + 直聊页 9 轮 + 主入口续接 10 轮
  await selectNewExternal();
  await assistantInput.fill('第 1 轮：主入口新建');
  await assistantInput.press('Enter');
  await loc('#page-workspace.active-page').waitFor();
  await waitAssistantText('收到第1轮');
  threads = (await fixture.request(`/api/projects/${fixture.projectId}/direct-chat/threads`)).threads;
  const roundThread = threads.find(thread => thread.title.includes('第 1 轮'));
  assert(roundThread, '主入口新建产生独立直聊线程');
  for (let round = 2; round <= 10; round++) {
    const text = `第 ${round} 轮：直聊页发送`;
    await chatInput.fill(text);
    await chatSend.click();
    assert.equal(await chatInput.inputValue(), '', `第 ${round} 轮输入框立即清空`);
    await waitAssistantText(`收到第${round}轮`);
  }
  for (let round = 11; round <= 20; round++) {
    await selectNewExternal();
    const option = targetSelect.locator(`option[value="thread:${roundThread.id}"]`);
    await option.waitFor({ state: 'attached' });
    await targetSelect.selectOption(`thread:${roundThread.id}`);
    assert.match(await loc('#assistant-agent-hint').innerText(), /续接直聊/);
    const text = `第 ${round} 轮：主入口续接`;
    await assistantInput.fill(text);
    await assistantInput.press('Enter');
    assert.equal(await assistantInput.inputValue(), '', `第 ${round} 轮主入口即发即清`);
    await loc('#page-workspace.active-page').waitFor();
    await waitAssistantText(`收到第${round}轮`);
  }
  const roundState = await threadDetail(roundThread.id);
  assert.equal(roundState.messages.filter(message => message.role === 'user').length, 20, '直聊线程保留 20 条用户消息');
  assert.equal(roundState.messages.filter(message => message.role === 'assistant').length, 20, '直聊线程保留 20 条助手消息');
  assert.equal(await loc('#chat-list .chat-row.user').count(), 20);
  assert.equal(await loc('#chat-list .chat-row.assistant').count(), 20);
  assert.equal((await fixture.request('/api/snapshot')).tasks.length, 0, '两入口 20 轮直聊后看板仍不积累任务');
  assert.equal(writes.filter(url => url === '/api/agent-sessions/turns').length, 0, '两入口普通直聊都不走旧派单');

  // 5) 真实项目权限：只读禁用、逐次确认必须审批、审批前不启动真实进程
  await setPolicy('apix', 'read_only');
  await selectNewExternal();
  await assistantInput.waitFor();
  await page.waitForFunction(() => document.querySelector('#assistant-form button[type=submit]')?.disabled === true, null, { timeout: 10000 });
  await assistantInput.fill('只读项目主入口不能发送');
  await assistantInput.press('Enter');
  assert.equal(await assistantInput.inputValue(), '只读项目主入口不能发送', '只读项目主入口外部 Agent 禁用发送且不丢草稿');
  await openWorkspacePage();
  await loc('#new-conversation').click();
  await loc('#session-agent').selectOption('runtime:pi');
  await loc('#session-agent-status').filter({ hasText: '只读' }).waitFor();
  assert(await chatSend.isDisabled(), '只读项目外部直聊页禁用发送');

  await setPolicy('apix', 'ask_approval');
  await openWorkspacePage();
  await loc('#new-conversation').click();
  await loc('#session-agent').selectOption('runtime:pi');
  await chatInput.fill('权限审批验证：先拒绝再批准');
  await chatSend.click();
  const approvalRow = loc('#chat-list .chat-row.assistant').last();
  await approvalRow.getByRole('button', { name: '批准并运行' }).waitFor({ timeout: 15000 });
  threads = (await fixture.request(`/api/projects/${fixture.projectId}/direct-chat/threads`)).threads;
  const approvalThread = threads.find(thread => thread.title.includes('权限审批')) ?? threads[0];
  await sleep(500);
  assert.equal(spawnsForThread(approvalThread.id).length, 0, '逐次确认批准前不启动任何 CLI 进程');
  assert.equal((await fixture.request('/api/snapshot')).tasks.length, 0, '审批直聊仍不创建看板任务');
  await approvalRow.getByRole('button', { name: '拒绝', exact: true }).click();
  await approvalRow.locator('.dc-turn-status', { hasText: '已停止' }).waitFor();
  assert.equal(spawnsForThread(approvalThread.id).length, 0, '拒绝后仍不启动进程');
  await chatInput.fill('拒绝后继续发送，批准执行');
  await chatSend.click();
  const approveRow = loc('#chat-list .chat-row.assistant').last();
  await approveRow.getByRole('button', { name: '批准并运行' }).click();
  await waitAssistantText('收到第');
  assert.equal(spawnsForThread(approvalThread.id).length, 1, '批准后才产生真实进程');

  await selectNewExternal();
  await page.waitForFunction(() => document.querySelector('#assistant-form button[type=submit]')?.disabled === false, null, { timeout: 10000 });
  await assistantInput.fill('主入口审批权限验证');
  await assistantInput.press('Enter');
  await loc('#page-workspace.active-page').waitFor();
  const mainApprovalRow = loc('#chat-list .chat-row.assistant').last();
  await mainApprovalRow.getByRole('button', { name: '批准并运行' }).waitFor({ timeout: 15000 });
  threads = (await fixture.request(`/api/projects/${fixture.projectId}/direct-chat/threads`)).threads;
  const mainApprovalThread = threads.find(thread => thread.title.includes('主入口审批')) ?? threads[0];
  await sleep(400);
  assert.equal(spawnsForThread(mainApprovalThread.id).length, 0, '主入口逐次确认批准前不启动进程');
  assert.equal((await fixture.request('/api/snapshot')).tasks.length, 0, '主入口审批直聊不创建任务');
  await mainApprovalRow.getByRole('button', { name: '批准并运行' }).click();
  await waitAssistantText('收到第');
  assert.equal(spawnsForThread(mainApprovalThread.id).length, 1, '主入口批准后真实运行');

  await setPolicy('apix', 'full_access');
  await setPolicy('runtime:pi', 'full_access');

  // 6) 异常项：一键定位看板、一键新建，原地确认已停止后异常项消失并可继续
  const unknownLegacy = await fixture.request('/api/agent-sessions/turns', {
    projectId: fixture.projectId, conversationId: null, agentId: 'runtime:pi', prompt: 'chat-hold 跨入口异常项',
  });
  for (let i = 0; i < 240; i++) {
    const details = await fixture.request(`/api/tasks/${unknownLegacy.taskId}/details`);
    if (details.runs.some(run => run.status === 'running')) break;
    await sleep(50);
  }
  await fixture.restart();
  const unknownDetails = await fixture.request(`/api/tasks/${unknownLegacy.taskId}/details`);
  assert.equal(unknownDetails.task.status, 'unknown', '真实服务重启产生 unknown 旧任务');

  await page.reload();
  await page.locator('#page-assistant.active-page, #page-workspace.active-page').first().waitFor();
  await openWorkspacePage();
  await loc(`[data-select-conversation="${unknownLegacy.conversationId}"]`).click();
  await loc('#chat-recovery-banner:not([hidden])').waitFor({ timeout: 15000 });
  assert.match(await loc('#chat-recovery-banner').innerText(), /核实状态/);
  assert.match(await loc('#chat-recovery-banner').innerText(), /确认已停止并解锁对话/);
  await loc('.dc-unknown-banner').waitFor({ state: 'visible' });
  assert(await chatSend.isDisabled(), '旧 unknown 对话有发送保护');

  await loc('[data-chat-rec="board"]').click();
  await page.waitForFunction(() => document.body.dataset.workspaceView === 'B' && !document.getElementById('workspace-views')?.hidden);
  await loc('[data-wv-recovery-card]').waitFor({ state: 'visible' });
  assert.equal(await loc(`[data-wv-view] [data-task-id="${unknownLegacy.taskId}"], [data-task-id="${unknownLegacy.taskId}"]`).count() > 0, true, '看板定位到异常任务');

  await page.evaluate(({ projectId, conversationId }) => {
    document.dispatchEvent(new CustomEvent('apix:open-external-conversation', { detail: { projectId, conversationId } }));
  }, { projectId: fixture.projectId, conversationId: unknownLegacy.conversationId });
  await loc('#chat-recovery-banner:not([hidden])').waitFor();
  await loc('.dc-unknown-banner [data-dc-new-chat], .dc-unknown-banner').getByRole('button', { name: '开启新外部直聊' }).click();
  await loc('#session-agent').selectOption('runtime:pi');
  assert(!(await chatSend.isDisabled()), '一键新建外部直聊后发送可用');
  await loc(`[data-select-conversation="${unknownLegacy.conversationId}"]`).click();
  await loc('#chat-recovery-banner:not([hidden])').waitFor();

  await loc('[data-chat-rec="stop"]').click();
  await loc('#confirm-dialog').waitFor({ state: 'visible' });
  await loc('#confirm-accept').click();
  await page.waitForFunction(() => document.getElementById('chat-recovery-banner')?.hidden === true, null, { timeout: 15000 });
  assert.equal(await loc('.dc-unknown-banner').count(), 0, '处理后异常项与旧横幅消失');
  assert.equal((await fixture.request(`/api/tasks/${unknownLegacy.taskId}/details`)).task.status, 'cancelled');
  assert(!(await chatSend.isDisabled()), '原地解锁后可继续发送');
  await chatInput.fill('异常处理后继续发送');
  await chatSend.click();
  const continued = await waitForTask(task => task.conversation_id === unknownLegacy.conversationId && task.prompt === '异常处理后继续发送', 15000);
  assert.notEqual(continued.status, 'unknown');
  await page.screenshot({ path: join(outDir, 'beta2-preview-final.png'), fullPage: false });

  const finalTasks = (await fixture.request('/api/snapshot')).tasks;
  assert.equal(finalTasks.some(task => task.conversation_id === null), false, '没有普通直聊伪装成看板任务');
  assert.deepEqual(pageErrors, [], '浏览器 pageerror 为 0');
  assert.deepEqual(consoleErrors, [], '浏览器 console.error 为 0');
  assert.deepEqual(httpErrors, [], '意外 HTTP 4xx/5xx 为 0');
  console.log('通过 Beta2 交叉验收：主入口/直聊页慢响应、即发即清、失败恢复、公开进度与工具摘要、两入口 20 轮、看板不积累、Pi 失败解除与畸形事件、真实项目权限审批、异常项定位/新建/处理消失并可继续。');
} finally {
  await browser?.close();
  await fixture.close();
}
