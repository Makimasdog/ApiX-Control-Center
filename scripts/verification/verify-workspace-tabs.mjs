import assert from 'node:assert/strict';
import {mkdir,writeFile} from 'node:fs/promises';
import {join,isAbsolute} from 'node:path';
import {pathToFileURL} from 'node:url';
import {startDeliveryFixture} from '../../test/delivery-fixture.mjs';

const moduleName=process.env.APIX_PLAYWRIGHT_MODULE??'playwright';
const {chromium}=await import(isAbsolute(moduleName)?pathToFileURL(moduleName).href:moduleName);
const replies=[
  '建议先确认三个状态。\n\n1. 首次打开时，显示本周已发布的文章。\n2. 输入关键词后，在标题和摘要中查找。\n3. 没有匹配结果时，保留关键词并提供清空入口。',
  '可以。把搜索词和页码保存在地址栏里，返回列表时就能恢复阅读位置。\n\n验收时可以先搜索「春天」，打开第二篇文章，再返回列表。检查搜索词、当前页和滚动位置是否都保留。',
];
const h=await startDeliveryFixture({name:'阅读空间',startupMs:45000,
  decide:()=>({action:'finish',outcome:'completed',message:replies.shift()??'已记录。'}),
  setup:async project=>{
    for(const name of ['docs','public','tests']) await mkdir(join(project,name));
    for(const name of ['README.md','CHANGELOG.md','index.html','package.json','src/search.ts','src/reader.ts','src/layout.css','src/routes.ts','src/library.ts','src/index.ts','src/theme.css','src/types.ts']) await writeFile(join(project,name),'阅读空间 · '+name);
  },
});
let browser;
try {
  browser=await chromium.launch({headless:true,channel:process.env.APIX_BROWSER_CHANNEL});
  const page=await browser.newPage({viewport:{width:1440,height:900}});
  const errors=[],sent=[];
  page.on('request',req=>{
    if(req.method()==='POST' && req.url().endsWith('/channel-messages')) sent.push([new URL(req.url()).pathname,req.postDataJSON().content]);
  });
  page.on('pageerror',e=>errors.push(e.message));
  page.setDefaultTimeout(12000);
  await h.authorize(page);
  const screenshot=async name=>{
    if(process.env.APIX_LAYOUT_OUTPUT) await page.screenshot({animations:'disabled',path:join(process.env.APIX_LAYOUT_OUTPUT,`apix-orca-${name}.png`)});
  };
  const click=selector=>page.locator(selector).click();
  const input=page.locator('#assistant-input');
  const tabs=page.getByRole('tablist',{name:'打开的会话和文件'});
  await page.route('**/api/snapshot',async route=>{
    const response=await route.fetch();
    await route.fulfill({response,json:{...await response.json(),projects:[]}});
  });
  await page.goto(h.origin);
  await page.locator('[data-create-project]').waitFor();
  assert(await page.locator('#assistant-files-pane').isHidden());
  await screenshot('empty');
  // 初次加载可能同时请求多份快照，等已开始的响应全部写回后再刷新页面。
  await page.unrouteAll({behavior:'wait'});
  const beta=await h.request('/api/projects',{name:'设计手册',path:join(h.project,'docs')});
  await h.request('/api/projects',{name:'组件示例',path:join(h.project,'public')});
  await page.evaluate(id=>localStorage.setItem('apix.selectedProject',id),h.projectId);
  await page.reload();
  await click('[data-tree-dir="src"]');
  await click('[data-tree-file="README.md"]');
  await page.locator('[data-editor-primary] .view-lines').getByText('阅读空间',{exact:false}).first().waitFor();
  assert(await input.isHidden());
  await click('#workspace-back');
  for(const [prompt,reply] of [['帮我梳理一下文章列表的搜索体验。','本周已发布'],['从详情页返回时，可以保留之前的搜索吗？','阅读位置']]) {
    await input.fill(prompt);
    await input.press('Enter');
    await page.locator('#assistant-transcript').getByText(reply,{exact:false}).first().waitFor();
  }
  const first=await tabs.locator('[aria-selected=true]').getAttribute('data-tab');
  await input.fill('只属于第一个会话');
  await click('#assistant-new');
  await page.waitForFunction(id=>document.querySelector('#workspace-tabs [aria-selected=true]').dataset.tab!==id,first);
  assert.equal(await input.inputValue(),'');
  await input.fill('第二个草稿');
  const second=await tabs.locator('[aria-selected=true]').getAttribute('data-tab');
  const chatKey='apix.workspace.chats.v1:'+h.projectId;
  const tabIds=()=>tabs.getByRole('tab').evaluateAll(items=>items.map(item=>item.dataset.tab));
  const reloadChats=async expected=>{
    const loaded=page.waitForResponse(r=>r.url().includes('/api/assistant/sessions?projectId='+h.projectId));
    await page.reload();
    await loaded;
    for(const id of expected) await tabs.locator(`[data-tab="${id}"]`).waitFor();
    await input.waitFor();
    assert.deepEqual(await tabIds(),expected);
  };
  assert.deepEqual(await page.evaluate(key=>JSON.parse(sessionStorage.getItem(key)),chatKey),[first.slice(5),second.slice(5)]);
  await reloadChats(['file:README.md',first,second]);
  assert.equal(await tabs.locator('[aria-selected=true]').getAttribute('data-tab'),second);
  await tabs.locator('[data-dismiss="file:README.md"]').click();
  assert.equal(await input.inputValue(),'第二个草稿');
  const delayed=Promise.withResolvers();
  await page.route(`**/api/assistant/sessions/${first.slice(5)}`,async route=>{
    await delayed.promise;
    await route.continue();
  },{times:1});
  await tabs.locator(`[data-tab="${first}"]`).click();
  assert.equal(await input.inputValue(),'只属于第一个会话');
  await input.press('Enter');
  await page.locator('#assistant-error').filter({hasText:'正在载入'}).waitFor();
  assert.equal(await input.inputValue(),'只属于第一个会话');
  delayed.resolve();
  await input.fill('');
  await input.blur();
  await page.locator('#assistant-transcript').getByText('阅读位置',{exact:false}).first().waitFor();
  await page.mouse.move(1,1);
  await screenshot('after');
  const widths=await page.evaluate(()=>['.sidebar','.assistant-main','#assistant-files-pane'].map(s=>document.querySelector(s).offsetWidth));
  console.log('三栏宽度',widths);
  assert(widths[0]>=210&&widths[0]<=225&&widths[2]===widths[0]);
  await click('#assistant-new');
  await page.waitForFunction(()=>document.querySelectorAll('#workspace-tabs [data-tab^="chat:"]').length===3);
  const third=await tabs.locator('[aria-selected=true]').getAttribute('data-tab');
  await tabs.locator(`[data-tab="${first}"]`).click();
  await tabs.locator(`[data-dismiss="${third}"]`).click();
  await reloadChats([first,second]);
  assert.equal(await tabs.locator('[aria-selected=true]').getAttribute('data-tab'),first);
  await tabs.locator('[aria-selected=true]').press('ArrowRight');
  assert.equal(await input.inputValue(),'第二个草稿');
  await tabs.locator('[aria-selected=true]').press('Delete');
  const archived=await h.request('/api/assistant/sessions',{projectId:h.projectId});
  const deleted=await h.request('/api/assistant/sessions',{projectId:h.projectId});
  const foreign=await h.request('/api/assistant/sessions',{projectId:beta.id});
  await h.request(`/api/chat-history/assistant/${archived.id}`,{version:archived.version,action:'archive'});
  await h.request(`/api/chat-history/assistant/${deleted.id}`,{version:deleted.version,action:'delete'});
  // 让旧标签落到服务端最近 100 条之外，核验按 ID 补查仍隔离归档、删除和跨项目会话。
  for(let i=0;i<100;i++)await h.request('/api/assistant/sessions',{projectId:h.projectId});
  const recent=await h.request('/api/assistant/sessions?projectId='+h.projectId);
  assert.equal(recent.length,100);
  assert.equal(recent.some(item=>item.id===first.slice(5)),false);
  await page.evaluate(({key,ids})=>{
    const saved=JSON.parse(sessionStorage.getItem(key));
    sessionStorage.setItem(key,JSON.stringify([...saved,...ids]));
    const layoutKey=key.replace('chats.v1','layout.v1');
    const layout=JSON.parse(localStorage.getItem(layoutKey));
    layout.tabs.push(...ids.map(id=>({kind:'chat',id})));
    localStorage.setItem(layoutKey,JSON.stringify(layout));
  },{key:chatKey,ids:[archived.id,deleted.id,foreign.id]});
  await reloadChats([first]);
  await page.locator('#assistant-transcript').getByText('阅读位置',{exact:false}).first().waitFor();
  assert.deepEqual(await page.evaluate(key=>JSON.parse(sessionStorage.getItem(key)),chatKey),[first.slice(5)]);
  await click('[data-tree-dir="src"]');
  await click('[data-tree-file="src/search.ts"]');
  await page.locator('[data-preview-close]').click();
  await input.waitFor();
  await click('[data-files-open-inspector]');
  await page.locator('#assistant-inspector').waitFor();
  await click('#inspector-close');
  await click('#assistant-details');
  await click('#inspector-files');
  await click('[data-files-close]');
  assert(await page.locator('#assistant-files-pane').isHidden());
  await page.setViewportSize({width:390,height:844});
  await page.waitForFunction(()=>{
    const list=document.querySelector('#workspace-tabs');
    const tab=list.querySelector('[aria-selected=true]').parentElement.getBoundingClientRect();
    const box=list.getBoundingClientRect();
    return tab.left>=box.left-1 && tab.right<=box.right+1;
  });
  await page.locator('#assistant-transcript').getByText('阅读位置',{exact:false}).first().scrollIntoViewIfNeeded();
  await screenshot('mobile');
  assert(await page.evaluate(()=>document.documentElement.scrollWidth<=390));
  await click('#assistant-files-toggle');
  await click('[data-tree-file="README.md"]');
  await page.locator('[data-preview-close]').waitFor();
  assert(await page.locator('#assistant-files-pane').isHidden());
  await tabs.locator('[aria-selected=true]').press('Delete');
  await input.waitFor();
  await tabs.locator('[aria-selected=true]').press('Delete');
  await page.waitForResponse(response=>response.url().includes('/api/assistant/sessions?projectId='));
  assert.equal(await tabs.locator('[aria-selected=true]').getAttribute('data-tab'),'chat:');
  await reloadChats(['chat:']);
  await input.fill('留在阅读空间');
  await click('#assistant-files-toggle');
  await click('[data-tree-file="README.md"]');
  await page.locator('[data-preview-close]').waitFor();
  await click('#assistant-menu');
  await click(`#sidebar-projects [data-select-project="${beta.id}"]`);
  await page.setViewportSize({width:1440,height:900});
  await page.locator('#assistant-compose-project-name').filter({hasText:'设计手册'}).waitFor();
  assert.equal(await tabs.getByRole('tab').count(),1);
  assert.equal(await input.inputValue(),'');
  const endpoint=`/api/assistant/sessions/${first.slice(5)}/channel-messages`;
  assert.deepEqual(sent,[[endpoint,'帮我梳理一下文章列表的搜索体验。'],[endpoint,'从详情页返回时，可以保留之前的搜索吗？']]);
  console.log('模拟服务调用阶段',h.calls.map(call=>call.phase??'对话'));
  assert.deepEqual(errors,[]);
  console.log('会话与文件切换、键盘、草稿、收起、窄屏和项目隔离通过');
} finally {
  await browser?.close();
  await h.close();
}
