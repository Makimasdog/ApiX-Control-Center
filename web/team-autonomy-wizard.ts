import type {TeamPlan,TeamSnapshot,WorkspaceChanges} from '../src/coordination/team/contracts.js';
import {html} from './html.js';
import {type Api,type Capabilities} from './team-autonomy-model.js';
export const autonomyPrecheckHint='当前项目未开启验收命令检查。若执行者未自行运行可识别的测试命令，首步完成后会暂停请你核对测试证据；多步计划需逐段确认，建议先为项目配置验收命令';
export function autonomyWarning(policy:{enabled?:boolean;checks?:unknown[]}|null|undefined){
 return policy?.enabled===true&&Array.isArray(policy.checks)&&policy.checks.length>0?'':autonomyPrecheckHint;
}
export function wizard(root:HTMLElement,api:Api,projectId:string,caps:Capabilities,done:(run:TeamSnapshot)=>void,error:(cause:unknown)=>void,previous?:TeamSnapshot){
 const scope=previous?.scope,b=scope?.budget,employees=caps.employees??[];
 // 读取项目自主验收策略做预提示；读取失败按未配置处理，不阻塞预览。
 const autonomy=api<{enabled?:boolean;checks?:unknown[]}>(`/api/projects/${encodeURIComponent(projectId)}/autonomy`).then(policy=>autonomyWarning(policy)).catch(()=>autonomyWarning(null));
 root.innerHTML=html`<form><h2>${previous?'调整目标并重新规划':'新建团队任务'}</h2>
 <p id="team-wizard-autonomy" role="alert" hidden></p>
 <label>目标<textarea required name="goal" maxlength="4000">${scope?.goal}</textarea></label>
 <label>验收条件，每行一项<textarea required name="acceptance">${scope?.acceptance.join('\n')}</textarea></label>
 <fieldset><legend>已授权的执行器</legend><div id="team-wizard-employees"></div></fieldset>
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
 const form=root.querySelector('form')!,panel=root.querySelector('section')!,url='/api/projects/'+encodeURIComponent(projectId)+'/team-runs';
 form.oninput=()=>{panel.hidden=true;};
 form.onsubmit=async event=>{
  event.preventDefault();const d=new FormData(form),deadline=String(d.get('deadline'));
  try{
   const plan=await api<TeamPlan & {workspace?:WorkspaceChanges}>(url+'/preview',{goal:d.get('goal'),acceptance:String(d.get('acceptance')).split('\n').filter(Boolean),employeeIds:d.getAll('employee'),roles:d.getAll('role'),autoRelay:d.has('auto'),unknownCostAccepted:d.has('cost'),budget:{currency:'CNY',capMinor:d.get('cap')===''?null:Number(d.get('cap')),maxCalls:Number(d.get('calls')),maxRepairs:Number(d.get('repairs')),maxRecoveries:Number(d.get('recoveries')),maxRelays:Number(d.get('relays')),deadlineAt:deadline?new Date(deadline).toISOString():null}});
   const workspace=plan.workspace,warning=await autonomy;
   panel.hidden=false;panel.innerHTML=html`<h2>分工预览</h2>`+(warning?html`<p role="alert">${warning}</p>`:'')+html`<p>${plan.warnings.join(' · ')}</p>`+(workspace?.count?html`<p>当前工作区已有未提交变更（${workspace.count} 个文件）：${workspace.files.join('、')}${workspace.truncated?' 等':''}</p><p>交叉审查将基于当前工作区差异取证，已有或其他任务改动可能影响审查上下文。</p>`:'')+html`<button>保存草稿并核对</button>`;
   for(const s of plan.steps){
    const field=document.createElement('fieldset');
    field.innerHTML=html`<legend>${s.id}</legend><label>任务<input value="${s.title}"></label><p>${s.prompt}</p><label>执行者<select></select></label><label>依赖步骤 ID，逗号分隔<input value="${s.dependsOn.join(',')}"></label>${s.reason}`;
    for(const id of plan.scope.employeeIds)field.querySelector('select')!.add(new Option(employees.find(e=>e.id===id)?.name??id,id,false,id===s.employeeId));
    panel.querySelector('button')!.before(field);
   }
   panel.scrollIntoView({block:'nearest'});
   panel.querySelector('button')!.onclick=async()=>{
    panel.querySelectorAll('fieldset').forEach((field,i)=>{const s=plan.steps[i]!,inputs=field.querySelectorAll('input');s.title=inputs[0]!.value;s.employeeId=field.querySelector('select')!.value;s.dependsOn=inputs[1]!.value.split(',').map(x=>x.trim()).filter(Boolean);});
    try{done(previous?await api<TeamSnapshot>('/api/team-runs/'+previous.id+'/revise',{revision:previous.revision,plan}):await api<TeamSnapshot>(url,plan));}catch(e){error(e);}
   };
  }catch(e){error(e);}
 };
}
