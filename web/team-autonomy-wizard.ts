import type {TeamPlan,TeamSnapshot,WorkspaceChanges} from '../src/coordination/team/contracts.js';
import {html} from './html.js';
import {type Api,type Capabilities} from './team-autonomy-model.js';
export const autonomyPrecheckHint='当前项目未开启验收命令检查。若执行者未自行运行可识别的测试命令，首步完成后会暂停请你核对测试证据；多步计划需逐段确认，建议先为项目配置验收命令';
export const reviewerRuleHint='建议至少勾选 3 名成员（1 名作者 + 2 名审查者）以保证交叉审查独立性；审查时自动排除当前作者，优先选 claude/pi 模型';
export const regeneratedPlanNotice='已按当前目标重新生成默认分工（上次手动调整的分工/依赖已重置，请再次核对）';
export function autonomyWarning(policy:{enabled?:boolean;checks?:unknown[]}|null|undefined){
 return policy?.enabled===true&&Array.isArray(policy.checks)&&policy.checks.length>0?'':autonomyPrecheckHint;
}
export function reviewerSelectionWarning(employeeCount:number,roleCount:number){
 if(employeeCount<3)return `当前已勾选 ${employeeCount} 名执行器（建议 1 名作者 + 2 名审查者共至少 3 名）：交叉审查会排除当前作者，确认后可能因独立审查者不足转人工。建议连同作者至少勾选 3 名成员（含 2 名可用的 claude/pi 审查成员）。`;
 const available=employeeCount-1;
 if(roleCount>available)return `审查视角（${roleCount} 项）多于可用审查者（${available} 名），请减少视角或增加执行器勾选。`;
 return '';
}
export function previewNotices(previous:TeamSnapshot|undefined,autonomyText:string,employeeCount:number,roleCount:number){
 const notes:string[]=[];
 if(autonomyText)notes.push(autonomyText);
 const reviewer=reviewerSelectionWarning(employeeCount,roleCount);
 if(reviewer)notes.push(reviewer);
 if(previous)notes.push(regeneratedPlanNotice);
 return notes;
}
export function wizard(root:HTMLElement,api:Api,projectId:string,caps:Capabilities,done:(run:TeamSnapshot)=>void,error:(cause:unknown)=>void,previous?:TeamSnapshot){
 const scope=previous?.scope,b=scope?.budget,employees=caps.employees??[];
 // 读取项目自主验收策略做预提示；读取失败按未配置处理，不阻塞预览。
 const autonomy=api<{enabled?:boolean;checks?:unknown[]}>(`/api/projects/${encodeURIComponent(projectId)}/autonomy`).then(policy=>autonomyWarning(policy)).catch(()=>autonomyWarning(null));
 root.innerHTML=html`<form><h2>${previous?'调整目标并重新规划':'新建团队任务'}</h2>
 <p id="team-wizard-autonomy" role="alert" hidden></p>
 <label>目标<textarea required name="goal" maxlength="4000">${scope?.goal}</textarea></label>
 <label>验收条件，每行一项<textarea required name="acceptance">${scope?.acceptance.join('\n')}</textarea></label>
 <fieldset><legend>已授权的执行器（开发执行者与交叉审查成员都从这里勾选；审查时自动排除当前作者，优先选 claude/pi 模型）</legend><div id="team-wizard-employees"></div><p><small>${reviewerRuleHint}</small></p><p id="team-wizard-employees-warning" role="status" hidden></p></fieldset>
 <fieldset><legend>审查视角，至少两项</legend><div id="team-wizard-roles"></div></fieldset>
 <div class="team-fields"><label>金额上限（分，留空不限）<input type="number" min="0" name="cap" value="${b?.capMinor??''}"></label>
 <label>调用上限<input type="number" min="1" max="40" name="calls" value="${b?.maxCalls??20}"></label>
 <label>返工上限<input type="number" min="0" max="3" name="repairs" value="${b?.maxRepairs??1}"></label>
 <label>恢复上限<input type="number" min="0" name="recoveries" value="${b?.maxRecoveries??3}"></label>
 <label>接力上限<input type="number" min="0" name="relays" value="${b?.maxRelays??2}"></label>
 <label>截止时间<input type="datetime-local" name="deadline"></label></div>
 <label><input name="auto" type="checkbox">允许在授权范围内自动接力</label>
 <label><input name="cost" type="checkbox">我接受实际费用未知，未设金额上限时可能产生费用</label>
 <p>硬金额上限下费用未知时会暂停。调整目标会废止旧计划，保留历史与已用次数。</p>
 <p>服务重启不会自动补跑进行中的团队任务，会停在待决定等待人工核实恢复。</p>
 <button>本地预览分工 · 无模型费用</button></form><section hidden></section>`;
 void autonomy.then(text=>{const note=root.querySelector<HTMLElement>('#team-wizard-autonomy');if(note&&text){note.hidden=false;note.textContent=text;}});
 const choices=(name:string,items:{id:string;name:string}[],checked:string[])=>{
  const list=root.querySelector('#team-wizard-'+name+'s')!;
  if(!items.length)list.textContent='请先在项目中授权可用的执行器';
  for(const item of items){const label=document.createElement('label');label.innerHTML=html`<input type="checkbox" name="${name}" value="${item.id}">${item.name}`;label.querySelector('input')!.checked=checked.includes(item.id);list.append(label);}
 };
 choices('employee',employees,scope?.employeeIds??[]);
 choices('role',[{id:'correctness',name:'正确性'},{id:'tests',name:'测试'},{id:'security',name:'安全'}],scope?.roles??['correctness','tests']);
 root.querySelector('button')!.disabled=!employees.length||!caps.available;
 root.querySelector<HTMLInputElement>('[name=auto]')!.checked=!!scope?.autoRelay;
 root.querySelector<HTMLInputElement>('[name=cost]')!.checked=!!scope?.unknownCostAccepted;
 const form=root.querySelector('form')!,panel=root.querySelector('section')!,url='/api/projects/'+encodeURIComponent(projectId)+'/team-runs';
 // 预算类字段改动不废止分工预览，保存时再按表单最新预算同步；其余字段改动仍隐藏预览。
 const budgetNames=new Set(['cap','calls','repairs','recoveries','relays','deadline']);
 const manualAssign=new Map<string,string>();
 const employeeName=(id:string)=>employees.find(e=>e.id===id)?.name??id;
 const manualReason=(id:string)=>`用户手动指定为「${employeeName(id)}」`;
 const budgetOf=(d:FormData)=>{const deadline=String(d.get('deadline'));return {currency:'CNY',capMinor:d.get('cap')===''?null:Number(d.get('cap')),maxCalls:Number(d.get('calls')),maxRepairs:Number(d.get('repairs')),maxRecoveries:Number(d.get('recoveries')),maxRelays:Number(d.get('relays')),deadlineAt:deadline?new Date(deadline).toISOString():null};};
 const selectionWarning=()=>{
  const node=root.querySelector<HTMLElement>('#team-wizard-employees-warning');
  if(!node)return;
  const text=reviewerSelectionWarning(form.querySelectorAll('input[name=employee]:checked').length,form.querySelectorAll('input[name=role]:checked').length);
  node.hidden=!text;node.textContent=text;
 };
 form.oninput=event=>{if(!budgetNames.has((event.target as HTMLInputElement).name))panel.hidden=true;selectionWarning();};
 form.addEventListener('change',selectionWarning);
 selectionWarning();
 form.onsubmit=async event=>{
  event.preventDefault();const d=new FormData(form);
  if(!d.getAll('employee').length){error(new Error('请至少勾选 1 名已授权执行器后再预览分工'));return;}
  if(d.getAll('role').length<2){error(new Error('请至少勾选 2 个审查视角后再预览分工'));return;}
  try{
   const plan=await api<TeamPlan & {workspace?:WorkspaceChanges}>(url+'/preview',{goal:d.get('goal'),acceptance:String(d.get('acceptance')).split('\n').filter(Boolean),employeeIds:d.getAll('employee'),roles:d.getAll('role'),autoRelay:d.has('auto'),unknownCostAccepted:d.has('cost'),budget:budgetOf(d)});
   const kept:string[]=[],dropped:string[]=[];
   for(const [stepId,employeeId] of [...manualAssign]){
    const step=plan.steps.find(item=>item.id===stepId);
    if(step&&plan.scope.employeeIds.includes(employeeId)){step.employeeId=employeeId;step.reason=manualReason(employeeId);step.reasons=[step.reason];kept.push(stepId);}
    else{dropped.push(stepId);manualAssign.delete(stepId);}
   }
   const manualNotices=[...(kept.length?[`已保留你对 ${kept.length} 个步骤的手动改派`]:[]),...dropped.map(stepId=>`「${stepId}」步骤已变化，手动改派已重置为默认分工`)];
   const workspace=plan.workspace,notes=previewNotices(previous,await autonomy,plan.scope.employeeIds.length,plan.scope.roles.length);
   panel.hidden=false;panel.innerHTML=html`<h2>分工预览</h2>`+notes.map(note=>html`<p role="alert">${note}</p>`).join('')+manualNotices.map(note=>html`<p>${note}</p>`).join('')+html`<p>${plan.warnings.join(' · ')}</p>`+(workspace?.count?html`<p>当前工作区已有未提交变更（${workspace.count} 个文件）：${workspace.files.join('、')}${workspace.truncated?' 等':''}</p><p>交叉审查将基于当前工作区差异取证，已有或其他任务改动可能影响审查上下文。</p>`:'')+html`<button>保存草稿并核对</button>`;
   for(const s of plan.steps){
    const field=document.createElement('fieldset');
    field.innerHTML=html`<legend>${s.id}</legend><label>任务<input value="${s.title}"></label><p>${s.prompt}</p><label>执行者<select></select></label><label>依赖步骤 ID，逗号分隔<input value="${s.dependsOn.join(',')}"></label><p class="team-step-reason">${s.reason}</p>`;
    const select=field.querySelector('select')!,reason=field.querySelector<HTMLElement>('.team-step-reason')!;
    for(const id of plan.scope.employeeIds)select.add(new Option(employeeName(id),id,false,id===s.employeeId));
    select.addEventListener('change',()=>{reason.textContent=manualReason(select.value);manualAssign.set(s.id,select.value);});
    panel.querySelector('button')!.before(field);
   }
   panel.scrollIntoView({block:'nearest'});
   panel.querySelector('button')!.onclick=async()=>{
    const latest=new FormData(form);plan.scope.budget=budgetOf(latest);plan.scope.unknownCostAccepted=latest.has('cost');plan.scope.autoRelay=latest.has('auto');
    panel.querySelectorAll('fieldset').forEach((field,i)=>{const s=plan.steps[i]!,inputs=field.querySelectorAll('input');s.title=inputs[0]!.value;s.employeeId=field.querySelector('select')!.value;s.dependsOn=inputs[1]!.value.split(',').map(x=>x.trim()).filter(Boolean);if(manualAssign.has(s.id)){s.reason=manualReason(s.employeeId);s.reasons=[s.reason];}});
    try{done(previous?await api<TeamSnapshot>('/api/team-runs/'+previous.id+'/revise',{revision:previous.revision,plan}):await api<TeamSnapshot>(url,plan));}catch(e){error(e);}
   };
  }catch(e){error(e);}
 };
}
