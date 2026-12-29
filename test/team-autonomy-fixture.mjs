import {existsSync} from 'node:fs';
import {loadDefaultPorts} from '../src/coordination/team/default-ports.mjs';
import {DatabaseSync} from 'node:sqlite';
import {registerHooks} from 'node:module';
import {resolve} from 'node:path';
import {execFileSync} from 'node:child_process';
import {createGlobalStop} from '../src/execution/global-stop.mjs';
import {registerTeamAutonomy} from '../src/coordination/team/register.mjs';
export const scope={goal:'购物车小计',acceptance:['数量零时返回零'],employeeIds:['runtime:pi','runtime:codex'],roles:['correctness','tests'],budget:{},unknownCostAccepted:true};
export async function createTeamPlan(input){return {mode:'local_rules',warnings:[],steps:input.acceptance.map((title,i)=>({id:String(i+1),title,employeeId:input.employeeIds[0],dependsOn:i?[String(i)]:[],reason:'已授权的首位作者'}))};}
export function planFingerprint(){return 'fixture-plan';}
export function validateTeamPlan(plan){return {valid:plan.steps.length>0};}
export async function recommendRelay(input){return {kind:'relay',candidates:[{employeeId:input.scope.employeeIds.find(id=>id!==input.step.employeeId)}],requiresConfirmation:false};}
export async function prepareRelay(input){return {kind:'relay',employeeId:input.employeeId,source:'来源',mandatory:'边界',draft:'交接',executorVersion:2,fingerprint:'preview',confirmReason:'核对内容',requiresConfirmation:false};}
export function classifyTeamIncident(input){return {category:input.errorText==='429'?'rate_limit':'transient'};}
export function decideRecovery(incident){return {kind:incident.category==='rate_limit'?'relay':'retry',reason:'重试'};}
export function createTeamRecoveryService({db,state,delay=5000}){
 db.exec('CREATE TABLE IF NOT EXISTS fixture_attempts(id INTEGER PRIMARY KEY,task TEXT,status TEXT,body TEXT)');
 return {evaluate(scope,e){const incident=classifyTeamIncident(e),decision=decideRecovery(incident);
  const attempt={incident,decision,scopeRevision:scope.scopeRevision,stopRevision:state().revision,scheduledAt:new Date(Date.now()+(decision.kind==='retry'?delay:0)).toISOString()};
  const id=db.prepare("INSERT INTO fixture_attempts(task,status,body) VALUES(?,'planned',?)").run(scope.taskId,JSON.stringify(attempt)).lastInsertRowid;
  return {...attempt,id};},
  claimDue(at,scope){if(db.isTransaction||!scope.originalRunSettled)throw Error('领取非法');const row=db.prepare("UPDATE fixture_attempts SET status='executed' WHERE task=? AND status='planned' AND json_extract(body,'$.scheduledAt')<=? RETURNING *").get(scope.taskId,at);return row?{...JSON.parse(row.body),id:row.id}:null;},
  cancelScope(scope){db.prepare("UPDATE fixture_attempts SET status='cancelled' WHERE task=? AND status='planned'").run(scope.taskId);}};
}
export function computeEvidenceFingerprint(e){return e.diffText;}
export function computeContextFingerprint(e){return JSON.stringify([e.deliveryFingerprint,e.taskId,e.testResults]);}
export async function reviewDelivery(e,p,deps,signal){
 const reports=[];
 for(const reviewer of p.reviewers){await deps.runReviewer({reviewer,tools:[],prompt:'核验',evidenceFingerprint:e.deliveryFingerprint},signal);
 reports.push({reviewerId:reviewer.id,lens:reviewer.lens,findings:[],evidenceFingerprint:e.deliveryFingerprint,contextFingerprint:computeContextFingerprint(e),verdict:e.testResults.some(c=>!c.passed)?'changes_requested':'approve'});}
 return reports;
}
export function adjudicateReviews(reports){return {kind:reports.length<2?'arbitrate':reports[0].verdict==='changes_requested'?'repair':'pass',reason:'核对数量边界'};}
if(import.meta.url.endsWith('?ports'))registerHooks({resolve(specifier,context,next){
 if(context.parentURL?.endsWith('/team/default-ports.mjs')&&/^\.\.\/\.\.\/\.\.\/dist\/src\/(coordination\/team-(plan|relay|review)|recovery\/team)\/(index|service|routes|evidence|adjudication|signals|policy)\.js$/.test(specifier))return {url:new URL('./team-autonomy-fixture.mjs',import.meta.url).href,shortCircuit:true};
 return next(specifier,context);
}});
export async function startTeamServer(){
 const {startDeliveryFixture}=await import('./delivery-fixture.mjs');
 const {default:crypto}=await import('node:crypto');const {syncBuiltinESMExports}=await import('node:module');const random=crypto.randomInt;
 const [rangeStart,rangeEnd]=(process.env.APIX_VERIFY_PORT_RANGE??'19430-19460').split('-').map(Number);
 crypto.randomInt=(a,b,...args)=>a===49152&&b===65536?random(rangeStart,rangeEnd):random(a,b,...args);syncBuiltinESMExports();
 try{
 return await startDeliveryFixture({setup:project=>execFileSync('git',['init','-q',project]),nodeArgs:['--import',import.meta.url+'?ports'],runtimeEntries:{APIX_PI_ENTRY:resolve('test/fake-direct-pi.mjs')},serverEnv:{APIX_SUPERVISION_TICK_MS:'250'},startupMs:90000,requestMs:30000});}finally{crypto.randomInt=random;syncBuiltinESMExports();}
}
export async function fixture(t,settings={}){
 const db=new DatabaseSync(':memory:');t.after(()=>db.close());
 const row=(sql,...params)=>db.prepare(sql).get(...params),rows=(sql,...params)=>db.prepare(sql).all(...params);
 db.exec(`CREATE TABLE tasks(id TEXT,status TEXT,project_id TEXT,queue_reason TEXT,updated_at TEXT);CREATE TABLE runs(id TEXT,task_id TEXT,status TEXT,stop_evidence TEXT,status_source TEXT,exit_code INTEGER);CREATE TABLE approvals(task_id TEXT,status TEXT,resolved_at TEXT);CREATE TABLE apix_grants(task_id TEXT);CREATE TABLE external_chat_turns(id TEXT,status TEXT,project_id TEXT,stop_evidence TEXT);CREATE TABLE assistant_sessions(id TEXT,status TEXT,archived_at TEXT,deleted_at TEXT);CREATE TABLE events(run_id TEXT);CREATE TABLE scheduling_attempts(run_id TEXT,model TEXT);CREATE TABLE scheduling_reservations(id TEXT,currency TEXT,actual INTEGER,state TEXT);CREATE TABLE projects(id TEXT,path TEXT);INSERT INTO projects VALUES('p','.');`);
 let team;const launches=[],pumped=[];
 const globalStop=createGlobalStop({db,row,rows,now:()=>new Date().toISOString()},{recordTask(){},pauseTeams:()=>team.pauseAll(),pump:()=>pumped.push(...rows("SELECT id FROM tasks WHERE status='queued'"))});
 const execution={authorize:()=>settings.identity??'v1',status:id=>({runId:id,failedTestCommands:settings.failedTestCommands,state:row('SELECT status FROM tasks WHERE id=?',id).status,settled:settings.settled!==false,message:settings.incident}),
  async execute(run,step,a,bind){const id='t'+launches.length;bind(id);launches.push(a);const status=settings.states?.[launches.length-1]??settings.state??'completed';
   db.prepare('INSERT INTO tasks(id,status,project_id,queue_reason,updated_at) VALUES(?,?,?,NULL,NULL)').run(id,status,run.projectId);
   if(settings.real){db.prepare('UPDATE tasks SET result=? WHERE id=?').run(settings.incident,id);db.prepare("INSERT INTO runs(id,task_id,status,exit_code) VALUES(?,?,'failed',1)").run(id,id);
    if(settings.failedTestCommands?.length)db.prepare("INSERT INTO events(run_id,kind,payload) VALUES(?,'check.result',?)").run(id,JSON.stringify({command:settings.failedTestCommands[0],exitCode:1}));}},
  cancel(){db.exec("UPDATE tasks SET status='cancelled' WHERE status='queued'");},
  reviewers:settings.reviewers??(run=>run.scope.roles.map(lens=>({lens,id:lens,employeeId:lens}))),reviewer:()=>async()=>"ok",
  async freeze(run,step){return {scope:run.scope,taskId:step.taskId,files:['cart.ts'],fingerprint:settings.fixed?'same':step.taskId,author:step.employeeId,diff:settings.fixed?'same':'+ '+step.taskId,checks:[{command:'node check',exitCode:settings.repair&&(settings.keepFailing||step.taskId==='t0')?1:0}]};}};
 const ports={plan:{createTeamPlan,validateTeamPlan:()=>true},review:{computeEvidenceFingerprint,computeContextFingerprint,reviewDelivery:settings.review??reviewDelivery,adjudicateReviews:settings.adjudicate??adjudicateReviews},relay:{recommendRelay:async()=>({employeeId:"runtime:codex",requiresConfirmation:false}),prepareRelay:settings.prepareRelay??prepareRelay},recovery:{service:createTeamRecoveryService({db,state:globalStop.state,delay:settings.delay})}};
 if(settings.real)Object.assign(ports,await realFailurePorts({db,row,rows,globalStop},settings));
 if(settings.realReview)Object.assign(ports.review,await realReviewPorts({db,row,rows,globalStop}));
 const restart=async()=>{team=await registerTeamAutonomy({db,row,globalStop,execution,ports,...(settings.projectGit?{projectGit:settings.projectGit}:{})});return team.orchestrator;};
 await restart();
 const {orchestrator:o,repository:r}=team;
 const draft=async input=>o.create('p',await o.preview('p',{...scope,...input}));
 const send=(run,type,payload={})=>o.advance(run.id,{type,revision:run.revision,fingerprint:run.fingerprint,...payload});
 return {o,r,db,row,rows,ports,restart,globalStop,launches,pumped,draft,send,start:async input=>send(await draft(input),'confirm'),tick:run=>send(run,'tick'),get routes(){return team.routes;}};
}

