import {mountTerminals} from './workspace-terminal.js';
import {html} from './html.js';
import {createProjectHistory,sceneStore} from './workspace-continuity.js';

type Tab = {kind:'chat'|'file'|'terminal'|'diff'; id:string; title:string};
const key = (tab:Tab) => `${tab.kind}:${tab.id}`;

export function mountWorkspaceTabs(
  root:HTMLElement,
  select:(tab:Tab,restore?:boolean)=>void,
  options:{ canClose?: (tab:Tab)=>boolean } = {},
) {
  const list = root.querySelector<HTMLElement>('#workspace-tabs')!;
  const back = root.querySelector<HTMLButtonElement>('#workspace-back')!;
  const tabs = new Map<string,Tab>();
  const dirtyTabs = new Set<string>();
  const switchDocuments = createProjectHistory<Tab>();
  let chatIds = new Set<string>();
  let restoringChats = false;
  let savedOrder:string[] = [];
  const unloaded = new Set<string>();
  function orderedTabs() {
    const ordered = new Map<string,Tab>();
    for (const id of savedOrder) {
      const tab = tabs.get(id);
      if (tab) ordered.set(id,tab);
      else if (id.startsWith('chat:') && chatIds.has(id.slice(5))) ordered.set(id,{kind:'chat',id:id.slice(5),title:'主对话'});
    }
    for (const [id,tab] of tabs) ordered.set(id,tab);
    return ordered;
  }
  const chatKey = (id:string) => 'apix.workspace.chats.v1:'+id;
  function saveChats() {
    if(!project) return;
    try { sessionStorage.setItem(chatKey(project),JSON.stringify([...chatIds])); }
    catch { /* 存储不可用时仍可在当前页面操作标签。 */ }
  }
  let recent:string[] = [];
  let project = '';
  let active = '';
  const terminals = mountTerminals(root,()=>project,(id,title)=>open({kind:'terminal',id,title:title??'终端 '+id}));
  let ide = false;
  let dockOpen = false;
  function latest(...kinds:Tab['kind'][]) {
    const id = recent.slice().reverse().find(id=>kinds.includes(tabs.get(id)!.kind));
    return id ? tabs.get(id) : undefined;
  }
  function syncPanes(focusTerminal = false) {
    const selected = tabs.get(active);
    const doc = ide ? latest('file','diff') : selected;
    root.classList.toggle('reading-file',doc?.kind==='file');
    root.classList.toggle('reading-git-diff',doc?.kind==='diff');
    const terminal = ide ? (dockOpen ? latest('terminal') : undefined) : selected;
    terminals.show(terminal?.kind==='terminal'?terminal.id:'',focusTerminal);
  }
  function selectTab(tab:Tab) {
    if(tab.kind==='terminal') open(tab);
    else select(tab,unloaded.has(key(tab)));
  }
  function revealActive() {
    const current = list.querySelector<HTMLElement>('[aria-selected=true]');
    current?.parentElement?.scrollIntoView({block:'nearest',inline:'nearest'});
  }
  new ResizeObserver(revealActive).observe(list);

  function render() {
    const selected = ide ? latest('file','diff') : latest('file','diff','chat');
    sceneStore.saveLayout(project,[...orderedTabs().values()],selected?key(selected):active);
    back.disabled = recent.length < 2;
    const focused = list.contains(document.activeElement);
    const shown = ide ? latest('file','diff') : tabs.get(active);
    const selectedId = shown ? key(shown) : '';
    list.innerHTML = [...tabs].map(([id,tab]) => {
      const prefix = tab.kind==='file' ? '编辑 ' : tab.kind==='diff' ? (tab.id.startsWith('staged:') ? '已暂存差异 ' : '差异 ') : '';
      const label = prefix + tab.title;
      const dirty = dirtyTabs.has(id);
      return html`<div class="workspace-tab">
        <button type="button" role="tab" data-tab="${id}" aria-selected="${selectedId===id}" tabindex="${selectedId===id?0:-1}" title="${label}" aria-label="${label}${dirty?' 未保存':''}">
          <svg class="icon" aria-hidden="true"><use href="#icon-${tab.kind==='diff'?'git-branch':tab.kind}"/></svg><span>${prefix}${prefix?tab.title.split('/').pop():tab.title}</span>` + (dirty?'<span class="workspace-tab-dirty" title="未保存">●</span>':'') +
        '</button>' + (tab.id ? html`<button type="button" data-dismiss="${id}" tabindex="-1" aria-label="关闭 ${label}" title="关闭标签 (Delete)"><svg class="icon" aria-hidden="true"><use href="#icon-close"/></svg></button>` : '') + '</div>';
    }).join('');
    const current = list.querySelector<HTMLElement>('[aria-selected=true]');
    if(focused) current?.focus({preventScroll:true});
    revealActive();
  }
  function open(tab:Tab) {
    active = key(tab);
    unloaded.delete(active);
    tabs.set(active,tab);
    recent = [...recent.filter(id=>id!==active),active];
    if(tab.kind==='terminal') dockOpen = true;
    syncPanes(tab.kind==='terminal');
    render();
  }
  function remove(id:string) {
    if(id.startsWith('chat:') && chatIds.delete(id.slice(5))) saveChats();
    unloaded.delete(id);
    tabs.delete(id);
    recent = recent.filter(item=>item!==id);
  }
  function close(id:string) {
    const tab = tabs.get(id);
    if(!tab?.id) return;
    if(options.canClose && !options.canClose(tab)) return;
    if(tab.kind==='terminal') terminals.close(tab.id);
    dirtyTabs.delete(id);
    const closingDocument = ide && latest('file','diff')===tab;
    remove(id);
    const previous = latest('file','diff');
    if(closingDocument && previous) selectTab(previous);
    else if(id===active) selectTab(tabs.get(recent.at(-1)??'') ?? {kind:'chat',id:'',title:'主对话'});
    else { syncPanes(); render(); }
  }
  back.onclick = () => {
    const previous = tabs.get(recent.at(-2)??'');
    if(previous) selectTab(previous);
  };
  list.onclick = event => {
    const button = (event.target as Element).closest('button');
    if(!button) return;
    if(button.dataset.dismiss) close(button.dataset.dismiss);
    const tab = tabs.get(button.dataset.tab??'');
    if(tab && (key(tab)!==active || (ide && tab.kind==='terminal'))) selectTab(tab);
  };
  list.onkeydown = event => {
    const items = [...tabs.values()];
    const index = items.findIndex(tab=>key(tab)===active);
    const targets:Record<string,number> = {Home:0,End:items.length-1,ArrowLeft:index-1,ArrowRight:index+1};
    if(event.key==='Delete') close(active);
    else if(Object.hasOwn(targets,event.key)) selectTab(items[(targets[event.key]!+items.length)%items.length]!);
    else return;
    event.preventDefault();
    list.querySelector<HTMLElement>('[aria-selected=true]')?.focus();
  };
  return {
    setIde(enabled:boolean) {
      if(ide===enabled) return;
      ide = enabled;
      syncPanes();
      render();
    },
    collapseDock() {
      dockOpen = false;
      if(tabs.get(active)?.kind==='terminal') open(latest('file','diff','chat') ?? {kind:'chat',id:'',title:'主对话'});
      else syncPanes();
    },
    savedChats(projectId:string) {
      const layout = sceneStore.layout(projectId);
      if (layout) return new Set([...layout.tabs.values()].filter(t=>t.kind==='chat'&&t.id).map(t=>t.id));
      try {
        const ids:unknown = JSON.parse(sessionStorage.getItem(chatKey(projectId))??'null');
        if(Array.isArray(ids) && ids.every(id=>typeof id==='string' && id)) return new Set<string>(ids);
      } catch { /* 忽略不可读的标签记录。 */ }
      return undefined;
    },
    pendingChats() { return restoringChats ? [...chatIds] : []; },
    restoreChats(sessions:{id:string;title:string}[]) {
      if(!restoringChats) return;
      restoringChats=false;
      const titles=new Map(sessions.map(s=>[s.id,s.title]));
      const others=[...tabs.values()].filter(tab=>tab.kind!=='chat'||!tab.id);
      tabs.clear();
      for(const id of chatIds) {
        if(!titles.has(id)) { chatIds.delete(id); continue; }
        tabs.set('chat:'+id,{kind:'chat',id,title:titles.get(id)||'主对话'});
      }
      for(const tab of others) tabs.set(key(tab),tab);
      const ordered = orderedTabs();
      savedOrder=[];
      tabs.clear();
      for (const [id,tab] of ordered) tabs.set(id,tab);
      recent=recent.filter(id=>tabs.has(id));
      for(const id of chatIds) if(!recent.includes('chat:'+id)) recent.unshift('chat:'+id);
      saveChats();
      render();
    },
    chat(projectId:string,id:string,title?:string,savedChats?:Set<string>) {
      const changed = project!==projectId;
      const chat:Tab = {kind:'chat',id,title:title||(!changed && tabs.get('chat:'+id)?.title)||'主对话'};
      if(changed) {
        const documents = [...tabs.values()].filter(tab=>tab.kind==='file'||tab.kind==='diff');
        terminals.clear();
        dirtyTabs.clear();
        tabs.clear(); recent=[];
        tabs.set(key(chat),chat);
        // recent 决定 IDE 展示的文档，后台标签在点击加载前不能进入它。
        const layout=sceneStore.layout(projectId);
        const memory=switchDocuments(project,documents,projectId);
        unloaded.clear();
        savedOrder=layout?[...layout.tabs.keys()]:[];
        for(const tab of layout?.tabs.values()??memory) {
          if(tab.kind==='chat') continue;
          tabs.set(key(tab),tab);
          unloaded.add(key(tab));
        }
        project=projectId;
        chatIds=savedChats??new Set<string>();
        restoringChats=chatIds.size>0;
        if(!restoringChats) savedOrder=[];
      }
      if(id) {
        remove('chat:');
        if(!chatIds.has(id)) { chatIds.add(id); saveChats(); }
      }
      open(chat);
    },
    update(id:string,title:string) {
      const tab = tabs.get('chat:'+id);
      if(tab && tab.title!==title) { tab.title=title; render(); }
    },
    file(path:string) { open({kind:'file',id:path,title:path}); },
    setDirty(kind:Tab['kind'],id:string,dirty:boolean) {
      const k = `${kind}:${id}`;
      if (dirty) dirtyTabs.add(k);
      else dirtyTabs.delete(k);
      render();
    },
    renameFile(oldPath:string,newPath:string) {
      const oldKey = `file:${oldPath}`;
      const tab = tabs.get(oldKey);
      if (!tab) return;
      const newKey = `file:${newPath}`;
      tabs.delete(oldKey);
      tabs.set(newKey,{kind:'file',id:newPath,title:newPath});
      if (dirtyTabs.delete(oldKey)) dirtyTabs.add(newKey);
      recent = recent.map(item=>item===oldKey?newKey:item);
      if (active===oldKey) active = newKey;
      render();
    },
    closeFile() { const tab = ide ? latest('file') : tabs.get(active); if(tab?.kind==='file') close(key(tab)); },
    diff(id:string,title:string) { open({kind:'diff',id,title}); },
    closeDiff(id?:string) { const tab = id ? tabs.get('diff:' + id) : (ide ? latest('diff') : tabs.get(active)); if(tab?.kind==='diff') close(key(tab)); },
    forget(id:string) {
      remove('chat:'+id);
      render();
      return latest('chat')?.id??'';
    },
    unavailable(kind:'file'|'diff',id:string) {
      const target=kind+':'+id;
      remove(target);
      if(active===target) this.returnToChat();
      else { syncPanes(); render(); }
    },
    returnToChat() {
      const id = recent.filter(item=>item.startsWith('chat:')).at(-1);
      select(tabs.get(id??'')??{kind:'chat',id:'',title:'主对话'});
    },
  };
}
