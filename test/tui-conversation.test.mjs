import {test} from 'node:test';
import assert from 'node:assert/strict';
import {PassThrough} from 'node:stream';
import {stripVTControlCharacters as plain} from 'node:util';
import {setImmediate as tick} from 'node:timers/promises';
import {createView} from '../src/tui/view.mjs';
import {createApp} from '../src/tui/app.mjs';
import {cells,layout} from '../src/tui/layout.mjs';
import {createServer} from 'node:http';
import {createRequire} from 'node:module';
import {join,resolve} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {startDeliveryFixture} from './delivery-fixture.mjs';
import {listenFixtureHttp} from './service-diagnostics.mjs';
import {gitPatch} from '../src/tui/workspace-tools.mjs';
import {recentTools} from '../src/tui/activity.mjs';
import {readPanel} from '../src/tui/reader.mjs';

import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {mkdtemp,readFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {parseArgs,resolvePort} from '../src/tui/main.mjs';
const require=createRequire(import.meta.url);

test('--use 只在验证成功时记住端口，优先级为参数、环境、本机偏好，不创建会话',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'apix-port-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const requests=[];
  const server=createServer((req,res)=>{requests.push(req.url);res.end(JSON.stringify({providers:[]}));});
  const port=await listenFixtureHttp(server);
  t.after(()=>server.close());
  const env={APIX_DATA_DIR:dir};
  assert.equal(resolvePort({},env),4173);
  assert.ok(parseArgs(['--use','2345','问题']).error);
  const main=resolve('src/tui/main.mjs');
  const use=()=>promisify(execFile)(process.execPath,[main,'--use',String(port)],{env:{...process.env,...env},timeout:8000});
  await use();assert.deepEqual(requests,['/api/agent-providers']);
  assert.deepEqual(JSON.parse(await readFile(join(dir,'tui-port.json'),'utf8')),{port});
  assert.equal(resolvePort({},env),port);
  assert.equal(resolvePort({},{...env,APIX_PORT:'10001'}),10001);
  assert.equal(resolvePort({port:10002},{...env,APIX_PORT:'10001'}),10002);
  server.removeAllListeners('request');server.on('request',(_,res)=>res.end('{}'));
  await assert.rejects(use(),error=>{
    assert.equal(error.code,1);
    assert.match(error.stdout,/未更改偏好/);
    return true;
  });
  assert.equal(resolvePort({},env),port);
});

test('Git 差异限定当前项目，工具摘要只显示目标与实测耗时',async()=>{
  await assert.rejects(gitPatch(process.cwd(),'../outside'),/项目内/);
  assert.equal(await gitPatch(process.cwd(),'does-not-exist.no-such-file'), '');
  const rows=recentTools([{kind:'tool_started',created_at:'2026-12-01T00:00:00Z',body:{tool:'read_file',args:{path:'index.ts',content:'其余参数不展示'}}},
    {kind:'tool_result',id:3,created_at:'2026-12-01T00:00:02Z',body:{tool:'read_file',ok:true,result:'文件内容不展示'}}]);
  assert.match(rows[0],/index.ts.*2\.0 s.*完成/);assert.doesNotMatch(rows[0],/不展示/);
});