// In a merged checkout prefer local dist. Standalone branch trials read frozen sibling builds only.
const buildRoot=(line,path)=>[new URL('../',import.meta.url),new URL('../../'+line+'/',import.meta.url)].find(root=>existsSync(new URL('dist/src/'+path+'/service.js',root)));
const relayRoot=buildRoot('relay','coordination/team-relay'),recoveryRoot=buildRoot('recovery','recovery/team');
export const reviewRoot=buildRoot('review','coordination/team-review');
export const missingFailurePorts=!relayRoot||!recoveryRoot;
async function realReviewPorts(store){
 const {ports}=await loadDefaultPorts({...store,taskRecoveryActions:{getState(){},perform(){}},redact:v=>v,moduleLoader:spec=>spec.includes('/team-review/')?import(new URL(spec.slice(9),reviewRoot)):import(import.meta.url)});
 return ports.review;
}
// 真实 createTeamExecution.status/cancel + 真实 SQLite 表结构，模拟重启后 unknown/cancelled/completed 的恢复路径。
export async function restartFixture(t,settings={}){
 const {createTeamExecution}=await import('../src/coordination/team/execution-adapter.mjs');
 const db=new DatabaseSync(':memory:');t.after(()=>db.close());
 const row=(sql,...params)=>db.prepare(sql).get(...params),rows=(sql,...params)=>db.prepare(sql).all(...params);
 db.exec(`CREATE TABLE tasks(id TEXT PRIMARY KEY,status TEXT,project_id TEXT,queue_reason TEXT,updated_at TEXT,result TEXT,runtime TEXT);
  CREATE TABLE runtime_pauses(project_id TEXT NOT NULL,runtime TEXT NOT NULL,paused INTEGER NOT NULL,reason TEXT NOT NULL,PRIMARY KEY(project_id,runtime));
  CREATE TABLE runs(id TEXT PRIMARY KEY,task_id TEXT,status TEXT,stop_evidence TEXT,status_source TEXT,exit_code INTEGER,ended_at TEXT,runtime TEXT);
  CREATE TABLE approvals(task_id TEXT,status TEXT,resolved_at TEXT);CREATE TABLE apix_grants(task_id TEXT);
  CREATE TABLE events(id INTEGER PRIMARY KEY,run_id TEXT,source TEXT,kind TEXT,payload TEXT,created_at TEXT);
  CREATE TABLE scheduling_attempts(run_id TEXT,model TEXT,observed_model TEXT);
  CREATE TABLE decision_gates(id TEXT,task_id TEXT,state TEXT,gate_key TEXT);
  CREATE TABLE projects(id TEXT,path TEXT);INSERT INTO projects VALUES('p','.');`);
 let team;const executed=[];
 const globalStop=createGlobalStop({db,row,rows,now:()=>new Date().toISOString()},{recordTask(){},pauseTeams:()=>team.pauseAll(),pump(){}});
 const real=createTeamExecution({db,row,rows,now:()=>new Date().toISOString(),redact:v=>v,
  taskService:{stopRun:id=>db.prepare("UPDATE runs SET status='cancelled',ended_at=? WHERE id=?").run(new Date().toISOString(),id)},
  taskRecoveryActions:{getState:id=>{const run=row('SELECT * FROM runs WHERE task_id=? ORDER BY rowid DESC LIMIT 1',id);return {latestRun:run?{id:run.id,status:run.status,exitCode:run.exit_code??null,endedAt:run.ended_at??null}:null,managedActive:false,definitelyExited:!!run?.ended_at,supersedingTaskId:null};}},
  recordTask(){},decisionGates:{resolve(){}}});
 const execution={authorize:()=>'v1',status:(id,project)=>real.status(id,project),cancel:run=>real.cancel(run),
  async execute(run,step,a,bind){const index=executed.length,id='t'+index;bind(id);executed.push([a.stepId,a.kind]);
   const state=settings.taskStates?.[index]??settings.taskState??'queued';
   db.prepare('INSERT INTO tasks(id,status,project_id,updated_at,result,runtime) VALUES(?,?,?,?,?,?)').run(id,state,run.projectId,new Date().toISOString(),'','pi');
   if(settings.runtimePause)db.prepare('INSERT OR REPLACE INTO runtime_pauses(project_id,runtime,paused,reason) VALUES(?,?,?,?)').run(run.projectId,'pi',1,settings.runtimePause);
   if(!['queued','awaiting_approval'].includes(state))db.prepare('INSERT INTO runs(id,task_id,status,exit_code,ended_at,runtime) VALUES(?,?,?,?,?,?)').run(id,id,state,state==='completed'?0:1,new Date().toISOString(),'pi');},
  reviewers:run=>run.scope.roles.map(lens=>({lens,id:lens,employeeId:lens})),reviewer:()=>async()=>'ok',
  async freeze(run,step){return {scope:run.scope,taskId:step.taskId,files:['cart.ts'],fingerprint:step.taskId,author:step.employeeId,diff:'+ '+step.taskId,checks:[{command:'node check',exitCode:0}]};}};
 const ports={plan:{createTeamPlan,validateTeamPlan:()=>true},review:{computeEvidenceFingerprint,computeContextFingerprint,reviewDelivery,adjudicateReviews:reports=>reports.length?{kind:'pass'}:{kind:'arbitrate',reason:'无报告'}},relay:{recommendRelay:async()=>({employeeId:'runtime:codex',requiresConfirmation:false}),prepareRelay},recovery:{service:createTeamRecoveryService({db,state:globalStop.state})}};
 const restart=async()=>{team=await registerTeamAutonomy({db,row,globalStop,execution,ports});return team.orchestrator;};
 await restart();
 const {orchestrator:o,repository:r}=team;
 const draft=async input=>o.create('p',await o.preview('p',{...scope,...input}));
 const send=(run,type,payload={})=>o.advance(run.id,{type,revision:run.revision,fingerprint:run.fingerprint,...payload});
 return {o,r,db,row,rows,restart,globalStop,executed,draft,send,start:async input=>send(await draft(input),'confirm'),tick:run=>send(run,'tick')};
}
async function realFailurePorts(store,settings){
 const {db,row}=store;
 db.exec('ALTER TABLE tasks ADD COLUMN result TEXT;ALTER TABLE events ADD COLUMN id INTEGER;ALTER TABLE events ADD COLUMN kind TEXT;ALTER TABLE events ADD COLUMN payload TEXT;CREATE TABLE agent_health(run_id TEXT,state TEXT)');
 const target='runtime:codex',author='runtime:pi';
 const permissions={decision:()=> 'allow',get:()=>({mode:'full_access'})};
 const {createTaskRecoveryActions}=await import(new URL('src/coordination/task-recovery-actions.mjs',relayRoot));
 const taskRecoveryActions=createTaskRecoveryActions({db,permissions,rows:()=>[],now:()=>new Date().toISOString(),isManagedActive:()=>false,
  row(sql,id){
   if(sql.includes('FROM tasks t'))return {...row('SELECT * FROM tasks WHERE id=?',id),employee_id:author,conversation_id:'chat',prompt:'购物车',runtime:'pi'};
   if(sql.includes('SELECT result FROM tasks'))return {...row('SELECT status,result FROM tasks WHERE id=?',id),result:settings.incident};
   if(sql.includes('JOIN team_steps'))return row('SELECT r.body,s.step_id FROM team_steps s JOIN team_runs r ON s.run_id=r.id WHERE s.task_id=?',id);
   if(sql.includes('FROM runs'))return {...row('SELECT * FROM runs WHERE task_id=?',id),ended_at:'2026-12-29T00:00:00Z'};
   if(sql.includes('FROM employees'))return {id:target,name:'接手人',enabled:1,runtime:'codex'};
  },gitStatus:settings.gitStatus??(async()=>({isRepo:false,reason:'not_repo'})),inspectTaskDelivery:async()=>({recoveryFingerprint:'current'}),
  recordTask(){},decisionGates:{resolve(){},clearFailures(){}},changeBus:{emit(){}},pumpTasks(){},scheduling:{settle(){}}});
 const {ports}=await loadDefaultPorts({...store,taskRecoveryActions,permissions,redact:v=>v,
  executorPolicy:{list:()=>[{id:target,name:'接手人',authorized:true,available:true,version:0}],assertEmployee(){}},
  scheduling:{taskSpec:()=>({}),candidates:()=>[{employeeId:target,currency:'CNY',estimateMinor:settings.unknown?null:1}],accounts:()=>[{id:'a',type:'subscription'}],profile:()=>({accountId:'a'})},
  moduleLoader:spec=>spec.includes('/team-relay/')||spec.includes('/recovery/team/')?import(new URL(spec.slice(9),spec.includes('/team-relay/')?relayRoot:recoveryRoot)):import(import.meta.url)});
 return {relay:ports.relay,recovery:ports.recovery};
}
