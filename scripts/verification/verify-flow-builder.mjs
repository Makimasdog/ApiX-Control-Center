import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { join, resolve, isAbsolute } from 'node:path';
import { pathToFileURL } from 'node:url';
import { startDeliveryFixture } from '../../test/delivery-fixture.mjs';

const moduleName = process.env.APIX_PLAYWRIGHT_MODULE ?? 'playwright';
const { chromium } = await import(isAbsolute(moduleName) ? pathToFileURL(moduleName).href : moduleName);

const fixture = await startDeliveryFixture({ startupMs: 20000 });
const output = resolve('.tmp-flow-builder-review');
let browser;

try {
  await mkdir(output, { recursive: true });
  await fixture.request('/api/employees', { name: '流程开发员', runtime: 'codex', role: 'developer' });
  browser = await chromium.launch({ headless: true });
  const page = await browser.newPage({ viewport: { width: 1440, height: 1050 } });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));

  await fixture.authorize(page);
  await page.goto(fixture.origin);

  const baselineCalls = fixture.calls.length;
  // Navigate to flow-builder page via menu popover
  await page.locator('#sidebar-more-popover summary').click();
  await page.locator('.nav-item[data-page-target="flow-builder"]').click();
  await page.locator('#page-flow-builder.active-page').waitFor();
  await page.locator('[data-fb-node="plan-1"]').waitFor();

  // Verify capability badges reflect real per-runtime enforcement
  await page.waitForFunction(() => document.querySelector('[data-fb-capabilities]')?.textContent?.includes('模型覆盖 (pi/codex/claude)'));
  const capText = await page.locator('[data-fb-capabilities]').innerText();
  assert(capText.includes('模型覆盖 (pi/codex/claude)'), '必须显示模型覆盖支持范围');
  assert(capText.includes('权限只能收紧'), '必须显示权限只能收紧承诺');
  assert(capText.includes('工具白名单 (claude)'), '必须显示工具白名单支持范围');
  assert(capText.includes('硬费用门拦截'), '必须显示费用门支持状态');
  assert(capText.includes('人工审批门'), '必须显示人工审批门支持状态');

  // Add a node via palette button & validate DAG
  await page.locator('[data-fb-add="agent"]').click();
  assert.equal(await page.locator('.fb-node').count(), 4);

  // Delete the added node
  await page.locator('[data-fb-delete-selected]').click();
  assert.equal(await page.locator('.fb-node').count(), 3);

  // Save a template and verify it appears in template select
  await page.locator('[data-fb-template-id]').fill('ui-test-flow');
  await page.locator('[data-fb-template-name]').fill('界面测试模板');
  await page.locator('[data-fb-save-template]').click();
  await page.waitForFunction(() => document.querySelector('[data-fb-template-select]')?.textContent?.includes('界面测试模板'));
  assert(await page.locator('[data-fb-template-select]').innerText().then((t) => t.includes('界面测试模板')));

  // Validate DAG via server endpoint
  await page.locator('[data-fb-validate]').click();
  await page.waitForFunction(() => document.querySelector('[data-fb-notice]')?.textContent?.includes('校验通过'));

  // Generate a real plan without launching any real model/CLI
  await page.locator('[data-fb-goal]').fill('验证可视化工作流计划生成');
  await page.locator('[data-fb-generate]').click();
  await page.waitForFunction(() => document.querySelector('[data-fb-runs]')?.textContent?.includes('人工方案确认'));

  // Approve human gate node directly in UI
  await page.locator('[data-fb-gate-approve]').first().click();
  await page.waitForFunction(() => document.querySelector('[data-fb-notice]')?.textContent?.includes('已批准人工门'));

  // Scroll back to top so screenshots capture the DAG canvas cleanly
  await page.evaluate(() => window.scrollTo(0, 0));
  // Responsive & light/dark theme checks (1440px and 390px)
  for (const theme of ['light', 'dark']) {
    await page.emulateMedia({ colorScheme: theme });
    for (const width of [1440, 390]) {
      await page.setViewportSize({ width, height: 1050 });
      const overflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1);
      assert.equal(overflow, false, `${theme} ${width}px 不应出现页面横向溢出`);
      await page.screenshot({ animations: 'disabled', path: join(output, `flow-builder-${theme}-${width}.png`) });
    }
  }

  assert.deepEqual(errors, [], '页面不应有运行时 JS 错误');
  console.log(JSON.stringify({ passed: true, mockModelCalls: fixture.calls.length - baselineCalls, output }));
} finally {
  await browser?.close();
  await fixture.close();
}
