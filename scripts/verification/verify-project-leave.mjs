import assert from 'node:assert/strict';
import {mkdir, readFile, writeFile} from 'node:fs/promises';
import {join, isAbsolute} from 'node:path';
import {pathToFileURL} from 'node:url';
import {startDeliveryFixture} from '../../test/delivery-fixture.mjs';

const moduleName = process.env.APIX_PLAYWRIGHT_MODULE ?? 'playwright';
const {chromium} = await import(isAbsolute(moduleName) ? pathToFileURL(moduleName).href : moduleName);
const fixture = await startDeliveryFixture({startupMs:45000, setup:async root => {
  await writeFile(join(root, 'one.txt'), 'original');
  await writeFile(join(root, '说明 手册.docx'), 'fixture');
}});
let browser;
try {
  const session = await fixture.request('/api/assistant/sessions', {projectId:fixture.projectId});
  const other = join(fixture.dir, 'second');
  await mkdir(other);
  const target = await fixture.request('/api/projects', {name:'切换目标', path:other});
  browser = await chromium.launch({headless:true, executablePath:process.env.APIX_BROWSER_EXECUTABLE});
  const page = await browser.newPage({viewport:{width:1440,height:940},reducedMotion:'reduce'});
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  page.on('dialog', async dialog => { errors.push(dialog.message()); await dialog.dismiss(); });
  await fixture.authorize(page);
  await page.addInitScript(({project,id}) => {
    localStorage.setItem('apix.selectedProject', project);
    localStorage.setItem('apix.assistant.' + project, id);
  }, {project:fixture.projectId,id:session.id});
  await page.goto(fixture.origin);
  const input = page.locator('#assistant-input');
  await input.fill('项目一草稿 ');
  await page.keyboard.press('Alt+4');
  await page.locator('[data-tree-file="one.txt"]').click();
  await page.locator('[data-editor-primary] [data-winc-input]').first().click();
  await page.keyboard.press('Control+End');
  await page.keyboard.insertText(' unsaved');
  const dirty = page.locator('[data-tab="file:one.txt"] .workspace-tab-dirty');
  await dirty.waitFor();
  await page.locator('[data-tree-file="说明 手册.docx"]').click({button:'right'});
  await page.getByRole('menuitem',{name:'添加到当前对话'}).click();
  await page.waitForFunction(() => document.querySelector('#assistant-input').value.includes('手册.docx'));
  const draft = await input.inputValue();
  assert.match(draft, /^项目一草稿 .*@file:.*说明 手册\.docx/);
  const clean = () => page.evaluate(() => window.dispatchEvent(new Event('beforeunload', {cancelable:true})));
  assert.equal(await clean(), false, '更新时能识别未保存编辑');
  const toOther = page.locator(`#sidebar-projects [data-select-project="${target.id}"]`);
  const dialog = page.locator('#project-leave-dialog');
  await page.evaluate(() => {
    window.leaveCount = 0;
    const el = document.querySelector('#project-leave-dialog');
    new MutationObserver(() => { if (el.open) window.leaveCount++; }).observe(el, {attributes:true, attributeFilter:['open']});
  });
  await toOther.click();
  await dialog.getByRole('button', {name:'取消'}).click();
  await dialog.waitFor({state:'hidden'});
  // 直接等待三次真实快照响应，不以固定休眠时间推断刷新次数。
  for (let i = 0; i < 3; i++) await page.waitForResponse(r => r.url().endsWith('/api/snapshot'));
  assert.equal(await page.evaluate(() => window.leaveCount), 1);
  assert.equal(await page.evaluate(() => localStorage.getItem('apix.selectedProject')), fixture.projectId);
  assert.equal(await input.inputValue(), draft);
  assert.equal(await readFile(join(fixture.project,'one.txt'),'utf8'), 'original');
  assert(await dirty.isVisible());
  await toOther.click();
  await dialog.getByRole('button', {name:'保存后切换'}).click();
  await page.waitForFunction(id => localStorage.getItem('apix.selectedProject') === id, target.id);
  assert.equal(await readFile(join(fixture.project,'one.txt'),'utf8'), 'original unsaved');
  assert.equal(await clean(), true);
  assert.deepEqual(errors, []);
  console.log('IDE 文件引用、更新前未保存检查、取消后三轮刷新、保存后切换通过。');
} finally {
  await browser?.close();
  await fixture.close();
}
