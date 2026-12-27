import {html} from './html.js';

type Decision={id:string;version:number;title:string;value:string;reason:string;source:string;updatedAt:string;expiresAt:string|null;expired:boolean;history:Decision[]};
const date=(iso:string)=>new Date(iso).toLocaleString();
function summary(d:Decision){
  return html`<p>v${d.version} · ${date(d.updatedAt)} · ${d.expiresAt?'到期 '+date(d.expiresAt):'长期'}</p><strong>${d.title} = ${d.value}</strong><p>理由　${d.reason}</p><p>来源　${d.source}</p>`;
}
function editor(d?:Decision){
  const expiry=d?.expiresAt?new Date(d.expiresAt):null;
  const local=expiry?new Date(+expiry-expiry.getTimezoneOffset()*60000).toISOString().slice(0,16):'';
  return html`<details><summary>${d?'修改或设为过期':'＋ 添加项目决策'}</summary><form class="stacked-form" data-id="${d?.id}">
    <label>决策名称<input name="title" required maxlength="60" placeholder="包管理器" value="${d?.title}"></label>
    <label>选定值<input name="value" required maxlength="160" placeholder="pnpm" value="${d?.value}"></label>
    <label>理由<input name="reason" required maxlength="240" value="${d?.reason}"></label>
    <label>来源<input name="source" required maxlength="120" placeholder="会议记录、文档路径或会话编号" value="${d?.source}"></label>
    <label>到期时间（本地时间，留空长期有效）<input name="expiry" type="datetime-local" value="${local}"></label>
    <button class="outline-button" type="submit">保存决策</button>`+(d&&!d.expired?'<button type="submit" value="expire" class="outline-button">立即过期并保留历史</button>':'')+'<p role="alert"></p></form></details>';
}
export function mountProjectDecisions(root:HTMLElement,api:(url:string,body?:unknown)=>Promise<Decision[]>,selected:()=>string|null){
  let loaded:string|null=null;
  let records:Decision[]=[];
  let generation=0;
  function render(items:Decision[]){
    records=items;
    root.innerHTML='<p>仅当前项目 · 开启自动记忆后，有效决策会随项目对话发送给模型。单独写一行「决策：包管理器=npm」，值有差异时会先请你核对。</p>'+editor()+items.map(d=>
      html`<article class="memory-card"><span class="type-label">${d.expired?'已过期':'有效'} · 项目范围</span><small>决策编号 ${d.id}</small>`+summary(d)+editor(d)+
      (d.history.length?html`<details><summary>历史版本（${d.history.length}）</summary>`+d.history.map(summary).join('')+'</details>':'')+'</article>').join('');
  }
  root.addEventListener('submit',async event=>{
    event.preventDefault();
    const form=event.target as HTMLFormElement;
    if(!loaded||loaded!==selected())return;
    const ticket=++generation;
    const old=records.find(d=>d.id===form.dataset.id);
    const {expiry,...fields}=Object.fromEntries(new FormData(form));
    const buttons=form.querySelectorAll('button');
    buttons.forEach(b=>b.disabled=true);
    try{
      const expire=(event.submitter as HTMLButtonElement|null)?.value==='expire';
      const expiresAt=expire?new Date().toISOString():expiry?new Date(String(expiry)).toISOString():null;
      const result=await api(`/api/projects/${encodeURIComponent(loaded)}/decisions`,{...fields,scope:'project',id:old?.id,version:old?.version??0,expiresAt});
      if(ticket===generation&&loaded===selected())render(result);
    }catch(error){form.querySelector('[role=alert]')!.textContent=(error as Error).message;}
    finally{buttons.forEach(b=>b.disabled=false);}
  });
  return async (visible:boolean,refresh=false)=>{
    const id=selected();
    if(loaded===id&&!refresh)return;
    const ticket=++generation;
    loaded=null;
    records=[];
    root.textContent=id?'正在读取决策…':'请先选择项目';
    if(!visible||!id)return;
    loaded=id;
    try{
      const items=await api(`/api/projects/${encodeURIComponent(id)}/decisions`);
      if(ticket===generation&&id===selected())render(items);
    }catch(error){if(ticket===generation)root.textContent=(error as Error).message;}
  };
}
