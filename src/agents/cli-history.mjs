import {createHash,randomUUID} from 'node:crypto';
import {lstatSync,realpathSync,readdirSync,openSync,readSync,closeSync,fstatSync,constants} from 'node:fs';
import {homedir} from 'node:os';
import {join,relative,isAbsolute,dirname,basename,sep} from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {Worker,parentPort,workerData} from 'node:worker_threads';

const roots = {
  omp:['.omp/agent/sessions','.local/share/omp/sessions'], pi:['.pi/agent/sessions'],
  codex:['.codex/sessions','.codex/archived_sessions'], claude:['.claude/projects'],
  opencode:['.local/share/opencode/storage/session'], gemini:['.gemini/tmp'],
  kimi:['.kimi/sessions'], amp:['.local/share/amp/threads'], antigravity:[],
};
export const cliIds=Object.keys(roots);
const safeId=value=>typeof value==='string' && /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,159}$/.test(value);
const hash=text=>createHash('sha256').update(text).digest('hex');

export function launchSession(runtime,record) {
  if (!Object.hasOwn(roots,runtime)) throw new Error('未知 CLI');
  if (!record) {
    if (['omp','claude'].includes(runtime)) {
      const id=randomUUID();
      return {id,args:['--session-id',id]};
    }
    return {args:[]};
  }
  const {id,file}=record;
  const args={omp:['--resume',file],pi:['--session',file],codex:['resume',id],claude:['--resume',id],
    gemini:['--resume',id],opencode:['--session',id],kimi:['--session',id],amp:['threads','continue',id]}[runtime];
  if (!args || record.runtime!==runtime || !safeId(id)) throw new Error('会话无效');
  return {id,args};
}

// Only the worker sees log paths. Rebuild the index before every resume.
export function readCliHistory(cwd,runtime,id,home=homedir()) {
  return new Promise((resolve,reject)=>{
    const worker=new Worker(new URL(import.meta.url),{workerData:{cwd,runtime,id,home},resourceLimits:{maxOldGenerationSizeMb:192}});
    const timer=setTimeout(()=>void worker.terminate(),8000);
    worker.once('message',resolve);
    worker.once('error',reject);
    worker.once('exit',()=>{clearTimeout(timer);reject(new Error('读取历史失败'));});
  });
}

