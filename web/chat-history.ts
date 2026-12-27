import {html} from './html.js';
type Thread={id:string;project_id:string;kind:'assistant'|'coordination';title:string;status:string;version:number;attentionReason?:string|null;pendingKind?:string|null};
const root=document.querySelector<HTMLElement>('#assistant-thread-list')!;
root.innerHTML='<div class="history-search"><svg class="icon" aria-hidden="true"><use href="#icon-search"/></svg><input type="search" id="assistant-history-search" placeholder="搜索当前项目的对话标题…" aria-label="搜索当前项目的对话标题" aria-describedby="history-scope" autocomplete="off"><div data-history-search-info hidden><small id="history-scope">仅搜索本项目当前筛选范围内的标题，不含正文。主对话和协作进度各限最近更新的 500 条。</small> <button type="button" class="text-action">清除搜索</button></div></div><div class="history-filter"><select aria-label="对话记录筛选"><option value="active">当前对话</option><option value="archived">已归档</option><option value="deleted">最近删除</option></select></div><p role="status"></p><div data-history-list></div>';
let project='',generation=0,loading=false,signature='',selected='',selectedKind='';let threads:Thread[]=[];
const status=root.querySelector<HTMLElement>('[role=status]')!,filter=root.querySelector<HTMLSelectElement>('select')!,list=root.querySelector<HTMLElement>('[data-history-list]')!,search=root.querySelector<HTMLInputElement>('#assistant-history-search')!;
const threadCountNode=document.querySelector<HTMLElement>('#sidebar-thread-count');
const archivedPopover=document.querySelector<HTMLDetailsElement>('#sidebar-archived-popover');
const archivedCountNode=document.querySelector<HTMLElement>('#sidebar-archived-count');
const archivedStatus=document.querySelector<HTMLElement>('#sidebar-archived-status');
const archivedList=document.querySelector<HTMLElement>('#sidebar-archived-list');
const archivedRefreshBtn=document.querySelector<HTMLButtonElement>('#sidebar-archived-refresh');
let archivedThreads:Thread[]=[],archivedLoading=false,archivedSignature='';
const newChat=document.createElement('button');newChat.type='button';newChat.className='text-action';newChat.id='assistant-new-chat';newChat.textContent='＋ 新对话';newChat.setAttribute('aria-label','新建 ApiX 对话');root.before(newChat);newChat.addEventListener('click',()=>{document.querySelector<HTMLButtonElement>('[data-page-target="assistant"]')?.click();document.querySelector<HTMLButtonElement>('#assistant-new')?.click();});
const searchInfo=root.querySelector<HTMLElement>('[data-history-search-info]')!;
function updateSearch(){
  searchInfo.hidden=!search.value.trim();
  status.textContent='';
  void refresh();
}
search.addEventListener('input',updateSearch);
searchInfo.querySelector('button')!.addEventListener('click',()=>{
  search.value='';
  updateSearch();
  search.focus();
});
async function refreshArchived(force=false){
  if(!project||archivedLoading)return;
  const id=project;archivedLoading=true;
  try{
    const response=await fetch(`/api/chat-history?projectId=${encodeURIComponent(id)}&view=archived`);
    const data=await response.json();
    if(!response.ok)throw new Error(data.error);
    if(id!==project)return;
    archivedThreads=Array.isArray(data)?data:[];
    if(archivedCountNode)archivedCountNode.textContent=String(archivedThreads.length||'');
    const sig=JSON.stringify(archivedThreads);
    if(!force&&sig===archivedSignature)return;
    archivedSignature=sig;
    if(archivedStatus){archivedStatus.hidden=true;archivedStatus.textContent='';}
    if(archivedList){
      archivedList.innerHTML=archivedThreads.length
        ?archivedThreads.map(t=>html`<div class="archived-row"><div class="archived-row-copy"><span class="archived-row-title" title="${t.title}">${t.title}</span><small>${t.kind==='assistant'?'主对话':'协作进度'}</small></div><div class="archived-row-actions"><button type="button" class="archived-action-btn" data-archived-action="restore" data-archived-id="${t.id}" aria-label="恢复 ${t.title}">恢复</button><button type="button" class="archived-action-btn is-danger" data-archived-action="delete" data-archived-id="${t.id}" aria-label="删除 ${t.title}">删除</button></div></div>`).join('')
        :'<p class="archived-popover-empty">当前项目暂无已归档对话</p>';
    }
  }catch(error){
    if(id===project&&archivedStatus){archivedStatus.hidden=false;archivedStatus.textContent=String(error instanceof Error?error.message:error);}
  }finally{archivedLoading=false;}
}
archivedPopover?.addEventListener('toggle',()=>{if(archivedPopover.open)void refreshArchived(true);});
archivedRefreshBtn?.addEventListener('click',()=>{archivedSignature='';void refreshArchived(true);});
archivedList?.addEventListener('click',event=>{
  const button=(event.target as Element).closest<HTMLButtonElement>('[data-archived-action]');
  if(!button||!project)return;
  const thread=archivedThreads.find(t=>t.id===button.dataset.archivedId);
  if(!thread)return;
  const id=project,action=button.dataset.archivedAction!;
  button.disabled=true;
  void fetch(`/api/chat-history/${thread.kind}/${thread.id}`,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({version:thread.version,action})}).then(async response=>{
    const data=await response.json();
    if(!response.ok)throw new Error(data.error);
    if(project!==id)return;
    if(archivedStatus){archivedStatus.hidden=false;archivedStatus.textContent=action==='restore'?'已恢复到当前对话':'已移到最近删除，可随时恢复';}
    document.dispatchEvent(new CustomEvent('apix:history-changed',{detail:{...thread,action}}));
    signature='';archivedSignature='';
    await Promise.all([refresh(),refreshArchived(true)]);
  }).catch(error=>{
    if(project===id&&archivedStatus){archivedStatus.hidden=false;archivedStatus.textContent=String(error instanceof Error?error.message:error);}
  }).finally(()=>{button.disabled=false;});
});
async function refresh(){if(!project||loading)return;const id=project,version=generation,view=filter.value;loading=true;try{const response=await fetch(`/api/chat-history?projectId=${encodeURIComponent(id)}&view=${view}`);const data=await response.json();if(!response.ok)throw new Error(data.error);if(version!==generation)return;const query=search.value.trim().toLowerCase();threads=query?data.filter((t:Thread)=>t.title.toLowerCase().includes(query)):data;
  if(threadCountNode)threadCountNode.textContent=query?`匹配 ${threads.length} / ${data.length}`:String(data.length||'');
  const key=JSON.stringify([threads,selected,selectedKind,query]);if(key===signature)return;signature=key;const statusLabels={completed:"已完成",running:"执行中",waiting_user:"等待回答",waiting_agents:"角色执行中",attention:"需检查",stopped:"已停止",idle:"等待消息",clarifying:"澄清中",ready:"待安排",plan_review:"待审计划",cancelled:"已取消"} as Record<string,string>;const attentionLabels={restart:"已中断 · 服务重启",approval:"等待批准",check_failed:"检查失败"} as Record<string,string>;const statusText=(t:Thread)=>t.status==='attention'?attentionLabels[t.attentionReason??'']??statusLabels.attention:t.status==='waiting_user'&&t.pendingKind==='approval'?'等待批准':statusLabels[t.status]??t.status;list.innerHTML=threads.map(t=>html`<div class="history-row"><button class="assistant-thread ${selected===t.id&&selectedKind===t.kind?'selected':''}" data-history-open="${t.id}" ${view==='active'?'':'disabled'}><span>${t.title}</span><small><i class="history-dot" data-status="${t.status}" aria-hidden="true"></i>${statusText(t)}</small></button><details class="history-menu" data-thread-menu="${t.id}"><summary aria-label="${t.title}的更多操作" title="更多操作">⋯</summary><div class="history-actions">` + (view==='active'?html`<button type="button" data-history-action="archive" data-history-id="${t.id}" aria-label="归档 ${t.title}">归档</button>`:html`<button type="button" data-history-action="restore" data-history-id="${t.id}" aria-label="恢复 ${t.title}">恢复</button>`) + (view!=='deleted'?html`<button type="button" data-history-action="delete" data-history-id="${t.id}" aria-label="删除 ${t.title}">删除</button>`:'') + html`</div></details></div>`).join('')||html`<p class="history-empty">${query?'没有匹配的对话标题':'暂无记录'}</p>`;}catch(error){if(version===generation)status.textContent=String(error instanceof Error?error.message:error);}finally{loading=false;if(version!==generation)void refresh();}}
