import {test} from 'node:test';
import assert from 'node:assert/strict';
import {setTimeout as wait} from 'node:timers/promises';
import {startDeliveryFixture} from './delivery-fixture.mjs';
import {deliveryView} from '../dist/web/delivery-view.js';

async function delivered(t,review){
 const app=await startDeliveryFixture({review,startupMs:45000,idleMs:60000,requestMs:30000});
 t.after(()=>app.close());
 const {id}=await app.request('/api/assistant/sessions',{projectId:app.projectId});
 const base='/api/assistant/sessions/'+id;
 await app.request(base+'/messages',{content:'修复加法并交付'});
 const pending=await app.idle(id);
 await app.request(base+'/reply',{version:pending.version,requestId:pending.pending.id,approved:true});
 const s=await app.idle(id),d=s.review.latestDelivery;
 assert.equal(d.status,'awaiting_review');assert.match(deliveryView(s.review,false),/启动本次独立审查/);
 const start=(options={},status)=>app.request(base+'/delivery-review',{action:'independent',requestId:crypto.randomUUID(),version:s.version,deliveryId:d.id,deliveryVersion:d.version,reviewer:'local-reader',maxRepairs:2,callBudget:12,...options},status);
 async function settled(){
  const end=Date.now()+60000;
  while(Date.now()<end){const state=await app.request(base);if(!state.independentActive)return state;await wait(100);}
  assert.fail('审查未停止');
 }
 return {app,base,d,start,settled,version:s.version};
}
test('全局急停中断已完成会话的独立审查并允许重新确认',{timeout:150000,skip:process.platform!=='win32'},async t=>{
 const gate=Promise.withResolvers(),entered=Promise.withResolvers();
 const {app,base,d,start,settled,version}=await delivered(t,async data=>{
   entered.resolve();await gate.promise;
   return {deliveryId:data.deliveryId,verdict:'pass',findings:[]};
 });
 const body={action:'independent',version,deliveryId:d.id,deliveryVersion:d.version,requestId:crypto.randomUUID(),reviewer:'local-reader',maxRepairs:2,callBudget:12};
 const preview=await app.request('/api/execution-control/preview',{path:base+'/delivery-review',body});
 assert.equal(preview.targets[0].model,body.reviewer);
 assert.match(preview.targets[0].cost,/12 次/);
 try{
   await start(body);await entered.promise;
   assert.equal((await app.request(base)).status,'completed');
   const stopped=await app.request('/api/execution-control/stop',{});
   assert.equal(stopped.requested,1);
   assert.match((await start({},400)).error,/全局紧急停止/);
   const done=await settled();
   assert.match(done.independentReports[0].content,/已停止/);
   assert.equal(done.review.latestDelivery.status,'awaiting_review');
   const status=await app.request('/api/execution-control/status');
   assert.equal(status.sessionsStopped,1);assert.equal(status.exited,0);
   await app.request('/api/execution-control/resume',{revision:stopped.revision});
 }finally{gate.resolve();}
 await start();assert.match((await settled()).independentReports[0].content,/通过/);
});
test('审查回执覆盖并发、进行中、完成、冲突、重启和新 ID 重审',{timeout:180000,skip:process.platform!=='win32'},async t=>{
 const gate=Promise.withResolvers(),entered=Promise.withResolvers();
 const {app,start,settled}=await delivered(t,async data=>{
  entered.resolve();await gate.promise;
  return {deliveryId:data.deliveryId,verdict:'pass',findings:[]};
 });
 const count=()=>app.calls.filter(c=>c.phase==='review').length;
 const requestId=crypto.randomUUID(),repeat=()=>start({requestId});
 await start({requestId:undefined},400);assert.equal(count(),0);
 try{
  await Promise.all([repeat(),repeat()]);await entered.promise;
  assert.equal((await repeat()).independentActive,true);
  assert.match(JSON.stringify(await start({requestId,callBudget:10},400)),/重复请求内容不匹配/);
  assert.equal(count(),1);
 }finally{gate.resolve();}
 await settled();assert.equal((await repeat()).independentActive,false);
 for(const change of [{reviewer:'another'},{maxRepairs:1},{deliveryVersion:2},{deliveryId:'other'},{version:-1},{action:'accept'}]){
  assert.match(JSON.stringify(await start({requestId,...change},400)),/重复请求内容不匹配/);
 }
 assert.equal(count(),1);
 await app.restart();assert.equal((await repeat()).independentActive,false);assert.equal(count(),1);
 await start();await settled();assert.equal(count(),2);
});
const issues=data=>({deliveryId:data.deliveryId,verdict:'issues',findings:[{severity:'high',path:'src/add.cjs',reason:'修复标记未更新'}]});
const options={timeout:180000,skip:process.platform!=='win32'};
test('拒绝自审，预算和返工次数不足时不启动开发，手动停止不验收',options,async t=>{
 let hold=false;
 const {app,start,base,settled,d}=await delivered(t,async data=>{if(hold)await wait(1500);return issues(data);});
 const before=app.calls.length;
 const rejected=await start({reviewer:'DELIVERY-LOCAL-PROTOCOL'},400);
 assert.match(JSON.stringify(rejected),/独立/);assert.equal(app.calls.length,before);
 await start({callBudget:1});assert.match((await settled()).independentReports[0].content,/预算/);
 await start({maxRepairs:0});assert.match((await settled()).independentReports[0].content,/上限/);
 hold=true;await start();await app.request(base+'/delivery-review',{action:'stop_review'});
 const done=await settled();assert.match(done.independentReports[0].content,/已停止/);
 assert.equal(done.review.latestDelivery.id,d.id);assert.equal(done.review.latestDelivery.status,'awaiting_review');
 assert.ok(app.calls.slice(before).every(c=>c.phase==='review'));
});
for(const disputed of [false,true])test(disputed?'重复异议交人决策':'返工后重新检查并由另一模型复审，等待人工验收',options,async t=>{
 let count=0;
 const {app,start,settled,d}=await delivered(t,data=>++count===1||disputed?issues(data):{deliveryId:data.deliveryId,verdict:'pass',findings:[]});
 await start();const done=await settled(),calls=app.calls.filter(c=>c.phase==='review');
 assert.match(done.independentReports[0].content,disputed?/异议/:/审查通过/);
 assert.equal(calls.length,2);assert.equal(done.independentReports[0].repairs,1);
 for(const c of calls){assert.equal(c.model,'local-reader');assert.equal(c.tools,undefined);assert.equal(c.data.verification.verificationStatus,'verified');}
 assert.equal(calls[0].data.deliveryId,d.id);assert.notEqual(calls[1].data.deliveryId,d.id);
 assert.notEqual(calls[0].data.verification.checks[0].projectFingerprint,calls[1].data.verification.checks[0].projectFingerprint);
 assert.match(calls[1].data.changes.find(c=>c.path==='src/add.cjs').diff,/requested documentation/);
 assert.equal(done.review.latestDelivery.status,'awaiting_review');assert.equal(done.acceptanceStatus,'not_accepted');
});
