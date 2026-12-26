import assert from 'node:assert/strict';
import http from 'node:http';
import { existsSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { startDeliveryFixture } from '../../test/delivery-fixture.mjs';
import { listenFixtureHttp } from '../../test/service-diagnostics.mjs';

// 离线浏览器验收：真实 server.mjs + 本机 SSE 模拟供应商，不访问外部服务、不产生模型费用。
process.env.PLAYWRIGHT_BROWSERS_PATH ||= 'D:/DevCache/ms-playwright';
let playwrightModule;
for (const candidate of [process.env.APIX_PLAYWRIGHT_MODULE, 'playwright', join(process.cwd(), 'node_modules', 'playwright', 'index.mjs'), 'E:/Projects/wyy/ApiX-Control-Center/node_modules/playwright/index.mjs'].filter(Boolean)) {
  try {
    playwrightModule = await import(isAbsolute(candidate) && candidate.endsWith('.mjs') ? pathToFileURL(candidate).href : (existsSync(candidate) ? pathToFileURL(candidate).href : candidate));
    break;
  } catch { /* try next */ }
}
if (!playwrightModule) throw new Error('未找到 Playwright 模块；可设置 APIX_PLAYWRIGHT_MODULE');
const chromium = playwrightModule.chromium || playwrightModule.default?.chromium;
const executablePath = [
  process.env.APIX_BROWSER_EXECUTABLE,
  'D:/DevCache/ms-playwright/chromium-1259/chrome-win64/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
].filter(Boolean).find(p => existsSync(p));

const sleep = ms => new Promise(r => setTimeout(r, ms));
const frame = value => `data: ${JSON.stringify(value)}\n\n`;
const outputDelta = delta => ({ type: 'response.output_text.delta', delta });
const summaryDelta = delta => ({ type: 'response.reasoning_summary_text.delta', delta });
const completed = full => ({ type: 'response.completed', response: { status: 'completed', output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: full }] }] } });

function rawDecision(obj) { return JSON.stringify(obj); }
const finishText = text => rawDecision({ action: 'finish', outcome: 'completed', message: text });

// 模拟模型脚本队列：每次 LLM 推理请求消费一个脚本。
const scripts = [];
let inFlight = 0;
const model = http.createServer(async (req, res) => {
  let raw = '';
  for await (const chunk of req) raw += chunk;
  let body = {};
  try { body = JSON.parse(raw); } catch { /* ignore */ }
  const input = String(body.input ?? body.messages?.at(-1)?.content ?? '');
  res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache' });
  const write = ev => { if (!res.destroyed) res.write(frame(ev)); };
  if (input.startsWith('APIX_CONNECTION_TEST')) {
    const nonce = (input.match(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/) ?? [])[0] ?? 'nonce';
    const text = JSON.stringify({ nonce });
    write(outputDelta(text)); write(completed(text)); res.end(); return;
  }
  if (input.startsWith('APIX_COMPACT_JSON')) {
    const text = rawDecision({ summary: '离线摘要', constraints: [] });
    write(outputDelta(text)); write(completed(text)); res.end(); return;
  }
  const script = scripts.shift();
  if (!script) {
    const text = finishText('离线兜底回复');
    write(outputDelta(text)); write(completed(text)); res.end(); return;
  }
  inFlight++;
  try { await script({ write, res }); } catch (e) { console.error('模型脚本异常', e); }
  finally { inFlight--; if (!res.writableEnded) res.end(); }
});

// 慢速把 JSON 决策切片吐出，保证浏览器能观察到中间态。
async function streamJson({ write }, obj, { step = 6, delay = 35, gate } = {}) {
  const full = typeof obj === 'string' ? obj : rawDecision(obj);
  for (let i = 0; i < full.length; i += step) {
    if (gate && i >= gate.after && gate.reached && !gate.reached.done) await gate.wait;
    write(outputDelta(full.slice(i, i + step)));
    await sleep(delay);
  }
  write(completed(full));
}
function pushFastReply(text, summary) {
  scripts.push(async ({ write }) => {
    if (summary) write(summaryDelta(summary));
    const full = finishText(text);
    for (let i = 0; i < full.length; i += 14) { write(outputDelta(full.slice(i, i + 14))); await sleep(4); }
    write(completed(full));
  });
}

const outDir = join(process.env.TEMP || process.env.TMP || '.', 'opencode', 'apix-beta2-stream-verify');
await mkdir(outDir, { recursive: true });

