import type {TeamSnapshot,DeliveryReport} from '../src/coordination/team/contracts.js';
import {labels,cost,escapeText as e} from './team-autonomy-model.js';
export const missingEvidenceReason=/缺少测试证据|检查缺少退出码/;
type Finding={severity?:string;path?:string;line?:number;evidence?:string;recommendation?:string};
type ReviewReportView={reviewerId?:string;lens?:string;model?:string;verdict?:string;findings?:Finding[]};
type ReviewEntry={reports?:ReviewReportView[];result?:{action?:string;reason?:string}};
const verdictLabels:Record<string,string>={approve:'通过',changes_requested:'需修改',inconclusive:'需核对'};
const severityLabels:Record<string,string>={P0:'P0 阻断',P1:'P1 严重',P2:'P2 一般',P3:'P3 建议'};
const eventLabels:Record<string,string>={draft:'创建草稿',confirm:'确认计划',dispatch:'派发任务',planned:'排入队列',review:'交叉审查','review-start':'审查调用',check:'测试检查','check-start':'执行后检查',ask:'等待决定',decision:'人工决定',pause:'暂停',resume:'恢复',stop:'停止',revise:'重新规划',relay:'接力',repair:'返工',complete:'阶段推进',delivery:'进入待交付',failure:'故障恢复',restore:'恢复',restart:'重启对账','resume-blocked':'恢复受阻',debug:'调试',pass:'审查通过'};
function findingLine(finding:Finding){
 const severity=severityLabels[finding.severity??'']??finding.severity??'未分级';
 const where=[finding.path,finding.line!=null?finding.line:undefined].filter(value=>value!==undefined&&value!=='').join(':');
 return `<li>${e(severity)}${where?` · ${e(where)}`:''}${finding.evidence?` · 证据：${e(finding.evidence)}`:''}${finding.recommendation?` · 建议：${e(finding.recommendation)}`:''}</li>`;
}
function reviewSummary(entry:ReviewEntry,names:Record<string,string>){
 const reports=entry.reports??[],reason=entry.result?.reason??'';
 if(!reports.length){
  if(!reason)return '';
  return `<div><p>裁决：${e(reason)}</p>${/测试未通过|缺少测试证据|检查缺少退出码/.test(reason)?'<p>本轮为测试检查未通过，未产生交叉审查发现。</p>':'<p>本轮未产生交叉审查发现。</p>'}</div>`;
 }
 const rows=reports.map(report=>{
  const counts={P0:0,P1:0,P2:0};
  for(const finding of report.findings??[]){const key=finding?.severity as keyof typeof counts|undefined;if(key&&key in counts)counts[key]++;}
  const name=report.reviewerId?(names[report.reviewerId]??report.reviewerId):'未知审查者';
  const findings=(report.findings??[]).map(findingLine);
  return `<li>审查者 ${e(name)}${report.reviewerId&&names[report.reviewerId]?`（${e(report.reviewerId)}）`:''}${report.model?` · 模型 ${e(report.model)}`:''}${report.lens?` · 视角 ${e(report.lens)}`:''} · 结论 ${e(verdictLabels[report.verdict??'']??report.verdict??'未知')} · 发现 P0 ${counts.P0} / P1 ${counts.P1} / P2 ${counts.P2} 项${findings.length?`<ul>${findings.join('')}</ul>`:''}</li>`;
 });
 return `<div><p>裁决：${e(reason||'未裁决')}</p><ul>${rows.join('')}</ul></div>`;
}
function namedNote(text:string,names:Record<string,string>){
 let out=text;
 for(const [id,name] of Object.entries(names))if(id.length>=16&&name)out=out.split(id).join(name);
 return out;
}
export function consoleView(run:TeamSnapshot,report:DeliveryReport,names:Record<string,string>={}){
 const phase=run.phase,waiting=phase==='awaiting_decision',active=['running','reviewing','recovering','repairing'].includes(phase),restore=waiting&&run.restartHold===true;
 const action=(key:string,label:string,extra='')=>`<button data-action="${key}"${extra}>${label}</button>`;
 const noEvidence=waiting&&missingEvidenceReason.test(run.reason??'');
 const remaining=run.steps.filter(s=>!s.passed).length;
 const budget=run.scope.budget;
 const reviewButton=noEvidence?action('review','先补充测试证据后再审查（当前缺少检查退出码）',' disabled title="当前缺少检查退出码，先补充测试证据后再审查"'):action('review','重新发起交叉审查');
 const acceptButton=noEvidence?action('accept',`结束整个团队任务并接受当前状态（剩余 ${remaining} 个步骤不再执行）`):action('accept','知悉未验证风险，接受待交付');
 const reviewBlocks=((report.reviews??[]) as ReviewEntry[]).map(entry=>reviewSummary(entry,names)).filter(Boolean).join('');
 return `<section><small>${labels[phase]} · 第 ${run.revision} 版</small><h2>${e(run.scope.goal)}</h2><p>${e(run.reason)}</p>
 <p>调用 ${run.counts.calls} / ${budget.maxCalls} · 返工 ${run.counts.repairs} / ${budget.maxRepairs} · 恢复 ${run.counts.recoveries} / ${budget.maxRecoveries} · 接力 ${run.counts.relays} / ${budget.maxRelays}</p>
 <p>${e(cost(report.costMinor,report.currency))} · ${Math.floor(report.elapsedMs/1000)} 秒</p>
 <ol>${run.steps.map(s=>`<li>${s.passed?'✓ ':''}${e(s.id)} · ${e(s.title)} → <span title="${e(s.employeeId)}">${e(names[s.employeeId]??s.employeeId)}</span><br>依赖 ${e(s.dependsOn.join(', ')||'无')} ${s.taskId?`<button data-task="${e(s.taskId)}">查看原运行</button>`:''}</li>`).join('')}</ol>
 ${waiting?`<label>指定修复方向<input id="team-direction" placeholder="填写修复方向（额外授权修复前必填）"></label><label>接力执行者<select id="team-candidate">${run.scope.employeeIds.map(id=>`<option value="${e(id)}" ${id===(run.candidate??run.steps.find(s=>s.id===run.current)?.employeeId)?'selected':''}>${e(names[id]??id)}${id===run.steps.find(s=>s.id===run.current)?.employeeId?'（当前负责人）':''}</option>`).join('')}</select></label><p><small>点击「额外授权一轮修复」前请先在上方填写修复方向。</small></p>`:''}
 ${noEvidence?'<p role="alert">当前缺少可识别的测试退出码：请先在「自主交付与验收命令」补充验收命令，或让执行者补充可识别的测试命令后再审查。重新发起交叉审查在此状态下不会产生新结论。</p>':''}
 <nav>${phase==='awaiting_confirmation'?action('confirm','确认计划'):''}${active?action('pause','暂停'):''}${active&&/已检查额度，恢复新启动/.test(run.reason??'')?action('runtime-settings','前往恢复运行时'):''}${phase==='paused'?action('resume','恢复并核对现场'):''}${restore?action('resume','核实后恢复'):''}
 ${waiting?action('repair','额外授权一轮修复')+action('preview-relay','重新生成接力预览')+action('git','前往 Git 面板核查')+action('reassign','确认接力 / 换人')+reviewButton+acceptButton+(noEvidence?action('autonomy-config','查看验收命令配置'):''):''}
 ${phase!=='stopped'&&!active?action('revise','重新规划'):''}${phase!=='stopped'?action('stop','停止任务'):''}</nav></section>
 <section><h3>交叉审查结果</h3>${reviewBlocks||'<p>尚无交叉审查结果</p>'}</section>
 <section><h2>交付报告</h2><p>${e(report.notice)}</p>${report.criteria.map(c=>`<p>${e(c.item)} · ${e(c.status)}</p>`).join('')}
 <p>${e(report.risks.join(' · '))}</p><p>变更文件 · ${e(report.files.join('、')||'尚无证据')}</p>
 ${report.checks.map(c=>`<p>${e(c.command)} · 退出码 ${e(c.exitCode??'未知')}</p>`).join('')}
 <details><summary>执行、接力与审查明细</summary><pre>${e(JSON.stringify({执行:report.history,交叉审查:report.reviews},null,2))}</pre></details>
 <ol>${report.events.map(v=>`<li>${e(new Date(v.at).toLocaleTimeString())} · ${e(labels[v.phase])} · ${e(namedNote(v.note||eventLabels[v.type]||v.type,names))}</li>`).join('')}</ol></section>`;
}
