import {useProfessionalMode} from './professional-mode.mjs';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, mkdirSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { startDeliveryFixture } from '../../test/delivery-fixture.mjs';

const moduleName = process.env.APIX_PLAYWRIGHT_MODULE ?? 'playwright';
const { chromium } = await import(isAbsolute(moduleName) ? pathToFileURL(moduleName).href : moduleName);
const piEntry = resolve('test/fake-direct-pi.mjs');
const outDir = resolve('.tmp/verification/direct-chat');
mkdirSync(outDir, { recursive: true });

const fixture = await startDeliveryFixture({
  name: '外部直聊演示项目',
  runtimeEntries: { APIX_PI_ENTRY: piEntry, APIX_OMP_ENTRY: resolve('test/fake-acp-agent.mjs') },
  startupMs: 45000,
  requestMs: 30000,
});

async function setPolicy(subject, mode) {
  for (let version = 0; version < 80; version++) {
    try { await fixture.request('/api/permissions', { projectId: fixture.projectId, subject, mode, version }); return; } catch { /* 重试下一版本 */ }
  }
  throw new Error(`无法设置权限 ${subject} -> ${mode}`);
}
await setPolicy('apix', 'full_access');
await setPolicy('runtime:pi', 'full_access');
await fixture.request(`/api/projects/${fixture.projectId}/execution`, { version: 0, projectLimit: 8, employeeLimit: 4, paused: false });

let browser;
const sleep = ms => new Promise(r => setTimeout(r, ms));
const readSpawns = () => {
  const file = join(fixture.project, 'direct-pi-spawns.jsonl');
  return existsSync(file) ? readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l)) : [];
};
const spawnsForThread = tid => readSpawns().filter(s => { const i = s.argv.indexOf('--session-dir'); return i >= 0 && String(s.argv[i + 1]).endsWith(tid); });

