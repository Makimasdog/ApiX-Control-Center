import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdir } from 'node:fs/promises';
import { resolve, join, isAbsolute } from 'node:path';
import { pathToFileURL } from 'node:url';
import { startDeliveryFixture, verifyInitialProbe } from '../../test/delivery-fixture.mjs';

const moduleName = process.env.APIX_PLAYWRIGHT_MODULE ?? 'playwright-core';
const { chromium } = await import(isAbsolute(moduleName) ? pathToFileURL(moduleName).href : moduleName);
const executablePath = process.env.APIX_CHROMIUM_PATH ?? 'D:/DevCache/ms-playwright/chromium-1259/chrome-win64/chrome.exe';

let mockSpec = { status: 200, body: [] };
let mockHits = 0;
const mockServer = http.createServer((_req, res) => {
  mockHits++;
  res.writeHead(mockSpec.status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(mockSpec.body));
});
await new Promise(done => mockServer.listen(0, '127.0.0.1', done));
const mockBase = `http://127.0.0.1:${mockServer.address().port}`;
process.env.APIX_UPDATE_CHECK_TEST_URL = mockBase;

const fixture = await startDeliveryFixture({ startupMs: 20000 });
const output = resolve('.tmp/verification/app-updates');
let browser;

try {
  await verifyInitialProbe(fixture);
  await mkdir(output, { recursive: true });
  browser = await chromium.launch({ headless: true, executablePath });
  const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));

  await fixture.authorize(page);
  await page.goto(fixture.origin, { waitUntil: 'load' });
  await page.locator('#sidebar-more-popover > summary').click();
  await page.locator('[data-page-target="settings"]').first().click();

  const card = page.locator('#settings-app-updates');
  await card.waitFor({ state: 'visible' });
  await page.waitForFunction(() => document.querySelector('[data-updates-version]')?.textContent?.startsWith('v'));
  // Confirm zero automatic update check happened on page load
  assert.equal(mockHits, 0, '进入设置页时不应自动请求检查更新接口');
  assert.equal(await card.locator('[data-updates-mode]').innerText(), '源码运行');
  const tabs = page.locator('.settings-tabs [role="tab"]');
  assert.equal(await tabs.count(), 4, '设置页四个原有分区应保持不变');
  const officialHref = await card.locator('[data-updates-official-link]').getAttribute('href');
  assert.equal(officialHref, 'https://github.com/Makimasdog/ApiX-Control-Center/releases');

  // Stable update available with trusted link
  mockSpec = {
    status: 200,
    body: [{
      tag_name: 'v0.9.0',
      prerelease: false,
      draft: false,
      html_url: 'https://github.com/Makimasdog/ApiX-Control-Center/releases/tag/v0.9.0',
      assets: [{
        name: 'ApiX-Setup-0.9.0-x64.exe',
        size: 134217728,
        browser_download_url: 'https://github.com/Makimasdog/ApiX-Control-Center/releases/download/v0.9.0/ApiX-Setup-0.9.0-x64.exe',
      }],
    }],
  };
  await card.locator('[data-updates-check]').click();
  await page.waitForFunction(() => document.querySelector('[data-updates-status]')?.textContent?.includes('发现新的正式版'));
  assert.equal(mockHits, 1);
  assert.match(await card.locator('[data-updates-status]').innerText(), /v0\.9\.0/);
  assert.match(await card.locator('[data-updates-status]').innerText(), /源码运行版本/);
  assert.equal(await card.locator('[data-updates-status] a').count(), 2);
  await card.scrollIntoViewIfNeeded();
  await page.screenshot({ path: join(output, 'updates-stable-1440-light.png') });

  // Dark theme check
  await page.locator('#settings-theme').selectOption('dark');
  await page.waitForTimeout(300);
  await page.screenshot({ path: join(output, 'updates-stable-1440-dark.png') });

  // Beta channel with no prerelease -> explicit no_beta notice
  await card.locator('[data-updates-channel]').selectOption('beta');
  await card.locator('[data-updates-check]').click();
  await page.waitForFunction(() => document.querySelector('[data-updates-status]')?.textContent?.includes('暂无官方 Beta 测试版'));
  assert.equal(mockHits, 2);

  // Untrusted beta link must be blocked with warning
  mockSpec = {
    status: 200,
    body: [{
      tag_name: 'v0.9.1-beta.1',
      prerelease: true,
      draft: false,
      html_url: 'https://evil.example/fake-release',
      assets: [],
    }],
  };
  await card.locator('[data-updates-check]').click();
  await page.waitForFunction(() => document.querySelector('[data-updates-status]')?.textContent?.includes('非官方 Release 链接'));
  assert.equal(await card.locator('[data-updates-status] a').count(), 0, '非官方链接不应渲染为可点击链接');

  // Network error handling
  mockSpec = { status: 503, body: { error: 'down' } };
  await card.locator('[data-updates-check]').click();
  await page.waitForFunction(() => document.querySelector('[data-updates-status]')?.textContent?.includes('HTTP 503'));

  // 390px mobile viewport check (dark and light)
  await page.setViewportSize({ width: 390, height: 844 });
  await card.scrollIntoViewIfNeeded();
  const darkOverflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  assert(darkOverflow <= 1, `390px 深色模式出现横向溢出: ${darkOverflow}`);
  await page.screenshot({ path: join(output, 'updates-390-dark.png') });

  await page.locator('#settings-theme').selectOption('light');
  await page.waitForTimeout(300);
  const lightOverflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  assert(lightOverflow <= 1, `390px 浅色模式出现横向溢出: ${lightOverflow}`);
  await page.screenshot({ path: join(output, 'updates-390-light.png') });

  assert.deepEqual(errors, [], `页面出现脚本错误: ${errors.join('; ')}`);
  console.log(JSON.stringify({ passed: true, output, mockHits, darkOverflow, lightOverflow }));
} finally {
  if (browser) await browser.close();
  await fixture.close();
  await new Promise(done => mockServer.close(done));
  delete process.env.APIX_UPDATE_CHECK_TEST_URL;
}
