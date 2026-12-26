import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { startDeliveryFixture } from '../../test/delivery-fixture.mjs';

// 离线浏览器验收（beta.7 ISS-002 / ISS-007 / ISS-013）：真实 server.mjs + 本机模拟供应商，
// 不访问外部服务、不产生模型费用。全部断言只用页面与 HTTP 的真实输出，不代替浏览器判定。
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
const NOTE = 'trial-note.md';
const NESTED = 'docs/new-note.md';
const TURN1_ANSWER = 'TRIAL_TURN1_ANSWER 已写入 trial-note.md，尚未运行任何检查。';
const TURN2_ANSWER = 'TRIAL_TURN2_ANSWER 已按要求读取 note.txt，仍未运行检查。';
const TURN3_ANSWER = 'TRIAL_TURN3_ANSWER 已写入 docs/new-note.md。';
const REMINDER = '还无法确认修改是否正确，请检查后再继续。';

// 逐次推理脚本：写文件（不跑检查）→ 只读工具（不该触发刷新）→ 在已展开目录里再写一个文件。
let call = 0;
const decide = () => {
  call += 1;
  if (call === 1) return { action: 'tool', tool: 'write_file', args: { path: NOTE, content: '# 试用记录\n\n第一行\n第二行\n' }, message: '写入 trial-note.md' };
  if (call === 2) return { action: 'finish', outcome: 'completed', message: TURN1_ANSWER };
  if (call === 3) return { action: 'tool', tool: 'read_file', args: { path: 'note.txt' }, message: '读取 note.txt' };
  if (call === 4) return { action: 'finish', outcome: 'completed', message: TURN2_ANSWER };
  if (call === 5) return { action: 'tool', tool: 'write_file', args: { path: NESTED, content: '# 子目录记录\n' }, message: '写入 docs/new-note.md' };
  return { action: 'finish', outcome: 'completed', message: TURN3_ANSWER };
};

const fixture = await startDeliveryFixture({
  startupMs: 30000,
  setup: async project => {
    await writeFile(join(project, 'note.txt'), 'BETA7_PANEL_FIXTURE\n', 'utf8');
    await mkdir(join(project, 'docs'), { recursive: true });
    await writeFile(join(project, 'docs', 'guide.md'), '# 指南\n', 'utf8');
    execFileSync('git', ['init', project], { stdio: 'ignore' });
  },
  decide,
});
let browser;
const pageErrors = [];
const checked = [];
let page, session;

// 本轮真正的结束判定：初始 status 是 idle，不能把「还没开始跑」当成「已结束」。
const waitTurn = async id => {
  const end = Date.now() + 120000;
  while (Date.now() < end) {
    const s = await fixture.request('/api/assistant/sessions/' + id);
    if (!s.busy && s.status !== 'running' && s.status !== 'idle') return s;
    await sleep(120);
  }
  throw new Error('等待本轮结束超时');
};

