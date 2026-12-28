import {html} from './html.js';

type Project = {id:string; name:string; path:string};
type Task = {id:string; project_id:string; conversation_id:string|null; employee_id:string|null; employee_name:string|null; runtime:string};
type Snapshot = {
  conversations:{id:string; project_id:string; title:string}[];
  tasks:Task[];
  agentConnections:{id:string; name:string; available:boolean; backend:string; executorAccess?:{defaultAuthorized:boolean;projects:Record<string,boolean>}; requiresFullAccess?:boolean}[];
  sessionPolicies:{project_id:string; subject:string; mode:string}[];
  taskImports:{task_id:string}[];
};
type Turn = {projectId:string; conversationId:string|null; agentId:string; prompt:string};
type Created = {conversationId:string; status:string};

export function projectExecutionMode(policies:Snapshot['sessionPolicies'],projectId:string){
  return policies.find(p=>p.project_id===projectId&&p.subject==='apix')?.mode??'full_access';
}

export function supportsDirectChat(agent:Snapshot['agentConnections'][number]){
  return agent.available && (agent.backend==='acp' || (agent.backend==='cli' && agent.id.startsWith('runtime:')));
}

export function sessionAccess(data:Snapshot,projectId:string,agentId:string){
  const agent = data.agentConnections.find(a=>a.id===agentId);
  if(!agent?.available) return {enabled:false,label:agentId?'外部 Agent 不可用':'请选择 外部 Agent'};
  const access=agent.executorAccess;
  if(access && !(access.projects[projectId] ?? access.defaultAuthorized))return {enabled:false,label:'未获本项目授权，请到「项目执行方式 → 执行器授权」核对'};
  const modes = data.sessionPolicies?.filter(p=>p.project_id===projectId && (p.subject==='apix' || p.subject===agentId)).map(p=>p.mode);
  if(!modes) return {enabled:false,label:'等待权限信息'};
  if(modes.includes('read_only')) return {enabled:false,label:'只读，无法提交'};
  const unconfiguredRole=agentId.startsWith('role-') && !data.sessionPolicies.some(p=>p.project_id===projectId && p.subject===agentId);
  if(unconfiguredRole || modes.includes('ask_approval')) return agent.requiresFullAccess
    ? {enabled:false,label:'Amp 不支持逐次确认，请切换 外部 Agent'}
    : {enabled:true,label:'提交后需审批启动'};
  return {enabled:true,label:'提交后自动批准并排队'};
}

export function turnMessage({status}:Created){
  if(status==='awaiting_approval') return '已提交，等待启动审批';
  if(status==='queued') return '已自动批准并入队';
  if(status==='running') return '已开始运行';
  return '已提交';
}

type Tools = {
  state:()=>{data:Snapshot; project?:Project; conversationId:string|null};
  rows:(tasks:Task[])=>string;
  refresh:()=>Promise<boolean>;
  confirm:(title:string,message:string)=>Promise<boolean>;
  submit:(turn:Turn)=>Promise<Created>;
  select:(id:string)=>void;
  toast:(message:string)=>void;
};
type Template = {name:string; agentId:string; prompt:string};

export function mountSessionTools(tools:Tools){
  const dialog = document.createElement('dialog');
  dialog.className = 'editor-dialog session-tools';
  dialog.setAttribute('aria-labelledby','session-tools-title');
  document.body.append(dialog);
  let update:()=>void;
  function open(split:boolean){
    const {project} = tools.state();
    if(!project) return tools.toast('请先选择项目');
    dialog.classList.toggle('split',split);
    dialog.innerHTML = html`<div class="dialog-top"><h2 id="session-tools-title">${split?'双栏会话':'直聊模板'} · ${project.name}</h2><button class="outline-button">关闭</button></div><div class="tool-body"></div><div class="toast" role="status"></div>`;
    dialog.querySelector('button')!.onclick = ()=>dialog.close();
    const body = dialog.querySelector<HTMLElement>('.tool-body')!;
    const render = split ? mountPanes(body,project,tools) : mountTemplates(body,project,tools);
    update = ()=>{
      if(tools.state().project?.id !== project.id) return dialog.close();
      render();
    };
    dialog.showModal();
    update();
  }
  document.getElementById('open-split')!.onclick = ()=>open(true);
  document.getElementById('open-templates')!.onclick = ()=>open(false);
  document.addEventListener('apix:snapshot',()=>{if(dialog.open) update();});
}

