import {openTeamAutonomy} from './team-autonomy-hub.js';
import {html} from './html.js';
import {
  PALETTE_SCOPES,
  buildPaletteActions,
  buildProjectItems,
  buildSessionItems,
  filterPaletteItems,
  groupPaletteItems,
  paletteEmptyMessage,
  resolveRestoreFocus,
  truncateMiddlePath,
  type PaletteItem,
  type PaletteScope,
  type PaletteSessionInput,
} from './command-palette.js';

type Project = {id:string;name:string;path?:string};
type Conversation = {id:string;project_id:string;title:string;updated_at:string};
type Thread = Conversation & {kind:'assistant'|'coordination';status:string;archived_at:string|null;deleted_at:string|null};
type Task = {project_id:string;conversation_id:string|null;employee_name:string|null;runtime:string;status:string};
type Snapshot = {projects:Project[];conversations:Conversation[];tasks:Task[]};
type Entry = Conversation & {kind:Thread['kind']|'workspace';project:string;agent:string;status:string};

export type NavigatorHandlers = {
  selectProject?: (projectId: string) => Promise<boolean> | boolean | void;
  goPage?: (page: string) => void;
  setView?: (view: 'A' | 'B' | 'C' | 'IDE') => void;
  openPanel?: (panel: 'files' | 'git' | 'process' | 'terminal') => void;
  currentProjectId?: () => string;
};

const statuses:Record<string,string> = {
  idle:'等待消息',waiting_user:'等待回答',waiting_agents:'角色执行中',attention:'需检查',stopped:'已停止',
  clarifying:'澄清中',ready:'待确认需求',plan_review:'待审计划',awaiting_acceptance:'待验收',empty:'尚未提交'
};

async function history(project:Project,signal:AbortSignal):Promise<PaletteSessionInput[]> {
  const response=await fetch(`/api/chat-history?projectId=${encodeURIComponent(project.id)}&view=active`,{
    signal:AbortSignal.any([signal,AbortSignal.timeout(10000)])
  });
  if(!response.ok)throw new Error('历史读取失败');
  const rows:Thread[]=await response.json();
  return rows.filter(t=>t.project_id===project.id && !t.archived_at && !t.deleted_at &&
    (t.kind==='assistant'||t.kind==='coordination')).map(t=>({...t,project:project.name,agent:t.kind==='assistant'?'ApiX 主对话':'协作进度'}));
}

function conversations(data:Snapshot):Entry[] {
  const projects=new Map(data.projects.map(p=>[p.id,p.name]));
  // 快照按时间倒序，与外部直聊侧栏取同一轮任务。
  const latest=new Map<string,Task>();
  for(const task of data.tasks)if(task.conversation_id&&!latest.has(task.conversation_id))latest.set(task.conversation_id,task);
  return data.conversations.flatMap(c=>{
    const project=projects.get(c.project_id);
    if(project===undefined)return [];
    const task=latest.get(c.id);
    const recent=task?.project_id===c.project_id?task:null;
    return [{...c,kind:'workspace',project,agent:`外部直聊 ${recent?.employee_name??recent?.runtime??''}`,status:recent?.status??'empty'}];
  });
}

function currentProjectFallback():string {
  try { return localStorage.getItem('apix.selectedProject') ?? ''; } catch { return ''; }
}

function renderOptionMarkup(item:PaletteItem, flatIndex:number):string {
  const subtitle = item.type === 'project' ? truncateMiddlePath(item.subtitle, 54) : item.subtitle;
  const metaRight = item.type === 'action' && item.shortcut
    ? html`<span class="navigator-meta"><kbd>${item.shortcut}</kbd><span>${item.badge}</span></span>`
    : html`<span class="navigator-badge${item.type==='project'&&item.active?' is-current':''}">${item.badge}</span>`;
  return html`<div role="option" id="navigator-${flatIndex}" data-flat-index="${flatIndex}" data-item-type="${item.type}" aria-selected="false">
    <div class="navigator-option-copy">
      <strong>${item.title}</strong>
      <small title="${item.subtitle}">${subtitle || '—'}</small>
    </div>` + metaRight + '</div>';
}

