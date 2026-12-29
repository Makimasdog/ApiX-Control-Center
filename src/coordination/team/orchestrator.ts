import {createHash,randomUUID} from 'node:crypto';
import type {TeamPlan,TeamStep,TeamScope,TeamSnapshot,Ports,Context,ExecutionAdapter,Kind,Action,Source,Frozen,Review,RelayPreview} from './contracts.js';
import {conflict,type Repository} from './repository.js';
import {transition,readyStep,judge} from './state-machine.js';
interface Dependencies {repository:Repository;ports:Ports;execution:ExecutionAdapter;context:Context;globalStop:{assertOpen():void;state():{revision:number;paused?:number};signal():AbortSignal;trackReview(id:string):()=>void}}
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
const reviewerRuntime=new Set(['pi','claude']);
const reviewerName=/审查|复核|review/i;
// 默认分工把审查步骤派给 pi/claude 审查员时，团队交叉审查会因排除作者而少一名审查者；仅在预览层改派给非 pi/claude 开发成员，create/revise 的用户选择不受影响。
function preferDeveloperAuthors(scope:TeamScope,steps:TeamStep[],members:{id:string;name?:string;runtime?:string}[]){
 const inScope=members.filter(m=>scope.employeeIds.includes(m.id));
 const developers=inScope.filter(m=>!reviewerRuntime.has(m.runtime??''));
 if(!developers.length)return steps;
 const preferred=developers.find(m=>/开发|实现|工程|developer|engineer|implementation/i.test(m.name??''))??developers[0];
 if(!preferred)return steps;
 const runtime=new Map(inScope.map(m=>[m.id,m.runtime??'']));
 const names=new Map(inScope.map(m=>[m.id,m.name??'']));
 const reason='默认由开发负责人执行，独立审查员留给交叉审查';
 return steps.map(step=>{
  const isReviewer=runtime.has(step.employeeId)&&reviewerRuntime.has(runtime.get(step.employeeId)!)&&(reviewerName.test(names.get(step.employeeId)!)||reviewerName.test(step.role??''));
  return isReviewer&&step.employeeId!==preferred.id?{...step,employeeId:preferred.id,reasons:[reason],reason}:step;
 });
}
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
  return compile(scope,preferDeveloperAuthors(scope,result.steps,result.members??[]),result.warnings);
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
  if(b.capMinor!==null)return '已设置硬金额上限，但费用未知无法保证不超支，本次尚未调用模型、未执行任何步骤。请点「重新规划」将「金额上限」留空（可保留调用次数等上限）后重新确认，或选择「停止任务」';
  if(!run.scope.unknownCostAccepted)return '费用未知且未确认接受，本次尚未调用模型、未执行任何步骤。请点「重新规划」勾选「我接受实际费用未知…」并保持「金额上限」留空后重新确认，或选择「停止任务」';
  return '';
 }
 function schedule(run:TeamSnapshot,step:TeamStep,kind:Kind,instruction='',employeeId=step.employeeId,delay=0,attemptId?:number,relayApproval?:string,relayAuto?:boolean,manualRetry?:boolean){
  const reason=limit(run);if(reason)return ask(run,reason);
  if(!run.scope.employeeIds.includes(employeeId))conflict('候选未授权');
  const action={attemptId,relayApproval,...(relayAuto?{relayAuto:true}:{}),...(manualRetry?{manualRetry:true}:{}),stepId:step.id,employeeId,instruction,kind,dueAt:Date.now()+delay,revision:run.revision,stopRevision:run.stopRevision};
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
 // 人主动接力：故障证据不足时仍可生成人工确认交接，但运行未确认结束或次数用尽一律拒绝。
 function manualRelayPreview(run:TeamSnapshot,step:TeamStep,employeeId:string,evidence:{files:string[];checks:{command:string;exitCode:number|null}[]},executorVersion:number,revision:number,confirmReason='由你主动发起接力（非自动故障触发），请核对交接内容后确认'){
  const failed=evidence.checks.filter(c=>c.exitCode===null||c.exitCode!==0);
  const checksText=failed.length?failed.map(c=>`${c.command}（退出码 ${c.exitCode??'未知'}）`).join('、'):'当前步骤没有失败或缺少退出码的检查记录';
  const acceptance=[...new Set([...(step.acceptance??[]),...run.scope.acceptance])];
  const files=evidence.files.slice(0,50);
  const source=`跨 Agent 接力 · 由用户主动发起 · 步骤 ${step.id} ${step.title??''} → ${employeeId}`;
  const draft=[`项目与步骤目标\n团队目标：${run.scope.goal}\n步骤：${step.id} · ${step.title??''}（当前负责人 ${step.employeeId} → 接手 ${employeeId}）`,`剩余验收要求\n${acceptance.map(item=>'· '+item).join('\n')}`,`失败的测试命令与退出码\n${checksText}`,`变更文件（${files.length} 项）\n${files.join('\n')||'未发现或未记录'}`].join('\n\n');
  const mandatory=[`接力授权边界（优先于任务正文，不能扩大权限）`,`团队目标：${run.scope.goal}`,`已授权执行器：${run.scope.employeeIds.join('、')}`,`验收条件：${acceptance.join('；')}`,'只执行本次接力任务，不重放已完成操作。'].join('\n');
  const fingerprint=createHash('sha256').update(JSON.stringify([run.id,revision,step.id,step.taskId,globalStop.state().revision,employeeId,executorVersion,source,mandatory,draft,confirmReason,true])).digest('hex');
  return {kind:'relay',source,mandatory,confirmReason,employeeId,executorVersion,fingerprint,draft,requiresConfirmation:true,manual:true} as RelayPreview;
 }
 function sameAuthorPreview(run:TeamSnapshot,step:TeamStep,employeeId:string,evidence:{files:string[];checks:{command:string;exitCode:number|null}[]},executorVersion:number,revision:number){
  return manualRelayPreview(run,step,employeeId,evidence,executorVersion,revision,'由你主动发起：重新派给当前负责人再试一次，请核对交接内容后确认');
 }
 function sameAuthorDigest(run:TeamSnapshot,step:TeamStep,employeeId:string,executorVersion:number,revision:number){
  return createHash('sha256').update(JSON.stringify([run.id,revision,step.id,step.taskId,employeeId,executorVersion])).digest('hex');
 }
 async function prepareRelayFor(run:TeamSnapshot,step:TeamStep,employeeId:string,signal:AbortSignal,revision:number){
  try{return await ports.relay.prepareRelay({...source(run,step),employeeId},{...context,signal});}
  catch(error){
   if(signal.aborted)throw error;
   const teamReason=String((error as {teamReason?:string})?.teamReason??'');
   if(!teamReason)throw error;
   const status=execution.status(step.taskId!,run.projectId);
   if(!['failed','cancelled','completed','accepted','rejected','needs_revision'].includes(status.state)||!status.settled)conflict('原任务进程尚未确认结束，请先停止原任务或确认退出后再接力');
   if(run.counts.relays>=run.scope.budget.maxRelays)conflict('已达到接力次数上限');
   if(/请先停止并核实原运行已结束|请先解决 Git 冲突|已达到接力次数上限|没有符合条件的其他已授权执行器|任务已接续或不支持接力/.test(teamReason))throw error;
   const version=execution.executorVersion?execution.executorVersion(run.projectId,employeeId):0;
   if(version<0)conflict('接力目标不可用或未授权');
   if(execution.manualRelayPreview)return execution.manualRelayPreview(run,step,employeeId);
   const evidence=await execution.freeze(run,step);signal.throwIfAborted();
   return manualRelayPreview(run,step,employeeId,evidence,version,revision);
  }
 }
 async function previewRelay(id:string,employeeId:string,stepId?:string){
  const run=repo.get(id),step=readyStep(run.steps);
  if(run.phase!=='awaiting_decision'||!step?.taskId||!run.scope.employeeIds.includes(employeeId))conflict('请先选择可接力的目标员工');
  if(stepId!==undefined&&stepId!==step.id)conflict('步骤不存在或不是当前步骤');
  verify(run);inactive(run);
  const signal=globalStop.signal();
  const sameAuthor=employeeId===step.employeeId;
  let preview:RelayPreview;
  if(sameAuthor){
   if(run.counts.recoveries>=run.scope.budget.maxRecoveries)conflict('恢复次数已用完');
   const version=execution.executorVersion?execution.executorVersion(run.projectId,employeeId):0;
   if(version<0)conflict('接力目标不可用或未授权');
   const evidence=await execution.freeze(run,step);signal.throwIfAborted();
   preview=sameAuthorPreview(run,step,employeeId,evidence,version,run.revision);
  }else preview=await prepareRelayFor(run,step,employeeId,signal,run.revision);
  signal.throwIfAborted();
  if(preview.kind!=='relay'||preview.employeeId!==employeeId||repo.get(id).revision!==run.revision)conflict('接力预览已变化');
  const {source:origin,mandatory,draft,confirmReason}=preview;
  return {origin,mandatory,draft,confirmReason,employeeId,relayApproval:sameAuthor?sameAuthorDigest(run,step,employeeId,preview.executorVersion,run.revision):relayDigest(run,step,preview,run.revision)};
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
   const prepared=await prepareRelayFor(run,step,a.employeeId,signal,a.revision-1);
   recheck();
   if(prepared.kind!=='relay'||prepared.employeeId!==a.employeeId||run.counts.relays>=run.scope.budget.maxRelays)return ask(run,'接力目标或次数已变化');
   if(a.attemptId!==undefined||a.relayAuto===true){
    if(!run.scope.autoRelay||prepared.requiresConfirmation!==false)return ask(run,'接力费用或权限需要确认');
   }else if(a.relayApproval!==relayDigest(run,step,prepared,run.revision-1))return ask(run,'接力内容或授权已变化，请重新生成接力预览');
   a.relay=prepared;
  }
  if(a.manualRetry){
   if(a.kind!=='retry'||a.employeeId!==step.employeeId)return ask(run,'接力目标已变化，请重新预览');
   if(run.counts.recoveries>=run.scope.budget.maxRecoveries)return ask(run,'恢复次数已用完');
   const version=execution.executorVersion?execution.executorVersion(run.projectId,a.employeeId):0;
   if(version<0)return ask(run,'接力目标不可用或未授权');
   if(a.relayApproval!==sameAuthorDigest(run,step,a.employeeId,version,a.revision-1))return ask(run,'接力内容或授权已变化，请重新生成接力预览');
   const evidence=await execution.freeze(run,step);signal.throwIfAborted();recheck();
   a.relay=sameAuthorPreview(run,step,a.employeeId,evidence,version,a.revision-1);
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
   const detail=failed.length?`测试未通过，未进入交叉审查：${failed.map(c=>c.command+'（退出码 '+c.exitCode+'）').join('、')}`:missing.length?`检查缺少退出码，未进入交叉审查：${missing.map(c=>c.command).join('、')}`:'缺少测试证据：没有检查退出码，未进入交叉审查';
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
  // 前置人数预检：审查者不足或视角多于可用审查者时直接停在待决定，不派发空审查也不烧调用预算。
  if(reviewers.length<2)return ask(run,`独立审查者不足（当前圈选执行器中，排除作者后仅有 ${reviewers.length} 名可用的 claude/pi 已授权成员，交叉审查至少需要 2 名且模型与作者不同）。请点「重新规划」在「已授权的执行器」中连同作者一起勾选至少 3 名成员（含 2 名审查成员）后重新确认；若步骤已保存，也可直接在下方「接力执行者」选其他成员后点「确认接力 / 换人」改换当前步骤负责人`);
  if(reviewers.length<run.scope.roles.length)return ask(run,`审查视角（${run.scope.roles.length} 项）多于可用审查者（${reviewers.length} 名），请减少视角或增加执行器勾选后重新确认`);
  const policy={reviewers,currentEvidenceFingerprint:fp,currentContextFingerprint:contextFp,callBudget:run.scope.budget.maxCalls-run.counts.calls,maxRepairs:run.scope.budget.maxRepairs,repairRound:run.counts.repairs,minReviews:2};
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
   let result:ReturnType<typeof judge>;
   if(!reports.length)result={action:'arbitrate',reason:`审查未返回有效报告（已派发 ${reviewers.length} 名审查者但未获有效响应，可能超时或执行器异常），请查看运行日志后重试或更换审查者`};
   else if(!current.length)result={action:'arbitrate',reason:'审查期间交付证据已变化，旧审查报告已作废，请重新发起审查'};
   else{
    result=judge(votes,{action:verdict.kind,reason:verdict.reason??(verdict.kind==='pass'?'交叉审查通过':'存在未解决的审查意见')},run.scope.roles,latest.fingerprint===evidence.fingerprint&&ports.review.computeContextFingerprint(freezeContext(latest))===policy.currentContextFingerprint,run.scope.budget.maxRepairs-run.counts.repairs);
    if(result.action==='arbitrate'){
     const findings:{severity?:string}[]=(verdict.findings??current.flatMap(r=>r.findings as {severity?:string}[])) as {severity?:string}[];
     const high=findings.filter(f=>f?.severity==='P0'||f?.severity==='P1').length;
     result.reason=[verdict.kind==='arbitrate'?verdict.reason:result.reason,high?`未解决 P0/P1 共 ${high} 项`:''].filter(Boolean).join('；');
    }
   }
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
  if(run.phase==='paused')return;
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
  const status=execution.status(step.taskId,run.projectId),{state}=status;
  // 暂停已解除时必须在任何状态分支前清理旧提示：恢复后队列快速跑完时 state 已是 completed，原分支不会进入。
  if(!status.runtimePause&&run.reason.startsWith('执行器运行时 ')&&run.reason.includes('已检查额度，恢复新启动')){
   run.reason='';repo.save(run,'runtime-resume','');
  }
  if(['running','queued','starting','awaiting_approval'].includes(state)){
   if(status.runtimePause){
    const msg=`执行器运行时 ${status.runtimePause.runtime} 已被限流安全暂停，当前任务在排队等待、不会自动启动。请点击「前往恢复运行时」到设置页点「已检查额度，恢复新启动」，恢复后队列会自动继续执行。`;
    if(run.reason!==msg){run.reason=msg;repo.save(run,'runtime-pause-wait',run.reason);}
   }
   return;
  }
  if(state==='failed')return recover(run,step,signal);
  if(!['completed','accepted'].includes(state)||!execution.status(step.taskId,run.projectId).settled)return ask(run,'请核实原任务状态 '+state);
  run.phase=transition(run.phase,'complete');repo.save(run,'check-start','执行结束，正在核对测试结果与准备交叉审查');await review(run,step,signal);
 }
 function interrupt(run:TeamSnapshot,type:string,reason?:string){
  if(run.phase==='paused'&&type==='pause')return;
  run.phase=transition(run.phase,type);invalidate(run);run.reason=reason??(globalStop.state().revision!==run.stopRevision?'全局急停':type==='pause'?'用户暂停':'用户中止');run.restartHold=false;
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
 // 暂停后恢复：原动作未确认结束就保持暂停等下一次点击；否则清掉旧任务绑定，下一轮 tick 重新派工当前步骤。
 function resumePaused(run:TeamSnapshot){
  const reason=limit(run);if(reason){run.reason=reason;repo.save(run,'resume-blocked',reason);return;}
  const step=readyStep(run.steps),status=step?.taskId?execution.status(step.taskId,run.projectId):null;
  if(status&&!status.settled){run.reason='原动作仍在停止确认中，请稍后再次点击「恢复并核对现场」';repo.save(run,'resume-blocked',run.reason);return;}
  if(step?.taskId)step.taskId=undefined;
  run.phase=transition(run.phase,'resume');run.stopRevision=globalStop.state().revision;run.revision++;run.reason='';run.restartHold=false;repo.save(run,'resume');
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
   if(c.type==='resume'&&run.phase==='paused'){resumePaused(run);return;}
   run.phase=transition(run.phase,c.type);run.stopRevision=globalStop.state().revision;run.revision++;run.reason='';run.restartHold=false;repo.save(run,c.type);
   return;
  }
  if(run.phase!=='awaiting_decision')conflict('当前无待决策事项');
  if(c.action==='stop'){interrupt(run,'stop');return 'stop';}
  inactive(run);
  const step=readyStep(run.steps);if(!step)conflict('无可操作步骤');
  const action=c.type==='reassign'?'relay':c.action;
  if(action==='accept'&&c.acknowledgeRisk!==true)conflict('需显式确认剩余风险');
  if(!action||!['accept','repair','relay','review'].includes(action))conflict('请选择决策');
  if((c.type==='reassign'||action==='relay')&&c.stepId!==undefined&&c.stepId!==step.id)conflict('步骤不存在或不是当前步骤');
  const sameAuthor=action==='relay'&&c.employeeId===step.employeeId;
  if(action==='relay'&&(!step.taskId||!c.employeeId||!run.scope.employeeIds.includes(c.employeeId)||(!sameAuthor&&run.counts.relays>=run.scope.budget.maxRelays)))conflict('接力目标或次数不合法');
  if(sameAuthor&&run.counts.recoveries>=run.scope.budget.maxRecoveries)conflict('恢复次数已用完');
  if(action==='relay'&&(typeof c.relayApproval!=='string'||!/^[a-f0-9]{64}$/.test(c.relayApproval)))conflict('请先预览并确认本次接力内容');
  if(action==='review'&&(!step.taskId||execution.status(step.taskId,run.projectId).state!=='completed'))conflict('需要已完成任务');
  const instruction=action==='repair'?text(c.direction!):'';
  run.phase=transition(run.phase,action);invalidate(run);run.stopRevision=globalStop.state().revision;run.reason='';run.restartHold=false;repo.save(run,'decision',action+' '+instruction);
  if(action==='repair'||action==='relay'){
   if(sameAuthor) schedule(run,step,'retry','用户指定原负责人重新尝试',step.employeeId,0,undefined,c.relayApproval,false,true);
   else schedule(run,step,action,instruction,c.employeeId&&action==='relay'?c.employeeId:step.employeeId,0,undefined,action==='relay'?c.relayApproval:undefined);
  }
  return action;
 }
 async function advance(id:string,c:Command){
  const run=repo.get(id);
  if(['pause','stop'].includes(c.type)){interrupt(run,c.type==='pause'?'pause':'stop');return run;}
  // 全局急停未解除时不能恢复团队派工：保持暂停并把原因写回运行，而不是抛错后用户看不到状态。
  if(c.type==='resume'&&run.phase==='paused'&&globalStop.state().paused){run.reason='全局急停尚未解除，请先恢复全局调度';repo.save(run,'resume-blocked',run.reason);return run;}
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
    const advice:Record<string,string>={RELAY_STALE:'授权或现场已变化，请重新生成接力预览',RELAY_GIT_UNVERIFIED:'Git 清单不完整，请到 Git 面板核查',RELAY_CONFLICT:'交接存在冲突，请先核对 Git 状态',STOP_UNVERIFIED:'原运行尚未确认结束，请查看原运行',RELAY_SENSITIVE_CONTEXT:'强制约束含敏感信息，请清理后重新预览',RELAY_UNAVAILABLE:'任务状态不支持接力或已接续，请在团队控制台核对原任务状态',RELAY_NOT_RECOMMENDED:'当前故障证据不足，请重新生成接力预览或人工决定'};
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