const fixture = await startDeliveryFixture({
  startupMs: 30000,
  setup: async project => {
    await writeFile(join(project, 'slow.cjs'), "setTimeout(() => console.log('SLOW_COMMAND_OK'), 8000)");
    await writeFile(join(project, 'note.txt'), 'STREAM_FIXTURE_NOTE\n', 'utf8');
  },
});
let browser;
const pageErrors = [];
const consoleErrors = [];
let page, session;
const checked = [];

try {
  const modelPort = await listenFixtureHttp(model);
  await fixture.request('/api/manager/settings', { baseUrl: `http://127.0.0.1:${modelPort}/v1`, model: 'offline-stream-fixture', apiType: 'openai-responses', apiKeyEnv: '' });
  // 避免项目启动探针抢占脚本队列：清空启动期间触发的请求脚本。
  scripts.length = 0;

  // 先通过 API 建会话并等启动探测稳定。
  session = await fixture.request('/api/assistant/sessions', { projectId: fixture.projectId });
  await sleep(300);
  scripts.length = 0;

  browser = await chromium.launch({ headless: true, ...(executablePath ? { executablePath } : {}) });
  const context = await browser.newContext({ viewport: { width: 1440, height: 960 } });
  page = await context.newPage();
  await fixture.authorize(page);
  await context.addInitScript(({ p, s }) => {
    localStorage.setItem('apix.selectedProject', p);
    localStorage.setItem('apix.assistant.' + p, s);
  }, { p: fixture.projectId, s: session.id });
  page.on('pageerror', e => pageErrors.push(e.message));
  page.on('console', msg => { if (msg.type() === 'error') consoleErrors.push(msg.text()); });
  await page.goto(fixture.origin);
  const input = page.locator('#assistant-input');
  await input.waitFor({ state: 'visible' });
  // 确保进入主对话页面并选中目标会话。
  await page.evaluate(id => { document.dispatchEvent(new CustomEvent('apix:open-assistant', { detail: id })); }, session.id);
  await page.waitForFunction(id => document.querySelector('#assistant-input') && localStorage.getItem('apix.assistant.' + localStorage.getItem('apix.selectedProject')) === id, session.id, { timeout: 15000 });

  // 0. 独立思考条已从输入框上方移除。
  assert.equal(await page.locator('#assistant-thinking').count(), 0, '不应保留输入框上方 #assistant-thinking');
  checked.push('removed-independent-thinking-bar');

  // 1. 慢流式正文与供应商公开摘要：完成前正文已逐字可见；完成后正式替换并可折叠回看。
  const slowFull = '你好呀！这是一段实时可见的慢流式正文，用来验证逐字上屏与公开摘要。';
  const slowGate = { after: 58, done: false, wait: null };
  slowGate.wait = new Promise(resolve => { slowGate.release = () => { slowGate.done = true; resolve(); }; });
  scripts.push(async ({ write }) => {
    write(summaryDelta('先理解用户的问候'));
    await sleep(80);
    write(summaryDelta('，然后用自然语言回复。'));
    const full = finishText(slowFull);
    for (let i = 0; i < full.length; i += 5) {
      if (i >= slowGate.after && !slowGate.done) await slowGate.wait;
      write(outputDelta(full.slice(i, i + 5)));
      await sleep(45);
    }
    write(completed(full));
  });
  await input.fill('你好');
  const t0 = Date.now();
  await page.locator('#assistant-form button[type="submit"]').click();
  await page.waitForFunction(() => document.querySelector('#assistant-input').value === '', null, { timeout: 1000 });
  assert(Date.now() - t0 < 1000, '发送后输入框应立即清空');
  await page.locator('.assistant-message.from-user').filter({ hasText: '你好' }).first().waitFor({ state: 'visible', timeout: 2000 });
  const liveText = page.locator('.assistant-live-text');
  await liveText.waitFor({ state: 'visible', timeout: 8000 });
  await page.waitForFunction(() => (document.querySelector('.assistant-live-text')?.textContent || '').length >= 4, null, { timeout: 5000 });
  const midText = await liveText.textContent();
  assert(slowFull.startsWith(midText), `预览文本应为最终正文的真前缀，实际：${midText}`);
  // 此时模型尚未吐完尾段，正文已经在消息流内可见。
  assert.equal(await liveText.isVisible(), true);
  const liveInTurn = await page.evaluate(() => {
    const node = document.querySelector('.assistant-live-message');
    return Boolean(node && node.closest('#assistant-transcript') && node.closest('.assistant-turn'));
  });
  assert(liveInTurn, '流式正文应渲染在上方消息流的助手回合内');
  assert.equal(await page.locator('#assistant-transcript > article').first().evaluate(el => el.classList.contains('from-user')), true);
  await page.locator('.assistant-public-summary p').first().waitFor({ state: 'visible' });
  assert.match(await page.locator('.assistant-public-summary').first().textContent(), /先理解用户的问候/);
  checked.push('slow-body-visible-before-finish');
  slowGate.release();

  await page.locator('.chat-content').filter({ hasText: slowFull }).first().waitFor({ state: 'visible', timeout: 20000 });
  await page.waitForFunction(() => !document.querySelector('.assistant-live-message') && document.querySelector('#assistant-status-text')?.textContent === '本轮完成', null, { timeout: 15000 });
  assert.equal(await page.locator('.chat-content', { hasText: slowFull }).count(), 1, '正式回复落库后流式预览必须被替换且正文唯一');
  const summaryFold = page.locator('.assistant-summary-fold').first();
  await summaryFold.waitFor({ state: 'visible' });
  assert.equal(await summaryFold.evaluate(d => d.open), false, '完成后的公开摘要默认折叠');
  await summaryFold.locator('summary').click();
  assert.equal(await summaryFold.evaluate(d => d.open), true, '公开摘要支持手动展开回看');
  checked.push('provider-summary-persisted-collapsible');

  // 普通闲聊完成态无契约/待验收常驻噪音。
  const s1 = await fixture.request('/api/assistant/sessions/' + session.id);
  assert.equal(s1.status, 'completed');
  assert.equal(s1.completionReview, null);
  assert.equal(await page.locator('#assistant-resume-bar').isVisible(), false);
  assert.equal(await page.locator('#assistant-error').textContent(), '');
  checked.push('no-contract-noise-after-greeting');

  // 2. 工具调用与公开进度在消息内实时可见、可折叠回看。
  scripts.push(async ({ write }) => {
    const full = rawDecision({ action: 'tool', tool: 'list_files', args: { path: '.' }, message: '先查看项目目录里有哪些文件' });
    for (let i = 0; i < full.length; i += 4) { write(outputDelta(full.slice(i, i + 4))); await sleep(30); }
    write(completed(full));
  });
  pushFastReply('看到项目里已有 note.txt，回答完毕。');
  await input.fill('帮我看看目录结构');
  await input.press('Enter');
  await page.waitForFunction(() => (document.querySelector('.assistant-public-note')?.textContent || '').includes('先查看项目目录'), null, { timeout: 10000 });
  const noteInTurn = await page.evaluate(() => {
    const node = [...document.querySelectorAll('.assistant-public-note')].find(n => n.textContent.includes('先查看项目目录'));
    return Boolean(node && node.closest('#assistant-transcript') && node.closest('.assistant-turn'));
  });
  assert(noteInTurn, '公开进度说明应在消息流的助手消息内');
  assert.match(await page.locator('#assistant-transcript').innerText(), /你好呀！.*帮我看看目录结构.*先查看项目目录/s);
  await page.getByText('看到项目里已有 note.txt，回答完毕。', { exact: true }).waitFor({ state: 'visible', timeout: 20000 });
  const lastRecords = page.locator('.assistant-turn .assistant-run-records').last();
  const beforeOpen = await lastRecords.evaluate(d => d.open);
  await lastRecords.locator(':scope > summary').click();
  assert.equal(await lastRecords.evaluate(d => d.open), !beforeOpen, '执行记录折叠开关应可切换');
  if (!(await lastRecords.evaluate(d => d.open))) { await lastRecords.locator(':scope > summary').click(); }
  assert.equal(await lastRecords.evaluate(d => d.open), true);
  assert.match(await lastRecords.textContent(), /list_files/);
  checked.push('tool-calls-and-progress-in-message');

  // 本机真实进程运行期间刷新，延迟 POST 回执，覆盖轮询先看到正式消息的情况。
  scripts.push(async ({ write }) => streamJson({ write }, {
    action: 'tool', tool: 'run_command', args: { executable: 'node', args: ['slow.cjs'], timeoutMs: 20000 }, message: '执行本地慢检查'
  }, { step: 20, delay: 10 }));
  pushFastReply('慢检查结束。');
  const transcript = page.locator('#assistant-transcript');
  const checkOrder = async (...parts) => {
    const text = await transcript.innerText();
    let last = -1;
    for (const part of parts) {
      const index = text.indexOf(part);
      assert(index > last, `${part} 顺序有误或不可见 ${text}`);
      last = index;
    }
    assert.doesNotMatch(text, /task_baseline|context_budget|已记录本次上下文占用|任务已开始/);
  };
  const url = `**/api/assistant/sessions/${session.id}/channel-messages`;
  await page.route(url, async route => {
    const response = await route.fetch();
    await sleep(2400);
    await route.fulfill({ response });
  }, { times: 1 });
  await input.fill('运行本地慢检查');
  await input.press('Enter');
  await transcript.locator('.assistant-local-send').waitFor();
  await checkOrder('看到项目里已有 note.txt', '运行本地慢检查');
  await transcript.locator('.assistant-tool-start').filter({ hasText: 'slow.cjs' }).waitFor({ timeout: 10000 });
  await transcript.getByText('命令已启动', { exact: true }).waitFor({ timeout: 15000 });
  for (const reload of [false, true]) {
    if (reload) await page.reload();
    await transcript.locator('.assistant-tool-start').filter({ hasText: 'slow.cjs' }).waitFor({ timeout: 5000 });
    await checkOrder('看到项目里已有 note.txt', '运行本地慢检查', '执行本地慢检查', 'node slow.cjs');
    assert.equal(await transcript.locator('.from-user').filter({ hasText: '运行本地慢检查' }).count(), 1);
    const state = await fixture.request('/api/assistant/sessions/' + session.id);
    assert(state.events.some(e => e.kind === 'command_identity'));
    assert(!state.events.some(e => e.kind === 'command_finished'));
  }
  await page.getByText('慢检查结束。', { exact: true }).waitFor({ timeout: 25000 });
  await checkOrder('运行本地慢检查', 'node slow.cjs', 'SLOW_COMMAND_OK', '慢检查结束。');
  pushFastReply('第二轮已读。');
  await input.fill('你好，第二轮');
  await input.press('Enter');
  await page.getByText('第二轮已读。', { exact: true }).waitFor();
  await page.reload();
  await page.getByText('第二轮已读。', { exact: true }).waitFor();
  const history = transcript.locator('details[data-execution-record]').filter({ hasText: 'slow.cjs' }).first();
  if (!await history.evaluate(d => d.open)) await history.locator(':scope > summary').click();
  await checkOrder('运行本地慢检查', 'node slow.cjs', 'SLOW_COMMAND_OK', '慢检查结束。', '你好，第二轮', '第二轮已读。');
  checked.push('slow-command-late-ack-refresh-two-turns');

  // 3. 权限审批与风险提示可查回归（真实写入前必须批准，拒绝后不写文件）。
  // 提升权限确认只接受文案正确的 confirm，其余弹窗一律拒绝并记录（见 escalation-dialog.mjs）。
  const {watchEscalationConfirm} = await import('./escalation-dialog.mjs');
  const escalation = watchEscalationConfirm(page);
  await page.locator('#assistant-execution-mode').selectOption('ask_approval');
  await page.locator('#assistant-mode-hint').waitFor({ state: 'visible' });
  assert.match(await page.locator('#assistant-mode-hint').textContent(), /确认|费用/);
  scripts.push(async ({ write }) => {
    await streamJson({ write }, { action: 'tool', tool: 'write_file', args: { path: 'approval-target.txt', content: 'SHOULD_NOT_EXIST' }, message: '申请写入文件用于权限回归测试' }, { step: 10, delay: 10 });
  });
  await input.fill('请修改文件写入 approval-target.txt');
  await input.press('Enter');
  await page.locator('#assistant-open-request').waitFor({ state: 'visible', timeout: 15000 });
  assert.match(await page.locator('#assistant-open-request').textContent(), /待批准/);
  await page.locator('#assistant-open-request').click();
  await page.locator('#assistant-dialog[open]').waitFor({ state: 'visible' });
  // ISS-019.2：审批详情分成「人类摘要 / 工具徽标 / 原始参数 JSON」三段，不再把写给模型的说明粘成一串。
  const options = page.locator('#assistant-options');
  const approvalSummary = (await options.locator(':scope > strong').innerText()).trim();
  assert.match(approvalSummary, /写入.*项目文件/, `审批摘要应是人类可读的一句话：${approvalSummary}`);
  assert.equal(approvalSummary.includes('expectedSha256'), false, '写给模型的约束话术不得出现在摘要位置');
  const approvalTool = (await options.locator('.approval-tool-name').innerText()).trim();
  assert.match(approvalTool, /^工具：write_file( · 版本 \d+)?$/, `工具名应独立成徽标：${approvalTool}`);
  const approvalArgs = await options.locator(':scope > pre').innerText();
  const parsedArgs = JSON.parse(approvalArgs);
  assert.equal(parsedArgs.path, 'approval-target.txt', '原始参数应以 JSON 原样展示');
  assert.deepEqual(Object.keys(parsedArgs).sort(), ['content', 'path']);
  assert.equal(await options.locator(':scope > details.approval-tool-raw > summary').innerText(), '模型可见的工具说明');
  pushFastReply('好的，已按你的拒绝取消写入，没有修改文件。');
  await page.locator('#assistant-deny').click();
  await page.getByText('好的，已按你的拒绝取消写入，没有修改文件。', { exact: true }).waitFor({ state: 'visible', timeout: 15000 });
  assert.equal(existsSync(join(fixture.project, 'approval-target.txt')), false, '拒绝审批后不得写入文件');
  // 提升权限：先取消（必须回到原档且不写入任何权限），再确认（文案正确才放行）。
  const permissionPosts = [];
  const trackPermissions = request => { if (request.method() === 'POST' && request.url().includes('/api/permissions')) permissionPosts.push(request.url()); };
  page.on('request', trackPermissions);
  escalation.dismissNext();
  await page.locator('#assistant-execution-mode').selectOption('full_access');
  assert.equal(await page.locator('#assistant-execution-mode').inputValue(), 'ask_approval', '取消提升后执行方式必须回到原档');
  assert.equal(escalation.dismissed.length, 1, '取消路径应弹过一次提升权限确认');
  assert.match(await page.locator('#assistant-mode-hint').innerText(), /逐次确认/, '取消后风险提示仍应是逐次确认');
  assert.deepEqual(permissionPosts, [], '取消提升不得写入任何权限变更');
  await page.locator('#assistant-execution-mode').selectOption('full_access');
  assert.equal(await page.locator('#assistant-execution-mode').inputValue(), 'full_access');
  assert.equal(escalation.accepted.length, 1, '确认路径应弹过一次提升权限确认');
  assert.match(escalation.accepted[0], /逐次确认（请求批准）」提升为「自动执行（完全访问）」/, '提升确认文案必须写清从哪一档到哪一档');
  assert.match(escalation.accepted[0], /选择「取消」将保持/, '提升确认文案必须说明取消语义');
  escalation.assertNoUnexpected();
  // 服务端当前为 full_access：先在主对话切到只读但未发送，再尝试切回自动执行并取消。
  // 必须保持只读、不写入权限、提示待应用与作用范围/生效时机，且刷新轮询后不回跳自动执行。
  const appliedFull = [];
  const trackApply = request => {
    if (request.method() === 'POST' && request.url().includes('/api/permissions')) {
      appliedFull.push(request.postDataJSON());
    }
  };
  page.on('request', trackApply);
  pushFastReply('已按自动执行发送。');
  await input.fill('先让自动执行落盘');
  await input.press('Enter');
  await page.getByText('已按自动执行发送。', { exact: true }).waitFor({ state: 'visible', timeout: 15000 });
  appliedFull.length = 0;
  await page.locator('#assistant-execution-mode').selectOption('read_only');
  assert.equal(await page.locator('#assistant-execution-mode').inputValue(), 'read_only');
  assert.match(await page.locator('#assistant-mode-hint').innerText(), /待应用.*下次发送时写入当前项目/, '待应用提示必须说明作用范围与生效时机');
  escalation.dismissNext();
  await page.locator('#assistant-execution-mode').selectOption('full_access');
  assert.equal(await page.locator('#assistant-execution-mode').inputValue(), 'read_only', '取消提升后必须保留先前待应用的只读选择');
  assert.deepEqual(appliedFull, [], '取消提升不得写入任何权限变更');
  // 等待至少一次轮询刷新，确认不会把只读覆盖回服务端自动执行。
  await page.waitForTimeout(1600);
  assert.equal(await page.locator('#assistant-execution-mode').inputValue(), 'read_only', '刷新事件后不得回跳为自动执行');
  assert.match(await page.locator('#assistant-mode-hint').innerText(), /待应用.*自动执行/, '刷新后仍应保留待应用提示');
  // 真正发送消息时，必须先将待应用的只读选择写入服务端。
  pushFastReply('已按只读模式回复。');
  await input.fill('按只读模式继续');
  await input.press('Enter');
  await page.getByText('已按只读模式回复。', { exact: true }).waitFor({ state: 'visible', timeout: 15000 });
  assert(appliedFull.some(body => body?.mode === 'read_only'), `发送前必须先应用待保存的只读权限：${JSON.stringify(appliedFull)}`);
  page.off('request', trackApply);
  escalation.assertNoUnexpected();
  page.off('request', trackPermissions);
  checked.push('approval-and-risk-hint-preserved');

  // 4. 失败重试不覆盖新输入、幂等不重复；恢复草稿也不覆盖新输入。
  await page.route('**/api/assistant/sessions/*/channel-messages', route => route.fulfill({ status: 503, contentType: 'application/json', body: JSON.stringify({ error: '隔离夹具模拟发送失败' }) }), { times: 1 });
  await input.fill('会失败的消息草稿');
  await input.press('Enter');
  await page.locator('.assistant-local-send.is-failed').waitFor({ state: 'visible', timeout: 8000 });
  assert.equal(await input.inputValue(), '', '乐观清空后失败态也立即清空了原输入');

  await input.fill('用户随后写的新内容');
  await page.locator('[data-restore-draft]').last().click();
  const restoredValue = await input.inputValue();
  assert(restoredValue.includes('用户随后写的新内容') && restoredValue.includes('会失败的消息草稿'), `恢复草稿不得覆盖新输入：${restoredValue}`);

  // 再测一次失败后的直接重试：不覆盖当前输入框中的新草稿，正式消息只落一条。
  await page.route('**/api/assistant/sessions/*/channel-messages', route => route.fulfill({ status: 503, contentType: 'application/json', body: JSON.stringify({ error: '第二次模拟发送失败' }) }), { times: 1 });
  await input.fill('失败后待重试内容XYZ');
  await input.press('Enter');
  await page.locator('.assistant-local-send.is-failed').waitFor({ state: 'visible', timeout: 8000 });
  await input.fill('重试时保留的新输入');
  pushFastReply('收到失败恢复后的消息了。');
  await page.locator('[data-retry-send]').last().click();
  await page.getByText('收到失败恢复后的消息了。', { exact: true }).waitFor({ state: 'visible', timeout: 15000 });
  await page.waitForFunction(() => document.querySelector('#assistant-input').value === '重试时保留的新输入', null, { timeout: 3000 });
  assert.equal(await input.inputValue(), '重试时保留的新输入', '重试成功也不得覆盖用户新输入');
  const officialCount = await page.locator('.assistant-message.from-user:not(.assistant-local-send)', { hasText: '失败后待重试内容XYZ' }).count();
  assert.equal(officialCount, 1, '重试幂等：同一条消息只能有一个正式气泡');
  assert.equal(await page.locator('.assistant-local-send.is-failed').count(), 0);
  checked.push('failure-retry-and-restore-preserve-new-input');
  checked.push('requestid-idempotent-no-duplicate');

  // 清理之前留下的测试草稿，避免干扰后续滚动与主题检查。
  await input.fill('');

  // 5. 防串会话：A 会话慢 POST 未完成时切到 B，A 的乐观气泡与草稿都不进入 B。
  const sessionB = await fixture.request('/api/assistant/sessions', { projectId: fixture.projectId });
  await page.evaluate(id => { document.dispatchEvent(new CustomEvent('apix:open-assistant', { detail: id })); }, session.id);
  await page.getByText('收到失败恢复后的消息了。', { exact: true }).waitFor();
  await page.waitForFunction(() => document.querySelector('#assistant-status-text')?.textContent === '本轮完成' && !document.querySelector('#assistant-form button[type="submit"]').disabled);
  let releaseDelayed;
  const delayed = new Promise(r => { releaseDelayed = r; });
  await page.route('**/api/assistant/sessions/*/channel-messages', async route => { await delayed; await route.continue(); }, { times: 1 });
  pushFastReply('A 会话慢请求已真实落库回复。');
  await input.fill('只在A会话出现的消息');
  await input.press('Enter');
  await page.waitForFunction(() => document.querySelector('#assistant-input').value === '');
  await page.evaluate(id => { document.dispatchEvent(new CustomEvent('apix:open-assistant', { detail: id })); }, sessionB.id);
  await page.waitForFunction(id => localStorage.getItem('apix.assistant.' + localStorage.getItem('apix.selectedProject')) === id, sessionB.id);
  await input.fill('B会话正在输入的草稿');
  await sleep(300);
  assert((await page.locator('#assistant-transcript').textContent()).includes('只在A会话出现的消息') === false, 'A 会话乐观消息不得串到 B');
  releaseDelayed();
  await sleep(1200);
  assert.equal(await input.inputValue(), 'B会话正在输入的草稿', 'A 会话异步完成不得覆盖 B 会话输入');
  assert(!(await page.locator('#assistant-transcript').textContent()).includes('只在A会话出现的消息'), 'A 正式消息返回后仍不得进入 B 视图');
  checked.push('no-cross-session-leak');

  // 回到 A 会话，累计 20 轮普通聊天（你好/test/问答），验证无契约话术、无待验收/错误常驻条、无重复。
  await page.evaluate(id => { document.dispatchEvent(new CustomEvent('apix:open-assistant', { detail: id })); }, session.id);
  await sleep(500);
  const chatReplies = [];
  for (let i = 1; i <= 20; i++) {
    const content = i === 1 ? 'test' : (i % 3 === 0 ? '你好' : (i % 3 === 1 ? '测试一下' : '给我讲个笑话'));
    const reply = `ROUND_${i}_OK 收到普通聊天`;
    chatReplies.push(reply);
    pushFastReply(reply);
    await input.fill(content);
    await input.press('Enter');
    await page.waitForFunction(() => document.querySelector('#assistant-input').value === '', null, { timeout: 1500 });
    await page.getByText(reply, { exact: true }).waitFor({ state: 'visible', timeout: 15000 });
    await fixture.idle(session.id);
    await page.waitForFunction(() => document.querySelector('#assistant-status-text')?.textContent === '本轮完成', null, { timeout: 8000 });
  }
  await page.waitForFunction(() => document.querySelectorAll('.assistant-local-send').length === 0, null, { timeout: 10000 });
  await sleep(600);
  const transcriptText = await page.locator('#assistant-transcript').textContent();
  for (const bad of ['缺少当前代码和契约', '交付尚未通过可信验证', '交付待核对', '验收契约']) assert(!transcriptText.includes(bad), `普通闲聊不应出现：${bad}`);
  assert.equal(await page.locator('#assistant-resume-bar').isVisible(), false);
  assert.equal(await page.locator('#assistant-error').textContent(), '');
  const sAfter20 = await fixture.request('/api/assistant/sessions/' + session.id);
  assert.equal(sAfter20.status, 'completed');
  assert.equal(sAfter20.completionReview, null);
  assert.equal(sAfter20.events.filter(e => e.kind === 'completion_rejected').length, 0);
  checked.push('20-round-casual-chat-no-delivery-noise');

  // 6. 防强制滚底：历史较长时往上滚离底部，流式增量到达不强行拉到底部；手动点“回到底部”才滚回。
  const box = page.locator('#assistant-transcript');
  const scrollable = await box.evaluate(el => el.scrollHeight - el.clientHeight);
  assert(scrollable > 200, '20 轮后消息区应可滚动');
  await box.evaluate(el => { el.scrollTop = 0; });
  await sleep(150);
  let midGateResolve;
  const midGate = { done: false, wait: new Promise(r => { midGateResolve = () => { midGate.done = true; r(); }; }) };
  const longTail = 'B'.repeat(80);
  const gateText = '往上翻阅时新增的流式正文' + longTail;
  scripts.push(async ({ write }) => {
    const full = finishText(gateText);
    // 先吐出包含至少 12 个正文字符的前段，后半段等测试模拟用户上翻后再放行。
    for (let i = 0; i < 64; i += 4) { write(outputDelta(full.slice(i, i + 4))); await sleep(15); }
    await midGate.wait;
    for (let i = 64; i < full.length; i += 4) { write(outputDelta(full.slice(i, i + 4))); await sleep(20); }
    write(completed(full));
  });
  await input.fill('你好');
  await input.press('Enter');
  try { await page.waitForFunction(() => { const n = document.querySelector('.assistant-live-text'); return Boolean(n && n.getBoundingClientRect().height > 0 && (n.textContent || '').length >= 10); }, null, { timeout: 8000 }); } catch (err) { console.error('STEP6 LIVE STATE:', JSON.stringify(await page.evaluate(() => [...document.querySelectorAll('.assistant-live-text')].map(n => ({ len: (n.textContent||'').length, text: n.textContent, rect: n.getBoundingClientRect().toJSON(), display: getComputedStyle(n).display, chain: [...function*(){let p=n;while(p&&p!==document.body){yield p.tagName+(p.className?'.'+String(p.className):'')+(p.tagName==='DETAILS'?'['+p.open+']':'');p=p.parentElement;}}()]}))))); throw err; }
  await box.evaluate(el => { el.scrollTop = 0; el.dispatchEvent(new Event('scroll')); });
  await sleep(200);
  midGateResolve();
  await page.getByText(gateText, { exact: true }).waitFor({ state: 'visible', timeout: 15000 });
  const topAfterStream = await box.evaluate(el => el.scrollTop);
  assert(topAfterStream < 80, `流式更新不应强制滚到底部，当前 scrollTop=${topAfterStream}`);
  await page.locator('#assistant-scroll-bottom').click();
  await page.waitForFunction(() => { const el = document.querySelector('#assistant-transcript'); return el.scrollHeight - el.scrollTop - el.clientHeight < 80; }, null, { timeout: 5000 });
  checked.push('no-forced-scroll-to-bottom');

  if (await page.locator('#page-assistant.show-files').count()) await page.locator('#assistant-files-toggle').click();
  // 7. 13 套主题 × 桌面/390px 窄屏无横向溢出、无脚本报错。
  await page.setViewportSize({ width: 1366, height: 900 });
  await page.locator('#workspace-appearance-open').click();
  const themes = await page.locator('.wa-theme-card').evaluateAll(cards => cards.map(c => c.dataset.theme));
  assert.equal(new Set(themes).size, 13);
  await page.keyboard.press('Escape');
  for (const width of [1366, 390]) {
    await page.setViewportSize({ width, height: width === 390 ? 844 : 900 });
    for (const theme of themes) {
      await page.locator('#workspace-appearance-open').click();
      await page.locator(`#theme-card-${theme}`).click();
      await page.keyboard.press('Escape');
      const overflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1);
      assert.equal(overflow, false, `视口 ${width}px 主题 ${theme} 出现水平溢出`);
    }
    await page.screenshot({ path: join(outDir, `main-chat-${width}.png`), animations: 'disabled' });
  }
  checked.push('13-themes-1366-and-390-no-overflow');

  assert.deepEqual(pageErrors, [], '浏览器 pageerror 应为空：' + pageErrors.join(' | '));
  checked.push('zero-page-errors');
  assert(consoleErrors.every(m => m.includes('503')), '控制台只允许两条测试注入的 503 网络日志：' + consoleErrors.join(' | '));
  assert.equal(consoleErrors.length, 2, '两次注入 503 各产生一条资源加载提示');
  checked.push('only-expected-mock-503-console');
  console.log(JSON.stringify({ passed: checked, count: checked.length, modelRequestsRemainingScripts: scripts.length, pageErrors, consoleErrors, screenshots: outDir, paidModelCalls: 0 }, null, 2));
} catch (e) {
  console.error('FAILED:', e.message, 'PAGE ERRORS:', pageErrors, 'CONSOLE ERRORS:', consoleErrors.slice(0,5));
  try {
    console.error('TRANSCRIPT TAIL:', (await page.locator('#assistant-transcript').textContent())?.slice(-600));
    console.error('LS selected:', await page.evaluate(() => localStorage.getItem('apix.selectedProject')), 'activeClass:', await page.locator('#page-assistant').getAttribute('class'));
    console.error('STATUS TEXT:', await page.locator('#assistant-status-text').textContent(), 'ERROR:', await page.locator('#assistant-error').textContent());
    const ss = await fixture.request('/api/assistant/sessions/' + session.id);
    console.error('SESSION:', ss.status, ss.version, ss.completionReview);
  } catch (d) { console.error('diag failed', d); }
  throw e;
} finally {
  await browser?.close();
  await new Promise(r => { model.closeAllConnections?.(); model.close(() => r()); });
  await fixture.close();
}
