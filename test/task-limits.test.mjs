import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync,writeFileSync,existsSync} from 'node:fs';
import {resolve,join} from 'node:path';
import {Readable} from 'node:stream';
import {runInNewContext} from 'node:vm';
import {createHttpHandler} from '../src/infrastructure/http-handler.mjs';
import {staticFilePath} from '../src/infrastructure/static-files.mjs';
import {createTaskService} from '../src/execution/task-service.mjs';
import {dispatchToolCall} from '../dist/src/assistant/tool-dispatch.js';
import {createSessionHandoffService} from '../dist/src/agents/session-handoff.js';
import {FaultError} from '../dist/src/recovery/fault-policy.js';
import {action,codingFixture,finish} from './coding-harness.mjs';

const read={files:'read',network:true,commands:false};
const project={...read,files:'project'};

test('不可兑现或格式错误时不写任务、消息，不推理',()=>codingFixture(async h=>{
  const events=()=>h.db.prepare('SELECT count(*) AS n FROM assistant_events').get().n;
  const before=events();
  for(const taskLimits of [null,{}, {...read,network:false},{...read,files:'none'},{...project,commands:true},{...read,commands:'false'},{...read,paths:['src']}]){
    await assert.rejects(h.service.message(h.id,{content:'下一任务：分析',taskLimits}),/任务限制/);
  }
  assert.equal(events(),before);
  assert.equal(h.prompts.length,0);
}));

test('只读任务允许读，重启续聊仍禁止写，不能悄悄变更范围',()=>codingFixture(async h=>{
  writeFileSync(join(h.root,'README.md'),'sample');
  h.queue(action('read_file',{path:'README.md'}),finish);
  await h.service.message(h.id,{content:'阅读 README.md',taskLimits:read});
  assert.deepEqual((await h.idle()).taskLimits,read);
  assert.equal(h.result('read_file').content,'sample');
  h.restart();
  await assert.rejects(h.service.message(h.id,{content:'继续',taskLimits:project}),/新建/);
  h.replace(action('write_file',{path:'src/blocked.txt',content:'blocked'}),finish);
  await h.service.message(h.id,{content:'继续修改文件'});
  const state=await h.idle();
  assert.deepEqual(state.taskLimits,read);
  assert.match(JSON.stringify(state.events),/任务限制/);
  assert.equal(existsSync(join(h.root,'src/blocked.txt')),false);
  assert(!state.events.some(e=>e.kind==='tool_started'&&e.body.tool==='write_file'));
}));

for(const tool of ['read_file','write_file'])test(`项目范围阻止 ${tool} 越界`,()=>codingFixture(async h=>{
  const sentinel=join(h.dir,'outside.txt');
  writeFileSync(sentinel,'private fixture');
  h.queue(action(tool,{path:'../outside.txt',...(tool==='write_file'?{content:'changed'}:{})}),finish);
  await h.service.message(h.id,{content:'下一任务：检查文件范围',taskLimits:project});
  const state=await h.idle();
  assert.match(JSON.stringify(state.events),/项目边界/);
  assert.equal(readFileSync(sentinel,'utf8'),'private fixture');
  assert(!h.prompts.some(p=>p.includes('private fixture')));
}));

for(const retry of ['retryModel','retryStream'])test(`${retry} 与工作模式切换保留原任务限制`,()=>codingFixture(async h=>{
  const stream=retry==='retryStream';
  h.queue(()=>{throw new FaultError(stream?'模型流中断，未收到完整结束标记':'模型服务返回 HTTP 401',{
    schema:1,category:stream?'protocol':'authentication',strategy:stream?'repair':'stop',retryable:false,
  });});
  await h.service.message(h.id,{content:'概括项目入口文档',taskLimits:read});
  const before=await h.idle();
  assert.equal(before.status,'attention');
  h.queue(action('write_file',{path:'src/retry.txt',content:'blocked'}),finish);
  await h.service.resume(h.id,{version:before.version,[retry]:true});
  const after=await h.idle();
  assert.equal(after.task_id,before.task_id);
  assert.deepEqual(after.taskLimits,read);
  assert.match(JSON.stringify(after.events),/任务限制/);
  assert(!existsSync(join(h.root,'src/retry.txt')));
  const switched=await h.service.setWorkMode(h.id,{version:after.version,workMode:after.workMode==='solo'?'hybrid':'solo'});
  assert.deepEqual(switched.taskLimits,read);
  h.replace(action('delegate',{goal:'blocked'}),finish);
  await h.service.message(h.id,{content:'继续'});
  const state=await h.idle();
  assert.equal(state.task_id,before.task_id);
  assert(state.events.some(e=>e.kind==='tool_result'&&e.body.tool==='delegate'&&/任务限制/.test(e.body.error)));
  assert(!state.child_session_id);
}));

