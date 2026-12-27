import {test} from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {setTimeout as delay} from 'node:timers/promises';
import {createRuntimeInteractions} from '../dist/src/agents/runtime-interactions.js';
import {createChannelRelay} from '../dist/src/assistant-core/channels/channel-relay.js';
import {createMobileTasks} from '../dist/src/assistant-core/channels/mobile-tasks.js';

const account={channel:'telegram',accountId:'local',projectId:'p',peerId:'12',conversationId:'12',tokenEnv:'APIX_CHANNEL_LOCAL_TOKEN',mobileTasks:'control'};
const code=(text,verb)=>text.match(new RegExp(verb+' ([a-f0-9]{12})'))[1];
function fixture(t){
  const db=new DatabaseSync(':memory:');
  t.after(()=>db.close());
  db.exec(`CREATE TABLE projects(id TEXT PRIMARY KEY);INSERT INTO projects VALUES ('p'),('other');
    CREATE TABLE assistant_sessions(id TEXT PRIMARY KEY);
    CREATE TABLE tasks(id TEXT PRIMARY KEY,project_id TEXT,status TEXT,runtime TEXT,updated_at TEXT,workspace_path TEXT);
    INSERT INTO tasks VALUES ('a','p','running','codex','now','workspace'),('hidden','other','running','other-runtime','now','private');
    CREATE TABLE runs(id TEXT PRIMARY KEY,task_id TEXT,status TEXT,started_at TEXT,ended_at TEXT,stop_requested_at TEXT);
    INSERT INTO runs VALUES ('r','a','running',NULL,NULL,NULL),('s','hidden','running',NULL,NULL,NULL);`);
  let time=Date.now(),version='v1',allowed=true;
  const store={db,now:()=>new Date(time).toISOString(),row:(sql,...args)=>db.prepare(sql).get(...args),rows:(sql,...args)=>db.prepare(sql).all(...args)};
  db.prepare('UPDATE runs SET started_at=?').run(store.now());
  const calls=[];
  const interactions=createRuntimeInteractions(store,()=>version,run=>({answer:async(id,value)=>calls.push([run,id,value])}));
  interactions.open('r',{interactionId:'question',kind:'question',request:{answerFormat:'codex',questions:[{id:'q',question:'颜色？'}]}});
  for(const id of ['one','two'])interactions.open('r',{interactionId:id,kind:'approval',request:{operation:'Read',summary:id}});
  const runtime={interactions,authorize:()=>{if(!allowed)throw new Error('revoked');},stop:run=>calls.push(['stop',run]),
    send:async(run,input)=>{calls.push([run,input.content,input.mode]);return {delivery:'queued'};},files:async id=>{assert.equal(id,'a');return ['src/main.ts','token=masked'];}};
  return {store,runtime,calls,expire:()=>time+=301000,revoke:()=>allowed=false,change:()=>version='v2'};
}

test('Telegram private relay handles a live interaction, rejects foreign, stale and forwarded updates, deduplicates actions and completion', {timeout:20000},async t=>{
  const {store,runtime,calls}=fixture(t),sent=[];
  function update(id,text,extra={}){return {update_id:id,message:{message_id:id,date:Math.floor(Date.now()/1000),from:{id:12,is_bot:false},chat:{id:12,type:'private'},text,...extra}};}
  let round=0;
  const fetcher=async(url,init)=>{
    if(url.endsWith('/sendMessage')){
      const body=JSON.parse(init.body);assert.equal(body.chat_id,'12');sent.push(body.text);
      return Response.json({ok:true,result:{}});
    }
    assert(url.endsWith('/getUpdates'));
    let result=[];
    if(++round===1)result=[{from:{id:13,is_bot:false}},{chat:{id:13,type:'private'}},{chat:{id:12,type:'group'}},{forward_origin:{}},{date:1},{from:{id:12,is_bot:true}}]
      .map((x,i)=>update(i+1,'任务',x)).concat(update(7,'任务'),update(8,'详情 hidden'),update(9,'详情 a'));
    if(round===2){
      const detail=sent.at(-1),answer=update(10,'回答 '+code(detail,'回答')+' 蓝色');
      const keys=[...detail.matchAll(/批准 ([a-f0-9]{12})/g)].map(m=>m[1]);
      result=[answer,answer,update(11,answer.message.text),update(12,'批准 '+keys[0]),update(13,'拒绝 '+keys[1]),update(14,'追加 '+code(detail,'追加')+' 补测试')];
    }
    if(round===3){
      store.db.prepare("UPDATE runs SET status='completed',ended_at=?").run(store.now());
      store.db.exec("UPDATE tasks SET status='completed'");
      result=[update(15,'详情 a')];
    }
    return Response.json({ok:true,result});
  };
  const relay=createChannelRelay(store,{},fetcher,runtime);
  relay.start(JSON.stringify([account]),{APIX_CHANNEL_LOCAL_TOKEN:'123:fixture_only'});
  try{for(let i=0;i<180&&round<4;i++)await delay(50);}finally{await relay.stop();}
  assert(round>=4);assert.equal(sent.length,10);assert.match(sent[0],/执行中/);assert.equal(sent[1],'未找到任务');
  assert.doesNotMatch(sent.join(''),/hidden|other-runtime|masked/);
  assert.match(sent[4],/已使用/);assert.match(sent[7],/已排队/);assert.match(sent[8],/变更 2 个文件[\s\S]*main.ts/);
  assert.match(sent[9],/Run r 已完成/);assert.equal(sent.filter(x=>x.includes('已完成')).length,1);
  assert.deepEqual(calls,[['r','question',{answers:{q:{answers:['蓝色']}}}],['r','one',{decision:'approve'}],['r','two',{decision:'deny'}],['r','补测试','queue']]);
});

test('codes bind route, scope, operation, run, authorization and expiration',async t=>{
  const h=fixture(t),{store,runtime,calls}=h;
  const client=(scope,route)=>{const mobile=createMobileTasks(store,{...account,mobileTasks:scope},runtime,route);return text=>mobile.handle({parts:[{kind:'text',text}]});};
  const ask=client('control','a'),other=client('control','b'),view=client('view','v');
  const detail=await ask('详情 a'),pause='暂停 '+code(detail,'暂停');
  assert.doesNotMatch(await view('详情 a'),/暂停|批准|颜色/);
  await ask('暂停 '+code(detail,'追加'));await view(pause);await other(pause);await ask('批准 '+code(detail,'回答'));await ask('批准 '+code(detail,'批准')+' 更多');assert.deepEqual(calls,[]);
  await ask(pause);await ask(pause);assert.deepEqual(calls,[['stop','r']]);
  const old=code(await ask('详情 a'),'暂停');h.expire();await ask('暂停 '+old);
  const fresh=code(await ask('详情 a'),'暂停');store.db.exec("INSERT INTO runs VALUES ('new','a','running',NULL,NULL,NULL)");
  await ask('暂停 '+fresh);store.db.exec("DELETE FROM runs WHERE id='new'");
  const approval=code(await ask('详情 a'),'批准');h.change();await assert.rejects(ask('批准 '+approval),/权限/);
  const denied=code(await ask('详情 a'),'追加');h.revoke();await assert.rejects(ask('追加 '+denied+' 内容'),/revoked/);
  assert.deepEqual(calls,[['stop','r']]);
});