export function mountAgentNavigator(
  snapshot:()=>Snapshot,
  labels:Record<string,string>,
  jump:(entry:Entry)=>Promise<boolean>,
  handlers:NavigatorHandlers = {},
) {
  const trigger=document.querySelector<HTMLButtonElement>('#agent-navigator-open')!;
  const dialog=document.createElement('dialog');
  dialog.id='agent-navigator';
  dialog.setAttribute('aria-labelledby','navigator-title');
  dialog.innerHTML=`<header><strong id="navigator-title">快速导航与命令</strong><button type="button" class="text-action" data-navigator-close>关闭</button></header>
    <div class="navigator-controls">
      <input autofocus type="text" role="combobox" aria-label="搜索项目、会话、视图或操作" placeholder="搜索项目或会话，也可以问「任务做到哪了」" aria-controls="navigator-list" aria-expanded="true" autocomplete="off">
      <select aria-label="会话状态"></select>
    </div>
    <div class="navigator-scopes" role="tablist" aria-label="筛选范围"></div>
    <p role="status"></p>
    <div id="navigator-list" role="listbox" aria-label="导航结果"></div>
    <div class="navigator-empty" hidden><span data-empty-text></span><button type="button" class="text-action" data-clear-filters hidden>清空筛选</button></div>
    <small class="navigator-hint">↑ ↓ 选择 · Home/End 首尾 · Enter 执行 · Esc 返回</small>`;
  dialog.querySelector('.navigator-scopes')!.innerHTML=PALETTE_SCOPES.map(s=>html`<button type="button" role="tab" class="navigator-scope-btn" data-scope="${s.id}" aria-selected="${s.id==='all'}">${s.label}</button>`).join('');
  document.body.append(dialog);
  const input=dialog.querySelector('input')!, filter=dialog.querySelector('select')!;
  const scopeTabs=[...dialog.querySelectorAll<HTMLButtonElement>('[data-scope]')];
  const list=dialog.querySelector<HTMLElement>('[role=listbox]')!;
  const emptyBox=dialog.querySelector<HTMLElement>('.navigator-empty')!;
  const emptyText=dialog.querySelector<HTMLElement>('[data-empty-text]')!;
  const clearBtn=dialog.querySelector<HTMLButtonElement>('[data-clear-filters]')!;
  const note=dialog.querySelector('p')!;
  const label=(status:string)=>statuses[status]??labels[status]??status;
  const actions=buildPaletteActions();
  let sessions:PaletteSessionInput[]=[], allItems:PaletteItem[]=[], matches:PaletteItem[]=[];
  let index=0, failed=0, busy=false;
  let activeScope:PaletteScope='all';
  let request:AbortController|undefined;
  let scope:Project[]=[];
  let lastFocused:Element|null=null;

  function optionNode(i:number):HTMLElement|null {
    return list.querySelector<HTMLElement>(`[data-flat-index="${i}"]`);
  }

  function select(next:number) {
    optionNode(index)?.setAttribute('aria-selected','false');
    index=Math.max(0, Math.min(next, Math.max(0, matches.length-1)));
    const option=optionNode(index);
    if(!option){input.removeAttribute('aria-activedescendant');return;}
    option.setAttribute('aria-selected','true');
    input.setAttribute('aria-activedescendant',option.id);
    option.scrollIntoView({block:'nearest'});
  }

  function rebuildItems() {
    const data=snapshot();
    const currentId=handlers.currentProjectId?.()??currentProjectFallback();
    const projectItems=buildProjectItems(data.projects, currentId);
    const sessionItems=buildSessionItems(sessions, label);
    allItems=[...projectItems, ...sessionItems, ...actions];
  }

  function syncScopeUI() {
    for(const tab of scopeTabs){
      const active=tab.dataset.scope===activeScope;
      tab.setAttribute('aria-selected',String(active));
      tab.classList.toggle('is-active',active);
    }
    const statusVisible=(activeScope==='all'||activeScope==='sessions') && filter.options.length>1;
    filter.hidden=!statusVisible;
  }

  function render() {
    rebuildItems();
    syncScopeUI();
    const statusValue=filter.hidden?'':filter.value;
    matches=filterPaletteItems(allItems,{query:input.value,scope:activeScope,status:statusValue});
    const suffix=failed?` · ${failed} 个项目的对话历史不可用`:'';
    if(!matches.length){
      list.replaceChildren();
      list.hidden=true;
      emptyBox.hidden=false;
      const msg=paletteEmptyMessage(activeScope, input.value, statusValue);
      emptyText.textContent=msg;
      clearBtn.hidden=!(input.value.trim()||statusValue||activeScope!=='all');
      note.textContent=`0 条结果${suffix}`;
      input.removeAttribute('aria-activedescendant');
      return;
    }
    emptyBox.hidden=true;
    list.hidden=false;
    note.textContent=`${matches.length} 条结果${suffix}`;
    if(activeScope==='all'&&!input.value.trim()){
      const groups=groupPaletteItems(matches);
      list.innerHTML=groups.map(group=>html`<div class="navigator-group" role="group" aria-label="${group.label}">
        <div class="navigator-group-label" role="presentation">${group.label} · ${group.items.length}</div>` +
        group.items.map(({item,flatIndex})=>renderOptionMarkup(item,flatIndex)).join('') +
      '</div>').join('');
    }else{
      list.innerHTML=matches.map((item,flatIndex)=>renderOptionMarkup(item,flatIndex)).join('');
    }
    select(0);
  }

  function clear() {
    request?.abort();
    scope=[];
    input.readOnly=false;
    filter.disabled=false;
    sessions=[];
    allItems=[];
    matches=[];
    activeScope='all';
    input.value='';
    filter.replaceChildren();
    filter.hidden=true;
    list.replaceChildren();
    list.hidden=false;
    emptyBox.hidden=true;
    input.removeAttribute('aria-activedescendant');
    note.textContent='';
    syncScopeUI();
  }

  function restoreFocus() {
    const target=resolveRestoreFocus(lastFocused,[
      trigger,
      document.querySelector('#assistant-menu'),
      document.querySelector('#navigation-toggle'),
      document.querySelector('#main-content'),
    ]);
    lastFocused=null;
    target?.focus({preventScroll:true});
  }

  function closeWithFocus() {
    if(dialog.open) dialog.close();
  }

  async function open() {
    if(dialog.open){closeWithFocus();return;}
    if(document.querySelector('dialog[open]'))return;
    lastFocused=document.activeElement;
    clear();
    request=new AbortController();
    const {signal}=request;
    busy=true;failed=0;
    dialog.showModal();
    // 立即渲染项目与视图/操作，会话历史异步补齐，避免网络等待阻塞首屏。
    render();
    note.textContent='正在读取会话…';
    scope=snapshot().projects;
    const results=await Promise.allSettled(scope.map(p=>history(p,signal)));
    if(signal.aborted||!dialog.open)return;
    sessions=conversations(snapshot());
    for(const result of results){
      if(result.status==='fulfilled')sessions.push(...result.value);
      else failed++;
    }
    sessions.sort((a,b)=>b.updated_at.localeCompare(a.updated_at));
    filter.innerHTML='<option value="">全部状态</option>'+[...new Set(sessions.map(e=>e.status))].map(s=>html`<option value="${s}">${label(s)}</option>`).join('');
    busy=false;
    render();
  }

  async function choose(item?:PaletteItem) {
    if(!item||!request)return;
    if(item.type==='project'){
      if (await handlers.selectProject?.(item.projectId)) dialog.close();
      return;
    }
    if(item.type==='action'){
      const spec=item.action;
      // 关闭弹窗后再执行动作，避免焦点恢复覆盖新打开的目标弹窗或页面。
      const skipRestore = spec.kind==='team'||spec.kind==='click'||(spec.kind==='view'&&spec.view==='B');
      if(skipRestore) lastFocused=null;
      dialog.close();
      if(spec.kind==='team') openTeamAutonomy(spec.tab,handlers.currentProjectId?.()??currentProjectFallback());
      else if(spec.kind==='view') handlers.setView?.(spec.view);
      else if(spec.kind==='page') handlers.goPage?.(spec.page);
      else if(spec.kind==='panel') handlers.openPanel?.(spec.panel);
      else document.querySelector<HTMLElement>(spec.selector)?.click();
      return;
    }
    if(busy)return;
    const entry=item.session;
    const {signal}=request;
    busy=true;input.readOnly=true;filter.disabled=true;
    note.textContent='正在确认会话…';
    try {
      const project=snapshot().projects.find(p=>p.id===entry.project_id);
      const rows=project && (entry.kind==='workspace'?conversations(snapshot()):await history(project,signal));
      if(signal.aborted||!dialog.open)return;
      if(rows?.some(r=>r.id===entry.id && r.kind===entry.kind && r.project_id===entry.project_id)) {
        if (await jump(entry)) {
          lastFocused=null;
          dialog.close();
        }
        return;
      }
      sessions=sessions.filter(e=>!(e.id===entry.id&&e.kind===entry.kind&&e.project_id===entry.project_id));
      render();
      note.textContent='会话已不可用，请重新选择。';
    } catch {
      if(signal.aborted||!dialog.open)return;
      sessions=sessions.filter(e=>e.project_id!==entry.project_id||e.kind==='workspace');
      failed++;
      render();
      note.textContent='无法确认会话，已隐藏该项目的对话历史。请重新打开导航重试。';
    } finally {
      if(!signal.aborted){busy=false;input.readOnly=false;filter.disabled=false;}
    }
  }

  dialog.addEventListener('close',()=>{
    if(!dialog.open){
      clear();
      if(lastFocused) restoreFocus();
    }
  });
  dialog.querySelector('[data-navigator-close]')!.addEventListener('click',()=>closeWithFocus());
  dialog.addEventListener('click',event=>{
    if(event.target===dialog)closeWithFocus();
  });
  trigger.onclick=()=>void open();
  for(const tab of scopeTabs){
    tab.onclick=()=>{
      const next=tab.dataset.scope as PaletteScope;
      if(next!==activeScope){
        activeScope=next;
        if(activeScope==='projects'||activeScope==='actions') filter.value='';
        render();
        input.focus({preventScroll:true});
      }
    };
  }
  clearBtn.onclick=()=>{
    input.value='';
    filter.value='';
    activeScope='all';
    render();
    input.focus({preventScroll:true});
  };
  document.addEventListener('keydown',event=>{
    if(event.defaultPrevented||event.isComposing||event.altKey||event.shiftKey||!(event.ctrlKey||event.metaKey)||event.key.toLowerCase()!=='k')return;
    if(!dialog.open&&document.querySelector('dialog[open]'))return;
    event.preventDefault();
    if(!event.repeat)void open();
  });
  document.addEventListener('apix:snapshot',()=>{
    if(!dialog.open)return;
    const visible=new Set(snapshot().projects.map(p=>p.id));
    if(scope.some(p=>!visible.has(p.id)))dialog.close();
    else if(!scope.length && visible.size){dialog.close();void open();}
  });
  input.oninput=()=>render();
  filter.onchange=()=>{render();input.focus({preventScroll:true});};
  input.onkeydown=event=>{
    if(event.isComposing||!matches.length)return;
    if(event.key==='Enter'){event.preventDefault();void choose(matches[index]);}
    else if(event.key==='ArrowDown'||event.key==='ArrowUp'){
      event.preventDefault();
      select((index+(event.key==='ArrowDown'?1:-1)+matches.length)%matches.length);
    }else if(event.key==='Home'){
      event.preventDefault();
      select(0);
    }else if(event.key==='End'){
      event.preventDefault();
      select(matches.length-1);
    }
  };
  list.onclick=event=>{
    const option=(event.target as Element).closest<HTMLElement>('[role=option]');
    if(!option)return;
    const flatIndex=Number(option.dataset.flatIndex);
    if(Number.isInteger(flatIndex))void choose(matches[flatIndex]);
  };
}
