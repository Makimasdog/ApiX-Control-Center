import assert from 'node:assert/strict';
import {mkdir} from 'node:fs/promises';
import {isAbsolute,join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {startDeliveryFixture} from '../../test/delivery-fixture.mjs';

const moduleName=process.env.APIX_PLAYWRIGHT_MODULE??'playwright';
const {chromium}=await import(isAbsolute(moduleName)?pathToFileURL(moduleName).href:moduleName);
const h=await startDeliveryFixture({name:'Alpha',startupMs:30000});
let browser;
try {
  const path=join(h.dir,'beta');
  await mkdir(path);
  const beta=await h.request('/api/projects',{name:'Beta',path});
  await h.request('/api/permissions',{projectId:beta.id,subject:'runtime:codex',mode:'ask_approval',version:0});
  const assistant=await h.request('/api/assistant/sessions',{projectId:beta.id});
  const goal=await h.request('/api/coordination/sessions',{projectId:h.projectId,goal:'核对本地模块'});
  const agent=await h.request('/api/conversations',{projectId:beta.id,title:'排查 <img src=x>'});
  await h.request('/api/agent-sessions/turns',{projectId:beta.id,conversationId:agent.id,agentId:'runtime:codex',prompt:'本地夹具待审批任务'});
  browser=await chromium.launch({headless:true});
  const page=await browser.newPage({viewport:{width:1440,height:960}});
  page.setDefaultTimeout(10000);
  const errors=[];
  page.on('pageerror',error=>errors.push(error.message));
  await h.authorize(page);
  await page.addInitScript(id=>localStorage.setItem('apix.selectedProject',id),h.projectId);
  await page.goto(h.origin);
  await page.locator(`[data-select-project="${h.projectId}"]`).first().waitFor({state:'attached'});
  const dialog=page.locator('#agent-navigator'), input=dialog.getByRole('combobox',{name:/搜索/});
  const options=dialog.locator('[role=option]');
  await page.getByRole('button',{name:/快速导航/}).click();
  await options.nth(2).waitFor();
  assert(await input.evaluate(el=>el===document.activeElement));
  assert.equal(await dialog.locator('img').count(),0);
  await input.fill('missing');
  await dialog.getByText(/没有匹配/).waitFor();
  await input.fill('bETA');
  // 全部范围下命中项目 Beta + 2 条会话；切到「会话」范围后仅保留 2 条会话。
  assert.equal(await options.count(),3);
  await dialog.getByRole('tab',{name:'会话'}).click();
  assert.equal(await options.count(),2);
  await input.press('ArrowDown');
  assert.equal(await options.nth(1).getAttribute('aria-selected'),'true');
  await input.press('ArrowUp');
  assert.equal(await options.first().getAttribute('aria-selected'),'true');
  await dialog.getByLabel('会话状态').selectOption({label:'等待消息'});
  assert.equal(await dialog.locator('[role=option][data-item-type=session]').count(),1);
  await input.press('Enter');
  await page.waitForFunction(([p,id])=>localStorage.getItem('apix.selectedProject')===p&&localStorage.getItem('apix.assistant.'+p)===id,[beta.id,assistant.id]);
  await page.keyboard.press('Control+k');
  await input.fill('alpha 协作');
  await options.getByText(/核对本地模块/).click();
  await page.locator(`#page-coordinator.active-page [data-session="${goal.id}"][aria-pressed=true]`).waitFor({state:'attached'});
  await page.keyboard.press('Control+k');
  await input.fill('beta codex 排查');
  await options.first().waitFor();
  await input.press('Enter');
  await page.locator(`#page-workspace.active-page [data-select-conversation="${agent.id}"][aria-pressed=true]`).waitFor({state:'attached'});
  assert.equal(await page.locator('#conversation-name').textContent(),'排查 <img src=x>');

  // 把两次选择压到同一轮快照中，后来的项目切换必须取消先前的会话落点。
  await page.keyboard.press('Control+k');
  await input.fill('alpha 协作');
  await options.first().waitFor();
  const resume=Promise.withResolvers();
  await page.route('**/api/snapshot',async route=>{await resume.promise;await route.continue();},{times:1});
  const pending=page.waitForRequest('**/api/snapshot');
  await input.press('Enter');
  await pending;
  await page.waitForFunction(id=>localStorage.getItem('apix.selectedProject')===id,h.projectId);
  const switched=page.evaluate(id=>new Promise(resolve=>{
    document.addEventListener('apix:snapshot',event=>resolve(event.detail.projectId),{once:true});
    document.dispatchEvent(new CustomEvent('apix:select-project',{detail:id}));
  }),beta.id);
  await page.waitForFunction(id=>localStorage.getItem('apix.selectedProject')===id,beta.id);
  resume.resolve();
  assert.equal(await switched,beta.id);
  assert(await page.locator('#page-workspace').isVisible());

  const alphaHistory=`**/api/chat-history?projectId=${h.projectId}&view=active`;
  await page.keyboard.press('Control+k');
  await input.fill('alpha 协作');
  await options.first().waitFor();
  await page.route(alphaHistory,route=>route.fulfill({status:403,json:{error:'内部错误详情'}}),{times:1});
  await input.press('Enter');
  await dialog.getByText(/已隐藏该项目/).waitFor();
  assert.equal(await options.count(),0);
  assert.equal(await page.evaluate(()=>localStorage.getItem('apix.selectedProject')),beta.id);
  await input.press('Escape');
  await dialog.waitFor({state:'hidden'});

  const started=Promise.withResolvers(), release=Promise.withResolvers();
  await page.route(alphaHistory,async route=>{
    started.resolve();await release.promise;
    await route.fulfill({json:[{...goal,kind:'coordination',title:'过期结果'}]});
  },{times:1});
  await page.keyboard.press('Control+k');
  await started.promise;
  await input.press('Escape');
  await dialog.waitFor({state:'hidden'});
  await page.route(alphaHistory,route=>route.fulfill({status:403,json:{error:'内部错误详情'}}));
  await page.route(`**/api/chat-history?projectId=${beta.id}&view=active`,route=>route.fulfill({json:[
    {...goal,kind:'coordination',title:'归属错误'}, {...assistant,kind:'assistant',archived_at:'yesterday',title:'已归档记录'}
  ]}));
  await page.setViewportSize({width:390,height:844});
  await page.keyboard.press('Control+k');
  await dialog.getByText(/项目的对话历史不可用/).waitFor();
  release.resolve();
  assert.equal(await dialog.locator('[role=option][data-item-type=session]').count(),1);
  assert.doesNotMatch(await dialog.innerText(),/归属错误|已归档记录|内部错误详情|过期结果/);
  assert(await dialog.evaluate(el=>el.scrollWidth<=el.clientWidth&&el.getBoundingClientRect().width<=innerWidth));
  await input.press('Escape');
  await dialog.waitFor({state:'hidden'});
  assert.deepEqual(errors,[]);
  console.log('跨项目导航通过：三类会话、关键词、状态、键盘、转义、拒绝访问、过期响应、窄屏');
} finally {
  await browser?.close();
  await h.close();
}
