import {useProfessionalMode} from './professional-mode.mjs';
import assert from 'node:assert/strict';
import http from 'node:http';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { resolve, join, isAbsolute } from 'node:path';
import { pathToFileURL } from 'node:url';
import { startDeliveryFixture, verifyInitialProbe } from '../../test/delivery-fixture.mjs';

const moduleName = process.env.APIX_PLAYWRIGHT_MODULE ?? 'playwright-core';
const { chromium } = await import(isAbsolute(moduleName) ? pathToFileURL(moduleName).href : moduleName);
const executablePath = process.env.APIX_CHROMIUM_PATH ?? 'D:/DevCache/ms-playwright/chromium-1259/chrome-win64/chrome.exe';

const output = resolve('.tmp/verification/app-updates');
mkdirSync(output, { recursive: true });
const specFile = join(output, 'fake-gh-spec.json');
const logFile = join(output, 'fake-gh-calls.log');
const fakeGhBin = resolve('test/fixtures/fake-gh.mjs');
writeFileSync(specFile, JSON.stringify({ status: 200, body: [] }));
rmSync(logFile, { force: true });

let mockSpec = { status: 200, body: [] };
let mockHits = 0;
const mockServer = http.createServer((_req, res) => {
  mockHits++;
  res.writeHead(mockSpec.status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(mockSpec.body));
});
await new Promise(done => mockServer.listen(0, '127.0.0.1', done));
const mockBase = `http://127.0.0.1:${mockServer.address().port}`;

const fixture = await startDeliveryFixture({
  startupMs: 20000,
  serverEnv: {
    APIX_UPDATE_CHECK_TEST_URL: mockBase,
    APIX_GH_COMMAND: fakeGhBin,
    FAKE_GH_SPEC_FILE: specFile,
    FAKE_GH_LOG: logFile,
  },
});
let browser;

const setGhSpec = async spec => writeFileSync(specFile, JSON.stringify(spec));
const ghCalls = () => (existsSync(logFile) ? readFileSync(logFile, 'utf8').trim().split('\n').filter(Boolean).length : 0);

const trustedPrefix = 'https://github.com/Makimasdog/ApiX-Control-Center/releases';
const assertOnlyOfficialLinks = async (card) => {
  const hrefs = await card.locator('a').evaluateAll(els => els.map(a => a.getAttribute('href')));
  for (const href of hrefs) {
    assert.ok(href === trustedPrefix || href.startsWith(trustedPrefix + '/'), `存在非官方链接：${href}`);
  }
};

const assertHealthyStatusBox = async (card, label) => {
  const status = card.locator('[data-updates-status]');
  const text = (await status.innerText()).trim();
  assert.ok(text.length >= 10, `${label} 状态区文案为空或异常过短：${text}`);
  const emptyBoxes = await card.locator('.updates-result').evaluateAll(boxes => boxes.filter(b => !b.textContent.trim()).length);
  assert.equal(emptyBoxes, 0, `${label} 存在空白结果框`);
  if (await card.locator('.updates-result').count()) {
    const box = await card.locator('.updates-result').first().boundingBox();
    assert.ok(box && box.height > 30, `${label} 结果框高度异常：${JSON.stringify(box)}`);
  }
};

