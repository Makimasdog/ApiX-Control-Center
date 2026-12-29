import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {execFileSync,spawnSync} from 'node:child_process';
import {mkdirSync,mkdtempSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {openDatabase} from '../src/infrastructure/database.mjs';
import {loadDefaultPorts} from '../src/coordination/team/default-ports.mjs';
import {registerTeamAutonomy} from '../src/coordination/team/register.mjs';
import {createGlobalStop} from '../src/execution/global-stop.mjs';
import {createTaskRecoveryActions} from '../src/coordination/task-recovery-actions.mjs';
import {createProjectGit} from '../src/projects/project-git.mjs';
import {createTeamExecution} from '../src/coordination/team/execution-adapter.mjs';
import {deliveryReport} from '../dist/src/coordination/team/delivery-report.js';

const now=()=>new Date().toISOString();
const input={
  goal:'实现购物车小计',acceptance:['数量为零时返回零','正数相乘正确'],
  employeeIds:['runtime:pi','runtime:codex'],roles:['correctness','tests'],budget:{},unknownCostAccepted:true,
};

function git(cwd,...args){
  return execFileSync('git',args,{cwd,encoding:'utf8',env:{...process.env,GIT_CONFIG_NOSYSTEM:'1'}}).trim();
}
function sampleProject(root){
  const path=join(root,'project');
  mkdirSync(join(path,'src'),{recursive:true});
  mkdirSync(join(path,'test'),{recursive:true});
  writeFileSync(join(path,'README.md'),'# 样例\n');
  writeFileSync(join(path,'src','calc.mjs'),'export function add(a,b){return a+b;}\n');
  writeFileSync(join(path,'test','sample.test.mjs'),"import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport {add} from '../src/calc.mjs';\ntest('add',()=>assert.equal(add(2,3),5));\n");
  git(path,'init','-q');
  git(path,'add','--','README.md','src/calc.mjs','test/sample.test.mjs');
  git(path,'-c','user.name=Fixture','-c','user.email=fixture@example.invalid','-c','commit.gpgSign=false','commit','-qm','initial');
  return path;
}

async function harness(t,{outcomes}={}){
  const root=mkdtempSync(join(tmpdir(),'apix-real-ports-'));
  const projectPath=sampleProject(root),dataDir=join(root,'data');
  mkdirSync(dataDir);
  const {db,row,rows}=openDatabase(dataDir);
  db.exec('ALTER TABLE scheduling_attempts ADD COLUMN observed_model TEXT');
  const seededAt=now();
  db.prepare('INSERT INTO projects(id,name,path,description,created_at) VALUES(?,?,?,?,?)').run('p','样例项目',projectPath,'',seededAt);
  db.prepare('INSERT INTO conversations(id,project_id,title,created_at,updated_at) VALUES(?,?,?,?,?)').run('chat','p','样例对话',seededAt,seededAt);
  const projectGit=createProjectGit({project:id=>({path:projectPath}),permissions:{get:()=>({mode:'full_access'})},dataDir});
  let gitStatus=async()=>({isRepo:false,reason:'not_repo',error:'当前项目不是 Git 仓库'});
  const globalStop=createGlobalStop({db,row,rows,now},{recordTask(){},pauseTeams(){},pump(){}});
  const permissions={get:()=>({mode:'full_access'}),decision:()=> 'allow'};
  const agentList=[
    {id:'runtime:codex',name:'Codex 助手',runtime:'codex',role:'开发',authorized:true,available:true,backend:'cli',version:0},
    {id:'runtime:pi',name:'Pi 作者',runtime:'pi',role:'开发',authorized:true,available:true,backend:'cli',version:0},
  ];
  for(const agent of agentList)db.prepare('INSERT INTO employees(id,name,runtime,role,department,enabled,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?)')
    .run(agent.id,agent.name,agent.runtime,agent.role,'',1,seededAt,seededAt);
  const executorPolicy={
    list:()=>agentList.map(a=>({...a})),
    assertEmployee(projectId,id){if(!agentList.some(a=>a.id===id))throw new Error('员工不可用');},
    assertAllowed(){},describe:()=>({authorized:true,available:true,backend:'cli'}),
  };
  const scheduling={
    roleProfile:()=>({tags:['开发']}),profile:id=>({model:'author-model',accountId:'a'}),
    taskSpec:()=>({}),candidates:()=>agentList.map(a=>({employeeId:a.id,currency:'CNY',estimateMinor:1,forecastCurrency:'CNY',forecastMinor:1})),
    accounts:()=>[{id:'a',type:'subscription'}],
  };
  const redact=v=>v;
  const taskRecoveryActions=createTaskRecoveryActions({
    db,row,rows,now,permissions,isManagedActive:()=>false,
    runtimeController:{details:()=>({})},createTask(){throw new Error('测试不直接创建直聊任务');},recoverTask(){throw new Error('测试不走旧恢复');},
    inspectTaskDelivery:async()=>({recoveryFingerprint:'current',latestRun:null,inspection:{truncated:false,conflicts:[]}}),
    decisionGates:{resolve(){},clearFailures(){}},changeBus:{emit(){}},recordTask(){},appendMessageEvent(){},scheduleDependents(){},pumpTasks(){},
    scheduling:{settle(){}},gitStatus:id=>gitStatus(id),
  });
  const deps={db,row,rows,now,globalStop,permissions,executorPolicy,scheduling,redact,taskRecoveryActions,projectGit};
  const loaded=await loadDefaultPorts(deps);
  const launches=[],reviewCalls=[];
  let launchNo=0;
  const scriptedExecution={
    authorize:()=> 'v1',
    status(taskId,projectId){
      const task=row('SELECT status,result FROM tasks WHERE id=? AND project_id=?',taskId,projectId);
      if(!task)throw Object.assign(new Error('任务不属于本项目'),{statusCode:409});
      const run=row('SELECT * FROM runs WHERE task_id=? ORDER BY rowid DESC LIMIT 1',taskId);
      const failedTestCommands=rows("SELECT payload FROM events WHERE run_id=? AND kind='check.result'",run?.id??'').map(e=>JSON.parse(String(e.payload))).filter(e=>e.exitCode!==0).map(e=>e.command);
      return {state:run&&["starting","running","stopping","unknown"].includes(run.status)?run.status:task.status,message:task.result,settled:!!run?.ended_at,failedTestCommands,runId:run?.id,exitCode:run?.exit_code??undefined};
    },
    async execute(run,step,action,bind){
      const index=launchNo++,id='rt'+index,runId='rr'+index,at=now();
      launches.push({id,stepId:step.id,kind:action.kind,employeeId:action.employeeId,relay:action.relay,action});
      const outcome=outcomes?.(index,run,step,action)??{status:'completed'};
      db.prepare('INSERT INTO tasks(id,project_id,runtime,prompt,status,result,created_at,updated_at,employee_id,conversation_id) VALUES(?,?,?,?,?,?,?,?,?,?)')
        .run(id,run.projectId,'pi',action.instruction||step.title,outcome.status,outcome.message??'',at,at,action.employeeId,'chat');
      db.prepare('INSERT INTO runs(id,task_id,runtime,status,status_source,pid,started_at,ended_at,exit_code,stop_requested_at) VALUES(?,?,?,?,?,?,?,?,?,?)')
        .run(runId,id,'pi',outcome.status,'exit',null,at,at,outcome.status==='completed'?0:1,null);
      if(outcome.status==='completed'){
        writeFileSync(join(projectPath,'src','calc.mjs'),`export function add(a,b){return a+b;}\nexport const step_${index} = true;\n`);
        writeFileSync(join(projectPath,'src',`note-${index}.txt`),`step ${step.id}\n`);
        const exitCode=outcome.failCheck?1:0;
        if(!outcome.failCheck){
          const check=spawnSync(process.execPath,['--test','test/sample.test.mjs'],{cwd:projectPath,encoding:'utf8'});
          assert.equal(check.status,0,check.stderr||check.stdout);
        }
        db.prepare('INSERT INTO events(run_id,source,kind,payload,created_at) VALUES(?,?,?,?,?)')
          .run(runId,'apix','check.result',JSON.stringify({command:'node --test test/sample.test.mjs',exitCode}),at);
      }else{
        db.prepare('INSERT INTO events(run_id,source,kind,payload,created_at) VALUES(?,?,?,?,?)')
          .run(runId,'runtime','error',JSON.stringify({message:outcome.message}),at);
      }
      bind(id);
    },
    cancel(){db.exec("UPDATE tasks SET status='cancelled' WHERE status IN ('queued','awaiting_approval')");},
    reviewers(run,author){
      return run.scope.roles.slice(0,2).map((lens,i)=>({id:'reviewer:'+lens,label:'审查者 '+i,lens,employeeId:'reviewer:'+i,model:'review-model-'+i}));
    },
    reviewer(run){
      return async ({reviewer,prompt,tools,evidenceFingerprint},signal)=>{
        signal.throwIfAborted();
        assert.equal(tools.length,0);assert.ok(evidenceFingerprint);assert.ok(prompt.includes('JSON'));
        reviewCalls.push({reviewerId:reviewer.id,employeeId:reviewer.employeeId,lens:reviewer.lens,model:reviewer.model});
        return JSON.stringify({verdict:'approve',summary:'证据与检查通过',findings:[]});
      };
    },
    async freeze(run,step){
      const status=await projectGit.getStatus(run.projectId);
      assert.ok(status.isRepo&&!status.truncated&&!status.conflicts.length,'真实 Git 证据不完整');
      const files=[],parts=[];
      for(const [scope,list] of [['staged',status.staged],['unstaged',status.changes],['untracked',status.untracked]]){
        for(const {path} of list){
          assert.doesNotMatch(path,/(^|\/)(\.env(?:\.|$)|id_rsa|.*\.(?:key|pem|pfx)$)/i);
          const result=await projectGit.getDiff(run.projectId,{path,scope});
          assert.ok(!result.binary&&!result.truncated,'差异需要人工检查');
          files.push(path);parts.push(result.diff);
        }
      }
      const checks=rows("SELECT payload FROM events WHERE run_id=(SELECT id FROM runs WHERE task_id=? ORDER BY rowid DESC LIMIT 1) AND kind='check.result'",step.taskId)
        .map(e=>JSON.parse(String(e.payload))).map(e=>({command:e.command,exitCode:e.exitCode}));
      const diff=parts.join('\n');
      return {runtime:'pi',model:'author-model',taskId:step.taskId,scope:structuredClone(run.scope),author:step.employeeId,files,checks,diff,
        fingerprint:createHash('sha256').update(JSON.stringify([status.head,files,parts,checks])).digest('hex')};
    },
  };
  const extra={...deps,execution:scriptedExecution,ports:loaded.ports,autonomy:{settings:()=>({version:1,enabled:false,checks:[]})}};
  let team=await registerTeamAutonomy(extra);
  t.after(()=>{try{db.close();}finally{rmSync(root,{recursive:true,force:true,maxRetries:10,retryDelay:100});}});
  const restart=async()=>{team=await registerTeamAutonomy(extra);return team;};
  const send=(run,type,payload={})=>team.orchestrator.advance(run.id,{type,revision:run.revision,fingerprint:run.fingerprint,...payload});
  const tick=run=>team.orchestrator.advance(run.id,{type:'tick'});
  return {
    root,projectPath,db,row,rows,globalStop,loaded,projectGit,scriptedExecution,launches,reviewCalls,
    get team(){return team;},get orchestrator(){return team.orchestrator;},get repository(){return team.repository;},
    restart,send,tick,setGitStatus(fn){gitStatus=fn;},
    async preview(){return team.orchestrator.preview('p',input);},
    async create(overrides={}){const plan=await team.orchestrator.preview('p',{...input,...overrides});return team.orchestrator.create('p',plan);},
  };
}

test('真实默认端口：本地规划、改派、并发确认、执行、交叉审查与交付报告闭环',async t=>{
  const h=await harness(t);
  assert.deepEqual(h.loaded.modules,{plan:true,relay:true,review:true,recovery:true});
  const plan=await h.preview();
  assert.equal(plan.mode,'local_rules');assert.equal(plan.modelCost,false);assert.ok(plan.steps.length>=2);
  for(const step of plan.steps)assert.match(step.id,/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/);
  const ids=new Set(plan.steps.map(s=>s.id));
  assert.ok(plan.steps.some(s=>s.dependsOn.length));
  for(const step of plan.steps)for(const dep of step.dependsOn)assert.ok(ids.has(dep));
  let run=h.orchestrator.create('p',plan);
  const changed=await h.send(run,'reassign',{stepId:'finish',employeeId:'runtime:pi'});
  assert.equal(changed.steps.find(s=>s.id==='finish').employeeId,'runtime:pi');
  assert.equal(h.loaded.ports.plan.validateTeamPlan(structuredClone(changed),changed.scope),true);
  const results=await Promise.allSettled([
    h.orchestrator.advance(changed.id,{type:'confirm',revision:changed.revision,fingerprint:changed.fingerprint}),
    h.orchestrator.advance(changed.id,{type:'confirm',revision:changed.revision,fingerprint:changed.fingerprint}),
  ]);
  assert.equal(results.filter(r=>r.status==='fulfilled').length,1);
  assert.equal(results.filter(r=>r.status==='rejected').length,1);
  const headBefore=git(h.projectPath,'rev-parse','HEAD');
  let current=await h.tick(h.repository.get(run.id));
  for(let i=0;i<24&&current.phase!=='awaiting_delivery';i++)current=await h.tick(current);
  assert.equal(current.phase,'awaiting_delivery',JSON.stringify(current));
  assert.ok(current.steps.every(s=>s.passed===true));
  assert.equal(h.reviewCalls.length,6);
  assert.equal(new Set(h.reviewCalls.map(c=>c.employeeId)).size,2);
  assert.equal(new Set(h.reviewCalls.map(c=>c.model)).size,2);
  for(const call of h.reviewCalls){assert.ok(call.employeeId!=='runtime:pi'&&call.employeeId!=='runtime:codex');assert.notEqual(call.model,'author-model');}
  const report=deliveryReport(h.repository,run.id);
  assert.ok(report.files.includes('src/calc.mjs'));assert.ok(report.files.some(f=>f.startsWith('src/note-')));
  assert.ok(report.checks.length>0);assert.ok(report.checks.every(c=>c.exitCode===0));
  assert.equal(report.costMinor,null);assert.match(report.notice,/尚未合并/);
  assert.ok(report.risks.some(r=>r.includes('费用未知')));
  assert.ok(report.history.length>=3);assert.ok(report.history.every(item=>item.status==='completed'));
  const route=h.team.routes.find(item=>item.method==='GET'&&item.pattern.test('/api/projects/p/team-runs'));
  const summaries=await route.handler({m:route.pattern.exec('/api/projects/p/team-runs'),query:new URLSearchParams(),body:{}});
  const summary=summaries.find(item=>item.id===run.id);
  assert.equal(summary.status,'awaiting_delivery');
  assert.ok(summary.steps.every(step=>step.status==='completed'));
  assert.equal(git(h.projectPath,'rev-parse','HEAD'),headBefore);
  assert.equal(git(h.projectPath,'rev-list','--count','HEAD'),'1');
  assert.notEqual(git(h.projectPath,'status','--porcelain'),'');
});

test('真实默认端口：纯 429 自动接力持久计数，混合认证错误不自动接力',async t=>{
  {
    const h=await harness(t,{outcomes:index=>index===0?{status:'failed',message:'HTTP 429'}:index===1?{status:'failed',message:'HTTP 429'}:{status:'completed'}});
    let run=await h.send(await h.create({autoRelay:true,budget:{maxRelays:1}}),'confirm');
    run=await h.tick(run);
    assert.equal(run.phase,'running');assert.equal(h.launches.length,1);
    run=await h.tick(run);
    assert.equal(run.phase,'recovering');assert.equal(run.counts.relays,0);
    assert.equal(h.row("SELECT COUNT(*) n FROM team_recovery_attempts WHERE status='planned'").n,0);
    assert.ok(h.row("SELECT COUNT(*) n FROM team_recovery_attempts WHERE status='cancelled'").n>=1);
    run=await h.tick(run);
    assert.deepEqual(h.launches.map(a=>a.kind),['dispatch','relay']);
    assert.equal(h.repository.get(run.id).counts.relays,1);
    assert.equal(h.launches[1].relay.employeeId,'runtime:pi');
    assert.equal(h.launches[1].relay.requiresConfirmation,false);
    run=await h.tick(run);
    assert.equal(run.phase,'recovering');assert.equal(h.repository.get(run.id).counts.relays,1);
    assert.equal(JSON.parse(h.row("SELECT body FROM team_actions WHERE status='planned'").body).kind,'retry');
    await delay(1150);
    run=await h.tick(run);
    assert.deepEqual(h.launches.map(a=>a.kind),['dispatch','relay','retry']);
    assert.equal(h.repository.get(run.id).counts.relays,1);
    assert.equal(h.launches.filter(a=>a.kind==='relay').length,1);
    assert.equal(h.row("SELECT COUNT(*) n FROM tasks").n,3);
  }
  {
    const h=await harness(t,{outcomes:index=>index===0?{status:'failed',message:'HTTP 401 unauthorized; HTTP 429 too many requests'}:{status:'completed'}});
    let run=await h.send(await h.create({autoRelay:true}),'confirm');
    run=await h.tick(run);
    assert.equal(run.phase,'running');assert.equal(h.launches.length,1);
    const taskId=run.steps[0].taskId,scope=JSON.stringify(['p',run.id,taskId]);
    const payload=JSON.stringify({incident:{category:'rate_limit'},decision:{kind:'retry',delayMs:1000,reason:'历史退避'}});
    for(let i=0;i<2;i++)h.db.prepare("INSERT INTO team_recovery_attempts(scope,scope_revision,stop_revision,status,scheduled_at,payload) VALUES(?,?,?,'executed',?,?)")
      .run(scope,run.revision,run.stopRevision,now(),payload);
    run=await h.tick(run);
    assert.equal(run.phase,'awaiting_decision');
    assert.equal(h.repository.get(run.id).counts.relays,0);
    assert.deepEqual(h.launches.map(a=>a.kind),['dispatch']);
    assert.equal(h.row("SELECT COUNT(*) n FROM team_recovery_attempts WHERE status='planned'").n,0);
  }
});

test('真实默认端口：不可枚举 probeFailed 经接力端口保持严格拒绝',async t=>{
  const h=await harness(t,{outcomes:()=>({status:'failed',message:'HTTP 429'})});
  let run=await h.send(await h.create(),'confirm');
  run=await h.tick(run);
  const step=run.steps.find(s=>s.taskId);
  const probe=Object.defineProperty({isRepo:false,reason:'not_repo',error:'当前项目不是 Git 仓库'},'probeFailed',{value:true,enumerable:false});
  assert.equal(Object.keys(probe).includes('probeFailed'),false);
  h.setGitStatus(async()=>probe);
  const source={projectId:'p',teamRunId:run.id,stepId:step.id,scope:structuredClone(run.scope),step:structuredClone(step),taskId:step.taskId,message:'HTTP 429'};
  const recommendation=await h.loaded.ports.relay.recommendRelay(source);
  assert.equal(recommendation.employeeId,'runtime:pi');
  await assert.rejects(h.loaded.ports.relay.prepareRelay({...source,employeeId:'runtime:pi'}),e=>/Git 状态读取失败/.test(e.teamReason??''));
});

test('真实默认端口：重启对账取消 planned，显式恢复不重复已完成步骤',async t=>{
  const h=await harness(t,{outcomes:index=>index===1?{status:'failed',message:'HTTP 429'}:{status:'completed'}});
  let run=await h.send(await h.create(),'confirm');
  run=await h.tick(run);
  run=await h.tick(run);
  assert.equal(run.phase,'running');assert.equal(run.steps[0].passed,true);
  run=await h.tick(run);
  assert.equal(h.launches.length,2);assert.equal(h.launches[1].kind,'dispatch');
  run=await h.tick(run);
  assert.equal(run.phase,'recovering');assert.equal(h.launches.length,2);
  const taskId=run.steps.find(s=>s.taskId&&!s.passed).taskId;
  assert.equal(h.row("SELECT COUNT(*) n FROM team_recovery_attempts WHERE status='planned'").n,1);
  await h.restart();
  run=h.repository.get(run.id);
  assert.equal(run.phase,'awaiting_decision');assert.equal(run.restartHold,true);
  assert.equal(run.steps[0].passed,true);assert.equal(run.steps.find(s=>s.taskId&&!s.passed).taskId,taskId);
  assert.equal(h.row("SELECT COUNT(*) n FROM team_recovery_attempts WHERE status='planned'").n,0);
  assert.equal(h.loaded.ports.recovery.service.claimDue(new Date(Date.now()+60000).toISOString(),{projectId:'p',teamRunId:run.id,taskId,scopeRevision:run.revision,originalRunSettled:true}),null);
  run=await h.tick(run);assert.equal(run.phase,'awaiting_decision');assert.equal(h.launches.length,2);
  run=await h.send(run,'resume');assert.equal(run.phase,'running');assert.equal(run.restartHold,false);
  assert.equal(run.steps[1].taskId,undefined);
  run=await h.tick(run);
  assert.equal(h.launches.length,3);
  assert.equal(h.launches[2].kind,'dispatch');assert.equal(h.launches[2].stepId,run.steps[1].id);
  assert.notEqual(h.launches[2].id,h.launches[1].id);
  for(let i=0;i<10&&run.phase!=='awaiting_delivery';i++)run=await h.tick(run);
  assert.equal(run.phase,'awaiting_delivery',JSON.stringify(run));
  assert.deepEqual(h.launches.map(a=>[a.stepId,a.kind]),[[run.steps[0].id,'dispatch'],[run.steps[1].id,'dispatch'],[run.steps[1].id,'dispatch'],[run.steps[2].id,'dispatch']]);
  assert.equal(h.launches.filter(a=>a.stepId===run.steps[0].id).length,1);
});

test('真实默认端口：restartHold 恢复区分 unknown 阻断与 cancelled 重派',async t=>{
  {
    const h=await harness(t,{outcomes:()=>({status:'unknown',message:'状态未知'})});
    let run=await h.send(await h.create(),'confirm');
    run=await h.tick(run);
    assert.equal(h.launches.length,1);
    await h.restart();
    run=h.repository.get(run.id);
    assert.equal(run.phase,'awaiting_decision');assert.equal(run.restartHold,true);
    const blocked=await h.send(run,'resume');
    assert.equal(blocked.phase,'awaiting_decision');assert.equal(blocked.restartHold,true);
    assert.match(blocked.reason,/原任务进程状态未知/);
    assert.equal(h.launches.length,1);
  }
  {
    const h=await harness(t,{outcomes:index=>index===0?{status:'queued'}:{status:'completed'}});
    let run=await h.send(await h.create(),'confirm');
    run=await h.tick(run);
    assert.equal(h.launches.length,1);
    await h.restart();
    run=h.repository.get(run.id);
    assert.equal(run.phase,'awaiting_decision');assert.equal(run.restartHold,true);
    assert.equal(h.row('SELECT status FROM tasks WHERE id=?',h.launches[0].id).status,'cancelled');
    run=await h.send(run,'resume');
    assert.equal(run.phase,'running');assert.equal(run.restartHold,false);
    assert.equal(run.steps[0].taskId,undefined);
    run=await h.tick(run);
    assert.equal(h.launches.length,2);assert.equal(h.launches[1].kind,'dispatch');assert.equal(h.launches[1].stepId,run.steps[0].id);
    assert.equal(h.row('SELECT status FROM tasks WHERE id=?',h.launches[0].id).status,'cancelled');
    assert.equal(h.row('SELECT status FROM tasks WHERE id=?',h.launches[1].id).status,'completed');
  }
});

test('真实默认端口：真实检查未通过前置进入有限返工或待决定，不调用审查模型',async t=>{
  {
    const h=await harness(t,{outcomes:index=>index===0?{status:'completed',failCheck:true}:{status:'completed'}});
    let run=await h.send(await h.create(),'confirm');
    run=await h.tick(run);
    assert.equal(h.launches.length,1);assert.equal(h.reviewCalls.length,0);
    run=await h.tick(run);
    assert.equal(run.phase,'repairing');assert.equal(run.counts.repairs,0);assert.equal(h.reviewCalls.length,0);
    const pending=JSON.parse(h.row("SELECT body FROM team_actions WHERE status='planned'").body);
    assert.equal(pending.kind,'repair');
    const review=h.row('SELECT body FROM team_reviews WHERE run_id=? ORDER BY rowid DESC LIMIT 1',run.id);
    assert.match(JSON.parse(review.body).result.reason,/测试未通过，未进入交叉审查：node --test test\/sample\.test\.mjs（退出码 1）/);
    run=await h.tick(run);
    assert.equal(run.phase,'running');assert.equal(run.counts.repairs,1);
    assert.deepEqual(h.launches.map(a=>a.kind),['dispatch','repair']);
    for(let i=0;i<10&&run.phase!=='awaiting_delivery';i++)run=await h.tick(run);
    assert.equal(run.phase,'awaiting_delivery',JSON.stringify(run));
    assert.equal(h.reviewCalls.length,6);
  }
  {
    const h=await harness(t,{outcomes:()=>({status:'completed',failCheck:true})});
    let run=await h.send(await h.create({budget:{maxRepairs:0}}),'confirm');
    run=await h.tick(run);
    run=await h.tick(run);
    assert.equal(run.phase,'awaiting_decision');
    assert.match(run.reason,/测试未通过，未进入交叉审查：node --test test\/sample\.test\.mjs（退出码 1）/);
    assert.match(run.reason,/返工次数已用完/);
    assert.equal(h.reviewCalls.length,0);assert.equal(h.launches.length,1);
  }
});

// 走真实 createTeamExecution 的接力编排夹具：仅任务创建/审批启动和（可选）接力 perform 用受控本地替身。
async function relayAdapterHarness(t,{relayService}={}){
  const root=mkdtempSync(join(tmpdir(),'apix-relay-adapter-'));
  const projectPath=sampleProject(root),dataDir=join(root,'data');
  mkdirSync(dataDir);
  const {db,row,rows}=openDatabase(dataDir);
  db.exec('ALTER TABLE scheduling_attempts ADD COLUMN observed_model TEXT');
  const seededAt=now();
  db.prepare('INSERT INTO projects(id,name,path,description,created_at) VALUES(?,?,?,?,?)').run('p','样例项目',projectPath,'',seededAt);
  db.prepare('INSERT INTO conversations(id,project_id,title,created_at,updated_at) VALUES(?,?,?,?,?)').run('chat','p','样例对话',seededAt,seededAt);
  const projectGit=createProjectGit({project:id=>({path:projectPath}),permissions:{get:()=>({mode:'full_access'})},dataDir});
  const globalStop=createGlobalStop({db,row,rows,now},{recordTask(){},pauseTeams(){},pump(){}});
  const permissions={get:()=>({mode:'full_access'}),decision:()=>'allow',grant(){}};
  const agentList=[
    {id:'runtime:codex',name:'Codex 助手',runtime:'codex',role:'开发',authorized:true,available:true,backend:'cli',version:0},
    {id:'runtime:pi',name:'Pi 作者',runtime:'pi',role:'开发',authorized:true,available:true,backend:'cli',version:0},
  ];
  for(const agent of agentList)db.prepare('INSERT INTO employees(id,name,runtime,role,department,enabled,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?)').run(agent.id,agent.name,agent.runtime,agent.role,'',1,seededAt,seededAt);
  const executorPolicy={list:()=>agentList.map(a=>({...a})),assertEmployee(){},assertAllowed(){},describe:()=>({authorized:true,available:true,backend:'cli'})};
  const scheduling={roleProfile:()=>({tags:['开发']}),profile:()=>({model:'author-model',accountId:'a'}),taskSpec:()=>({}),
    candidates:()=>agentList.map(a=>({employeeId:a.id,currency:'CNY',estimateMinor:1,forecastCurrency:'CNY',forecastMinor:1})),
    accounts:()=>[{id:'a',type:'subscription'}],settle(){}};
  const redact=v=>v;
  const decisionGates={resolve(){},clearFailures(){},open(){}};
  const recoveryDeps={db,row,rows,now,permissions,runtimeController:{details:()=>({})},isManagedActive:()=>false,
    recoverTask(){throw new Error('测试不走旧恢复');},
    inspectTaskDelivery:async()=>({recoveryFingerprint:'current',latestRun:null,inspection:{truncated:false,conflicts:[]}}),
    decisionGates,changeBus:{emit(){}},recordTask(){},appendMessageEvent(){},scheduleDependents(){},pumpTasks(){},scheduling,
    gitStatus:async()=>({isRepo:false,reason:'not_repo'})};
  const taskRecoveryActions=createTaskRecoveryActions({...recoveryDeps,createTask(){throw new Error('测试不直接创建直聊任务');}});
  const resolved=[],launched=[],stoppedRuns=[],outcomes=[];
  let seq=0;
  const taskService={
    createAgentSessionTurn(input,linkSource){
      const id='task-'+(++seq),approvalId='auto-ap-'+seq,conversationId='conv-'+seq;
      db.exec('BEGIN');
      try{
        db.prepare('INSERT INTO conversations(id,project_id,title,created_at,updated_at) VALUES(?,?,?,?,?)').run(conversationId,input.projectId,'团队任务',now(),now());
        db.prepare('INSERT INTO tasks(id,project_id,runtime,prompt,status,created_at,updated_at,employee_id,conversation_id) VALUES(?,?,?,?,?,?,?,?,?)').run(id,input.projectId,'pi',input.prompt,'awaiting_approval',now(),now(),input.agentId,conversationId);
        db.prepare('INSERT INTO approvals(id,task_id,action,status,created_at,resolved_at,target_path,prompt_hash) VALUES(?,?,?,?,?,?,?,?)').run(approvalId,id,'start-agent-session-turn','pending',now(),null,projectPath,'hash');
        linkSource?.(id);
        db.exec('COMMIT');
      }catch(error){db.exec('ROLLBACK');throw error;}
      return {taskId:id,approvalId,conversationId,status:'awaiting_approval'};
    },
    async resolveApproval(approvalId,approved){
      resolved.push([approvalId,approved]);
      const approval=row('SELECT * FROM approvals WHERE id=?',approvalId);
      if(!approval||approval.status!=='pending')throw new Error('审批已处理或不存在');
      db.prepare('UPDATE approvals SET status=?,resolved_at=? WHERE id=?').run(approved?'approved':'rejected',now(),approvalId);
      if(!approved)return null;
      const task=row('SELECT * FROM tasks WHERE id=?',approval.task_id);
      launched.push({taskId:task.id,employeeId:task.employee_id});
      const outcome=outcomes.shift()??{status:'completed'};
      const runId='run-'+task.id;
      db.prepare('UPDATE tasks SET status=?,result=? WHERE id=?').run(outcome.taskStatus??outcome.status,outcome.message??'',task.id);
      db.prepare('INSERT INTO runs(id,task_id,runtime,status,status_source,pid,started_at,ended_at,exit_code,stop_requested_at) VALUES(?,?,?,?,?,?,?,?,?,?)')
        .run(runId,task.id,'pi',outcome.status,'exit',null,now(),now(),outcome.status==='completed'?0:1,null);
      if(outcome.status==='failed')db.prepare('INSERT INTO events(run_id,source,kind,payload,created_at) VALUES(?,?,?,?,?)').run(runId,'runtime','error',JSON.stringify({message:outcome.message}),now());
      if(outcome.failCheck)db.prepare('INSERT INTO events(run_id,source,kind,payload,created_at) VALUES(?,?,?,?,?)').run(runId,'apix','check.result',JSON.stringify({command:'node test.cjs',exitCode:1}),now());
      return runId;
    },
    stopRun(runId){stoppedRuns.push(runId);},
  };
  const ctx={db,row,rows,now,projectPath};
  const relayServiceFactory=relayService?create=>relayService(create,ctx):create=>createTaskRecoveryActions({...recoveryDeps,createTask:create});
  const execution=createTeamExecution({db,row,rows,now,permissions,executorPolicy,launchPreview:{identity:(projectId,id)=>({id,version:0})},
    taskService,relayService:relayServiceFactory,projectGit,redact,recordTask(){},decisionGates,taskRecoveryActions,
    consultReviewer(){throw new Error('不应调用审查模型');},reviewModel:()=>undefined,autonomy:{settings:()=>({version:1,enabled:false,checks:[]})}});
  const deps={db,row,rows,now,globalStop,permissions,executorPolicy,scheduling,redact,taskRecoveryActions,projectGit};
  const loaded=await loadDefaultPorts(deps);
  const team=await registerTeamAutonomy({...deps,execution,ports:loaded.ports});
  t.after(()=>{try{db.close();}finally{rmSync(root,{recursive:true,force:true,maxRetries:10,retryDelay:100});}});
  const send=(run,type,payload={})=>team.orchestrator.advance(run.id,{type,revision:run.revision,fingerprint:run.fingerprint,...payload});
  const tick=run=>team.orchestrator.advance(run.id,{type:'tick'});
  return {
    db,row,rows,projectPath,execution,resolved,launched,stoppedRuns,outcomes,repository:team.repository,orchestrator:team.orchestrator,
    send,tick,
    async create(overrides={}){const plan=await team.orchestrator.preview('p',{...input,...overrides});return team.orchestrator.create('p',plan);},
  };
}

// 真实恢复策略下 rate_limit 默认先退避重试两次；写入已用尽的同故障历史，让下一步直接评估为接力。
function seedExhaustedRetries(h,run,taskId){
  const payload=JSON.stringify({incident:{category:'rate_limit',summary:'供应商限流',evidence:['命中 429 或限流提示'],retryable:true,severity:'medium'},decision:{kind:'retry',delayMs:1000,reason:'历史退避'}});
  for(let i=0;i<2;i++)h.db.prepare("INSERT INTO team_recovery_attempts(scope,scope_revision,stop_revision,status,scheduled_at,payload) VALUES(?,?,?,'executed',?,?)")
    .run(JSON.stringify(['p',run.id,taskId]),run.revision,run.stopRevision,now(),payload);
}

test('真实 createTeamExecution：编排层 relay 派工只绑定一次并覆盖新任务与暂停取消',async t=>{
  {
    const performCalls=[];
    const h=await relayAdapterHarness(t,{relayService:(_create,ctx)=>({async perform(taskId,input){
      performCalls.push([taskId,input]);
      const at=now();
      ctx.db.prepare('INSERT INTO conversations(id,project_id,title,created_at,updated_at) VALUES(?,?,?,?,?)').run('conv-relay','p','接力对话',at,at);
      ctx.db.prepare('INSERT INTO tasks(id,project_id,runtime,prompt,status,created_at,updated_at,employee_id,conversation_id) VALUES(?,?,?,?,?,?,?,?,?)').run('new-relay-task','p','pi',String(input.draft??'接力'),'awaiting_approval',at,at,String(input.employeeId),'conv-relay');
      ctx.db.prepare('INSERT INTO approvals(id,task_id,action,status,created_at,resolved_at,target_path,prompt_hash) VALUES(?,?,?,?,?,?,?,?)').run('relay-ap-1','new-relay-task','start-agent-session-turn','pending',at,null,ctx.projectPath,'hash');
      return {taskId:'new-relay-task',approvalId:'relay-ap-1'};
    }})});
    h.outcomes.push({status:'failed',message:'HTTP 429'});
    let run=await h.send(await h.create(),'confirm');
    run=await h.tick(run);
    assert.equal(run.phase,'running');assert.equal(run.steps[0].taskId,'task-1');
    const author=run.steps[0].employeeId;
    seedExhaustedRetries(h,run,'task-1');
    run=await h.tick(run);
    assert.equal(run.phase,'awaiting_decision');assert.equal(run.steps[0].taskId,'task-1');
    const target=run.scope.employeeIds.find(id=>id!==run.steps[0].employeeId);
    const {relayApproval}=await h.orchestrator.previewRelay(run.id,target);
    run=await h.send(run,'decide',{action:'relay',employeeId:target,relayApproval});
    assert.equal(run.phase,'recovering');
    run=await h.tick(run);
    assert.equal(performCalls.length,1);assert.equal(performCalls[0][0],'task-1');assert.equal(performCalls[0][1].action,'relay');assert.equal(performCalls[0][1].employeeId,target);
    assert.deepEqual(h.resolved,[['auto-ap-1',true],['relay-ap-1',true]]);
    assert.deepEqual(h.launched,[{taskId:'task-1',employeeId:author},{taskId:'new-relay-task',employeeId:target}]);
    const bound=h.repository.get(run.id);
    assert.equal(bound.phase,'running');assert.equal(bound.steps[0].taskId,'new-relay-task');assert.equal(bound.steps[0].employeeId,target);
    assert.equal(bound.counts.relays,1);assert.equal(bound.counts.calls,2);
    const action=h.row("SELECT status FROM team_actions WHERE run_id=? ORDER BY rowid DESC LIMIT 1",run.id);
    assert.equal(action.status,'done');
    const step=h.row('SELECT task_id,employee_id,kind FROM team_steps WHERE run_id=? AND task_id=?',run.id,'new-relay-task');
    assert.deepEqual({...step},{task_id:'new-relay-task',employee_id:target,kind:'relay'});
    // 下一次 tick 追踪的是新任务：完成但无测试证据，进入待决定请人工核对，而不是弹回旧失败任务。
    run=await h.tick(bound);
    assert.equal(run.phase,'awaiting_decision');assert.match(run.reason,/缺少测试证据/);
    // 取消覆盖新 task_id：把新任务放回待启动后暂停团队，team_steps 新绑定会被取消。
    h.db.prepare("UPDATE tasks SET status='awaiting_approval' WHERE id='new-relay-task'").run();
    h.execution.cancel(h.repository.get(run.id));
    assert.equal(h.row("SELECT status FROM tasks WHERE id='new-relay-task'").status,'cancelled');
    assert.equal(h.row("SELECT status FROM approvals WHERE id='relay-ap-1'").status,'revoked');
  }
  {
    const h=await relayAdapterHarness(t,{relayService:()=>({async perform(){return {approvalId:'relay-ap-1'};}})});
    h.outcomes.push({status:'failed',message:'HTTP 429'});
    let run=await h.send(await h.create(),'confirm');
    run=await h.tick(run);
    assert.equal(run.phase,'running');assert.equal(run.steps[0].taskId,'task-1');
    seedExhaustedRetries(h,run,'task-1');
    run=await h.tick(run);
    const target=run.scope.employeeIds.find(id=>id!==run.steps[0].employeeId);
    const {relayApproval}=await h.orchestrator.previewRelay(run.id,target);
    run=await h.send(run,'decide',{action:'relay',employeeId:target,relayApproval});
    run=await h.tick(run);
    assert.equal(run.phase,'awaiting_decision');assert.match(run.reason,/接力未返回新任务编号/);
    assert.deepEqual(h.resolved,[['auto-ap-1',true]]);
    assert.deepEqual(h.launched,[{taskId:'task-1',employeeId:run.steps[0].employeeId}]);
    assert.equal(h.repository.get(run.id).counts.relays,0);
    assert.equal(h.repository.get(run.id).steps[0].taskId,'task-1');
    assert.equal(h.row("SELECT status FROM team_actions WHERE run_id=? ORDER BY rowid DESC LIMIT 1",run.id).status,'cancelled');
  }
});

test('真实 createTeamExecution：真实恢复服务接力在建任务事务内绑定，不再重复绑定或超算',async t=>{
  const h=await relayAdapterHarness(t);
  h.outcomes.push({status:'failed',message:'HTTP 429'},{status:'completed'});
  let run=await h.send(await h.create(),'confirm');
  run=await h.tick(run);
  assert.equal(run.phase,'running');assert.equal(run.steps[0].taskId,'task-1');
  const author=run.steps[0].employeeId;
  seedExhaustedRetries(h,run,'task-1');
  run=await h.tick(run);
  assert.equal(run.phase,'awaiting_decision');assert.equal(run.steps[0].taskId,'task-1');
  const target=run.scope.employeeIds.find(id=>id!==run.steps[0].employeeId);
  const {relayApproval}=await h.orchestrator.previewRelay(run.id,target);
  run=await h.send(run,'decide',{action:'relay',employeeId:target,relayApproval});
  run=await h.tick(run);
  const bound=h.repository.get(run.id);
  assert.equal(bound.phase,'running');assert.equal(bound.steps[0].taskId,'task-2');assert.equal(bound.steps[0].employeeId,target);
  assert.equal(bound.counts.relays,1);assert.equal(bound.counts.calls,2);
  assert.deepEqual(h.resolved,[['auto-ap-1',true],['auto-ap-2',true]]);
  assert.deepEqual(h.launched,[{taskId:'task-1',employeeId:author},{taskId:'task-2',employeeId:target}]);
  assert.equal(h.row("SELECT status FROM team_actions WHERE run_id=? ORDER BY rowid DESC LIMIT 1",run.id).status,'done');
  assert.equal(h.row('SELECT COUNT(*) n FROM team_steps WHERE run_id=? AND task_id=?',run.id,'task-2').n,1);
  assert.equal(h.row('SELECT COUNT(*) n FROM team_steps WHERE run_id=?',run.id).n,2);
});

test('真实默认端口：任务完成但检查失败且返工耗尽时，人主动接力可预览并派工',async t=>{
  const h=await harness(t,{outcomes:()=>({status:'completed',failCheck:true})});
  let run=await h.send(await h.create({budget:{maxRepairs:0}}),'confirm');
  run=await h.tick(run);run=await h.tick(run);
  assert.equal(run.phase,'awaiting_decision');assert.match(run.reason,/测试未通过，未进入交叉审查/);
  const target=run.scope.employeeIds.find(id=>id!==run.steps[0].employeeId);
  const preview=await h.orchestrator.previewRelay(run.id,target);
  assert.match(preview.confirmReason,/由你主动发起接力（非自动故障触发）/);
  assert.match(preview.draft,/node --test test\/sample\.test\.mjs（退出码 1）/);
  assert.match(preview.draft,/src\/calc\.mjs/);
  assert.match(preview.mandatory,/接力授权边界/);
  assert.match(preview.relayApproval,/^[a-f0-9]{64}$/);
  run=await h.send(run,'decide',{action:'relay',employeeId:target,relayApproval:preview.relayApproval});
  assert.equal(run.phase,'recovering');
  run=await h.tick(run);
  const bound=h.repository.get(run.id);
  assert.equal(bound.phase,'running');assert.equal(bound.steps[0].employeeId,target);assert.equal(bound.counts.relays,1);
  assert.equal(h.launches.at(-1).kind,'relay');assert.equal(h.launches.at(-1).employeeId,target);
  assert.notEqual(bound.steps[0].taskId,'rt0');
});

test('真实 createTeamExecution：人工接力预览带出真实失败的测试命令与退出码',async t=>{
 const h=await relayAdapterHarness(t);
 h.outcomes.push({status:'completed',failCheck:true});
 let run=await h.send(await h.create({budget:{maxRepairs:0}}),'confirm');
 run=await h.tick(run);run=await h.tick(run);
 assert.equal(run.phase,'awaiting_decision');
 const target=run.scope.employeeIds.find(id=>id!==run.steps[0].employeeId);
 const preview=await h.orchestrator.previewRelay(run.id,target);
 assert.match(preview.draft,/node test\.cjs（退出码 1）/);
 assert.doesNotMatch(preview.draft,/无本轮自动检查记录/);
});

test('真实恢复 perform：普通退出失败人工换人预览并真实创建新任务',async t=>{
  const h=await relayAdapterHarness(t);
  h.outcomes.push({status:'failed',message:'process exited with code 1'});
  let run=await h.send(await h.create(),'confirm');
  run=await h.tick(run);assert.equal(run.phase,'running');
  run=await h.tick(run);assert.equal(run.phase,'awaiting_decision');
  const target=run.scope.employeeIds.find(id=>id!==run.steps[0].employeeId);
  const preview=await h.orchestrator.previewRelay(run.id,target);
  assert.match(preview.confirmReason,/由你主动发起/);
  h.outcomes.push({status:'completed'});
  run=await h.send(run,'decide',{action:'relay',employeeId:target,relayApproval:preview.relayApproval});
  assert.equal(run.phase,'recovering');
  run=await h.tick(run);
  const bound=h.repository.get(run.id);
  assert.equal(bound.phase,'running');
  assert.notEqual(bound.steps[0].taskId,'task-1');
  assert.equal(bound.steps[0].employeeId,target);
  assert.equal(bound.counts.relays,1);
  assert.ok(h.launched.some(x=>x.taskId===bound.steps[0].taskId&&x.employeeId===target));
  assert.equal(h.row('SELECT kind FROM team_steps WHERE run_id=? AND task_id=?',run.id,bound.steps[0].taskId).kind,'relay');
});

test('真实恢复 perform：agent 退出 0 完成但检查失败时人工换人走合法新任务',async t=>{
  const h=await relayAdapterHarness(t);
  h.outcomes.push({status:'completed',failCheck:true});
  let run=await h.send(await h.create({budget:{maxRepairs:0}}),'confirm');
  run=await h.tick(run);run=await h.tick(run);
  assert.equal(run.phase,'awaiting_decision');
  assert.equal(h.row('SELECT status FROM tasks WHERE id=?','task-1').status,'completed');
  const target=run.scope.employeeIds.find(id=>id!==run.steps[0].employeeId);
  const preview=await h.orchestrator.previewRelay(run.id,target);
  assert.match(preview.confirmReason,/由你主动发起/);
  h.outcomes.push({status:'completed'});
  run=await h.send(run,'decide',{action:'relay',employeeId:target,relayApproval:preview.relayApproval});
  run=await h.tick(run);
  const bound=h.repository.get(run.id);
  assert.equal(bound.phase,'running');
  assert.notEqual(bound.steps[0].taskId,'task-1');
  assert.equal(bound.steps[0].employeeId,target);
  assert.equal(bound.counts.relays,1);
  assert.ok(h.launched.some(x=>x.taskId===bound.steps[0].taskId&&x.employeeId===target));
});

test('真实恢复 perform：needs_revision 状态人工换人预览并真实创建新任务',async t=>{
  const h=await relayAdapterHarness(t);
  h.outcomes.push({status:'failed',taskStatus:'needs_revision',message:'tests failed'});
  let run=await h.send(await h.create(),'confirm');
  run=await h.tick(run);run=await h.tick(run);
  assert.equal(run.phase,'awaiting_decision');
  assert.equal(h.row('SELECT status FROM tasks WHERE id=?','task-1').status,'needs_revision');
  const target=run.scope.employeeIds.find(id=>id!==run.steps[0].employeeId);
  const preview=await h.orchestrator.previewRelay(run.id,target);
  assert.match(preview.confirmReason,/由你主动发起/);
  h.outcomes.push({status:'completed'});
  run=await h.send(run,'decide',{action:'relay',employeeId:target,relayApproval:preview.relayApproval});
  run=await h.tick(run);
  const bound=h.repository.get(run.id);
  assert.equal(bound.phase,'running');
  assert.notEqual(bound.steps[0].taskId,'task-1');
  assert.equal(bound.steps[0].employeeId,target);
  assert.equal(bound.counts.relays,1);
  assert.ok(h.launched.some(x=>x.taskId===bound.steps[0].taskId&&x.employeeId===target));
});

test('真实恢复 perform：运行中、停止中或未知任务拒绝人工接力且零新任务',async t=>{
  for(const status of ['running','stopping','unknown']){
    const h=await relayAdapterHarness(t);
    h.outcomes.push({status,message:'仍在运行'});
    let run=await h.send(await h.create(),'confirm');
    run=await h.tick(run);
    const saved=h.repository.get(run.id);saved.phase='awaiting_decision';h.repository.save(saved,'seed');
    const target=run.scope.employeeIds.find(id=>id!==run.steps[0].employeeId);
    await assert.rejects(h.orchestrator.previewRelay(run.id,target),/原运行尚未确认结束/);
    assert.equal(h.launched.length,1);
    assert.equal(h.launched[0].taskId,'task-1');
  }
});

test('真实恢复 perform：同负责人重派校验预览指纹并遵守恢复上限',async t=>{
  {
    const h=await relayAdapterHarness(t);
    h.outcomes.push({status:'failed',message:'HTTP 429'});
    let run=await h.send(await h.create(),'confirm');run=await h.tick(run);
    seedExhaustedRetries(h,run,'task-1');run=await h.tick(run);
    assert.equal(run.phase,'awaiting_decision');
    const author=run.steps[0].employeeId,before=h.launched.length;
    run=await h.send(run,'decide',{action:'relay',employeeId:author,relayApproval:'a'.repeat(64)});
    run=await h.tick(run);
    assert.equal(run.phase,'awaiting_decision');
    assert.match(run.reason,/接力内容或授权已变化/);
    assert.equal(h.launched.length,before);
    assert.equal(h.repository.get(run.id).counts.recoveries,0);
  }
  {
    const h=await relayAdapterHarness(t);
    h.outcomes.push({status:'failed',message:'HTTP 429'});
    let run=await h.send(await h.create(),'confirm');run=await h.tick(run);
    seedExhaustedRetries(h,run,'task-1');run=await h.tick(run);
    const author=run.steps[0].employeeId;
    const saved=h.repository.get(run.id);saved.counts.recoveries=saved.scope.budget.maxRecoveries;h.repository.save(saved,'seed');
    await assert.rejects(h.orchestrator.previewRelay(run.id,author),/恢复次数已用完/);
    await assert.rejects(h.send(saved,'decide',{action:'relay',employeeId:author,relayApproval:'b'.repeat(64)}),/恢复次数已用完/);
    assert.equal(h.launched.length,1);
  }
  {
    const h=await relayAdapterHarness(t);
    h.outcomes.push({status:'failed',message:'HTTP 429'});
    let run=await h.send(await h.create(),'confirm');run=await h.tick(run);
    seedExhaustedRetries(h,run,'task-1');run=await h.tick(run);
    const author=run.steps[0].employeeId;
    const preview=await h.orchestrator.previewRelay(run.id,author);
    assert.match(preview.confirmReason,/重新派给当前负责人再试一次/);
    h.outcomes.push({status:'completed'});
    run=await h.send(run,'decide',{action:'relay',employeeId:author,relayApproval:preview.relayApproval});
    run=await h.tick(run);
    const bound=h.repository.get(run.id);
    assert.equal(bound.phase,'running');
    assert.notEqual(bound.steps[0].taskId,'task-1');
    assert.equal(bound.steps[0].employeeId,author);
    assert.equal(bound.counts.recoveries,1);
    assert.equal(h.launched.at(-1).employeeId,author);
  }
});

test('审查预检按作者模型与重复模型过滤并保留模型为空的员工',async()=>{
  const {eligibleReviewers}=await import('../src/coordination/team/reviewers.mjs');
  const agents=[
    {id:'author',runtime:'pi',authorized:true,available:true,backend:'cli'},
    {id:'a',runtime:'pi',authorized:true,available:true,backend:'cli'},
    {id:'b',runtime:'claude',authorized:true,available:true,backend:'cli'},
    {id:'c',runtime:'pi',authorized:true,available:true,backend:'cli'},
  ];
  const models={author:'mock-author',a:'mock-review-a',b:'mock-review-b',c:'mock-review-a'};
  const modelOf=agent=>models[agent.id];
  assert.deepEqual(eligibleReviewers(agents,'author',Infinity,{authorModel:'mock-author',modelOf}).map(a=>a.id),['a','b']);
  const sameAsAuthor={...models,a:'mock-author',c:'mock-review-b'};
  assert.deepEqual(eligibleReviewers(agents,'author',Infinity,{authorModel:'mock-author',modelOf:agent=>sameAsAuthor[agent.id]}).map(a=>a.id),['b']);
  assert.deepEqual(eligibleReviewers(agents,'author',Infinity,{modelOf:()=>''}).map(a=>a.id),['a','b','c']);
});
