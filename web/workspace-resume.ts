import {html} from './html.js';
import {sceneStore, looksLikeSecret} from './workspace-continuity.js';
import {truncateSummary, type FeedbackTask, type FeedbackRun} from './task-feedback-model.js';

type Task = FeedbackTask & {result?:string};
const finished = new Set(['accepted','completed','failed','cancelled','canceled','stopped','rejected']);
const labels:Record<string,string> = {accepted:'已验收',completed:'已完成',failed:'失败',cancelled:'已取消',canceled:'已取消',stopped:'已停止',rejected:'已拒绝',running:'执行中',queued:'排队中',awaiting_approval:'待审批',blocked:'受阻',needs_revision:'待修改',unknown:'需核对'};

type Absence = {hiddenAt:number; returnedAt:number};

export function createResumeItems() {
  const captured=new Map<string,string>();
  return (tasks:Task[],project:string,entering:boolean,previous?:Map<string,string>,absence?:Absence,runs:FeedbackRun[]=[])=>{
    const current=tasks.filter(task=>task.project_id===project);
    // 返回时可能还没收到后台终态。仅用最新运行的结束时间补记，不用任务更新时间。
    if(entering) {
      captured.clear();
      if(previous) for(const task of current) {
        if(finished.has(task.status) && previous.get(task.id)!==task.status) captured.set(task.id,task.status);
      }
    }
    return current.flatMap(task=>{
      const done=finished.has(task.status);
      if(!entering && absence && done && previous && previous.get(task.id)!==task.status) {
        const run=runs.find(item=>item.task_id===task.id);
        const ended=Date.parse(run?.ended_at??'');
        if(run?.status===task.status && ended>absence.hiddenAt && ended<absence.returnedAt) captured.set(task.id,task.status);
      }
      if(captured.get(task.id)!==task.status) {
        captured.delete(task.id);
        if(done)return [];
      }
      const brief=(value?:string)=>value && !looksLikeSecret(value)?truncateSummary(value,80):'';
      return [{id:task.id,done,status:labels[task.status]??'未完成',title:brief(task.prompt)||'项目任务',result:brief(task.result)}];
    });
  };
}

export function mountWorkspaceResume(root:HTMLElement) {
  const button=document.createElement('button');
  button.type='button';
  button.className='text-action';
  button.id='workspace-resume';
  button.hidden=true;
  root.querySelector('#assistant-new')!.after(button);
  const dialog=document.createElement('dialog');
  dialog.setAttribute('aria-label','继续项目工作');
  dialog.className='workspace-resume-dialog';
  root.append(dialog);
  let project='';
  const resumeItems=createResumeItems();
  let terminals=0;
  let signature='';
  button.onclick=()=>dialog.showModal();
  dialog.onclick=event=>{
    const action=(event.target as HTMLElement).closest('button');
    if(!action)return;
    dialog.close();
    const taskId=action.dataset.resumeTask;
    if(taskId)document.dispatchEvent(new CustomEvent('apix:board-select-task',{detail:{projectId:project,taskId}}));
  };
  let latest:Task[]=[];
  let hiddenAt=0;
  let absence:Absence|undefined;
  document.addEventListener('visibilitychange',()=>{
    if(document.hidden){
      hiddenAt=Date.now();
    }else if(project){
      absence=hiddenAt?{hiddenAt,returnedAt:Date.now()}:undefined;
      signature='';
      update(project,latest,[],true);
    }
  });
  function update(id:string,tasks:Task[],runs:FeedbackRun[],returning=false){
    latest=tasks;
    const changed=project!==id;
    if(changed){
      dialog.close();
      absence=undefined;
      hiddenAt=0;
      project=id;
      terminals=sceneStore.layout(id)?.terminals??0;
      signature='';
    }
    if(!id || document.hidden){button.hidden=true;return;}
    const current=tasks.filter(t=>t.project_id===id);
    const next=JSON.stringify(current.map(t=>[t.id,t.status,t.updated_at,t.result]));
    if(next===signature)return;
    signature=next;
    const previous=sceneStore.taskBaseline(id,current.map(t=>[t.id,t.status]));
    const items=resumeItems(current,id,changed||returning,previous,absence,runs);
    button.hidden=!items.length&&!terminals;
    button.textContent=items.length?`继续 ${items.length}`:'上次现场';
    const group=(done:boolean,title:string)=>{
      const rows=items.filter(item=>item.done===done);
      if(!rows.length)return '';
      return html`<h3>${title} · ${rows.length}</h3>`+rows.map(item=>html`<button type="button" data-resume-task="${item.id}"><strong>${item.status} · ${item.title}</strong><br>${item.result} 查看任务 →</button>`).join('');
    };
    dialog.innerHTML='<button type="button" class="text-action">关闭</button><h2>继续项目工作</h2>'+
      (terminals?html`<p>上次有 ${terminals} 个终端。未重连或执行命令。</p>`:'')+
      group(false,'未完任务')+group(true,'自上次离开后的结果');
  }
  return update;
}
