import {confirmAction} from './ui.js';
import {wizard} from './team-autonomy-wizard.js';
import {consoleView} from './team-autonomy-console.js';
import {escapeText as e,labels,type Api,type Capabilities} from './team-autonomy-model.js';
import type {TeamSnapshot,DeliveryReport} from '../src/coordination/team/contracts.js';
type Open={projectId?:string;teamRunId?:string;tab?:'create'|'runs'|'run'};
export function mountTeamAutonomy(api:Api,selected:()=>string,select:(id:string)=>Promise<boolean>,dismiss:()=>void){
 const dialog=document.createElement('dialog');dialog.className='team-ui';dialog.id='team-console';dialog.setAttribute('aria-label','自主开发模式');document.body.append(dialog);
 dialog.innerHTML='<h3 class="team-dialog-title">自主开发模式</h3><nav><button data-tab="create">新建</button><button data-tab="runs">运行记录</button><a href="/team-sandbox.html">离线团队演练（无需模型）</a><button type="button" data-action="global-stop" class="team-danger-button">全局紧急停止</button><button data-close>关闭</button></nav><p role="alert"></p><article></article>';
 const root=dialog.querySelector('article')!,alert=dialog.querySelector('p')!;
 let projectId='',generation=0,timer=0,run:TeamSnapshot|undefined,stamp='',names:Record<string,string>={};
 function error(cause:unknown){
  if(cause instanceof Error&&(cause as {launchCancelled?:boolean}).launchCancelled){alert.dataset.kind='info';alert.textContent='已取消本次操作确认，未提交新的执行';}
  else{delete alert.dataset.kind;alert.textContent=cause instanceof Error?cause.message:'无法加载团队状态';}
  if(dialog.open)alert.scrollIntoView({block:'start'});
 }
 function changed(id:string){window.dispatchEvent(new CustomEvent('apix:team-runs-changed',{detail:{projectId:id}}));}
 function address(detail?:Open){const url=new URL(location.href);if(detail)url.searchParams.set('team',JSON.stringify(detail));else url.searchParams.delete('team');history.replaceState(history.state,'',url);}
 function done(item:TeamSnapshot){changed(item.projectId);void open({projectId:item.projectId,teamRunId:item.id,tab:'run'});}
 async function open(detail:Open={},previous?:TeamSnapshot){
  const epoch=++generation;clearTimeout(timer);dismiss();if(!dialog.open&&!document.querySelector('dialog[open]'))dialog.showModal();
  projectId=detail.projectId||selected();alert.textContent='';root.textContent='加载中…';run=undefined;stamp='';
  try{
   if(detail.teamRunId){
    const path='/api/team-runs/'+encodeURIComponent(detail.teamRunId);
    const poll=async()=>{
     const item=await api<TeamSnapshot>(path);if(epoch!==generation)return;
     if(detail.projectId&&detail.projectId!==item.projectId)throw new Error('项目与运行不匹配');
     const report=await api<DeliveryReport>(path+'/report');if(epoch!==generation)return;
     const next=item.updatedAt+'-'+report.events.length;
     if(next!==stamp){
      const caps=await api<Capabilities>('/api/team-autonomy/capabilities?projectId='+encodeURIComponent(item.projectId)).catch(()=>null);
      if(epoch!==generation)return;
      names=Object.fromEntries((caps?.employees??[]).map(employee=>[employee.id,employee.name]));
      projectId=item.projectId;run=item;address({...detail,projectId});root.innerHTML=consoleView(item,report,names);if(stamp)changed(projectId);stamp=next;
     }
     if(!['stopped','awaiting_delivery'].includes(item.phase))timer=window.setTimeout(()=>void poll().catch(error),2000);
    };
    await poll();return;
   }
   if(!projectId){root.textContent='请先选择项目，或打开离线演练。';return;}
   address({...detail,projectId});const id=encodeURIComponent(projectId);
   if(detail.tab==='runs'){
    const list=await api<TeamSnapshot[]>('/api/projects/'+id+'/team-runs');if(epoch!==generation)return;
    root.innerHTML=list.map(r=>`<p><button data-run="${e(r.id)}">${labels[r.phase]} · ${e(r.scope.goal)}</button></p>`).join('')||'暂无团队任务';return;
   }
   const caps=await api<Capabilities>('/api/team-autonomy/capabilities?projectId='+id);if(epoch!==generation)return;
   names=Object.fromEntries((caps.employees??[]).map(employee=>[employee.id,employee.name]));
   if(!caps.available)alert.textContent='尚缺模块 '+Object.keys(caps.modules).filter(k=>!caps.modules[k]).join('、')+'。可先使用离线演练。';
   wizard(root,api,projectId,caps,done,error,previous);
  }catch(cause){if(epoch===generation){root.textContent='';error(cause);}}
 }
 dialog.onclose=()=>{generation++;clearTimeout(timer);address();};
 dialog.onclick=async event=>{
  const button=(event.target as HTMLElement).closest('button');if(!button)return;
  const {tab,run:id,task,action}=button.dataset;
  if(button.hasAttribute('data-close'))return dialog.close();
  if(tab||id)return open({tab:tab as Open['tab'],teamRunId:id,projectId});
  if(action==='global-stop'){
   document.querySelector<HTMLButtonElement>('#global-emergency-stop')?.click();
   alert.dataset.kind='info';alert.textContent='已触发全局紧急停止：所有项目调度已暂停。恢复全局调度请先关闭本弹窗，再点击顶栏「已急停 · 恢复」';
   if(dialog.open)alert.scrollIntoView({block:'start'});return;
  }
  const current=run;if(!current)return;
  if(task){dialog.close();if(selected()!==projectId&&!await select(projectId))return;const detail={projectId,taskId:task};document.dispatchEvent(new CustomEvent('apix:board-select-task',{detail,bubbles:true}));return;}
  if(!action)return;
  if(action==='git'){
   dialog.close();if(selected()!==projectId&&!await select(projectId))return;
   document.querySelector<HTMLButtonElement>('.workspace-view-switch [data-workspace-view-target="A"]')?.click();
   document.querySelector<HTMLButtonElement>('#assistant-git-toggle')?.click();return;
  }
  if(action==='autonomy-config'){
   dialog.close();if(selected()!==projectId&&!await select(projectId))return;
   document.dispatchEvent(new CustomEvent('apix:team-setup',{detail:'autonomy'}));return;
  }
  if(action==='revise')return open({projectId,tab:'create'},current);
  if(action==='runtime-settings'){
   dialog.close();
   document.querySelector<HTMLButtonElement>('[data-page-target="settings"]')?.click();
   document.dispatchEvent(new CustomEvent('apix:settings-section',{detail:'execution'}));
   return;
  }
  button.disabled=true;
  try{
   const employeeId=root.querySelector<HTMLSelectElement>('#team-candidate')?.value;
   let relayApproval:string|undefined;
   if(action==='preview-relay'||action==='reassign'){
    const result=await api<{origin:string;mandatory:string;draft:string;confirmReason:string;employeeId:string;relayApproval:string}>('/api/team-runs/'+current.id+'/relay-preview',{projectId:current.projectId,employeeId,stepId:current.current});
    if(run!==current||!dialog.open||employeeId!==result.employeeId)return;
    const message=['接手员工 '+(names[employeeId]?`${names[employeeId]}（${employeeId}）`:employeeId),result.confirmReason,result.origin,result.mandatory,result.draft].filter(Boolean).join('\n\n');
    if(action==='preview-relay'){alert.textContent=message;return;}
    if(!await confirmAction({title:'确认这份接力内容？',message,confirmLabel:'继续核对启动权限'}))return;
    relayApproval=result.relayApproval;
   }
   if(['stop','accept'].includes(action)&&!await confirmAction({title:action==='stop'?'停止任务？':'确认接受剩余风险？',message:action==='stop'?'取消尚未执行的动作并请求停止当前运行。':/缺少测试证据|检查缺少退出码/.test(current.reason??'')?`将结束整个团队任务并接受当前状态，剩余 ${current.steps.filter(s=>!s.passed).length} 个步骤不再执行。`:'包含未通过或未验证的内容，确认后仅进入待交付。',confirmLabel:'确认',danger:true}))return;
   const endpoint=['repair','review','accept'].includes(action)?'decide':action;
   done(await api<TeamSnapshot>('/api/team-runs/'+current.id+'/'+endpoint,{action,projectId:current.projectId,revision:current.revision,fingerprint:current.fingerprint,employeeId,stepId:current.current,relayApproval,direction:root.querySelector<HTMLInputElement>('#team-direction')?.value,acknowledgeRisk:action==='accept'}));
  }catch(cause){error(cause);}finally{button.disabled=false;}
 };
 window.addEventListener('apix:open-team-autonomy',event=>void open((event as CustomEvent<Open>).detail??{}));
 for(const button of document.querySelectorAll<HTMLButtonElement>('[data-team-open]'))button.onclick=()=>void open();
 const saved=new URL(location.href).searchParams.get('team');if(saved)try{void open(JSON.parse(saved));}catch{address();}
}
