import test from 'node:test';
import {syncBuiltinESMExports} from 'node:module';
import childProcess,{execFileSync} from 'node:child_process';
import assert from 'node:assert/strict';
import {createTaskRecoveryActions} from '../src/coordination/task-recovery-actions.mjs';
import {mkdtempSync, mkdirSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createProjectGit} from '../src/projects/project-git.mjs';
import {redactRelayText} from '../dist/src/coordination/team-relay/handoff.js';
import {mandatoryRelayContext,relayPreview} from '../src/coordination/task-relay.mjs';
import {classifySignal} from '../dist/src/coordination/team-relay/signals.js';
import {recommendRelay,prepareRelay} from '../dist/src/coordination/team-relay/service.js';
import {createTeamRelayRoutes} from '../dist/src/coordination/team-relay/routes.js';
import {startDeliveryFixture} from './delivery-fixture.mjs';
import {seedRelay} from './task-relay-fixture.mjs';
import {fetch} from './local-fetch.mjs';

const request = {projectId:'p',taskId:'t',exclusionEmployeeIds:['excluded']};
function fixture() {
  const state = {projectId:'p',taskId:'t',employeeId:'source',status:'failed',canDirectRetry:true,managedActive:false,
    conflicts:[],definitelyExited:true,latestRun:{id:'run',status:'failed',exitCode:1,endedAt:'2026-12-29'}};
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
  assert.equal((await recommendRelay({...request,signal:'stalled'},deps)).kind,'manual_required');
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
  evidence.error='';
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
  const app=await startDeliveryFixture({startupMs:60000,requestMs:30000,setup:project=>execFileSync('git',['init','-q'],{cwd:project})});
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
  assert.notEqual(body.fingerprint,old.fingerprint);
  const replay={...body,fingerprint:old.fingerprint};
  const rejected=await send(replay,(await launch(replay)).fingerprint);
  assert.equal(rejected.status,409);
  assert.equal((await rejected.json()).code,'RELAY_STALE');
  const signature=(await launch(body)).fingerprint;
  const created=await send(body,signature);
  assert.equal(created.status,200);
  assert.equal((await created.json()).status,'awaiting_approval');
  assert.ok((await state()).supersedingTaskId);
  assert.equal((await send(body,signature)).status,409);
});

const secrets = [
  'MY_SECRET_TOKEN=demoToken','CUSTOM_KEY=demoKey','PRIVATE_SECRET=demoSecret','FOO=demoEnv',
  '密码：demoPwd','口令:demoPass','密钥 demoKey','令牌：demoToken','凭据 demoCred',
  'C:\\Users\\demoUser\\.ssh\\id_ed25519','/home/demoUser/.ssh/id_rsa','/home/demoUser/.aws/credentials',
  '/home/demoUser/.config/gcloud/auth.db','/home/demoUser/.kube/config','/home/demoUser/.npmrc','/home/demoUser/.netrc',
  'Bearer demoBearer','Cookie: demoCookie','password=demoPwd','sk-demoFixtureOnly',
];
const sensitive=/demo(?:User|Pwd|Pass|Cred|Key|Token|Secret|Env|Bearer|Cookie|FixtureOnly)/i;

function recoveryFixture(gitStatus=async()=>({isRepo:false,reason:'not_repo'})) {
  const task={id:'t',employee_id:'source',project_id:'p',status:'failed',conversation_id:'chat',prompt:'继续任务',runtime:'pi'};
  const created=[], recovered=[];
  const actions=createTaskRecoveryActions({
    row(sql){
      if(sql.includes('FROM tasks t')) return task;
      if(sql.includes('FROM runs')) return {id:'run',status:'failed',exit_code:1,ended_at:'2026-12-29'};
      if(sql.includes('FROM employees')) return {id:'target',name:'目标',enabled:1,runtime:'pi'};
      if(sql.includes('FROM coordination_plan_briefs')) return {session_id:'s'};
    },rows:()=>[],isManagedActive:()=>false,gitStatus,
    inspectTaskDelivery:async()=>({recoveryFingerprint:'stable'}),
    permissions:{get:()=>({mode:'full_access'}),decision:()=> 'allow'},
    recoverTask:async(...args)=>{recovered.push(args);},
    relayContext:async()=>task.mandatory ?? '',createTask:input=>{created.push(input);return {taskId:'new'};},
    now:()=>'',db:{prepare:()=>({run(){}})},changeBus:{emit(){}},
  });
  const input={teamRelay:true,employeeId:'target',executorVersion:0,action:'relay-preview'};
  return {task,created,recovered,actions,preview:()=>actions.perform('t',input),
    send:(fingerprint,draft)=>actions.perform('t',{...input,action:'relay',authorized:true,draft,fingerprint})};
}

