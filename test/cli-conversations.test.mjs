import {test} from 'node:test';
import assert from 'node:assert/strict';
import {once} from 'node:events';
import {setTimeout as delay} from 'node:timers/promises';
import {mkdtempSync,mkdirSync,writeFileSync,rmSync,linkSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,dirname} from 'node:path';
import {createHash} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import WebSocket from 'ws';
import {cliFixture} from './cli-fixture.mjs';
import {cliIds,launchSession,readCliHistory} from '../src/agents/cli-history.mjs';

test('native project history, verified ids, role filtering and exact resume arguments',async t=>{
  const home=mkdtempSync(join(tmpdir(),'apix-logs-'));
  t.after(()=>rmSync(home,{recursive:true,force:true}));
  const cwd=join(home,'project');mkdirSync(cwd);
  function write(path,...rows) {
    const file=join(home,path);mkdirSync(dirname(file),{recursive:true});
    writeFileSync(file,rows.map(row=>JSON.stringify(row)).join('\n'));
    return file;
  }
  const message={role:'user',content:[{type:'text',text:'hello'},{type:'thinking',text:'secret'}]};
  const pi=write('.pi/agent/sessions/p.jsonl',{type:'session',id:'pi-id',cwd},{type:'message',message});
  const omp=write('.local/share/omp/sessions/o.jsonl',{type:'session',id:'omp-id',cwd},{type:'message',message});
  write('.omp/agent/sessions/other.jsonl',{type:'session',id:'other',cwd:home},{message});
  const linked=write('.omp/agent/sessions/linked.jsonl',{type:'session',id:'linked',cwd});
  linkSync(linked,join(home,'outside'));
  write('.codex/sessions/y/m/d/log.jsonl',{type:'session_meta',payload:{cwd,id:'codex-id'}},{type:'response_item',payload:{type:'message',...message}});
  write('.claude/projects/p/c.jsonl',{sessionId:'claude-id',cwd,message});
  write('.claude/projects/p/bad.jsonl',{sessionId:'--bad',cwd,message});
  write('.gemini/tmp/p/chats/g.json',{sessionId:'gemini-id',projectHash:createHash('sha256').update(cwd).digest('hex'),messages:[message,{type:'gemini',content:[{thought:true,text:'private thought'}]}]});
  write('.local/share/amp/threads/t.json',{id:'amp-id',cwd,messages:[message]});
  write('.kimi/kimi.json',{dirs:[{path:cwd}]});
  write(`.kimi/sessions/${createHash('md5').update(cwd).digest('hex')}/kimi-id/context.jsonl`,message);
  write('.local/share/opencode/storage/session/p/ses_123.json',{directory:cwd,id:'ses_123',title:'sample'});
  const db=new DatabaseSync(join(home,'.local/share/opencode/opencode.db'));
  db.exec('CREATE TABLE session(id TEXT,directory TEXT,title TEXT,time_updated INTEGER)');
  db.prepare('INSERT INTO session VALUES(?,?,?,?)').run('ses_db',cwd,'db',42);db.close();
  const {sessions}=await readCliHistory(cwd,undefined,undefined,home);
  assert.deepEqual(sessions.map(s=>s.id).sort(),['amp-id','claude-id','codex-id','gemini-id','kimi-id','omp-id','pi-id','ses_123','ses_db']);
  assert.ok(!JSON.stringify(sessions).includes(home));
  const expected={omp:['--resume',omp],pi:['--session',pi],codex:['resume','codex-id'],claude:['--resume','claude-id'],gemini:['--resume','gemini-id'],kimi:['--session','kimi-id'],amp:['threads','continue','amp-id']};
  for (const {runtime,id} of sessions) {
    const [record]=(await readCliHistory(cwd,runtime,id,home)).sessions;
    assert.deepEqual(launchSession(runtime,record).args,expected[runtime]??['--session',id]);
    if (runtime!=='opencode') assert.deepEqual(record.messages,[{role:'user',text:'hello'}]);
  }
  assert.throws(()=>launchSession('bash'));
});

test('isolated owner PTY: double OMP, native resume, slash commands, no shell fallback and revocation',{timeout:90000},async t=>{
  const h=await cliFixture();
  const sockets=[];
  t.after(async()=>{for (const ws of sockets) ws.terminate();await h.close();});
  function connect(route,token=process.env.APIX_OWNER_TOKEN) {
    const ws=new WebSocket(`${h.origin.replace('http:','ws:')}/api/projects/${h.projectId}/${route}`,{headers:{Origin:h.origin,Authorization:'Bearer '+token}});
    sockets.push(ws);ws.text='';
    ws.on('message',(data,binary)=>{
      if (binary) ws.snapshot=JSON.parse(data);
      else ws.text+=data.toString().replace(/\x1b\[[0-9;?]*[A-Za-z]/g,'');
    });
    return ws;
  }
  async function until(ws,check) {
    for (let i=0;i<150 && !check();i++) await delay(50);
    assert.ok(check(),ws.text.slice(-300)+' state='+ws.readyState);
  }
  const closed=async (ws,code)=>assert.equal((await once(ws,'close'))[0],code);
  await assert.rejects(once(connect('cli','wrong'),'open'),/403/);
  const list=connect('cli');await closed(list,1000);
  const {agents,sessions}=JSON.parse(list.text);
  assert.deepEqual(agents.filter(x=>x.available).map(a=>a.name),cliIds);
  assert.equal(sessions.length,1);assert.equal(sessions[0].title,'历史消息 demo');
  const id=sessions[0].id;
  await closed(connect('cli/omp/fake'),4006);
  const first=connect('cli/omp'),second=connect('cli/omp'),resume=connect('cli/omp/'+id);
  for (const ws of [first,second,resume]) await until(ws,()=>ws.snapshot && ws.text.includes('READY'));
  assert.equal(resume.snapshot.id,id);assert.equal(resume.snapshot.messages[1].text,'历史回复 demo');
  assert.match(resume.text,/--resume/);
  await closed(connect('cli/omp/'+id),4007);
  assert.notEqual(first.snapshot.id,second.snapshot.id);
  for (const ws of [first,second]) assert.ok(ws.text.includes('--session-id '+ws.snapshot.id));
  first.send(JSON.stringify(['chat','first-one']));
  second.send(JSON.stringify(['chat','/help']));
  first.send(JSON.stringify(['key','/model\r']));
  await until(first,()=>first.snapshot.messages.some(m=>m.text.endsWith('/model')));
  await until(second,()=>second.snapshot.messages.some(m=>m.text.endsWith('/help')));
  assert.ok(!first.text.includes('/help') && !second.text.includes('first-one'));
  const plain=connect('terminal');await once(plain,'open');
  plain.send(JSON.stringify(['chat','/help']));await closed(plain,4002);
  second.send(JSON.stringify(['chat','bad\rline']));await closed(second,4002);
  await h.request('/api/permissions',{projectId:h.projectId,subject:'apix',mode:'read_only',version:1});
  first.send(JSON.stringify(['chat','blocked']));await closed(first,4003);
  await closed(connect('cli'),4003);
  assert.ok(!first.text.includes('blocked'));
});
