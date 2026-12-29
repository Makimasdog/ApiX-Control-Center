import test from 'node:test';
import assert from 'node:assert/strict';
import {setTimeout as delay} from 'node:timers/promises';
import * as mocks from './team-autonomy-fixture.mjs';
import {loadDefaultPorts} from '../src/coordination/team/default-ports.mjs';
import {transition} from '../dist/src/coordination/team/state-machine.js';
import {cost} from '../dist/web/team-autonomy-model.js';
import {simulate,subtotal} from '../dist/web/team-sandbox-executor.js';
import {needsLaunchPreview} from '../dist/web/launch-path.js';
const {fixture,restartFixture,scope,reviewDelivery,missingFailurePorts,computeContextFingerprint}=mocks;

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
 assert.throws(()=>transition('awaiting_decision','resume'));assert.equal(transition('awaiting_decision','restore'),'running');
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
test('未知费用和硬上限进入仲裁，提示写明下一步且零调用',async t=>{
 const f=await fixture(t);
 const capped=await f.tick(await f.start({budget:{capMinor:500}}));
 assert.equal(capped.phase,'awaiting_decision');
 assert.match(capped.reason,/已设置硬金额上限.*本次尚未调用模型、未执行任何步骤.*「重新规划」将「金额上限」留空.*重新确认.*「停止任务」/);
 const unconfirmed=await f.tick(await f.start({unknownCostAccepted:false}));
 assert.equal(unconfirmed.phase,'awaiting_decision');
 assert.match(unconfirmed.reason,/费用未知且未确认接受.*本次尚未调用模型、未执行任何步骤.*勾选「我接受实际费用未知…」.*保持「金额上限」留空.*重新确认.*「停止任务」/);
 assert.doesNotMatch(unconfirmed.reason,/已设置硬金额上限/);
 assert.equal(f.launches.length,0);
});
test('团队内暂停保持已暂停，恢复只重新派工当前步骤一次',async t=>{
 const f=await fixture(t);
 let r=await f.tick(await f.start());
 assert.equal(r.phase,'running');assert.equal(r.steps[0].taskId,'t0');assert.equal(f.launches.length,1);
 r=await f.send(r,'pause');
 assert.equal(r.phase,'paused');assert.equal(r.reason,'用户暂停');assert.equal(r.current,'1');
 for(let i=0;i<3;i++)r=await f.o.advance(r.id,{type:'tick'});
 assert.equal(r.phase,'paused');assert.equal(r.reason,'用户暂停');assert.equal(f.launches.length,1);
 r=await f.send(r,'resume');
 assert.equal(r.phase,'running');assert.equal(r.steps[0].taskId,undefined);assert.equal(r.reason,'');
 r=await f.tick(r);
 assert.equal(r.phase,'running');assert.equal(r.steps[0].taskId,'t1');
 assert.deepEqual(f.launches.map(a=>a.kind),['dispatch','dispatch']);
 assert.deepEqual(r.counts,{calls:2,repairs:0,recoveries:0,relays:0});
});
test('暂停恢复等待原动作确认结束，预算不足或全局急停未解除时保持暂停',async t=>{
 {
  const f=await fixture(t,{settled:false});
  let r=await f.tick(await f.start());
  r=await f.send(r,'pause');
  r=await f.send(r,'resume');
  assert.equal(r.phase,'paused');assert.match(r.reason,/原动作仍在停止确认中/);assert.equal(f.launches.length,1);
 }
 {
  const f=await fixture(t);
  let r=await f.tick(await f.start({budget:{maxCalls:1}}));
  r=await f.send(r,'pause');
  r=await f.send(r,'resume');
  assert.equal(r.phase,'paused');assert.match(r.reason,/调用次数不足/);assert.equal(f.launches.length,1);
 }
 {
  const f=await fixture(t);
  let r=await f.tick(await f.start());
  const stop=f.globalStop.stop();r=f.r.get(r.id);
  assert.equal(r.phase,'paused');
  r=await f.send(r,'resume');
  assert.equal(r.phase,'paused');assert.match(r.reason,/全局急停尚未解除/);assert.equal(f.launches.length,1);
  f.globalStop.resume(stop.revision);
  r=await f.send(r,'resume');assert.equal(r.phase,'running');
  r=await f.tick(r);assert.equal(r.phase,'running');assert.equal(f.launches.length,2);assert.equal(r.steps[0].taskId,'t1');
 }
});
test('只派依赖就绪的步骤，复审使用当轮上下文和剩余调用数',async t=>{
 const budgets=[];const f=await fixture(t,{review:(e,p,d,s)=>{budgets.push(p.callBudget);return reviewDelivery(e,p,d,s);}});
 let r=await f.start({acceptance:['一','二']});for(let i=0;i<5;i++)r=await f.tick(r);
 assert.deepEqual(f.launches.map(a=>a.stepId),['1','2']);assert.deepEqual(budgets,[19,16]);assert.equal(r.phase,'awaiting_delivery');assert.equal(r.counts.calls,6);
});
test('返工重新取证，旧指纹与超限分别阻断',async t=>{
 for(const [fixed,maxRepairs,keepFailing,expected] of [[false,1,false,'awaiting_delivery'],[true,1,false,'awaiting_delivery'],[true,1,true,'awaiting_decision'],[false,0,false,'awaiting_decision']]){
  const f=await fixture(t,{fixed,repair:true,keepFailing});let r=await f.start({budget:{maxRepairs}});for(let i=0;i<5;i++)r=await f.tick(r);
  assert.equal(r.phase,expected,JSON.stringify([fixed,maxRepairs,keepFailing]));assert.equal(r.counts.repairs,maxRepairs);assert.equal(r.counts.recoveries,0);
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
 const calls=[],bound=[],employeeId='b';
 const execution=createTeamExecution({executorPolicy:{list:()=>[{id:employeeId,version:4,authorized:true,available:true}]},
  relayService:()=>({async perform(...args){calls.push(args);return {taskId:'relayed-task',approvalId:'approval'};}}),
  taskService:{resolveApproval:(id,approved)=>assert.deepEqual([id,approved],['approval',true])}});
 const relay={kind:'relay',employeeId,executorVersion:4,fingerprint:'relay-fingerprint',mandatory:'禁止拼入草稿',draft:'原样交接'};
 const execute=()=>execution.execute({projectId:'p'},{taskId:'original'},{kind:'relay',employeeId,relay},id=>bound.push(id),new AbortController().signal);
 await execute();assert.deepEqual(calls,[['original',{action:'relay',teamRelay:true,employeeId,executorVersion:4,fingerprint:'relay-fingerprint',draft:'原样交接',authorized:true}]]);
 assert.deepEqual(bound,['relayed-task']);
 relay.executorVersion=3;await assert.rejects(execute(),/授权已变化/);assert.equal(calls.length,1);
});
test('真实恢复与接力：纯 429 自动接力优先，未开自动走退避重试，混合故障不自动接力',{skip:missingFailurePorts&&'缺少兄弟线构建产物'},async t=>{
 {
  const f=await fixture(t,{real:true,state:'failed',incident:'429'});
  let r=await f.start({autoRelay:true});r=await f.tick(r);r=await f.tick(r);
  assert.equal(r.phase,'recovering');assert.equal(r.counts.relays,0);
  assert.equal(f.row("SELECT COUNT(*) n FROM team_recovery_attempts WHERE status='planned'").n,0);
  const cancelled=f.row("SELECT COUNT(*) n FROM team_recovery_attempts WHERE status='cancelled'").n;
  assert.equal(cancelled,1);
  assert.equal(f.ports.recovery.service.claimDue(new Date(Date.now()+60000).toISOString(),{projectId:'p',teamRunId:r.id,taskId:'t0',scopeRevision:r.revision,originalRunSettled:true}),null);
  r=await f.tick(r);
  assert.equal(r.phase,'running');assert.equal(r.counts.relays,1);assert.equal(r.counts.recoveries,0);
  assert.deepEqual(f.launches.map(a=>a.kind),['dispatch','relay']);
  assert.equal(f.launches[1].relay.employeeId,'runtime:codex');assert.equal(f.launches[1].relay.requiresConfirmation,false);
 }
 {
  const f=await fixture(t,{real:true,state:'failed',incident:'429',unknown:true});
  let r=await f.start({autoRelay:true});r=await f.tick(r);r=await f.tick(r);
  assert.equal(r.phase,'awaiting_decision');assert.match(r.reason,/费用未知/);
  assert.equal(f.launches.length,1);assert.equal(r.counts.recoveries,0);assert.equal(r.counts.relays,0);
  assert.equal(f.row("SELECT COUNT(*) n FROM team_recovery_attempts WHERE status='planned'").n,0);
 }
 {
  const f=await fixture(t,{real:true,state:'failed',incident:'429'});
  let r=await f.start({autoRelay:false});r=await f.tick(r);r=await f.tick(r);
  assert.equal(r.phase,'recovering');assert.equal(f.row('SELECT status FROM team_recovery_attempts').status,'planned');
  await delay(1150);r=await f.tick(r);
  assert.deepEqual(f.launches.map(a=>a.kind),['dispatch','retry']);assert.equal(r.counts.recoveries,1);assert.equal(r.counts.relays,0);
  assert.equal(f.row('SELECT status FROM team_recovery_attempts').status,'executed');
 }
 {
  const f=await fixture(t,{real:true,state:'failed',incident:'429',failedTestCommands:['node check.cjs']});
  let r=await f.start({autoRelay:true});r=await f.tick(r);r=await f.tick(r);
  assert.equal(r.phase,'recovering');assert.equal(r.counts.relays,0);
  r=await f.tick(r);
  assert.deepEqual(f.launches.map(a=>a.kind),['dispatch','narrow']);assert.equal(r.counts.relays,0);assert.equal(r.counts.recoveries,1);
 }
 {
  const git=Object.defineProperty({isRepo:true,conflicts:[],truncated:false,staged:[],changes:[],untracked:[],head:'abc'},'probeFailed',{value:true,enumerable:false});
  const f=await fixture(t,{real:true,state:'failed',incident:'429',gitStatus:async()=>git});
  const r=await f.tick(await f.start({autoRelay:true}));
  await assert.rejects(f.ports.relay.prepareRelay({projectId:'p',teamRunId:r.id,stepId:'1',scope:r.scope,step:r.steps[0],taskId:'t0',message:'429',employeeId:'runtime:codex'},{}),e=>/Git 状态读取失败/.test(e.teamReason??''));
 }
});
test('代码差异未变但测试由败转胜仍进入复审',async t=>{
 const f=await fixture(t,{fixed:true,repair:true});let r=await f.start({budget:{maxRepairs:1}});for(let i=0;i<5;i++)r=await f.tick(r);
 assert.equal(r.phase,'awaiting_delivery');assert.equal(r.counts.repairs,1);assert.equal(f.row('SELECT COUNT(*) n FROM team_reviews').n,2);
});
test('服务重启对账：退避与已确认未派工不自动续跑，显式恢复继续',async t=>{
 {
  const f=await fixture(t,{state:'failed',incident:'503',delay:20});
  let r=await f.start();r=await f.tick(r);r=await f.tick(r);
  assert.equal(r.phase,'recovering');assert.equal(f.row("SELECT COUNT(*) n FROM fixture_attempts WHERE status='planned'").n,1);
  await f.restart();r=f.r.get(r.id);
  assert.equal(r.phase,'awaiting_decision');assert.equal(r.restartHold,true);assert.equal(r.reason,'服务已重启，已暂停旧恢复计划，请核实现场后点击恢复继续');
  assert.equal(f.row("SELECT COUNT(*) n FROM fixture_attempts WHERE status='planned'").n,0);
  await delay(40);r=await f.tick(r);r=await f.tick(r);
  assert.equal(r.phase,'awaiting_decision');assert.equal(f.launches.length,1);assert.equal(f.row('SELECT COUNT(*) n FROM tasks').n,1);
  r=await f.send(r,'resume');assert.equal(r.phase,'running');assert.equal(r.restartHold,false);assert.equal(r.steps[0].taskId,undefined);
  r=await f.tick(r);
  assert.deepEqual(f.launches.map(a=>a.kind),['dispatch','dispatch']);assert.equal(r.steps[0].taskId,'t1');
  r=await f.tick(r);await delay(30);r=await f.tick(r);
  assert.deepEqual(f.launches.map(a=>a.kind),['dispatch','dispatch','retry']);assert.equal(r.counts.recoveries,1);
 }
 {
  const f=await fixture(t);const r=await f.start();
  assert.equal(r.phase,'running');assert.equal(f.launches.length,0);
  await f.restart();
  let next=await f.tick(f.r.get(r.id));next=await f.tick(next);
  assert.equal(next.phase,'awaiting_decision');assert.equal(f.launches.length,0);assert.equal(f.row('SELECT COUNT(*) n FROM tasks').n,0);
  next=await f.tick(await f.send(next,'resume'));
  assert.equal(f.launches.length,1);assert.equal(next.phase,'running');
 }
 {
  const f=await fixture(t,{states:['completed','failed','completed'],incident:'503',delay:15});
  let r=await f.start({acceptance:['一','二']});
  for(let i=0;i<4;i++)r=await f.tick(r);
  assert.deepEqual(f.launches.map(a=>[a.stepId,a.kind]),[['1','dispatch'],['2','dispatch']]);
  assert.equal(r.phase,'recovering');assert.equal(r.steps[0].passed,true);assert.equal(r.steps[1].taskId,'t1');
  await f.restart();r=f.r.get(r.id);
  assert.equal(r.phase,'awaiting_decision');assert.equal(r.restartHold,true);assert.equal(r.steps[0].passed,true);assert.equal(r.steps[1].taskId,'t1');
  await delay(30);r=await f.tick(r);assert.equal(f.launches.length,2);
  r=await f.send(r,'resume');
  r=await f.tick(r);
  assert.deepEqual(f.launches.map(a=>[a.stepId,a.kind]),[['1','dispatch'],['2','dispatch'],['2','dispatch']]);
  assert.equal(r.steps[0].passed,true);assert.equal(r.steps[1].taskId,'t2');
 }
 {
  const f=await fixture(t,{state:'queued'});
  let r=await f.start();r=await f.tick(r);
  assert.equal(r.phase,'running');assert.equal(f.row("SELECT status FROM tasks WHERE id='t0'").status,'queued');
  await f.restart();r=f.r.get(r.id);
  assert.equal(r.phase,'awaiting_decision');assert.equal(f.row("SELECT status FROM tasks WHERE id='t0'").status,'cancelled');
  r=await f.tick(r);assert.equal(f.launches.length,1);assert.equal(f.row('SELECT COUNT(*) n FROM tasks').n,1);
 }
});
test('遗留 claimed 未绑定动作仍转人工核对',async t=>{
 const f=await fixture(t);const r=await f.start();
 const action={kind:'dispatch',stepId:'1',employeeId:'runtime:pi',instruction:'',dueAt:Date.now(),revision:r.revision,stopRevision:r.stopRevision};
 f.db.prepare("INSERT INTO team_actions VALUES(?,?,?,?,'claimed',?)").run(r.id,r.revision,r.stopRevision,action.dueAt,JSON.stringify(action));
 const next=await f.tick(r);
 assert.equal(next.phase,'awaiting_decision');assert.equal(next.reason,'操作中断，需核对现场');assert.equal(f.launches.length,0);
});
test('decide stop 受阶段与版本约束，独立 stop 无阶段限制',async t=>{
 const f=await fixture(t,{state:'failed',incident:'429'});
 let r=await f.tick(await f.tick(await f.start()));
 assert.equal(r.phase,'awaiting_decision');
 await assert.rejects(f.send(r,'decide',{action:'stop',revision:-99}),e=>e.statusCode===409);
 assert.equal(f.r.get(r.id).phase,'awaiting_decision');
 assert.equal((await f.send(r,'decide',{action:'stop'})).phase,'stopped');
 const g=await fixture(t);let done=await g.start();for(let i=0;i<3;i++)done=await g.tick(done);
 assert.equal(done.phase,'awaiting_delivery');
 await assert.rejects(g.send(done,'decide',{action:'stop'}),e=>e.statusCode===409);
 assert.equal(g.r.get(done.id).phase,'awaiting_delivery');
 assert.equal((await g.send(done,'stop')).phase,'stopped');
});
test('项目参数冲突返回 400、归属不符 403，reassign 校验步骤与执行器',async t=>{
 const f=await fixture(t);const run=await f.draft();
 const route=f.routes.find(item=>item.method==='POST'&&item.pattern.test('/api/team-runs/'+run.id+'/pause'));
 const ctx=extra=>({m:route.pattern.exec('/api/team-runs/'+run.id+'/pause'),query:new URLSearchParams(extra.query??''),body:extra.body??{},req:{},res:{},send(){}});
 await assert.rejects(async()=>route.handler(ctx({query:'projectId=q',body:{projectId:'p'}})),e=>e.statusCode===400&&e.message==='项目参数不一致');
 await assert.rejects(async()=>route.handler(ctx({query:'projectId=q'})),e=>e.statusCode===403);
 await assert.rejects(async()=>route.handler(ctx({body:{projectId:'q'}})),e=>e.statusCode===403);
 const previewRoute=f.routes.find(item=>item.method==='POST'&&item.pattern.test('/api/projects/p/team-runs/preview'));
 await assert.rejects(async()=>previewRoute.handler({m:previewRoute.pattern.exec('/api/projects/p/team-runs/preview'),query:new URLSearchParams(''),body:{...scope,projectId:'q'}}),e=>e.statusCode===400&&e.message==='项目参数不一致');
 assert.equal(f.r.get(run.id).revision,run.revision);
 await assert.rejects(f.send(run,'reassign',{stepId:'missing',employeeId:'runtime:codex'}),e=>e.statusCode===404);
 await assert.rejects(f.send(run,'reassign',{stepId:'1',employeeId:'missing'}),e=>e.statusCode===400);
 assert.equal(f.r.get(run.id).revision,run.revision);assert.equal(f.r.get(run.id).steps[0].employeeId,'runtime:pi');
 const changed=await f.send(run,'reassign',{stepId:'1',employeeId:'runtime:codex'});
 assert.equal(changed.steps[0].employeeId,'runtime:codex');assert.equal(changed.revision,run.revision+1);
});
test('团队预览附带工作区已有变更并过滤敏感路径',async t=>{
 const projectGit={getStatus:async()=>({isRepo:true,staged:[{path:'src/a.ts'}],changes:[{path:'notes/b.md'}],untracked:[{path:'.env'},{path:'.ENV'},{path:'.envrc'},{path:'keys/id_rsa'},{path:'keys/id_ed25519'},{path:'keys\\id_ecdsa'},{path:'C:/outside.txt'},{path:'src/env-utils.ts'}],conflicts:[],truncated:false})};
 const f=await fixture(t,{projectGit});
 const route=f.routes.find(item=>item.method==='POST'&&item.pattern.test('/api/projects/p/team-runs/preview'));
 const call=()=>route.handler({m:route.pattern.exec('/api/projects/p/team-runs/preview'),query:new URLSearchParams(''),body:{...scope}});
 assert.deepEqual((await call()).workspace,{count:3,files:['src/a.ts','notes/b.md','src/env-utils.ts'],truncated:false});
 projectGit.getStatus=async()=>({isRepo:true,probeFailed:true,staged:[],changes:[{path:'src/a.ts'}],untracked:[],conflicts:[],truncated:false});
 assert.equal((await call()).workspace,null);
});
test('启动预览拒绝缺少计划参数的 revise 请求',async()=>{
 const {createLaunchPreview}=await import('../src/execution/launch-preview.mjs');
 const {mkdtempSync,rmSync}=await import('node:fs');const {tmpdir}=await import('node:os');const {join}=await import('node:path');
 const dir=mkdtempSync(join(tmpdir(),'apix-team-preview-'));
 try{
  const run={id:'run1',projectId:'p',fingerprint:'fp',revision:2,phase:'awaiting_decision',scope:{employeeIds:['runtime:pi'],budget:{currency:'CNY'}},steps:[]};
  const row=(sql,...args)=>sql.includes('team_runs')?{body:JSON.stringify(run)}:sql.includes('FROM employees')?{name:'Pi',runtime:'pi',enabled:1,deleted_at:null}:sql.includes('FROM projects')?{path:dir}:undefined;
  const preview=createLaunchPreview({row,rows:()=>[]},{brake:{assertOpen(){},state:()=>({revision:0})},dataDir:dir,permissions:{get:()=>({mode:'full_access'}),decision:()=>'allow'},executorPolicy:{describe:()=>({authorized:true,available:true,backend:'cli'})},settings:()=>({backend:'cli'}),commandFor:()=>['pi'],acpProviders:{get:()=>undefined},profile:()=>({model:'m'}),provider:()=>({model:'m'}),flowContext:()=>null,assistantModel:()=>undefined});
  const path='/api/team-runs/run1/revise';
  for(const body of [{},{plan:{}},{plan:{scope:{}}},{plan:{scope:{employeeIds:'runtime:pi'}}}])assert.throws(()=>preview(path,body),e=>e.statusCode===400);
  assert.deepEqual(preview(path,{plan:{scope:{employeeIds:['runtime:pi'],budget:{currency:'CNY'}}}}).targets.map(t=>t.agent),['runtime:pi']);
  assert.deepEqual(preview('/api/team-runs/run1/confirm',{}).targets.map(t=>t.agent),['runtime:pi']);
 }finally{rmSync(dir,{recursive:true,force:true});}
});
test('非重启待决定拒绝 resume，审查分歧不能重复触发模型审查',async t=>{
 let calls=0;
 const f=await fixture(t,{review:async(e,p,d,s)=>{calls+=p.reviewers.length;return (await reviewDelivery(e,p,d,s)).slice(0,1);}});
 let r=await f.start();r=await f.tick(r);r=await f.tick(r);
 assert.equal(r.phase,'awaiting_decision');assert.equal(r.restartHold,false);assert.equal(calls,2);
 await assert.rejects(f.send(r,'resume'),e=>e.statusCode===409&&/待决定区域的确认修复/.test(e.message));
 assert.equal(f.r.get(r.id).phase,'awaiting_decision');assert.equal(calls,2);
 // 重启对账标记的运行恢复后若审查仍分歧，再次 resume 也被拒，不再烧模型调用
 const g=await fixture(t,{review:async(e,p,d,s)=>{calls+=p.reviewers.length;return (await reviewDelivery(e,p,d,s)).slice(0,1);}});
 let s=await g.start();s=await g.tick(s);
 await g.restart();s=g.r.get(s.id);
 assert.equal(s.phase,'awaiting_decision');assert.equal(s.restartHold,true);
 const before=calls;
 s=await g.send(s,'resume');assert.equal(s.phase,'running');assert.equal(s.restartHold,false);
 s=await g.tick(s);
 assert.equal(s.phase,'awaiting_decision');assert.equal(calls,before+2);
 await assert.rejects(g.send(s,'resume'),e=>e.statusCode===409);
 assert.equal(calls,before+2);assert.equal(g.launches.length,1);
});
test('真实状态：重启后 unknown 先确认退出，cancelled 显式恢复重新派工一次，已完成步骤不重派',async t=>{
 {
  const f=await restartFixture(t,{taskStates:['unknown','queued']});
  let r=await f.start();r=await f.tick(r);
  assert.equal(f.executed.length,1);assert.equal(f.row("SELECT status FROM tasks WHERE id='t0'").status,'unknown');
  await f.restart();r=f.r.get(r.id);
  assert.equal(r.phase,'awaiting_decision');assert.equal(r.restartHold,true);
  r=await f.send(r,'resume');
  assert.equal(r.phase,'awaiting_decision');assert.equal(r.reason,'原任务进程状态未知，请先在原任务面板停止并确认退出，或选择换人/接力');
  assert.equal(f.executed.length,1);assert.equal(r.steps[0].taskId,'t0');
  r=await f.tick(r);assert.equal(f.executed.length,1);
  f.db.prepare("UPDATE tasks SET status='cancelled' WHERE id='t0'").run();
  f.db.prepare("UPDATE runs SET status='cancelled',ended_at=?,stop_evidence='user-confirmed' WHERE id='t0'").run(new Date().toISOString());
  r=await f.send(r,'resume');assert.equal(r.phase,'running');assert.equal(r.restartHold,false);assert.equal(r.steps[0].taskId,undefined);
  r=await f.tick(r);
  assert.equal(f.executed.length,2);assert.equal(r.steps[0].taskId,'t1');assert.equal(r.phase,'running');
  r=await f.tick(r);assert.equal(f.executed.length,2);
 }
 {
  const f=await restartFixture(t,{taskStates:['queued','completed']});
  let r=await f.start();r=await f.tick(r);
  assert.equal(f.row("SELECT status FROM tasks WHERE id='t0'").status,'queued');
  await f.restart();r=f.r.get(r.id);
  assert.equal(r.phase,'awaiting_decision');assert.equal(f.row("SELECT status FROM tasks WHERE id='t0'").status,'cancelled');
  r=await f.send(r,'resume');assert.equal(r.phase,'running');assert.equal(r.steps[0].taskId,undefined);
  r=await f.tick(r);
  assert.equal(f.executed.length,2);assert.equal(r.steps[0].taskId,'t1');
  for(let i=0;i<2;i++)r=await f.tick(r);
  assert.equal(r.phase,'awaiting_delivery');assert.equal(f.executed.length,2);
 }
 {
  const f=await restartFixture(t,{taskStates:['completed','queued','completed']});
  let r=await f.start({acceptance:['一','二']});
  for(let i=0;i<3;i++)r=await f.tick(r);
  assert.deepEqual(f.executed,[['1','dispatch'],['2','dispatch']]);assert.equal(r.steps[0].passed,true);
  await f.restart();r=f.r.get(r.id);
  assert.equal(r.phase,'awaiting_decision');assert.equal(f.row("SELECT status FROM tasks WHERE id='t1'").status,'cancelled');
  r=await f.send(r,'resume');r=await f.tick(r);
  assert.deepEqual(f.executed,[['1','dispatch'],['2','dispatch'],['2','dispatch']]);
  assert.equal(r.steps[0].passed,true);assert.equal(r.steps[1].taskId,'t2');
  for(let i=0;i<2;i++)r=await f.tick(r);
  assert.equal(r.phase,'awaiting_delivery');assert.equal(f.executed.length,3);
 }
});
test('重复检查只保留每条命令最新结果，指纹不随检查次数漂移',async()=>{
 const {createTeamExecution}=await import('../src/coordination/team/execution-adapter.mjs');
 const {DatabaseSync}=await import('node:sqlite');
 const db=new DatabaseSync(':memory:');
 db.exec("CREATE TABLE runs(id TEXT,task_id TEXT,status TEXT,runtime TEXT);CREATE TABLE events(id INTEGER PRIMARY KEY,run_id TEXT,source TEXT,kind TEXT,payload TEXT,created_at TEXT);CREATE TABLE tasks(id TEXT,status TEXT,project_id TEXT,result TEXT);CREATE TABLE projects(id TEXT,path TEXT);CREATE TABLE scheduling_attempts(run_id TEXT,model TEXT,observed_model TEXT);INSERT INTO runs VALUES('r1','t0','completed','pi');INSERT INTO tasks VALUES('t0','completed','p','ok');INSERT INTO projects VALUES('p','.');");
 const row=(sql,...args)=>db.prepare(sql).get(...args),rows=(sql,...args)=>db.prepare(sql).all(...args);
 let code=1;
 const execution=createTeamExecution({db,row,rows,now:()=>new Date().toISOString(),redact:v=>v,
  autonomy:{settings:()=>({enabled:true,checks:[{args:['check.cjs']}]}),executeTeamCheck:async()=>({exitCode:code,timedOut:false})},
  projectGit:{getStatus:async()=>({isRepo:true,truncated:false,conflicts:[],staged:[],changes:[],untracked:[{path:'cart.ts'}],head:'h'}),getDiff:async()=>({diff:'+x',binary:false,truncated:false})}});
 const run={projectId:'p',scope:{budget:{}}},step={taskId:'t0',employeeId:'runtime:pi'};
 await execution.verifyChecks(run,step,()=>{});
 const first=await execution.freeze(run,step);
 assert.deepEqual(first.checks,[{command:'node check.cjs',exitCode:1}]);
 await execution.verifyChecks(run,step,()=>{});
 const second=await execution.freeze(run,step);
 assert.deepEqual(second.checks,first.checks);
 const frozen=evidence=>({deliveryFingerprint:evidence.fingerprint,taskId:evidence.taskId,testResults:evidence.checks.map(c=>({command:c.command,exitCode:c.exitCode,passed:c.exitCode===0,summary:'退出码 '+c.exitCode}))});
 assert.equal(computeContextFingerprint(frozen(second)),computeContextFingerprint(frozen(first)));
 code=0;await execution.verifyChecks(run,step,()=>{});
 const third=await execution.freeze(run,step);
 assert.equal(third.checks.length,1);assert.equal(third.checks[0].exitCode,0);
 assert.notEqual(computeContextFingerprint(frozen(third)),computeContextFingerprint(frozen(first)));
 db.close();
});
test('真实审查模块：测试未通过时不显示有效审查不足，给出可读原因并有限返工',{skip:!mocks.reviewRoot&&'缺少 review 构建产物'},async t=>{
 const f=await fixture(t,{realReview:true,repair:true,keepFailing:true});
 let r=await f.start({budget:{maxRepairs:1}});for(let i=0;i<5;i++)r=await f.tick(r);
 assert.equal(r.phase,'awaiting_decision');assert.equal(r.counts.repairs,1);
 assert.match(r.reason,/^测试未通过，未进入交叉审查：node check（退出码 1）/);assert.match(r.reason,/返工次数已用完/);assert.doesNotMatch(r.reason,/有效审查不足/);
 const diffText='+ t1',changedFiles=['cart.ts'];
 const fp=f.ports.review.computeEvidenceFingerprint({diffText,changedFiles});
 const evidence={projectId:'p',taskId:'t1',deliveryFingerprint:fp,diffText,changedFiles,testResults:[{command:'node check',exitCode:1,passed:false,summary:'退出码 1'}],authorIdentity:{employeeId:'runtime:pi'},capturedAt:new Date().toISOString()};
 const reports=await f.ports.review.reviewDelivery(evidence,{reviewers:[{id:'r',lens:'correctness',employeeId:'r'}],currentEvidenceFingerprint:fp,currentContextFingerprint:f.ports.review.computeContextFingerprint(evidence),minReviews:1},{runReviewer:async()=>{throw new Error('不应调用模型');}},new AbortController().signal);
 assert.deepEqual(reports,[]);
});
test('缺少测试证据的待决定：禁用空转审查按钮、明确结束整个任务并提示修复方向与向导预提示',async()=>{
 const {consoleView}=await import('../dist/web/team-autonomy-console.js');
 const {autonomyWarning,autonomyPrecheckHint}=await import('../dist/web/team-autonomy-wizard.js');
 const base={id:'run1',projectId:'p',phase:'awaiting_decision',revision:3,stopRevision:0,createdAt:0,updatedAt:0,fingerprint:'fp',warnings:[],mode:'local_rules',modelCost:false,
  reason:'缺少测试证据：没有检查退出码，请核对检查配置或接受风险',counts:{calls:2,repairs:0,relays:0,recoveries:0},
  scope:{projectId:'p',goal:'实现购物车',acceptance:['ok'],employeeIds:['a','b'],roles:['correctness','tests'],autoRelay:false,unknownCostAccepted:true,budget:{currency:'CNY',capMinor:null,maxCalls:20,maxRepairs:1,maxRecoveries:3,maxRelays:2,deadlineAt:null}},
  steps:[{id:'1',title:'步骤一',employeeId:'a',dependsOn:[],reason:'',taskId:'t1',passed:true},{id:'2',title:'步骤二',employeeId:'a',dependsOn:['1'],reason:'',taskId:'t2'},{id:'3',title:'步骤三',employeeId:'b',dependsOn:['2'],reason:''}],current:'2'};
 const report={goal:'实现购物车',criteria:[],history:[],files:[],checks:[],reviews:[],events:[],costMinor:null,currency:'CNY',elapsedMs:1200,risks:[],notice:'尚未合并'};
 const html=consoleView(base,report);
 assert.match(html,/data-action="review" disabled/);
 assert.match(html,/先补充测试证据后再审查（当前缺少检查退出码）/);
 assert.match(html,/结束整个团队任务并接受当前状态（剩余 2 个步骤不再执行）/);
 assert.doesNotMatch(html,/知悉未验证风险，接受待交付/);
 assert.match(html,/id="team-direction"/);assert.match(html,/placeholder="填写修复方向（额外授权修复前必填）"/);assert.match(html,/请先在上方填写修复方向/);
 assert.match(html,/查看验收命令配置/);
 const normal=consoleView({...base,reason:'存在未解决的审查意见'},report);
 assert.doesNotMatch(normal,/data-action="review" disabled/);
 assert.match(normal,/data-action="review">重新发起交叉审查/);
 assert.match(normal,/知悉未验证风险，接受待交付/);
 assert.match(consoleView({...base,reason:'检查缺少退出码：node check'},report),/data-action="review" disabled/);
 assert.equal(autonomyWarning(null),autonomyPrecheckHint);
 assert.equal(autonomyWarning({enabled:false,checks:[{id:'tests'}]}),autonomyPrecheckHint);
 assert.equal(autonomyWarning({enabled:true,checks:[]}),autonomyPrecheckHint);
 assert.equal(autonomyWarning({enabled:true,checks:[{id:'tests'}]}),'');
 assert.match(autonomyPrecheckHint,/当前项目未开启验收命令检查/);
 assert.match(autonomyPrecheckHint,/首步完成后会暂停请你核对测试证据/);
});
test('tick 异常写服务端日志，安全业务摘要可见，含绝对路径只显示通用文案',async t=>{
 const logged=[];const original=console.error;console.error=(...args)=>logged.push(args);
 try{
  const safe=await fixture(t,{review:()=>{throw new Error('上游审查服务暂时不可用');}});
  let run=await safe.tick(await safe.start());run=await safe.tick(run);
  assert.equal(run.phase,'awaiting_decision');assert.equal(run.reason,'执行异常：上游审查服务暂时不可用');
  assert.ok(logged.some(args=>args[0]==='[team-autonomy] advance/tick 异常'&&args[1]===run.id&&args[2] instanceof Error&&args[2].message==='上游审查服务暂时不可用'));
  logged.length=0;
  const unsafe=await fixture(t,{review:()=>{throw new Error('读取 C:\\Users\\demo\\secret.txt 失败');}});
  run=await unsafe.tick(await unsafe.start());run=await unsafe.tick(run);
  assert.equal(run.phase,'awaiting_decision');assert.equal(run.reason,'执行、授权或证据检查异常，请核对现场');
  assert.doesNotMatch(run.reason,/Users|secret|C:/);
  assert.ok(logged.some(args=>args[0]==='[team-autonomy] advance/tick 异常'&&args[1]===run.id&&args[2] instanceof Error));
 }finally{console.error=original;}
});
test('审查人数前置预检：0/1 名或视角多于审查者时不派发审查并给出可操作原因',async t=>{
 const {fixture}=mocks;
 for(const [reviewers,roles,expected] of [
  [[],['correctness','tests'],/独立审查者不足.*仅有 0 名可用的 claude\/pi 已授权成员.*至少 3 名成员/],
  [[{lens:'correctness',id:'r1',employeeId:'r1'}],['correctness','tests'],/独立审查者不足.*仅有 1 名/],
  [[{lens:'correctness',id:'r1',employeeId:'r1'},{lens:'tests',id:'r2',employeeId:'r2'}],['correctness','tests','security'],/审查视角（3 项）多于可用审查者（2 名）/],
 ]){
  let calls=0;
  const f=await fixture(t,{reviewers:()=>reviewers,review:async()=>{calls++;return [];}});
  let r=await f.start({roles});r=await f.tick(r);r=await f.tick(r);
  assert.equal(r.phase,'awaiting_decision');assert.match(r.reason,expected);
  assert.equal(calls,0);assert.equal(r.counts.calls,1);
  assert.doesNotMatch(r.reason,/审查超时/);
 }
});
test('审查报告原因区分：空报告、指纹失效、裁决理由保留且不被超时文案覆盖',async t=>{
 const {fixture,reviewDelivery}=mocks;
 {
  const f=await fixture(t,{review:async()=>[]});
  let r=await f.start();r=await f.tick(r);r=await f.tick(r);
  assert.equal(r.phase,'awaiting_decision');
  assert.match(r.reason,/审查未返回有效报告（已派发 2 名审查者但未获有效响应，可能超时或执行器异常）/);
 }
 {
  const f=await fixture(t,{review:async(e,p,d,s)=>(await reviewDelivery(e,p,d,s)).map(report=>({...report,evidenceFingerprint:'stale'}))});
  let r=await f.start();r=await f.tick(r);r=await f.tick(r);
  assert.equal(r.phase,'awaiting_decision');assert.match(r.reason,/审查期间交付证据已变化，旧审查报告已作废/);
 }
 {
  const f=await fixture(t,{adjudicate:()=>({kind:'arbitrate',reason:'同一位置存在保留与删除的冲突',findings:[{severity:'P0',path:'a.ts'},{severity:'P2',path:'b.ts'}]})});
  let r=await f.start();r=await f.tick(r);r=await f.tick(r);
  assert.equal(r.phase,'awaiting_decision');
  assert.match(r.reason,/同一位置存在保留与删除的冲突/);assert.match(r.reason,/未解决 P0\/P1 共 1 项/);
  assert.doesNotMatch(r.reason,/审查超时/);
 }
});
test('2 名审查者 + 2 视角与 3 名审查者 + 3 视角在 approve 时都进入待交付',async t=>{
 const {fixture}=mocks;
 for(const roles of [['correctness','tests'],['correctness','tests','security']]){
  const f=await fixture(t);
  let r=await f.start({roles,acceptance:['一']});for(let i=0;i<6;i++)r=await f.tick(r);
  assert.equal(r.phase,'awaiting_delivery',JSON.stringify([roles,r.phase,r.reason]));
  assert.ok(r.steps.every(s=>s.passed));
 }
});
test('向导预提示：审查人数/视角不足与重新规划重置分工都有明确提示',async()=>{
 const {reviewerSelectionWarning,previewNotices,regeneratedPlanNotice,reviewerRuleHint}=await import('../dist/web/team-autonomy-wizard.js');
 assert.match(reviewerRuleHint,/至少勾选 3 名成员/);
 assert.match(reviewerSelectionWarning(1,2),/当前已勾选 1 名执行器（建议 1 名作者 \+ 2 名审查者共至少 3 名）/);
 assert.match(reviewerSelectionWarning(2,2),/当前已勾选 2 名执行器/);
 assert.match(reviewerSelectionWarning(3,3),/审查视角（3 项）多于可用审查者（2 名）/);
 assert.equal(reviewerSelectionWarning(3,2),'');
 assert.deepEqual(previewNotices(undefined,'',3,2),[]);
 assert.deepEqual(previewNotices(undefined,'未开启验收',1,2),['未开启验收',reviewerSelectionWarning(1,2)]);
 assert.deepEqual(previewNotices({id:'r'},'',3,2),[regeneratedPlanNotice]);
});
test('手动改派理由同步为「用户手动指定」',async()=>{
 const {manualAssigneeReasons}=await import('../dist/web/team-plan-preview.js');
 assert.deepEqual(manualAssigneeReasons('乙',['甲 · 开发，岗位匹配（开发）']),['用户手动指定为「乙」（原推荐：甲 · 开发，岗位匹配（开发））']);
 assert.deepEqual(manualAssigneeReasons('乙',[]),['用户手动指定为「乙」']);
});
test('启动预览：审查请求展示实际选出的审查者，无审查者给说明性目标，接力展示接手者，预算按主单位与分显示',async()=>{
 const {createLaunchPreview}=await import('../src/execution/launch-preview.mjs');
 const {mkdtempSync,rmSync}=await import('node:fs');const {tmpdir}=await import('node:os');const {join}=await import('node:path');
 const dir=mkdtempSync(join(tmpdir(),'apix-team-preview-'));
 try{
  const agents=[
   {id:'runtime:pi',name:'Pi 作者',runtime:'pi',authorized:true,available:true,backend:'cli'},
   {id:'runtime:claude',name:'Claude 审',runtime:'claude',authorized:true,available:true,backend:'cli'},
   {id:'runtime:claude2',name:'Claude 审二',runtime:'claude',authorized:true,available:true,backend:'cli'},
  ];
  const modelOf=id=>id==='runtime:pi'?'m-author':id==='runtime:claude'?'m-a':'m-b';
  const make=(run)=>({row:(sql,...args)=>sql.includes('team_runs')?{body:JSON.stringify(run)}:sql.includes('FROM employees')?{name:agents.find(a=>a.id===args[0])?.name,runtime:agents.find(a=>a.id===args[0])?.runtime,enabled:1,deleted_at:null}:sql.includes('FROM projects')?{path:dir}:undefined,rows:()=>[]});
  const deps={brake:{assertOpen(){},state:()=>({revision:0})},dataDir:dir,permissions:{get:()=>({mode:'full_access'}),decision:()=>'allow'},executorPolicy:{list:()=>agents.map(a=>({...a})),describe:()=>({authorized:true,available:true,backend:'cli'})},settings:()=>({backend:'cli'}),commandFor:()=>['pi'],acpProviders:{get:()=>undefined},profile:id=>({model:modelOf(id)}),provider:id=>({model:modelOf(id)}),flowContext:()=>null,assistantModel:()=>undefined};
  const run={id:'run1',projectId:'p',fingerprint:'fp',revision:2,phase:'awaiting_decision',current:'1',scope:{employeeIds:['runtime:pi','runtime:claude','runtime:claude2'],roles:['correctness','tests'],budget:{currency:'CNY',capMinor:500,maxCalls:20}},steps:[{id:'1',employeeId:'runtime:pi',passed:false,taskId:'t1'}]};
  const preview=createLaunchPreview(make(run),deps);
  assert.deepEqual(preview('/api/team-runs/run1/decide',{action:'review'}).targets.map(t=>t.agent),['runtime:claude','runtime:claude2']);
  const confirm=preview('/api/team-runs/run1/confirm',{});
  assert.deepEqual(confirm.targets.map(t=>t.agent),['runtime:pi','runtime:claude','runtime:claude2']);
  assert.match(confirm.targets[0].cost,/上限 ¥5\.00（500 分） · 最多 20 次/);
  assert.deepEqual(preview('/api/team-runs/run1/decide',{action:'relay',employeeId:'runtime:claude'}).targets.map(t=>t.agent),['runtime:claude']);
  const solo={...run,scope:{...run.scope,employeeIds:['runtime:pi']}};
  const blocked=createLaunchPreview(make(solo),deps)('/api/team-runs/run1/decide',{action:'review'}).targets;
  assert.equal(blocked.length,1);assert.equal(blocked[0].name,'独立审查者不足');assert.match(blocked[0].cost,/独立审查者不足/);
  const pair={...run,scope:{...run.scope,employeeIds:['runtime:pi','runtime:claude']}};
  const one=createLaunchPreview(make(pair),deps)('/api/team-runs/run1/decide',{action:'review'}).targets;
  assert.equal(one.length,1);assert.equal(one[0].name,'独立审查者不足');assert.match(one[0].cost,/少于 2 名独立审查者/);
  const {formatBudgetMinor}=await import('../src/execution/launch-preview.mjs');
  assert.equal(formatBudgetMinor(500,'CNY'),'¥5.00（500 分）');
  assert.equal(formatBudgetMinor(250,'USD'),'2.50 USD（250 USD 最小单位）');
 }finally{rmSync(dir,{recursive:true,force:true});}
});
test('控制台：审查者名称与分级发现直接可见，时间线不裸显英文事件类型，计数带上限分母',async()=>{
 const {consoleView}=await import('../dist/web/team-autonomy-console.js');
 const run={id:'run1',projectId:'p',phase:'awaiting_decision',revision:4,stopRevision:0,createdAt:0,updatedAt:0,fingerprint:'fp',warnings:[],mode:'local_rules',modelCost:false,reason:'存在未解决的审查意见',
  counts:{calls:3,repairs:1,relays:0,recoveries:1},
  scope:{projectId:'p',goal:'实现购物车',acceptance:['ok'],employeeIds:['runtime:pi','runtime:claude'],roles:['correctness','tests'],autoRelay:false,unknownCostAccepted:true,budget:{currency:'CNY',capMinor:null,maxCalls:20,maxRepairs:1,maxRecoveries:3,maxRelays:2,deadlineAt:null}},
  steps:[{id:'1',title:'实现',employeeId:'runtime:pi',dependsOn:[],reason:'',taskId:'t1'},{id:'2',title:'验证',employeeId:'runtime:claude',dependsOn:['1'],reason:''}],current:'1'};
 const findings=[{severity:'P1',path:'src/a.ts',line:12,evidence:'空指针未处理',recommendation:'增加空值判断'},{severity:'P3',path:'src/b.ts',evidence:'命名可读性',recommendation:'重命名变量'}];
 const report={goal:'实现购物车',criteria:[],history:[],files:['src/a.ts'],checks:[],costMinor:null,currency:'CNY',elapsedMs:2000,risks:[],notice:'尚未合并，等待你检查与决定',
  reviews:[{taskId:'t1',fingerprint:'fp',checks:[],files:['src/a.ts'],result:{action:'arbitrate',reason:'同一位置存在保留与删除的冲突'},reports:[{reviewerId:'runtime:claude',lens:'correctness',model:'claude-x',verdict:'changes_requested',findings}]},
   {taskId:'t1',fingerprint:'fp',checks:[],files:[],result:{action:'repair',reason:'测试未通过，未进入交叉审查：node test（退出码 1）'},reports:[]}],
  events:[{type:'dispatch',at:0,phase:'running',note:''},{type:'check-start',at:0,phase:'reviewing',note:''},{type:'complete',at:0,phase:'reviewing',note:''}]};
 const html=consoleView(run,report,{'runtime:claude':'Claude 审','runtime:pi':'Pi 作者'});
 assert.match(html,/调用 3 \/ 20 · 返工 1 \/ 1 · 恢复 1 \/ 3 · 接力 0 \/ 2/);
 assert.match(html,/交叉审查结果/);
 assert.match(html,/审查者 Claude 审（runtime:claude） · 模型 claude-x · 视角 correctness · 结论 需修改 · 发现 P0 0 \/ P1 1 \/ P2 0 项/);
 assert.match(html,/P1 严重 · src\/a\.ts:12 · 证据：空指针未处理 · 建议：增加空值判断/);
 assert.match(html,/P3 建议 · src\/b\.ts · 证据：命名可读性 · 建议：重命名变量/);
 assert.match(html,/本轮为测试检查未通过，未产生交叉审查发现/);
 assert.match(html,/→ <span title="runtime:pi">Pi 作者<\/span>/);
 assert.match(html,/派发任务/);assert.match(html,/执行后检查/);assert.match(html,/阶段推进/);
 assert.doesNotMatch(html,/· dispatch|· check-start|· complete/);
 // XSS：发现内容全部转义
 const xss=consoleView(run,{...report,reviews:[{...report.reviews[0],reports:[{...report.reviews[0].reports[0],findings:[{severity:'P1',path:'<img src=x>',evidence:'<script>alert(1)</script>',recommendation:'">'}]}]}]});
 assert.doesNotMatch(xss,/<script>|<img src=x>/);
 assert.match(xss,/&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
});
test('人主动接力：无故障证据时可生成人工确认交接并派工，原任务未确认结束一律拒绝',async t=>{
 const {fixture}=mocks;
 const blockedRelay=async()=>{throw Object.assign(new Error('接力未就绪'),{teamReason:'没有可靠的可接力故障证据'});};
 {
  const f=await fixture(t,{state:'completed',repair:true,keepFailing:true,prepareRelay:blockedRelay});
  let r=await f.start({budget:{maxRepairs:0}});r=await f.tick(r);r=await f.tick(r);
  assert.equal(r.phase,'awaiting_decision');assert.match(r.reason,/测试未通过，未进入交叉审查/);
  const target='runtime:codex';
  const preview=await f.o.previewRelay(r.id,target);
  assert.match(preview.confirmReason,/由你主动发起接力（非自动故障触发）/);
  assert.match(preview.draft,/购物车小计/);assert.match(preview.draft,/node check（退出码 1）/);assert.match(preview.draft,/cart\.ts/);
  assert.match(preview.mandatory,/接力授权边界/);
  assert.match(preview.relayApproval,/^[a-f0-9]{64}$/);
  r=await f.send(r,'decide',{action:'relay',employeeId:target,relayApproval:preview.relayApproval});
  assert.equal(r.phase,'recovering');
  r=await f.tick(r);
  const bound=f.r.get(r.id);
  assert.equal(bound.phase,'running');assert.equal(bound.steps[0].employeeId,target);assert.equal(bound.counts.relays,1);
  assert.notEqual(bound.steps[0].taskId,'t0');
  assert.equal(f.launches.at(-1).kind,'relay');assert.equal(f.launches.at(-1).employeeId,target);
 }
 {
  const f=await fixture(t,{state:'completed',settled:false});
  let r=await f.start();r=await f.tick(r);r=await f.tick(r);
  assert.equal(r.phase,'awaiting_decision');
  await assert.rejects(f.o.previewRelay(r.id,'runtime:codex'),/原运行尚未确认结束/);
  await assert.rejects(f.send(r,'decide',{action:'relay',employeeId:'runtime:codex',relayApproval:'a'.repeat(64)}),/原运行尚未确认结束/);
 }
});
test('人主动选原负责人重新尝试：清旧绑定重派一次并计恢复计数',async t=>{
 const {fixture}=mocks;
 const blockedRelay=async()=>{throw Object.assign(new Error('接力未就绪'),{teamReason:'没有可靠的可接力故障证据'});};
 const f=await fixture(t,{state:'completed',repair:true,keepFailing:true,prepareRelay:blockedRelay});
 let r=await f.start({budget:{maxRepairs:0}});r=await f.tick(r);r=await f.tick(r);
 assert.equal(r.phase,'awaiting_decision');
 const author=r.steps[0].employeeId;
 const preview=await f.o.previewRelay(r.id,author);
 assert.match(preview.confirmReason,/重新派给当前负责人再试一次/);
 r=await f.send(r,'decide',{action:'relay',employeeId:author,relayApproval:preview.relayApproval});
 assert.equal(r.phase,'recovering');
 r=await f.tick(r);
 const bound=f.r.get(r.id);
 assert.equal(bound.phase,'running');assert.equal(bound.steps[0].employeeId,author);assert.equal(bound.counts.recoveries,1);assert.equal(bound.counts.relays,0);
 assert.deepEqual(f.launches.map(a=>a.kind),['dispatch','retry']);
 assert.notEqual(bound.steps[0].taskId,'t0');
 assert.ok(f.r.events(r.id).some(e=>/用户指定原负责人重新尝试/.test(e.note)));
});
test('取消启动确认是可识别的取消而非红色报错；接力候选包含当前负责人',async()=>{
 const {LaunchCancelledError}=await import('../dist/web/launch-controls.js');
 const error=new LaunchCancelledError();
 assert.equal(error.message,'已取消启动');assert.equal(error.launchCancelled,true);assert.ok(error instanceof Error);
 const {consoleView}=await import('../dist/web/team-autonomy-console.js');
 const run={id:'r',projectId:'p',phase:'awaiting_decision',revision:2,stopRevision:0,createdAt:0,updatedAt:0,fingerprint:'f',warnings:[],mode:'local_rules',modelCost:false,reason:'待决定',counts:{calls:1,repairs:0,relays:0,recoveries:0},scope:{projectId:'p',goal:'g',acceptance:['a'],employeeIds:['runtime:pi','runtime:claude'],roles:['correctness','tests'],autoRelay:false,unknownCostAccepted:true,budget:{currency:'CNY',capMinor:null,maxCalls:20,maxRepairs:1,maxRecoveries:3,maxRelays:2,deadlineAt:null}},steps:[{id:'1',title:'t',employeeId:'runtime:pi',dependsOn:[],reason:'',taskId:'t1'}],current:'1'};
 const html=consoleView(run,{goal:'g',criteria:[],history:[],files:[],checks:[],reviews:[],events:[],costMinor:null,currency:'CNY',elapsedMs:0,risks:[],notice:''},{'runtime:pi':'Pi 作者','runtime:claude':'Claude 审'});
 assert.match(html,/<option value="runtime:pi" selected>Pi 作者（当前负责人）<\/option>/);
 assert.match(html,/<option value="runtime:claude"[^>]*>Claude 审<\/option>/);
});
test('自主团队预览：默认分工不把审查步骤派给 pi/claude 审查员，手动改派仍保留',async t=>{
 const members=[
  {id:'runtime:codex',name:'作者-实现',runtime:'codex'},
  {id:'runtime:pi',name:'审查-安全视角',runtime:'pi'},
  {id:'runtime:claude',name:'审查-正确性',runtime:'claude'},
 ];
 const steps=[
  {id:'work-1',title:'实现',role:'开发',prompt:'实现',acceptance:['验收'],dependsOn:[],employeeId:'runtime:codex',reasons:['作者'],reason:'作者'},
  {id:'verify',title:'验证',role:'测试',prompt:'验证',acceptance:['验收'],dependsOn:['work-1'],employeeId:'runtime:pi',reasons:['审查员'],reason:'审查员'},
  {id:'finish',title:'交付检查',role:'审查',prompt:'检查',acceptance:['验收'],dependsOn:['verify'],employeeId:'runtime:claude',reasons:['审查员'],reason:'审查员'},
 ];
 const f=await fixture(t);
 f.ports.plan.createTeamPlan=async()=>({mode:'local_rules',warnings:[],members,steps:structuredClone(steps)});
 const plan=await f.o.preview('p',{...scope,employeeIds:members.map(m=>m.id)});
 for(const step of plan.steps)assert.equal(step.employeeId,'runtime:codex');
 for(const step of plan.steps.filter(s=>s.id!=='work-1')){assert.deepEqual(step.reasons,['默认由开发负责人执行，独立审查员留给交叉审查']);assert.equal(step.reason,'默认由开发负责人执行，独立审查员留给交叉审查');}
 assert.deepEqual(plan.steps.find(s=>s.id==='work-1').reasons,['作者']);
 const created=f.o.create('p',plan);
 const revised=await f.send(created,'reassign',{stepId:'finish',employeeId:'runtime:claude'});
 assert.equal(revised.steps.find(s=>s.id==='finish').employeeId,'runtime:claude');
 assert.equal(revised.steps.find(s=>s.id==='verify').employeeId,'runtime:codex');
 // 圈选里全是 claude/pi 时保持原分配，不改写。
 f.ports.plan.createTeamPlan=async()=>({mode:'local_rules',warnings:[],members:members.slice(1),steps:structuredClone(steps.map(s=>({...s,employeeId:s.id==='work-1'?'runtime:pi':s.employeeId})))});
 const allReviewers=await f.o.preview('p',{...scope,employeeIds:['runtime:pi','runtime:claude']});
 assert.equal(allReviewers.steps.find(s=>s.id==='verify').employeeId,'runtime:pi');
 assert.equal(allReviewers.steps.find(s=>s.id==='finish').employeeId,'runtime:claude');
});
test('运行时级限流暂停：排队任务显示恢复指引且不刷事件，恢复后清空原因',async t=>{
 const f=await restartFixture(t,{taskStates:['queued'],runtimePause:'429 供应商限流保护'});
 let r=await f.start();r=await f.tick(r);r=await f.tick(r);
 assert.equal(r.phase,'running');assert.equal(r.steps[0].taskId,'t0');
 assert.match(r.reason,/执行器运行时 pi 已被限流安全暂停/);assert.match(r.reason,/已检查额度，恢复新启动/);
 const count=type=>f.row("SELECT COUNT(*) n FROM team_events WHERE run_id=? AND json_extract(body,'$.type')=?",r.id,type).n;
 assert.equal(count('runtime-pause-wait'),1);
 for(let i=0;i<3;i++)r=await f.tick(r);
 assert.equal(r.phase,'running');assert.equal(count('runtime-pause-wait'),1);
 f.db.prepare("UPDATE runtime_pauses SET paused=0 WHERE project_id='p' AND runtime='pi'").run();
 r=await f.tick(r);assert.equal(r.reason,'');assert.equal(count('runtime-resume'),1);
 r=await f.tick(r);assert.equal(r.reason,'');assert.equal(count('runtime-resume'),1);
});
test('运行时恢复后任务已直接完成：下一次 tick 仍清空旧暂停原因并继续审查',async t=>{
 const f=await restartFixture(t,{taskStates:['queued'],runtimePause:'429 供应商限流保护'});
 let r=await f.start();r=await f.tick(r);r=await f.tick(r);
 assert.equal(r.phase,'running');assert.match(r.reason,/已检查额度，恢复新启动/);
 // 模拟用户恢复运行时后队列任务自动跑完：解除暂停前状态已是 completed，下一次 tick 不会进入活动状态分支。
 f.db.prepare("UPDATE runtime_pauses SET paused=0 WHERE project_id='p' AND runtime='pi'").run();
 f.db.prepare("UPDATE tasks SET status='completed' WHERE id='t0'").run();
 f.db.prepare("INSERT INTO runs(id,task_id,status,exit_code,ended_at,runtime) VALUES('t0','t0','completed',0,?,'pi')").run(new Date().toISOString());
 r=await f.tick(r);
 assert.equal(r.reason,'');assert.equal(r.steps[0].passed,true);
 const count=type=>f.row("SELECT COUNT(*) n FROM team_events WHERE run_id=? AND json_extract(body,'$.type')=?",r.id,type).n;
 assert.equal(count('runtime-resume'),1);
 r=await f.tick(r);assert.equal(r.phase,'awaiting_delivery');assert.equal(r.reason,'');
 assert.equal(count('runtime-resume'),1);
});
test('运行时暂停仍在时不误清空暂停原因',async t=>{
 const f=await restartFixture(t,{taskStates:['queued'],runtimePause:'429 供应商限流保护'});
 let r=await f.start();r=await f.tick(r);r=await f.tick(r);
 const paused=r.reason;
 for(let i=0;i<2;i++){r=await f.tick(r);assert.equal(r.reason,paused);}
 const count=f.row("SELECT COUNT(*) n FROM team_events WHERE run_id=? AND json_extract(body,'$.type')='runtime-resume'",r.id).n;
 assert.equal(count,0);
});
test('控制台：时间线员工 UUID 显示姓名',async()=>{
 const {consoleView}=await import('../dist/web/team-autonomy-console.js');
 const uuid='11111111-1111-4111-8111-111111111111';
 const run={id:'r',projectId:'p',phase:'running',revision:2,stopRevision:0,createdAt:0,updatedAt:0,fingerprint:'f',warnings:[],mode:'local_rules',modelCost:false,
  reason:'任务正在执行，你可以随时请求停止本轮运行。',counts:{calls:1,repairs:0,relays:0,recoveries:0},
  scope:{projectId:'p',goal:'g',acceptance:['a'],employeeIds:[uuid],roles:['correctness','tests'],autoRelay:false,unknownCostAccepted:true,budget:{currency:'CNY',capMinor:null,maxCalls:20,maxRepairs:1,maxRecoveries:3,maxRelays:2,deadlineAt:null}},
  steps:[{id:'1',title:'t',employeeId:uuid,dependsOn:[],reason:'',taskId:'t1'}],current:'1'};
 const report={goal:'g',criteria:[],history:[],files:[],checks:[],reviews:[],events:[{type:'relay',at:0,phase:'running',note:'交叉审查 · '+uuid}],costMinor:null,currency:'CNY',elapsedMs:0,risks:[],notice:''};
 const html=consoleView(run,report,{[uuid]:'审查-安全视角'});
 const timeline=html.slice(html.lastIndexOf('<ol>'));
 assert.match(timeline,/交叉审查 · 审查-安全视角/);assert.ok(!timeline.includes(uuid));
});
test('控制台：运行时暂停给出直达设置按钮',async()=>{
 const {consoleView}=await import('../dist/web/team-autonomy-console.js');
 const uuid='11111111-1111-4111-8111-111111111111';
 const run={id:'r',projectId:'p',phase:'running',revision:2,stopRevision:0,createdAt:0,updatedAt:0,fingerprint:'f',warnings:[],mode:'local_rules',modelCost:false,
  reason:'执行器运行时 codex 已被限流安全暂停，当前任务在排队等待、不会自动启动。请点击「前往恢复运行时」到设置页点「已检查额度，恢复新启动」，恢复后队列会自动继续执行。',counts:{calls:1,repairs:0,relays:0,recoveries:0},
  scope:{projectId:'p',goal:'g',acceptance:['a'],employeeIds:[uuid],roles:['correctness','tests'],autoRelay:false,unknownCostAccepted:true,budget:{currency:'CNY',capMinor:null,maxCalls:20,maxRepairs:1,maxRecoveries:3,maxRelays:2,deadlineAt:null}},
  steps:[{id:'1',title:'t',employeeId:uuid,dependsOn:[],reason:'',taskId:'t1'}],current:'1'};
 const report={goal:'g',criteria:[],history:[],files:[],checks:[],reviews:[],events:[],costMinor:null,currency:'CNY',elapsedMs:0,risks:[],notice:''};
 assert.match(consoleView(run,report),/data-action="runtime-settings">前往恢复运行时<\/button>/);
 assert.doesNotMatch(consoleView({...run,reason:'任务正在执行，你可以随时请求停止本轮运行。'},report),/data-action="runtime-settings"/);
});