try {
  session = await fixture.request('/api/assistant/sessions', { projectId: fixture.projectId });
  await sleep(300);

  browser = await chromium.launch({ headless: true, ...(executablePath ? { executablePath } : {}) });
  const context = await browser.newContext({ viewport: { width: 1440, height: 960 } });
  page = await context.newPage();
  await fixture.authorize(page);
  await context.addInitScript(({ p, s }) => {
    localStorage.setItem('apix.selectedProject', p);
    localStorage.setItem('apix.assistant.' + p, s);
  }, { p: fixture.projectId, s: session.id });
  page.on('pageerror', e => pageErrors.push(e.message));
  // 刷新是否真的发生：只数真实发出的目录读取与 Git 状态请求，不靠内部状态自证。
  const requests = { tree: 0, git: 0 };
  page.on('request', r => {
    const url = r.url();
    if (url.includes('/files/tree')) requests.tree++;
    else if (url.includes('/git/status')) requests.git++;
  });
  await page.route('**/*', route => new URL(route.request().url()).origin === fixture.origin ? route.continue() : route.abort());
  await page.goto(fixture.origin);
  const input = page.locator('#assistant-input');
  await input.waitFor({ state: 'visible' });
  await page.evaluate(id => { document.dispatchEvent(new CustomEvent('apix:open-assistant', { detail: id })); }, session.id);
  await page.waitForFunction(id => localStorage.getItem('apix.assistant.' + localStorage.getItem('apix.selectedProject')) === id, session.id, { timeout: 15000 });

  // ISS-007 前置：右侧停在「文件」页签，展开 docs 目录并选中 note.txt，写盘前没有 trial-note.md。
  if (!(await page.locator('#page-assistant.show-files').count())) await page.locator('#assistant-files-toggle').click();
  const tree = page.locator('#assistant-files-pane');
  await tree.waitFor({ state: 'visible', timeout: 15000 });
  await page.waitForFunction(() => (document.querySelector('#assistant-files-pane')?.textContent ?? '').includes('note.txt'), null, { timeout: 15000 });
  await page.locator('#assistant-files-pane [data-tree-dir="docs"]').click();
  await page.waitForFunction(() => (document.querySelector('#assistant-files-pane')?.textContent ?? '').includes('guide.md'), null, { timeout: 15000 });
  await page.locator('#assistant-files-pane [data-tree-file="note.txt"]').click();
  await page.waitForFunction(() => document.querySelector('#assistant-files-pane [data-tree-file="note.txt"]')?.getAttribute('aria-selected') === 'true', null, { timeout: 15000 });
  // 点选文件会切到文件页签，切回对话页签继续在输入区发消息（选中状态仍要保留）。
  await page.locator('#workspace-tabs [data-tab^="file:"]').first().waitFor({ state: 'visible', timeout: 15000 });
  await page.locator('#workspace-tabs [data-tab^="chat:"]').first().click();
  await input.waitFor({ state: 'visible', timeout: 15000 });
  assert.equal((await tree.textContent()).includes(NOTE), false, '写盘前文件树不应包含 trial-note.md');
  const badge = page.locator('#assistant-git-badge');
  const gitBefore = (await badge.isVisible()) ? Number(await badge.textContent()) : 0;
  checked.push('file-tree-open-without-new-file');

  // 第一轮：write_file 落盘但本轮没有可信检查证据 → 进入 needs_review / 需要检查。
  const treeBefore1 = requests.tree;
  await input.fill('写一份 trial-note.md 试用记录');
  await input.press('Enter');
  const s1 = await waitTurn(session.id);
  assert.equal(s1.status, 'attention', '缺少检查证据应停在需要检查');
  assert.equal(s1.verificationStatus, 'needs_review');
  assert(s1.completionReview, '核对入口必须保留');

  // ISS-007：不点「刷新文件树」、不切到 Git 页签，文件树与 Git 徽标都要自动跟上。
  await page.waitForFunction(name => (document.querySelector('#assistant-files-pane')?.textContent ?? '').includes(name), NOTE, { timeout: 15000 });
  assert((await tree.textContent()).includes(NOTE), '助手写盘后文件树应自动包含新文件');
  assert(requests.tree > treeBefore1, '自动刷新必须真的重新读取目录');
  const gitAfter = await page.waitForFunction(before => {
    const node = document.querySelector('#assistant-git-badge');
    if (!node || node.hidden) return false;
    return Number(node.textContent) > before ? Number(node.textContent) : false;
  }, gitBefore, { timeout: 15000 }).then(handle => handle.jsonValue());
  assert(gitAfter > gitBefore, `Git 徽标应随写盘更新：${gitBefore} → ${gitAfter}`);
  // 已展开目录、选中文件与树内容不因自动刷新丢失。
  assert.equal(await tree.locator('.file-tree-empty').count(), 0, '刷新过程不应把树清成占位文案');
  assert.equal(await page.locator('#assistant-files-pane [data-tree-dir="docs"]').getAttribute('aria-expanded'), 'true', '已展开目录必须保持展开');
  assert((await tree.textContent()).includes('guide.md'), '已展开目录的内容必须保持可见');
  assert.equal(await page.locator('#assistant-files-pane [data-tree-file="note.txt"]').getAttribute('aria-selected'), 'true', '选中文件必须保持选中');
  checked.push('file-tree-and-git-badge-refresh-after-write');

  // 第二轮：只调用只读工具 → 不得因此刷新目录或 Git；同时派发滚动事件模拟用户正在滚动对话。
  const treeBefore2 = requests.tree, gitBefore2 = requests.git;
  await page.evaluate(() => {
    window.__scrollTimer = setInterval(() => {
      document.querySelector('#assistant-transcript')?.dispatchEvent(new Event('scroll'));
    }, 40);
  });
  await input.fill('请运行命令 node test.cjs 检查测试结果');
  await input.press('Enter');
  const s2 = await waitTurn(session.id);
  await page.evaluate(() => { clearInterval(window.__scrollTimer); });
  assert.equal(s2.status, 'attention');
  assert.equal(s2.verificationStatus, 'needs_review', '核对状态不得被清除');
  assert(s2.completionReview, '核对入口不得消失');
  assert.equal(requests.tree, treeBefore2, '无关工具结果不应重新读取目录（按成功写入事件 id 去重）');
  assert.equal(requests.git, gitBefore2, '无关工具结果不应刷新 Git 状态');

  // ISS-002：第二轮模型真实回复必须显示，核对提醒作为独立提示同时出现。
  const transcript = page.locator('#assistant-transcript');
  await page.waitForFunction(text => (document.querySelector('#assistant-transcript')?.textContent ?? '').includes(text), TURN2_ANSWER, { timeout: 15000 });
  const transcriptText = await transcript.textContent();
  assert(transcriptText.includes(TURN2_ANSWER), '模型针对新指令的真实回复正文必须显示');
  assert(transcriptText.includes(TURN1_ANSWER), '上一轮真实回复不得被后续轮次覆盖');
  assert(transcriptText.includes(REMINDER), '核对提醒必须独立显示');
  assert.equal(await transcript.locator('.chat-content', { hasText: TURN2_ANSWER }).count(), 1, '真实回复应作为正文气泡出现');
  const warning = transcript.locator('.assistant-evidence-warning').filter({ hasText: REMINDER });
  assert((await warning.count()) >= 1, '核对提醒应作为独立提示渲染，而不是替换正文');
  assert.equal(await transcript.locator('.chat-content', { hasText: REMINDER }).count(), 0, '提醒不得再冒充模型回复正文');
  assert.equal(await page.locator('#assistant-status-text').textContent(), '交付待核对', '会话仍停在需要核对的交付状态');
  checked.push('verification-branch-keeps-real-answer-and-separate-reminder');

  // ISS-007：面板关闭窗口也工作——收起「文件」页签后写盘，Git 徽标仍要更新；
  // 重新打开页签时校验目录新鲜度，已展开目录里的新文件直接出现（不需要点刷新）。
  const gitBefore3 = await page.waitForFunction(() => {
    const node = document.querySelector('#assistant-git-badge');
    return node && !node.hidden ? Number(node.textContent) : 0;
  }, null, { timeout: 5000 }).then(handle => handle.jsonValue());
  await page.locator('#assistant-files-toggle').click();
  await page.waitForFunction(() => document.querySelector('#assistant-files-pane')?.hidden === true, null, { timeout: 5000 });
  await input.fill('把记录再写一份到 docs/new-note.md');
  await input.press('Enter');
  const s3 = await waitTurn(session.id);
  assert.equal(s3.status, 'attention');
  const gitAfter3 = await page.waitForFunction(before => {
    const node = document.querySelector('#assistant-git-badge');
    if (!node || node.hidden) return false;
    return Number(node.textContent) > before ? Number(node.textContent) : false;
  }, gitBefore3, { timeout: 15000 }).then(handle => handle.jsonValue());
  assert(gitAfter3 > gitBefore3, `文件面板关闭时 Git 徽标也要随写盘更新：${gitBefore3} → ${gitAfter3}`);
  await page.locator('#assistant-files-toggle').click();
  await tree.waitFor({ state: 'visible', timeout: 15000 });
  await page.waitForFunction(name => (document.querySelector('#assistant-files-pane')?.textContent ?? '').includes('new-note.md'), NESTED, { timeout: 15000 });
  assert((await tree.textContent()).includes('new-note.md'), '重新打开文件页签必须校验已展开目录的新鲜度');
  assert.equal(await page.locator('#assistant-files-pane [data-tree-dir="docs"]').getAttribute('aria-expanded'), 'true', '收起再打开后已展开目录仍保持展开');
  assert.equal(await page.locator('#assistant-files-pane [data-tree-file="note.txt"]').getAttribute('aria-selected'), 'true', '收起再打开后选中文件仍保持选中');
  await page.waitForFunction(text => (document.querySelector('#assistant-transcript')?.textContent ?? '').includes(text), TURN3_ANSWER, { timeout: 15000 });
  checked.push('closed-panel-window-refreshes-badge-and-tree-on-reopen');

  // ISS-013：交付视图本身（含"冻结版本相对基线无差异"这一真实场景）不得裸露长哈希或内部工具名。
  const rendered = await page.evaluate(async () => {
    const { deliveryView } = await import('/dist/web/delivery-view.js');
    const hash = 'a'.repeat(64), stale = {
      task: { id: 'task-1', description: '试用任务' },
      latestDelivery: {
        id: 'd-1', version: 3, status: 'stale', staleReason: '工作区已变化', requiresVerification: true,
        scope: { included: '项目内普通文件', excluded: ['.git'] }, baselineVersion: hash, manifest: hash, netChanges: [],
        verification: { verificationStatus: 'needs_review', checks: [] }, feedback: [],
      },
    };
    const withChanges = { ...stale, latestDelivery: { ...stale.latestDelivery, status: 'awaiting_review', staleReason: null, netChanges: [{ path: 'trial-note.md', kind: 'added', source: 'agent_file_operations', beforeSha256: null, afterSha256: 'b'.repeat(64), diff: '@@ line 1 @@\n+第一行', diffComplete: true }] } };
    const external = { ...withChanges, latestDelivery: { ...withChanges.latestDelivery, netChanges: [{ path: 'outside.md', kind: 'modified', source: 'external', beforeSha256: 'c'.repeat(64), afterSha256: 'd'.repeat(64), diff: '@@ line 1 @@\n-旧\n+新', diffComplete: true }] } };
    return { empty: deliveryView(stale, false), changed: deliveryView(withChanges, false), external: deliveryView(external, false) };
  });
  for (const markup of [rendered.empty, rendered.changed, rendered.external]) {
    assert.equal(/[0-9a-f]{32,}/i.test(markup), false, '交付视图不得裸露长哈希：' + (markup.match(/[0-9a-f]{32,}/i) ?? [])[0]);
    assert.equal(markup.includes('get_diff'), false, '交付视图不得暴露内部工具名 get_diff');
    assert.equal(markup.includes('没有任务净文件变更'), false, '不得再用与实际改动矛盾的旧文案');
  }
  assert(rendered.empty.includes('本会话文件改动'), '净变更为空时必须指向「本会话文件改动」');
  assert(rendered.empty.includes('基线快照') && rendered.empty.includes('冻结快照'), '基线与冻结快照要用短哈希并说明口径');
  assert(rendered.changed.includes('trial-note.md') && rendered.changed.includes('+1'), '真实变更必须列出文件与行数');
  // 实际归因：文件工具写入必须记在「文件工具已知操作」名下，外部改动才归到「未归属 / 外部变化」。
  assert(rendered.changed.includes('文件工具已知操作'), '文件工具写入的改动必须归因到文件工具已知操作');
  assert.equal(rendered.changed.includes('未归属'), false, '文件工具写入不得被归为外部变化');
  assert(rendered.external.includes('未归属 / 外部变化'), '外部改动必须明确标注未归属');
  checked.push('delivery-view-renderer-no-raw-hash-no-internal-tool');

  // ISS-013：过程面板的交付视图不得裸露 64 位哈希或内部工具名，且不与「本会话文件改动」矛盾。
  if (await page.locator('#page-assistant.show-inspector').count() === 0) await page.locator('#assistant-details').click();
  const delivery = page.locator('#assistant-delivery');
  await delivery.waitFor({ state: 'visible', timeout: 15000 });
  const deliveryText = await delivery.textContent();
  assert.equal(/[0-9a-f]{32,}/i.test(deliveryText), false, '交付视图不得裸露长哈希：' + (deliveryText.match(/[0-9a-f]{32,}/i) ?? [])[0]);
  assert.equal(deliveryText.includes('get_diff'), false, '交付视图不得暴露内部工具名 get_diff');
  assert.equal(deliveryText.includes('没有任务净文件变更'), false, '不得再用与实际改动矛盾的旧文案');
  const changes = page.locator('#assistant-changes');
  await page.waitForFunction(() => (document.querySelector('#assistant-changes')?.textContent ?? '').includes('trial-note.md'), null, { timeout: 15000 });
  assert((await changes.textContent()).includes('trial-note.md'), '本会话文件改动应列出真实新建文件');
  if (deliveryText.includes('没有文件差异')) assert(deliveryText.includes('本会话文件改动'), '空净变更必须说明口径并指向本会话文件改动');
  // 只有在真的冻结出交付版本时，才核对文件归因；未冻结时面板只说明还没有版本（任务标题里的文件名不算统计）。
  if (/交付 v\d/.test(deliveryText)) assert(deliveryText.includes('文件工具已知操作'), '交付视图里的 trial-note.md 必须归因到文件工具已知操作');
  checked.push('delivery-view-friendly-and-not-contradictory');

  assert.deepEqual(pageErrors, [], '浏览器 pageerror 应为空：' + pageErrors.join(' | '));
  checked.push('zero-page-errors');
  console.log(JSON.stringify({ passed: checked, count: checked.length, pageErrors, paidModelCalls: 0 }, null, 2));
} catch (e) {
  console.error('FAILED:', e.message, 'PAGE ERRORS:', pageErrors);
  try {
    console.error('TRANSCRIPT TAIL:', (await page.locator('#assistant-transcript').textContent())?.slice(-800));
    console.error('DELIVERY:', await page.locator('#assistant-delivery').textContent());
    console.error('STATUS TEXT:', await page.locator('#assistant-status-text').textContent());
    console.error('TREE:', (await page.locator('#assistant-files-pane').textContent())?.slice(0, 600));
    const ss = await fixture.request('/api/assistant/sessions/' + session.id);
    console.error('SESSION:', ss.status, ss.verificationStatus, ss.completionReview);
  } catch { /* 诊断失败不覆盖原始错误 */ }
  throw e;
} finally {
  await browser?.close();
  await fixture.close();
}
