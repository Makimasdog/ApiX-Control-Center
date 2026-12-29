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
test('人工接力绑定明确预览，草稿或授权变化不得派工和计次',async t=>{
 for(const changed of ['draft','executorVersion','fingerprint','employeeId',null]){
  let mutate=false;
  const f=await fixture(t,{state:'failed',incident:'429',async prepareRelay(input){const p=await mocks.prepareRelay(input);p.requiresConfirmation=true;if(mutate&&changed)p[changed]='changed';return p;}});
  const run=await f.tick(await f.tick(await f.start()));const employeeId='runtime:codex';
  await assert.rejects(f.send(run,'reassign',{employeeId}),/预览/);
  const {relayApproval}=await f.o.previewRelay(run.id,employeeId);mutate=true;
  const pending=await f.send(run,'decide',{action:'relay',employeeId,relayApproval});
  const result=await f.tick(pending);
  assert.equal(result.phase,changed?'awaiting_decision':'running');assert.equal(f.r.get(run.id).counts.relays,changed?0:1);
  assert.equal(f.launches.length,changed?1:2);
 }
});
test('RelayDeps 同步提取已结算支出、最新故障和相邻运行失败',async t=>{
 const f=await fixture(t);const {db,row,globalStop}=f;
 const run=await f.tick(await f.start());run.scope.budget.capMinor=120;run.counts.calls=2;f.r.save(run,'test');
 db.exec(`ALTER TABLE tasks ADD COLUMN result TEXT;
 ALTER TABLE events ADD COLUMN kind TEXT;ALTER TABLE events ADD COLUMN payload TEXT;ALTER TABLE events ADD COLUMN id INTEGER;
 UPDATE tasks SET result='current-provider-only' WHERE id='t0';
 CREATE TABLE agent_health(run_id TEXT,state TEXT);INSERT INTO agent_health VALUES('r1','suspected');
 INSERT INTO runs(id,task_id,status) VALUES('r0','t0','failed'),('r1','t0','failed');
 INSERT INTO events VALUES('r0','error','{"message":"provider timeout"}',1),('r1','error','{"message":"HTTP 429"}',2),('r1','check.result','{"command":"node check.cjs","exitCode":1}',3);
 INSERT INTO scheduling_reservations VALUES('r0','CNY',30,'settled'),('r1','CNY',40,'settled');`);
 const state={taskId:'t0',projectId:'p',employeeId:'runtime:pi',latestRun:{id:'r1',exitCode:1}};
 const deps={db,row,rows:(q,...args)=>db.prepare(q).all(...args),globalStop,redact:v=>v,taskRecoveryActions:{getState:()=>state},scheduling:{candidates:()=>[],taskSpec:()=>({})}};
 let evidence;
 const {ports}=await loadDefaultPorts({...deps,moduleLoader:async()=>({...mocks,recommendRelay(input,d){evidence=d.readEvidence(d.getState(input.taskId));return {kind:'manual_required'};}})});
 await ports.relay.recommendRelay({taskId:'t0'});assert.equal(evidence.runId,'r1');assert.equal(evidence.attempts,2);assert.equal(evidence.health,'suspected');assert.match(evidence.previousError,/provider timeout/);assert.doesNotMatch(evidence.previousError,/current-provider-only/);assert.match(evidence.error,/429/);assert.deepEqual(evidence.failedTestCommands,['node check.cjs']);assert.equal(evidence.policy.remainingBudget,50);
});
test('最终接力复用完整 perform，接力指纹与草稿原样传递',async()=>{
 const {createTeamExecution}=await import('../src/coordination/team/execution-adapter.mjs');
 const calls=[],employeeId='b';
 const execution=createTeamExecution({executorPolicy:{list:()=>[{id:employeeId,version:4,authorized:true,available:true}]},
  relayService:()=>({async perform(...args){calls.push(args);return {approvalId:'approval'};}}),
  taskService:{resolveApproval:(id,approved)=>assert.deepEqual([id,approved],['approval',true])}});
 const relay={kind:'relay',employeeId,executorVersion:4,fingerprint:'relay-fingerprint',mandatory:'禁止拼入草稿',draft:'原样交接'};
 const execute=()=>execution.execute({projectId:'p'},{taskId:'original'},{kind:'relay',employeeId,relay},()=>{},new AbortController().signal);
 await execute();assert.deepEqual(calls,[['original',{action:'relay',teamRelay:true,employeeId,executorVersion:4,fingerprint:'relay-fingerprint',draft:'原样交接',authorized:true}]]);
 relay.executorVersion=3;await assert.rejects(execute(),/授权已变化/);assert.equal(calls.length,1);
});
