import {renderTeamRoles} from './team-autonomy-hub.js';
import {html} from './html.js';

type Role={id:string;name:string;runtime:string;role:string;department:string;enabled:number;tags:string[];rolePrompt:string;version:number};
type Actions={
  state:()=>{project?:{id:string;name:string};runtimes:{id:string;name:string;managed:boolean;available:boolean}[]};
  api:<T>(path:string,body?:unknown)=>Promise<T>;
  refresh:()=>Promise<unknown>;
};

export function mountTeamRoles({state,api,refresh}:Actions){
  const trigger=document.querySelector<HTMLButtonElement>('#team-roles-open')!;
  const dialog=document.createElement('dialog');
  dialog.id='team-roles';
  dialog.setAttribute('aria-labelledby','team-title');
  dialog.innerHTML=`<header><strong id="team-title">团队</strong><button data-close>关闭</button></header>
    <div data-body></div><p role="alert"></p>`;
  document.body.append(dialog);
  const body=dialog.querySelector<HTMLElement>('[data-body]')!;
  const error=dialog.querySelector('[role=alert]')!;
  const focus=(selector:string)=>body.querySelector<HTMLElement>(selector)?.focus();
  let roles:Role[]=[];
  let revision=0;
  async function list(selected?:string){
    const request=++revision;
    error.textContent='';
    body.textContent='正在读取角色…';
    try{
      const result=await api<Role[]>('/api/team-roles');
      if(request!==revision)return;
      roles=result;
      const {project}=state();
      body.innerHTML=`<p>角色在所有项目中共用。同一个外部 Agent 可以承担多个角色。新角色默认逐次审批。创建或启用角色不会开启自动协作，也不会更改项目权限。</p>
        <div class="external-row"><button data-create>创建角色</button><button data-connect>前往接入</button></div>`+
        (roles.map(r=>html`<article class="external-row"><div><strong>${r.name}</strong> · ${r.enabled?'已启用':'已停用'}
          <small>${r.runtime} · ${r.role}</small><small>${r.tags.join(' · ')}</small><small hidden data-team-role="${r.id}"></small></div>
          <button data-edit="${r.id}" aria-label="编辑 ${r.name}">编辑</button>`+
          (project?html`<button data-policy="${r.id}" aria-label="${r.name} 的项目权限">项目权限</button>`:'')+'</article>').join('')||'<p>还没有角色。先接入一个本机 CLI，再为它创建角色。</p>')+
        (project?html`<footer><strong>当前项目 · ${project.name}</strong><p>在项目中选择参与协作的角色。停用角色会阻止新派工，已有授权仍保留。</p>
          <div class="external-row"><button data-settings="workflow">项目权限与自动协作</button><button data-settings="autonomy">自主交付与验收</button><button data-settings="scheduling">调度与能力档案</button></div></footer>`:'<p>选择项目后可设置权限、自动协作和调度。</p>');
      renderTeamRoles();
      focus(selected?`[data-edit="${CSS.escape(selected)}"]`:'[data-create]');
    }catch(e){body.textContent='';error.textContent=String(e);}
  }
  async function permission(r:Role){
    const {project}=state();
    if(!project)return;
    const request=++revision;
    body.textContent='正在读取项目权限…';
    error.textContent='';
    try{
      const query=new URLSearchParams({projectId:project.id,subject:r.id});
      const {mode,version}=await api<{mode:string;version:number}>(`/api/permissions?${query}`);
      if(request!==revision)return;
      body.innerHTML=html`<form class="stacked-form"><strong>${project.name} · ${r.name}</strong>
        <label>项目权限<select name="mode"><option value="read_only">只读规划</option><option value="ask_approval">请求批准</option><option value="full_access">完全访问</option></select></label>
        <p>仅影响当前项目。完全访问允许自动执行命令、修改文件并产生模型费用。实际执行还受项目权限限制。</p>
        <div class="external-row"><button type="submit" disabled>保存项目权限</button><button type="button" data-cancel>取消</button></div></form>`;
      const form=body.querySelector('form')!;
      const select=form.querySelector('select')!;
      select.value=mode;
      select.focus();
      const save=form.querySelector<HTMLButtonElement>('[type=submit]')!;
      select.onchange=()=>{save.disabled=select.value===mode;};
      form.querySelector('[data-cancel]')!.addEventListener('click',()=>void list(r.id));
      form.onsubmit=async event=>{
        event.preventDefault();
        if(save.disabled)return;
        save.disabled=true;
        try{
          await api('/api/permissions',{projectId:project.id,subject:r.id,version,mode:select.value});
          await refresh();
          if(form.isConnected)await list(r.id);
        }catch(e){error.textContent=String(e);save.disabled=false;}
      };
    }catch(e){body.textContent='';error.textContent=String(e);}
  }
  function edit(r?:Role){
    const installed=state().runtimes.filter(a=>a.managed&&a.available);
    error.textContent='';
    body.innerHTML=html`<form class="stacked-form"><strong>${r?'编辑角色':'创建角色'}</strong>
      <label>角色名称<input name="name" required maxlength="100" value="${r?.name??''}" placeholder="例如，代码审查员"></label>
      <label>职责<input name="role" required maxlength="100" value="${r?.role??''}" placeholder="例如，检查回归风险并报告证据"></label>
      <label>外部 Agent<select name="runtime" required ${r?'disabled':''}>`+
      (r?html`<option value="${r.runtime}">${r.runtime}</option>`:'<option value="">选择已安装的外部 Agent</option>'+installed.map(a=>html`<option value="${a.id}">${a.name}</option>`).join(''))+
      '</select></label>'+(r?'<small>更换外部 Agent 请创建新角色，已有权限和历史保留在当前身份。</small>':installed.length?'':'<button type="button" data-connect>先接入本机 CLI</button>')+
      html`<label>角色提示词（可选）<textarea name="rolePrompt" rows="4" maxlength="4000" placeholder="仅派给此角色时附加，不能授予权限">${r?.rolePrompt??''}</textarea></label>
      <label>能力标签（逗号分隔）<input name="tags" value="${r?.tags.join('，')??''}" placeholder="TypeScript，测试，代码审查"></label>
      <label>部门（可选）<input name="department" maxlength="100" value="${r?.department??''}"></label>
      <label>状态<select name="enabled"><option value="true">启用</option><option value="false" ${r?.enabled===0?'selected':''}>停用</option></select></label>
      <div class="external-row"><button type="submit">保存角色</button><button type="button" data-cancel>取消</button></div></form>`;
    dialog.scrollTop=0;
    focus('[name=name]');
    const form=body.querySelector('form')!;
    form.querySelector('[data-cancel]')!.addEventListener('click',()=>void list(r?.id));
    form.onsubmit=async event=>{
      event.preventDefault();
      const {name,role,department,runtime,enabled,tags,rolePrompt}=Object.fromEntries(new FormData(form));
      const profile={version:r?.version??0,rolePrompt,tags:String(tags).split(/[,，]/).map(t=>t.trim()).filter(Boolean)};
      const save=form.querySelector<HTMLButtonElement>('[type=submit]')!;
      save.disabled=true;
      try{
        await api(r?`/api/employees/${encodeURIComponent(r.id)}`:'/api/employees',{name,role,department,runtime:r?.runtime??runtime,enabled:enabled==='true',profile});
        await refresh();
        if(form.isConnected)await list(r?.id);
      }catch(e){error.textContent=String(e);save.disabled=false;}
    };
  }
  trigger.onclick=()=>{dialog.showModal();dialog.scrollTop=0;void list();};
  dialog.onclose=()=>{revision++;body.replaceChildren();roles=[];};
  dialog.onclick=event=>{
    const button=(event.target as Element).closest('button');
    if(!button)return;
    const d=button.dataset;
    if('close' in d)dialog.close();
    else if('create' in d)edit();
    else if(d.policy)void permission(roles.find(r=>r.id===d.policy)!);
    else if(d.edit)edit(roles.find(r=>r.id===d.edit));
    else if('connect' in d){
      dialog.close();
      document.querySelector<HTMLButtonElement>('#external-agents-open')!.click();
      document.querySelector<HTMLButtonElement>('[aria-controls=external-connections]')!.click();
    }else if(d.settings){
      dialog.close();
      document.dispatchEvent(new CustomEvent('apix:team-setup',{detail:d.settings}));
    }
  };
}
