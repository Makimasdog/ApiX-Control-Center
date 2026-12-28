import {useProfessionalMode} from './professional-mode.mjs';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { isAbsolute, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { pathToFileURL } from 'node:url';
import { git } from '../../src/projects/git.mjs';
import { startDeliveryFixture } from '../../test/delivery-fixture.mjs';

const moduleName = process.env.APIX_PLAYWRIGHT_MODULE ?? 'playwright';
const { chromium } = await import(isAbsolute(moduleName) ? pathToFileURL(moduleName).href : moduleName);
const output = resolve('.tmp/verification/arena');
await mkdir(output, { recursive: true });

const cliDir = await mkdtemp(join(tmpdir(), 'apix-arena-ui-cli-'));
const codexFile = join(cliDir, 'codex.mjs');
const piFile = join(cliDir, 'pi.mjs');
await writeFile(codexFile, `
import { writeFileSync } from 'node:fs';
let p = '';
process.stdin.on('data', c => { p += c.toString(); });
process.stdin.on('end', () => {
  writeFileSync('app.js', 'export const v = 42; // codex\\n');
  process.stdout.write(JSON.stringify({ type: 'thread.started', thread_id: 'ui-codex' }) + '\\n');
  process.stdout.write(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'ok' } }) + '\\n');
  process.stdout.write('{"type":"turn.completed","usage":{"input_tokens":50,"output_tokens":12}}\\n');
});
`);
await writeFile(piFile, `
import { writeFileSync } from 'node:fs';
let b = '';
process.stdin.on('data', c => {
  b += c.toString();
  let i;
  while ((i = b.indexOf('\\n')) !== -1) {
    const l = b.slice(0, i); b = b.slice(i + 1);
    const cmd = JSON.parse(l);
    if (cmd.type !== 'prompt') continue;
    writeFileSync('app.js', 'export const v = 0; // pi\\n');
    process.stdout.write(JSON.stringify({ id: cmd.id, type: 'response', command: 'prompt', success: true, data: { disposition: 'started' } }) + '\\n');
    process.stdout.write('{"type":"agent_start"}\\n');
    process.stdout.write(JSON.stringify({ type: 'message_end', message: { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: 'ok' }] } }) + '\\n');
    process.stdout.write('{"type":"agent_end"}\\n');
  }
});
`);

const fixture = await startDeliveryFixture({
  name: 'Arena 浏览器验收',
  startupMs: 45000,
  requestMs: 30000,
  runtimeEntries: { APIX_CODEX_ENTRY: codexFile, APIX_PI_ENTRY: piFile, APIX_FIXTURE_MODERN_PI: '1' },
});
const { project, projectId, origin } = fixture;
let browser;

try {
  await writeFile(join(project, 'app.js'), 'export const v = -1;\n');
  await writeFile(join(project, 'check.mjs'), `
import { readFileSync } from 'node:fs';
if (!readFileSync('app.js','utf8').includes('v = 42')) process.exit(1);
console.log('ok');
`);
  for (const args of [
    ['init', '-b', 'main'],
    ['config', 'user.name', 'Arena UI'],
    ['config', 'user.email', 'arena-ui@example.invalid'],
    ['add', '.'],
    ['commit', '-m', 'init'],
  ]) await git(project, args);

  browser = await chromium.launch({ headless: true, channel: process.env.APIX_BROWSER_CHANNEL })
    .catch(() => chromium.launch({ headless: true, channel: 'msedge' }));
  const page = await browser.newPage({ viewport: { width: 1366, height: 900 }, reducedMotion: 'reduce' });
  page.setDefaultTimeout(15000);
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); else if (m.text().startsWith('[diag]')) console.log(m.text()); });
  await fixture.authorize(page);
  await page.goto(origin);
  await useProfessionalMode(page);

  // 切换到测试项目（若已选中当前项目则直接继续）
  if (await page.locator('#main-navigation').evaluate((el) => el.inert)) {
    await page.locator('#navigation-toggle').click();
  }
  await page.locator(`#sidebar-projects [data-select-project="${projectId}"]`).waitFor({ state: 'attached' });
  // 项目名先于异步刷新完成，等待选择回执，避免迟到的页面导航关闭 Arena。
  const selected = await page.evaluate((id) => new Promise((resolve) => {
    document.dispatchEvent(new CustomEvent('apix:select-project', { detail: { id, resolve } }));
  }), projectId);
  assert.equal(selected, true);
  await page.locator('#ws-side-project-name').filter({ hasText: 'Arena 浏览器验收' }).waitFor();

  // 点击侧栏「任务与协作 -> Arena 方案比较」进入 Arena
  await page.locator('#sidebar-arena-open').click();
  await page.locator('#arena-root:not([hidden])').waitFor();
  await page.locator('[data-arena-action="open-create"]').click();
  // 显式只勾选 codex 与 pi（本验收注入的模拟 CLI），避免默认选中未模拟的运行时
  const empCount = await page.locator('input[data-arena-emp]').count();
  const remaining = new Set(['codex', 'pi']);
  for (let i = 0; i < empCount; i++) {
    const chk = page.locator('input[data-arena-emp]').nth(i);
    const runtime = await chk.locator('..').locator('.arena-mono').innerText();
    const want = remaining.delete(runtime.trim().toLowerCase());
    if (want && !(await chk.isChecked())) await chk.check();
    else if (!want && (await chk.isChecked())) await chk.uncheck();
  }
  await page.locator('#arena-draft-prompt').fill('将 app.js 的 v 改为 42');
  await page.locator('#arena-draft-test').fill('node check.mjs');
  await page.locator('#arena-checks').fill('node --check app.js');
  await page.locator('[data-arena-action="create-draft"]').click();
  await page.locator('#arena-auth-confirm').waitFor();

  // 未勾选确认前，启动按钮必须禁用
  assert.equal(await page.locator('[data-arena-action="authorize-start"]').isDisabled(), true);
  await page.locator('#arena-auth-confirm').check();
  await page.locator('[data-arena-action="authorize-start"]').click();

  // 等待两个方案完成
  await page.waitForFunction(() => {
    const badges = [...document.querySelectorAll('.arena-table tbody .arena-badge-completed')];
    return badges.length >= 2;
  }, undefined, { timeout: 35000 });

  // 运行统一测试并加载 Diff
  await page.locator('[data-arena-action="blind"]').click();
  assert.doesNotMatch(await page.locator('#arena-root').innerText(), /codex|\bpi\b/i);
  assert.match(await page.locator('.arena-table').innerText(), /匿名 A/);
  const checkPair = async () => {
    const displayed = await page.locator('[data-arena-diff-slot]').evaluateAll((buttons) => buttons.map((b) => b.dataset.arenaDiffSlot));
    assert.equal(displayed.length, 2);
    assert.deepEqual(await Promise.all(['a', 'b'].map((side) => page.locator('#arena-diff-select-' + side).inputValue())), displayed);
  };
  await checkPair();
  const first = await page.evaluate(async (id) => (await (await fetch(`/api/projects/${id}/arenas`)).json()).arenas[0], projectId);
  const winner = first.slots.find((slot) => slot.runtime === 'codex');
  const firstRow = page.locator(`[data-arena-select="${first.arena.id}"]`);
  await page.locator('[data-arena-action="open-create"]').click();
  await page.locator('#arena-draft-prompt').fill('切场用草稿');
  await page.locator('[data-arena-action="create-draft"]').click();
  await page.locator('#arena-auth-confirm').waitFor();
  const refreshed = page.waitForResponse((res) => res.url().endsWith('/' + first.arena.id + '/refresh'), { timeout: 45000 });
  await firstRow.click();
  await checkPair();
  await refreshed;
  await checkPair();
  await page.locator('[data-arena-action="refresh"]').click();
  await page.locator('[data-arena-action="refresh"]:enabled').waitFor({ timeout: 45000 });
  await checkPair();
  page.once('dialog', (dialog) => dialog.dismiss());
  await page.locator('[data-arena-action="run-tests"]').click();
  assert.equal(await page.locator('.arena-table .arena-badge-passed').count(), 0);
  page.once('dialog', (dialog) => dialog.accept());
  await page.locator('[data-arena-action="run-tests"]').click();
  await page.locator('.arena-table td > .arena-badge-passed').waitFor({ timeout: 15000 });
  assert.match(await page.locator('[data-arena-recommendation]').innerText(), /推荐 匿名/);
  assert.match(await page.locator('.arena-table').innerText(), /2\/2 项通过/);
  const assertStale = async () => {
    assert.match(await page.locator('[data-arena-recommendation]').innerText(), /暂不推荐/);
    assert.equal(await page.locator('.arena-table .arena-badge-stale').count(), 1);
    assert.doesNotMatch(await page.locator('.arena-table').innerText(), /2\/2 项通过/);
  };
  const source = join(winner.worktreePath, 'app.js');
  await writeFile(source, 'export const v = 43; // diff-change\n');
  await page.locator(`[data-arena-diff-slot="${winner.id}"]`).click();
  await page.locator('.arena-diff-code').filter({ hasText: 'diff-change' }).first().waitFor();
  await assertStale();
  await writeFile(source, 'export const v = 42; // rechecked\n');
  page.once('dialog', (dialog) => dialog.accept());
  await page.locator('[data-arena-action="run-tests"]').click();
  await page.locator('.arena-table td > .arena-badge-passed').waitFor({ timeout: 45000 });
  assert.match(await page.locator('[data-arena-recommendation]').innerText(), /推荐 匿名/);
  await writeFile(source, 'export const v = 44; // preview-change\n');
  await page.locator(`[data-arena-preview-slot="${winner.id}"]`).click();
  await page.locator('#arena-apply-preview').filter({ hasText: 'preview-change' }).waitFor({ timeout: 45000 });
  await assertStale();
  await page.locator('[data-arena-action="blind"]').click();
  await checkPair();
  assert.match(await page.locator('.arena-table').innerText(), /codex/i);
  await page.locator('[data-arena-action="load-diffs"]').click();
  await page.locator('.arena-diff-line-add').first().waitFor({ timeout: 10000 });

  // 13 主题 + 390px 窄屏检查无溢出
  for (const width of [1366, 390]) {
    await page.setViewportSize({ width, height: width === 390 ? 844 : 900 });
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth > innerWidth);
    assert.equal(overflow, false, `Arena 视图在 ${width}px 下出现横向溢出`);
  }
  await page.setViewportSize({ width: 1366, height: 900 });
  await page.screenshot({ path: join(output, 'arena-desktop.png'), animations: 'disabled' });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.screenshot({ path: join(output, 'arena-mobile.png'), animations: 'disabled' });
  // 窄屏下返回工作台后标题应恢复，再从侧栏抽屉打开 Arena 时抽屉必须自动收起
  await page.locator('[data-arena-action="close"]').click();
  await page.locator('#arena-root').waitFor({ state: 'hidden' });
  assert.notEqual(await page.title(), 'Arena 方案比较 · ApiX', '返回工作台后 document.title 应恢复');
  await page.locator('#assistant-menu, #navigation-toggle').locator('visible=true').first().click();
  await page.waitForFunction(() => document.body.hasAttribute('data-navigation-open'));
  await page.locator('#sidebar-arena-open').click();
  await page.locator('#arena-root:not([hidden])').waitFor();
  assert.equal(await page.evaluate(() => document.body.hasAttribute('data-navigation-open')), false, '390px 下打开 Arena 后左侧抽屉应自动收起');
  assert.equal(await page.locator('.nav-item.active').count(), 0, '打开 Arena 时其他导航项不应保持高亮');
  await page.locator('[data-arena-action="close"]').click();
  await page.locator('#arena-root').waitFor({ state: 'hidden' });
  assert.notEqual(await page.title(), 'Arena 方案比较 · ApiX');
  await page.locator('#sidebar-arena-open').evaluate((el) => el.click());
  await page.locator('#arena-root:not([hidden])').waitFor();

  // 检查全部 13 个主题均可切换且页面无报错
  await page.setViewportSize({ width: 1366, height: 900 });
  await page.locator('#workspace-appearance-open').click();
  const themes = await page.locator('.wa-theme-card').evaluateAll((cards) => cards.map((c) => c.dataset.theme));
  assert.equal(themes.length, 13);
  for (const theme of themes) {
    await page.locator(`#theme-card-${theme}`).click();
    assert.equal(await page.locator('html').getAttribute('data-appearance-theme'), theme);
  }
  await page.keyboard.press('Escape');

  assert.deepEqual(errors, []);
  console.log('verify-arena passed: 13 themes + 390px + parallel worktrees + unified test + diff');
} finally {
  if (browser) await browser.close();
  await fixture.close();
  await rm(cliDir, { recursive: true, force: true });
}