test('切换至受限任务后禁止新交接及旧预览派发',()=>codingFixture(async h=>{
  const db=h.db;
  db.exec('CREATE TABLE IF NOT EXISTS conversations(id TEXT PRIMARY KEY);CREATE TABLE IF NOT EXISTS tasks(id TEXT PRIMARY KEY)');
  let probes=0,runs=0;
  const service=createSessionHandoffService({db,row:(sql,...args)=>db.prepare(sql).get(...args),rows:(sql,...args)=>db.prepare(sql).all(...args),now:()=>new Date().toISOString()},{
    availableAgents:()=>[{id:'fixture',name:'Fixture',runtime:'fixture'}],permissions:{decision:()=>'allow'},
    gitStatus:async()=>{probes++;return null;},createAgentSessionTurn:()=>{runs++;},
  });
  const request={projectId:'p',sourceSessionId:h.id,targetAgentId:'fixture'};
  const preview=await service.createPreview(request);
  h.queue(finish);
  await h.service.message(h.id,{content:'下一任务：检查',taskLimits:read});
  await h.idle();
  await assert.rejects(service.createPreview(request),/拒绝交接/);
  assert.throws(()=>service.confirmAndDispatch(preview.id,{projectId:'p',confirmed:true}),/拒绝交接/);
  assert.equal(probes,1);assert.equal(runs,0);
  assert.equal(db.prepare('SELECT status FROM session_handoffs').get().status,'preview');
}));

test('下一任务的项目内写入可用且保持命令禁用',()=>codingFixture(async h=>{
  h.queue(action('write_file',{path:'src/demo.txt',content:'example'}),finish);
  await h.service.message(h.id,{content:'下一任务：写入示例',taskLimits:project});
  assert.deepEqual((await h.idle()).taskLimits,project);
  assert.equal(readFileSync(join(h.root,'src/demo.txt'),'utf8'),'example');
}));

test('即使已有审批也不能调用命令、检查、发现、技能、外部工具或委派',async()=>{
  let calls=0;
  const trap=()=>{calls++;};
  for(const tool of ['run_command','verify','run_check','configure_verification','search_tools','load_skill','skill_demo','mcp_demo','delegate','delegate_subagent','send_agent_message','send_bot_message','unknown']){
    await assert.rejects(dispatchToolCall({session:{work_mode:'hybrid',taskLimits:project},tool,approved:true,definition:{name:tool,readOnly:true},args:{executable:'fixture'},controller:new AbortController(),deps:{execute:trap,npmCheck:trap,discoverTools:trap,callSkill:trap,callExternal:trap},projectJob:trap}),/任务限制/);
  }
  assert.equal(calls,0);
});

test('外部运行与独立 HTTP 路由拒绝限制，处理器无调用',async()=>{
  let calls=0;
  const trap=()=>{calls++;};
  const service=createTaskService({row:trap},{});
  assert.throws(()=>service.createTask({taskLimits:read}),/此执行器/);
  const handler=createHttpHandler({port:4321,ownerAccess:{authorized:()=>true},agent:{authenticateAgent:()=>({}),invokeAgentTool:trap},projectTools:{toolGovernance:{save:trap}},apiRoutes:[{method:'POST',pattern:/.*/,limit:[1000],handler:trap}]});
  for(const url of ['/api/projects/p/direct-chat/messages','/api/projects/p/acp-session-tasks','/api/projects/p/ssh/sessions/s/tasks/start','/api/agent/tools/test','/api/projects/p/tool-access']){
    const req=Object.assign(Readable.from([JSON.stringify({taskLimits:read})]),{method:'POST',url,complete:true,headers:{host:'localhost:4321','content-type':'application/json'}});
    let status,body;
    await handler(req,{writeHead:n=>status=n,end:v=>body=v});
    assert.equal(status,403,url);
    assert.match(body,/此执行器/);
  }
  assert.equal(calls,0);
});

test('离线页只依赖固定 DOM，变更和记录在退出后清空',()=>{
  const page=readFileSync(staticFilePath(resolve('.'),'sandbox.html'),'utf8');
  assert.match(page,/connect-src 'none'/);
  assert.match(page,/href="\/">退出试用/);
  const nodes=new Map([...page.matchAll(/id="([^"]+)"/g)].map(([,id])=>['#'+id,{addEventListener(k,f){this[k]=f;}}]));
  const log=[];
  Object.assign(nodes.get('#history'),{append:e=>log.push(e.textContent),replaceChildren:()=>log.length=0});
  let exit;
  const script=readFileSync(staticFilePath(resolve('.'),'dist/web/sandbox.js'),'utf8');
  runInNewContext(script.replace(/^export \{\};/m,''),{document:{querySelector:k=>nodes.get(k),createElement:()=>({})},window:{location:{hash:''},addEventListener:(k,f)=>{if(k==='pagehide')exit=f;}}});
  nodes.get('#check').click();assert.match(log.at(-1),/失败/);
  nodes.get('#next').click();nodes.get('#next').click();nodes.get('#check').click();
  assert.match(log.at(-1),/通过/);
  nodes.get('#next').click();assert.equal(nodes.get('#next').disabled,true);
  exit();assert.equal(log.length,1);assert.match(nodes.get('#source').textContent,/price \+ count/);
});
