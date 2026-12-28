import assert from 'node:assert/strict';
import {existsSync, writeFileSync} from 'node:fs';
import {mkdir, writeFile, truncate} from 'node:fs/promises';
import {isAbsolute, join, resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {git} from '../../src/projects/git.mjs';
import {startDeliveryFixture} from '../../test/delivery-fixture.mjs';
import {buildMultiPagePdf, buildTestPng, MALICIOUS_SVG} from '../../test/reader-fixtures.mjs';

if (!process.env.PLAYWRIGHT_BROWSERS_PATH && existsSync('D:/DevCache/ms-playwright')) {
  process.env.PLAYWRIGHT_BROWSERS_PATH = 'D:/DevCache/ms-playwright';
}

const moduleName = process.env.APIX_PLAYWRIGHT_MODULE ?? 'playwright';
const {chromium} = await import(isAbsolute(moduleName) ? pathToFileURL(moduleName).href : moduleName);

const strictCsp = "default-src 'self'; script-src 'self'; worker-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self' data:; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-src 'none'";
const themes = ['light', 'graphite', 'midnight', 'matcha', 'mocha', 'sakura', 'tokyo', 'oled', 'monochrome', 'swiss', 'native', 'monodeck', 'obsidian'];
const output = resolve('.tmp/verification/file-reader');
await mkdir(output, {recursive: true});

const h = await startDeliveryFixture({
  startupMs: 45000,
  serverEnv: {APIX_OWNER_TOKEN_REQUIRED: '1'},
});

let browser;

async function launchBrowser() {
  try {
    return await chromium.launch({headless: true, channel: process.env.APIX_BROWSER_CHANNEL});
  } catch {
    try {
      return await chromium.launch({headless: true});
    } catch {
      return chromium.launch({headless: true, channel: 'msedge'});
    }
  }
}

try {
  // 准备隔离项目文件与 Git 索引/工作区分叉
  const pdfWorktree = buildMultiPagePdf([
    {label: 'WorktreePdfV2Alpha', extra: 'CommonSearchToken alpha WorktreeOnlyTokenAlpha'},
    {label: 'WorktreePdfV2Beta', extra: 'CommonSearchToken beta'},
    {label: 'WorktreePdfV2Gamma', extra: 'CommonSearchToken gamma', chinese: '轻量阅读器中文测试页'},
  ]);
  const pdfStaged = buildMultiPagePdf([
    {label: 'StagedIndexPdfV1First', extra: 'StagedOnlyTokenFirst'},
    {label: 'StagedIndexPdfV1Second', extra: 'StagedOnlyTokenSecond'},
  ]);

  await writeFile(join(h.project, 'sample.pdf'), pdfWorktree);
  await writeFile(join(h.project, 'photo.png'), buildTestPng(360, 240, [40, 120, 220]));
  await writeFile(join(h.project, 'icon.svg'), MALICIOUS_SVG, 'utf8');
  await writeFile(join(h.project, 'guide.md'), '# 工作区标题V2\n\n工作区未暂存段落\n\n| 列A | 列B |\n|---|---|\n| 1 | 2 |\n', 'utf8');
  await writeFile(join(h.project, 'data.bin'), Buffer.from([0x00, 0x01, 0x7f, 0xff, 0x00]));
  await writeFile(join(h.project, '.env'), 'SECRET_TOKEN=must-never-leak\n', 'utf8');
  await writeFile(join(h.project, 'huge.pdf'), pdfWorktree);
  await truncate(join(h.project, 'huge.pdf'), 21 * 1024 * 1024);

  await git(h.project, ['init', '-b', 'main']);
  await git(h.project, ['config', 'user.name', 'test']);
  await git(h.project, ['config', 'user.email', 'test@example.org']);
  await git(h.project, ['add', '--', 'sample.pdf', 'guide.md']);
  await git(h.project, ['commit', '-m', 'baseline']);

  // 暂存 PDF V1（2 页）与 Markdown V1，再把工作区改成 V2（3 页 PDF）
  writeFileSync(join(h.project, 'sample.pdf'), pdfStaged);
  await writeFile(join(h.project, 'guide.md'), '# 暂存版标题V1\n\n暂存区段落文字\n', 'utf8');
  await git(h.project, ['add', '--', 'sample.pdf', 'guide.md', 'photo.png', 'icon.svg']);
  await writeFile(join(h.project, 'sample.pdf'), pdfWorktree);
  await writeFile(join(h.project, 'guide.md'), '# 工作区标题V2\n\n工作区未暂存段落\n\n| 列A | 列B |\n|---|---|\n| 1 | 2 |\n', 'utf8');

  browser = await launchBrowser();

  /* ==================== Part 1: 精确 Electron CSP 独立阅读器验证 ==================== */
  const harnessContext = await browser.newContext({viewport: {width: 1280, height: 860}});
  const page = await harnessContext.newPage();
  page.setDefaultTimeout(45000);
  const errors = [];
  const cspErrors = [];
  const externalRequests = [];
  const dialogs = [];

  page.on('pageerror', error => errors.push(error.message));
  page.on('console', msg => {
    if (msg.type() === 'error' && /Content Security Policy|Refused to|violates/i.test(msg.text())) cspErrors.push(msg.text());
  });
  page.on('dialog', dialog => {
    dialogs.push(dialog.message());
    void dialog.dismiss();
  });
  page.on('request', req => {
    const url = req.url();
    if ((url.startsWith('http://') || url.startsWith('https://')) && !url.startsWith(h.origin)) {
      externalRequests.push(url);
    }
  });

  const localOnly = route => new URL(route.request().url()).origin === h.origin ? route.continue() : route.abort();
  await page.route('**/*', localOnly);
  await page.route('**/reader-harness', route => route.fulfill({
    contentType: 'text/html; charset=utf-8',
    headers: {'Content-Security-Policy': strictCsp},
    body: [
      '<!doctype html><html lang="zh-CN" data-theme="light">',
      '<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">',
      '<link rel="stylesheet" href="/tokens.css">',
      '<link rel="stylesheet" href="/design-system.css">',
      '<link rel="stylesheet" href="/project-editor.css">',
      '<link rel="stylesheet" href="/workspace-views.css">',
      '<link rel="stylesheet" href="/file-reader.css">',
      '</head>',
      '<body style="margin:0;height:100vh;display:flex;flex-direction:column;">',
      '<div id="host" style="flex:1;min-height:0;display:flex;flex-direction:column;"></div>',
      '<script type="module" src="/reader-harness.js"></script>',
      '</body></html>',
    ].join(''),
  }));
  await page.route('**/reader-harness.js', route => route.fulfill({
    contentType: 'text/javascript; charset=utf-8',
    body: [
      "import { mountFileReader } from '/dist/web/file-reader.js';",
      'window.__cspViolations = [];',
      "document.addEventListener('securitypolicyviolation', e => window.__cspViolations.push(e.violatedDirective + ':' + e.blockedURI));",
      "const reader = mountFileReader(document.getElementById('host'));",
      'window.__reader = reader;',
      'window.__setReaderTarget = target => reader.setTarget(target);',
      'window.__applyTheme = async id => {',
      "  const m = await import('/dist/web/workspace-appearance.js');",
      '  const theme = m.THEMES[id];',
      '  const computed = m.computeAppearance({ ...m.APPEARANCE_DEFAULTS, theme: id });',
      '  const rootEl = document.documentElement;',
      '  rootEl.dataset.theme = theme.dark ? \'dark\' : \'light\';',
      '  rootEl.dataset.appearanceTheme = id;',
      '  for (const [k, v] of Object.entries(computed.vars)) rootEl.style.setProperty(k, v);',
      '  return true;',
      '};',
      "window.dispatchEvent(new Event('reader-harness-ready'));",
    ].join('\n'),
  }));
  await harnessContext.addCookies([{name: `apix_owner_${new URL(h.origin).port}`, value: process.env.APIX_OWNER_TOKEN, url: h.origin, httpOnly: true, sameSite: 'Strict'}]);
  await page.goto(`${h.origin}/reader-harness`);
  await page.waitForFunction(() => Boolean(window.__setReaderTarget));

  const setReader = target => page.evaluate(t => window.__setReaderTarget(t), target);
  const pdfTarget = (path = 'sample.pdf', scope) => ({
    source: scope ? {type: 'git', projectId: h.projectId, path, scope} : {type: 'workspace', projectId: h.projectId, path},
    showDiff: false,
    defaultMode: 'preview',
  });

  // 1) 多页 PDF 离线渲染、翻页、页码跳转、文本选择、搜索、缩放、中文 CMap
  await setReader(pdfTarget('sample.pdf'));
  const canvas = page.locator('[data-reader-canvas]');
  await canvas.waitFor();
  await page.waitForFunction(() => document.querySelector('.file-reader-pdf-scroll')?.getAttribute('data-reader-page-num') === '1' && Boolean(document.querySelector('.file-reader-page .textLayer span')));

  const nonWhite = await canvas.evaluate(el => {
    const ctx = el.getContext('2d');
    const data = ctx.getImageData(0, 0, Math.min(200, el.width), Math.min(200, el.height)).data;
    let count = 0;
    for (let i = 0; i < data.length; i += 4) if (data[i] < 245 || data[i + 1] < 245 || data[i + 2] < 245) count++;
    return count;
  });
  assert(nonWhite > 500, `PDF canvas 应为真实渲染而非空白（非白像素 ${nonWhite}）`);
  assert.match(await page.locator('[data-reader-page-total]').innerText(), /3/);

  // 真实鼠标在文本层拖拽选择
  const spanBox = await page.locator('.file-reader-page .textLayer span').filter({hasText: 'WorktreePdfV2Alpha'}).first().boundingBox();
  assert(spanBox, '第 1 页文本层必须包含可定位文字 span');
  await page.mouse.move(spanBox.x + 2, spanBox.y + spanBox.height / 2);
  await page.mouse.down();
  await page.mouse.move(spanBox.x + spanBox.width - 2, spanBox.y + spanBox.height / 2, {steps: 8});
  await page.mouse.up();
  const selectedText = await page.evaluate(() => window.getSelection()?.toString() ?? '');
  assert(selectedText.trim().length > 0, `PDF 文本层拖拽选择应能选中文本，实际为「${selectedText}」`);
  await page.evaluate(() => window.getSelection()?.removeAllRanges());

  // 翻页按钮与页码输入跳转
  await page.locator('[data-reader-action="next-page"]').click();
  await page.waitForFunction(() => document.querySelector('.file-reader-pdf-scroll')?.getAttribute('data-reader-page-num') === '2');
  assert.equal(await page.locator('[data-reader-page-input]').inputValue(), '2');
  await page.locator('[data-reader-page-input]').fill('3');
  await page.locator('[data-reader-page-input]').press('Enter');
  await page.waitForFunction(() => document.querySelector('.file-reader-pdf-scroll')?.getAttribute('data-reader-page-num') === '3');
  await page.waitForFunction(() => document.querySelector('.textLayer')?.textContent?.includes('轻量阅读器中文测试页'));
  await page.screenshot({path: join(output, 'csp-pdf-page3-cjk.png'), animations: 'disabled'});

  // 全文搜索跳页与下一处导航
  const searchInput = page.locator('[data-reader-search]');
  await searchInput.fill('WorktreePdfV2Alpha');
  await page.waitForFunction(() => document.querySelector('[data-reader-search-status]')?.textContent === '1/1');
  await page.waitForFunction(() => document.querySelector('.file-reader-pdf-scroll')?.getAttribute('data-reader-page-num') === '1');
  assert((await page.locator('.reader-search-rect').count()) >= 1, '搜索命中后应有高亮框');

  await searchInput.fill('CommonSearchToken');
  await page.waitForFunction(() => document.querySelector('[data-reader-search-status]')?.textContent === '1/3');
  await page.locator('[data-reader-action="search-next"]').click();
  await page.locator('[data-reader-search-status]').filter({hasText: '2/3'}).waitFor();
  await searchInput.fill('不存在的检索词xyz');
  await page.locator('[data-reader-search-status]').filter({hasText: '0/0'}).waitFor();

  // 缩放与适应
  await page.locator('[data-reader-action="fit-page"]').click();
  await page.waitForFunction(() => {
    const box = document.querySelector('.file-reader-page');
    const body = document.querySelector('.file-reader-body');
    return Boolean(box && body && box.getBoundingClientRect().height <= body.clientHeight - 10);
  });
  const zoomBefore = Number(await page.locator('[data-reader-zoom-label]').innerText().then(t => parseInt(t, 10)));
  await page.locator('[data-reader-action="zoom-in"]').click();
  await page.waitForFunction(prev => parseInt(document.querySelector('[data-reader-zoom-label]')?.textContent ?? '0', 10) > prev, zoomBefore);
  const customScale = await page.locator('.file-reader-pdf-scroll').getAttribute('data-reader-scale');
  await page.locator('[data-reader-action="fit-width"]').click();
  await page.waitForFunction(prev => document.querySelector('.file-reader-pdf-scroll')?.getAttribute('data-reader-scale') !== prev, customScale);

  // 2) 图片缩放/适应与 SVG 安全渲染
  await setReader(pdfTarget('photo.png'));
  const img = page.locator('[data-reader-img]');
  await img.waitFor();
  await page.waitForFunction(() => document.querySelector('[data-reader-img]')?.getAttribute('data-natural-width') === '360');
  await page.locator('[data-reader-action="img-actual"]').click();
  assert.equal(await img.getAttribute('data-rendered-width'), '360');
  await page.locator('[data-reader-action="zoom-in"]').click();
  assert.equal(await img.getAttribute('data-rendered-width'), '432');
  await page.locator('[data-reader-action="img-fit"]').click();
  const fittedWidth = Number(await img.getAttribute('data-rendered-width'));
  assert(fittedWidth > 0 && fittedWidth <= 360 * 8, '图片适应窗口应给出有效渲染宽度');
  await page.screenshot({path: join(output, 'csp-image-fit.png'), animations: 'disabled'});

  await setReader(pdfTarget('icon.svg'));
  await page.locator('[data-reader-svg]').waitFor();
  await page.waitForFunction(() => document.querySelector('.file-reader-image-stage')?.dataset.loaded === '1');
  assert.equal(await page.locator('[data-file-reader] script').count(), 0, '阅读器内不得插入任何 script 节点');
  assert.equal(await page.evaluate(() => window.__svgExecuted), undefined, 'SVG 内脚本绝不能执行');
  assert.deepEqual(dialogs, [], 'SVG 不得触发 alert 弹窗');
  await page.screenshot({path: join(output, 'csp-svg-safe.png'), animations: 'disabled'});

  // 3) Markdown 预览/源码、原始 HTML 与远程图片/脚本/链接安全
  const maliciousMd = [
    '# Markdown真实预览标题',
    '',
    '<script>globalThis.__mdScript = 1</script>',
    '<img src="x" onerror="globalThis.__mdOnerror = 1">',
    '',
    '![远程图](https://external.invalid/a.png) ![本地图](photo.png)',
    '',
    '[危险外链](javascript:globalThis.__mdJsLink=1) [普通外链](https://evil.example/)',
    '',
    '```js',
    'const raw = "<b>code</b>";',
    '```',
  ].join('\n');
  await setReader({source: {type: 'workspace', projectId: h.projectId, path: 'guide.md'}, defaultMode: 'preview', inlineText: maliciousMd, cacheKey: 'md-xss'});
  await page.locator('[data-reader-markdown]').waitFor();
  assert.equal(await page.locator('.file-reader-markdown h1').innerText(), 'Markdown真实预览标题');
  assert.equal(await page.locator('.file-reader-markdown script').count(), 0, 'Markdown 预览不允许 script 节点');
  assert.equal(await page.evaluate(() => Boolean(window.__mdScript || window.__mdOnerror || window.__mdJsLink)), false);
  assert.equal(await page.locator('.file-reader-markdown img[src^="https://external.invalid"]').count(), 0, '远程 Markdown 图片不得生成 img');
  assert((await page.locator('.reader-md-img-blocked').count()) >= 1, '远程图片应显示屏蔽提示');
  // 本地相对图片通过项目阅读器接口加载（同源鉴权）
  await page.waitForFunction(() => Array.from(document.querySelectorAll('.file-reader-markdown img')).some(el => el.complete && el.naturalWidth === 360));
  await page.locator('.file-reader-markdown .reader-md-link').last().click();
  assert.equal(new URL(page.url()).pathname, '/reader-harness', '点击外链不得离开阅读器');
  await page.screenshot({path: join(output, 'csp-markdown-safe.png'), animations: 'disabled'});

  // Git staged Markdown 预览 vs 源码严格读索引
  await setReader(pdfTarget('guide.md', 'staged'));
  await page.locator('[data-reader-markdown]').waitFor();
  await page.locator('.file-reader-markdown h1').filter({hasText: '暂存版标题V1'}).waitFor();
  assert(!(await page.locator('.file-reader-markdown').innerText()).includes('工作区标题V2'));
  await page.locator('[data-reader-mode="source"]').click();
  await page.locator('[data-reader-markdown-source]').waitFor();
  assert.match(await page.locator('[data-reader-markdown-source]').innerText(), /^# 暂存版标题V1/);

  // 4) 不支持二进制、敏感文件、超限、路径穿越
  await setReader(pdfTarget('data.bin'));
  await page.locator('.file-reader-notice.is-unsupported').waitFor();
  assert.match(await page.locator('.file-reader-notice').innerText(), /暂不支持内置预览/);

  await setReader(pdfTarget('.env'));
  await page.locator('.file-reader-notice.is-sensitive').waitFor();
  assert.match(await page.locator('.file-reader-notice').innerText(), /敏感文件受保护/);

  await setReader(pdfTarget('huge.pdf'));
  await page.locator('.file-reader-notice.is-oversize').waitFor();
  assert.match(await page.locator('.file-reader-notice').innerText(), /超出预览大小上限/);

  const traversalStatus = await page.evaluate(async ({origin, projectId}) => {
    const r = await fetch(`${origin}/api/projects/${encodeURIComponent(projectId)}/files/reader-content?path=..%2Fpackage.json`);
    return r.status;
  }, {origin: h.origin, projectId: h.projectId});
  assert.equal(traversalStatus, 403, `路径穿越应返回 403，实际 ${traversalStatus}`);

  // 5) 13 主题真实 token 应用 + 阅读器配色可读 + PDF 仍能正常显示
  for (const id of themes) {
    await page.evaluate(t => window.__applyTheme(t), id);
    const check = await page.evaluate(() => {
      const bar = document.querySelector('.file-reader-bar');
      const cs = getComputedStyle(bar);
      return {bg: cs.backgroundColor, color: cs.color, theme: document.documentElement.dataset.appearanceTheme};
    });
    assert.equal(check.theme, id);
    assert.notEqual(check.bg, 'rgba(0, 0, 0, 0)');
    assert.notEqual(check.bg, check.color, `主题 ${id} 背景与文字颜色不能相同`);
  }
  // 深色主题下拍一张 PDF 阅读图
  await page.evaluate(() => window.__applyTheme('graphite'));
  await setReader(pdfTarget('sample.pdf'));
  await page.locator('[data-reader-canvas]').waitFor();
  await page.waitForFunction(() => document.querySelector('.file-reader-pdf-scroll')?.getAttribute('data-reader-page-num') === '1');
  await page.screenshot({path: join(output, 'csp-pdf-graphite-dark.png'), animations: 'disabled'});

  // 6) 独立阅读器 390px 窄屏 + 严格 CSP
  await page.setViewportSize({width: 390, height: 844});
  await setReader(pdfTarget('photo.png'));
  await page.waitForFunction(() => document.querySelector('.file-reader-image-stage')?.dataset.loaded === '1');
  await page.locator('[data-reader-action="zoom-in"]').click();
  assert(await page.evaluate(() => document.documentElement.scrollWidth <= 390), '390px 图片阅读器不得横向溢出');
  await page.screenshot({path: join(output, 'mobile-390-image-harness.png'), animations: 'disabled'});

  await setReader(pdfTarget('sample.pdf'));
  await page.locator('[data-reader-canvas]').waitFor();
  await page.waitForFunction(() => document.querySelector('.file-reader-pdf-scroll')?.getAttribute('data-reader-page-num') === '1');
  await page.locator('[data-reader-action="next-page"]').click();
  await page.waitForFunction(() => document.querySelector('.file-reader-pdf-scroll')?.getAttribute('data-reader-page-num') === '2');
  assert(await page.evaluate(() => document.documentElement.scrollWidth <= 390), '390px PDF 阅读器不得横向溢出');
  await page.screenshot({path: join(output, 'mobile-390-pdf-harness.png'), animations: 'disabled'});

  assert.deepEqual(externalRequests, [], `严格 CSP 阅读器不得发起任何第三方远程请求：${externalRequests.join(', ')}`);
  assert.deepEqual(await page.evaluate(() => window.__cspViolations), [], '不得有 securitypolicyviolation');
  assert.deepEqual(cspErrors, [], `不得有 CSP 拒绝控制台错误：${cspErrors.join('; ')}`);
  assert.deepEqual(errors, [], `阅读器 harness 不得有未捕获异常：${errors.join('; ')}`);
  await harnessContext.close();
  console.log('Part 1 严格 CSP 阅读器 harness 验证通过');

  /* ==================== Part 2: 真实工作台集成（文件树 / Git 面板 / 视图 C） ==================== */
  const workContext = await browser.newContext({viewport: {width: 1440, height: 920}});
  const work = await workContext.newPage();
  work.setDefaultTimeout(25000);
  const workErrors = [];
  const workExternal = [];
  work.on('pageerror', err => workErrors.push(err.message));
  work.on('request', req => {
    const url = req.url();
    if ((url.startsWith('http://') || url.startsWith('https://')) && !url.startsWith(h.origin)) workExternal.push(url);
  });
  await work.route('**/*', localOnly);
  await h.authorize(work);
  await work.addInitScript(id => localStorage.setItem('apix.selectedProject', id), h.projectId);
  await work.goto(h.origin);

  // 选中项目（若快照默认项目不同，走侧栏选择）
  await work.locator(`#sidebar-projects [data-select-project="${h.projectId}"]`).waitFor({state: 'attached'});
  const treeItem = work.locator('[data-tree-file="sample.pdf"]');
  if (!(await treeItem.isVisible().catch(() => false))) {
    const selectBtn = work.locator(`#sidebar-projects [data-select-project="${h.projectId}"]`);
    if (await work.locator('#main-navigation').evaluate(el => el.inert)) await work.locator('#navigation-toggle').click();
    await selectBtn.click();
  }
  await work.locator('[data-tree-file="sample.pdf"]').waitFor();

  // 1) 文件树工作区 PDF 阅读（应读工作区 3 页 PDF）
  await work.locator('[data-tree-file="sample.pdf"]').click();
  const editorReader = work.locator('[data-editor-reader-mount] [data-file-reader]');
  await editorReader.waitFor({state: 'visible'});
  await editorReader.locator('[data-reader-canvas]').waitFor();
  await work.waitForFunction(() => document.querySelector('[data-editor-reader-mount] .file-reader-pdf-scroll')?.getAttribute('data-reader-page-num') === '1');
  assert.match(await editorReader.locator('[data-reader-source-badge]').innerText(), /工作区文件/);
  assert.match(await editorReader.locator('[data-reader-page-total]').innerText(), /3/);
  assert(await work.locator('[data-editor-reader-mount]').evaluate(el => el.getBoundingClientRect().height > 200));

  // IDE 与 A 复用编辑器和主助手，切换时保留 PDF 与外部直聊草稿。
  const switcher = name => work.locator('.workspace-view-switch [data-workspace-view-target="'+name+'"]').click();
  await switcher('IDE');
  await editorReader.locator('[data-reader-canvas]').waitFor();
  const agent = work.locator('#assistant-agent-select');
  await agent.selectOption('runtime:codex');
  await work.locator('#assistant-agent-target').waitFor();
  await work.locator('#assistant-input').fill('PDF 直聊草稿');
  await switcher('A');
  await switcher('IDE');
  assert.equal(await work.locator('#assistant-input').inputValue(), 'PDF 直聊草稿');
  assert.equal(await agent.inputValue(), 'runtime:codex');
  assert.equal(await work.locator('#ide-chat').count(), 1);
  assert.equal(await editorReader.count(), 1);
  await editorReader.locator('[data-reader-canvas]').waitFor();
  await work.locator('#assistant-input').fill('');
  await agent.selectOption('builtin');
  await switcher('A');

  // 图片
  await work.locator('[data-tree-file="photo.png"]').click();
  await editorReader.locator('[data-reader-img]').waitFor({state: 'visible'});
  await work.waitForFunction(() => document.querySelector('[data-editor-reader-mount] [data-reader-img]')?.getAttribute('data-natural-width') === '360');

  // SVG（文件树默认安全预览，也可切源码看 XML）
  await work.locator('[data-tree-file="icon.svg"]').click();
  await editorReader.locator('[data-reader-svg]').waitFor({state: 'visible'});
  await work.locator('[data-editor-md-toggle]').click();
  await work.locator('[data-editor-primary] .monaco-editor').waitFor({state: 'visible'});
  await work.locator('[data-editor-md-toggle]').click();
  await editorReader.locator('[data-reader-svg]').waitFor({state: 'visible'});

  // Markdown 源码（Monaco）/预览切换
  await work.locator('[data-tree-file="guide.md"]').click();
  await work.locator('[data-editor-primary] .monaco-editor').waitFor({state: 'visible'});
  await work.locator('[data-editor-md-toggle]').click();
  await editorReader.locator('[data-reader-markdown]').waitFor({state: 'visible'});
  assert.match(await editorReader.locator('.file-reader-markdown h1').innerText(), /工作区标题V2/);
  await work.locator('[data-editor-md-toggle]').click();
  await work.locator('[data-editor-primary] .monaco-editor').waitFor({state: 'visible'});

  // 不支持二进制提示
  await work.locator('[data-tree-file="data.bin"]').click();
  await work.locator('[data-editor-overlay]').waitFor({state: 'visible'});
  assert.match(await work.locator('[data-editor-overlay]').innerText(), /二进制文件.*暂不支持内置预览/);
  console.log('工作台文件树阅读器（PDF/图片/SVG/Markdown/二进制）通过');

  // 2) Git 面板：暂存 PDF 用索引 2 页，未暂存 PDF 用工作区 3 页，明确区分预览与差异
  await work.locator('#assistant-git-toggle').click();
  const gitPane = work.locator('#assistant-git-pane');
  await gitPane.waitFor({state: 'visible'});
  await gitPane.locator('[data-git-refresh]').click();
  await gitPane.locator('[data-git-group="staged"] [data-git-diff-path="sample.pdf"]').waitFor({state: 'visible'});

  await gitPane.locator('[data-git-group="staged"] [data-git-diff-path="sample.pdf"]').click();
  const gitDiffPreview = work.locator('[data-git-diff-preview]');
  const gitReader = gitDiffPreview.locator('[data-file-reader]');
  await gitReader.locator('[data-reader-canvas]').waitFor({state: 'visible'});
  await work.waitForFunction(() => document.querySelector('[data-git-diff-preview] .file-reader-pdf-scroll')?.getAttribute('data-reader-page-num') === '1');
  assert.equal(await gitReader.locator('[data-reader-source-badge]').getAttribute('data-source-kind'), 'index');
  assert.match(await gitReader.locator('[data-reader-source-badge]').innerText(), /索引暂存版/);
  assert.match(await gitReader.locator('[data-reader-page-total]').innerText(), /2/);

  // 搜索证明暂存预览是索引版 PDF 文本，不含工作区独有标记
  await gitReader.locator('[data-reader-search]').fill('StagedOnlyTokenFirst');
  await gitReader.locator('[data-reader-search-status]').filter({hasText: '1/1'}).waitFor();
  await gitReader.locator('[data-reader-search]').fill('WorktreeOnlyTokenAlpha');
  await gitReader.locator('[data-reader-search-status]').filter({hasText: '0/0'}).waitFor();
  await gitReader.locator('[data-reader-search]').fill('');

  // 切换「差异」再切回「预览」
  await gitReader.locator('[data-reader-mode="diff"]').click();
  await gitReader.locator('[data-reader-diff-host]').waitFor({state: 'visible'});
  assert((await gitReader.locator('[data-reader-diff-host] .git-diff-line').count()) > 0 || (await gitReader.locator('[data-reader-diff-host]').innerText()).includes('差异'), '差异页应显示真实 diff 行或差异说明');
  await gitReader.locator('[data-reader-mode="preview"]').click();
  await gitReader.locator('[data-reader-canvas]').waitFor({state: 'visible'});
  await work.screenshot({path: join(output, 'workbench-git-staged-pdf-preview.png'), animations: 'disabled'});

  // 同文件未暂存条目：预览读工作区 3 页 PDF
  await gitPane.locator('[data-git-group="unstaged"] [data-git-diff-path="sample.pdf"]').click();
  await work.waitForFunction(() => document.querySelector('[data-git-diff-preview] .file-reader-pdf-scroll')?.getAttribute('data-reader-page-num') === '1');
  assert.equal(await gitReader.locator('[data-reader-source-badge]').getAttribute('data-source-kind'), 'worktree');
  assert.match(await gitReader.locator('[data-reader-page-total]').innerText(), /3/);

  // 暂存 Markdown 预览 / 源码 / 差异三态区分
  await gitPane.locator('[data-git-group="staged"] [data-git-diff-path="guide.md"]').click();
  const addedTitle = gitReader.locator('.git-diff-line.is-add').filter({hasText: '暂存版标题V1'});
  await addedTitle.waitFor();
  await work.reload();
  await addedTitle.waitFor();
  await gitReader.locator('[data-reader-mode="preview"]').click();
  await gitReader.locator('.file-reader-markdown h1').filter({hasText: '暂存版标题V1'}).waitFor({state: 'visible'});
  await gitReader.locator('[data-reader-mode="source"]').click();
  await gitReader.locator('[data-reader-markdown-source]').waitFor({state: 'visible'});
  assert.match(await gitReader.locator('[data-reader-markdown-source]').innerText(), /暂存版标题V1/);
  await gitReader.locator('[data-reader-mode="diff"]').click();
  await gitReader.locator('.git-diff-line.is-add').filter({hasText: '暂存版标题V1'}).waitFor({state: 'visible'});

  // 暂存图片预览
  await gitPane.locator('[data-git-group="staged"] [data-git-diff-path="photo.png"]').click();
  await gitReader.locator('[data-reader-img]').waitFor({state: 'visible'});
  await work.waitForFunction(() => document.querySelector('[data-git-diff-preview] [data-reader-img]')?.getAttribute('data-natural-width') === '360');
  console.log('工作台 Git 面板预览/差异与暂存索引隔离通过');

  // 3) 视图 C 代码审查：阅读器集成、选择不同 scope、原有暂存/取消暂存能力保留
  await work.keyboard.press('Control+k');
  const search = work.locator('#agent-navigator input');
  await search.fill('这次改了哪些文件');
  await search.press('Enter');
  await work.locator('.wv-q-main[data-key="staged|guide.md"]').click();
  await work.locator('.wv-c-diff [data-reader-diff-host]').filter({hasText: '暂存版标题V1'}).waitFor();
  await work.locator('.wv-c-side').getByRole('button', {name: '返回工作台'}).click();
  await work.locator('body[data-workspace-view="A"]').waitFor();
  await work.locator('[data-workspace-view-target="C"]:visible').first().click();
  await work.locator('[data-wv-view="C"]').waitFor({state: 'visible'});
  await work.locator('.wv-q-main[data-key="staged|sample.pdf"]').waitFor({state: 'visible'});
  await work.locator('.wv-q-main[data-key="staged|sample.pdf"]').click();
  const reviewReader = work.locator('.wv-c-diff [data-file-reader]');
  await reviewReader.locator('[data-reader-canvas]').waitFor({state: 'visible'});
  assert.equal(await reviewReader.locator('[data-reader-source-badge]').getAttribute('data-source-kind'), 'index');
  assert.match(await reviewReader.locator('[data-reader-page-total]').innerText(), /2/);

  // 触发一次无关 re-render（例如折叠/折行按钮或状态刷新后）页码与阅读器保持
  await reviewReader.locator('[data-reader-action="next-page"]').click();
  await work.waitForFunction(() => document.querySelector('.wv-c-diff .file-reader-pdf-scroll')?.getAttribute('data-reader-page-num') === '2');
  await work.locator('[data-wv-action="toggle-wrap"]').click();
  await work.waitForTimeout(200);
  assert.equal(await reviewReader.locator('[data-reader-page-input]').inputValue(), '2', '视图 C 重渲染不得重置 PDF 页码');

  // 原有 stage / unstage 按钮能力不回归
  await work.locator('.wv-q-main[data-key="untracked|data.bin"]').click();
  await work.locator('[data-wv-action="stage-entry"][data-key="untracked|data.bin"]').click();
  await work.locator('.wv-q-main[data-key="staged|data.bin"]').waitFor({state: 'visible'});
  await work.locator('.wv-q-main[data-key="staged|data.bin"]').click();
  await work.locator('.wv-c-diff [data-reader-mode="diff"]').waitFor({state: 'visible'});
  await work.locator('.wv-c-diff [data-reader-mode="diff"]').click();
  await work.locator('.wv-c-diff [data-reader-diff-host]').waitFor({state: 'visible'});

  // 390px 审查视图与文件树实测
  await work.setViewportSize({width: 390, height: 844});
  await work.waitForTimeout(200);
  await work.locator('.wv-q-main[data-key="staged|sample.pdf"]').click();
  await reviewReader.locator('[data-reader-canvas]').waitFor({state: 'visible'});
  assert(await work.evaluate(() => document.documentElement.scrollWidth <= 390), '390px 审查阅读器页面不得横向溢出');
  const reviewBodyHeight = await reviewReader.locator('.file-reader-body').evaluate(el => el.clientHeight);
  assert(reviewBodyHeight >= 180, `390px 审查视图 PDF 正文区应有可读高度，实际 ${reviewBodyHeight}px`);
  await work.screenshot({path: join(output, 'mobile-390-review-pdf.png'), animations: 'disabled'});

  await work.locator('[data-workspace-view-target="A"]:visible').first().click();
  const filesPane = work.locator('#assistant-files-pane');
  if (!(await filesPane.isVisible())) await work.locator('#assistant-files-toggle').click();
  await work.locator('[data-tree-file="sample.pdf"]').click();
  await editorReader.locator('[data-reader-canvas]').waitFor({state: 'visible'});
  assert(await work.evaluate(() => document.documentElement.scrollWidth <= 390), '390px 文件树 PDF 阅读不得横向溢出');
  await work.screenshot({path: join(output, 'mobile-390-tree-pdf.png'), animations: 'disabled'});

  assert.deepEqual(workExternal, [], `工作台阅读过程不得请求第三方远程资源：${workExternal.join(', ')}`);
  assert.deepEqual(workErrors, [], `工作台阅读过程不得有未捕获异常：${workErrors.join('; ')}`);
  await workContext.close();

  console.log('verify-file-reader: 全部通过');
  console.log(`截图输出目录：${output}`);
  } catch (err) {
  console.error('VERIFY FAILED:', err instanceof Error ? err.message : err);
  try {
    const pages = browser.contexts().flatMap(c => c.pages());
    for (const pg of pages) {
      if (pg.url().includes('reader-harness')) {
        console.error('HARNESS STATE:', await pg.evaluate(() => ({
          txt: document.querySelector('.textLayer')?.textContent,
          notice: document.querySelector('.file-reader-notice')?.innerText,
          pageNum: document.querySelector('.file-reader-pdf-scroll')?.getAttribute('data-reader-page-num'),
          internalPage: document.querySelector('.file-reader')?.dataset.pdfInternalPage,
          seq: document.querySelector('.file-reader')?.dataset.pdfSeq,
          input: document.querySelector('[data-reader-page-input]')?.value,
          jumps: document.querySelector('.file-reader')?.dataset.pdfJumpLog,
          csp: window.__cspViolations,
        })));
      }
    }
  } catch (e) { console.error('dump err', e); }
  throw err;
} finally {
  await browser?.close();
  await h.close();
}