test('结构包、预览和用户编辑后落库均清洗凭据，并按实际命中计数',async()=>{
  const h=recoveryFixture();
  h.task.prompt=secrets.join('\n');
  const p=await h.preview();
  assert.equal(sensitive.test(JSON.stringify(p)),false);
  assert.equal(p.redactionCount,secrets.length);
  assert.equal(p.draft.split('[凭据路径已隐藏]').length-1,7);
  await h.send(p.fingerprint,'继续任务\n'+secrets.join('\n'));
  assert.equal(h.created.length,1);
  assert.equal(sensitive.test(h.created[0].prompt),false);
  assert.match(h.created[0].prompt,/继续任务/);
  const {deps,evidence}=fixture();
  evidence.completed='密码：demoPwd';evidence.remaining='口令 demoPass';
  const plan=await prepareRelay(request,deps);
  assert.equal(plan.redactionCount,5);
  assert.equal(sensitive.test(JSON.stringify(plan)),false);
});

test('结构包文件、测试、冲突及指令均脱敏，仅主动接力指纹绑定版本',()=>{
  const source={task:{id:'t',prompt:'继续'},state:{conflicts:['密码：demoPwd']},target:{id:'e'},
    delivery:{inspection:{files:['/home/demoUser/.netrc']}},requirements:{acceptance:'CUSTOM_ENV=demoEnv'},
    instruction:'口令 demoPass',mandatory:''};
  const preview=(structured,executorVersion)=>relayPreview({...source,structured,executorVersion});
  const first=preview(true,1);
  assert.equal(sensitive.test(JSON.stringify(first)),false);
  assert.equal(first.redactionCount,4);
  assert.notEqual(first.fingerprint,preview(true,2).fingerprint);
  assert.equal(preview(false,1).fingerprint,preview(false,2).fingerprint);
});

test('强制约束含敏感值时预览和提交一致拒绝',async()=>{
  const h=recoveryFixture();h.task.plan_id='plan';
  const good=await h.preview();
  for(const value of secrets){
    h.task.mandatory=value;
    await assert.rejects(h.preview(),{code:'RELAY_SENSITIVE_CONTEXT'});
    await assert.rejects(h.send(good.fingerprint,'继续'),{code:'RELAY_SENSITIVE_CONTEXT'});
  }
  assert.equal(h.created.length,0);
});

test('混合 429 与尚未结算的运行不能免确认，纯 429 对照可自动',async()=>{
  const {deps,evidence,state}=fixture();
  for(const error of ['tool_loop HTTP 429','test_failure HTTP 429','HTTP 429: billing limit exceeded','HTTP 429 额度不足','余额不足 HTTP 429','HTTP 429 quota exceeded','HTTP 429 insufficient_quota','HTTP 429 HTTP 503']){
    evidence.error=error;
    assert.equal((await prepareRelay(request,deps)).kind,'manual_required',error);
  }
  evidence.error='HTTP 429';
  for(const extra of [{signal:'tool_loop'},{failedTestCommands:['unit']},{signal:'test_failure'}]){
    assert.equal((await prepareRelay(request,{...deps,readEvidence:()=>({...evidence,...extra})})).kind,'manual_required');
    assert.equal((await prepareRelay({...request,...extra},deps)).kind,'manual_required');
  }
  assert.equal((await prepareRelay(request,deps)).requiresConfirmation,false);
  state.latestRun.endedAt=null;
  assert.equal((await prepareRelay(request,deps)).kind,'manual_required');
  evidence.health='stalled';
  assert.equal((await prepareRelay(request,deps)).kind,'manual_required');
});

test('硬预算缺少支出不能推定可用，显式余量与上限取更小值',async()=>{
  const {deps,policy}=fixture();
  for(const [capMinor,spentMinor,remainingBudget,expected] of [
    [1,undefined,undefined,'manual_required'],[-1,0,10,'manual_required'],[Infinity,0,10,'manual_required'],
    [10,7,undefined,'not_recommended'],[10,7,9,'not_recommended'],[10,0,3,'not_recommended'],
    [1,undefined,10,'not_recommended'],[10,6,undefined,'relay'],[10,undefined,4,'relay'],
  ]){
    Object.assign(policy,{capMinor,spentMinor,remainingBudget});
    const result=await recommendRelay(request,deps);
    assert.equal(result.kind,expected);
    if(expected==='relay') assert.equal(result.requiresConfirmation,false);
  }
});