test('预览分页和退出恢复原屏，清除 ANSI 控制指令',async()=>{
  const input=new PassThrough(),out=new PassThrough();out.columns=26;out.rows=6;
  const result=readPanel({input,out},{title:'预览',text:'第一行\n\x1b[2J第二行\n第三行\n第四行\n第五行\n最后一行'});
  const first=out.read().toString();assert.doesNotMatch(first,/最后一行|\x1b\[2J/);
  input.write('\x1b[6~');assert.match(plain(out.read().toString()),/最后一行/);
  input.write('q');await result;
  assert.equal(input.listenerCount('keypress'),0);assert.equal(out.listenerCount('resize'),0);
});

test('跨连接 --model 和真实终端 SSE，首段到屏后才放行尾段，草稿保留且最终只显示一次',{timeout:65000},async t=>{
  const gate=Promise.withResolvers();
  const server=createServer(async(req,res)=>{
    let body='';for await(const chunk of req)body+=chunk;
    if(JSON.parse(body).model!=='local-stream'){res.writeHead(400);return res.end();}
    res.writeHead(200,{'Content-Type':'text/event-stream'});
    const frame=(content,finish_reason=null)=>'data: '+JSON.stringify({choices:[{index:0,delta:{content},finish_reason}]})+'\n\n';
    res.write(frame('{"action":"finish","outcome":"completed","message":"首段已到'));
    await gate.promise;
    res.end(frame('，尾段已到"}','stop')+'data: [DONE]\n\n');
  });
  const port=await listenFixtureHttp(server);
  t.after(()=>{gate.resolve();server.closeAllConnections();server.close();});
  const app=await startDeliveryFixture({startupMs:30000,serverEnv:{APIX_OWNER_TOKEN_REQUIRED:'0'}});
  t.after(()=>app.close());
  await app.request('/api/agent-providers',{version:0,name:'本地流式',apiType:'openai-completions',model:'local-stream',baseUrl:`http://127.0.0.1:${port}/v1`,apiKey:''});
  const {Terminal}=require('@xterm/xterm');
  const screen=new Terminal({allowProposedApi:true,cols:90,rows:28});
  const term=require('node-pty').spawn(process.execPath,[resolve('src/tui/main.mjs'),'--port',new URL(app.origin).port,'--model','local-stream'],{
    cwd:app.project,cols:90,rows:28,env:{...process.env,APIX_DATA_DIR:join(app.dir,'data'),APIX_OWNER_TOKEN:''}});
  let exited=false;
  const done=new Promise(resolve=>term.onExit(({exitCode})=>{exited=true;resolve(exitCode);}));
  t.after(()=>{if(!exited)term.kill();else if(process.platform==='win32')term._agent?._conoutSocketWorker?.dispose();screen.dispose();});
  term.onData(data=>screen.write(data));
  async function until(...targets){
    const deadline=Date.now()+9000;
    while(!exited&&Date.now()<deadline){
      await new Promise(done=>screen.write('',done));
      const b=screen.buffer.active;
      const text=Array.from({length:b.length},(_,i)=>b.getLine(i).translateToString(true)).join('\n');
      if(targets.every(word=>text.includes(word)))return text;
      await delay(35);
    }
    assert.fail('终端未显示 '+targets.join('、'));
  }
  await until('本会话模型已切换','❯');term.write('你好\r');
  const partial=await until('首段已到','Esc 停止');
  assert.doesNotMatch(partial,/尾段已到|"action"|"outcome"/);
  term.write('仍在编辑');await until('仍在编辑');gate.resolve();
  const final=await until('首段已到，尾段已到','仍在编辑','● 已完成');
  assert.equal(final.split('首段已到').length,2);
  term.write('\x15/exit\r');assert.equal(await done,0);
});

function terminal(t){
  const input=new PassThrough(),out=new PassThrough();
  input.isTTY=out.isTTY=true;input.setRawMode=()=>{};out.rows=22;out.columns=86;
  const ui=createView(input,out);
  t.after(()=>ui.close());
  ui.header({session:'abcd1234',project:'终端测试',model:'测试模型',port:'5181',status:'idle'});
  const text=()=>plain(out.read()?.toString()??'');
  return {input,out,ui,text};
}

test('窄屏首屏和状态栏不越界，显示服务端口及当前模型',()=>{
  for(const n of [22,34,54,78,110]){
    const ui=layout({width:()=>n,out:{rows:24},paint:(_,s)=>s,state:{session:'12345678',project:'目录'.repeat(30),port:'5181',model:'本地模型',policy:'ask_approval'}});
    const first=ui.welcome();
    assert.ok(first.split('\n').every(row=>cells(row)<=n));
    assert.ok(first.split('\n').length<=8);assert.match(first,/5181/);
    if(n>=54)assert.match(first,/本地模型/);
    assert.ok(cells(ui.footer())<=n);
  }
});

test('终端在 end 前显示首段，生成时能输入、排队、中断，结束后取回未提交的草稿',async t=>{
  const {input,ui,text,out}=terminal(t);
  const queue=[];let stops=0;text();
  ui.setInterrupt(()=>{stops++;},'',s=>queue.push(s));
  ui.delta('首段预览');assert.match(text(),/首段预览/);
  input.write('下一句\r');await tick();assert.deepEqual(queue,['下一句']);
  input.write('未写完');await tick();ui.delta('增长');assert.match(text(),/首段预览增长/);
  input.write('\x03');await tick();assert.equal(stops,1);
  ui.setInterrupt(null);ui.end();
  const ask=ui.ask();input.write('的部分\r');assert.equal(await ask,'未写完的部分');
  assert.equal(input.listenerCount('keypress'),0);assert.equal(out.listenerCount('resize'),0);
});

for(const choice of [-1,0,1])test(`误拦问答恢复面板只在选中重答时请求一次，选择 ${choice}`,async()=>{
  const calls=[];
  const snapshot=()=>({id:'s',project_id:'p',version:7,events:[],status:calls.length?'completed':'attention',chatRecoveryAvailable:!calls.length});
  const client={projects:async()=>[{id:'p',name:'P',path:process.cwd()}],session:async()=>snapshot(),
    conversationModel:async()=>({settings:{model:'local'}}),
    resumeSession:async(id,data)=>{calls.push([id,data]);return snapshot();},
    sendMessage:async()=>assert.fail('不能重发原消息'),createSession:async()=>assert.fail('不能新建会话')};
  const ui={interactive:true,header(){},line(){},ask:async()=>'/exit',
    choose:async(title,items)=>{assert.match(title,/技术问答/);assert.match(items[0].label,/继续聊天/);assert.match(items[1].label,/重新回答/);return choice;}};
  await createApp({client,ui,options:{resume:'s'}}).start();
  assert.deepEqual(calls,choice===1?[['s',{version:7,confirmed:true}]]:[]);
});

for(const finish of ['completed','stopped','attention'])test(`运行时排队只在同会话安全完成后发出，结束状态 ${finish}`,async()=>{
  const sent=[],answers=[],seen=[],events=[];
  let phase='idle',n=0,queued=false;
  const snapshot=()=>({id:'s',project_id:'p',events:[...events],status:phase,busy:phase==='running'});
  const client={projects:async()=>[{name:'P',id:'p',path:process.cwd()}],createSession:async()=>snapshot(),
    conversationModel:async()=>({settings:{model:'local'},supportsProviderSelection:true}),
    sendMessage:async(id,text)=>{sent.push(text);phase='running';n=0;return snapshot();},
    session:async()=>{
      if(phase!=='running')return snapshot();
      if(++n===1)return {...snapshot(),liveAnswer:'第一段文字'};
      phase=finish;events.push({kind:'answer',id:events.length+1,body:{content:'最终答复'}});return snapshot();
    }};
  const input=['第一句','/exit'];
  const ui={interactive:true,header(){},line(role,s){if(role==='assistant')answers.push(s);},ask:async()=>input.shift()??null,
    delta:s=>answers.push(s),end(){},preview:s=>seen.push(s),
    setInterrupt(fn,_,enqueue){if(fn&&enqueue&&!queued){queued=true;enqueue('第二句');}}};
  await createApp({client,ui}).start();
  assert.ok(seen.includes('第一段文字'));assert.deepEqual(sent,finish==='completed'?['第一句','第二句']:['第一句']);
  assert.deepEqual(answers,sent.map(()=>'最终答复'));
});
