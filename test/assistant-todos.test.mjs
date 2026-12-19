import {test} from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {createAssistantLoop} from '../dist/src/assistant/assistant-loop.js';
import {createToolGovernance} from '../dist/src/assistant/tool-governance.js';
import {createToolRegistry} from '../dist/src/assistant/tool-registry.js';
import {assistantPromptContext} from './assistant-prompt-fixture.mjs';

const tool=(tool,args={})=>({action:'tool',tool,args,message:'执行 '+tool});
const write=todos=>tool('write_todos',{todos});
const plan=[{content:'核查接口',status:'in_progress',priority:'high'},{content:'核查数据',status:'in_progress',priority:'low'}];
const finish={action:'finish',outcome:'completed',message:'核查结束'};
async function wait(service,id){
 for(let i=0;i<300;i++){
  const s=await service.details(id);
  if(!s.busy&&s.status!=='running')return s;
  await new Promise(resolve=>setTimeout(resolve,5));
 }
 throw new Error('assistant timeout');
}
for(const promptStrategy of ['legacy','stable-prefix-v1'])test(`${promptStrategy} 提醒只进入下一次推理，更新计划后重新计数`,async t=>{
 let elapsed=0;
 const {service,session,id,queue,prompts,deps}=await fixture(t,()=>new Date(Date.now()+elapsed).toISOString());
 await service.setOptimization(id,{version:session.version,mode:'saving',promptStrategy,promptSettingsVersion:session.promptSettingsVersion});
 deps.execute=async(_s,_tool,{path})=>{if(path==='1')elapsed+=61000;return {path,content:path};};
 queue.push(...Array.from({length:10},(_,i)=>tool('read_file',{path:String(i)})),write(plan),finish);
 await service.message(id,{content:'检查十个文件'});
 assert.equal((await wait(service,id)).status,'completed');
 const hints=prompts.map(p=>assistantPromptContext(p).progressReminder);
 assert.equal(hints.length,12);
 assert.match(hints[2],/一分钟/);assert.match(hints[10],/核对任务计划/);
 assert.deepEqual(hints.flatMap((hint,i)=>hint?[i]:[]),[2,10]);
});

async function fixture(t,clock=()=>new Date().toISOString()){
 const db=new DatabaseSync(':memory:');t.after(()=>db.close());
 db.exec("CREATE TABLE projects(id TEXT PRIMARY KEY);INSERT INTO projects VALUES ('p')");
 const queue=[],prompts=[];
 const deps={db,row:(q,...p)=>db.prepare(q).get(...p),rows:(q,...p)=>db.prepare(q).all(...p),now:clock,
  policy:()=>({mode:'read_only',version:0}),describe:()=>({}),fingerprint:()=>'initial',contextTokens:()=>131072,
  infer:async(_p,prompt)=>{prompts.push(prompt);assert(queue.length);return JSON.stringify(queue.shift());},
  execute:async(_s,name,args)=>{assert.equal(name,'read_file');return {path:args.path,sha256:args.path,content:'checked\n'.repeat(1500)};}};
 const service=createAssistantLoop(deps),session=await service.create({projectId:'p'}),id=session.id;
 const results=()=>deps.rows("SELECT id,body FROM assistant_events WHERE session_id=? AND kind='tool_result' ORDER BY id",id).map(e=>({id:e.id,...JSON.parse(e.body)}));
 return {deps,service,session,id,queue,prompts,results};
}

test('todo schema bounds, enums and session scope',()=>{
 const registry=createToolRegistry(),item={content:'字'.repeat(200),status:'pending'};
 registry.validate('write_todos',{todos:Array(20).fill(item)});
 for(const todos of [null,Array(21).fill(item),...[{content:' '},{content:'字'.repeat(201)},{status:'done'},{priority:'urgent'},{activeForm:'进行中'}].map(change=>[{...item,...change}])]){
  assert.throws(()=>registry.validate('write_todos',{todos}),{code:'INVALID_ARGUMENTS'});
 }
 for(const name of ['read_todos','write_todos'])assert.throws(()=>registry.validate(name,{sessionId:'other',...(name==='write_todos'?{todos:[]}: {})}),{code:'INVALID_ARGUMENTS'});
});