async function send(tools:Tools,project:Project,turn:Turn,target:string){
  const agent = tools.state().data.agentConnections.find(item=>item.id===turn.agentId);
  const access = sessionAccess(tools.state().data,project.id,turn.agentId);
  if(!access.enabled) return tools.toast(access.label);
  const message = `${project.name} · ${project.path}\n${target} · ${agent?.name} (${turn.agentId})\n${access.label}。\n\n${turn.prompt}`;
  if(!await tools.confirm('确认提交任务',message)) return;
  if(tools.state().project?.id!==project.id) return tools.toast('项目已切换，请重新选择');
  try {
    const created = await tools.submit(turn);
    await tools.refresh();
    return created;
  } catch(error){tools.toast(String(error));}
}

function mountPanes(body:HTMLElement,project:Project,tools:Tools){
  const {data,conversationId} = tools.state();
  const ids = data.conversations.filter(c=>c.project_id===project.id).map(c=>c.id);
  const left = conversationId ?? ids[0];
  const initial = [left,ids.find(id=>id!==left)];
  // 手动刷新仍复用项目快照，只让发起刷新的栏应用本次结果。
  const refreshing = new Set<number>();
  const panes = ['左栏','右栏'].map((side,index)=>{
    const pane = document.createElement('section');
    pane.setAttribute('aria-label',side);
    pane.innerHTML = html`<header><strong>${side}</strong><select aria-label="${side}会话"></select><button class="text-action">刷新</button></header>
      <div class="pane-history" tabindex="0"></div><textarea rows="2" maxlength="20000" aria-label="${side}任务" placeholder="输入任务，回车换行"></textarea>
      <footer><span role="status"></span><button class="primary-button">提交到${side}</button></footer>`;
    body.append(pane);
    const select = pane.querySelector('select')!;
    const history = pane.querySelector<HTMLElement>('.pane-history')!;
    const input = pane.querySelector('textarea')!;
    const submit = pane.querySelector<HTMLButtonElement>('footer button')!;
    const drafts = new Map<string,string>();
    let id = initial[index] ?? '', previous = '', options = '', busy = false;
    input.oninput = ()=>drafts.set(id,input.value);
    select.onchange = ()=>{
      id = select.value;
      input.value = drafts.get(id) ?? '';
      previous = '';
      render();
    };
    const refresh = pane.querySelector<HTMLButtonElement>('header button')!;
    refresh.onclick = async ()=>{
      refresh.disabled = true;
      refreshing.add(index);
      if(await tools.refresh()) tools.toast(`${side}已刷新`);
      refreshing.delete(index);
      refresh.disabled = false;
    };
    function render(){
      const {data} = tools.state();
      const conversations = data.conversations.filter(c=>c.project_id===project.id);
      const current = conversations.find(c=>c.id===id);
      const choices = '<option value="">选择已有会话</option>'+conversations.map(c=>html`<option value="${c.id}">${c.title} · ${c.id.slice(-6)}</option>`).join('');
      if(options!==choices){
        options = choices;
        select.innerHTML = choices;
        select.value = current ? id : '';
      }
      const tasks = current ? data.tasks.filter(t=>t.project_id===project.id && t.conversation_id===id) : [];
      const latest = tasks[0];
      const agent = data.agentConnections.find(a=>a.id===latest?.employee_id);
      const access = sessionAccess(data,project.id,agent?.id ?? '');
      const enabled = access.enabled && agent?.available && (agent.backend!=='acp' || data.taskImports.some(t=>t.task_id===latest?.id));
      const content = tasks.length ? tools.rows(tasks.reverse()) : '<p>请选择已有会话。可在单栏或模板中创建新会话。</p>';
      if(previous!==content){
        const follow = !previous || history.scrollHeight-history.clientHeight-history.scrollTop<40;
        const top = history.scrollTop;
        history.innerHTML = previous = content;
        history.scrollTop = follow ? history.scrollHeight : top;
      }
      pane.querySelector('footer span')!.textContent = agent && (enabled || !access.enabled) ? `${agent.name} · ${access.label}` : '当前无法提交';
      submit.disabled = input.disabled = !enabled || busy;
      select.disabled = busy;
      submit.onclick = async ()=>{
        const prompt = input.value.trim();
        if(!current || !enabled || busy || !agent) return;
        if(!prompt) return tools.toast('请输入任务');
        busy = true;
        render();
        const result = await send(tools,project,{projectId:project.id,conversationId:id,agentId:agent.id,prompt},`${side} · ${current.title} · ${id}`);
        if(result){
          drafts.delete(id);
          input.value = '';
          tools.toast(`${side}${turnMessage(result)}`);
        }
        busy = false;
        render();
      };
    }
    return render;
  });
  return ()=>panes.forEach((render,index)=>{
    if(!refreshing.size || refreshing.has(index)) render();
  });
}

