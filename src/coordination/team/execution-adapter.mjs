import {createHash} from 'node:crypto';
import {conflict} from '../../../dist/src/coordination/team/repository.js';
import {eligibleReviewers} from './reviewers.mjs';
const hash=value=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
function relayBlocked(message){throw Object.assign(new Error(message),{statusCode:409,teamReason:message});}
export function createTeamExecution({db,row,rows,now,permissions,executorPolicy,launchPreview,taskService,relayService,projectGit,redact,recordTask,decisionGates,taskRecoveryActions,consultReviewer,reviewModel,autonomy}){
 function authorize(scope){
  const agents=executorPolicy.list(scope.projectId);
  const identities=scope.employeeIds.map(id=>{
   const agent=agents.find(a=>a.id===id);
   if(!agent?.authorized||!agent.available||agent.backend==='acp'||permissions.decision(scope.projectId,id)==='deny')conflict('执行器不可用、未授权或需要导入会话，请重新确认');
   return launchPreview.identity(scope.projectId,id);
  });
  return hash([identities,autonomy.settings(scope.projectId).version]);
 }
 function checksFor(id){
  const latest=new Map();
  for(const e of rows("SELECT e.kind,e.payload FROM events e JOIN runs r ON e.run_id=r.id WHERE r.task_id=? AND e.kind IN ('test.result','check.result','command.finished','item.completed') ORDER BY e.id",id)){
   const check=readTeamCheck(e,redact);if(check)latest.set(check.command,check);
  }
  return [...latest.values()];
 }
 function status(id,project){
  const task=row('SELECT status,result,runtime FROM tasks WHERE id=? AND project_id=?',id,project);
  if(!task)conflict('任务不属于本项目');
  const active=row("SELECT status FROM runs WHERE task_id=? AND status IN ('starting','running','stopping','unknown') LIMIT 1",id);
  const info=taskRecoveryActions.getState(id);
  const settled=!active&&!info.managedActive&&!info.supersedingTaskId&&(info.latestRun?!!info.latestRun.endedAt&&info.definitelyExited:["cancelled","rejected"].includes(task.status));
  const failedTestCommands=checksFor(id).filter(c=>c.exitCode!==null&&c.exitCode!==0).map(c=>c.command);
  const pause=task.runtime?row('SELECT runtime,reason FROM runtime_pauses WHERE project_id=? AND paused=1 AND runtime=? LIMIT 1',project,task.runtime):null;
  return {state:active?.status??task.status,message:redact(task.result,false),settled,failedTestCommands,runId:info.latestRun?.id,exitCode:info.latestRun?.exitCode,...(pause?{runtimePause:{runtime:pause.runtime,reason:pause.reason}}:{})};
 }
 async function execute(run,step,a,bind,signal){
  // 接力可能在建任务的同事务里经 linkSource 回调先绑定（真实恢复服务），也可能只返回新任务编号（替身或其它实现）；只绑定一次。
  let bound;
  const create=(input,link)=>taskService.createAgentSessionTurn({projectId:run.projectId,agentId:a.employeeId,prompt:input.prompt},id=>{signal.throwIfAborted();bound=id;bind(id);link?.(id);});
  let created;
  if(a.kind==='relay'){
   const service=relayService(create);
   const {employeeId,executorVersion,fingerprint,draft,manual}=a.relay;
   const agent=executorPolicy.list(run.projectId).find(e=>e.id===a.employeeId);
   if(employeeId!==a.employeeId||!agent?.authorized||!agent.available||agent.version!==executorVersion)conflict('接力授权已变化');
   const teamChecks=typeof rows==='function'?checksFor(step.taskId):[];
   created=await service.perform(step.taskId,{action:'relay',teamRelay:true,employeeId,executorVersion,fingerprint,draft,authorized:true,...(teamChecks.length?{teamChecks}:{}),...(manual?{manual:true}:{})});
   if(typeof created?.taskId!=='string'||!created.taskId)relayBlocked('接力未返回新任务编号，未批准启动新任务，请核对现场');
   if(bound!==undefined&&bound!==created.taskId)relayBlocked('接力绑定的任务与返回不一致，未批准启动新任务，请核对现场');
   if(bound===undefined){
    try{bind(created.taskId);}
    catch{relayBlocked('接力绑定新任务失败，未批准启动新任务，请核对现场');}
   }
  }else if(a.manualRetry&&a.relay?.manual===true){
   created=create({prompt:[a.relay.source,a.relay.mandatory,a.relay.draft].filter(Boolean).join('\n\n')});
  }else{
   created=create({prompt:[run.scope.goal,step.title,step.prompt,...step.acceptance,...run.scope.acceptance,a.instruction,'只完成本步骤。不要提交、合并、推送、发布或打标签。'].join('\n')});
  }
  signal.throwIfAborted();
  if(typeof created?.approvalId!=='string'||!created.approvalId)relayBlocked('未返回审批编号，无法批准启动，请核对现场');
  await taskService.resolveApproval(created.approvalId,true);
 }
 function cancel(run){
  for(const {task_id:id} of rows('SELECT task_id FROM team_steps WHERE run_id=?',run.id)){
   if(db.prepare("UPDATE tasks SET status='cancelled',queue_reason=NULL,updated_at=? WHERE id=? AND status IN ('queued','awaiting_approval')").run(now(),id).changes){
    db.prepare("UPDATE approvals SET status='revoked',resolved_at=? WHERE task_id=? AND status IN ('pending','approved')").run(now(),id);
    db.prepare('DELETE FROM apix_grants WHERE task_id=?').run(id);
    recordTask(id,'task.status_changed',{status:'cancelled',reason:run.reason});
    const gate=row("SELECT id FROM decision_gates WHERE task_id=? AND state='open' AND gate_key=?",id,'approval:'+id);
    if(gate)decisionGates.resolve(gate.id,{answeredBy:'person',note:run.reason});
   }
   for(const r of rows("SELECT id FROM runs WHERE task_id=? AND status IN ('running','starting')",id))taskService.stopRun(r.id);
  }
 }
 async function freeze(run,step){
  const project=run.projectId,git=await projectGit.getStatus(project);
  if(!git.isRepo||git.truncated||git.conflicts.length)conflict('Git 证据不完整');
  const files=[],parts=[];
  for(const [scope,list] of [['staged',git.staged],['unstaged',git.changes],['untracked',git.untracked]])for(const {path} of list){
   if(/(^|\/)(\.env(?:\.|$)|id_rsa|.*\.(?:key|pem|pfx)$)/i.test(path))conflict('存在敏感文件，请人工检查');
   const result=await projectGit.getDiff(project,{path,scope});
   if(result.binary||result.truncated)conflict('差异需要人工检查');
   files.push(path);parts.push(result.diff);
  }
  const checks=checksFor(step.taskId);
  const author=row('SELECT r.runtime,a.observed_model,a.model FROM runs r LEFT JOIN scheduling_attempts a ON a.run_id=r.id WHERE r.task_id=? ORDER BY r.rowid DESC LIMIT 1',step.taskId);
  const model=author?.observed_model==='[mixed models]'?undefined:author?.observed_model||author?.model||undefined;
  if(parts.join('\n').length>30000)conflict('差异超过完整审查长度，请人工检查');
  return {runtime:author?.runtime,model,taskId:step.taskId,scope:structuredClone(run.scope),author:step.employeeId,files,checks,diff:redact(parts.join('\n'),false),fingerprint:hash([git.head,files,parts,checks])};
 }
 function reviewers(run,author){
  const agents=executorPolicy.list(run.projectId).filter(a=>run.scope.employeeIds.includes(a.id));
  const modelOf=a=>typeof reviewModel==='function'?reviewModel(a.id,a.runtime):undefined;
  const authorModel=modelOf(agents.find(a=>a.id===author)??{id:author});
  return eligibleReviewers(agents,author,run.scope.roles.length,{authorModel,modelOf}).map((a,i)=>({id:a.id,label:a.name,lens:run.scope.roles[i],employeeId:a.id,model:modelOf(a)}));
 }
 function executorVersion(projectId,employeeId){const agent=executorPolicy.list(projectId).find(a=>a.id===employeeId);return agent?agent.version:-1;}
 async function manualRelayPreview(run,step,employeeId){
  const version=executorVersion(run.projectId,employeeId);
  if(version<0)conflict('接力目标不可用或未授权');
  const result=await taskRecoveryActions.perform(step.taskId,{action:'relay-preview',teamRelay:true,employeeId,executorVersion:version,manual:true,teamChecks:checksFor(step.taskId)});
  return {kind:'relay',source:result.source,mandatory:result.mandatory,confirmReason:'由你主动发起接力（非自动故障触发），请核对交接内容后确认',employeeId,executorVersion:version,fingerprint:result.fingerprint,draft:result.draft,requiresConfirmation:true,manual:true};
 }
 function reviewer(run){return async ({reviewer:person,prompt,tools},signal)=>{
  const employeeId=person.employeeId,author=run.steps.find(s=>s.id===run.current)?.employeeId;
  if(tools.length||!reviewers(run,author).some(r=>r.employeeId===employeeId&&r.model===person.model))conflict('无可用独立审查者');
  const {runtime}=row('SELECT runtime FROM employees WHERE id=?',employeeId);
  executorPolicy.assertAllowed(run.projectId,employeeId,runtime,'cli');
  return consultReviewer({employeeId,runtime,model:person.model,prompt},signal);
 };}
 async function verifyChecks(run,step,guard){
  const policy=autonomy.settings(run.projectId);
  if(!policy.enabled)return;
  const cwd=row('SELECT path FROM projects WHERE id=?',run.projectId).path;
  const latest=row('SELECT id FROM runs WHERE task_id=? ORDER BY rowid DESC LIMIT 1',step.taskId);
  for(const check of policy.checks){
   guard();
   const result=await autonomy.executeTeamCheck(check,cwd,guard,()=>{});
   guard();
   const payload={command:'node '+check.args.join(' '),exitCode:result.timedOut?null:result.exitCode};
   db.prepare("INSERT INTO events(run_id,source,kind,payload,created_at) VALUES(?,'apix','check.result',?,?)").run(latest.id,JSON.stringify(payload),now());
  }
 }
 return {authorize,execute,status,cancel,freeze,reviewers,reviewer,verifyChecks,executorVersion,manualRelayPreview};
}

export function readTeamCheck(e,redact){
   const payload=JSON.parse(e.payload);
   const item=e.kind==='item.completed'?payload.item:payload;
   if(typeof item?.command!=='string')return null;
   if(e.kind==='item.completed'&&(item.type!=='command_execution'||!/(?:^|\s)(?:test|check|pytest|vitest|jest|--test|tsc|eslint)(?:\s|$)/.test(item.command)))return null;
   const code=item.exitCode??item.exit_code;
   return {command:redact(item.command,false),exitCode:Number.isInteger(code)?code:null};
}
