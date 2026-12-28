import {useProfessionalMode} from './professional-mode.mjs';
import assert from 'node:assert/strict';
import {mkdir, unlink, writeFile} from 'node:fs/promises';
import {isAbsolute, join, resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {git} from '../../src/projects/git.mjs';
import {startDeliveryFixture} from '../../test/delivery-fixture.mjs';

const moduleName = process.env.APIX_PLAYWRIGHT_MODULE ?? 'playwright';
const {chromium} = await import(isAbsolute(moduleName) ? pathToFileURL(moduleName).href : moduleName);
const output = resolve('.tmp/verification/workspace-continuity');
await mkdir(output, {recursive: true});

const fixture = await startDeliveryFixture({name: '连续性项目A', startupMs: 45000, requestMs: 30000});
const {project: projAPath, projectId: projA, request, origin} = fixture;
let browser;

async function initRepo(dir, files) {
  await mkdir(dir, {recursive: true});
  for (const [name, content] of Object.entries(files)) {
    await writeFile(join(dir, name), content);
  }
  for (const args of [
    ['init', '-b', 'main'],
    ['config', 'user.name', 'Continuity Fixture'],
    ['config', 'user.email', 'continuity@example.invalid'],
    ['add', '--', ...Object.keys(files)],
    ['commit', '-m', 'init fixture'],
  ]) {
    await git(dir, args);
  }
}

try {
  // 准备两个隔离 Git 仓库，包含长文件用于验证阅读位置恢复。
  const longText = Array.from({length: 120}, (_, i) => `line ${i + 1}: apix workspace continuity fixture content`).join('\n') + '\n';
  await initRepo(projAPath, {'notes.txt': longText, 'alpha.txt': 'alpha-before\n'});
  await writeFile(join(projAPath, 'alpha.txt'), 'alpha-after\n');

  const projBPath = join(fixture.dir, 'project-b');
  await initRepo(projBPath, {'beta.txt': 'beta-before\n'});
  await writeFile(join(projBPath, 'beta.txt'), 'beta-after\n');
  const projBCreated = await request('/api/projects', {name: '连续性项目B', path: projBPath});
  const projB = projBCreated.id;

  // 创建主对话多会话（项目 A 两个，项目 B 一个）
  const sA1 = await request('/api/assistant/sessions', {projectId: projA});
  const sA2 = await request('/api/assistant/sessions', {projectId: projA});
  const sB1 = await request('/api/assistant/sessions', {projectId: projB});

  // 为项目 A 授权 ask_approval 后创建一个外部直聊线程（独立消息链，不建任务），再恢复 full_access。
  await request('/api/permissions', {projectId: projA, subject: 'apix', mode: 'ask_approval', version: 1});
  const directA = await request(`/api/projects/${encodeURIComponent(projA)}/direct-chat/messages`, {
    threadId: null,
    agentId: 'runtime:codex',
    content: '项目A外部直聊第一轮',
    requestId: 'continuity-direct-a',
  });
  await request('/api/permissions', {projectId: projA, subject: 'apix', mode: 'full_access', version: 2});
  // 显式旧任务会话仍作为历史出现在目标选择器中，走显式任务入口创建。
  const extA = await request('/api/agent-sessions/turns', {
    projectId: projA,
    conversationId: null,
    agentId: 'runtime:codex',
    prompt: '项目A旧任务会话第一轮',
  });

  // 项目 B 设为只读，用于验证统一输入区选外部 Agent 时保持只读授权。
  await request('/api/permissions', {projectId: projB, subject: 'apix', mode: 'read_only', version: 0});

  // 暂存项目 A 的 alpha.txt，用于验证取消提交保留草稿、提交成功清空草稿。
  await request(`/api/projects/${encodeURIComponent(projA)}/git/stage`, {paths: ['alpha.txt']});

  browser = await chromium
    .launch({headless: true, channel: process.env.APIX_BROWSER_CHANNEL})
    .catch(() => chromium.launch({headless: true, channel: 'msedge'}));
  const context = await browser.newContext({viewport: {width: 1366, height: 900}, reducedMotion: 'reduce'});
  const page = await context.newPage();
  page.setDefaultTimeout(15000);
  const errors = [];
  page.on('pageerror', error => { console.error('PAGEERROR:', error.message); errors.push(error.message); });
  page.on('console', msg => { if (msg.type() === 'error') console.error('CONSOLE:', msg.text()); });

  await fixture.authorize(page);
  // 固定首个会话，避免初始快照自动选中最新会话后才收到显式打开事件。
  await page.addInitScript(({project,session})=>{
    const key='apix.assistant.'+project;
    if(!localStorage.getItem(key)) localStorage.setItem(key,session);
  },{project:projA,session:sA1.id});
  await page.goto(origin);
  await useProfessionalMode(page);

  const loc = s => page.locator(s);
  const projectNames = {[projA]: '连续性项目A', [projB]: '连续性项目B'};
  const switchProject = async id => {
    if (await loc('#main-navigation').evaluate(el => el.inert)) await loc('#navigation-toggle').click();
    await loc(`#sidebar-projects [data-select-project="${id}"]`).click();
    await page.waitForFunction(expected => localStorage.getItem('apix.selectedProject') === expected, id);
    await loc('#ws-side-project-name').filter({hasText: projectNames[id]}).waitFor();
  };
  const switchView = async view => {
    await loc(`.workspace-view-switch [data-workspace-view-target="${view}"]`).click();
    await loc(view === 'A' ? '#page-assistant' : `[data-wv-view="${view}"]`).waitFor();
  };

  // 1) 主对话草稿按项目 & 会话隔离，切视图、切项目、刷新后恢复
  await switchProject(projA);
  await page.evaluate(id => {
    document.dispatchEvent(new CustomEvent('apix:open-assistant', {detail: id}));
  }, sA1.id);
  await page.waitForFunction(id => localStorage.getItem(`apix.assistant.${id}`) !== null, projA);
  await loc('#assistant-input').waitFor();
  await page.waitForTimeout(300);

  await loc('#assistant-input').fill('A-会话1-草稿');
  await page.evaluate(id => {
    document.dispatchEvent(new CustomEvent('apix:open-assistant', {detail: id}));
  }, sA2.id);
  await page.waitForTimeout(250);
  assert.equal(await loc('#assistant-input').inputValue(), '', '切换到会话2不应串入会话1草稿');
  await loc('#assistant-input').fill('A-会话2-草稿');

  // 切到项目 B 的主对话写草稿
  await switchProject(projB);
  await page.evaluate(id => {
    document.dispatchEvent(new CustomEvent('apix:open-assistant', {detail: id}));
  }, sB1.id);
  await page.waitForTimeout(250);
  await loc('#assistant-input').fill('B-会话1-草稿');

  // 切回项目 A 并检查密钥草稿不写入 localStorage
  await switchProject(projA);
  await page.evaluate(id => {
    document.dispatchEvent(new CustomEvent('apix:open-assistant', {detail: id}));
  }, sA2.id);
  await page.waitForTimeout(250);
  assert.equal(await loc('#assistant-input').inputValue(), 'A-会话2-草稿', '切回项目A会话2应恢复草稿');

  await loc('#assistant-input').fill('secret sk-1234567890abcdefghijklmnop');
  const persistedSecret = await page.evaluate(() =>
    Object.entries(localStorage).some(([, v]) => String(v).includes('sk-1234567890')),
  );
  assert.equal(persistedSecret, false, '疑似密钥草稿不应写入 localStorage');
  await loc('#assistant-input').fill('A-会话2-草稿');

  // 2) 统一输入区选外部 Agent：默认新建，可显式续接同项目已有对话，不能跨项目串会话
  const agentSelect = loc('#assistant-agent-select');
  const targetSelect = loc('#assistant-agent-target');
  await agentSelect.selectOption('runtime:codex');
  await loc('#assistant-agent-target-wrap').waitFor({state: 'visible'});
  assert.equal(await targetSelect.inputValue(), '', '默认必须为新建外部直聊');
  const directValue = `thread:${directA.threadId}`;
  const legacyValue = `legacy:${extA.conversationId}`;
  await targetSelect.locator(`option[value="${directValue}"]`).waitFor({state: 'attached'});
  const projAOptions = await targetSelect.locator('option').evaluateAll(opts => opts.map(o => o.value));
  assert(projAOptions.includes(directValue), '项目A应能显式选择续接项目A的独立直聊线程');
  assert(projAOptions.includes(legacyValue), '项目A旧任务会话仍作为历史可显式续接');
  await targetSelect.selectOption(directValue);
  await loc('#assistant-input').fill('续接A-外部直聊草稿');
  assert.match(await loc('#assistant-agent-hint').innerText(), /续接直聊/, '提示应明确显示续接目标');

  // 切到项目 B：不应带入项目 A 的外部会话，且只读模式禁用发送
  await switchProject(projB);
  await agentSelect.selectOption('runtime:codex');
  await loc('#assistant-agent-target-wrap').waitFor({state: 'visible'});
  const projBOptions = await targetSelect.locator('option').evaluateAll(opts => opts.map(o => o.value));
  assert.equal(projBOptions.includes(directValue), false, '项目B不得出现项目A的外部直聊线程');
  assert.equal(projBOptions.includes(legacyValue), false, '项目B不得出现项目A的旧任务会话');
  assert.equal(await loc('#assistant-form button[type="submit"]').isDisabled(), true, '只读项目外部 Agent 必须禁用发送');

  // 3) Git 提交草稿按项目隔离，A/C 视图同步，刷新后恢复，取消保留，提交成功清空
  await switchProject(projA);
  await switchView('C');
  const wvCommit = loc('#wv-commit-message');
  await wvCommit.waitFor();
  await wvCommit.fill('feat: 项目A暂存提交草稿');
  await switchView('A');
  await loc('#assistant-git-toggle').click();
  const gitCommit = loc('[data-git-commit-message]');
  await gitCommit.waitFor();
  assert.equal(await gitCommit.inputValue(), 'feat: 项目A暂存提交草稿', 'A/C 视图应共享项目A Git 提交草稿');

  // 切项目 B 检查不串草稿
  await switchProject(projB);
  await switchView('C');
  await loc('#wv-commit-message').waitFor();
  assert.equal(await loc('#wv-commit-message').inputValue(), '', '项目B不应串入项目A的提交草稿');

  // 4) 文件预览 + 阅读位置 + 右栏状态持久化与刷新恢复
  await switchProject(projA);
  await switchView('A');
  await loc('#assistant-files-toggle').click();
  await loc('[data-tree-file="alpha.txt"]').click();
  await loc('[data-editor-primary] .view-lines').getByText('alpha-after').waitFor();
  await loc('#assistant-git-toggle').click();
  await loc('[data-git-group="staged"] [data-git-diff-path="alpha.txt"]').click();
  const diffTab = '[data-tab="diff:staged:alpha.txt"]';
  await loc(diffTab+'[aria-selected=true]').waitFor();
  await page.reload();
  await loc(diffTab+'[aria-selected=true]').waitFor();
  await loc('.git-diff-code-wrap').first().waitFor();
  await loc('#assistant-files-toggle').click();
  await loc('[data-tree-file="notes.txt"]').click();
  await loc('[data-editor-primary] .view-lines').getByText('line 1:',{exact:false}).first().waitFor();
  await page.evaluate(async () => {
    const api=await (await import('/dist/web/monaco-loader.js')).loadMonaco();
    const instance=api.editor.getEditors()[0];
    instance.setPosition({lineNumber:84,column:6});
    instance.setScrollTop(1400);
  });
  const tabOrder=()=>loc('#workspace-tabs [data-tab]').evaluateAll(items=>items.map(item=>item.dataset.tab));
  const expected=[`chat:${sA1.id}`,`chat:${sA2.id}`,'file:alpha.txt','diff:staged:alpha.txt','file:notes.txt'];
  assert.deepEqual(await tabOrder(),expected);
  await page.evaluate(()=>sessionStorage.clear());
  await page.screenshot({path: join(output, 'desktop-before-reload.png'), animations: 'disabled'});

  // 刷新浏览器：验证主对话草稿、外部直聊草稿、Git 草稿、右栏、文件标签、阅读位置恢复，且终端未自动启动
  await page.reload();
  await loc('#assistant-input').waitFor({state: 'attached'});
  await loc('#ws-side-project-name').filter({hasText: '连续性项目A'}).waitFor();
  await page.waitForTimeout(500);
  assert.equal(await loc('#assistant-input').inputValue(), 'A-会话2-草稿', '刷新后应恢复主对话草稿');
  assert.equal(await loc('#ws-terminal-dock').getAttribute('data-open'), 'false', '刷新后终端不得自动重启');
  await loc('[data-editor-path]').filter({hasText:'notes.txt'}).waitFor();
  assert.equal(await loc('[data-editor-path]').innerText(), 'notes.txt', '刷新后应恢复打开的文件标签');

  await loc('[data-editor-primary] .view-lines').first().waitFor();
  assert.deepEqual(await tabOrder(),expected);
  assert.deepEqual(await page.evaluate(async () => {
    const api=await (await import('/dist/web/monaco-loader.js')).loadMonaco();
    const instance=api.editor.getEditors()[0];
    return [instance.getPosition().lineNumber,instance.getPosition().column,instance.getScrollTop()];
  }),[84,6,1400]);

  // 切回对话标签后再操作统一输入区，验证外部直聊草稿恢复
  const chats = loc('#workspace-tabs [data-tab^="chat:"]');
  assert.deepEqual(await chats.evaluateAll(items => items.map(item => item.dataset.tab)), [`chat:${sA1.id}`, `chat:${sA2.id}`]);
  await loc(`#workspace-tabs [data-tab="chat:${sA2.id}"]`).click();
  await agentSelect.waitFor({state: 'visible'});
  await agentSelect.selectOption('runtime:codex');
  await targetSelect.locator(`option[value="${directValue}"]`).waitFor({state: 'attached'});
  await targetSelect.selectOption(directValue);
  assert.equal(await loc('#assistant-input').inputValue(), '续接A-外部直聊草稿', '刷新后应恢复外部直聊草稿');
  await agentSelect.selectOption('builtin');

  await switchView('C');
  await loc('#wv-commit-message').waitFor();
  assert.equal(await loc('#wv-commit-message').inputValue(), 'feat: 项目A暂存提交草稿', '刷新后应恢复 Git 提交草稿');

  // 取消提交保留草稿
  await loc('#wv-commit-submit').click();
  await loc('#confirm-dialog').waitFor({state: 'visible'});
  await loc('#confirm-cancel').click();
  assert.equal(await loc('#wv-commit-message').inputValue(), 'feat: 项目A暂存提交草稿', '取消提交应保留草稿');

  // 确认提交成功清空草稿
  await loc('#wv-commit-submit').click();
  await loc('#confirm-dialog').waitFor({state: 'visible'});
  await loc('#confirm-accept').click();
  await page.waitForFunction(() => document.querySelector('#wv-commit-message')?.value === '');

  // 5) 文件失效安全降级：删除 notes.txt 后刷新应安全回到对话，不抛页面错误
  await switchView('A');
  await loc('[data-tab="file:notes.txt"]').click();
  await loc('[data-tab="file:notes.txt"][aria-selected=true]').waitFor();
  await unlink(join(projAPath, 'notes.txt'));
  await page.reload();
  await loc('#assistant-input').waitFor({state: 'attached'});
  await loc('#ws-side-project-name').filter({hasText: '连续性项目A'}).waitFor();
  await page.waitForTimeout(500);
  assert.equal(await loc('#page-assistant').evaluate(el => el.classList.contains('reading-file')), false, '失效文件应降级回到对话');

  // 6) 390px 窄屏与明暗主题无横向溢出、外部目标选择器可见
  await page.setViewportSize({width: 390, height: 844});
  for (const theme of ['graphite', 'light']) {
    await loc('#workspace-appearance-open').click();
    await loc(`#theme-card-${theme}`).click();
    await page.keyboard.press('Escape');
    await agentSelect.selectOption('runtime:codex');
    await page.waitForTimeout(150);
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth);
    assert.equal(overflow, false, `390px ${theme} 主题不应横向溢出`);
    await page.screenshot({path: join(output, `mobile-390-${theme}.png`), animations: 'disabled'});
    await agentSelect.selectOption('builtin');
  }

  // 新页面没有旧 sessionStorage。保留真实任务 ID，仅替换快照中该任务的执行状态和结果。
  const task=(await request('/api/snapshot')).tasks.find(t=>t.conversation_id===extA.conversationId);
  assert.ok(task);
  await page.close();
  let status='running';
  async function reopen() {
    const next=await context.newPage();
    next.setDefaultTimeout(15000);
    next.on('pageerror',error=>errors.push(error.message));
    await fixture.authorize(next);
    await next.route('**/api/snapshot',async route=>{
      const snapshot=await request('/api/snapshot');
      Object.assign(snapshot.tasks.find(t=>t.id===task.id),{status,result:status==='completed'?'回归结果摘要':''});
      await route.fulfill({json:snapshot});
    });
    await next.goto(origin);
    await next.locator('[data-tab="file:alpha.txt"]').waitFor();
    assert.equal(await next.locator('[data-tab="file:notes.txt"]').count(),0);
    await next.locator('#workspace-resume').click();
    return next;
  }
  const unfinished=await reopen();
  await unfinished.locator(`[data-resume-task="${task.id}"]`).filter({hasText:'执行中'}).waitFor();
  await unfinished.keyboard.press('Escape');
  // 同一轮事件内模拟页面可见性及项目快照，避免实际轮询插入两次状态切换之间。
  const observed=await unfinished.evaluate(({data,taskId,a,b})=>{
    const target=data.tasks.find(t=>t.id===taskId);
    const snapshot=(projectId,status)=>{
      target.status=status;
      target.result=status==='completed'?'回归结果摘要':'';
      document.dispatchEvent(new CustomEvent('apix:snapshot',{detail:{projectId,data}}));
    };
    const visible=hidden=>{
      Object.defineProperty(document,'hidden',{configurable:true,value:hidden});
      document.dispatchEvent(new Event('visibilitychange'));
    };
    const row=()=>document.querySelector(`[data-resume-task="${taskId}"]`)?.textContent??'';
    snapshot(a,'completed');
    const foreground=row();
    snapshot(a,'running');
    visible(true);
    snapshot(a,'completed');
    visible(false);
    const hidden=row();
    // 两种顺序都在恢复可见后才交付终态快照，仅改变运行结束时间。
    const now=Date.now;
    const delayed=(offset)=>{
      snapshot(a,'running');
      const start=now();
      Date.now=()=>start;
      visible(true);
      Date.now=()=>start+1000;
      visible(false);
      Date.now=()=>start+2000;
      data.runs.unshift({id:'delayed-run',task_id:taskId,status:'completed',ended_at:new Date(start+offset).toISOString()});
      snapshot(a,'completed');
      data.runs.shift();
      Date.now=now;
      return row();
    };
    const beforeReturn=delayed(500);
    const afterReturn=delayed(1500);
    delete document.hidden;
    snapshot(a,'running');
    snapshot(b,'running');
    snapshot(b,'completed');
    const foreign=row();
    snapshot(a,'completed');
    const switched=row();
    snapshot(a,'running');
    return {foreground,hidden,foreign,switched,beforeReturn,afterReturn};
  },{data:await request('/api/snapshot'),taskId:task.id,a:projA,b:projB});
  assert.match(observed.beforeReturn,/回归结果摘要/);
  assert.equal(observed.afterReturn,'');
  assert.equal(observed.foreground,'');
  assert.match(observed.hidden,/回归结果摘要/);
  assert.equal(observed.foreign,'');
  assert.match(observed.switched,/回归结果摘要/);
  await unfinished.close();
  status='completed';
  const returned=await reopen();
  await returned.locator(`[data-resume-task="${task.id}"]`).filter({hasText:'回归结果摘要'}).click();
  await returned.locator(`[data-wv-view="B"] .wv-card.is-active[data-task-id="${task.id}"]`).waitFor();
  assert.deepEqual(errors, [], `页面出现未捕获错误: ${errors.join(' | ')}`);
  console.log('verify-workspace-continuity PASSED');
} finally {
  await browser?.close();
  await fixture.close();
}
