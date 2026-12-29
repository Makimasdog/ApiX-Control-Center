import {createHash,randomUUID} from 'node:crypto';
import type {TeamPlan,TeamStep,TeamScope,TeamSnapshot,Ports,Context,ExecutionAdapter,Kind,Action,Source,Frozen,Review,RelayPreview} from './contracts.js';
import {conflict,type Repository} from './repository.js';
import {transition,readyStep,judge} from './state-machine.js';
interface Dependencies {repository:Repository;ports:Ports;execution:ExecutionAdapter;context:Context;globalStop:{assertOpen():void;state():{revision:number};signal():AbortSignal;trackReview(id:string):()=>void}}
type Command={relayApproval?:string;type:string;revision?:number;fingerprint?:string;action?:string;employeeId?:string;direction?:string;acknowledgeRisk?:boolean;plan?:TeamPlan;stepId?:string};
function text(v:string){if(typeof v!=='string'||!v.trim())conflict('请填写完整目标、步骤和验收条件');return v.trim();}
// 只把不含内部路径的受控业务异常摘要透给界面；完整异常仅写服务端日志。
function errorSummary(err:unknown,known:Record<string,string>){
 if(!(err instanceof Error))return '';
 const code=(err as {code?:unknown}).code;
 if(code!==undefined&&!Object.hasOwn(known,String(code)))return '';
 const message=err.message.trim().replace(/\s+/g,' ');
 if(!message||/(?:[A-Za-z]:[\\/]|\\\\|\/(?:Users|home|root|tmp|var|etc|opt)\/)/i.test(message))return '';
 return message.length>120?message.slice(0,120)+'…':message;
}
function strings(v:string[],min=1){if(!Array.isArray(v)||v.length<min||new Set(v.map(text)).size!==v.length)conflict('请检查清单数量与重复项');return v.map(text);}
function scopeOf(projectId:string,s:TeamScope):TeamScope {
 const b=s.budget??{};
 const budget={currency:b.currency??'CNY',capMinor:b.capMinor??null,maxCalls:b.maxCalls??20,maxRepairs:b.maxRepairs??1,maxRecoveries:b.maxRecoveries??3,maxRelays:b.maxRelays??2,deadlineAt:b.deadlineAt??null};
 if(!/^[A-Z]{3}$/.test(budget.currency)||[budget.capMinor??0,budget.maxCalls,budget.maxRepairs,budget.maxRecoveries,budget.maxRelays].some(x=>!Number.isSafeInteger(x)||x<0)||budget.maxRepairs>3||budget.maxCalls<1||budget.maxCalls>40||(budget.deadlineAt!==null&&!Number.isFinite(Date.parse(budget.deadlineAt))))conflict('预算、截止时间或次数不合法');
 if(s.projectId && projectId!==s.projectId)conflict('项目不匹配');
 return {projectId,goal:text(s.goal),employeeIds:strings(s.employeeIds),roles:strings(s.roles,2),acceptance:strings(s.acceptance),budget,autoRelay:s.autoRelay===true,unknownCostAccepted:s.unknownCostAccepted===true};
}
function normalize(steps:TeamStep[],scope:TeamScope){
 if(!Array.isArray(steps)||!steps.length||steps.length>50)conflict('需要 1 到 50 个步骤');
 const clean=steps.map(s=>({id:text(s.id),employeeId:text(s.employeeId),title:text(s.title),moduleId:s.moduleId,reasons:Array.isArray(s.reasons)?s.reasons.map(text):[s.reason].filter(Boolean),historySamples:Number.isSafeInteger(s.historySamples)&&s.historySamples!>=0?s.historySamples:0,role:text(s.role??"开发"),prompt:text(s.prompt??s.title),acceptance:strings(s.acceptance??scope.acceptance),dependsOn:strings(s.dependsOn,0),reason:String(s.reason??'按选择范围安排')}));
 strings(clean.map(s=>s.id));
 const seen=new Set<string>();
 for(const step of clean){
  if(!scope.employeeIds.includes(step.employeeId))conflict('执行器超出范围');
  const next=clean.find(s=>!seen.has(s.id)&&s.dependsOn.every(id=>seen.has(id)));
  if(!next)conflict('依赖缺失或循环');seen.add(next.id);
 }
 return clean;
}
export function createTeamOrchestrator({repository:repo,ports,execution,context,globalStop}:Dependencies){
 const busy=new Map<string,AbortController>();
 function compile(scope:TeamScope,steps:TeamStep[],warnings:string[]=[]):TeamPlan {
  const clean=normalize(steps,scope);
  const fingerprint=createHash('sha256').update(JSON.stringify([scope,clean,execution.authorize(scope)])).digest('hex');
  const plan:TeamPlan={scope,steps:clean,warnings,mode:'local_rules',modelCost:false,fingerprint};
  if(ports.plan.validateTeamPlan(structuredClone(plan),structuredClone(scope))===false)conflict('计划未通过校验');
  return plan;
 }
 async function preview(projectId:string,input:TeamScope){
  const scope=scopeOf(projectId,input);execution.authorize(scope);
  const result=await ports.plan.createTeamPlan({...structuredClone(scope),mode:'local_rules'},context,globalStop.signal());
  if(result.mode!=='local_rules')conflict('仅允许本地规则预览');
  return compile(scope,result.steps,result.warnings);
 }
 function create(projectId:string,input:TeamPlan){
  globalStop.assertOpen();const plan=compile(scopeOf(projectId,input.scope),input.steps);
  const run:TeamSnapshot={...plan,id:randomUUID(),projectId,revision:1,stopRevision:globalStop.state().revision,phase:transition(transition('draft','preview'),'ready'),counts:{calls:0,repairs:0,recoveries:0,relays:0},reason:'',createdAt:Date.now(),updatedAt:Date.now()};
  repo.save(run,'draft');return run;
 }
 function verify(run:TeamSnapshot){
  globalStop.assertOpen();
  if(compile(run.scope,run.steps).fingerprint!==run.fingerprint)conflict('授权或范围变化，请重新预览确认');
 }
 function recoveryScope(run:TeamSnapshot,taskId:string,settled=false){return {projectId:run.projectId,teamRunId:run.id,taskId,scopeRevision:run.revision,originalRunSettled:settled};}
 function invalidate(run:TeamSnapshot){
  run.revision++;
  const task=run.steps.find(s=>s.id===run.current)?.taskId;
  if(task)ports?.recovery.service.cancelScope(recoveryScope(run,task),'范围已变化或人工介入');
 }
 function ask(run:TeamSnapshot,reason:string){invalidate(run);run.phase=transition(run.phase,'ask');run.reason=reason;run.restartHold=false;repo.save(run,'ask',reason);}
 function limit(run:TeamSnapshot,more=1){
  const b=run.scope.budget;
  if(b.deadlineAt&&Date.parse(b.deadlineAt)<=Date.now())return '已到截止时间';
  if(run.counts.calls+more>b.maxCalls)return '调用次数不足';
  if(b.capMinor!==null||!run.scope.unknownCostAccepted)return '费用未知，无法保证金额上限，请修改预算并重新确认或停止';
  return '';
 }
 function schedule(run:TeamSnapshot,step:TeamStep,kind:Kind,instruction='',employeeId=step.employeeId,delay=0,attemptId?:number,relayApproval?:string,relayAuto?:boolean){
  const reason=limit(run);if(reason)return ask(run,reason);
  if(!run.scope.employeeIds.includes(employeeId))conflict('候选未授权');
  const action={attemptId,relayApproval,...(relayAuto?{relayAuto:true}:{}),stepId:step.id,employeeId,instruction,kind,dueAt:Date.now()+delay,revision:run.revision,stopRevision:run.stopRevision};
  repo.save(run,'planned',kind+' '+instruction,action);
 }
 function source(run:TeamSnapshot,step:TeamStep):Source{return {projectId:run.projectId,teamRunId:run.id,stepId:step.id,scope:structuredClone(run.scope),step:structuredClone(step),taskId:step.taskId!,message:execution.status(step.taskId!,run.projectId).message};}
 function inactive(run:TeamSnapshot){
  for(const s of run.steps)if(s.taskId&&!s.passed){
   const {state,settled}=execution.status(s.taskId,run.projectId);
   if(!settled||!['failed','cancelled','completed','accepted','rejected','needs_revision'].includes(state))conflict('原运行尚未确认结束');
  }
 }
 function relayDigest(run:TeamSnapshot,step:TeamStep,p:RelayPreview,revision:number){
  return createHash('sha256').update(JSON.stringify([run.id,revision,step.id,step.taskId,globalStop.state().revision,p.employeeId,p.executorVersion,p.fingerprint,p.source,p.mandatory,p.draft,p.confirmReason,p.requiresConfirmation])).digest('hex');
 }
 async function previewRelay(id:string,employeeId:string){
  const run=repo.get(id),step=readyStep(run.steps);
  if(run.phase!=='awaiting_decision'||!step?.taskId||step.employeeId===employeeId||!run.scope.employeeIds.includes(employeeId))conflict('请先选择可接力的目标员工');
  verify(run);inactive(run);
  const signal=globalStop.signal();
  const preview=await ports.relay.prepareRelay({...source(run,step),employeeId},{...context,signal});
  signal.throwIfAborted();
  if(preview.kind!=='relay'||preview.employeeId!==employeeId||repo.get(id).revision!==run.revision)conflict('接力预览已变化');
  const {source:origin,mandatory,draft,confirmReason}=preview;
  return {origin,mandatory,draft,confirmReason,employeeId,relayApproval:relayDigest(run,step,preview,run.revision)};
 }
 async function dispatch(run:TeamSnapshot,step:TeamStep,a:Action,signal:AbortSignal){
  if(!repo.claim(run,a))return;
  function recheck(){
   signal.throwIfAborted();globalStop.assertOpen();
   const current=repo.get(run.id);
   if(current.phase!==run.phase||current.revision!==a.revision||globalStop.state().revision!==a.stopRevision)conflict('领取版本已过期');
   verify(current);inactive(current);if(limit(current))conflict('预算已变化');
  }
  if(a.attemptId!==undefined){
   const scope=recoveryScope(run,step.taskId!,execution.status(step.taskId!,run.projectId).settled);
   const claimed=ports.recovery.service.claimDue(new Date().toISOString(),scope);
   if(!claimed||claimed.id!==a.attemptId||claimed.stopRevision!==a.stopRevision||claimed.scopeRevision!==a.revision||claimed.decision.kind!==a.kind)return ask(run,'恢复动作已失效');
  }
  recheck();
  if(a.kind==='relay'){
   const prepared=await ports.relay.prepareRelay({...source(run,step),employeeId:a.employeeId},{...context,signal});
   recheck();
   if(prepared.kind!=='relay'||prepared.employeeId!==a.employeeId||run.counts.relays>=run.scope.budget.maxRelays)return ask(run,'接力目标或次数已变化');
   if(a.attemptId!==undefined||a.relayAuto===true){
    if(!run.scope.autoRelay||prepared.requiresConfirmation!==false)return ask(run,'接力费用或权限需要确认');
   }else if(a.relayApproval!==relayDigest(run,step,prepared,run.revision-1))return ask(run,'接力内容或授权已变化，请重新生成接力预览');
   a.relay=prepared;
  }
  verify(run);inactive(run);
  const reason=limit(run);if(reason)return ask(run,reason);
  await execution.execute(run,step,a,id=>{
   recheck();
   if(limit(run))conflict('预算或时间已变化');
   if(run.phase!=='running')run.phase=transition(run.phase,'dispatch');
   run.counts.calls++;
   if(a.kind==='repair')run.counts.repairs++;
   if(a.kind==='relay')run.counts.relays++;
   if(['retry','narrow'].includes(a.kind))run.counts.recoveries++;
   step.taskId=id;step.employeeId=a.employeeId;run.current=step.id;run.candidate=undefined;
   run.fingerprint=compile(run.scope,run.steps).fingerprint;
   repo.bind(run,a,id);
  },signal);
 }
 async function review(run:TeamSnapshot,step:TeamStep,signal:AbortSignal,manual=false){
  const count=run.scope.roles.length,reason=limit(run,count);if(reason)return ask(run,reason);
  await execution.verifyChecks?.(run,step,()=>{signal.throwIfAborted();verify(run);});
  signal.throwIfAborted();
  const evidence=await execution.freeze(run,step);signal.throwIfAborted();verify(run);
  function freezeContext(data:typeof evidence):Frozen {
   const changedFiles=data.files,diffText=data.diff;
   const deliveryFingerprint=ports.review.computeEvidenceFingerprint({changedFiles,diffText});
   return {projectId:run.projectId,taskId:data.taskId,changedFiles,diffText,deliveryFingerprint,capturedAt:new Date().toISOString(),authorIdentity:{employeeId:data.author,runtime:data.runtime,model:data.model},testResults:data.checks.filter(c=>c.exitCode!==null).map(c=>({command:c.command,exitCode:c.exitCode!,passed:c.exitCode===0,summary:'退出码 '+c.exitCode}))};
  }
  const frozen=freezeContext(evidence),fp=frozen.deliveryFingerprint,contextFp=ports.review.computeContextFingerprint(frozen);
  // 测试结果包含在上下文指纹里：代码 diff 未变但测试由败转胜时必须允许进入复审。
  if(!fp||(!manual&&contextFp===step.lastEvidence))return ask(run,'证据未变化，不能重复使用旧结论');
  // 真实 reviewDelivery 对未通过的检查直接返回空报告；在调用前先给出可读原因并做有限返工。
  const failed=evidence.checks.filter(c=>c.exitCode!==null&&c.exitCode!==0),missing=evidence.checks.filter(c=>c.exitCode===null);
  if(!evidence.checks.length||failed.length||missing.length){
   const detail=failed.length?`测试未通过：${failed.map(c=>c.command+'（退出码 '+c.exitCode+'）').join('、')}`:missing.length?`检查缺少退出码：${missing.map(c=>c.command).join('、')}`:'缺少测试证据：没有检查退出码';
   const remaining=run.scope.budget.maxRepairs-run.counts.repairs;
   const result=remaining>0&&failed.length?{action:'repair' as const,reason:detail}:{action:'arbitrate' as const,reason:failed.length?detail+'；返工次数已用完，请修复后复审或接受风险':detail+'，请核对检查配置或接受风险'};
   step.lastEvidence=contextFp;
   const {files,checks,diff}=evidence;
   const summary={files,checks,added:diff.match(/^\+(?!\+\+)/gm)?.length??0,deleted:diff.match(/^-(?!--)/gm)?.length??0,reports:[],result};
   if(result.action==='repair')run.phase=transition(run.phase,'repair');
   else {invalidate(run);run.phase=transition(run.phase,'ask');run.reason=result.reason;}
   repo.save(run,'review',result.reason,undefined,{taskId:step.taskId!,fingerprint:fp,summary});
   if(result.action==='repair')schedule(run,step,'repair',result.reason);
   return;
  }
  const reviewers=execution.reviewers(run,step.employeeId);
  const policy={reviewers,currentEvidenceFingerprint:fp,currentContextFingerprint:contextFp,callBudget:run.scope.budget.maxCalls-run.counts.calls,maxRepairs:run.scope.budget.maxRepairs,repairRound:run.counts.repairs,minReviews:count};
  const end=globalStop.trackReview(run.id);
  try{
   const reviewer=execution.reviewer(run);
   const reports=await ports.review.reviewDelivery(frozen,policy,{runReviewer:async(request,child)=>{
    signal.throwIfAborted();child.throwIfAborted();verify(run);
    if(limit(run)||request.evidenceFingerprint!==fp||!reviewers.some(r=>r.employeeId===request.reviewer.employeeId))conflict('审查范围或预算已变化');
    run.counts.calls++;repo.save(run,'review-start',request.reviewer.id);
    return reviewer(request,AbortSignal.any([signal,child]));
   }},signal);signal.throwIfAborted();
   const latest=await execution.freeze(run,step);signal.throwIfAborted();verify(run);
   const current=reports.filter(r=>r.evidenceFingerprint===fp&&r.contextFingerprint===policy.currentContextFingerprint);
   const verdict=ports.review.adjudicateReviews(current,policy);
   const votes:Review[]=current.map(r=>({role:r.lens,verdict:r.verdict==='approve'?'pass':r.verdict==='changes_requested'?'repair':'arbitrate',findings:[]}));
   const result=judge(votes,{action:verdict.kind,reason:verdict.reason??(verdict.kind==='pass'?'交叉审查通过':JSON.stringify(verdict.findings))},run.scope.roles,latest.fingerprint===evidence.fingerprint&&ports.review.computeContextFingerprint(freezeContext(latest))===policy.currentContextFingerprint,run.scope.budget.maxRepairs-run.counts.repairs);
   if(!current.length)result.reason='审查超时、有效审查不足或证据已变化，请核对后复审';
   step.lastEvidence=contextFp;
   const {files,checks,diff}=evidence;
   const summary={files,checks,added:diff.match(/^\+(?!\+\+)/gm)?.length??0,deleted:diff.match(/^-(?!--)/gm)?.length??0,reports:current.map(r=>({...r,rawExcerpt:undefined})),result};
   if(result.action==='pass'){step.passed=true;run.phase=transition(run.phase,'pass');run.current=undefined;}
   else if(result.action==='repair')run.phase=transition(run.phase,'repair');
   else {invalidate(run);run.phase=transition(run.phase,'ask');run.reason=result.reason;}
   repo.save(run,'review',result.reason,undefined,{taskId:step.taskId!,fingerprint:fp,summary});
   if(result.action==='repair')schedule(run,step,'repair',result.reason);
  }finally{end();}
 }
 async function recover(run:TeamSnapshot,step:TeamStep,signal:AbortSignal){
  const input=source(run,step),state=execution.status(input.taskId,run.projectId),b=run.scope.budget;
  const scope=recoveryScope(run,input.taskId,state.settled);
  let attempt;
  try{attempt=ports.recovery.service.evaluate(scope,{...input,runId:state.runId,errorText:state.message,exitCode:state.exitCode,runStatus:state.state,costUnknown:true,failedTestCommands:state.failedTestCommands},{maxRecoveries:b.maxRecoveries,maxRelays:b.maxRelays,budgetHardLimit:b.capMinor!==null,allowRelay:true});}
  catch(err){if(err instanceof Error&&err.message==='恢复版本已过期'){repo.save(repo.get(run.id),'debug','忽略过期恢复评估');return;}throw err;}
  const decision=attempt.decision;
  if(decision.kind==='stop')return interrupt(run,'stop',decision.reason);
  if(!state.settled)return ask(run,'原运行未确认结束');
  const target=await ports.relay.recommendRelay(input,{...context,signal});signal.throwIfAborted();verify(run);
  run.candidate=target&&target.employeeId!==step.employeeId&&run.scope.employeeIds.includes(target.employeeId)?target.employeeId:undefined;
  if(run.scope.autoRelay&&run.candidate&&run.counts.relays<b.maxRelays){
   let prepared;
   try{prepared=await ports.relay.prepareRelay({...source(run,step),employeeId:run.candidate},{...context,signal});}
   catch(error){if(signal.aborted)throw error;}
   signal.throwIfAborted();verify(run);
   if(prepared?.kind==='relay'&&prepared.employeeId===run.candidate){
    if(prepared.requiresConfirmation!==false)return ask(run,prepared.confirmReason||'接力费用或权限需要确认');
    // 一次故障只留一个副作用动作：撤销刚生成的恢复计划，改走免确认的自动接力。
    ports.recovery.service.cancelScope(scope,'已满足自动接力条件，撤销旧恢复计划');
    run.phase=transition(run.phase,'failure');
    schedule(run,step,'relay',prepared.confirmReason||'已满足自动接力条件',run.candidate,0,undefined,undefined,true);
    return;
   }
  }
  if(decision.kind==='manual')return ask(run,decision.reason);
  if(decision.kind==='relay')return ask(run,run.candidate?'建议接力到 '+run.candidate:decision.reason);
  if(!['retry','narrow'].includes(decision.kind)||b.maxRecoveries-run.counts.recoveries<=0)return ask(run,decision.reason);
  run.phase=transition(run.phase,'failure');
  schedule(run,step,decision.kind,decision.scope?.join('；')??decision.reason,step.employeeId,Math.max(0,Date.parse(attempt.scheduledAt)-Date.now()),attempt.id);
 }
 async function tick(run:TeamSnapshot,signal:AbortSignal){
  if(run.stopRevision!==globalStop.state().revision)return interrupt(run,'pause');
  verify(run);
  const step=readyStep(run.steps);
  if(!step){run.phase=transition(run.phase,'finish');repo.save(run,'delivery');return;}
  run.current=step.id;
  const pending=repo.pending(run.id);
  if(pending?.status==='claimed'||(!pending&&run.phase!=='running'))return ask(run,'操作中断，需核对现场');
  if(!pending&&!step.taskId)schedule(run,step,'dispatch');
  const action=repo.pending(run.id)?.action;
  if(action)return dispatch(run,step,action,signal);
  if(!step.taskId)return;
  const {state}=execution.status(step.taskId,run.projectId);
  if(['running','queued','starting','awaiting_approval'].includes(state))return;
  if(state==='failed')return recover(run,step,signal);
  if(!['completed','accepted'].includes(state)||!execution.status(step.taskId,run.projectId).settled)return ask(run,'请核实原任务状态 '+state);
  run.phase=transition(run.phase,'complete');repo.save(run,'complete');await review(run,step,signal);
 }
 function interrupt(run:TeamSnapshot,type:string,reason?:string){
  if(run.phase==='paused'&&type==='pause')return;
  run.phase=transition(run.phase,type);invalidate(run);run.reason=reason??(globalStop.state().revision!==run.stopRevision?'全局急停':'用户中止');run.restartHold=false;
  busy.get(run.id)?.abort();repo.save(run,type,run.reason);execution.cancel(run);
 }
 function reassigned(run:TeamSnapshot,stepId:string|undefined,employeeId:string|undefined){
  if(!run.steps.some(s=>s.id===stepId))throw Object.assign(new Error('步骤不存在'),{statusCode:404});
  const id=typeof employeeId==='string'?employeeId.trim():'';
  if(!id||!run.scope.employeeIds.includes(id))throw Object.assign(new Error('执行器不在已授权范围'),{statusCode:400});
  try{execution.authorize({...run.scope,employeeIds:[id]});}
  catch{throw Object.assign(new Error('执行器不可用或未授权'),{statusCode:400});}
  return run.steps.map(s=>s.id===stepId?{...s,employeeId:id}:s);
 }
 function restore(run:TeamSnapshot){
  const step=readyStep(run.steps),status=step?.taskId?execution.status(step.taskId,run.projectId):null;
  if(status&&!['completed','accepted'].includes(status.state)){
   if(!status.settled||!['cancelled','failed','rejected','needs_revision'].includes(status.state)){
    const reason=status.state==='unknown'?'原任务进程状态未知，请先在原任务面板停止并确认退出，或选择换人/接力':`原任务状态 ${status.state} 尚未确认结束，请先在原任务面板停止并确认退出，或选择换人/接力`;
    run.reason=reason;repo.save(run,'resume-blocked',reason);return;
   }
   // 已确认结束的取消/失败任务：清掉旧中断绑定，让 tick 重新派一次，避免再弹回旧状态。
   step!.taskId=undefined;
  }
  const reason=limit(run);if(reason){run.reason=reason;repo.save(run,'resume-blocked',reason);return;}
  run.phase=transition(run.phase,'restore');run.stopRevision=globalStop.state().revision;run.revision++;run.reason='';run.restartHold=false;run.current=undefined;run.candidate=undefined;repo.save(run,'resume');
 }
 function command(run:TeamSnapshot,c:Command){
  if(c.revision!==run.revision)conflict('运行版本已变化');
  if(c.type==='revise'||(c.type==='reassign'&&run.phase==='awaiting_confirmation')){
   const plan=c.type==='revise'?c.plan!:{scope:run.scope,steps:reassigned(run,c.stepId,c.employeeId)};
   inactive(run);
   const fresh=compile(scopeOf(run.projectId,plan.scope),plan.steps);
   invalidate(run);Object.assign(run,fresh,{phase:transition(transition(run.phase,'revise'),'ready'),current:undefined,candidate:undefined,reason:'',restartHold:false});
   repo.save(run,c.type);return;
  }
  verify(run);
  if(c.type==='confirm'||c.type==='resume'){
   if(c.fingerprint!==run.fingerprint)conflict('计划指纹已失效');
   if(c.type==='resume'&&run.phase==='awaiting_decision'){
    if(run.restartHold!==true)conflict('请使用待决定区域的确认修复、复审、接力或接受当前结果等明确决定');
    restore(run);return;
   }
   const from=run.phase;
   run.phase=transition(run.phase,c.type);run.stopRevision=globalStop.state().revision;run.revision++;run.reason='';run.restartHold=false;repo.save(run,c.type);
   if(c.type==='resume'&&from==='paused'&&run.current)ask(run,'已取消旧动作，请核实现场并选择下一步');
   return;
  }
  if(run.phase!=='awaiting_decision')conflict('当前无待决策事项');
  if(c.action==='stop'){interrupt(run,'stop');return 'stop';}
  inactive(run);
  const step=readyStep(run.steps);if(!step)conflict('无可操作步骤');
  const action=c.type==='reassign'?'relay':c.action;
  if(action==='accept'&&c.acknowledgeRisk!==true)conflict('需显式确认剩余风险');
  if(!action||!['accept','repair','relay','review'].includes(action))conflict('请选择决策');
  if(action==='relay'&&(!step.taskId||!c.employeeId||c.employeeId===step.employeeId||!run.scope.employeeIds.includes(c.employeeId)||run.counts.relays>=run.scope.budget.maxRelays))conflict('接力目标或次数不合法');
  if(action==='relay'&&(typeof c.relayApproval!=='string'||!/^[a-f0-9]{64}$/.test(c.relayApproval)))conflict('请先预览并确认本次接力内容');
  if(action==='review'&&(!step.taskId||execution.status(step.taskId,run.projectId).state!=='completed'))conflict('需要已完成任务');
  const instruction=action==='repair'?text(c.direction!):'';
  run.phase=transition(run.phase,action);invalidate(run);run.stopRevision=globalStop.state().revision;run.reason='';run.restartHold=false;repo.save(run,'decision',action+' '+instruction);
  if(action==='repair'||action==='relay')schedule(run,step,action,instruction,c.employeeId&&action==='relay'?c.employeeId:step.employeeId,0,undefined,action==='relay'?c.relayApproval:undefined);
  return action;
 }
 async function advance(id:string,c:Command){
  const run=repo.get(id);
  if(['pause','stop'].includes(c.type)){interrupt(run,c.type==='pause'?'pause':'stop');return run;}
  globalStop.assertOpen();
  if(busy.has(id)){if(c.type==='tick')return run;conflict('正在推进，请稍后再试');}
  const controller=new AbortController();busy.set(id,controller);
  const signal=AbortSignal.any([controller.signal,globalStop.signal()]);
  let reviewing=false;
  try{
   if(c.type==='tick'){
    if(['running','reviewing','repairing','recovering'].includes(run.phase))await tick(run,signal);
   }else if(command(run,c)==='review'){reviewing=true;await review(run,readyStep(run.steps)!,signal,true);}
  }catch(err){
   if(!signal.aborted){
    if(c.type!=='tick'&&!reviewing)throw err;
    console.error('[team-autonomy] advance/tick 异常', run.id, err);
    const failure=err as {code?:string;teamReason?:string};
    const advice:Record<string,string>={RELAY_STALE:'授权或现场已变化，请重新生成接力预览',RELAY_GIT_UNVERIFIED:'Git 清单不完整，请到 Git 面板核查',RELAY_CONFLICT:'交接存在冲突，请先核对 Git 状态',STOP_UNVERIFIED:'原运行尚未确认结束，请查看原运行',RELAY_SENSITIVE_CONTEXT:'强制约束含敏感信息，请清理后重新预览'};
    const summary=errorSummary(err,advice);
    ask(repo.get(id),failure.teamReason||advice[failure.code??'']||(summary?`执行异常：${summary}`:'执行、授权或证据检查异常，请核对现场'));
   }
  }finally{busy.delete(id);}
  return repo.get(id);
 }
 function reconcile(){
  // 进程重启后不自动续跑上个进程遗留的未确认动作：升级版本、撤销恢复计划并转人工核实。
  for(const run of repo.list()){
   if(!['running','reviewing','repairing','recovering'].includes(run.phase))continue;
   run.revision++;
   for(const step of run.steps)if(step.taskId)ports?.recovery.service.cancelScope(recoveryScope(run,step.taskId),'服务已重启，撤销旧恢复计划');
   run.phase=transition(run.phase,'ask');
   run.reason='服务已重启，已暂停旧恢复计划，请核实现场后点击恢复继续';
   run.restartHold=true;
   repo.save(run,'restart',run.reason);
   execution.cancel(run);
  }
 }
 return {preview,previewRelay,create,advance,verify,reconcile};
}
