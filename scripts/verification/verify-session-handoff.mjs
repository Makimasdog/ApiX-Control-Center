import assert from 'node:assert/strict';
import { isAbsolute } from 'node:path';
import { pathToFileURL } from 'node:url';
import { startDeliveryFixture } from '../../test/delivery-fixture.mjs';

const moduleName = process.env.APIX_PLAYWRIGHT_MODULE ?? 'playwright';
const { chromium } = await import(isAbsolute(moduleName) ? pathToFileURL(moduleName).href : moduleName);

const secret = 'sk-browser-handoff-secret-424242';
const fixture = await startDeliveryFixture({
  legacy: false,
  startupMs: 30000,
  decide: () => ({ action: 'finish', outcome: 'completed', message: '浏览器验收源会话已完成初步分析。' }),
});

let browser;
try {
  await fixture.request('/api/permissions', {
    projectId: fixture.projectId,
    subject: 'runtime:codex',
    mode: 'ask_approval',
    version: 0,
  });

  // 先建立包含敏感信息的真实开发会话
  const session = await fixture.request('/api/assistant/sessions', { projectId: fixture.projectId });
  await fixture.request(`/api/assistant/sessions/${session.id}/messages`, {
    content: `实现跨 Agent 交接，演示密钥 ${secret}`,
    format: 'plain',
  });
  await fixture.idle(session.id);

  const launchOpts = { headless: true };
  if (process.env.APIX_PLAYWRIGHT_EXECUTABLE) {
    launchOpts.executablePath = process.env.APIX_PLAYWRIGHT_EXECUTABLE;
  }
  try {
    browser = await chromium.launch(launchOpts);
  } catch (err) {
    if (process.platform === 'win32' && /Executable doesn't exist/i.test(String(err))) {
      browser = await chromium.launch({ headless: true, channel: 'msedge' });
    } else {
      throw err;
    }
  }
  const page = await browser.newPage({ viewport: { width: 1440, height: 960 } });
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));

  await fixture.authorize(page);
  await page.goto(fixture.origin);

  // 等开发助手工作台就绪并加载会话
  await page.locator('#assistant-handoff-btn').waitFor();
  await page.locator('#assistant-input').waitFor();
  // 输入框会先于会话恢复挂载。等源对话就绪，避免把切会话时主动取消的请求当成交接失败。
  await page.locator('#assistant-transcript').getByText('浏览器验收源会话已完成初步分析。', {exact:true}).first().waitFor();

  // 1. 验证 @Agent 提及弹窗可用，选中 Claude Code 直接打开脱敏预览
  await page.locator('#assistant-input').fill('@cla');
  const mentionItem = page.locator('.handoff-mention-item', { hasText: 'Claude' }).first();
  await mentionItem.waitFor();
  await mentionItem.click();

  const dialog = page.locator('#session-handoff-dialog[open]');
  await dialog.waitFor();
  await dialog.locator('[data-handoff-redaction]').waitFor();
  const redactionText = await dialog.locator('[data-handoff-redaction]').innerText();
  assert.match(redactionText, /已自动脱敏/);

  // 确认原始密钥没有出现在可编辑表单里
  const goalVal = await dialog.locator('textarea[name="originalGoal"]').inputValue();
  assert(!goalVal.includes(secret), 'secret must be redacted in preview textarea');
  assert(goalVal.includes('<redacted>'));

  // 2. 未勾选确认时提交按钮必须禁用
  assert(await dialog.locator('[data-handoff-submit]').isDisabled());
  await dialog.locator('textarea[name="extraNote"]').fill('Role 1 Claude 验收说明');
  await dialog.locator('[data-handoff-confirmed]').check();
  assert(!(await dialog.locator('[data-handoff-submit]').isDisabled()));

  // 3. 确认并派发给 fake Claude CLI，等待完成
  await dialog.locator('[data-handoff-submit]').click();
  await dialog.locator('.handoff-card').first().waitFor();
  const claudeCard = dialog.locator('.handoff-card', { hasText: 'Claude' }).first();
  await claudeCard.locator('.handoff-pill', { hasText: '已完成' }).waitFor({ timeout: 20000 }).catch(async () => {
    await dialog.locator('[data-handoff-refresh]').click();
    await claudeCard.locator('.handoff-pill', { hasText: '已完成' }).waitFor({ timeout: 20000 });
  });
  assert.match(await claudeCard.innerText(), /Claude result:/);

  // 4. 点击“返回原会话继续交接”
  await claudeCard.getByRole('button', { name: '返回原会话继续交接' }).click();
  await dialog.locator('[data-handoff-status]', { hasText: '可继续选择下一个 Agent' }).waitFor();

  // 5. 同一原会话继续交接给 Codex CLI（ask_approval）
  await dialog.locator('[data-handoff-target]').selectOption('runtime:codex');
  await dialog.locator('[data-handoff-generate]').click();
  await dialog.locator('[data-handoff-form]:not([hidden])').waitFor();
  await dialog.locator('[data-handoff-confirmed]').check();
  await dialog.locator('[data-handoff-submit]').click();

  const codexCard = dialog.locator('.handoff-card', { hasText: 'Codex' }).first();
  await codexCard.waitFor();
  await codexCard.locator('.handoff-pill', { hasText: '待审批' }).waitFor();

  // 通过对话内“批准启动”按钮批准
  await codexCard.getByRole('button', { name: '批准启动' }).click();
  const confirmDialog = page.locator('#confirm-dialog[open]');
  await confirmDialog.waitFor();
  await confirmDialog.locator('#confirm-accept').click();

  // 刷新直到 Codex 完成
  let codexDone = false;
  for (let i = 0; i < 40; i++) {
    const text = await codexCard.innerText();
    if (text.includes('已完成')) {
      codexDone = true;
      break;
    }
    await dialog.locator('[data-handoff-refresh]').click();
    await page.waitForTimeout(250);
  }
  assert(codexDone, 'expected Codex handoff to complete after approval');
  assert.match(await codexCard.innerText(), /Codex result:/);

  // 6. 390px 窄屏无横向溢出校验
  await page.setViewportSize({ width: 390, height: 844 });
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1);
  assert(overflow, '390px viewport must not horizontally overflow with handoff dialog open');

  await dialog.locator('[data-handoff-close]').click();
  const pageOverflow = await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1);
  assert(pageOverflow, '390px viewport must not horizontally overflow');

  assert.deepEqual(errors, []);
  console.log('通过 同会话跨 Agent 交接浏览器验收（@选择、脱敏预览、确认门禁、Claude/Codex 双角色独立运行、返回原会话与 390px 无溢出）。');
} finally {
  await browser?.close();
  await fixture.close();
}
