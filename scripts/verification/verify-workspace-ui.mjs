import {useProfessionalMode} from './professional-mode.mjs';
import assert from 'node:assert/strict';
import {mkdir, writeFile} from 'node:fs/promises';
import {isAbsolute, join, resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {git} from '../../src/projects/git.mjs';
import {startDeliveryFixture} from '../../test/delivery-fixture.mjs';

const moduleName = process.env.APIX_PLAYWRIGHT_MODULE ?? 'playwright';
const {chromium} = await import(isAbsolute(moduleName) ? pathToFileURL(moduleName).href : moduleName);
const output = resolve('.tmp/verification/workspace-ui');
await mkdir(output, {recursive: true});
const fixture = await startDeliveryFixture({name: '工作台验收', startupMs: 45000, requestMs: 30000});
const {project, projectId, request, origin} = fixture;
let browser;
try {
  const file = 'review.txt';
  await writeFile(join(project, file), 'before-review\n');
  for (const args of [['init','-b','main'], ['config','user.name','Fixture'], ['config','user.email','fixture@example.invalid'], ['add','--',file], ['commit','-m','fixture']]) await git(project, args);
  await writeFile(join(project, file), 'after-review\n');
  const path = join(fixture.dir, 'readonly');
  await mkdir(path);
  await git(path, ['init','-b','main']);
  await writeFile(join(path, 'other.txt'), 'readonly\n');
  const other = await request('/api/projects', {name:'只读验收', path});
  await request('/api/permissions',{projectId:other.id,subject:'apix',mode:'read_only',version:0});
  await request('/api/permissions',{projectId,subject:'apix',mode:'ask_approval',version:1});
  const prompt = '核对本地文件变更，等待审批';
  const task = await request('/api/agent-sessions/turns',{projectId,conversationId:null,agentId:'runtime:codex',prompt});
  assert.equal(task.status,'awaiting_approval');
  await request('/api/permissions',{projectId,subject:'apix',mode:'full_access',version:2});
  browser = await chromium.launch({headless:true,channel:process.env.APIX_BROWSER_CHANNEL}).catch(()=>chromium.launch({headless:true,channel:'msedge'}));
  const page = await browser.newPage({viewport:{width:1366,height:900},reducedMotion:'reduce'});
  page.setDefaultTimeout(12000);
  const errors = [], writes = [];
  page.on('pageerror',e=>errors.push(e.message));
  page.on('request',r=>{if (r.method()==='POST') writes.push(new URL(r.url()).pathname);});
  await fixture.authorize(page);
  await page.goto(origin);
  await useProfessionalMode(page);
  const loc = s=>page.locator(s);
  const action = name=>loc(`[data-wv-action="${name}"]`);
  const view = async name=>{
    const tab = loc(`.workspace-view-switch [data-workspace-view-target="${name}"]`);
    await tab.click();
    assert.equal(await tab.getAttribute('aria-selected'),'true');
    await loc(name==='A'?'#page-assistant':`[data-wv-view="${name}"]`).waitFor();
  };
  const switchProject = async id=>{
    if (await loc('#main-navigation').evaluate(el=>el.inert)) await loc('#navigation-toggle').click();
    await loc(`#sidebar-projects [data-select-project="${id}"]`).click();
    await page.waitForFunction(id=>localStorage.getItem('apix.selectedProject')===id,id);
  };
  const shot = name=>page.screenshot({path:join(output,`${name}.png`),animations:'disabled'});
  const input = loc('#assistant-input');
  await switchProject(projectId);
  await loc('#ws-side-project-name').filter({hasText:'工作台验收'}).waitFor();
  assert.equal(await loc('body').getAttribute('data-workspace-view'),'A');
  assert.equal(await loc('html').getAttribute('data-appearance-theme'),'graphite');
  await loc('#workspace-appearance-open').click();
  const presets = await loc('.wa-preset-card').evaluateAll(cards=>cards.map(card=>card.dataset.preset));
  assert.deepEqual(presets,['monochrome','swiss','native','monodeck','obsidian']);
  await loc('#preset-card-monodeck').click();
  assert.equal(await loc('html').getAttribute('data-appearance-theme'),'monodeck');
  assert.equal(await loc('html').getAttribute('data-density'),'compact');
  assert.equal(await loc('html').getAttribute('data-radius'),'small');
  assert.equal(await loc('html').getAttribute('data-accent-mode'),'theme');
  await loc('#preset-card-swiss').click();
  assert.equal(await loc('html').getAttribute('data-appearance-theme'),'swiss');
  assert.equal(await loc('html').getAttribute('data-radius'),'small');
  await loc('#preset-card-native').click();
  assert.equal(await loc('html').getAttribute('data-appearance-theme'),'native');
  assert.equal(await loc('html').getAttribute('data-density'),'cozy');
  assert.equal(await loc('html').getAttribute('data-radius'),'large');
  await loc('#preset-card-monochrome').click();
  assert.equal(await loc('html').getAttribute('data-appearance-theme'),'monochrome');
  const themes = await loc('.wa-theme-card').evaluateAll(cards=>cards.map(card=>card.dataset.theme));
  assert.equal(new Set(themes).size,13);
  await loc('#density-compact').click();
  await loc('#theme-card-midnight').click();
  await page.keyboard.press('Escape');
  await page.reload();
  await input.waitFor();
  assert.equal(await loc('html').getAttribute('data-appearance-theme'),'midnight');
  assert.equal(await loc('html').getAttribute('data-density'),'compact');
  await loc('#workspace-appearance-open').click();
  await loc('#density-normal').click();
  await loc('#radius-normal').click();
  await page.keyboard.press('Escape');
  const draft = '工作台中尚未发送的草稿';
  await input.fill(draft);
  const card = loc(`.wv-card[data-task-id="${task.taskId}"]`);
  const diff = loc('.wv-diff-code');
  const stageReview = loc('[data-wv-action="stage-entry"][data-key="unstaged|review.txt"]');
  for (const width of [1366,390]) {
    await page.setViewportSize({width,height:width===390?844:900});
    for (const theme of themes) {
      await loc('#workspace-appearance-open').click();
      await loc(`#theme-card-${theme}`).click();
      await page.keyboard.press('Escape');
      for (const name of 'ABC') {
        await view(name);
        assert.equal(await loc('html').getAttribute('data-appearance-theme'),theme);
        if (name==='A') assert.equal(await input.inputValue(),draft);
        if (name==='B') await card.filter({hasText:prompt}).waitFor();
        if (name==='C') {
          await diff.filter({hasText:'after-review'}).waitFor();
          assert.match(await diff.innerText(),/before-review/);
        }
        assert(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth && [...document.querySelectorAll('.workspace-view-switch button,#workspace-appearance-open')].every(button=>{
          const r=button.getBoundingClientRect();
          return r.left>=0 && r.right<=innerWidth && button.contains(document.elementFromPoint(r.x+r.width/2,r.y+r.height/2));
        })),`${width} ${theme} ${name} 导航遮挡或溢出`);
        const contrast = await page.evaluate(view=>{
          const sample = document.createElement('canvas').getContext('2d');
          const luminance = color=>{
            sample.fillStyle = color;
            sample.fillRect(0,0,1,1);
            const [r,g,b] = Array.from(sample.getImageData(0,0,1,1).data).map(n=>n/255).map(n=>n<=0.04045?n/12.92:((n+0.055)/1.055)**2.4);
            return 0.2126*r+0.7152*g+0.0722*b;
          };
          const selectors = ['.workspace-view-switch [aria-selected=true]'];
          if (view==='A') selectors.push('#assistant-mode-hint');
          if (view==='B') selectors.push('.wv-card.is-active');
          if (view==='C') selectors.push('.wv-diff-row.is-add .wv-diff-text','.wv-diff-row.is-del .wv-diff-text','.wv-diff-row.is-hunk .wv-diff-text');
          return selectors.map(selector=>{
            const el = document.querySelector(selector);
            let parent=el;
            while (getComputedStyle(parent).backgroundColor==='rgba(0, 0, 0, 0)') parent=parent.parentElement;
            const bg=luminance(getComputedStyle(parent).backgroundColor), fg=luminance(getComputedStyle(el).color);
            return [selector,(Math.max(bg,fg)+0.05)/(Math.min(bg,fg)+0.05)];
          });
        },name);
        for (const [selector,ratio] of contrast) assert(ratio>=4.5,`${theme} ${selector} 对比度 ${ratio}`);
        assert.equal(await loc('#toast.show').count(),0,'外观提示不应覆盖工作区');
        await shot(`${width}-${theme}-${name}`);
      }
    }
    console.log(width,'十三主题 × 三视图通过');
    await stageReview.click();
    await action('unstage-entry').waitFor();
    assert.equal((await git(project,['diff','--cached','--name-only'])).trim(),file);
    await loc('#wv-commit-message').fill('仅保留提交草稿');
    await switchProject(other.id);
    await loc('.wv-q-main').filter({hasText:'other.txt'}).waitFor();
    assert(await loc('[data-wv-action="stage-entry"][data-key="untracked|other.txt"]').isDisabled());
    assert.equal(await loc('#wv-commit-message').inputValue(),'');
    await switchProject(projectId);
    await action('unstage-entry').waitFor();
    assert.equal(await loc('#wv-commit-message').inputValue(),'仅保留提交草稿');
    await action('unstage-entry').click();
    await stageReview.waitFor();
    assert.equal((await git(project,['diff','--cached','--name-only'])).trim(),'');
    await view('B');
    await card.click();
    await action('approve-approval').click();
    await loc('#confirm-dialog').waitFor();
    assert((await loc('#confirm-message').innerText()).includes(prompt));
    await loc('#confirm-cancel').click();
    // 下一轮检查外观提示前，让本轮取消审批的反馈自然结束。
    await loc('#toast.show').filter({hasText:'已取消审批，未提交'}).waitFor({state:'detached'});
    await switchProject(other.id);
    await loc('#ws-side-project-name').filter({hasText:'只读验收'}).waitFor();
    await card.waitFor({state:'detached'});
    await switchProject(projectId);
    await card.waitFor();
    await view('A');
    assert.equal(await input.inputValue(),draft);
  }
  await page.setViewportSize({width:1366,height:900});
  const right = loc('#ws-right');
  const initial = (await right.boundingBox()).width;
  const split = await loc('#ws-right-splitter').boundingBox();
  await page.mouse.move(split.x+3,split.y+60);
  await page.mouse.down();
  await page.mouse.move(split.x-100,split.y+60,{steps:8});
  await page.mouse.up();
  const resized = (await right.boundingBox()).width;
  assert(resized>initial+90);
  await page.reload();
  await input.waitFor();
  assert(Math.abs((await right.boundingBox()).width-resized)<1);
  await loc('#workspace-terminal').click();
  const rows = loc('.terminal-pane:visible .xterm-rows');
  await rows.filter({hasText:/[>$#]/}).waitFor();
  await page.keyboard.type(process.platform==='win32'?'echo (7512+29)':'echo $((7512+29))');
  await page.keyboard.press('Enter');
  await rows.filter({hasText:'7541'}).waitFor();
  await shot('terminal');
  if (!await loc('#assistant-files-pane').isVisible()) await loc('#assistant-files-toggle').click();
  await loc('#assistant-files-pane').waitFor();
  await page.setViewportSize({width:1090,height:700});
  await loc('#assistant-files-pane').waitFor({state:'hidden'});
  await loc('.terminal-pane:visible [data-clear]').click();
  await page.setViewportSize({width:1366,height:900});
  await loc('#ws-terminal-dock-toggle').click();
  await input.waitFor();
  await view('B');
  await action('open-conversation').first().click();
  await loc('#page-workspace.active-page').waitFor();
  assert.equal(await page.evaluate(()=>localStorage.getItem('apix.selectedConversation')),task.conversationId);
  for (const name of ['overview','missions','projects','memory','knowledge','resources','settings']) {
    await view('C');
    await loc('#sidebar-more-popover summary').click();
    await loc(`#sidebar-more-popover [data-page-target="${name}"]`).click();
    await loc(`#page-${name}.active-page`).waitFor();
    assert(await loc('#workspace-views').isHidden());
  }
  await view('A');
  await switchProject(other.id);
  await loc('#assistant-compose-project-name').filter({hasText:'只读验收'}).waitFor();
  const agents = loc('#assistant-agent-select');
  await agents.selectOption('runtime:codex');
  await input.fill('只读项目不得创建任务');
  assert(await loc('#assistant-form button[type=submit]').isDisabled());
  await input.press('Enter');
  await view('C');
  await loc('.wv-q-main').filter({hasText:'other.txt'}).waitFor();
  assert.equal(writes.filter(url=>url==='/api/agent-sessions/turns').length,0);
  await switchProject(projectId);
  // 切回项目后，权限快照可能触发第二次 Git 刷新，期间文件可见但暂存被禁用。
  await stageReview.and(loc(':enabled')).waitFor();
  assert(await stageReview.isEnabled());
  await request('/api/permissions',{projectId,subject:'apix',mode:'ask_approval',version:3});
  await loc('[data-wv-action="stage-entry"][data-key="unstaged|review.txt"]:disabled').waitFor();
  await loc('.wv-c-actions-note').filter({hasText:'无法暂存'}).waitFor();
  await view('A');
  await agents.selectOption('runtime:codex');
  await loc('#assistant-agent-hint').filter({hasText:'审批'}).waitFor();
  const secondPrompt = '仅创建待审任务，不执行';
  await input.fill(secondPrompt);
  // 两个发送入口都有启动前确认，后续审批仍由隔离项目的权限决定。
  page.on('dialog', dialog => dialog.type()==='confirm' && dialog.message().startsWith('启动前确认')
    ? dialog.accept() : dialog.dismiss());
  await input.press('Enter');
  await loc('#page-workspace.active-page').waitFor();
  // 主输入框选外部 Agent 的默认新消息与外部直聊页共用独立消息链：不派单、不进看板，审批仍生效。
  await loc('[data-dc-approve]').waitFor();
  const directWrites = writes.filter(url=>/^\/api\/projects\/[^/]+\/direct-chat\/messages$/.test(url));
  assert.equal(directWrites.length,1,'主输入框外部 Agent 发送应走独立直聊消息链');
  assert.equal(writes.filter(url=>url==='/api/agent-sessions/turns').length,0,'主输入框外部 Agent 默认新消息不走旧派单');
  const afterDirect = (await request('/api/snapshot')).tasks.filter(t=>t.prompt===secondPrompt);
  assert.equal(afterDirect.length,0,'普通外部直聊不创建看板任务');
  const threads = (await request(`/api/projects/${projectId}/direct-chat/threads`)).threads;
  assert(threads.some(t=>t.title.includes('仅创建待审')),'应创建外部直聊线程');
  // 显式任务入口仍保留旧任务/审批管线。
  await loc('#new-dev-task').click();
  const devDialog = loc('.dc-dev-task-dialog[open]');
  await devDialog.locator('select[name="agent"]').selectOption('runtime:codex');
  const explicitPrompt = '显式任务入口保持审批';
  await devDialog.locator('textarea[name="prompt"]').fill(explicitPrompt);
  await devDialog.getByRole('button',{name:'创建开发任务'}).click();
  await devDialog.waitFor({state:'hidden'});
  await loc('#page-workspace.active-page').waitFor();
  await view('B');
  await loc('.wv-card').filter({hasText:explicitPrompt}).waitFor();
  const created = (await request('/api/snapshot')).tasks.filter(t=>t.prompt===explicitPrompt);
  assert.equal(created.length,1);
  assert.equal(created[0].status,'awaiting_approval');
  assert.equal(created[0].project_id,projectId);
  assert.equal(writes.filter(url=>url==='/api/agent-sessions/turns').length,1,'仅显式任务入口走旧任务派单');
  assert.equal(writes.filter(url=>url.startsWith('/api/approvals/')).length,0);
  assert.equal((await request('/api/snapshot')).tasks.find(t=>t.id===task.taskId).status,'awaiting_approval');
  assert.deepEqual(errors,[]);
  console.log({output,initial,resized,passed:'78 组截图、5 套预设主题、偏好、草稿、直聊/显式任务、审批取消、项目隔离、真实索引、终端、旧入口'});
} finally {
  await browser?.close();
  await fixture.close();
}
