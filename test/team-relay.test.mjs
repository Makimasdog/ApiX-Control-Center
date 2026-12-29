import test from 'node:test';
import assert from 'node:assert/strict';
import {relayPreview} from '../src/coordination/task-relay.mjs';
import {classifySignal} from '../dist/src/coordination/team-relay/signals.js';
import {recommendRelay,prepareRelay} from '../dist/src/coordination/team-relay/service.js';
import {createTeamRelayRoutes} from '../dist/src/coordination/team-relay/routes.js';
import {startDeliveryFixture} from './delivery-fixture.mjs';
import {seedRelay} from './task-relay-fixture.mjs';
import {fetch} from './local-fetch.mjs';

const request = {projectId:'p',taskId:'t',exclusionEmployeeIds:['excluded']};
function fixture() {
  const state = {projectId:'p',taskId:'t',employeeId:'source',status:'failed',canDirectRetry:true,managedActive:false,
    conflicts:[],definitelyExited:true,latestRun:{id:'run',status:'failed',exitCode:1}};
  const policy = {autoRelay:true,relays:0,maxRelays:2,confirmedEmployeeIds:['target'],remainingBudget:10};
  const cost = {newPayment:false,estimate:4};
  const evidence = {runId:'run',attempts:2,error:'HTTP 429 token=fixtureSecret',completed:'已查配置',remaining:'补测',policy,costs:{target:cost}};
  const agents = ['source','excluded','revoked','changed','offline','denied','target'].map(id=>({id,name:id,version:2,available:id!=='offline',authorized:id!=='revoked'}));
  const deps = {getState:()=>state,readEvidence:()=>evidence,executorPolicy:{list:()=>agents,assertEmployee:(p,id)=>{
    assert.equal(p,'p'); if (id === 'changed') throw new Error('changed');
  }},permissions:{decision:(_,id)=>id==='denied'?'deny':'allow'},perform:async(id,input)=>{
    assert.equal(input.action,'relay-preview');
    return relayPreview({task:{id,prompt:'修复任务\nCUSTOM_ENV=fixtureSecret',result:'Bearer fixtureSecret'},state,target:{id:input.employeeId},
      delivery:{recoveryFingerprint:'base'},git:{isRepo:true,changes:[{path:'a.ts'}]},checks:{tests:[{id:'unit',exitCode:1}]},
      requirements:{},mandatory:'',structured:input.teamRelay});
  }};
  return {deps,state,policy,cost,evidence,agents};
}

test('运行证据分类，配额优先于 429，连续错误必须有相邻证据',()=>{
  const {state,evidence} = fixture();
  for (const [error,previousError,expected] of [
    ['HTTP 429','','rate_limit'],['429 insufficient_quota','','quota_exceeded'],['额度已耗尽','','quota_exceeded'],
    ['provider error','model timeout','provider_error_repeated'],['provider error','','other'],
    ['AssertionError','测试失败','test_failure_repeated'],['普通失败 429 行','','other'],['编译失败','','other'],
  ]) assert.equal(classifySignal(state.latestRun,{...evidence,error,previousError}),expected);
  assert.equal(classifySignal(state.latestRun,{...evidence,health:'agent.unresponsive'}),'stalled');
  assert.equal(classifySignal(state.latestRun,{...evidence,runId:'old'}),'other');
  assert.equal(classifySignal({...state.latestRun,exitCode:0},evidence),'other');
});

test('只推荐当前授权且未排除的其他执行器，返回真实预览摘要并脱敏',async()=>{
  const {deps,agents} = fixture();
  const result = await prepareRelay(request,deps);
  assert.equal(result.kind,'relay');
  assert.deepEqual(result.candidates.map(c=>c.employeeId),['target']);
  assert.equal(result.requiresConfirmation,false);
  assert.match(result.fingerprint,/^[a-f0-9]{64}$/);
  assert.doesNotMatch(JSON.stringify(result),/fixtureSecret/);
  assert.deepEqual(result.handoffSummary.files,['a.ts']);
  assert.match(result.handoffSummary.tests,/unit/);
  assert.match(result.handoffSummary.evidence,/429/);
  assert.match(result.draft,/补测/);
  assert.equal((await prepareRelay({...request,employeeId:'revoked'},deps)).kind,'not_recommended');
  const preview = deps.perform;
  deps.perform=()=>assert.fail('评估不能执行预览或启动子进程');
  assert.equal((await recommendRelay(request,deps)).kind,'relay');
  deps.perform = (...args)=>{agents.at(-1).version++; return preview(...args);};
  assert.equal((await prepareRelay(request,deps)).kind,'not_recommended');
  agents.at(-1).authorized = false;
  assert.equal((await prepareRelay(request,deps)).kind,'not_recommended');
});

test('排序优先免逐次审批的白名单，切换备选必须重新评估费用',async()=>{
  const {deps,agents,evidence}=fixture();
  agents.push({id:'another',name:'备选',version:0,authorized:true,available:true});
  deps.permissions.decision=(_,id)=>id==='another'?'ask':id==='denied'?'deny':'allow';
  const result = await recommendRelay(request,deps);
  assert.deepEqual(result.candidates.map(c=>c.employeeId),['target','another']);
  assert.equal((await prepareRelay({...request,employeeId:'another'},deps)).kind,'manual_required');
  evidence.costs.another={estimate:0,newPayment:false};
  const alt=await prepareRelay({...request,employeeId:'another',maxSuggestions:1},deps);
  assert.equal(alt.requiresConfirmation,true);
  assert.deepEqual(alt.candidates.map(c=>c.employeeId),['another']);
});