try {
  browser = await chromium.launch({ headless: true, channel: process.env.APIX_BROWSER_CHANNEL })
    .catch(() => chromium.launch({ headless: true, channel: 'msedge' }));
  const context = await browser.newContext({ viewport: { width: 1440, height: 960 } });
  const page = await context.newPage();
  page.setDefaultTimeout(30000);
  const pageErrors = [], consoleErrors = [], httpErrors = [], taskApprovals = [];
  page.on('pageerror', e => { pageErrors.push(e.message); console.error('PAGEERROR:', e.message); });
  page.on('console', m => { if (m.type() === 'error') { const t = m.text(); if (!/ERR_INTERNET_DISCONNECTED|Failed to load resource/.test(t)) consoleErrors.push(t); } });
  page.on('response', r => { if (r.status() >= 400 && !(r.url().endsWith('/direct-chat/messages') && r.status() === 500)) httpErrors.push(`${r.status()} ${r.url()}`); });
  page.on('request', r => { if (r.method() === 'POST' && r.url().includes('/api/approvals/')) taskApprovals.push(r.url()); });

  await fixture.authorize(page);
  await page.goto(fixture.origin);
  await useProfessionalMode(page);
  const workspace = page.locator('#page-workspace');
  await page.locator('[data-mode-jump="workspace"]').click();
  await workspace.waitFor({ state: 'visible' });
  const input = page.locator('#chat-input');
  const sendBtn = page.locator('#chat-form .send-button');

  // 1) 首轮即发即清、聊天式气泡、无任务/契约噪音
  await page.locator('#session-agent').selectOption('runtime:pi');
  await input.fill('你好');
  const tSend = Date.now();
  await sendBtn.click();
  assert.equal(await input.inputValue(), '', '点击发送后输入框立即清空');
  assert(Date.now() - tSend < 500, '发送动作本身不被后端阻塞');
  await workspace.locator('.chat-row.user .dc-user-text', { hasText: '你好' }).waitFor();
  await workspace.locator('.chat-row.assistant .dc-assistant-text', { hasText: '收到第1轮：你好' }).waitFor();
  const firstThreadId = (await fixture.request(`/api/projects/${fixture.projectId}/direct-chat/threads`)).threads[0].id;
  let chatText = await workspace.innerText();
  for (const banned of ['暂无交付内容', '契约', '验收', '本轮收口', '批准启动', '任务指令']) assert(!chatText.includes(banned), `普通直聊不出现：${banned}；命中行：` + JSON.stringify(chatText.split('\n').filter(l => l.includes(banned))));

  // 2) 连续 20 轮（第 2 轮起）不锁、不进看板
  for (let round = 2; round <= 20; round++) {
    const text = `第 ${round} 轮聊天你好`;
    await input.fill(text);
    if (round % 2 === 0) await input.press('Enter'); else await sendBtn.click();
    assert.equal(await input.inputValue(), '', `第 ${round} 轮输入框立即清空`);
    await workspace.locator('.chat-row.assistant .dc-assistant-text', { hasText: `收到第${round}轮` }).last().waitFor();
  }
  assert.equal(await workspace.locator('.chat-row.user').count(), 20);
  assert.equal(await workspace.locator('.chat-row.assistant').count(), 20);
  assert.equal((await fixture.request('/api/snapshot')).tasks.length, 0, '20 轮直聊后看板任务仍为 0');
  assert.equal(taskApprovals.length, 0, '没有绕过/产生看板任务审批接口请求');

  await page.reload();
  await page.locator('[data-mode-jump="workspace"]').click();
  await workspace.locator('.chat-row.user').nth(19).waitFor();
  assert.equal(await workspace.locator('.chat-row.user').count(), 20, '刷新后 20 条用户消息持久化');
  assert.equal(await workspace.locator('.chat-row.assistant').count(), 20);
  assert((await workspace.locator('.chat-row.assistant .dc-assistant-text').last().textContent()).includes('收到第20轮'));

  // 3) 慢流式首段在整轮完成前可见，思考与工具过程都在消息流气泡里
  await input.fill('chat-slow 请流式回复');
  const tSlow = Date.now();
  await sendBtn.click();
  assert.equal(await input.inputValue(), '');
  const firstChunk = workspace.locator('.chat-row.assistant').last().locator('.dc-assistant-text');
  await page.waitForFunction(() => {
    const rows = [...document.querySelectorAll('#chat-list .chat-row.assistant .dc-assistant-text')];
    return rows.at(-1)?.textContent?.includes('第一段已经实时可见');
  }, null, { timeout: 2000 });
  const firstChunkMs = Date.now() - tSlow;
  const lastRow = workspace.locator('.chat-row.assistant').last();
  assert.equal(await lastRow.locator('.dc-thinking').evaluate(n => n.open), true);
  await lastRow.locator('.dc-turn-status', { hasText: '已完成' }).waitFor({ timeout: 15000 });
  const completedMs = Date.now() - tSlow;
  assert(firstChunkMs < completedMs - 800, `慢流式首段 ${firstChunkMs}ms 可见，早于整轮完成(${completedMs}ms)至少 800ms`);
  await page.waitForFunction(() => {
    const rows = [...document.querySelectorAll('#chat-list .chat-row.assistant .dc-assistant-text')];
    return rows.at(-1)?.textContent === '第一段已经实时可见；第二段继续生成；第三段马上完成。';
  });
  assert.doesNotMatch(await lastRow.textContent(), /先想|慢慢说/);
  const progress = lastRow.locator('.dc-thinking');
  assert.equal(await progress.evaluate(n => n.open), false);
  await progress.locator('summary').press('Enter');
  assert.equal(await progress.evaluate(n => n.open), true);
  await progress.locator('summary').press('Space');
  assert.equal(await progress.evaluate(n => n.open), false);
  const composerBox = await page.locator('.composer-wrap').boundingBox();
  const thinkingBox = await lastRow.locator('.dc-thinking').boundingBox();
  assert(thinkingBox.y < composerBox.y, '思考块在输入框上方的消息流内');
  assert.equal(await page.locator('.composer-wrap .dc-tool, .composer-wrap .dc-thinking').count(), 0);

  await input.fill('chat-tool 请调用工具并回答');
  await sendBtn.click();
  await page.waitForFunction(() => {
    const rows = [...document.querySelectorAll('#chat-list .chat-row.assistant')];
    return rows.at(-1)?.querySelectorAll('.dc-tool').length === 1 && rows.at(-1)?.querySelector('.dc-assistant-text')?.textContent?.includes('chat-tool');
  });
  const toolRow = workspace.locator('.chat-row.assistant').last();
  assert.match(await toolRow.locator('.dc-tool summary').textContent(), /工具 · read · 已完成/);

  // 4) 断网中断与刷新恢复：无重复气泡、正文完整
  await input.fill('chat-slow 断线恢复验证-uniqueA');
  await sendBtn.click();
  await page.waitForFunction(() => [...document.querySelectorAll('#chat-list .chat-row.assistant .dc-assistant-text')].at(-1)?.textContent?.includes('第一段'));
  const assistantCountBeforeDrop = await workspace.locator('.chat-row.assistant').count();
  await context.setOffline(true);
  await sleep(1100);
  await context.setOffline(false);
  await page.waitForFunction(() => {
    const rows = [...document.querySelectorAll('#chat-list .chat-row.assistant .dc-assistant-text')];
    return rows.at(-1)?.textContent === '第一段已经实时可见；第二段继续生成；第三段马上完成。';
  });
  assert.equal(await workspace.locator('.chat-row.user', { hasText: 'chat-slow 断线恢复验证-uniqueA' }).count(), 1);
  assert.equal(await workspace.locator('.chat-row.assistant').count(), assistantCountBeforeDrop, '断线重连不重复插入气泡');

  await input.fill('chat-slow 刷新中断恢复-uniqueB');
  await sendBtn.click();
  await page.waitForFunction(() => [...document.querySelectorAll('#chat-list .chat-row.assistant .dc-assistant-text')].at(-1)?.textContent?.includes('第一段'));
  await page.reload();
  await page.locator('[data-mode-jump="workspace"]').click();
  await page.waitForFunction(() => [...document.querySelectorAll('#chat-list .chat-row.assistant .dc-assistant-text')].at(-1)?.textContent === '第一段已经实时可见；第二段继续生成；第三段马上完成。');
  assert.equal(await workspace.locator('.chat-row.user', { hasText: 'chat-slow 刷新中断恢复-uniqueB' }).count(), 1);

  // 5) 发送失败恢复：未改动自动回填；已输入新草稿绝不覆盖；POST 未完成时输入已清空
  await page.route('**/api/projects/**/direct-chat/messages', async route => {
    await sleep(850);
    await route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ error: '模拟提交失败500' }) });
  });
  await input.fill('自动回填草稿A');
  await sendBtn.click();
  assert.equal(await input.inputValue(), '', '失败请求未返回时输入框已清空');
  await page.waitForFunction(() => document.querySelector('#chat-input')?.value === '自动回填草稿A', null, { timeout: 5000 });

  await input.fill('恢复条原文B');
  await sendBtn.click();
  assert.equal(await input.inputValue(), '');
  await sleep(180);
  await input.fill('用户新输入草稿C不覆盖');
  await workspace.locator('.dc-recovery').waitFor({ state: 'visible' });
  assert.equal(await input.inputValue(), '用户新输入草稿C不覆盖', '失败恢复绝不覆盖新草稿');
  assert((await workspace.locator('.dc-recovery').innerText()).length > 0);
  await workspace.locator('[data-dc-recover]').click();
  assert.equal(await input.inputValue(), '恢复条原文B\n用户新输入草稿C不覆盖', '先恢复未发原文，再保留后续草稿');
  await page.unroute('**/api/projects/**/direct-chat/messages');

  // 6) 停止、失败后重试（不重复用户气泡）、空正文回复不锁
  await input.fill('chat-hold 浏览器停止验证');
  await sendBtn.click();
  const holdRow = workspace.locator('.chat-row.assistant').last();
  await holdRow.locator('.dc-assistant-text', { hasText: '已输出第一段' }).waitFor();
  await holdRow.getByRole('button', { name: '停止本轮' }).click();
  await holdRow.locator('.dc-turn-status', { hasText: '已停止' }).waitFor();
  await input.fill('停止后立刻再聊');
  await sendBtn.click();
  await workspace.locator('.chat-row.assistant .dc-assistant-text', { hasText: '停止后立刻再聊' }).last().waitFor();

  await input.fill('chat-fail-once:browser1 失败后重试');
  await sendBtn.click();
  const failRow = workspace.locator('.chat-row.assistant').last();
  await failRow.locator('.dc-turn-status', { hasText: '运行失败' }).waitFor();
  await failRow.getByRole('button', { name: '重试本轮' }).click();
  await workspace.locator('.dc-assistant-text', { hasText: '重试后成功回复' }).last().waitFor();
  assert.equal(await workspace.locator('.chat-row.user', { hasText: 'chat-fail-once:browser1 失败后重试' }).count(), 1, '重试不复制用户消息气泡');

  await input.fill('chat-empty 空回复也不卡');
  await sendBtn.click();
  await workspace.locator('.dc-placeholder:visible', { hasText: '可以直接发送下一句' }).waitFor();
  await input.fill('空回复之后的下一句');
  await sendBtn.click();
  await workspace.locator('.chat-row.assistant .dc-assistant-text', { hasText: '空回复之后的下一句' }).last().waitFor();

  // 7) 逐次确认：批准前 0 进程，批准后真实运行；拒绝不锁；只读禁止发送
  await setPolicy('apix', 'ask_approval');
  await page.locator('#new-conversation').click();
  await page.locator('#session-agent').selectOption('runtime:pi');
  await input.fill('需要审批的聊天消息');
  await sendBtn.click();
  assert.equal(await input.inputValue(), '');
  const approvalRow = workspace.locator('.chat-row.assistant').last();
  await approvalRow.getByRole('button', { name: '批准并运行' }).waitFor();
  const threadsAfterApprovalNew = (await fixture.request(`/api/projects/${fixture.projectId}/direct-chat/threads`)).threads;
  const approvalThread = threadsAfterApprovalNew.find(t => t.title.includes('需要审批')) ?? threadsAfterApprovalNew[0];
  await sleep(500);
  assert.equal(spawnsForThread(approvalThread.id).length, 0, '审批前未启动任何 CLI 进程');
  await approvalRow.getByRole('button', { name: '批准并运行' }).click();
  await workspace.locator('.chat-row.assistant .dc-assistant-text', { hasText: '需要审批的聊天消息' }).last().waitFor();

  await input.fill('这条会被用户拒绝');
  await sendBtn.click();
  const rejectRow = workspace.locator('.chat-row.assistant').last();
  await rejectRow.getByRole('button', { name: '拒绝', exact: true }).click();
  await rejectRow.locator('.dc-turn-status', { hasText: '已停止' }).waitFor();
  assert.equal(spawnsForThread(approvalThread.id).length, 1, '拒绝后未新增进程');
  await rejectRow.locator('[data-dc-retry]').click();
  const replaced = workspace.locator('.chat-row.assistant', { hasText: '已被重试取代' });
  await replaced.waitFor();
  assert.equal(await replaced.locator('[data-dc-retry]').count(), 0);
  await approvalRow.locator('[data-dc-approve]').click();
  await approvalRow.locator('.dc-assistant-text', { hasText: '这条会被用户拒绝' }).waitFor();
  assert.equal(spawnsForThread(approvalThread.id).length, 2);
  assert.equal(await workspace.locator('[data-dc-retry]').count(), 0);
  assert.equal((await fixture.request('/api/snapshot')).tasks.length, 0, '审批直聊也不产生看板任务');

  await setPolicy('runtime:omp', 'ask_approval');
  await page.locator('#new-conversation').click();
  await page.locator('#session-agent').selectOption('runtime:omp');
  await input.fill('跨会话工具确认');
  await sendBtn.click();
  await approvalRow.locator('[data-dc-approve]').click();
  const heading = workspace.locator('.conversation-switcher-heading span', { hasText: '等待工具授权' });
  const pending = workspace.locator('[data-select-thread]', { hasText: '等待工具授权' });
  await heading.waitFor();
  await workspace.locator(`[data-select-thread="${approvalThread.id}"]`).click();
  await replaced.waitFor();
  await heading.waitFor({state: 'hidden'});
  await pending.waitFor();
  await page.reload();
  await page.locator('[data-mode-jump="workspace"]').click();
  await replaced.waitFor();
  assert.equal(await replaced.locator('[data-dc-retry]').count(), 0);
  await pending.waitFor();
  assert.doesNotMatch(await pending.innerText(), /run_command|math\.test|隐藏参数/);
  await pending.click();
  await heading.waitFor();
  await workspace.locator('.dc-foot-note:focus').waitFor();
  await workspace.locator('[data-dc-permission][data-allow="yes"]').click();
  await approvalRow.locator('.dc-assistant-text', { hasText: '通过' }).waitFor();
  await pending.waitFor({state: 'hidden'});
  await heading.waitFor({state: 'hidden'});

  await setPolicy('apix', 'full_access');
  await setPolicy('runtime:pi', 'read_only');
  await page.locator('#new-conversation').click();
  await page.locator('#session-agent').selectOption('runtime:pi');
  await page.locator('#session-agent-status').filter({ hasText: '只读' }).waitFor();
  assert(await sendBtn.isDisabled(), '只读权限下发送按钮禁用');
  await setPolicy('runtime:pi', 'full_access');

  // 8) 老任务 unknown：引导开启新直聊，不被锁死；显式开发任务仍走真实任务审批/运行管线
  const legacyTask = await fixture.request('/api/agent-sessions/turns', { projectId: fixture.projectId, conversationId: null, agentId: 'runtime:pi', prompt: 'chat-hold 老任务unknown引导' });
  for (let i = 0; i < 200; i++) {
    const d = await fixture.request(`/api/tasks/${legacyTask.taskId}/details`);
    if (d.runs.some(r => r.status === 'running')) break;
    await sleep(50);
  }
  await fixture.restart();
  const legacyDetails = await fixture.request(`/api/tasks/${legacyTask.taskId}/details`);
  assert.equal(legacyDetails.task.status, 'unknown');

  await page.reload();
  await page.locator('[data-mode-jump="workspace"]').click();
  await page.locator(`[data-select-conversation="${legacyTask.conversationId}"]`).click();
  await workspace.locator('.dc-unknown-banner').waitFor({ state: 'visible' });
  assert(await sendBtn.isDisabled(), '老 unknown 任务式提交有明确保护');
  assert(await page.locator('#session-agent').isDisabled());
  assert.match(await input.getAttribute('aria-label'), /Pi/i);
  await input.fill('旧任务专用');
  await workspace.getByRole('button', { name: '开启新外部直聊' }).click();
  await page.locator('#session-agent').selectOption('runtime:pi');
  assert.equal(await input.inputValue(), '');
  await input.fill('新建直聊专用');
  await page.reload();
  await page.locator('[data-mode-jump="workspace"]').click();
  await page.locator('#session-agent').selectOption('runtime:pi');
  assert.equal(await input.inputValue(), '新建直聊专用');
  assert(!(await sendBtn.isDisabled()), '一键开启新直聊后立即可发送');
  await input.fill('老 unknown 之后的新对话消息');
  await sendBtn.click();
  await workspace.locator('.chat-row.assistant .dc-assistant-text', { hasText: '老 unknown 之后的新对话消息' }).last().waitFor();
  assert.equal((await fixture.request(`/api/tasks/${legacyTask.taskId}/details`)).task.status, 'unknown', '老任务不被擅自重放或改写');

  await page.locator('#new-dev-task').click();
  const dialog = page.locator('.dc-dev-task-dialog[open]');
  await dialog.locator('select[name="agent"]').selectOption('runtime:pi');
  await dialog.locator('textarea[name="prompt"]').fill('显式开发任务浏览器验证');
  await dialog.getByRole('button', { name: '创建开发任务' }).click();
  await dialog.waitFor({ state: 'hidden' });
  for (let i = 0; i < 200; i++) {
    const snap = await fixture.request('/api/snapshot');
    const t = snap.tasks.find(item => item.prompt === '显式开发任务浏览器验证');
    if (t && t.status === 'completed') break;
    await sleep(60);
  }
  const finalSnapshot = await fixture.request('/api/snapshot');
  const devTaskRow = finalSnapshot.tasks.find(item => item.prompt === '显式开发任务浏览器验证');
  assert(devTaskRow && devTaskRow.conversation_id, '显式开发任务仍创建真实任务');
  assert(finalSnapshot.runs.some(r => r.task_id === devTaskRow.id), '显式开发任务仍产生真实 Run');

  // 9) 13 主题与 390px 窄屏：真实外观系统 storage 事件切换 + 无横向溢出
  await page.locator('#new-conversation').click();
  await page.locator('#session-agent').selectOption('runtime:pi');
  await input.fill('chat-tool 主题适配工具气泡');
  await sendBtn.click();
  await page.waitForFunction(() => [...document.querySelectorAll('#chat-list .chat-row.assistant')].at(-1)?.querySelector('.dc-tool')?.textContent?.includes('已完成') || [...document.querySelectorAll('#chat-list .dc-tool summary')].at(-1)?.textContent?.includes('已完成'));

  const themes = ['light', 'graphite', 'midnight', 'matcha', 'mocha', 'sakura', 'tokyo', 'oled', 'monochrome', 'swiss', 'native', 'monodeck', 'obsidian'];
  for (const theme of themes) {
    await page.evaluate(key => {
      const raw = JSON.parse(localStorage.getItem('apix.workspace.appearance.v1') || '{}');
      raw.theme = key; raw.followSystem = false;
      localStorage.setItem('apix.workspace.appearance.v1', JSON.stringify(raw));
      window.dispatchEvent(new StorageEvent('storage', { key: 'apix.workspace.appearance.v1' }));
    }, theme);
    await sleep(60);
    await page.setViewportSize({ width: 1440, height: 960 });
    const wideOverflow = await page.evaluate(() => document.documentElement.scrollWidth > innerWidth + 1);
    assert(!wideOverflow, `主题 ${theme} 1440px 无横向溢出`);
    await page.setViewportSize({ width: 390, height: 844 });
    await sleep(40);
    const narrow = await page.evaluate(() => ({
      docOk: document.documentElement.scrollWidth <= innerWidth + 1,
      sendRect: (() => { const r = document.querySelector('#chat-form .send-button')?.getBoundingClientRect(); return r ? { left: r.left, right: r.right, width: r.width } : null; })(),
      composerRect: (() => { const r = document.querySelector('#chat-form')?.getBoundingClientRect(); return r ? { left: r.left, right: r.right } : null; })(),
    }));
    assert(narrow.docOk, `主题 ${theme} 390px 文档无横向溢出`);
    assert(narrow.sendRect && narrow.sendRect.left >= 0 && narrow.sendRect.right <= 390, `主题 ${theme} 390px 发送按钮在视口内`);
  }
  await page.screenshot({ path: join(outDir, 'direct-chat-390.png'), fullPage: false });
  await page.setViewportSize({ width: 1440, height: 960 });

  assert.equal((await fixture.request('/api/snapshot')).tasks.filter(t => t.prompt !== '显式开发任务浏览器验证' && t.prompt !== 'chat-hold 老任务unknown引导').length, 0);
  assert.equal(taskApprovals.length, 0, '直聊从未调用旧任务审批接口');
  assert.deepEqual(pageErrors, [], '浏览器 pageerror 为 0');
  assert.deepEqual(consoleErrors, [], '浏览器 console.error 为 0');
  assert.deepEqual(httpErrors, [], '意外 HTTP 4xx/5xx 为 0');
  console.log('通过 外部直聊真实浏览器验收：20轮、即发即清、慢流式首段、思考/工具入消息流、断线/刷新无重复、失败草稿保护、停止/重试、审批/只读、老unknown引导、显式任务可达、13主题+390px。');
} finally {
  await browser?.close();
  await fixture.close();
}
