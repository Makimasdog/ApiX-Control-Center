import test from 'node:test';
import assert from 'node:assert/strict';
import * as mocks from './team-autonomy-fixture.mjs';
import {loadDefaultPorts} from '../src/coordination/team/default-ports.mjs';
import {transition} from '../dist/src/coordination/team/state-machine.js';
import {cost} from '../dist/web/team-autonomy-model.js';
import {simulate,subtotal} from '../dist/web/team-sandbox-executor.js';
import {needsLaunchPreview} from '../dist/web/launch-path.js';
const {fixture,scope,reviewDelivery}=mocks;

test('严格 plan 字段双向投影、独立指纹和授权交集',async t=>{
 const {db,globalStop}=await fixture(t);
 const allowed='id title role prompt acceptance dependsOn employeeId moduleId reasons historySamples'.split(' ');
 const {ports}=await loadDefaultPorts({db,globalStop,executorPolicy:{list:()=>[{id:'a',available:true,authorized:true}]},taskRecoveryActions:{},moduleLoader:async()=>({...mocks,
  createTeamPlan:()=>({steps:[{id:'a',role:'测试',prompt:'检查',employeeId:'a',acceptance:['ok'],dependsOn:[],reasons:['一','二'],historySamples:5}]}),
  planFingerprint:()=> 'plan-only',validateTeamPlan:(p,s)=>{
   assert.deepEqual(Object.keys(p).sort(),['fingerprint','steps','warnings']);assert.equal(p.fingerprint,'plan-only');assert.deepEqual(s.employeeIds,['a']);
   for(const step of p.steps){assert.ok(Object.keys(step).every(k=>allowed.includes(k)));assert.deepEqual(step.reasons,['一','二']);assert.equal(step.historySamples,5);}
   return {valid:true};
  }})});
 const input={projectId:'p',employeeIds:['a','b']},plan=await ports.plan.createTeamPlan(input,{},new AbortController().signal);
 assert.equal(plan.steps[0].reason,'一；二');assert.equal(ports.plan.validateTeamPlan({...plan,scope:input,fingerprint:'team',modelCost:false},input),true);
});
test('模块缺失按项报告且不回退',async()=>{
 await assert.rejects(loadDefaultPorts({moduleLoader:async()=>{throw Error('hidden');}}),e=>Object.values(e.modules).every(v=>!v)&&!e.message.includes('hidden'));
});
test('终态和启动边界',()=>{
 assert.throws(()=>transition('stopped','resume'));assert.throws(()=>transition('running','confirm'));
 for(const key of ['confirm','resume','decide','reassign','revise','stop','pause'])assert.equal(needsLaunchPreview('/api/team-runs/x/'+key,{}),!['stop','pause'].includes(key));
 assert.match(cost(null,'CNY'),/未知/);
});
test('虚拟文件解析、边界、分歧、急停后旧动作不执行',()=>{
 assert.throws(()=>subtotal('alert()',1));assert.equal(subtotal('subtotal = 12 × max(1, quantity)',0),12);
 for(const scene of ['ok','repair','limit'])assert.equal(simulate(scene).phase,'awaiting_delivery');
 assert.equal(simulate('dispute').phase,'awaiting_decision');const x=simulate('stop');x.resume();assert.match(x.events.at(-1),/重放 0/);
});
test('圈选、调用硬限、角色、项目和 DAG 校验',async t=>{
 const {o,draft}=await fixture(t);
 for(const bad of [{budget:{maxCalls:41}},{budget:{maxRepairs:4}},{roles:['tests','tests']},{employeeIds:[]}])await assert.rejects(draft(bad));
 const p=await o.preview('p',scope);assert.throws(()=>o.create('q',p));p.steps[0].dependsOn=['1'];assert.throws(()=>o.create('p',p));p.steps[0].dependsOn=[];p.steps[0].employeeId='other';assert.throws(()=>o.create('p',p));
});
test('撤权和重复确认零新派工',async t=>{
 const settings={},f=await fixture(t,settings),run=await f.draft();settings.identity='v2';await assert.rejects(f.send(run,'confirm'));assert.equal(f.launches.length,0);
 const r=await f.start();await assert.rejects(f.send(r,'confirm'));await Promise.all([f.tick(r),f.tick(r)]);assert.equal(f.launches.length,1);
});
test('未知费用和硬上限进入仲裁',async t=>{
 const f=await fixture(t);for(const input of [{budget:{capMinor:100}},{unknownCostAccepted:false}])assert.equal((await f.tick(await f.start(input))).phase,'awaiting_decision');assert.equal(f.launches.length,0);
});
test('只派依赖就绪的步骤，复审使用当轮上下文和剩余调用数',async t=>{
 const budgets=[];const f=await fixture(t,{review:(e,p,d,s)=>{budgets.push(p.callBudget);return reviewDelivery(e,p,d,s);}});
 let r=await f.start({acceptance:['一','二']});for(let i=0;i<5;i++)r=await f.tick(r);
 assert.deepEqual(f.launches.map(a=>a.stepId),['1','2']);assert.deepEqual(budgets,[19,16]);assert.equal(r.phase,'awaiting_delivery');assert.equal(r.counts.calls,6);
});
test('返工重新取证，旧指纹与超限分别阻断',async t=>{
 for(const [fixed,maxRepairs,expected] of [[false,1,'awaiting_delivery'],[true,1,'awaiting_decision'],[false,0,'awaiting_decision']]){
  const f=await fixture(t,{fixed,repair:true});let r=await f.start({budget:{maxRepairs}});for(let i=0;i<5;i++)r=await f.tick(r);
  assert.equal(r.phase,expected);assert.equal(r.counts.repairs,maxRepairs);assert.equal(r.counts.recoveries,0);
 }
});
test('确认退出才接力，自动接力默认关闭',async t=>{
 for(const [settled,autoRelay,count] of [[false,true,0],[true,false,0],[true,true,1]]){
  const f=await fixture(t,{state:'failed',incident:'429',settled});let r=await f.start({autoRelay});for(let i=0;i<3;i++)r=await f.tick(r);
  assert.equal(r.counts.relays,count);assert.equal(r.counts.recoveries,0);assert.equal(f.launches.length,1+count);
 }
});
test('暂停打断审查，迟到结果不能覆盖暂停',async t=>{
 const started=Promise.withResolvers();const f=await fixture(t,{review:(e,p,d,signal)=>new Promise((resolve,reject)=>{started.resolve();signal.addEventListener('abort',()=>reject(signal.reason));})});
 const r=await f.tick(await f.start());const pending=f.tick(r);await started.promise;await f.send(r,'pause');assert.equal((await pending).phase,'paused');assert.equal(f.row('SELECT COUNT(*) n FROM team_reviews').n,0);
});