test('Git 读取失败、空结果、截断及上级仓库不可交接，明确非仓库可预览',async()=>{
  let status={isRepo:false,reason:'not_repo'};
  const h=recoveryFixture(async()=>{if(status instanceof Error)throw status;return status;});
  const good=await h.preview();
  for(status of [new Error('git'),null,{isRepo:true,truncated:true,conflicts:[]},{isRepo:false,reason:'parent_repo'}]){
    await assert.rejects(h.preview(),{code:'RELAY_GIT_UNVERIFIED'});
    await assert.rejects(h.send(good.fingerprint,'继续'),{code:'RELAY_GIT_UNVERIFIED'});
  }
  assert.equal(h.created.length,0);
});

const positive = [
  '{"密码":"FakePass12345"}','{"密码"："FakePass12345"}',"'口令': 'Fake Pass 123'",'“令牌”：“Fake Pass 123”',
  '‘凭据’：‘Fake Pass 123’','＂密钥＂：＂Fake Pass 123＂','密码：FakePass123', '密码 "Fake Pass 123"',
  '私钥在C:\\Users\\FakeAlice\\.ssh\\id_ed25519','C:\\Users\\Fake John Doe\\.ssh\\id_rsa',
  '私钥在D:\\Users\\Fake John Doe\\.aws\\credentials','CUSTOM_KEY=FakePass123','AUTH_VALUE=FakePass123',
  'MY_PWD=FakePass123','custom_credential=FakePass123','pass_value=FakePass123','SECRET_TOKEN=FakePass123',
  '密码："虚构中文值"','＇密码＇：＇Fake Pass 123＇','/home/FakeUser/.config/gcloud/credentials.db',
];
const negative = [
  '请检查密码字段，勿记录实际值。','保留密码字段的校验逻辑','请核查密码字段是否为空','重置密码后请重新登录',
  '不得将密码写入日志','请确认 密码 字段不回显','请实现密码：长度校验','请核对 API key 的权限',
  '保持原有行为，补齐测试','执行 npm test -- --workers=2','foo=bar','密码：不为空',
  '密码：字段类型','口令：格式要求','令牌：是否非空','凭据：规则','密钥：校验','密码 password',
  '请对密码做长度检查','只修改测试文件','运行 npm test','保留所有现有改动','不要写入生产环境','执行 --reporter=dot',
];
const contextFor=constraints=>mandatoryRelayContext({requirements:{scope:'本地测试',constraints},policy:'allow',instructions:[]});
const leak=/Fake|John Doe|虚构中文值|id_ed25519|id_rsa|\.aws|\.ssh|gcloud/i;

test('正例矩阵和组合输入经实际预览、编辑与 createTask 所有参数均无残留',async()=>{
  const h=recoveryFixture();
  const {deps}=fixture();
  const wired={...deps,getState:h.actions.getState,perform:h.actions.perform,executorPolicy:{...deps.executorPolicy,
    list:()=>[{id:'target',name:'目标',version:0,available:true,authorized:true}]}};
  for(const [i,text] of [...positive,positive.join('\n')].entries()){
    const masked=redactRelayText(text);
    assert.equal(masked.count,i===positive.length?positive.length:1,'replacement '+i);
    assert.equal(leak.test(masked.text),false,'mask '+i);
    if (text.includes('\\Users\\') && i < positive.length) {
      assert.equal(masked.text,(text.startsWith('私钥在')?'私钥在':'')+'[凭据路径已隐藏]');
    }
    h.task.prompt=text;
    h.task.plan_id='plan';
    h.task.mandatory=contextFor('只修改本地文件');
    const plan=await prepareRelay(request,wired);
    assert.equal(plan.kind,'relay');
    assert.equal(leak.test(JSON.stringify(plan)),false,'preview '+i);
    await h.send(plan.fingerprint,plan.draft+'\n'+text);
    assert.equal(h.recovered.length,i+1);
    assert.equal(leak.test(JSON.stringify(h.recovered[i])),false,'recoverTask '+i);
    h.task.plan_id=null;
    const direct=await prepareRelay(request,wired);
    assert.equal(direct.kind,'relay');
    await h.send(direct.fingerprint,direct.draft+'\n'+text);
    assert.equal(h.created.length,i+1);
    assert.equal(leak.test(JSON.stringify(h.created[i])),false,'createTask '+i);
    h.task.plan_id='plan';
    try {h.task.mandatory=contextFor(text);} catch(error) {
      assert.match(error.message,/强制约束含敏感内容/);
      h.task.mandatory=text;
    }
    assert.equal((await prepareRelay(request,wired)).kind,'manual_required');
    await assert.rejects(h.send(plan.fingerprint,'继续'),{code:'RELAY_SENSITIVE_CONTEXT'});
  }
});

