import {Terminal} from '/xterm.mjs';
import {FitAddon} from '/addon-fit.mjs';

export function mountTerminals(root:HTMLElement,project:()=>string,open:(id:string)=>void) {
  const button = root.querySelector<HTMLButtonElement>('#workspace-terminal')!;
  const main = root.querySelector<HTMLElement>('.assistant-main')!;
  const panes = new Map<string,ReturnType<typeof createPane>>();
  let serial = 0;
  function close(id:string) {
    panes.get(id)?.dispose();
    panes.delete(id);
  }
  function start(id:string) {
    close(id);
    panes.set(id,createPane(main,project(),()=>start(id)));
    open(id);
  }
  button.onclick = ()=>{
    if (!project()) return window.alert('请先选择本机项目');
    if (panes.size>=6) return window.alert('请先关闭一个终端，最多打开 6 个');
    start(String(++serial));
  };
  document.addEventListener('keydown',event=>{
    if (event.ctrlKey && !event.shiftKey && !event.altKey && event.code==='Backquote' && button.getClientRects().length && !document.querySelector('dialog[open]')) {
      event.preventDefault(); event.stopPropagation();
      if (!event.repeat) button.click();
    }
  },true);
  function clear() { for (const id of panes.keys()) close(id); }
  return {close,clear,show(id:string) {
    root.classList.toggle('using-terminal',!!id);
    for (const [key,pane] of panes) pane.element.hidden = key!==id;
    panes.get(id)?.focus();
  }};
}

function createPane(main:HTMLElement,project:string,restart:()=>void) {
  const element = document.createElement('section');
  element.className = 'terminal-pane';
  element.innerHTML = `<div class="terminal-tools">
    <span>本机终端 · 以当前系统用户权限执行，可访问项目外文件。不会自动运行任务，切换项目将关闭终端。</span>
    <button type="button" data-clear>清屏</button><button type="button" data-restart hidden>重新打开</button>
    </div><div class="terminal-screen"></div><div role="status">连接中…</div>`;
  main.append(element);
  const screen = element.querySelector<HTMLElement>('.terminal-screen')!;
  const status = element.querySelector<HTMLElement>('[role=status]')!;
  const retry = element.querySelector<HTMLButtonElement>('[data-restart]')!;
  const terminal = new Terminal({cursorBlink:true,scrollback:4000,fontSize:14,fontFamily:'Consolas, Menlo, monospace',minimumContrastRatio:4.5});
  const fit = new FitAddon();
  terminal.loadAddon(fit);
  terminal.open(screen);
  const socket = new WebSocket(`ws://${location.host}/api/projects/${encodeURIComponent(project)}/terminal`);
  function send(...frame:unknown[]) {
    if (socket.readyState===WebSocket.OPEN) socket.send(JSON.stringify(frame));
  }
  function resize() {
    if (!screen.clientWidth || !screen.clientHeight) return;
    const size = fit.proposeDimensions();
    if (size) terminal.resize(Math.min(500,size.cols),Math.min(250,size.rows));
  }
  const observer = new ResizeObserver(resize);
  observer.observe(screen);
  function theme() {
    const style = getComputedStyle(element);
    terminal.options.theme = {background:style.backgroundColor,foreground:style.color,cursor:style.color,selectionBackground:'#598ae766'};
  }
  const colors = new MutationObserver(theme);
  colors.observe(document.documentElement,{attributeFilter:['data-theme']});
  const dark = matchMedia('(prefers-color-scheme: dark)');
  dark.addEventListener('change',theme);
  theme();
  terminal.onResize(({cols,rows})=>send('resize',cols,rows));
  terminal.onData(data=>{
    if (data.length>10000) { status.textContent='粘贴过长，请分段输入（最多 10000 字符）'; return; }
    send('input',data);
  });
  terminal.attachCustomKeyEventHandler(event=>{
    if (!event.ctrlKey || event.altKey) return true;
    if (event.code==='KeyV') return false;
    if (event.code!=='KeyC' || !terminal.hasSelection()) return true;
    if (event.type==='keydown') {
      event.preventDefault();
      void navigator.clipboard.writeText(terminal.getSelection()).catch(()=>{status.textContent='无法复制，请允许剪贴板访问';});
      terminal.clearSelection();
    }
    return false;
  });
  socket.onopen = ()=>{
    status.textContent='';
    send('resize',terminal.cols,terminal.rows);
  };
  socket.onmessage = event=>terminal.write(event.data,()=>send('ack',event.data.length));
  socket.onclose = event=>{
    terminal.options.disableStdin=true;
    status.textContent=event.reason||'连接中断，请检查本机服务与所有者登录状态';
    retry.hidden=false;
  };
  retry.onclick=restart;
  element.querySelector<HTMLButtonElement>('[data-clear]')!.onclick=()=>{terminal.clear();terminal.focus();};
  return {element,focus(){resize();terminal.focus();},dispose(){
    colors.disconnect(); dark.removeEventListener('change',theme); observer.disconnect();
    socket.onmessage=socket.onclose=null;
    socket.close(); terminal.dispose(); element.remove();
  }};
}