filter.addEventListener('change',()=>{generation++;signature='';status.textContent='';void refresh();});
root.addEventListener('toggle',event=>{
  const menu=event.target;
  if(!(menu instanceof HTMLDetailsElement)||!menu.matches('.history-menu')||!menu.open)return;
  for(const other of root.querySelectorAll<HTMLDetailsElement>('.history-menu[open]'))if(other!==menu)other.open=false;
},true);
document.addEventListener('click',event=>{
  for(const menu of root.querySelectorAll<HTMLDetailsElement>('.history-menu[open]'))if(!menu.contains(event.target as Node))menu.open=false;
});
root.addEventListener('keydown',event=>{
  if(event.key!=='Escape')return;
  const menu=(event.target as Element).closest<HTMLDetailsElement>('.history-menu[open]');
  if(menu){event.stopPropagation();menu.open=false;menu.querySelector('summary')?.focus();}
});
root.addEventListener('click',event=>{const button=(event.target as Element).closest<HTMLButtonElement>('button');if(!button)return;const thread=threads.find(t=>t.id===(button.dataset.historyId??button.dataset.historyOpen));if(!thread)return;if(button.dataset.historyOpen){document.querySelector<HTMLElement>(`[data-page-target="${thread.kind==='assistant'?'assistant':'coordinator'}"]`)?.click();document.dispatchEvent(new CustomEvent(thread.kind==='assistant'?'apix:open-assistant':'apix:open-goal',{detail:thread.id}));return;}if(button.dataset.historyAction){const id=project,action=button.dataset.historyAction;button.disabled=true;void fetch(`/api/chat-history/${thread.kind}/${thread.id}`,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({version:thread.version,action})}).then(async response=>{const data=await response.json();if(!response.ok)throw new Error(data.error);if(project!==id)return;status.textContent=action==='delete'?'已移到最近删除，原始证据保留，可恢复。':action==='archive'?'已归档，可在已归档中恢复。':'已恢复到当前对话';document.dispatchEvent(new CustomEvent('apix:history-changed',{detail:{...thread,action}}));signature='';await refresh();}).catch(error=>{if(project===id)status.textContent=error.message;}).finally(()=>button.disabled=false);}});
document.addEventListener('apix:snapshot',((event:CustomEvent<{projectId:string}>)=>{if(event.detail.projectId!==project){project=event.detail.projectId;generation++;signature='';archivedSignature='';selected='';threads=[];archivedThreads=[];if(threadCountNode)threadCountNode.textContent='';if(archivedCountNode)archivedCountNode.textContent='';search.value='';searchInfo.hidden=true;list.textContent='';status.textContent='';}void refresh();void refreshArchived();}) as EventListener);
document.addEventListener('apix:history-changed',()=>{archivedSignature='';void refreshArchived();});
document.addEventListener('apix:thread-selected',((event:CustomEvent<{id:string;kind:string}>)=>{selected=event.detail.id;selectedKind=event.detail.kind;void refresh();}) as EventListener);
setInterval(()=>void refresh(),1500);
