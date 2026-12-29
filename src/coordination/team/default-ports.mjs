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
   return {warnings:result.warnings,mode:'local_rules',steps};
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
   return {...result,instruction:result.draft};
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
 const attempts=run?rows('SELECT t.result FROM team_steps s JOIN tasks t ON t.id=s.task_id WHERE s.run_id=? AND s.step_id=? ORDER BY s.rowid DESC',run.id,link.step_id):[task];
 const id=s.latestRun?.id??'';
 const events=rows("SELECT kind,payload FROM events WHERE run_id=? AND kind IN ('agent.unresponsive','runtime.error','error','stderr') ORDER BY id DESC LIMIT 6",id);
 const bills=run?rows("SELECT b.actual,b.currency FROM team_steps s LEFT JOIN runs r ON r.task_id=s.task_id LEFT JOIN scheduling_reservations b ON b.id=r.id AND b.state='settled' WHERE s.run_id=?",run.id):[];
 const capMinor=run?.scope.budget.capMinor??undefined;
 const spentMinor=bills.length&&bills.length===run.counts.calls&&bills.every(b=>Number.isSafeInteger(b.actual)&&b.currency===run.scope.budget.currency)?bills.reduce((total,b)=>total+b.actual,0):undefined;
 const costs={};
 if(run)for(const c of scheduling.candidates(s.projectId,scheduling.taskSpec(s.taskId),s.employeeId)){
  const account=scheduling.accounts().find(a=>a.id===scheduling.profile(c.employeeId).accountId);
  costs[c.employeeId]={estimate:c.currency===run.scope.budget.currency&&c.estimateMinor!=null?c.estimateMinor:c.forecastCurrency===run.scope.budget.currency?c.forecastMinor:null,newPayment:account?.type!=='subscription'};
 }
 const failedTestCommands=rows("SELECT json_extract(payload,'$.command') command FROM events WHERE run_id=? AND kind IN ('test.result','check.result','command.finished') AND json_extract(payload,'$.exitCode')<>0",id).map(e=>redact(e.command,false));
 return {runId:id,failedTestCommands,costs,attempts:attempts.length,error:redact([task.result,...events.map(e=>e.payload)].join('\n').slice(0,5000),false),previousError:redact(attempts[1]?.result??'',false),health:events.find(e=>e.kind==='agent.unresponsive')?.kind,goal:run?.scope.goal,
  policy:run&&{autoRelay:run.scope.autoRelay,confirmedEmployeeIds:run.scope.employeeIds,relays:run.counts.relays,maxRelays:run.scope.budget.maxRelays,capMinor,spentMinor,remainingBudget:capMinor!==undefined&&spentMinor!==undefined?capMinor-spentMinor:undefined}};
}
