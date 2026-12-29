import {readTeamCheck} from './execution-adapter.mjs';
import {dispatchHistory} from '../../../dist/src/coordination/dispatch-history.js';
import {conflict} from '../../../dist/src/coordination/team/repository.js';
const contract={
 plan:['index','createTeamPlan','validateTeamPlan','planFingerprint'],
 relay:['service routes','recommendRelay','prepareRelay'],
 review:['service evidence adjudication routes','reviewDelivery','adjudicateReviews','computeEvidenceFingerprint','computeContextFingerprint'],
 recovery:['service signals policy routes','classifyTeamIncident','decideRecovery','createTeamRecoveryService'],
};
export async function loadDefaultPorts(deps={}){
 const {moduleLoader=specifier=>import(specifier),db,globalStop,now,row,executorPolicy,permissions,scheduling,taskRecoveryActions}=deps;
 const modules={},raw={},routes=[];
 for(const [key,[files,...names]] of Object.entries(contract)){
  const folder=key==='recovery'?'recovery/team':'coordination/team-'+key;
  try{
   const mod={};
   for(const name of files.split(' '))Object.assign(mod,await moduleLoader('../../../dist/src/'+folder+'/'+name+'.js'));
   if(names.some(name=>typeof mod[name]!=='function'))throw new Error('接口缺失');
   raw[key]=mod;modules[key]=true;
  }catch{modules[key]=false;}
 }
 if(Object.values(modules).includes(false))throw Object.assign(new Error('自主开发模块尚未就绪'),{modules,statusCode:503});
 const {plan,relay,review,recovery}=raw;
 const state=globalStop.state,service=recovery.createTeamRecoveryService({db,state,now});
 const projectExists=id=>!!row('SELECT id FROM projects WHERE id=?',id);
 const planDeps={projectExists,executorPolicy,history:id=>dispatchHistory(deps,id),members:projectId=>executorPolicy.list(projectId).map(a=>({projectId,id:a.id,name:a.name,role:scheduling.roleProfile(a.id).tags?.join(' ')||'开发',model:scheduling.profile(a.id).model}))};
 const relayDeps={executorPolicy,permissions,getState:taskRecoveryActions.getState,perform:taskRecoveryActions.perform,readEvidence:s=>readEvidence(deps,s)};
 function evidence(project,fingerprint){return row('SELECT v.body FROM team_reviews v JOIN team_runs r ON r.id=v.run_id WHERE r.project_id=? AND v.fingerprint=? ORDER BY v.rowid DESC LIMIT 1',project,fingerprint);}
 const routeDeps={plan:planDeps,relay:relayDeps,review:{ownsEvidence:(id,fp)=>!!evidence(id,fp),loadChangedFiles:(id,fp)=>JSON.parse(evidence(id,fp)?.body??'{}').files},recovery:{service,state,assertProject:id=>{if(!projectExists(id))conflict('项目不存在');}}};
 for(const [key,mod] of Object.entries(raw)){
  const factory=mod['createTeam'+key[0].toUpperCase()+key.slice(1)+'Routes'];
  if(factory)routes.push(()=>factory(routeDeps[key]));
 }
 const ports={
  plan:{async createTeamPlan(input,context,signal){
   const result=await plan.createTeamPlan({...input,allowedEmployeeIds:input.employeeIds,maxSteps:12,useModel:false},planDeps,signal);
   const steps=result.steps.map(({id,title,role,prompt,acceptance,dependsOn,employeeId,moduleId,reasons=[],historySamples=0})=>({id,title:title||role,role,prompt,acceptance,dependsOn,employeeId,moduleId,reasons,reason:reasons.join('；'),historySamples}));
   return {warnings:result.warnings,mode:'local_rules',steps,members:executorPolicy.list(input.projectId).filter(a=>input.employeeIds.includes(a.id)).map(a=>({id:a.id,name:a.name,runtime:a.runtime}))};
  },validateTeamPlan(value,scope){
   const ids=executorPolicy.list(scope.projectId).filter(a=>a.available&&a.authorized&&scope.employeeIds.includes(a.id)).map(a=>a.id);
   const steps=value.steps.map(({id,title,role,prompt,acceptance,dependsOn,employeeId,moduleId,reasons,reason,historySamples})=>({
    id,role,prompt,acceptance,dependsOn,employeeId,...(title?{title}:{}),...(moduleId?{moduleId}:{}),
    reasons:Array.isArray(reasons)?reasons:reason?[reason]:[],historySamples:Number.isSafeInteger(historySamples)&&historySamples>=0?historySamples:0,
   }));
   const result=plan.validateTeamPlan({steps,warnings:value.warnings??[],fingerprint:plan.planFingerprint(steps)},{projectId:scope.projectId,employeeIds:ids,maxSteps:12});return result.valid;
  }},
  relay:{async recommendRelay(input){
   const result=await relay.recommendRelay(input,relayDeps);
   if(result.kind!=='relay')return null;
   const first=result.candidates.find(c=>input.scope.employeeIds.includes(c.employeeId));
   return first?{employeeId:first.employeeId,requiresConfirmation:result.requiresConfirmation||first!==result.candidates[0]}:null;
  },async prepareRelay(input){
   const result=await relay.prepareRelay(input,relayDeps);
   if(result.kind!=='relay')throw Object.assign(new Error('接力未就绪'),{teamReason:result.reason});
   if(result.employeeId!==input.employeeId)conflict('接力现场变化，请核实');
   return result;
  }},
  review,recovery:{...recovery,service},
 };
 return {ports,modules,routes};
}
function readEvidence({row,rows,redact,scheduling},s){
 const task=row('SELECT result FROM tasks WHERE id=? AND project_id=?',s.taskId,s.projectId);
 if(!task)conflict('任务项目不匹配');
 const link=row('SELECT r.body,s.step_id FROM team_steps s JOIN team_runs r ON s.run_id=r.id WHERE s.task_id=?',s.taskId);
 const run=link&&JSON.parse(link.body);
 const id=s.latestRun?.id;
 if(!id)conflict('原运行尚无可核实的执行记录');
 const attempts=run?rows(`SELECT r.id,r.task_id,r.status,t.result FROM team_steps s JOIN tasks t ON t.id=s.task_id JOIN runs r ON r.task_id=t.id
  WHERE s.run_id=? AND s.step_id=? AND t.project_id=? ORDER BY r.rowid DESC`,run.id,link.step_id,s.projectId):rows('SELECT id,status FROM runs WHERE task_id=? ORDER BY rowid DESC',s.taskId);
 if(attempts[0]?.id!==id)conflict('原运行已变化，请重新预览');
 function failures(runId){
  return rows("SELECT kind,payload FROM events WHERE run_id=? AND kind IN ('runtime.error','error','stderr','turn.failed','prompt_rejected','tool_loop','agent.unresponsive') ORDER BY id DESC LIMIT 12",runId).map(e=>{
   const value=JSON.parse(e.payload);
   const error=value?.error??value;
   const text=typeof error==='string'?error:[error?.code,error?.message,error?.text,error?.data].filter(v=>typeof v==='string'||typeof v==='number').join(' ');
   return {kind:e.kind,text:redact(text,false)};
  });
 }
 const events=failures(id),previous=attempts[1];
 const error=redact([task.result,...events.map(e=>e.text),'退出码 '+(s.latestRun.exitCode??'未知')].filter(Boolean).join('\n'),false);
 const previousError=previous?.status==='failed'?redact([previous.task_id!==s.taskId?previous.result:undefined,...failures(previous.id).map(e=>e.text)].filter(Boolean).join('\n'),false):undefined;
 const health=events.some(e=>e.kind==='agent.unresponsive')?'agent.unresponsive':row('SELECT state FROM agent_health WHERE run_id=?',id)?.state;
 const signal=events.some(e=>e.kind==='tool_loop')?'tool_loop':undefined;
 const bills=run?rows("SELECT b.actual,b.currency FROM team_steps s LEFT JOIN runs r ON r.task_id=s.task_id LEFT JOIN scheduling_reservations b ON b.id=r.id AND b.state='settled' WHERE s.run_id=?",run.id):[];
 const capMinor=run?.scope.budget.capMinor??undefined;
 const spentMinor=bills.length&&bills.length===run.counts.calls&&bills.every(b=>Number.isSafeInteger(b.actual)&&b.currency===run.scope.budget.currency)?bills.reduce((total,b)=>total+b.actual,0):undefined;
 const costs={};
 if(run)for(const c of scheduling.candidates(s.projectId,scheduling.taskSpec(s.taskId),s.employeeId)){
  const account=scheduling.accounts().find(a=>a.id===scheduling.profile(c.employeeId).accountId);
  costs[c.employeeId]={estimate:c.currency===run.scope.budget.currency&&c.estimateMinor!=null?c.estimateMinor:c.forecastCurrency===run.scope.budget.currency?c.forecastMinor:null,newPayment:account?.type!=='subscription'};
 }
 const failedTestCommands=rows(`SELECT kind,payload FROM events WHERE run_id=? AND kind IN ('test.result','check.result','command.finished','item.completed')`,id).flatMap(e=>{
  const check=readTeamCheck(e,redact);
  return check&&check.exitCode!==null&&check.exitCode!==0?[check.command]:[];
 });
 return {runId:id,failedTestCommands,costs,attempts:attempts.length,error,previousError,health,signal,goal:run?.scope.goal,
  policy:run&&{autoRelay:run.scope.autoRelay,confirmedEmployeeIds:run.scope.employeeIds,relays:run.counts.relays,maxRelays:run.scope.budget.maxRelays,capMinor,spentMinor,remainingBudget:capMinor!==undefined&&spentMinor!==undefined?capMinor-spentMinor:undefined}};
}
