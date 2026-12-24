import {existsSync, realpathSync, statSync} from 'node:fs';
import {createRequire} from 'node:module';
import {isAbsolute, join} from 'node:path';
import {WebSocketServer} from 'ws';

const require = createRequire(import.meta.url);
const windows = process.platform === 'win32';
const allowed = new Set('path pathext systemroot windir comspec programfiles programfiles(x86) programdata appdata localappdata temp tmp tmpdir userprofile username homedrive homepath home user logname lang lc_all lc_ctype timezone tz'.split(' '));

import {cliIds,launchSession,readCliHistory} from '../agents/cli-history.mjs';

function openPty(cwd,command) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key])=>allowed.has(key.toLowerCase())));
  env.TERM = 'xterm-256color';
  let file, args;
  if (command) {
    file=command.executable;
    args=command.prefix;
    if (!isAbsolute(file) || /(?:^|[/\\])(?:cmd|powershell|pwsh|sh|bash|zsh|fish|dash|wsl)(?:\.exe)?$|\.(cmd|bat|ps1)$/i.test(realpathSync.native(file))) throw new Error();
    if (/^(node|bun)(\.exe)?$/i.test(file.split(/[/\\]/).at(-1)) && !isAbsolute(args[0]??'')) throw new Error();
  } else if (windows) {
    const paths = [join(process.env.ProgramFiles,'PowerShell','7'),...(process.env.PATH??'').split(';')];
    const pwsh = paths.filter(isAbsolute).map(dir=>join(dir,'pwsh.exe')).find(existsSync);
    file = pwsh ?? join(process.env.SystemRoot,'System32','WindowsPowerShell','v1.0','powershell.exe');
    args = ['-NoLogo','-NoProfile'];
  } else {
    file = ['/bin/bash','/bin/zsh','/bin/sh'].find(existsSync);
    args = file === '/bin/bash' ? ['--noprofile','--norc','-i'] : file === '/bin/zsh' ? ['-f','-i'] : ['-i'];
  }
  // Load the native addon only when a verified owner opens a terminal.
  return require('node-pty').spawn(file,args,{cwd,env,cols:80,rows:24,name:env.TERM});
}

