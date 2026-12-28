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
  await button.click();
  await page.getByRole('button',{name:'已急停 · 恢复'}).waitFor();
  assert.equal((await app.request('/api/execution-control/status')).paused,1);
  await button.click();
  await page.getByRole('button',{name:/紧急停止/}).waitFor();
  assert.equal((await app.request('/api/execution-control/status')).paused,0);
  assert.ok(app.calls.every(call=>call.phase==='connection_test'));
  assert.equal((await app.request(`/api/projects/${app.projectId}/direct-chat/threads`)).threads.length,0);
  console.log('Edge 离线通过：预览限制、取消、无指纹拒绝、顶栏急停和恢复');
} finally {await browser?.close();await app.close();}
