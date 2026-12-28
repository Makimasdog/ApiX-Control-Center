import assert from 'node:assert/strict';
import {resolve} from 'node:path';
import {chromium} from 'playwright';
import {startDeliveryFixture} from '../../test/delivery-fixture.mjs';

const app=await startDeliveryFixture({serverEnv:{USERPROFILE:process.env.HOME},startupMs:90000,requestMs:30000,runtimeEntries:{APIX_PI_ENTRY:resolve('test/fake-direct-pi.mjs'),APIX_OMP_ENTRY:resolve('test/fake-acp-agent.mjs')}});
let browser;
try {
  browser=await chromium.launchPersistentContext(resolve(app.dir,'edge-profile'),{channel:'msedge',headless:true,viewport:{width:1440,height:900},args:['--disable-background-networking','--disable-sync','--no-first-run','--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1']});
  const page=await browser.newPage();
  await page.route('**/*',route=>new URL(route.request().url()).origin===app.origin?route.continue():route.abort());
  await app.authorize(page);
  await page.goto(app.origin);
  const button=page.locator('#global-emergency-stop');
  await button.waitFor();
  const dialogs=[];
  page.on('dialog',async d=>{dialogs.push(d.message());if(d.message().startsWith('启动前'))await d.dismiss();else await d.accept();});
  const result=await page.evaluate(async projectId=>{
    const {launchFetch}=await import('/dist/web/launch-controls.js');
    const path=`/api/projects/${projectId}/direct-chat/messages`;
    const init={method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({agentId:'runtime:pi',content:'不发送',taskLimits:{files:'read',network:false,commands:false}})};
    try {await launchFetch(path,init);} catch(error) {return [String(error),(await fetch(path,init)).status];}
  },app.projectId);
  assert.match(result[0],/取消启动/);
  assert.equal(result[1],409);
  for(const label of ['runtime:pi','目录','费用未知','文件 只读','网络 禁止','命令 禁止'])assert.ok(dialogs[0].includes(label),label);
  const session=await app.request('/api/assistant/sessions',{projectId:app.projectId});
  const channel=`/api/assistant/sessions/${session.id}/channel-messages`;
  const ordinary=[];
  await page.route(app.origin+channel,route=>{ordinary.push(route.request().postDataJSON());return route.fulfill({json:{ok:true}});});
  await page.evaluate(async path=>{
    const {launchFetch}=await import('/dist/web/launch-controls.js');
    const send=payload=>launchFetch(path,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(payload)});
    try{await send({content:'受限任务',taskLimits:{files:'none',network:false,commands:false}});}catch(error){if(!String(error).includes('取消启动'))throw error;}
    await send({content:'普通聊天'});
  },channel);
  assert.deepEqual(ordinary,[{content:'普通聊天'}]);
  assert.equal(dialogs.length,2);
  for(const label of ['主助手','文件 禁止','网络 禁止','命令 禁止'])assert.ok(dialogs[1].includes(label),label);
  const base=`/api/projects/${app.projectId}`;
  const employeeId='runtime:codex';
  const node={id:'fix',type:'agent',label:'离线审批',x:40,y:40,employeeId,model:'',allowedTools:[],prompt:'处理目标：{goal}',permissionMode:'inherit',inputs:[],outputs:[{key:'result',description:'输出文本'}],costLimitMinor:500,currency:'USD',retryMaxAttempts:0,acceptance:'',humanGate:false};
  const {run}=await app.request(base+'/flow-runs',{name:'离线计划',goal:'检查乘法并自测',definition:{nodes:[node],edges:[]},authorizeRun:false});
  const {taskId,approvalId}=run.nodes[0];
  const submissions=[];
  page.on('request',request=>{if(/\/api\/(approvals\/|execution-control\/resume)/.test(request.url()))submissions.push(request);});
  page.setDefaultTimeout(10000);
  const dialog=page.locator('#confirm-dialog[open]');
  async function fits(locator){
    assert.ok(await locator.evaluate(el=>{const r=el.getBoundingClientRect();return r.left>=0&&r.right<=innerWidth+1&&r.bottom<=innerHeight+1&&el.scrollWidth<=el.clientWidth+1;}));
  }
  async function checkApproval(trigger){
    await trigger.click();
    await dialog.waitFor();
    const text=await dialog.innerText();
    for(const word of ['完全访问','费用未知','可能按用量收费','节点费用上限（USD 最小货币单位）500','workspaces',taskId,'检查乘法并自测','立即启动'])assert.ok(text.includes(word),word);
    await fits(dialog);
    await fits(page.locator('#confirm-accept'));
    await page.locator('#confirm-cancel').click();
    assert.equal(submissions.length,0);
    const details=await app.request(`/api/tasks/${taskId}/details`);
    assert.equal(details.task.status,'awaiting_approval');assert.equal(details.runs.length,0);
  }
  for(const width of [1440,390]){
    await page.setViewportSize({width,height:844});await page.reload();
    await page.keyboard.press('Alt+2');
    await page.locator(`.wv-card[data-task-id="${taskId}"]`).click();
    await checkApproval(page.locator(`[data-approval-id="${approvalId}"][data-wv-action="approve-approval"]`));
    await page.keyboard.press('Control+k');
    await page.locator('#agent-navigator input').fill('打开任务中心');
    await page.getByRole('option').filter({hasText:'打开任务中心'}).first().click();
    await page.locator('#agent-center [data-tab="1"]').click();
    await checkApproval(page.locator(`#agent-center [data-plan-approve="${approvalId}"]`));
    await page.locator('#agent-center [data-close]').click();
    console.log('两条审批路径首次确认和取消零提交通过',width);
  }
  await app.request(base+'/execution',{version:0,projectLimit:2,employeeLimit:1,paused:true});
  const waiting=await app.request('/api/agent-sessions/turns',{projectId:app.projectId,agentId:'runtime:pi',prompt:'不应重放'});
  const details=()=>app.request(`/api/tasks/${waiting.taskId}/details`);
  assert.equal((await details()).task.status,'queued');
  await button.click();
  const banner=page.locator('#global-stop-status');
  await banner.waitFor();await page.reload();await banner.waitFor();
  assert.match(await banner.innerText(),/所有项目已暂停调度.*已取消排队 1/);await fits(banner);
  assert.equal((await details()).task.status,'cancelled');
  await app.request(base+'/execution',{version:1,projectLimit:2,employeeLimit:1,paused:false});
  for(let i=0;i<3;i++){
    await button.click();await dialog.waitFor();await fits(dialog);
    assert.match(await dialog.innerText(),/已取消项不会重跑/);
    assert.equal(await page.evaluate(()=>document.activeElement.id),'confirm-cancel');
    if(i===0)await page.keyboard.press('Escape');else await page.locator('#confirm-cancel').click();
    await dialog.waitFor({state:'hidden'});
  }
  assert.equal(submissions.length,0);
  assert.equal((await app.request('/api/execution-control/status')).paused,1);
  await button.click();await page.getByRole('button',{name:'确认恢复调度'}).click();
  await banner.waitFor({state:'hidden'});
  assert.equal((await app.request('/api/execution-control/status')).paused,0);
  assert.equal(submissions.length,1);assert.ok(submissions[0].url().endsWith('/resume'));
  assert.equal(dialogs.length,2);
  await page.waitForTimeout(5300);
  const after=await details();assert.equal(after.task.status,'cancelled');assert.equal(after.runs.length,0);
  await page.keyboard.press('Alt+2');
  await page.locator(`.wv-card[data-task-id="${taskId}"]`).click();
  await page.locator(`[data-approval-id="${approvalId}"][data-wv-action="approve-approval"]`).click();
  await dialog.waitFor();
  await app.request('/api/permissions',{projectId:app.projectId,subject:employeeId,mode:'ask_approval',version:0});
  const rejection=page.waitForResponse(r=>r.url().endsWith('/api/approvals/'+approvalId));
  await page.locator('#confirm-accept').click();
  const stale=await rejection;
  assert.equal(stale.status(),409);assert.ok(stale.request().headers()['x-apix-launch']);
  assert.equal((await app.request(`/api/tasks/${taskId}/details`)).runs.length,0);
  assert.ok(app.calls.every(call=>call.phase==='connection_test'));
  assert.equal((await app.request(`/api/projects/${app.projectId}/direct-chat/threads`)).threads.length,0);
  console.log('Edge 离线通过：预览限制、取消、无指纹拒绝、顶栏急停和恢复');
} finally {await browser?.close();await app.close();}