test('parallel todos replace, survive rejected writes, remain session-local and clear',async t=>{
 const {service,id,queue,results,deps}=await fixture(t);
 const item={content:'验收',status:'pending'},expected=[{...item,priority:'medium'}];
 queue.push(write(plan),write([item]),write([{...item,content:'  '}]),tool('read_todos'),finish);
 await service.message(id,{content:'制定计划'});
 const s=await wait(service,id);assert.deepEqual(s.todos,expected);
 const [first,second,invalid,read]=results();
 assert.deepEqual(first.result.summary,{total:2,pending:0,inProgress:2,completed:0});
 assert.deepEqual(second.result.oldTodos,plan);assert.equal(invalid.ok,false);assert.deepEqual(read.result,{todos:expected});
 assert.deepEqual((await service.create({projectId:'p'})).todos,[]);
 queue.push(write([]),finish);await service.message(id,{content:'清空计划'});
 assert.deepEqual((await wait(service,id)).todos,[]);assert.deepEqual((await createAssistantLoop(deps).details(id)).todos,[]);
});

for(const promptStrategy of ['legacy','stable-prefix-v1'])for(const mode of ['standard','saving'])test(`${promptStrategy} ${mode} restores todos after compaction`,async t=>{
 const {service,session,id,queue,prompts,deps,results}=await fixture(t);
 await service.setOptimization(id,{version:session.version,mode,promptStrategy,promptSettingsVersion:session.promptSettingsVersion});
 queue.push(write(plan),...Array.from({length:5},(_,i)=>tool('read_file',{path:`file-${i}.txt`})),finish);
 await service.message(id,{content:'按计划核查文件'});const s=await wait(service,id);
 assert.equal(s.status,'completed');assert.deepEqual(assistantPromptContext(prompts[1]).todos,plan);
 queue.push({summary:'只读核查'});const compacted=await service.compact(id,{version:s.version});
 assert(compacted.compacted_through>=results()[0].id);
 await service.stop(id);
 const rebuilt=createAssistantLoop(deps);queue.push(tool('read_todos'),finish);
 await rebuilt.resume(id,{version:(await rebuilt.details(id)).version,confirmed:true});
 assert.deepEqual((await wait(rebuilt,id)).todos,plan);
 const prompt=prompts.at(-2);assert.deepEqual(assistantPromptContext(prompt).todos,plan);
 for(const name of ['write_todos','read_todos'])assert(prompt.includes(`"name":"${name}"`));
 assert.deepEqual(results().at(-1).result,{todos:plan});
});

test('completed todos do not satisfy outstanding verification',async t=>{
 const {service,id,queue,deps}=await fixture(t);
 deps.db.prepare('UPDATE assistant_sessions SET needs_verification=1 WHERE id=?').run(id);
 queue.push(write([{content:'运行测试',status:'completed'}]),finish);
 await service.message(id,{content:'核实验收结果'});
 const s=await wait(service,id);
 assert.equal(s.todos[0].status,'completed');assert.equal(s.status,'attention');
 assert.equal(s.acceptanceStatus,'not_accepted');assert(s.events.some(e=>e.kind==='completion_rejected'));
});

test('denied writes and external text replies cannot change a plan',async t=>{
 const {service,id,queue,deps,results,prompts}=await fixture(t);
 createToolGovernance(deps).save('p',{version:0,role:'coordinator',allow:[],deny:['write_todos']});
 queue.push(write(plan),finish);await service.message(id,{content:'计划'});
 assert.deepEqual((await wait(service,id)).todos,[]);assert.equal(results()[0].ok,false);
 const channel=service.createChannelSession('p','telegram');queue.push(write(plan));
 await service.acceptChannelMessage(channel,{channel:'telegram',parts:[{kind:'text',format:'plain',text:'你好'}]});
 assert.deepEqual((await wait(service,channel)).todos,[]);assert.doesNotMatch(prompts.at(-1),/read_todos|write_todos/);
 assert.equal(deps.row("SELECT count(*) n FROM assistant_events WHERE session_id=? AND kind='tool_result'",channel).n,0);
});
