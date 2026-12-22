import assert from 'node:assert/strict';
import {mkdir, mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {isAbsolute, join, resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {startDeliveryFixture} from '../../test/delivery-fixture.mjs';

const moduleName = process.env.APIX_PLAYWRIGHT_MODULE ?? 'playwright';
const {chromium} = await import(isAbsolute(moduleName) ? pathToFileURL(moduleName).href : moduleName);
const output = resolve('.tmp-task-feedback-review');
await mkdir(output, {recursive: true});

const providerUsage = {
  prompt_tokens: 1200,
  completion_tokens: 80,
  prompt_cache_hit_tokens: 400,
  prompt_cache_miss_tokens: 800,
  prompt_tokens_details: {cached_tokens: 400},
  completion_tokens_details: {reasoning_tokens: 20},
};

const fixture = await startDeliveryFixture({
  startupMs: 30000,
  usage: providerUsage,
  decide: () => ({action: 'finish', outcome: 'completed', message: '隔离夹具检查完成'}),
});

const extraProjectDir = await mkdtemp(join(tmpdir(), 'apix-feedback-bg-'));
let browser;

try {
  // 创建第二项目作为后台项目，并准备当前项目会话
  const bgProject = await fixture.request('/api/projects', {name: '后台项目 Beta', path: extraProjectDir});
  let session = await fixture.request('/api/assistant/sessions', {projectId: fixture.projectId});
  await fixture.request('/api/assistant/sessions/' + session.id + '/messages', {content: '检查当前项目并汇报'});
  session = await fixture.idle(session.id);

  const executablePath = process.env.APIX_BROWSER_EXECUTABLE || undefined;
  browser = await chromium.launch({headless: true, ...(executablePath ? {executablePath} : {})});
  const context = await browser.newContext({viewport: {width: 1440, height: 960}});
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));

  // 模拟浏览器通知权限已被用户拒绝，确保界面平滑降级、不报错
  await page.addInitScript(({p, s}) => {
    localStorage.setItem('apix.selectedProject', p);
    localStorage.setItem('apix.assistant.' + p, s);
    Object.defineProperty(window, 'Notification', {
      configurable: true,
      value: class FakeNotification {
        static permission = 'denied';
        static async requestPermission() { return 'denied'; }
      },
    });
  }, {p: fixture.projectId, s: session.id});

  await fixture.authorize(page);
  await page.goto(fixture.origin);
  await page.waitForSelector('#task-feedback-open');
  await page.waitForSelector('#assistant-telemetry');

  // 1. 首次加载不弹出历史轰炸 toast
  assert.equal(await page.locator('.task-feedback-toast').count(), 0);

  // 2. 验证工作台就近执行信息条：工具 / 上下文估算 / 已报告 Token / 费用未知
  await page.waitForFunction(() => document.querySelector('[data-telemetry-tokens]')?.textContent?.includes('1,200'));
  const telemetrySummary = await page.locator('#assistant-telemetry .task-telemetry-summary').innerText();
  assert.match(telemetrySummary, /工具/);
  assert.match(telemetrySummary, /上下文\s+估算/);
  assert.match(telemetrySummary, /Token\s+输入\s+1,200\s*\/\s*输出\s+80/);
  assert.match(telemetrySummary, /费用\s+未知/);

  // 3. 基于真实 /api/snapshot 叠加后台项目与当前项目的完成/失败任务 + 重复事件去重
  const injected = await page.evaluate(async ({curId, bgId}) => {
    const resp = await fetch('/api/snapshot');
    const real = await resp.json();
    const base = {
      ...real,
      projects: [
        ...(real.projects || []),
        ...((real.projects || []).some(p => p.id === bgId) ? [] : [{id: bgId, name: '后台项目 Beta'}]),
      ],
      tasks: [
        ...(real.tasks || []),
        {id: 'bg-task-done', project_id: bgId, status: 'completed', prompt: '后台构建任务已完成', updated_at: new Date().toISOString()},
        {id: 'cur-task-fail', project_id: curId, status: 'failed', prompt: '当前单测失败', updated_at: new Date().toISOString()},
      ],
      runs: [
        ...(real.runs || []),
        {id: 'bg-run-1', task_id: 'bg-task-done', status: 'completed', pending_interactions: 0},
      ],
    };
    document.dispatchEvent(new CustomEvent('apix:snapshot', {detail: {data: base, projectId: curId}}));
    // 重复派发相同快照，断言不会重复弹 toast
    document.dispatchEvent(new CustomEvent('apix:snapshot', {detail: {data: base, projectId: curId}}));
    return document.querySelectorAll('.task-feedback-toast').length;
  }, {curId: fixture.projectId, bgId: bgProject.id});
  assert.equal(injected, 2);

  // 打开提醒收件箱并验证权限拒绝提示 + 筛选 + 持久化
  await page.locator('#task-feedback-open').click();
  await page.waitForSelector('#task-feedback-dialog[open]');
  assert.match(await page.locator('#task-feedback-permission').innerText(), /已拒绝/);
  assert.match(await page.locator('#task-feedback-system-note').innerText(), /站内提醒仍正常可用/);
  assert.equal(await page.locator('#task-feedback-system-toggle').isDisabled(), true);

  await page.locator('[data-feedback-filter="background"]').click();
  assert.equal(await page.locator('.task-feedback-item').count(), 1);
  const bgItemText = await page.locator('.task-feedback-item').first().innerText();
  assert.match(bgItemText, /后台\s*·\s*后台项目 Beta/);
  assert.doesNotMatch(bgItemText, /<button/i);
  assert.equal(await page.locator('.task-feedback-item .task-feedback-mark').count(), 1);

  // 4. 截图：桌面明/暗与 390px 窄屏（收件箱与工作台执行条）
  for (const theme of ['light', 'dark']) {
    await page.emulateMedia({colorScheme: theme});
    await page.setViewportSize({width: 1440, height: 960});
    await page.screenshot({path: join(output, `inbox-1440-${theme}.png`), animations: 'disabled'});
    assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), `overflow 1440 ${theme}`);
  }
  await page.emulateMedia({colorScheme: 'dark'});
  await page.setViewportSize({width: 390, height: 844});
  await page.screenshot({path: join(output, 'inbox-390-dark.png'), animations: 'disabled'});
  assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), 'overflow 390 inbox');

  // 5. 标为已读后刷新，验证持久化且不重新弹出历史提醒
  await page.locator('[data-feedback-read-all]').click();
  await page.locator('[data-feedback-close]').click();
  await page.reload();
  await page.waitForSelector('#task-feedback-open');
  assert.equal(await page.locator('.task-feedback-toast').count(), 0);
  assert.equal(await page.locator('#task-feedback-badge').isVisible(), false);

  // 展开工作台执行信息条并截图（390px 与 1440px，展示真实已报告 Token 与未知费用）
  await page.locator('#assistant-telemetry summary').click();
  for (const width of [1440, 390]) {
    await page.setViewportSize({width, height: 900});
    await page.screenshot({path: join(output, `telemetry-${width}.png`), animations: 'disabled'});
    assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), `overflow telemetry ${width}`);
  }

  // 6. 点击后台项目提醒可切换到真实后台项目并打开对应 Run 弹窗
  await page.locator('#task-feedback-open').click();
  await page.waitForSelector('#task-feedback-dialog[open]');
  await page.locator('[data-feedback-filter="background"]').click();
  await page.locator('.task-feedback-item-main').first().click();
  await page.waitForFunction(id => localStorage.getItem('apix.selectedProject') === id, bgProject.id);
  await page.waitForSelector('dialog.agent-run-dialog[open]');
  await page.locator('dialog.agent-run-dialog [data-close]').click();

  assert.deepEqual(errors, []);
  console.log(JSON.stringify({
    passed: [
      'no-initial-storm',
      'telemetry-labels-estimated-reported-unknown',
      'cross-project-alerts-and-dedupe',
      'notification-permission-denied-fallback',
      'refresh-persistence',
      'responsive-1440-390-light-dark',
      'zero-page-errors',
    ],
    output,
  }));
} finally {
  await browser?.close();
  await fixture.close();
  await rm(extraProjectDir, {recursive: true, force: true});
}
