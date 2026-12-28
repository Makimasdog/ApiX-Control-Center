import assert from 'node:assert/strict';
import {chromium} from 'playwright';

const browser=await chromium.launch({channel:'msedge',headless:true,args:['--disable-background-networking','--disable-component-update','--no-first-run']});
try {
  const page=await browser.newPage({viewport:{width:390,height:844},serviceWorkers:'block'});
  page.setDefaultTimeout(4000);
  const errors=[];
  let assistantApproval=true;
  page.on('pageerror',error=>errors.push(error.message));
  await page.route('**/*',route=>{
    const {origin,pathname}=new URL(route.request().url());
    if(origin!=='https://fixture.invalid'||route.request().method()!=='GET')return route.abort();
    if(pathname==='/')return route.fulfill({contentType:'text/html',body:'<meta charset="utf-8"><div class="topbar-actions"></div><button id="agent-center-open"><span></span></button><div id="workspace-views"></div>'});
    if(/^\/(agent-center|task-feedback|html|task-feedback-model|task-recovery-model|task-relay)\.js$/.test(pathname))return route.fulfill({path:`dist/web${pathname}`});
    if(/^\/(design-system|tokens|workspace-views|task-feedback)\.css$/.test(pathname))return route.fulfill({path:`web/styles${pathname}`});
    if(pathname==='/api/assistant/sessions')return route.fulfill({json:assistantApproval?[
      {id:'s',title:'主助手授权',action:'approve'},
      {id:'s',title:'角色交互',action:'worker_approve',interactionId:'i'},
    ]:[]});
    if(pathname==='/api/coordination/sessions')return route.fulfill({json:[]});
    if(pathname==='/api/projects/p/gateway')return route.fulfill({json:{unread:0,runs:[]}});
    errors.push(pathname);
    return route.abort();
  });
  await page.goto('https://fixture.invalid/');
  for(const name of ['design-system','workspace-views','task-feedback'])await page.addStyleTag({url:`/${name}.css`});
  await page.evaluate(async()=>{
    const {mountAgentCenter}=await import('/agent-center.js');
    const {mountTaskFeedback}=await import('/task-feedback.js');
    mountAgentCenter({},async()=>true,()=>{throw Error('禁止写入');},()=>{throw Error('跳转错误');});
    mountTaskFeedback({getCurrentProjectId:()=> 'p'});
    document.addEventListener('apix:board-select-task',event=>{window.selected=event.detail;});
    window.update=status=>{
      const data={projects:[{id:'p',name:'项目'}],tasks:status?[{id:'t',project_id:'p',status,prompt:'长任务'.repeat(60),runtime:'fixture'}]:[],employees:[],runs:[],approvals:status==='awaiting_approval'?[{id:'a',task_id:'t',status:'pending'}]:[],messages:[{project_id:'p',id:'m',payload:'消息'}]};
      document.dispatchEvent(new CustomEvent('apix:snapshot',{detail:{data}}));
    };
    window.update();
  });
  await page.locator('#agent-center-open[data-pending="1"]').waitFor();
  assert.equal(await page.textContent('#agent-center-open'),'任务中心 · 待办 1 · 其中待审批 1 · 未读 1');
  await page.evaluate(()=>window.update('awaiting_approval'));
  assert.equal(await page.textContent('#agent-center-open'),'任务中心 · 待办 2 · 其中待审批 2 · 未读 1');
  assert.equal(await page.locator('.task-feedback-toast').count(),1);
  await page.click('#agent-center-open');
  await page.click('[data-tab="1"]');
  await page.locator('[data-approve="a"]').waitFor();
  await page.locator('#agent-center article').filter({hasText:'主助手授权'}).waitFor();
  assert.equal(await page.locator('#agent-center article').count(),2);
  assistantApproval=false;
  await page.click('#agent-center [data-refresh]');
  await page.locator('#agent-center-open[data-pending="1"]').waitFor();
  assert.equal(await page.textContent('#agent-center-open'),'任务中心 · 待办 1 · 其中待审批 1 · 未读 1');
  const fits=selector=>page.locator(selector).evaluate(el=>el.scrollWidth<=el.clientWidth+1 && el.getBoundingClientRect().right<=390);
  assert.ok(await fits('#agent-center'));
  assert.ok(await fits('#agent-center footer'));
  await page.click('[data-jump="0"]');
  assert.deepEqual(await page.evaluate(()=>window.selected),{projectId:'p',taskId:'t'});
  await page.evaluate(()=>window.update('running'));
  await page.locator('#agent-center-open[data-pending="0"]').waitFor();
  assert.equal(await page.locator('.task-feedback-toast').count(),0);
  assert.equal(await page.textContent('#agent-center-open'),'任务中心 · 未读 1');
  await page.evaluate(async()=>{
    const {editRelay}=await import('/task-relay.js');
    void editRelay({source:'a'.repeat(300),draft:'本地样例',mandatory:'b'.repeat(600),target:'本地替身',maxLength:4000,redactionCount:0,plan:false});
  });
  assert.ok(await fits('.task-relay-dialog'));
  await page.click('[value="cancel"]');
  await page.evaluate(()=>window.update('failed'));
  await page.click('.task-feedback-toast-close');
  assert.equal(await page.locator('.task-feedback-toast').count(),0);
  assert.deepEqual(errors,[]);
  console.log('390px 任务中心、处理跳转、审批消退、提醒关闭、接力长文本通过');
} finally {await browser.close();}
