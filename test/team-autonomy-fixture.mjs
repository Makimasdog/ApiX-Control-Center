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
export function createTeamRecoveryService({db,state}){
 db.exec('CREATE TABLE IF NOT EXISTS fixture_attempts(id INTEGER PRIMARY KEY,task TEXT,status TEXT,body TEXT)');
 return {evaluate(scope,e){const incident=classifyTeamIncident(e),decision=decideRecovery(incident);
  const attempt={incident,decision,scopeRevision:scope.scopeRevision,stopRevision:state().revision,scheduledAt:new Date(Date.now()+(decision.kind==='retry'?5000:0)).toISOString()};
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
 crypto.randomInt=(a,b,...args)=>a===49152&&b===65536?random(19430,19460):random(a,b,...args);syncBuiltinESMExports();
 try{
 return await startDeliveryFixture({setup:project=>execFileSync('git',['init','-q',project]),nodeArgs:['--import',import.meta.url+'?ports'],runtimeEntries:{APIX_PI_ENTRY:resolve('test/fake-direct-pi.mjs')},serverEnv:{APIX_SUPERVISION_TICK_MS:'250'},startupMs:90000,requestMs:30000});}finally{crypto.randomInt=random;syncBuiltinESMExports();}
}
export async function fixture(t,settings={}){
 const db=new DatabaseSync(':memory:');t.after(()=>db.close());
 const row=(sql,...params)=>db.prepare(sql).get(...params),rows=(sql,...params)=>db.prepare(sql).all(...params);
 db.exec(`CREATE TABLE tasks(id TEXT,status TEXT,project_id TEXT,queue_reason TEXT,updated_at TEXT);CREATE TABLE runs(id TEXT,task_id TEXT,status TEXT,stop_evidence TEXT,status_source TEXT,exit_code INTEGER);CREATE TABLE approvals(task_id TEXT,status TEXT,resolved_at TEXT);CREATE TABLE apix_grants(task_id TEXT);CREATE TABLE external_chat_turns(id TEXT,status TEXT,project_id TEXT,stop_evidence TEXT);CREATE TABLE assistant_sessions(id TEXT,status TEXT,archived_at TEXT,deleted_at TEXT);CREATE TABLE events(run_id TEXT);CREATE TABLE scheduling_attempts(run_id TEXT,model TEXT);CREATE TABLE scheduling_reservations(id TEXT,currency TEXT,actual INTEGER,state TEXT);`);
 let team;const launches=[],pumped=[];
 const globalStop=createGlobalStop({db,row,rows,now:()=>new Date().toISOString()},{recordTask(){},pauseTeams:()=>team.pauseAll(),pump:()=>pumped.push(...rows("SELECT id FROM tasks WHERE status='queued'"))});
 const execution={authorize:()=>settings.identity??'v1',status:id=>({state:row('SELECT status FROM tasks WHERE id=?',id).status,settled:settings.settled!==false,message:settings.incident}),
  async execute(run,step,a,bind){const id='t'+launches.length;bind(id);launches.push(a);db.prepare('INSERT INTO tasks VALUES(?,?,?,NULL,NULL)').run(id,settings.state??'completed',run.projectId);},
  cancel(){db.exec("UPDATE tasks SET status='cancelled' WHERE status='queued'");},
  reviewers:run=>run.scope.roles.map(lens=>({lens,id:lens,employeeId:lens})),reviewer:()=>async()=>"ok",
  async freeze(run,step){return {scope:run.scope,taskId:step.taskId,files:['cart.ts'],fingerprint:settings.fixed?'same':step.taskId,author:step.employeeId,diff:settings.fixed?'same':'+ '+step.taskId,checks:[{command:'node check',exitCode:settings.repair&&step.taskId==='t0'?1:0}]};}};
 team=await registerTeamAutonomy({db,row,globalStop,execution,ports:{plan:{createTeamPlan,validateTeamPlan:()=>true},review:{computeEvidenceFingerprint,computeContextFingerprint,reviewDelivery:settings.review??reviewDelivery,adjudicateReviews},relay:{recommendRelay:async()=>({employeeId:"runtime:codex",requiresConfirmation:false}),prepareRelay:settings.prepareRelay??prepareRelay},recovery:{service:createTeamRecoveryService({db,state:globalStop.state})}}});
 const {orchestrator:o,repository:r}=team;
 const draft=async input=>o.create('p',await o.preview('p',{...scope,...input}));
 const send=(run,type,payload={})=>o.advance(run.id,{type,revision:run.revision,fingerprint:run.fingerprint,...payload});
 return {o,r,db,row,globalStop,launches,pumped,draft,send,start:async input=>send(await draft(input),'confirm'),tick:run=>send(run,'tick')};
}
