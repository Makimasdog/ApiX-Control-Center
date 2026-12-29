import type {TeamSnapshot,DeliveryReport} from '../src/coordination/team/contracts.js';
import {labels,cost,escapeText as e} from './team-autonomy-model.js';
export const missingEvidenceReason=/缺少测试证据|检查缺少退出码/;
export function consoleView(run:TeamSnapshot,report:DeliveryReport){
 const phase=run.phase,waiting=phase==='awaiting_decision',active=['running','reviewing','recovering','repairing'].includes(phase),restore=waiting&&run.restartHold===true;
 const action=(key:string,label:string,extra='')=>`<button data-action="${key}"${extra}>${label}</button>`;
 const noEvidence=waiting&&missingEvidenceReason.test(run.reason??'');
 const remaining=run.steps.filter(s=>!s.passed).length;
 const reviewButton=noEvidence?action('review','先补充测试证据后再审查（当前缺少检查退出码）',' disabled title="当前缺少检查退出码，先补充测试证据后再审查"'):action('review','重新发起交叉审查');
 const acceptButton=noEvidence?action('accept',`结束整个团队任务并接受当前状态（剩余 ${remaining} 个步骤不再执行）`):action('accept','知悉未验证风险，接受待交付');
 return `<section><small>${labels[phase]} · 第 ${run.revision} 版</small><h2>${e(run.scope.goal)}</h2><p>${e(run.reason)}</p>
 <p>调用 ${run.counts.calls} / ${run.scope.budget.maxCalls} · 返工 ${run.counts.repairs} · 恢复 ${run.counts.recoveries} · 接力 ${run.counts.relays}</p>
 <p>${e(cost(report.costMinor,report.currency))} · ${Math.floor(report.elapsedMs/1000)} 秒</p>
 <ol>${run.steps.map(s=>`<li>${s.passed?'✓ ':''}${e(s.id)} · ${e(s.title)} → ${e(s.employeeId)}<br>依赖 ${e(s.dependsOn.join(', ')||'无')} ${s.taskId?`<button data-task="${e(s.taskId)}">查看原运行</button>`:''}</li>`).join('')}</ol>
 ${waiting?`<label>指定修复方向<input id="team-direction" placeholder="请先填写修复方向（例如：补充测试脚本并运行）"></label><label>接力执行者<select id="team-candidate">${run.scope.employeeIds.filter(id=>id!==run.steps.find(s=>s.id===run.current)?.employeeId).map(id=>`<option ${id===run.candidate?'selected':''}>${e(id)}</option>`).join('')}</select></label><p><small>点击「额外授权一轮修复」前请先在上方填写修复方向。</small></p>`:''}
 ${noEvidence?'<p role="alert">当前缺少可识别的测试退出码：请先在「自主交付与验收命令」补充验收命令，或让执行者补充可识别的测试命令后再审查。重新发起交叉审查在此状态下不会产生新结论。</p>':''}
 <nav>${phase==='awaiting_confirmation'?action('confirm','确认计划'):''}${active?action('pause','暂停'):''}${phase==='paused'?action('resume','恢复并核对现场'):''}${restore?action('resume','核实后恢复'):''}
 ${waiting?action('repair','额外授权一轮修复')+action('preview-relay','重新生成接力预览')+action('git','前往 Git 面板核查')+action('reassign','确认接力 / 换人')+reviewButton+acceptButton+(noEvidence?action('autonomy-config','查看验收命令配置'):''):''}
 ${phase!=='stopped'&&!active?action('revise','重新规划'):''}${phase!=='stopped'?action('stop','停止任务'):''}</nav></section>
 <section><h2>交付报告</h2><p>${e(report.notice)}</p>${report.criteria.map(c=>`<p>${e(c.item)} · ${e(c.status)}</p>`).join('')}
 <p>${e(report.risks.join(' · '))}</p><p>变更文件 · ${e(report.files.join('、')||'尚无证据')}</p>
 ${report.checks.map(c=>`<p>${e(c.command)} · 退出码 ${e(c.exitCode??'未知')}</p>`).join('')}
 <details><summary>执行、接力与审查明细</summary><pre>${e(JSON.stringify({执行:report.history,交叉审查:report.reviews},null,2))}</pre></details>
 <ol>${report.events.map(v=>`<li>${e(new Date(v.at).toLocaleTimeString())} · ${e(labels[v.phase])} · ${e(v.note||v.type)}</li>`).join('')}</ol></section>`;
}
