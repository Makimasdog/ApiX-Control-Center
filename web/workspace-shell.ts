import {mountWorkspaceViews, type WorkspaceView} from './workspace-views.js';
import {mountAppearance, THEMES, type AppearanceTheme} from './workspace-appearance.js';
import {mountSshWorkspace} from './ssh-workspace.js';

const element = (id:string) => document.getElementById(id)!;
const viewNames = ['A','B','C','IDE'] as const;
const panels = {files:'assistant-files-toggle',git:'assistant-git-toggle',process:'assistant-details'};
type Snapshot = {projectId:string; data:{projects:{id:string; name:string; path:string}[]}};

export function mountWorkspaceShell(go:(page:string)=>void, legacyNavigation:boolean, dismissNavigation:()=>void) {
  type ShellView=WorkspaceView|'IDE';
  let view:ShellView='A';
  let projectId:string|null=null;
  const views=mountWorkspaceViews({navigate:next=>navigate(next)});
  mountAppearance();
  const sshWorkspace=mountSshWorkspace(()=>projectId);
  const buttons=document.querySelectorAll<HTMLButtonElement>('[data-workspace-view-target]');
  const assistant=element('page-assistant');
  const rail=element('workspace-rail');
  const switcher=document.querySelector<HTMLElement>('.workspace-view-switch')!;

  const modeButton=element('workspace-mode');
  const teamEntry=document.getElementById('main-team-entry')!;
  const offlineDrill=document.getElementById('offline-drill-entry')!;
  const sidebarTeamDrawer=document.getElementById('sidebar-team-drawer')!;
  const overflow=document.getElementById('topbar-overflow')!;
  const reportMode=()=>{
    const narrow=window.innerWidth<768;
    const simple=document.body.dataset.workspaceMode==='simple';
    teamEntry.hidden=simple||narrow;
    sidebarTeamDrawer.hidden=!simple&&narrow;
    offlineDrill.hidden=narrow;
  };
  const overflowToggle=document.createElement('button');
  overflowToggle.type='button';
  overflowToggle.id='workspace-overflow-toggle';
  overflowToggle.className='top-model-button';
  overflowToggle.setAttribute('aria-label','更多顶栏操作');
  overflowToggle.setAttribute('aria-haspopup','true');
  overflowToggle.setAttribute('aria-expanded','false');
  overflowToggle.textContent='更多 ▾';
  overflow.before(overflowToggle);
  const path=document.querySelector<HTMLElement>('.task-path')!;
  element('agent-navigator-open').after(path.cloneNode(true));
  const modeKey='apix.workspaceMode';
  function setMode(simple:boolean){
    const mode=simple?'simple':'pro';
    document.body.dataset.workspaceMode=mode;
    modeButton.textContent=simple?'专业模式':'简洁模式';
    modeButton.title=simple?'当前为简洁模式，切换到专业模式以显示全部工具':'当前为专业模式，切换到简洁模式';
    reportMode();
    try{localStorage.setItem(modeKey,mode);}catch{ /* 仅本页生效 */ }
  }
  const preference=localStorage.getItem(modeKey);
  setMode(preference==='simple'||(preference!=='pro'&&!legacyNavigation));
  modeButton.onclick=()=>setMode(document.body.dataset.workspaceMode!=='simple');
  for(const button of document.querySelectorAll<HTMLButtonElement>('[data-task-path]')){
    button.onclick=()=>{
      dismissNavigation();
      if(button.dataset.taskPath==='start'){
        navigate('A');
        document.dispatchEvent(new Event('apix:focus-composer'));
        return;
      }
      navigate('B');
      views.selectBoardFilter(button.dataset.taskPath==='review'?'review':'all');
    };
  }

  const navigationToggle=element('ws-navigation-toggle');
  const navigationKey='apix.navigationCollapsed';
  function setCollapsed(collapsed:boolean){
    document.body.toggleAttribute('data-navigation-collapsed',collapsed);
    navigationToggle.setAttribute('aria-expanded',String(!collapsed));
    const label=collapsed?'展开左侧导航':'收起左侧导航';
    navigationToggle.title=`${label} (Ctrl+B)`;
    navigationToggle.setAttribute('aria-label',label);
  }
  try{setCollapsed(localStorage.getItem(navigationKey)==='true');}catch{setCollapsed(false);}
  navigationToggle.onclick=()=>{
    const collapsed=!document.body.hasAttribute('data-navigation-collapsed');
    setCollapsed(collapsed);
    try{localStorage.setItem(navigationKey,String(collapsed));}catch{ /* 仅本页生效 */ }
  };
  window.addEventListener('resize',reportMode);

  // 旧页面保持挂载。切换视图时不重新创建会话、编辑器或终端。
  function navigate(next:ShellView,keepPage=false){
    // 四视图都归属主对话工作区；项目管理等独立页面先回到对话，避免视图与页面状态错位。
    if(!assistant.classList.contains('active-page'))go('assistant');
    view=next;
    document.body.dataset.workspaceView=view;
    for(const button of buttons){
      const active=button.dataset.workspaceViewTarget===view;
      button.classList.toggle('is-active',active);
      if(button.getAttribute('role')==='tab'){
        button.setAttribute('aria-selected',String(active));
        button.tabIndex=active?0:-1;
      }else button.setAttribute('aria-pressed',String(active));
    }
    if(view==='A'&&!keepPage)go('assistant');
    views.show(view==='IDE'?'A':view,projectId);
    if(view!=='A'){
      const label=view==='IDE'?'IDE':view==='B'?'任务看板':'代码审查';
      element('breadcrumb-page').textContent=label;
      document.title=label+' · ApiX';
    }else if(!keepPage&&assistant.classList.contains('active-page')){
      element('breadcrumb-page').textContent='对话';
      document.title='对话 · ApiX';
    }
    document.dispatchEvent(new CustomEvent('apix:workspace-view',{detail:view}));
  }
  for(const button of buttons)button.onclick=()=>navigate(button.dataset.workspaceViewTarget as ShellView);
  switcher.onkeydown=event=>{
    const index=viewNames.indexOf(view);
    const keys:Record<string,number>={ArrowLeft:(index+viewNames.length-1)%viewNames.length,ArrowRight:(index+1)%viewNames.length,Home:0,End:viewNames.length-1};
    const next=keys[event.key];
    if(next===undefined)return;
    event.preventDefault();
    navigate(viewNames[next]!);
    switcher.querySelector<HTMLElement>('[aria-selected=true]')!.focus();
  };
  document.addEventListener('keydown',event=>{
    if(document.querySelector('dialog[open],:popover-open')||document.body.hasAttribute('data-navigation-open'))return;
    const inEditable=event.target instanceof Element&&Boolean(event.target.closest('input,textarea,select,[contenteditable=true],.monaco-editor'));
    if((event.ctrlKey||event.metaKey)&&!event.altKey&&!event.shiftKey&&!event.repeat&&event.key.toLowerCase()==='b'&&!inEditable&&window.innerWidth>=768){
      event.preventDefault();
      navigationToggle.click();
      return;
    }
    if(!event.altKey||event.ctrlKey||event.metaKey||event.shiftKey||event.repeat)return;
    if(event.key!=='4'&&view!=='IDE'&&inEditable)return;
    const next=viewNames[Number(event.key)-1];
    if(next){event.preventDefault();navigate(next);}
  });
  document.addEventListener('apix:page',event=>{
    const page=(event as CustomEvent<string>).detail;
    if(!assistant.classList.contains('active-page')){
      if(view!=='A')navigate('A',true);
      for(const button of buttons){
        button.classList.remove('is-active');
        if(button.getAttribute('role')==='tab')button.setAttribute('aria-selected','false');
        else button.setAttribute('aria-pressed','false');
      }
      if(page==='projects')element('breadcrumb-page').textContent='项目管理';
      return;
    }
    if(view!=='A')navigate('A',true);
  });
  document.addEventListener('apix:snapshot',((event:CustomEvent<Snapshot>)=>{
    const {data,projectId:id}=event.detail;
    const project=data.projects.find(p=>p.id===id);
    const name=element('ws-side-project-name'),path=element('ws-side-project-path');
    if(name.textContent!==project?.name)name.textContent=name.title=project?.name??'未选择项目';
    if(path.textContent!==project?.path)path.textContent=path.title=project?.path??'';
    const next=id||null;
    if(projectId!==next){projectId=next;sshWorkspace.setProjectId(next);views.show(view==='IDE'?'A':view,projectId);}
  }) as EventListener, {capture:true}); // 先更新视图的项目 ID，让看板能接收切换后的首份快照。
  element('ws-side-project-switch').onclick=()=>go('projects');
  // 窄屏把任务导航收进「更多」弹层，保证「验收」等入口不被裁切。
  const topbar=document.querySelector<HTMLElement>('.workspace-toolbar')!;
  const topbarTaskPath=topbar.querySelector<HTMLElement>('.task-path')!;
  const moveTaskPath=(into:HTMLElement)=>{
    for(const button of topbarTaskPath.querySelectorAll<HTMLButtonElement>(':scope > [data-task-path]')){
      button.dataset.taskPathMoved=button.dataset.taskPath;
      into.append(button);
    }
  };
  overflowToggle.onclick=()=>{
    if(overflow.matches(':popover-open')){overflow.hidePopover();return;}
    moveTaskPath(overflow);
    overflow.showPopover();
    overflowToggle.setAttribute('aria-expanded','true');
  };
  overflow.addEventListener('beforetoggle',event=>{
    const toggle=event as ToggleEvent;
    overflowToggle.setAttribute('aria-expanded',String(toggle.newState==='open'));
    if(toggle.newState==='closed'&&overflow.querySelector(':scope > [data-task-path]')){
      const active=document.activeElement;
      const shouldRestoreFocus=overflow.contains(active)||active===document.body;
      if(topbarTaskPath.parentElement!==topbar)topbar.insertBefore(topbarTaskPath,element('workspace-mode'));
      topbarTaskPath.append(...overflow.querySelectorAll<HTMLButtonElement>(':scope > [data-task-path]'));
      if(shouldRestoreFocus)overflowToggle.focus({preventScroll:true});
    }
  });
  element('ws-ssh-open').onclick=()=>sshWorkspace.open();
  rail.onclick=event=>{
    const button=(event.target as Element).closest('button');
    if(!button)return;
    if(button.dataset.railPage){go(button.dataset.railPage);return;}
    const panel=button.dataset.railPanel as keyof typeof panels;
    if(!panel&&!button.dataset.railAction)return;
    navigate('A');
    if(panel){
      const toggle=element(panels[panel]);
      if(!toggle.hidden&&toggle.getAttribute('aria-expanded')!=='true')toggle.click();
    }else element('ws-terminal-dock-toggle').click();
  };
  // Git 面板已经按项目请求状态，侧栏直接复用其分支和变更计数。
  const pill=document.querySelector<HTMLElement>('[data-git-branch-pill]');
  function syncBranch(){
    if(!pill)return;
    const branch=element('ws-side-branch-name');
    branch.title=branch.textContent=pill.hidden?'—':pill.textContent||'—';
    element('ws-side-head-code').textContent=pill.dataset.head??'';
  }
  if(pill)new MutationObserver(syncBranch).observe(pill,{childList:true,attributes:true});
  syncBranch();
  function mirrorCount(source:HTMLElement|null,targets:string[]){
    if(!source)return;
    const origin=source;
    function sync(){
      for(const id of targets){
        const badge=element(id);
        badge.hidden=origin.hidden;
        badge.textContent=origin.textContent;
      }
    }
    new MutationObserver(sync).observe(origin,{childList:true,attributeFilter:['hidden']});
    sync();
  }
  mirrorCount(element('assistant-git-badge'),['ws-rail-git-badge','ws-rail-review-badge','ws-right-git-count','ide-git-count']);
  mirrorCount(document.querySelector<HTMLElement>('[data-files-change-badge]')!,['ws-right-files-count']);
  function syncAppearance(){
    const theme=document.documentElement.dataset.appearanceTheme as AppearanceTheme;
    element('workspace-appearance-label').textContent='外观 · '+THEMES[theme].name;
  }
  new MutationObserver(syncAppearance).observe(document.documentElement,{attributeFilter:['data-appearance-theme']});
  syncAppearance();
  navigate('A');
  return {setView:navigate,currentView:()=>view,currentProjectId:()=>projectId};
}
