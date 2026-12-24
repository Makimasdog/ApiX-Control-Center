import {html} from './html.js';

type Project = {id:string,name:string,path:string};
type Preference = {favorite?:boolean,pinned?:boolean,group?:string};
type Tree = {key:string,path:string,branch?:string,head?:string,locked:boolean,unavailable:boolean,dirty:boolean,projectId?:string};
const storageKey = 'apix.projectOrganizer.v1';
const prefs = new Map<string,Preference>();
try {
  for (const [id,value] of Object.entries<Preference>(JSON.parse(localStorage.getItem(storageKey) || '{}'))) {
    if (value && typeof value==='object' && (!value.group || typeof value.group==='string')) prefs.set(id,value);
  }
} catch { /* 损坏的偏好不影响项目加载 */ }

export function pinnedFirst(projects:Project[]) {
  const rank = (p:Project)=>prefs.get(p.id)?.pinned ? 1 : 0;
  return [...projects].sort((a,b)=>rank(b)-rank(a));
}

export function mountProjectOrganizer(state:()=>{projects:Project[],current:string|null},
  api:(path:string,body:object)=>Promise<{id:string,trees:Tree[],canWrite:boolean}>,
  selectProject:(id:string,automatic?:boolean)=>Promise<boolean>,renderProjects:()=>void) {
  const dialog = document.createElement('dialog');
  dialog.id = 'project-organizer';
  dialog.className = 'editor-dialog';
  dialog.setAttribute('aria-labelledby','organizer-title');
  dialog.innerHTML = `<div class="dialog-top"><h2 id="organizer-title">项目整理</h2><button data-close>关闭</button></div>
    <p role="alert"></p><section></section>`;
  document.body.append(dialog);
  const panel = dialog.querySelector('section')!;
  const error = dialog.querySelector('p')!;
  let favorites = false, group = '', revision = 0;
  document.querySelector('#project-organizer-open')!.addEventListener('click',event=>{
    event.preventDefault(); event.stopPropagation();
    favorites = false; group = '';
    render(); dialog.showModal();
  });
  dialog.addEventListener('close',()=>revision++);

  function render() {
    revision++;
    error.textContent = '';
    const {projects,current} = state();
    const groups = new Set(projects.map(p=>prefs.get(p.id)?.group).filter(Boolean));
    if (!groups.has(group)) group = '';
    const options = [...groups].map(g=>html`<option value="${g}">${g}</option>`).join('');
    const cards = pinnedFirst(projects).map(p=>{
      const pref = prefs.get(p.id);
      if ((favorites && !pref?.favorite) || (group && group!==pref?.group)) return '';
      return html`<article data-project="${p.id}"><strong>${p.name}${current===p.id?' · 当前项目':''}</strong><p>${p.path}</p>
        <div><button data-favorite aria-pressed="${!!pref?.favorite}">${pref?.favorite?'取消收藏':'收藏'}</button>
        <button data-pin aria-pressed="${!!pref?.pinned}">${pref?.pinned?'取消置顶':'置顶'}</button>
        <button data-trees>Git 工作树</button><button data-switch="${p.id}">切换项目</button></div>
        <form><input aria-label="自定义分组" name="group" list="organizer-groups" placeholder="输入或选择分组，留空移出" maxlength="32" value="${pref?.group}"><button>保存分组</button></form></article>`;
    }).join('');
    panel.innerHTML = html`<div><button data-filter aria-pressed="${favorites}">${favorites?'显示全部项目':'只看收藏'}</button>
      <select aria-label="筛选分组"><option value="">全部分组</option>`+options+`</select></div><datalist id="organizer-groups">`+options+'</datalist>'+(cards || '<p>暂无匹配项目</p>');
    panel.querySelector('select')!.value = group;
  }
  function save(id:string,change:Preference) {
    const next = {...prefs.get(id),...change};
    try { localStorage.setItem(storageKey,JSON.stringify({...Object.fromEntries(prefs),[id]:next})); }
    catch { error.textContent = '无法保存，请检查浏览器存储空间'; return; }
    prefs.set(id,next);
    render(); renderProjects();
  }
  async function worktrees(id:string,body?:object) {
    const token = ++revision;
    const path = `/api/projects/${encodeURIComponent(id)}/worktrees`;
    error.textContent = '';
    panel.innerHTML = '<button data-back>返回项目</button><p role="status">正在读取 Git 工作树…</p>';
    try {
      if (body) {
        const result = await api(path,body);
        if (token!==revision) return;
        if (result.id && await selectProject(result.id, true)) return dialog.close();
      }
      const {trees,canWrite} = await api(path,{action:'list'});
      if (token!==revision) return;
      panel.innerHTML = html`<div><button data-back>返回项目</button><strong>${state().projects.find(p=>p.id===id)?.name} · Git 工作树</strong><button data-trees data-project="${id}">刷新</button></div>`+
        trees.map(t=>html`<article data-project="${id}"><strong>${t.branch || '分离 HEAD'} · ${t.head?.slice(0,8)}</strong>
          <p>${t.path}</p><div>${t.unavailable?'不可用':t.dirty?'有改动':'干净'}${t.locked?' · 已锁定':''}`+
          (t.unavailable?'':t.projectId===state().current?'当前项目':t.projectId?html`<button data-switch="${t.projectId}">切换项目</button>`:
            canWrite?html`<button data-import="${t.key}">导入并切换</button>`:'未导入')+'</div></article>').join('')+
        (canWrite?html`<p>从所选项目的 HEAD 创建，目录由 ApiX 分配。未提交的改动保留在原工作树。</p>
          <form data-project="${id}"><input required maxlength="96" name="branch" aria-label="新分支名" placeholder="feat/example"><button class="primary-button">创建工作树</button></form>`:'<p>导入和创建需要项目完全访问权限。</p>');
    } catch (e) {
      if (token===revision) {
        error.textContent = (e as Error).message;
        panel.innerHTML = html`<button data-back>返回项目</button><button data-trees data-project="${id}">刷新工作树</button>`;
      }
    }
  }
  async function switchTo(id:string) {
    if (await selectProject(id)) dialog.close();
  }
  panel.addEventListener('change',event=>{
    if (event.target instanceof HTMLSelectElement) { group=event.target.value; render(); }
  });
  panel.addEventListener('submit',event=>{
    event.preventDefault();
    const form = event.target as HTMLFormElement;
    const id = form.closest<HTMLElement>('[data-project]')!.dataset.project!;
    const input = form.querySelector('input')!;
    if (input.name==='group') save(id,{group:input.value.trim()});
    else void worktrees(id,{action:'create',branch:input.value.trim()});
  });
  dialog.addEventListener('click',event=>{
    const button = (event.target as Element).closest('button');
    if (!button) return;
    const d = button.dataset;
    const id = button.closest<HTMLElement>('[data-project]')?.dataset.project;
    if ('close' in d) dialog.close();
    if ('back' in d) render();
    if ('filter' in d) {favorites=!favorites;render();}
    if (d.switch) void switchTo(d.switch);
    if (!id) return;
    if ('favorite' in d) save(id,{favorite:!prefs.get(id)?.favorite});
    if ('pin' in d) save(id,{pinned:!prefs.get(id)?.pinned});
    if ('trees' in d) void worktrees(id);
    if (d.import) void worktrees(id,{action:'import',key:d.import});
  });
}
