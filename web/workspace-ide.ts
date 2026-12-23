export function mountWorkspaceIde(root:HTMLElement) {
  const get = (selector:string)=>root.querySelector<HTMLElement>(selector)!;
  const workspace = get('.assistant-workspace');
  const main = get('.assistant-main');
  const dock = get('#ws-terminal-dock');
  const narrow = matchMedia('(max-width: 960px)');
  const chatNodes = main.querySelectorAll(':scope > .assistant-team, :scope > .assistant-transcript-stage, :scope > #assistant-thinking, :scope > .assistant-compose-wrap');
  workspace.insertAdjacentHTML('beforebegin',`<div class="ide-bar" aria-label="IDE 布局">
    <button type="button" data-ide-panel="files" aria-controls="ws-right">文件</button>
    <button type="button" data-ide-panel="editor">编辑器</button>
    <button type="button" data-ide-panel="chat" aria-controls="ide-chat">Agent 对话</button>
    <button type="button" id="ide-review" title="审查磁盘上的 Git 改动 (Alt+3)">Git 审查 <b id="ide-git-count" hidden></b></button>
  </div>`);
  workspace.insertAdjacentHTML('beforeend','<aside id="ide-chat" aria-label="Agent 对话"></aside>');
  const chat = get('#ide-chat');
  dock.insertAdjacentHTML('beforebegin','<div class="ide-empty">从文件树打开文件，或选择上方的文件标签</div>');
  get('#ide-review').onclick = ()=>document.querySelector<HTMLElement>('.workspace-view-switch [data-workspace-view-target="C"]')!.click();
  const read = (key:string)=>{try{return localStorage.getItem('apix.ide.'+key);}catch{return null;}};
  const save = (key:string,value:string)=>{try{localStorage.setItem('apix.ide.'+key,value);}catch{ /* 存储不可用时仅保留本页状态 */ }};
  const visible = {files:read('files')!=='false',chat:read('chat')!=='false'};
  type Panel = keyof typeof visible | 'editor';
  let panel:Panel = 'editor';
  function layout() {
    for(const button of root.querySelectorAll<HTMLElement>('[data-ide-panel]')) {
      const name = button.dataset.idePanel as Panel;
      const shown = narrow.matches ? panel===name : name==='editor'||visible[name];
      root.classList.toggle('ide-show-'+name,shown);
      button.setAttribute('aria-pressed',String(shown));
    }
  }
  function reveal(name:Panel) {
    panel = name;
    if(!narrow.matches && name!=='editor') {
      visible[name] = true;
      save(name,'true');
    }
    layout();
  }
  for(const button of root.querySelectorAll<HTMLElement>('[data-ide-panel]')) {
    const name = button.dataset.idePanel as Panel;
    button.onclick = ()=>{
      if(narrow.matches || name==='editor') return reveal(name);
      visible[name] = !visible[name];
      save(name,String(visible[name]));
      layout();
    };
  }
  narrow.addEventListener('change',layout);
  layout();

  function splitter(name:string,label:string,initial:number,min:number,max:number) {
    const horizontal = name==='terminal';
    const handle = document.createElement('div');
    handle.className = 'ide-split ide-'+name;
    handle.tabIndex = 0;
    handle.setAttribute('role','separator');
    handle.setAttribute('aria-label',label);
    handle.setAttribute('aria-orientation',horizontal?'horizontal':'vertical');
    handle.setAttribute('aria-valuemin',String(min));
    handle.setAttribute('aria-valuemax',String(max));
    if(horizontal) dock.before(handle); else workspace.append(handle);
    const key = name+'Size';
    let size = Number(read(key)) || initial;
    function resize(value:number) {
      size = Math.round(Math.max(min,Math.min(max,value)));
      root.style.setProperty('--ide-'+name,size+'px');
      handle.setAttribute('aria-valuenow',String(size));
    }
    resize(size);
    const position = (event:PointerEvent)=>horizontal ? -event.clientY : name==='chat' ? -event.clientX : event.clientX;
    let offset = 0;
    handle.onpointerdown = event=>{
      if(event.button!==0)return;
      handle.setPointerCapture(event.pointerId);
      offset = size-position(event);
      event.preventDefault();
    };
    handle.onpointermove = event=>{if(handle.hasPointerCapture(event.pointerId))resize(position(event)+offset);};
    handle.onlostpointercapture = ()=>save(key,String(size));
    handle.onkeydown = event=>{
      const keys = horizontal ? ['ArrowDown','ArrowUp'] : name==='chat' ? ['ArrowRight','ArrowLeft'] : ['ArrowLeft','ArrowRight'];
      if(!keys.includes(event.key))return;
      event.preventDefault();
      resize(size+(event.key===keys[0]?-16:16));
      save(key,String(size));
    };
  }
  splitter('files','文件树宽度',232,180,420);
  splitter('chat','对话宽度',380,300,640);
  splitter('terminal','终端高度',220,120,560);
  return {
    reveal,
    setEnabled(enabled:boolean) {
      // 只移动对话区，预览、Monaco 和终端始终留在原挂载点。
      if(enabled && !chat.childElementCount) chat.append(...chatNodes);
      if(!enabled && chat.childElementCount) dock.before(...chatNodes);
    },
  };
}
