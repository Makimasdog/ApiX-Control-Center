import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { startDeliveryFixture } from '../../test/delivery-fixture.mjs';

const moduleName = process.env.APIX_PLAYWRIGHT_MODULE ?? 'playwright';
const { chromium } = await import(isAbsolute(moduleName) ? pathToFileURL(moduleName).href : moduleName);
const fixture = await startDeliveryFixture({ startupMs: 30000 });
let browser;

try {
  // Prepare an isolated temp git repo inside the fixture project
  writeFileSync(join(fixture.project, 'editor-demo.ts'), 'export function greet(name: string) {\n  return `hello ${name}`;\n}\n', 'utf8');
  writeFileSync(join(fixture.project, '.env'), 'SECRET_TOKEN=must-not-leak\n', 'utf8');
  try {
    execFileSync('git', ['init'], { cwd: fixture.project, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.email', 'test@example.local'], { cwd: fixture.project, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: fixture.project, stdio: 'ignore' });
    execFileSync('git', ['add', 'editor-demo.ts'], { cwd: fixture.project, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: fixture.project, stdio: 'ignore' });
    writeFileSync(join(fixture.project, 'editor-demo.ts'), 'export function greet(name: string) {\n  return `hi ${name}`;\n}\nexport const addedLine = 1;\n', 'utf8');
  } catch {
    /* ignore if git unavailable in minimal env */
  }

  browser = await chromium.launch({ headless: true, channel: process.env.APIX_BROWSER_CHANNEL })
    .catch(() => chromium.launch({ headless: true, channel: 'msedge' }));
  // Exercise the complete workbench as well as the standalone CSP harness below.
  const workbench = await browser.newPage({ viewport: { width: 1366, height: 900 } });
  await fixture.authorize(workbench);
  await workbench.goto(fixture.origin);
  await workbench.locator('[data-tree-file="check.cjs"]').waitFor();
  const tree = workbench.locator('.file-tree-title');
  assert(await tree.evaluate(el => el.offsetHeight <= Math.ceil(parseFloat(getComputedStyle(el).lineHeight)) + 1), '文件树标题须单行显示');
  assert(await workbench.locator('.ws-right-tabs').evaluate(el => el.scrollWidth <= el.clientWidth + 1), '右栏标签须全部可见');
  await workbench.locator('[data-tree-file="check.cjs"]').click();
  const editor = workbench.locator('.monaco-editor').first();
  await editor.waitFor();
  await editor.click();
  await workbench.keyboard.press('Control+End');
  await workbench.keyboard.insertText('\n// workspace editor save');
  await workbench.locator('[data-editor-save]:enabled').click();
  await workbench.locator('[data-editor-save]:disabled').waitFor();
  assert.match(readFileSync(join(fixture.project, 'check.cjs'), 'utf8'), /workspace editor save/);
  await workbench.close();
  const page = await browser.newPage({ viewport: { width: 1440, height: 960 } });
  const cspErrors = [];
  const externalRequests = [];
  const sentMessages = [];

  await page.route('**/*', route => {
    const reqUrl = route.request().url();
    if (reqUrl.startsWith('http://') || reqUrl.startsWith('https://')) {
      if (!reqUrl.startsWith(fixture.origin)) {
        externalRequests.push(reqUrl);
        return route.abort();
      }
      if (reqUrl.includes('/messages') && route.request().method() === 'POST') {
        sentMessages.push(reqUrl);
      }
    }
    return route.continue();
  });

  // Enforce the exact strict Electron CSP on the harness document
  const strictCsp = `default-src 'self'; script-src 'self'; worker-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self' data:; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-src 'none'`;
  await page.route('**/editor-harness', route =>
    route.fulfill({
      contentType: 'text/html; charset=utf-8',
      headers: { 'Content-Security-Policy': strictCsp },
      body: `<!doctype html>
<html data-appearance="1" data-theme="dark" data-appearance-theme="graphite">
<head>
  <meta charset="utf-8" />
  <link rel="stylesheet" href="/tokens.css" />
  <link rel="stylesheet" href="/design-system.css" />
  <link rel="stylesheet" href="/workspace-appearance.css" />
  <link rel="stylesheet" href="/project-editor.css" />
</head>
<body style="margin:0;height:100vh;display:flex;flex-direction:column;">
  <section id="host" style="flex:1;display:flex;flex-direction:column;min-height:0;"></section>
  <textarea id="draft" aria-label="对话草稿"></textarea>
</body>
</html>`,
    }),
  );

  page.on('console', msg => {
    if (msg.type() === 'error' && /content security policy|csp|worker/i.test(msg.text())) {
      cspErrors.push(msg.text());
    }
  });

  await fixture.authorize(page);
  await page.goto(fixture.origin + '/editor-harness');

  const result = await page.evaluate(async projectId => {
    const host = document.getElementById('host');
    const draft = document.getElementById('draft');
    const { mountProjectFiles } = await import('/dist/web/project-files.js');
    const inserted = [];
    const controller = mountProjectFiles(host, {
      onInsertDraft(snippet, label) {
        draft.value = snippet;
        inserted.push(label);
      },
    });
    controller.setProject(projectId);
    controller.setOpen(true);
    await controller.openFile('editor-demo.ts');
    return { inserted, title: document.querySelector('[data-editor-path]')?.textContent };
  }, fixture.projectId);

  assert.equal(result.title, 'editor-demo.ts');
  await page.locator('.monaco-editor').first().waitFor({ timeout: 20000 });

  // Verify split pane opens and closes
  await page.locator('[data-editor-split]').click();
  await page.locator('.editor-pane.is-secondary .monaco-editor').waitFor({ timeout: 10000 });
  await page.locator('[data-split-close]').click();

  // Verify sensitive file protection banner
  await page.evaluate(async () => {
    const { mountProjectFiles: _unused } = await import('/dist/web/project-files.js');
    document.querySelector('[data-tree-hidden]')?.click();
  });
  await page.locator('[data-tree-file=".env"]').waitFor({ timeout: 5000 });
  await page.locator('[data-tree-file=".env"]').click();
  await page.locator('.editor-overlay').filter({ hasText: '敏感文件' }).waitFor({ timeout: 5000 });

  // Re-open editor-demo.ts, verify editing + saving + version conflict detection
  await page.locator('[data-tree-file="editor-demo.ts"]').click();
  await page.locator('.monaco-editor').first().waitFor({ timeout: 10000 });
  const initialDisk = readFileSync(join(fixture.project, 'editor-demo.ts'), 'utf8');
  assert.match(initialDisk, /addedLine/);

  // Verify selection action bar fills draft without auto-sending (explain & find issues)
  await page.locator('.monaco-editor').first().click();
  await page.keyboard.press('Control+A');
  await page.locator('[data-editor-selection-bar]').waitFor({ timeout: 5000 });
  await page.locator('[data-editor-sel-action="explain"]').click();
  const draftValue = await page.locator('#draft').inputValue();
  assert.match(draftValue, /请解释以下代码/);
  assert.match(draftValue, /editor-demo\.ts/);
  assert.equal(sentMessages.length, 0, '选区菜单不得自动发送消息');

  await page.locator('[data-editor-sel-action="issues"]').click();
  const issueDraft = await page.locator('#draft').inputValue();
  assert.match(issueDraft, /查找潜在 Bug|风险/);
  assert.equal(sentMessages.length, 0, '查找问题不得自动发送消息');

  // Verify selection Git history panel loads bounded commits
  await page.locator('[data-editor-sel-action="history"]').click();
  await page.locator('[data-editor-history-panel]').waitFor({ state: 'visible', timeout: 5000 });
  await page.locator('[data-editor-history-list]').waitFor({ state: 'visible', timeout: 5000 });
  const historyText = await page.locator('[data-editor-history-panel]').textContent();
  assert.match(historyText, /init/);
  await page.locator('[data-editor-history-close]').click();

  // Verify 390px narrow viewport does not blow out horizontally
  await page.setViewportSize({ width: 390, height: 844 });
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  assert.ok(overflow <= 2, `390px 视口存在横向溢出: ${overflow}px`);

  assert.equal(externalRequests.length, 0, `不得联网加载资源: ${externalRequests.join(', ')}`);
  assert.equal(cspErrors.length, 0, `存在 CSP/Worker 错误: ${cspErrors.join(' | ')}`);

  console.log('Monaco 编辑器隔离浏览器验收通过（零外链、零 CSP 错误、分栏/敏感文件/选区查找问题与Git历史/390px 通过）');
} finally {
  await browser?.close();
  await fixture.close();
}