test('原运行未结束、Git 冲突、已接续或伪造信号均不触发预览',async()=>{
  for (const change of [{status:'running'},{status:'unknown'},{status:'stopping'},{managedActive:true},{definitelyExited:false},
    {conflicts:['a']},{supersedingTaskId:'next'},{latestRun:{id:'run',status:'running'}}]) {
    const {state,deps} = fixture(); Object.assign(state,change);
    let calls=0; deps.perform=()=>{calls++;};
    assert.notEqual((await recommendRelay(request,deps)).kind,'relay');
    assert.equal(calls,0);
  }
  const {evidence,deps}=fixture(); evidence.error='普通失败';
  assert.equal((await recommendRelay({...request,signal:'rate_limit'},deps)).kind,'not_recommended');
});

test('自动接力须满足确认名单、费用、权限与次数，硬预算未知转人工',async()=>{
  for (const [settings,price,kind] of [
    [{autoRelay:false},{},'relay'],[{confirmedEmployeeIds:[]},{},'relay'],[{}, {newPayment:true},'relay'],
    [{remainingBudget:undefined},{estimate:null},'relay'],[{}, {estimate:null},'manual_required'],
    [{relays:2},{},'not_recommended'],[{}, {estimate:11},'not_recommended'],
  ]) {
    const {deps,policy,cost} = fixture(); Object.assign(policy,settings); Object.assign(cost,price);
    const result = await recommendRelay(request,deps);
    assert.equal(result.kind,kind);
    if (kind === 'relay') assert.equal(result.requiresConfirmation,true);
  }
  const {deps,evidence} = fixture();
  deps.permissions.decision=()=> 'ask';
  assert.equal((await recommendRelay(request,deps)).requiresConfirmation,true);
  evidence.error='quota exceeded';
  assert.equal((await recommendRelay(request,deps)).kind,'manual_required');
  evidence.health='stalled';
  assert.equal((await recommendRelay(request,deps)).requiresConfirmation,true);
});

test('两个 POST 声明强制 owner 和归属校验，不接受客户端策略',async()=>{
  const {deps,policy}=fixture(); policy.autoRelay=false;
  const routes=createTeamRelayRoutes(deps);
  assert.equal(routes.length,2);
  for(const [i,route] of routes.entries()) {
    assert.equal(route.method,'POST'); assert.equal(route.strictOwner,true);
    const path=i?'/api/tasks/t/team-relay/preview':'/api/projects/p/team-relay/evaluate';
    const m=path.match(route.pattern);
    const result=await route.handler({m,body:{...request,autoRelay:true}});
    assert.equal(result.requiresConfirmation,true);
    assert.equal('fingerprint' in result,Boolean(i));
    assert.throws(()=>route.handler({m,body:{...request,maxSuggestions:-1}}),{statusCode:400});
    await assert.rejects(route.handler({m,body:i?{projectId:'other'}:{taskId:'other'}}),{statusCode:403});
  }
});

test('真实恢复入口拒绝预览后撤权和重授权的旧版本，重新预览后仅接续一次',async t=>{
  const app=await startDeliveryFixture({startupMs:60000,requestMs:30000});
  t.after(()=>app.close());
  const employeeId=await seedRelay(app);
  const base='/api/projects/'+app.projectId;
  const path='/api/tasks/relay-source/recovery-action';
  const state=()=>app.request('/api/tasks/relay-source/recovery-state');
  const {identity,version}=(await app.request(base+'/workflow')).executors.find(e=>e.id===employeeId);
  const preview=async executorVersion=>{
    const input={teamRelay:true,employeeId,executorVersion};
    const {draft,fingerprint,packet}=await app.request(path,{...input,action:'relay-preview'});
    assert.match(packet.originalGoal,/修复加法/);
    assert.doesNotMatch(JSON.stringify(packet),/fixtureValue/);
    return {...input,action:'relay',authorized:true,draft,fingerprint};
  };
  const launch=body=>app.request('/api/execution-control/preview',{path,body});
  const send=(body,fingerprint)=>fetch(app.origin+path,{method:'POST',headers:{'Content-Type':'application/json','X-ApiX-Launch':fingerprint},body:JSON.stringify(body)});
  const old=await preview(version);
  const before=await launch(old);
  const revoke=await app.request(base+'/executors',{id:employeeId,identity,version,authorized:false});
  assert.equal((await send(old,before.fingerprint)).status,409);
  const restored=await app.request(base+'/executors',{id:employeeId,identity,version:revoke.version,authorized:true});
  assert.equal((await send(old,(await launch(old)).fingerprint)).status,409);
  assert.equal((await state()).supersedingTaskId,null);
  const body=await preview(restored.version);
  const signature=(await launch(body)).fingerprint;
  const created=await send(body,signature);
  assert.equal(created.status,200);
  assert.equal((await created.json()).status,'awaiting_approval');
  assert.ok((await state()).supersedingTaskId);
  assert.equal((await send(body,signature)).status,409);
});