export function attachWorkspaceTerminal(server,port,ownerAccess,projectDirectory,interactiveCommand) {
  let shuttingDown=false;
  const hub = new WebSocketServer({noServer:true,maxPayload:65536,perMessageDeflate:false});
  const sessions = new Map();
  server.on('upgrade',(request,socket,head)=>{
    socket.on('error',()=>socket.destroy());
    const {host,origin} = request.headers;
    const match = /^\/api\/projects\/([a-zA-Z0-9_-]{1,128})\/(terminal|cli(?:\/([a-z]+)(?:\/([a-zA-Z0-9_-]{1,160}))?)?)$/.exec(request.url);
    if (!match || request.method!=='GET' || request.headers.upgrade?.toLowerCase()!=='websocket' ||
        ![`127.0.0.1:${port}`,`localhost:${port}`].includes(host) || origin!==`http://${host}` ||
        !ownerAccess.verified(request)) {
      socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
      return;
    }
    if (hub.clients.size>=12) return socket.destroy();
    hub.handleUpgrade(request,socket,head,async ws=>{
      ws.on('error',()=>ws.terminate());
      const [,id,route,runtime,wanted]=match;
      const directory = ()=>{
        const path = projectDirectory(id);
        if (!isAbsolute(path) || !statSync(path).isDirectory()) throw new Error('目录无效');
        return realpathSync.native(path);
      };
      let cwd, pty;
      try { cwd = directory(); }
      catch { return ws.close(4003,'请检查项目目录和完全访问权限'); }
      let binding,record,command;
      try {
        if (route==='cli' || wanted) {
          const history=await readCliHistory(cwd,runtime,wanted);
          if (ws.readyState!==ws.OPEN || shuttingDown) return ws.close();
          if (directory()!==cwd) return ws.close(4003,'项目已变更');
          if (!wanted) {
            const agents=cliIds.map(name=>({name,available:!!interactiveCommand(name)}));
            ws.send(JSON.stringify({...history,agents}));
            return ws.close(1000);
          }
          record=history.sessions[0];
          if (!record || record.id!==wanted) return ws.close(4006,'未找到当前项目的原生会话');
        }
        if ([...sessions.values()].filter(s=>s.id===id).length>=6) return ws.close(4001,'项目最多同时打开 6 个终端');
        if (route!=='terminal') {
          binding=launchSession(runtime,record);
          if (binding.id && [...sessions.values()].some(s=>s.runtime===runtime && s.nativeId===binding.id)) return ws.close(4007,'该会话已在使用，请切换到原标签');
          const entry=interactiveCommand(runtime);
          if (!entry) return ws.close(4004,'CLI 不可用');
          command={executable:entry.executable,prefix:[...entry.prefix,...binding.args]};
        }
        pty=openPty(cwd,command);
      } catch { return ws.close(4004,runtime || route==='cli'?'无法读取或启动 CLI，请检查权限、安装和历史记录':'无法启动本机终端，请检查 shell 和 node-pty 安装'); }
      // Windows node-pty queues kill until the first ConPTY frame. Keep the slot
      // and defer the close acknowledgement until exit, even during shutdown.
      const {promise:done,resolve} = Promise.withResolvers();
      let closing;
      const stop = (code=1001,reason='终端已关闭')=>{
        if (closing || !sessions.has(ws)) return;
        closing = {code,reason};
        closing.timer = setTimeout(()=>{
          try { process.kill(pty.pid,'SIGKILL'); } catch { /* already exited */ }
          finish();
        },3000);
        try { pty.kill(); } catch { /* exit callback or deadline completes cleanup */ }
      };
      function finish(exitCode) {
        if (!sessions.delete(ws)) return;
        clearTimeout(closing?.timer);
        ws.close(closing?.code??4000,closing?.reason??`已退出，退出码 ${exitCode}`);
        resolve();
      }
      const valid = ()=>{
        try { if (directory()===cwd) return true; } catch { /* revoked or removed */ }
        stop(4003,'项目目录或权限已变更'); return false;
      };
      const session = {id,stop,valid,done,alive:true,runtime,nativeId:binding?.id};
      sessions.set(ws,session);
      // Binary metadata cannot be forged by escape sequences in the text PTY stream.
      function snapshot(messages) {
        ws.send(Buffer.from(JSON.stringify({id:binding.id,messages})));
      }
      if (binding) snapshot(record?.messages??[]);
      let refresh,reading=false;
      async function updateMessages() {
        if (!sessions.has(ws) || closing || reading) return;
        reading=true;
        try {
          const history=await readCliHistory(cwd,runtime,binding.id);
          const current=history.sessions[0];
          if (current && !closing && sessions.has(ws) && ws.readyState===ws.OPEN && valid() && ws.bufferedAmount<65536) snapshot(current.messages);
        } catch { /* Native output remains visible during incomplete log writes. */ }
        finally {reading=false;}
      }
      ws.once('close',()=>stop());
      ws.on('pong',()=>{session.alive=true;});
      pty.onExit(({exitCode})=>finish(exitCode));
      let pending = 0, budget = 262144, start = Date.now();
      pty.onData(data=>{
        if (closing || ws.readyState!==ws.OPEN) return;
        pending += data.length;
        if (pending>1048576 || ws.bufferedAmount>1048576) return stop(4005,'输出积压过多');
        ws.send(data);
        if (binding?.id && !refresh) refresh=setTimeout(()=>{refresh=null;void updateMessages();},1200).unref();
      });
      ws.on('message',(raw,binary)=>{
        if (closing || !sessions.has(ws)) return;
        if (Date.now()-start>=1000) { start=Date.now(); budget=262144; }
        try {
          if (binary || (budget-=raw.length)<0) throw new Error();
          const [type,a,b,...extra] = JSON.parse(raw.toString());
          if (extra.length) throw new Error();
          if (type==='ack' && Number.isInteger(a) && a>0 && a<=pending && b===undefined) pending-=a;
          else if (binding && type==='chat' && typeof a==='string' && a.trim() && a.length<=10000 && !/[\p{Cc}]/u.test(a) && b===undefined) {
            if (valid()) pty.write(a+'\r');
          } else if (type===(binding?'key':'input') && typeof a==='string' && b===undefined) {
            if (valid()) pty.write(a);
          } else if (type==='resize' && Number.isInteger(a) && a>=2 && a<=500 && Number.isInteger(b) && b>=1 && b<=250) pty.resize(a,b);
          else throw new Error();
        } catch { stop(4002,'终端请求无效或过快'); }
      });
    });
  });
  const heartbeat = setInterval(()=>{
    for (const [ws,s] of sessions) {
      if (!s.alive) { s.stop(); ws.terminate(); }
      else if (s.valid()) { s.alive=false; ws.ping(); }
    }
  },10000).unref();
  const stop=()=>{
    shuttingDown=true;
    for (const ws of hub.clients) if (!sessions.has(ws)) ws.terminate();
    clearInterval(heartbeat);
    const pending = [...sessions.values()].map(s=>{s.stop(); return s.done;});
    hub.close();
    return Promise.all(pending);
  };
  stop.hasActiveSessions=()=>sessions.size>0 || hub.clients.size>0;
  return stop;
}