function scan({cwd,home,runtime:filter,id:wanted}) {
  const records=new Map();
  let partial=false;
  function same(path) {
    if (typeof path!=='string' || !isAbsolute(path) || /^[/\\]{2}/.test(path)) return false;
    try { return !relative(cwd,realpathSync.native(path)); } catch { return false; }
  }
  function checked(file) {
    const rel=relative(home,file);
    if (isAbsolute(rel) || rel.split(sep).includes('..')) throw new Error();
    let path=home,stat;
    for (const part of rel.split(sep)) {
      path=join(path,part);
      stat=lstatSync(path);
      if (stat.isSymbolicLink() && !(process.platform==='win32' && ['.codex','.claude','.local/share/opencode','.omp'].some(root=>join(home,root)===path && /^[a-z]:[\\/]/i.test(realpathSync.native(path))))) throw new Error();
    }
    if (stat.isFile() && stat.nlink!==1) throw new Error();
    return stat;
  }
  function files(dir,depth=0) {
    if (depth>5) return [];
    try {
      if (!checked(dir).isDirectory()) return [];
      return readdirSync(dir,{withFileTypes:true}).slice(0,4000).flatMap(entry=>{
        const file=join(dir,entry.name);
        if (entry.isDirectory() && entry.name!=='subagents') return files(file,depth+1);
        return entry.isFile() && /\.jsonl?$/.test(file) ? [{file,time:entryTime(file)}] : [];
      });
    } catch (e) { if (e.code!=='ENOENT') partial=true; return []; }
  }
  function entryTime(file) { return lstatSync(file,{throwIfNoEntry:false})?.mtimeMs??0; }
  function read(file,limit=16*1024*1024) {
    const stat=checked(file);
    if (!stat.isFile()) throw new Error();
    const fd=openSync(file,constants.O_RDONLY|(constants.O_NOFOLLOW??0));
    try {
      const opened=fstatSync(fd);
      if (opened.ino!==stat.ino || opened.dev!==stat.dev || opened.nlink!==1) throw new Error();
      const buffer=Buffer.allocUnsafe(Math.min(stat.size,limit));
      const count=readSync(fd,buffer);
      if (count<stat.size) partial=true;
      return buffer.toString('utf8',0,count);
    } finally {closeSync(fd);}
  }
  function add(runtime,id,file,time,title,messages) {
    if (!safeId(id) || (wanted && id!==wanted)) return;
    const key=runtime+':'+id;
    if (records.has(key)) {records.set(key,null);partial=true;return;}
    records.set(key,{runtime,id,time,title:String(title||messages.find(m=>m.role==='user')?.text||id).slice(0,100),
      ...(wanted?{file,messages:messages.slice(-80)}:{})});
  }
  function parse(runtime,file,time) {
    const messages=[];
    function push(role,content) {
      if (role==='gemini') role='assistant';
      if (!['user','assistant'].includes(role)) return;
      const text=Array.isArray(content)?content.filter(p=>!p?.thought && typeof p?.text==='string' && ['text','input_text','output_text',undefined].includes(p.type)).map(p=>p.text).join('\n'):content;
      if (typeof text==='string' && text.trim()) messages.push({role,text:text.slice(0,4000)});
    }
    if (runtime==='opencode') {
      const row=JSON.parse(read(file));
      if (!same(row.directory) || !safeId(row.id) || basename(file)!==row.id+'.json') return;
      const storage=join(home,'.local/share/opencode/storage');
      if (wanted===row.id) for (const item of files(join(storage,'message',row.id)).sort((a,b)=>a.time-b.time).slice(-80)) {
        const msg=JSON.parse(read(item.file));
        if (!safeId(msg.id) || msg.sessionID!==row.id) continue;
        for (const part of files(join(storage,'part',msg.id))) {
          const p=JSON.parse(read(part.file));
          if (p.messageID===msg.id && p.sessionID===row.id && p.type==='text') push(msg.role,p.text);
        }
      }
      return add(runtime,row.id,file,time,row.title,messages);
    }
    if (runtime==='gemini' || runtime==='amp') {
      if (runtime==='gemini' && basename(dirname(file))!=='chats') return;
      const row=JSON.parse(read(file));
      if (runtime==='gemini') {
        if (row.projectHash!==hash(cwd) && !same(row.cwd)) return;
      } else {
        const trees=row.env?.initial?.trees??row.environment?.initial?.trees;
        if (!same(row.cwd) && !(trees?.length===1 && same(fileURLToPath(trees[0].uri)))) return;
      }
      for (const m of row.messages??[]) push(m.role??m.type,m.content);
      return add(runtime,row.sessionId??row.id,file,time,row.title??row.summary,messages);
    }
    if (!file.endsWith('.jsonl')) return;
    let id,title;
    if (runtime==='kimi') {
      if (basename(file)!=='context.jsonl') return;
      const config=JSON.parse(read(join(home,'.kimi/kimi.json')));
      if (!config.dirs?.some(d=>same(d.path) && hashPath(d.path)===basename(dirname(dirname(file))))) return;
      id=basename(dirname(file));
    }
    const lines=read(file,wanted?16*1024*1024:128*1024).split('\n');
    for (const line of lines) {
      if (!line.trim()) continue;
      let row;
      try {row=JSON.parse(line);} catch {partial=true;continue;}
      if (runtime==='claude') {
        if (row.isSidechain) return;
        if (row.cwd && !same(row.cwd)) return;
        if (row.sessionId && id && id!==row.sessionId) return;
        if (row.cwd && row.sessionId) id=row.sessionId;
        if (!id) continue;
        title=row.customTitle??title;
      } else if (!id) {
        const meta=runtime==='codex' && row.type==='session_meta'?row.payload:row.type==='session'?row:null;
        if (!meta || !same(meta.cwd) || !safeId(meta.id)) return;
        id=meta.id;
      }
      if (wanted && id!==wanted) return;
      const msg=runtime==='codex'?row.payload:row.message??row;
      if (runtime==='codex' && (row.type!=='response_item' || msg?.type!=='message')) continue;
      push(msg?.role,msg?.content);
      if (!wanted && messages.some(m=>m.role==='user')) break;
    }
    add(runtime,id,file,time,title,messages);
  }
  for (const [runtime,dirs] of Object.entries(roots)) {
    if (filter && runtime!==filter) continue;
    const candidates=dirs.flatMap(dir=>files(join(home,dir))).sort((a,b)=>b.time-a.time);
    if (candidates.length>800) partial=true;
    for (const item of candidates.slice(0,800)) {
      try {parse(runtime,item.file,item.time);} catch {partial=true;}
    }
  }
  if (!filter || filter==='opencode') {
    const file=join(home,'.local/share/opencode/opencode.db');
    try {
      if (checked(file).isFile()) readDatabase(file,cwd,same,wanted,add);
    } catch (e) {if (e.code!=='ENOENT') partial=true;}
  }
  const sessions=[...records.values()].filter(Boolean).sort((a,b)=>b.time-a.time);
  return {sessions:sessions.slice(0,500),partial:partial || sessions.length>500};
}
function hashPath(path) { return createHash('md5').update(path).digest('hex'); }

function readDatabase(file,cwd,same,wanted,add) {
  const {DatabaseSync}=process.getBuiltinModule('node:sqlite');
  const db=new DatabaseSync(`${pathToFileURL(file).href}?immutable=1`,{readOnly:true});
  try {
    db.exec('PRAGMA trusted_schema=OFF; PRAGMA query_only=ON; PRAGMA temp_store=MEMORY');
    const rows=db.prepare('SELECT id,directory,substr(title,1,100) title,time_updated FROM session WHERE directory=? OR directory=? ORDER BY time_updated DESC LIMIT 500').all(cwd,cwd.replaceAll('\\','/'));
    for (const row of rows) {
      if (!same(row.directory)) continue;
      const messages=[];
      if (wanted===row.id) {
        for (const table of ['message','session_message']) {
          try {
            const query=db.prepare(`SELECT json_extract(m.data,'$.role') role,substr(json_extract(p.data,'$.text'),1,4000) text FROM ${table} m JOIN part p ON p.message_id=m.id WHERE m.session_id=? AND p.session_id=? AND json_extract(p.data,'$.type')='text' ORDER BY p.time_created DESC LIMIT 80`);
            messages.push(...query.all(row.id,row.id).reverse().filter(m=>['assistant','user'].includes(m.role) && typeof m.text==='string'));
            break;
          } catch { /* Some versions only retain session metadata. */ }
        }
      }
      add('opencode',row.id,file,row.time_updated,row.title,messages);
    }
  } finally {db.close();}
}
if (parentPort && workerData?.cwd && workerData?.home) parentPort.postMessage(scan(workerData));
