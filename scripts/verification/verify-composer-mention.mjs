import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { join, isAbsolute } from 'node:path';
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

const capturedContexts = [];
const fixture = await startDeliveryFixture({
  legacy: false,
  startupMs: 30000,
  decide: ctx => {
    capturedContexts.push(ctx);
    return { action: 'finish', outcome: 'completed', message: '统一 @ 选择器交叉回归完成' };
  },
});

let browser;
try {
  const projectDir = fixture.project;
  const otherDir = join(fixture.dir, 'project-b');
  await mkdir(otherDir);
  await writeFile(join(otherDir, 'other-b.md'), 'B');
  const other = await fixture.request('/api/projects', { name: '引用隔离项目', path: otherDir });
  const plan = '文档/试用 计划.md';
  await mkdir(join(projectDir, '文档'));
  await writeFile(join(projectDir, plan), 'PLAN_DISK');
  const readme = join(projectDir, 'README.md');
  await writeFile(readme, 'DISK_ORIGINAL');
  const documentName = '项目 实施计划.docx';
  await writeFile(join(projectDir, documentName), Buffer.from([80, 75, 3, 4, 0, 255]));
  await writeFile(join(projectDir, 'ctx-demo.md'), '# CTX_UNIFIED_MENTION_MARKER\n统一选择器固定引用验证', 'utf8');
  await writeFile(join(projectDir, 'other-demo.md'), '# OTHER_DEMO_MARKER\n', 'utf8');
  try {
    execFileSync('git', ['init'], { cwd: projectDir, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.email', 'mention@example.com'], { cwd: projectDir, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.name', 'Mention Test'], { cwd: projectDir, stdio: 'ignore' });
    execFileSync('git', ['add', 'ctx-demo.md', 'other-demo.md'], { cwd: projectDir, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'add mention demo files'], { cwd: projectDir, stdio: 'ignore' });
  } catch {
    // 夹具目录若已初始化 git 则忽略
  }

  browser = await chromium.launch({ headless: true, ...(executablePath ? { executablePath } : {}) });
  const page = await browser.newPage({ viewport: { width: 1440, height: 960 } });
  page.setDefaultTimeout(10000);
  const errors = [];
  const postedMessages = [];
  const pins = [];
  const created = [];
  const invalidSessionRequests = [];
  page.on('pageerror', e => errors.push(e.message));
  page.on('request', req => {
    const pathname = new URL(req.url()).pathname;
    if (req.method() === 'POST' && pathname.endsWith('/context/pins')) pins.push(pathname);
    if (req.method() === 'POST' && pathname === '/api/assistant/sessions') created.push(req.postDataJSON());
    if (req.method() === 'POST' && /\/api\/assistant\/sessions\/[^/]+\/(?:channel-)?messages$/.test(pathname)) {
      postedMessages.push(req.url());
    }
    if (/\/api\/assistant\/sessions\/(?:null|undefined)?\/context\/candidates/.test(pathname)) {
      invalidSessionRequests.push(req.url());
    }
  });

  await page.addInitScript(({ p }) => {
    localStorage.setItem('apix.selectedProject', p);
    localStorage.removeItem('apix.assistant.' + p);
  }, { p: fixture.projectId });

  await fixture.authorize(page);
  await page.goto(fixture.origin);

  const input = page.locator('#assistant-input');
  await input.waitFor();
  await page.waitForFunction(() => document.querySelector('#assistant-compose-project-name')?.textContent?.trim() !== '选择项目');

  const picker = page.locator('.composer-mention-picker');

  const toast = page.locator('#toast.show');
  const switchTo = id => page.evaluate(id => document.dispatchEvent(new CustomEvent('apix:open-assistant', { detail: { id } })), id);
  const tab = kind => picker.locator('[data-mention-tab="' + kind + '"]');
  const option = target => picker.locator('[data-mention-target="' + target + '"]');
  const agent = page.locator('#assistant-agent-select');
  const expectToast = async text => {
    await toast.filter({ hasText: text }).waitFor({ timeout: 5000 });
    await toast.evaluate(el => Promise.all(el.getAnimations().map(a => a.finished)));
    const box = await toast.boundingBox();
    assert(box && box.x >= -1 && box.x + box.width <= page.viewportSize().width + 1, JSON.stringify(box));
  };
  await page.setViewportSize({ width: 390, height: 844 });
  await input.fill('找资料 @计划');
  await picker.getByText(/没有匹配的 Agent.*文件.*目录.*搜索词会保留/).waitFor();
  await tab('file').click();
  await option(plan).waitFor();
  assert.equal(await option('README.md').count(), 0, '切换文件后沿用搜索词过滤');
  assert.equal(await input.inputValue(), '找资料 @计划');
  await input.press('Escape');
  assert.equal(created.length, 0);
  assert.equal(pins.length, 0);
  await input.fill('目录 @');
  await tab('file').click();
  await option('README.md').waitFor();
  await tab('directory').click();
  await option('src').waitFor();
  assert.equal(created.length, 0, '浏览候选不创建会话');
  const directoryY = (await tab('file').boundingBox()).y;
  await tab('file').click();
  await option(plan).waitFor();
  assert(Math.abs((await tab('file').boundingBox()).y - directoryY) < 2, '窄屏切换标签时保持标签栏位置');
  await option(plan).click();
  await expectToast('已固定到当前对话：' + plan);
  const planDraft = '目录 @file:' + plan + ' ';
  assert.equal(await input.inputValue(), planDraft);
  const addFromTree = async path => {
    if (!await page.locator('#assistant-files-pane').isVisible()) await page.locator('#assistant-files-toggle').click();
    const dir = page.locator('[data-tree-dir="文档"]');
    if (path.startsWith('文档/') && await dir.getAttribute('aria-expanded') === 'false') await dir.click();
    await page.locator('[data-tree-file="' + path + '"]').click({ button: 'right' });
    await page.getByRole('menuitem', { name: '添加到当前对话' }).click();
  };
  await addFromTree(plan);
  assert.equal(await input.inputValue(), planDraft);
  await expectToast('未重复插入。已固定到当前对话');
  assert.equal(pins.length, 2, '重复选择仍复核固定状态');
  await input.fill(planDraft + '保留正文 @');
  await tab('file').click();
  await option(plan).click();
  await expectToast('未重复插入。已固定到当前对话');
  assert.equal(await input.inputValue(), planDraft + '保留正文 ');
  await input.fill('@file:README.md.bak @');
  await tab('file').click();
  await option('README.md').click();
  await expectToast('已固定到当前对话：README.md');
  assert.equal(await input.inputValue(), '@file:README.md.bak @file:README.md ');
  assert.equal(pins.length, 4);
  pins.length = 0;
  await input.fill('目录 @');
  await tab('directory').click();
  await option('src').click();
  await expectToast('已固定到当前对话：src');
  assert.equal(await input.inputValue(), '目录 @dir:src ');
  assert.equal(created.length, 1);
  assert.equal(pins.length, 1);
  await page.setViewportSize({ width: 1440, height: 960 });
  await agent.selectOption('runtime:codex');
  await input.fill('外部 @other');
  await tab('file').click();
  await option('other-demo.md').click();
  await expectToast('外部草稿仅添加路径，未固定');
  assert.equal(await input.inputValue(), '外部 @file:other-demo.md ');
  await agent.selectOption('builtin');
  assert.equal(await input.inputValue(), '目录 @dir:src ');
  await agent.selectOption('runtime:codex');
  assert.equal(await input.inputValue(), '外部 @file:other-demo.md ');
  assert.equal(pins.length, 1, '外部引用不得写入后台主对话');
  await agent.selectOption('builtin');

  // 创建响应晚于项目切换，不能固定到新项目或覆盖新输入。
  const switchProject = id => page.evaluate(id => document.dispatchEvent(new CustomEvent('apix:select-project', { detail: id })), id);
  await switchProject(other.id);
  await page.locator('#assistant-compose-project-name').filter({ hasText: '引用隔离项目' }).waitFor();
  assert.equal(await input.inputValue(), '');
  const gate = Promise.withResolvers();
  const started = page.waitForRequest(r => r.method() === 'POST' && r.url().endsWith('/api/assistant/sessions'));
  await page.route('**/api/assistant/sessions', async route => {
    if (route.request().method() !== 'POST') return route.continue();
    await gate.promise;
    await route.continue();
  });
  await input.fill('项目B @other');
  await tab('file').click();
  await option('other-b.md').click();
  await started;
  try {
    await switchProject(fixture.projectId);
    await page.locator('#assistant-compose-project-name').filter({ hasText: 'P11' }).waitFor();
    assert.equal(await input.inputValue(), '目录 @dir:src ');
    await input.fill('项目A草稿');
  } finally {
    gate.resolve();
  }
  await page.locator('#assistant-form[aria-busy=false]').waitFor();
  assert.equal(await input.inputValue(), '项目A草稿');
  assert.equal(pins.length, 1);
  const storedDraft = (p, id) => page.evaluate(([p, id]) => localStorage.getItem('apix.continuity.draft.v1:assistant:' + p + ':' + id), [p, id]);
  assert.equal(await storedDraft(other.id, '__blank__'), '项目B @file:other-b.md ');
  assert.equal(await storedDraft(fixture.projectId, '__blank__'), null);
  const readmeRow = page.locator('[data-tree-file="README.md"]');
  if (!await page.locator('#assistant-files-pane').isVisible()) await page.locator('#assistant-files-toggle').click();
  await input.fill('请核对');
  await readmeRow.click();
  await page.locator('.monaco-editor').first().click();
  await page.keyboard.press('Control+End');
  await page.keyboard.insertText('UNSAVED_CHANGE');
  await page.locator('[data-editor-save]:enabled').waitFor();
  await readmeRow.click({ button: 'right' });
  await page.getByRole('menuitem', { name: '添加到当前对话' }).click();
  const draft = '请核对 @file:README.md ';
  assert.equal(await input.inputValue(), draft);
  await expectToast('有未保存的编辑，引用使用磁盘版本。已固定到当前对话：README.md');
  const send = page.locator('#assistant-form button[type=submit]');
  const sent = page.waitForResponse(r => r.url().endsWith('/channel-messages') && r.request().method() === 'POST');
  await send.click();
  const response0 = await sent;
  assert(response0.ok());
  assert.equal(response0.request().postDataJSON().content, draft.trim());
  assert.equal(postedMessages.length, 1);
  postedMessages.length = 0;
  await fixture.idle(new URL(response0.url()).pathname.split('/').at(-2));
  assert.equal(await readFile(readme, 'utf8'), 'DISK_ORIGINAL');
  const refs = JSON.stringify(capturedContexts.at(-1)?.contextReferences);
  assert.doesNotMatch(refs, /UNSAVED_CHANGE/);
  assert.match(refs, /DISK_ORIGINAL/);
  assert.equal(invalidSessionRequests.length, 0);

  await readmeRow.click();
  await page.locator('[data-editor-save]:enabled').waitFor();
  await page.locator('.monaco-editor .view-lines').filter({ hasText: 'UNSAVED_CHANGE' }).first().waitFor();
  await readmeRow.click({ button: 'right' });
  await page.route('**/context/pins', route => route.fulfill({ status: 400, json: { error: '测试拒绝' } }), { times: 1 });
  await page.getByRole('menuitem', { name: '添加到当前对话' }).click();
  await expectToast('仅添加路径，固定失败');
  assert.equal(await input.inputValue(), '@file:README.md ');
  await addFromTree('README.md');
  await expectToast('未重复插入。已固定到当前对话：README.md');
  assert.equal(await input.inputValue(), '@file:README.md ');

  // 建立两个隔离会话，用于延迟响应与跨会话切换回归
  let s1 = await fixture.request('/api/assistant/sessions', { projectId: fixture.projectId });
  await fixture.request(`/api/assistant/sessions/${s1.id}/messages`, {
    content: '统一选择器会话一初始化',
    format: 'plain',
  });
  s1 = await fixture.idle(s1.id);

  let s2 = await fixture.request('/api/assistant/sessions', { projectId: fixture.projectId });
  await fixture.request(`/api/assistant/sessions/${s2.id}/messages`, {
    content: '统一选择器会话二初始化',
    format: 'plain',
  });
  s2 = await fixture.idle(s2.id);

  await page.evaluate(id => {
    document.dispatchEvent(new CustomEvent('apix:open-assistant', { detail: { id } }));
  }, s1.id);
  await page.waitForFunction(() => document.body.textContent?.includes('统一选择器会话一初始化'));

  // 1. 唯一 @ 弹层 + 四类标签可直接切换 + 旧 handoff-mention-menu 不再存在
  await input.fill('@');
  await picker.waitFor({ state: 'visible' });
  assert.equal(await page.locator('.handoff-mention-menu').count(), 0, '旧的独立 handoff-mention-menu 不应存在');
  assert.equal(await page.locator('[role="listbox"]:visible').count(), 1, '页面同一时刻只应有一个可见 @ listbox');
  for (const label of ['Agent', '文件', '目录', 'Git 提交']) {
    await picker.locator('[data-mention-tab]', { hasText: label }).waitFor({ state: 'visible' });
  }

  // Escape 关闭，不误发消息
  await input.press('Escape');
  await picker.waitFor({ state: 'hidden' });
  assert.equal(await input.inputValue(), '@', 'Escape 应保留当前输入');
  assert.equal(postedMessages.length, 0, 'Escape 不应触发发送');

  // 2. 延迟响应竞态：打开文件候选后立即关闭 / 切回，过期响应不得覆写或重开弹层
  let releaseDelayedFile = null;
  let delayedFileHit = false;
  await page.route(`**/api/assistant/sessions/${s1.id}/context/candidates*`, async route => {
    const url = new URL(route.request().url());
    if (url.searchParams.get('kind') === 'file' && url.searchParams.get('q') === 'stale') {
      delayedFileHit = true;
      await new Promise(resolve => { releaseDelayedFile = resolve; });
      try {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            items: [{ kind: 'file', target: 'STALE_LEAKED_FILE.md', label: 'STALE_LEAKED_FILE.md', detail: 'stale' }],
          }),
        });
      } catch {
        // 请求已被 AbortController 取消，属于预期行为
      }
      return;
    }
    await route.continue();
  });

  await input.fill('@stale');
  await picker.waitFor({ state: 'visible' });
  await picker.locator('[data-mention-tab="file"]').click();
  for (let i = 0; i < 100 && !delayedFileHit; i++) await page.waitForTimeout(50);
  assert.ok(delayedFileHit, '应命中延迟的文件候选请求');

  // 关闭弹层并切换到会话二，再释放会话一的延迟响应
  await input.press('Escape');
  await picker.waitFor({ state: 'hidden' });
  await page.evaluate(id => {
    document.dispatchEvent(new CustomEvent('apix:open-assistant', { detail: { id } }));
  }, s2.id);
  await page.waitForTimeout(200);
  releaseDelayedFile?.();
  await page.waitForTimeout(200);
  assert.equal(await picker.isVisible(), false, '过期延迟响应不得重新打开已关闭或已切换会话的弹层');
  assert.ok(!(await picker.textContent())?.includes('STALE_LEAKED_FILE.md'), '过期延迟响应不得污染弹层内容');

  // 3. @cla 键盘选择 Agent 进入交接预览，更新草稿且不误发
  await input.fill('@cla');
  const claudeItem = picker.locator('.handoff-mention-item', { hasText: 'Claude' }).first();
  await claudeItem.waitFor({ state: 'visible' });
  await input.press('Enter');
  const dialog = page.locator('#session-handoff-dialog[open]');
  await dialog.waitFor({ state: 'visible' });
  assert.equal(postedMessages.length, 0, 'Enter 选择 Agent 不应触发发送消息');
  assert.equal((await input.inputValue()).trim(), '', '选中 Agent 后应移除 @cla 令牌');
  await dialog.locator('[data-handoff-close]').click();
  await dialog.waitFor({ state: 'hidden' });

  // 4. 在同一会话切换到文件标签，键盘选择 ctx-demo.md，验证草稿更新、不误发且固定到实际下一轮
  await input.fill('@ctx');
  await picker.waitFor({ state: 'visible' });
  await picker.locator('[data-mention-tab="file"]').click();
  const demoItem = picker.locator('[data-mention-target="ctx-demo.md"]').first();
  await demoItem.waitFor({ state: 'visible' });
  await input.press('ArrowDown');
  await input.press('ArrowUp');
  await input.press('Enter');
  await picker.waitFor({ state: 'hidden' });
  assert.equal(postedMessages.length, 0, 'Enter 选择文件引用不应触发发送消息');
  const draftValue = await input.inputValue();
  assert.match(draftValue, /@file:ctx-demo\.md\s*$/, '选中文件应插入 @file: 令牌');

  // 验证草稿事件已写入存储
  assert.equal(await storedDraft(fixture.projectId, s2.id), draftValue);

  // 等待固定引用写入后端完成并核对下一轮真实请求上下文
  await expectToast('已固定到当前对话：ctx-demo.md');
  capturedContexts.length = 0;
  const nextSend = page.waitForResponse(r => r.url().endsWith('/' + s2.id + '/channel-messages'));
  await input.press('Enter');
  const accepted = await nextSend;
  assert(accepted.ok());
  assert.equal(accepted.request().postDataJSON().content, draftValue.trim());
  assert.equal(postedMessages.length, 1);
  postedMessages.length = 0;
  s2 = await fixture.idle(s2.id);
  assert.equal(s2.status, 'completed');
  const nextCtx = capturedContexts.at(-1);
  assert.ok(nextCtx, '应捕获到下一轮真实请求上下文');
  assert.match(JSON.stringify(nextCtx.contextReferences ?? []), /CTX_UNIFIED_MENTION_MARKER/, '下一轮请求应包含选中的固定文件引用');

  const doc = page.locator(`[data-tree-file="${documentName}"]`);
  const menu = page.locator('.file-tree-menu');
  const more = page.getByRole('button', { name: `更多操作 ${documentName}` });
  if (!await doc.isVisible()) await page.locator('#assistant-files-toggle').click();
  await more.click();
  assert.deepEqual(await menu.getByRole('menuitem').allTextContents(),
    ['添加到当前对话', '在编辑器中打开', '复制相对路径', '重命名', '移动']);
  await page.keyboard.press('ArrowDown');
  assert.equal(await page.locator(':focus').textContent(), '在编辑器中打开');
  await page.keyboard.press('Escape');
  assert(await more.evaluate(el => el === document.activeElement));
  const original = '  保留草稿\n  ';
  await input.fill(original);
  await doc.click({ button: 'right' });
  const pin = page.waitForResponse(r => r.url().endsWith(`/sessions/${s2.id}/context/pins`) && r.request().method() === 'POST');
  await menu.getByText('添加到当前对话').click();
  const response = await pin;
  assert(response.ok());
  assert.equal(response.request().postDataJSON().target, documentName);
  const expected = original + `@file:${documentName} `;
  assert.equal(await input.inputValue(), expected);
  assert(await input.evaluate(el => el === document.activeElement));
  await doc.press('Shift+F10');
  await menu.waitFor();
  await switchTo(s1.id);
  await menu.waitFor({ state: 'hidden' });
  assert(!(await input.inputValue()).includes(documentName));
  await switchTo(s2.id);
  await page.locator('#assistant-transcript').getByText('统一选择器会话二初始化', { exact: true }).first().waitFor();
  assert.equal(await input.inputValue(), expected);
  assert.equal(postedMessages.length, 0);

  // 5. 390px 窄屏不遮挡输入框、无横向溢出
  await page.setViewportSize({ width: 390, height: 844 });
  await input.fill('@');
  await picker.waitFor({ state: 'visible' });
  const layout = await page.evaluate(() => {
    const p = document.querySelector('.composer-mention-picker')?.getBoundingClientRect();
    const t = document.querySelector('#assistant-input')?.getBoundingClientRect();
    return {
      overflow: document.documentElement.scrollWidth > window.innerWidth + 1,
      picker: p ? { left: p.left, right: p.right, top: p.top, bottom: p.bottom } : null,
      input: t ? { left: t.left, right: t.right, top: t.top, bottom: t.bottom } : null,
      vw: window.innerWidth,
      vh: window.innerHeight,
    };
  });
  assert.equal(layout.overflow, false, '390px 窄屏不应横向溢出');
  assert.ok(layout.picker && layout.input, '应存在弹层和输入框');
  assert.ok(layout.picker.left >= 0 && layout.picker.right <= layout.vw + 1, '弹层应在 390px 视口水平范围内');
  assert.ok(layout.picker.top >= 0 && layout.picker.bottom <= layout.vh + 1, '弹层应在 390px 视口垂直范围内');
  const overlapsInput =
    !(layout.picker.bottom <= layout.input.top + 1 || layout.picker.top >= layout.input.bottom - 1);
  assert.equal(overlapsInput, false, '390px 窄屏弹层不得遮挡输入框');

  await input.press('Escape');
  await page.locator('[data-ws-right-tab="files"]').click();
  await more.click();
  const box = await menu.boundingBox();
  assert(box && box.x >= 0 && box.x + box.width <= 390 && box.y >= 0 && box.y + box.height <= 844);
  await page.keyboard.press('Enter');
  assert.equal(await input.inputValue(), `@ @file:${documentName} `);
  assert(await input.evaluate(el => el === document.activeElement));
  assert(await doc.isHidden());
  assert.equal(postedMessages.length, 0);
  assert.deepEqual(errors, []);
  console.log(JSON.stringify({
    passed: [
      'tree-context-menu-docx-preserves-draft-pins-current-session',
      'tree-keyboard-dismiss-session-switch-and-narrow-focus',
      'single-listbox-only',
      'four-tabs-switchable',
      'escape-no-send',
      'stale-async-cancelled',
      'agent-keyboard-enter-opens-handoff-no-send',
      'file-keyboard-enter-updates-draft-pins-next-turn',
      'blank-file-directory-create-on-selection-390px',
      'external-path-only-preserves-main-draft',
      'late-session-creation-isolated-by-project',
      'dirty-readme-disk-version-sent-editor-preserved',
      'pin-failure-keeps-path',
      'narrow-390px-no-overlap-no-overflow',
      'no-browser-errors',
    ],
    paidModelCalls: 0,
  }));
} finally {
  await browser?.close();
  await fixture.close();
}
