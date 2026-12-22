import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { join, resolve, isAbsolute } from 'node:path';
import { pathToFileURL } from 'node:url';
import { startDeliveryFixture } from '../../test/delivery-fixture.mjs';

const moduleName = process.env.APIX_PLAYWRIGHT_MODULE ?? 'playwright';
const { chromium } = await import(isAbsolute(moduleName) ? pathToFileURL(moduleName).href : moduleName);
const edgeCandidates = [
  process.env.APIX_BROWSER_EXECUTABLE,
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
].filter(Boolean);
const executablePath = edgeCandidates.find(p => existsSync(p));

let browser;
const capturedContexts = [];
const fixture = await startDeliveryFixture({
  startupMs: 30000,
  usage: { prompt_tokens: 1200, completion_tokens: 40 },
  decide: ctx => {
    capturedContexts.push(ctx);
    return { action: 'finish', outcome: 'completed', message: '上下文控制隔离验收完成' };
  },
});

try {
  // 在隔离临时项目中准备文件与 Git 提交，用于验证 @文件 / @目录 / @Git提交
  const projectDir = fixture.project;
  await writeFile(join(projectDir, 'ctx-demo.md'), '# CTX_DEMO_MARKER\n固定引用内容验证', 'utf8');
  try {
    execFileSync('git', ['init'], { cwd: projectDir, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.email', 'ctx@example.com'], { cwd: projectDir, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.name', 'Ctx Test'], { cwd: projectDir, stdio: 'ignore' });
    execFileSync('git', ['add', 'ctx-demo.md'], { cwd: projectDir, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'add ctx demo marker'], { cwd: projectDir, stdio: 'ignore' });
  } catch {
    // 夹具目录若已初始化 git 则忽略 init 失败
  }

  let s = await fixture.request('/api/assistant/sessions', { projectId: fixture.projectId });
  const base = '/api/assistant/sessions/' + s.id;
  await fixture.request(base + '/messages', { content: 'OLD_EXCLUDED_TOKEN_MARKER 第一条历史消息' });
  s = await fixture.idle(s.id);
  assert.equal(s.status, 'completed');

  const firstContext = await fixture.request(base + '/context');
  assert.ok(firstContext.control, 'context 接口应返回 control 快照');
  assert.equal(firstContext.control.injected.systemInstruction.protected, true);
  assert.equal(firstContext.control.shares.length, 8);
  assert.equal(firstContext.control.cost.estimated, true);

  browser = await chromium.launch({ headless: true, ...(executablePath ? { executablePath } : {}) });
  const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  await page.addInitScript(({ p, sId }) => {
    localStorage.setItem('apix.selectedProject', p);
    localStorage.setItem('apix.assistant.' + p, sId);
  }, { p: fixture.projectId, sId: s.id });

  await fixture.authorize(page);
  await page.goto(fixture.origin);
  await page.locator('#assistant-details').click();
  await page.locator('#assistant-context-refresh').click();
  await page.locator('[data-testid="ctx-control"]').waitFor({ state: 'visible' });
  await page.locator('[data-testid="ctx-cost"]').waitFor({ state: 'visible' });

  // 通过界面添加固定文件引用
  await page.locator('[data-ctx-pin-target]').fill('ctx-demo.md');
  await page.locator('[data-ctx-pin-add]').click();
  await page.waitForFunction(() => document.querySelector('#assistant-budget')?.textContent?.includes('ctx-demo.md'));

  // 通过界面新增必要项目规则
  await page.locator('[data-ctx-rule-title]').fill('必要验收规则');
  await page.locator('[data-ctx-rule-content]').fill('RULE_REQUIRED_MARKER 必须保留必要规则');
  await page.locator('[data-ctx-rule-required]').check();
  await page.locator('[data-ctx-rule-save]').click();
  await page.waitForFunction(() => document.querySelector('#assistant-budget')?.textContent?.includes('必要验收规则'));

  // 排除第一条普通历史消息
  const historySummary = page.locator('#assistant-budget details', { hasText: '历史消息控制' }).locator('summary');
  await historySummary.click();
  const excludeBtn = page.locator('[data-ctx-exclude]').first();
  await excludeBtn.click();
  await page.waitForFunction(() => document.querySelector('#assistant-budget')?.textContent?.includes('已排除 1'));

  // 确认下一轮实际请求包含固定引用与必要规则，且不含被排除的历史事件
  capturedContexts.length = 0;
  await fixture.request(base + '/messages', { content: '检查当前上下文注入效果' });
  s = await fixture.idle(s.id);
  assert.equal(s.status, 'completed');
  const nextCtx = capturedContexts.at(-1);
  assert.ok(nextCtx, '应捕获到下一轮真实请求上下文');
  assert.match(JSON.stringify(nextCtx.contextReferences ?? []), /CTX_DEMO_MARKER/, '下一轮请求应包含固定文件引用');
  assert.match(JSON.stringify(nextCtx.projectRules ?? []), /RULE_REQUIRED_MARKER/, '下一轮请求应包含自定义必要规则');
  assert.ok(!nextCtx.history.some(e => e.kind === 'message' && String(e.body?.content ?? '').includes('OLD_EXCLUDED_TOKEN_MARKER')), '下一轮请求不应包含被排除的用户消息事件');
  assert.equal(nextCtx.contextControlMeta?.excludedCount, 1, '应记录 1 条被排除的历史事件');

  // 响应式校验：1440px 与 390px 均无横向溢出
  const output = resolve('.tmp-context-control-review');
  await mkdir(output, { recursive: true });
  for (const width of [1440, 390]) {
    await page.setViewportSize({ width, height: 1000 });
    await page.locator('[data-testid="ctx-control"]').scrollIntoViewIfNeeded();
    await page.screenshot({ path: join(output, `panel-${width}.png`), animations: 'disabled' });
    const noOverflow = await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1);
    assert.ok(noOverflow, `视口 ${width}px 不应出现横向溢出`);
  }

  assert.deepEqual(errors, []);
  console.log(JSON.stringify({
    passed: [
      'control-snapshot-rendered',
      'cost-estimate-visible',
      'system-instruction-protected',
      'pin-file-ref-ui',
      'required-rule-locked',
      'exclude-history-ui',
      'next-request-updated',
      'responsive-1440-390',
      'no-browser-errors',
    ],
    paidModelCalls: 0,
    output,
  }));
} finally {
  await browser?.close();
  await fixture.close();
}