test('正常约束矩阵逐字保留，命令行参数和中文说明可预览',async()=>{
  const h=recoveryFixture();h.task.plan_id='plan';
  const {deps}=fixture();
  for(const [i,text] of negative.entries()){
    assert.deepEqual(redactRelayText(text),{text,count:0},'normal '+i);
    h.task.prompt=text;
    h.task.mandatory=contextFor(text);
    const plan=await prepareRelay(request,{...deps,perform:()=>h.preview()});
    assert.equal(plan.kind,'relay');
    assert.equal(plan.mandatory,h.task.mandatory);
    assert.ok(plan.draft.includes(text));
  }
});

test('认证与权限失败优先于限流和连续供应方错误，版本号不触发拒绝',async()=>{
  const {deps,evidence}=fixture();
  for(const error of ['HTTP 429 authentication failed','provider error HTTP 401','provider error HTTP 403',
    'provider error permission_denied','HTTP 503 HTTP 401','HTTP 429 invalid api key','HTTP 429 unauthorized',
    'provider error forbidden','provider error access denied','HTTP 429 auth_failed']){
    evidence.error=error;evidence.previousError=error;
    const result=await prepareRelay(request,deps);
    assert.equal(result.kind,'manual_required',error);
    assert.equal(result.requiresConfirmation,true);
  }
  evidence.error='provider error v1.401.2';evidence.previousError='provider error v403';
  assert.equal((await prepareRelay(request,deps)).requiresConfirmation,false);
  evidence.previousError='provider error HTTP 401';
  assert.equal((await prepareRelay(request,deps)).kind,'manual_required');
});

test('真实项目 Git 探测区分失败与明确非仓库，普通接口保持原格式',async t=>{
  const root=mkdtempSync(join(tmpdir(),'relay-probe-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const path=join(root,'project'),dataDir=join(root,'data');mkdirSync(path);mkdirSync(dataDir);
  const config={project:()=>({path}),permissions:{get:()=>({mode:'full_access'})},dataDir};
  let fault;
  const original=childProcess.execFile;
  const fake=t.mock.method(childProcess,'execFile',(file,args,options,done)=>{
    assert.equal(file,'git');assert.ok(args.includes('rev-parse'));
    if(fault==='real') return original(file,args,{...options,env:{...options.env,GIT_CEILING_DIRECTORIES:root,LC_ALL:'C'}},done);
    queueMicrotask(()=>done(fault ? Object.assign(new Error('fixture'),fault) : null,'',fault?.stderr ?? ''));
    return {};
  });
  syncBuiltinESMExports();
  t.after(()=>{fake.mock.restore();syncBuiltinESMExports();});
  const git=createProjectGit(config);
  const h=recoveryFixture(id=>git.getStatus(id));
  const stderr='fatal: not a git repository (or any of the parent directories): .git';
  fault={code:128,stderr};
  const good=await h.preview();
  const ordinary=JSON.stringify(await git.getStatus('p'));
  for(fault of [{code:'ETIMEDOUT'},{code:'ENOENT'},{code:1,stderr},{code:128,stderr:'fatal: access denied'},null]){
    const status=await git.getStatus('p');
    assert.equal(status.reason,'not_repo');
    assert.equal(JSON.stringify(status),ordinary);
    assert.equal(status.probeFailed,true);
    await assert.rejects(h.preview(),{code:'RELAY_GIT_UNVERIFIED'});
    await assert.rejects(h.send(good.fingerprint,'继续'),{code:'RELAY_GIT_UNVERIFIED'});
  }
  assert.equal(h.created.length,0);
  fault='real';
  const status=await git.getStatus('p');
  assert.equal(status.reason,'not_repo');assert.ok(!status.probeFailed);
  assert.ok((await h.preview()).fingerprint);
});