function mountTemplates(body:HTMLElement,project:Project,tools:Tools){
  const key = `apix.sessionTemplates.v1:${project.id}`;
  let templates:Template[];
  try {
    const stored = JSON.parse(localStorage.getItem(key) ?? '[]');
    if(!Array.isArray(stored) || !stored.every(t=>t && typeof t.name==='string' && typeof t.agentId==='string' && typeof t.prompt==='string')) throw new Error();
    templates = stored;
  } catch {
    body.textContent = '无法读取本地模板，请检查浏览器存储。';
    return ()=>{};
  }
  body.innerHTML = `<label>项目模板<select></select></label><label>模板名称<input maxlength="80" required></label>
    <label>启动外部 Agent<select></select></label><label>任务内容<textarea rows="7" maxlength="20000" required></textarea></label>
    <span role="status"></span>
    <small>仅保存在此浏览器，请勿保存密钥。启动使用当前内容，不会覆盖模板。</small>
    <footer><button class="text-action">删除模板</button><button class="outline-button">保存模板</button><button class="primary-button">启动新会话</button></footer>`;
  const list = body.querySelector('select')!;
  const agents = body.querySelectorAll('select')[1]!;
  const name = body.querySelector('input')!;
  const prompt = body.querySelector('textarea')!;
  const [remove,save,launch] = body.querySelectorAll('button');
  let options = '', busy = false;
  function render(){
    const candidates = tools.state().data.agentConnections.filter(a=>a.available && a.id.startsWith('runtime:') && a.backend!=='acp');
    const choices = '<option value="">选择可用外部 Agent</option>'+candidates.map(a=>html`<option value="${a.id}">${a.name}</option>`).join('');
    if(options!==choices){
      const selected = agents.value;
      agents.innerHTML = options = choices;
      agents.value = selected;
    }
    remove!.disabled = busy || !list.value;
    const access = sessionAccess(tools.state().data,project.id,agents.value);
    body.querySelector('[role=status]')!.textContent = access.label;
    save!.disabled = busy || !agents.value;
    launch!.disabled = busy || !access.enabled;
  }
  function load(){
    const item = templates[Number(list.value)];
    name.value = list.value && item ? item.name : '';
    prompt.value = list.value && item ? item.prompt : '';
    agents.value = list.value && item ? item.agentId : '';
    render();
    if(list.value && !agents.value) tools.toast('原外部 Agent 不可用，请重新选择');
  }
  function show(index:string){
    list.innerHTML = '<option value="">新建模板</option>'+templates.map((t,i)=>html`<option value="${i}">${t.name}</option>`).join('');
    list.value = index;
    load();
  }
  function persist(next:Template[],index:string){
    try {localStorage.setItem(key,JSON.stringify(next));}
    catch {return tools.toast('写入失败，请检查浏览器存储空间');}
    templates = next;
    show(index);
    tools.toast(index ? '模板已保存' : '模板已删除');
  }
  list.onchange = load;
  agents.onchange = render;
  save!.onclick = ()=>{
    const item = {name:name.value.trim(),agentId:agents.value,prompt:prompt.value.trim()};
    if(!item.name || !item.prompt) return tools.toast('请输入名称和任务内容');
    const next = [...templates];
    const index = list.value ? Number(list.value) : next.length;
    next[index] = item;
    persist(next,String(index));
  };
  remove!.onclick = async ()=>{
    const index = Number(list.value);
    if(await tools.confirm('删除模板',templates[index]!.name)) persist(templates.filter((_,i)=>i!==index),'');
  };
  launch!.onclick = async ()=>{
    if(!prompt.value.trim()) return tools.toast('请输入任务内容');
    busy = true;
    render();
    const result = await send(tools,project,{projectId:project.id,conversationId:null,agentId:agents.value,prompt:prompt.value.trim()},`新会话 · ${name.value}`);
    busy = false;
    render();
    if(result && body.isConnected && body.closest('dialog')?.open && tools.state().project?.id===project.id){
      body.closest('dialog')!.close();
      tools.select(result.conversationId);
      tools.toast(turnMessage(result));
    }
  };
  render();
  show(templates.length ? '0' : '');
  return render;
}
