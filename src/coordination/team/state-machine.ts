import type {Action,Decision,Incident,Recovery,TeamPhase,TeamStep,Review} from './contracts.js';
const transitions={
 draft:{preview:'planning'},planning:{ready:'awaiting_confirmation'},awaiting_confirmation:{confirm:'running'},
 running:{complete:'reviewing',failure:'recovering',finish:'awaiting_delivery'},reviewing:{pass:'running',repair:'repairing'},
 repairing:{dispatch:'running'},recovering:{dispatch:'running'},awaiting_decision:{repair:'repairing',relay:'recovering',review:'reviewing',accept:'awaiting_delivery',restore:'running'},
 paused:{resume:'running'},awaiting_delivery:{},stopped:{}
} as const;
export function transition(phase:TeamPhase,event:string):TeamPhase {
 if(phase!=='stopped'){
  if(event==='stop')return 'stopped';
  if(event==='revise')return 'planning';
  if(phase!=='awaiting_delivery' && event==='ask')return 'awaiting_decision';
  if(['running','recovering','repairing','reviewing'].includes(phase)&&event==='pause')return 'paused';
 }
 const next=(transitions[phase] as Record<string,TeamPhase>)[event];
 if(!next || !Object.hasOwn(transitions[phase],event))throw Object.assign(new Error('当前阶段不能执行此操作'),{statusCode:409});
 return next;
}
export function readyStep(steps:TeamStep[]) {
 const passed=new Set(steps.filter(s=>s.passed).map(s=>s.id));
 return steps.find(s=>!s.passed&&s.dependsOn.every(x=>passed.has(x)));
}
export function judge(reports:Review[],decision:Decision,roles:string[],changed:boolean,remaining:number):Decision {
 if(!changed)return {action:'arbitrate',reason:'审查期间交付证据已变化，旧审查报告已作废，请重新发起审查'};
 if(!roles.every(role=>reports.some(r=>r.role===role)))return {action:'arbitrate',reason:'审查报告未覆盖全部审查视角'};
 if(decision.action==='repair' && remaining<=0)return {action:'arbitrate',reason:'返工次数已用完'};
 if(reports.some(r=>r.verdict==='arbitrate'||(decision.action==='pass'&&r.verdict!=='pass')))return {action:'arbitrate',reason:decision.reason||'存在未解决的审查意见'};
 return decision;
}
export function recoveryChoice(incident:Incident,decision:Recovery,auto:boolean,candidate:string|undefined,remaining:number,relays:number){
 if(decision.action==='stop'||decision.action==='ask')return 'ask';
 if(decision.action==='relay'||['rate_limit','quota'].includes(incident.kind))return auto&&candidate&&relays>0?'relay':'ask';
 return remaining>0 && ['retry','narrow'].includes(decision.action)?decision.action:'ask';
}
export function actionable(a:Action,revision:number,stopRevision:number,now:number){return a.revision===revision&&a.stopRevision===stopRevision&&a.dueAt<=now;}