try {
  await verifyInitialProbe(fixture);
  browser = await chromium.launch({ headless: true, executablePath });
  const page = await browser.newPage({ viewport: { width: 1920, height: 1080 } });
  page.setDefaultTimeout(15000);
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));

  await fixture.authorize(page);
  await page.goto(fixture.origin, { waitUntil: 'load' });
  await useProfessionalMode(page);
  await page.locator('#sidebar-more-popover > summary').click();
  await page.locator('[data-page-target="settings"]').first().click();

  const card = page.locator('#settings-app-updates');
  await card.waitFor({ state: 'visible' });
  await page.waitForFunction(() => document.querySelector('[data-updates-version]')?.textContent?.startsWith('v'));
  assert.equal(mockHits, 0, '进入设置页时不应自动请求检查更新接口');
  assert.equal(ghCalls(), 0, '进入设置页时不应自动调用 gh');
  assert.equal(await card.locator('[data-updates-mode]').innerText(), '源码运行');
  assert.equal(await card.locator('[data-updates-use-gh]').isChecked(), false, 'gh 授权勾选默认必须为未选中');
  await page.locator('.settings-tabs [role="tab"]').first().waitFor({ state: 'attached', timeout: 20000 }).catch(async err => {
    const debug = await page.evaluate(() => ({ html: document.querySelector('#application-settings')?.innerHTML?.slice(0, 300), pageCls: document.querySelector('#page-settings')?.className }));
    throw new Error(err.message + ' DEBUG=' + JSON.stringify(debug));
  });
  assert.equal(await page.locator('.settings-tabs [role="tab"]').count(), 4, '设置页四个原有分区应保持不变');
  assert.equal(await card.locator('[data-updates-official-link]').getAttribute('href'), trustedPrefix);

  // 卡片宽度收敛，不再撑满整屏导致右侧元素漂移
  const wideBox = await card.boundingBox();
  assert.ok(wideBox.width <= 1122, `宽屏下更新卡片宽度应收敛到 1120px 内，实际 ${wideBox.width}`);

  // 手动获取路径常驻且可复制地址（无剪贴板权限时回退选中）
  const manual = card.locator('[data-updates-manual]');
  assert.match(await manual.innerText(), /手动获取路径/);
  await card.locator('[data-updates-copy]').click();
  await page.waitForFunction(() => /已复制|已选中/.test(document.querySelector('[data-updates-copy]')?.textContent ?? ''));

  // 私有仓库匿名 404：权限不可见，绝不伪装最新，不显示成普通网络重试
  mockSpec = { status: 404, body: { message: 'Not Found' } };
  await card.locator('[data-updates-check]').click();
  await page.waitForFunction(() => document.querySelector('[data-updates-status]')?.textContent?.includes('权限不可见'));
  let statusText = await card.locator('[data-updates-status]').innerText();
  assert.match(statusText, /HTTP 404/);
  assert.match(statusText, /不代表“已是最新”/);
  assert.ok(!statusText.includes('当前已是'), '404 不得伪装成最新版本');
  assert.ok(!statusText.includes('请稍后重试或直接打开官方页面查看'), '404 不应再走旧的泛化重试话术');
  assert.equal(ghCalls(), 0, '匿名 404 不得自动回退调用 gh');
  await assertHealthyStatusBox(card, '匿名404');
  await assertOnlyOfficialLinks(card);
  await page.screenshot({ path: join(output, 'updates-anonymous-404-1920-light.png') });

  // 模拟与本机一致的预发行版，以及下一版。版本来自清单，独立于被测页面。
  const { version } = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8'));
  const [, base, sequence] = /^(\d+\.\d+\.\d+)(?:-beta\.(\d+))?$/.exec(version);
  const currentTag = `v${version}`;
  const nextTag = sequence ? `v${base}-beta.${Number(sequence) + 1}` : `v${base.replace(/\d+$/, n => String(Number(n) + 1))}-beta.1`;
  assert.equal(await card.locator('[data-updates-channel]').inputValue(), sequence ? 'beta' : 'stable');
  await card.locator('[data-updates-channel]').selectOption('stable');
  // 用户显式勾选 gh 授权后，Beta 高于 Stable 时不降级。
  await setGhSpec({
    status: 200,
    body: [
      {
        tag_name: 'v0.5.0',
        prerelease: false,
        draft: false,
        html_url: `${trustedPrefix}/tag/v0.5.0`,
        published_at: '2026-12-20T00:00:00Z',
        assets: [{ name: 'ApiX-Setup-0.5.0-x64.exe', size: 120000000, browser_download_url: `${trustedPrefix}/download/v0.5.0/ApiX-Setup-0.5.0-x64.exe` }],
      },
      {
        tag_name: currentTag,
        prerelease: true,
        draft: false,
        html_url: `${trustedPrefix}/tag/${currentTag}`,
        published_at: '2026-12-21T00:00:00Z',
        assets: [],
      },
    ],
  });
  await card.locator('[data-updates-use-gh]').check();
  await card.locator('[data-updates-check]').click();
  await page.waitForFunction(() => document.querySelector('[data-updates-status]')?.textContent?.includes('无需降级'));
  statusText = await card.locator('[data-updates-status]').innerText();
  assert.ok(statusText.includes(`当前版本 ${currentTag} 已高于最新正式版 v0.5.0`), statusText);
  assert.equal(await card.locator('[data-updates-status] a[href*=".exe"]').count(), 0, 'Beta 高于 Stable 时不得提供降级安装包下载链接');
  assert.equal(ghCalls(), 1, '勾选 gh 并点击后应恰好调用一次 gh');
  await assertHealthyStatusBox(card, 'Beta高于Stable');
  await page.screenshot({ path: join(output, 'updates-beta-above-stable-gh.png') });

  // Beta 通道检查：当前已是 Beta 最新
  await card.locator('[data-updates-channel]').selectOption('beta');
  await card.locator('[data-updates-check]').click();
  await page.waitForFunction(() => document.querySelector('[data-updates-status]')?.textContent?.includes('当前 Beta 测试版已是最新版本'));
  assert.equal(ghCalls(), 2);

  // gh 授权身份也无仓库权限（HTTP 404）：明确提示无权限而非最新
  await setGhSpec({ status: 404, message: 'Not Found' });
  await card.locator('[data-updates-check]').click();
  await page.waitForFunction(() => document.querySelector('[data-updates-status]')?.textContent?.includes('当前 gh 登录身份无权限查看官方 Release'));
  assert.ok(!(await card.locator('[data-updates-status]').innerText()).includes('当前已是'));
  assert.equal(ghCalls(), 3);

  // 取消勾选后回到匿名，不自动外发 gh
  await card.locator('[data-updates-use-gh]').uncheck();
  await card.locator('[data-updates-check]').click();
  await page.waitForFunction(() => document.querySelector('[data-updates-status]')?.textContent?.includes('匿名身份无法查看官方 Release'));
  assert.equal(ghCalls(), 3, '取消勾选 gh 后不得再调用 gh');

  // 仓库可访问但只有预发行版时 Stable 通道返回 no_release，并提供一键切换 Beta 检查
  mockSpec = {
    status: 200,
    body: [{
      tag_name: nextTag,
      prerelease: true,
      draft: false,
      html_url: `${trustedPrefix}/tag/${nextTag}`,
      assets: [],
    }],
  };
  await card.locator('[data-updates-channel]').selectOption('stable');
  await card.locator('[data-updates-check]').click();
  await page.waitForFunction(() => document.querySelector('[data-updates-status]')?.textContent?.includes('官方仓库暂无正式版'));
  assert.ok((await card.locator('[data-updates-status]').innerText()).includes(nextTag));
  await card.locator('[data-updates-switch-channel="beta"]').click();
  await page.waitForFunction(tag => document.querySelector('[data-updates-status]')?.textContent?.includes(`Beta 测试版更新可用：${tag}`), nextTag);
  assert.equal(await card.locator('[data-updates-channel]').inputValue(), 'beta');

  // Stable 更新可用 + 可信安装包链接（原有场景回归）
  mockSpec = {
    status: 200,
    body: [{
      tag_name: 'v0.9.0',
      prerelease: false,
      draft: false,
      html_url: `${trustedPrefix}/tag/v0.9.0`,
      assets: [{
        name: 'ApiX-Setup-0.9.0-x64.exe',
        size: 134217728,
        browser_download_url: `${trustedPrefix}/download/v0.9.0/ApiX-Setup-0.9.0-x64.exe`,
      }],
    }],
  };
  await card.locator('[data-updates-channel]').selectOption('stable');
  await card.locator('[data-updates-check]').click();
  await page.waitForFunction(() => document.querySelector('[data-updates-status]')?.textContent?.includes('正式版更新可用'));
  assert.match(await card.locator('[data-updates-status]').innerText(), /v0\.9\.0/);
  assert.match(await card.locator('[data-updates-status]').innerText(), /源码运行版本/);
  assert.equal(await card.locator('[data-updates-status] a').count(), 2);
  await card.scrollIntoViewIfNeeded();
  await page.screenshot({ path: join(output, 'updates-stable-1440-light.png') });

  await page.locator('#settings-theme').selectOption('dark');
  await page.waitForTimeout(200);
  await page.screenshot({ path: join(output, 'updates-stable-1440-dark.png') });
  await page.locator('#settings-theme').selectOption('system');

  // Beta 通道无预发行版 -> no_beta
  mockSpec = { status: 200, body: [] };
  await card.locator('[data-updates-channel]').selectOption('beta');
  await card.locator('[data-updates-check]').click();
  await page.waitForFunction(() => document.querySelector('[data-updates-status]')?.textContent?.includes('暂无 Beta 测试版'));

  // 非官方链接屏蔽（原有安全边界回归）
  mockSpec = {
    status: 200,
    body: [{
      tag_name: 'v0.9.1-beta.1',
      prerelease: true,
      draft: false,
      html_url: 'https://evil.example/fake-release',
      assets: [{
        name: 'ApiX-Setup-0.9.1-beta.1-x64.exe',
        browser_download_url: 'https://evil.example/fake.exe',
      }],
    }],
  };
  await card.locator('[data-updates-check]').click();
  await page.waitForFunction(() => document.querySelector('[data-updates-status]')?.textContent?.includes('非官方 Release 链接'));
  assert.equal(await card.locator('[data-updates-status] a').count(), 0, '非官方链接不应渲染为可点击链接');
  await assertOnlyOfficialLinks(card);

  // 网络/服务错误（HTTP 503）与非空错误提示
  mockSpec = { status: 503, body: { message: 'down' } };
  await card.locator('[data-updates-check]').click();
  await page.waitForFunction(() => document.querySelector('[data-updates-status]')?.textContent?.includes('HTTP 503'));
  await assertHealthyStatusBox(card, 'HTTP503');

  // 13 套外观主题 × 1440px / 390px：无水平溢出、无空白框、文字与背景不撞色
  await page.locator('#workspace-appearance-open').click();
  const themes = await page.locator('.wa-theme-card').evaluateAll(cards => cards.map(c => c.dataset.theme));
  assert.equal(new Set(themes).size, 13);
  await page.keyboard.press('Escape');

  const contrastSamples = [];
  for (const width of [1440, 390]) {
    await page.setViewportSize({ width, height: width === 390 ? 844 : 960 });
    for (const theme of themes) {
      await page.locator('#workspace-appearance-open').click();
      await page.locator(`#theme-card-${theme}`).click();
      await page.keyboard.press('Escape');
      await card.scrollIntoViewIfNeeded();
      const check = await page.evaluate(() => {
        const doc = document.documentElement;
        const box = document.querySelector('#settings-app-updates .updates-result');
        const status = document.querySelector('[data-updates-status]');
        if (!box || !box.textContent.trim()) return { ok: false, reason: '结果框为空' };
        const cs = getComputedStyle(box);
        return {
          ok: doc.scrollWidth <= doc.clientWidth + 1,
          reason: `scrollWidth=${doc.scrollWidth} clientWidth=${doc.clientWidth}`,
          boxColor: cs.color,
          boxBg: cs.backgroundColor,
          boxHeight: box.getBoundingClientRect().height,
          statusText: status?.textContent?.trim().length ?? 0,
        };
      });
      assert.ok(check.ok, `${width}px 主题 ${theme} 水平溢出或卡片异常：${check.reason}`);
      assert.notEqual(check.boxColor, check.boxBg, `主题 ${theme} 结果框文字与背景同色`);
      assert.ok(check.boxHeight > 30 && check.statusText > 20, `主题 ${theme} 结果框异常`);
      if (width === 390 && ['graphite', 'midnight', 'swiss', 'sakura'].includes(theme)) {
        await page.screenshot({ path: join(output, `updates-390-${theme}.png`) });
      }
      if (width === 1440 && ['light', 'graphite', 'swiss'].includes(theme)) {
        contrastSamples.push({ theme, ...check });
      }
    }
  }
  assert.equal(contrastSamples.length, 3);
  console.log('主题对比抽样：', JSON.stringify(contrastSamples));

  assert.equal(await card.locator('[data-updates-install]').count(), 0);
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.addInitScript(() => {
    window.calls = [];
    window.apixDesktop = { onWorkerRequest() {}, async installUpdate(version, gh, progress) {
      window.calls.push([version, gh]);
      progress('正在下载 50%');
      await new Promise(resolve => { window.finishUpdate = resolve; });
      return window.calls.length === 1 ? 'SHA-256 校验失败' : '';
    } };
  });
  await page.route('**/api/app-version', route => route.fulfill({json:{mode:'desktop',currentVersion:'0.6.0-beta.2'}}));
  await page.route('**/api/app-updates?*', route => route.fulfill({json:{mode:'desktop',currentVersion:'0.6.0-beta.2',
    channel:'beta',status:'update_available',latestVersion:'0.6.0-beta.3',windowsInstaller:{name:'ApiX-Setup-0.6.0-beta.3-x64.exe'}}}));
  await page.reload();
  if (!await card.isVisible()) {
    await page.locator('#sidebar-more-popover > summary').click();
    await page.locator('[data-page-target="settings"]').first().click();
  }
  const install = card.locator('[data-updates-install]');
  await card.locator('[data-updates-check]').click();
  await install.waitFor();
  await card.locator('[data-updates-use-gh]').check();
  assert.equal(await install.count(), 0);
  await card.locator('[data-updates-check]').click();
  for (const message of ['SHA-256 校验失败','正在退出']) {
    await install.click();
    await card.getByText('正在下载 50%').waitFor();
    assert.ok(await install.isDisabled());
    assert.ok(await card.locator('[data-updates-check]').isDisabled());
    await page.evaluate(() => window.finishUpdate());
    await card.getByText(message).waitFor();
  }
  assert.deepEqual(await page.evaluate(() => window.calls), [['0.6.0-beta.3',true],['0.6.0-beta.3',true]]);
  assert.deepEqual(errors, [], `页面出现脚本错误: ${errors.join('; ')}`);
  console.log(JSON.stringify({ passed: true, output, mockHits, ghCalls: ghCalls(), themesChecked: themes.length }));
} finally {
  if (browser) await browser.close();
  await fixture.close();
  await new Promise(done => mockServer.close(done));
}
