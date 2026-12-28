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
  runInNewContext(script.replace(/^export \{\};/m,''),{document:{querySelector:k=>nodes.get(k),createElement:()=>({})},window:{addEventListener:(k,f)=>{if(k==='pagehide')exit=f;}}});
  nodes.get('#check').click();assert.match(log.at(-1),/失败/);
  nodes.get('#next').click();nodes.get('#next').click();nodes.get('#check').click();
  assert.match(log.at(-1),/通过/);
  nodes.get('#next').click();assert.equal(nodes.get('#next').disabled,true);
  exit();assert.equal(log.length,1);assert.match(nodes.get('#source').textContent,/price \+ count/);
});
