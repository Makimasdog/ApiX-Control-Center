export type CliChoice={runtime:string;id?:string};
type History={agents:{name:string;available:boolean}[];sessions:(CliChoice & {title:string;time:number})[];partial:boolean};
const labels:Record<string,string>={omp:'OMP',pi:'Pi',codex:'Codex',claude:'Claude Code',opencode:'OpenCode',gemini:'Gemini',kimi:'Kimi',amp:'Amp',antigravity:'Antigravity'};

export function mountCliPicker(trigger:HTMLElement,project:()=>string,start:(choice:CliChoice)=>void) {
  const dialog=document.createElement('dialog');
  dialog.className='cli-picker'; dialog.setAttribute('aria-label','项目 CLI 会话');
  dialog.innerHTML=`<header><strong>项目 CLI 会话</strong><button type="button">关闭</button></header>
    <p>以本机用户权限启动，可访问项目外文件。再次新建可并行使用同一 CLI。</p>
    <div class="cli-agents"></div><h3>本项目历史</h3><p role="status"></p><div class="cli-records"></div>`;
  document.body.append(dialog);
  const agents=dialog.querySelector<HTMLElement>('.cli-agents')!;
  const records=dialog.querySelector<HTMLElement>('.cli-records')!;
  const status=dialog.querySelector<HTMLElement>('[role=status]')!;
  let socket:WebSocket|undefined;
  function clear() {
    socket?.close(); socket=undefined;
    dialog.close(); agents.replaceChildren(); records.replaceChildren();
  }
  dialog.querySelector('button')!.onclick=clear;
  dialog.oncancel=clear;
  function choice(parent:HTMLElement,text:string,cli:CliChoice,available:boolean) {
    const item=document.createElement('button');
    item.type='button'; item.textContent=text; item.disabled=!available;
    item.title=available?text:'未找到可直接启动的 CLI';
    item.onclick=()=>{clear();start(cli);};
    parent.append(item);
  }
  trigger.onclick=()=>{
    const current=project();
    if (!current) return window.alert('请先选择本机项目');
    clear(); dialog.showModal(); status.textContent='正在读取本项目的原生会话…';
    const ws=new WebSocket(`ws://${location.host}/api/projects/${encodeURIComponent(current)}/cli`);
    socket=ws;
    ws.onclose=event=>{if (socket===ws && event.code!==1000) status.textContent=event.reason||'无法读取，请检查所有者登录状态及项目完全访问权限';};
    ws.onmessage=event=>{
      if (socket!==ws || project()!==current) return;
      const data:History=JSON.parse(event.data);
      for (const {name,available} of data.agents) choice(agents,`新建 ${labels[name]}`,{runtime:name},available);
      status.textContent=(data.sessions.length?'选择记录以原生继续':'尚无可核验的历史')+' · Antigravity 仅支持新建'+(data.partial?' · 部分记录未读取':'');
      for (const {runtime,id,title,time} of data.sessions) {
        choice(records,`${labels[runtime]} · ${title} · ${new Date(time).toLocaleString()} · ${id}`,{runtime,id},data.agents.some(a=>a.name===runtime && a.available));
      }
    };
  };
  return clear;
}

export function mountCliChat(element:HTMLElement,cli:CliChoice,send:(...frame:unknown[])=>void,focusTerminal:()=>void) {
  const tools=element.querySelector<HTMLElement>('.terminal-tools')!;
  const label=tools.querySelector('span')!;
  const toggle=document.createElement('button');
  toggle.type='button'; tools.insertBefore(toggle,label.nextSibling);
  const transcript=document.createElement('div');
  transcript.className='cli-transcript'; transcript.setAttribute('role','log'); transcript.hidden=true;
  tools.after(transcript);
  const form=document.createElement('form');
  form.className='cli-compose';
  form.innerHTML=`<input aria-label="CLI 消息或原生斜杠命令" placeholder="输入消息或 / 命令，回车发送" maxlength="10000" autocomplete="off" disabled><button disabled>发送</button>`;
  element.append(form);
  const input=form.querySelector('input')!;
  const submit=form.querySelector('button')!;
  label.textContent=labels[cli.runtime]+' · 正在连接';
  function focus() { if (form.hidden) focusTerminal(); else input.focus(); }
  function mode(chat:boolean) {
    form.hidden=!chat;
    element.classList.toggle('cli-chat',chat);
    toggle.textContent=chat?'交互终端':'聊天';
    focus();
  }
  toggle.onclick=()=>mode(form.hidden);
  mode(true);
  form.onsubmit=event=>{
    event.preventDefault();
    if (!input.value.trim() || input.disabled || /[\p{Cc}]/u.test(input.value)) return;
    send('chat',input.value);
    if (input.value.startsWith('/')) mode(false);
    input.value='';
    focus();
  };
  function snapshot(data:ArrayBuffer) {
    const {id,messages}:{id?:string;messages:{role:string;text:string}[]}=JSON.parse(new TextDecoder().decode(data));
    cli.id=id;
    label.textContent=`${labels[cli.runtime]} · ${id||'原生 ID 由 CLI 管理'} · 下方实时显示原生输出`;
    const atEnd=transcript.scrollTop+transcript.clientHeight>=transcript.scrollHeight-32;
    transcript.replaceChildren(...messages.map(m=>{
      const line=document.createElement('p');
      line.className=m.role; line.textContent=(m.role==='user'?'你':'助手')+'\n'+m.text;
      return line;
    }));
    transcript.hidden=!messages.length;
    if (atEnd) transcript.scrollTop=transcript.scrollHeight;
    if (input.disabled) {
      submit.disabled=input.disabled=false;
      if (!element.hidden && !form.hidden && !document.querySelector('dialog[open]')) input.focus();
    }
  }
  return {snapshot,focus,disable(){submit.disabled=input.disabled=true;}};
}
