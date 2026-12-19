import {test} from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {createServer} from 'node:http';
import {spawn} from 'node:child_process';
import {join,resolve} from 'node:path';
import {parseArgs} from '../src/tui/main.mjs';
import {setTimeout as delay} from 'node:timers/promises';
import {turnFrames,followTurn} from '../src/tui/turn-stream.mjs';
import {createClient} from '../src/tui/client.mjs';
import {createApp} from '../src/tui/app.mjs';
import {sendAssistantStream} from '../src/infrastructure/assistant-stream.mjs';
import {listenFixtureHttp} from './service-diagnostics.mjs';
import {startDeliveryFixture} from './delivery-fixture.mjs';

const base={version:2,phase:'generating',step:1,cursor:4};

test('stream-json 真进程跨只读工具步骤输出，首段可见后放行尾段，正式结果只出现一次',{timeout:50000},async t=>{
  assert.ok(parseArgs(['--output-format','stream-json']).error);
  assert.ok(parseArgs(['--output-format','unknown','你好']).error);
  const released=Promise.withResolvers();let calls=0;
  const upstream=createServer(async(req,res)=>{
    for await(const _ of req){}calls++;
    const chunk=(content,finish_reason=null)=>'data: '+JSON.stringify({choices:[{delta:{content,reasoning_content:'不展示推理'},finish_reason}]})+'\n\n';
    res.writeHead(200,{'Content-Type':'text/event-stream'});
    if(calls===1){
      const tool=JSON.stringify({action:'tool',tool:'list_files',args:{path:'.'},message:'查看列表'});
      return res.end(chunk(tool,'stop')+'data: [DONE]\n\n');
    }
    res.write(chunk('{"action":"finish","outcome":"completed","message":"来自第二步'));
    await released.promise;
    res.end(chunk('的结果"}','stop')+'data: [DONE]\n\n');
  });
  const port=await listenFixtureHttp(upstream);
  t.after(()=>{released.resolve();upstream.closeAllConnections();upstream.close();});
  const app=await startDeliveryFixture({startupMs:30000,serverEnv:{APIX_OWNER_TOKEN_REQUIRED:'1'}});t.after(()=>app.close());
  await app.request('/api/agent-providers',{version:0,name:'流式',apiType:'openai-completions',model:'stream-code',baseUrl:`http://127.0.0.1:${port}/v1`,apiKey:''});
  const denied=await fetch(app.origin+'/api/assistant/sessions/unknown/stream?version=1&projectId='+app.projectId);
  assert.equal(denied.status,401);await denied.body.cancel();
  const child=spawn(process.execPath,[resolve('src/tui/main.mjs'),'--port',new URL(app.origin).port,'--model','stream-code','--output-format','stream-json','你好'],{
    cwd:app.project,env:{...process.env,APIX_DATA_DIR:join(app.dir,'data')},windowsHide:true,timeout:18000});
  t.after(()=>{if(child.exitCode===null)child.kill();});
  let stdout='';child.stdin.end();child.stdout.setEncoding('utf8');
  child.stdout.on('data',data=>{stdout+=data;if(stdout.includes('来自第二步'))released.resolve();});
  const code=await new Promise(resolve=>child.on('close',resolve));
  const events=stdout.trim().split(/\r?\n/).map(line=>JSON.parse(line));
  assert.equal(code,0,events.map(e=>e.type==='error'?e.text:e.type).join(','));
  assert.equal(calls,2);assert.equal(events[0].type,'start');assert.equal(events.at(-1).type,'result');
  assert.ok(events.some(e=>e.type==='tool'));assert.ok(events.some(e=>e.type==='progress'&&e.step===2));
  assert.ok(events.some(e=>e.type==='delta'&&e.text==='来自第二步'));
  assert.equal(events.filter(e=>e.type==='result').length,1);assert.equal(events.at(-1).text,'来自第二步的结果');
  assert.equal(events.at(-1).ok,true);assert.ok(events.every((e,i)=>e.seq===i+1&&e.sessionId===events[0].sessionId));
  assert.doesNotMatch(stdout,/\x1b|不展示推理|"action"|"args"|reasoning_content/);
});
const frame=(id,event,data)=>`id: ${id}\r\nevent: ${event}\r\ndata: ${JSON.stringify({...base,...data})}\r\n\r\n`;
const collect=async chunks=>Array.fromAsync(turnFrames(chunks,2));

test('SSE 任意字节切开、粘包、心跳、撤销和多步骤，正文不会拼到错误的轮次',async()=>{
  const body=Buffer.from(frame(1,'snapshot',{text:'甲🙂'})+': keep-alive\n\n'+frame(2,'delta',{offset:3,text:'乙'})+
    frame(3,'reset',{text:''})+frame(4,'progress',{phase:'tool',tool:'list_files'})+frame(5,'reset',{step:2,text:'丙'})+frame(6,'done'));
  const rows=await collect(Array.from(body,x=>Buffer.of(x)));
  assert.deepEqual(rows.map(x=>x.text),['甲🙂','甲🙂乙','','','丙']);
  assert.equal(rows[3].tool,'list_files');assert.deepEqual(await collect([body]),rows);
  const start=frame(1,'snapshot',{text:'一'});
  for(const bad of [frame(3,'delta',{offset:1,text:'二'}),frame(2,'progress',{version:3}),frame(2,'delta',{offset:0,text:'二'}),
    frame(2,'reset',{text:'x'.repeat(10001)}),frame(2,'delta',{text:'x',offset:1,step:2}),': 无终止事件\n\n','x'.repeat(131073)]){
    await assert.rejects(collect([Buffer.from(start+bad)]));
  }
});

test('服务推送只发送差量，慢客户端背压期间合并通知并在断开后释放',async()=>{
  const out=new EventEmitter(),frames=[];
  let wake,reads=0,blocks=true,unsubscribed=0;
  const state={...base,status:'running',text:'前缀'};
  out.writeHead=code=>assert.equal(code,200);out.write=s=>{frames.push(s);return !blocks;};out.end=()=>out.emit('close');
  sendAssistantStream(out,{read:()=>{reads++;return {...state};},subscribe:f=>{wake=f;return ()=>unsubscribed++;}},2);
  for(let i=0;i<100;i++){state.text+='文';wake();}
  await delay(50);assert.equal(frames.length,1);assert.equal(reads,1);
  blocks=false;out.emit('drain');assert.equal(frames.length,2);assert.match(frames[1],/event: delta/);assert.doesNotMatch(frames[1],/前缀/);
  state.text='';wake();await delay(45);assert.match(frames.at(-1),/event: reset/);
  state.status='stopped';wake();await delay(45);assert.match(frames.at(-1),/event: done/);
  assert.equal(unsubscribed,1);assert.equal(out.listenerCount('drain'),0);assert.equal(out.listenerCount('close'),0);
  wake();await delay(40);assert.equal(frames.length,4);
});

test('断流后用当前快照恢复，不重放请求或重复正文；主动取消不重连',async t=>{
  const methods=[];
  const server=createServer((req,res)=>{
    methods.push(req.method);res.writeHead(200,{'Content-Type':'text/event-stream'});
    if(methods.length===1)return res.end(frame(1,'snapshot',{text:'甲'}));
    res.write(frame(1,'snapshot',{text:'甲乙'}));
    if(methods.length===2)res.end(frame(2,'delta',{text:'丙',offset:2})+frame(3,'done'));
  });
  const port=await listenFixtureHttp(server);t.after(()=>{server.closeAllConnections();server.close();});
  const client=createClient({port}),ac=new AbortController(),seen=[];
  const opts={id:'id',projectId:'p',client,version:2,signal:ac.signal,onReconnect:()=>seen.push('重连')};
  await followTurn({...opts,onFrame:f=>seen.push(f.text)});
  assert.deepEqual(seen,['甲','重连','甲乙','甲乙丙']);
  await followTurn({...opts,onFrame:()=>ac.abort()});assert.deepEqual(methods,['GET','GET','GET']);
});

for(const unavailable of [false,true])test(`主循环按正式事件落一次结果，订阅${unavailable?'不可用则回退':'可用则不逐片拉会话'}`,async()=>{
  let done=false,polls=0,streams=0,sends=0;
  const ids=['你好','/exit'],previews=[],answers=[],progress=[];
  const session=()=>({id:'s',project_id:'p',streamVersion:1,version:done?3:sends?2:1,
    status:done?'completed':sends?'running':'idle',events:done?[{kind:'answer',body:{content:'正式答案'},id:1}]:[]});
  const client={projects:async()=>[{name:'P',id:'p',path:process.cwd()}],createSession:async()=>session(),
    conversationModel:async()=>({settings:{model:'local'}}),sendMessage:async()=>{sends++;return session();},
    session:async()=>{if(sends&&!done){polls++;if(unavailable&&streams)done=true;}return session();},
    async streamTurn(id,{onFrame}){
      streams++;
      if(unavailable)throw Object.assign(Error('旧服务'),{status:404});
      for(let i=1;i<=200;i++)await onFrame({...base,cursor:0,text:'片'.repeat(i)});
      done=true;
    }};
  const ui={interactive:true,ask:async()=>ids.shift(),line(role,s){if(role==='assistant')answers.push(s);},header(){},
    preview:s=>previews.push(s),streamStatus:s=>progress.push(s),setInterrupt(){}};
  await createApp({client,ui}).start();assert.equal(sends,1);assert.equal(streams,1);
  assert.deepEqual(answers,['正式答案']);assert.equal(previews.at(-1),'');
  if(!unavailable){assert.equal(polls,1);assert.ok(progress.some(x=>x?.chars===200&&x.firstMs>0));}
});

test('实际助手 SSE 仅允许当前项目和轮次；首帧、增量、重连快照、停止与事件记录隔离',{timeout:45000},async t=>{
  const ready=Promise.withResolvers();let response,calls=0;
  const packet=content=>'data: '+JSON.stringify({choices:[{delta:{content,reasoning_content:'不可见推理'}}]})+'\n\n';
  const upstream=createServer(async(req,res)=>{
    for await(const _ of req){}calls++;response=res;
    res.writeHead(200,{'Content-Type':'text/event-stream'});
    res.write(packet('{"outcome":"completed","action":"finish","message":"实测🙂'));
    ready.resolve();
  });
  const port=await listenFixtureHttp(upstream);t.after(()=>{upstream.closeAllConnections();upstream.close();});
  const app=await startDeliveryFixture({startupMs:30000,serverEnv:{APIX_OWNER_TOKEN_REQUIRED:'0'}});t.after(()=>app.close());
  const profile=await app.request('/api/agent-providers',{version:0,name:'流式',apiType:'openai-completions',model:'test',baseUrl:`http://127.0.0.1:${port}/v1`,apiKey:''});
  const {projectId}=app,{id}=await app.request('/api/assistant/sessions',{projectId});
  const path=`/api/assistant/sessions/${id}`,route='/api/conversation-models/assistant/'+id;
  await app.request(route,{version:(await app.request(route)).version,model:'test',providerId:profile.id,providerVersion:profile.version});
  const sent=await app.request(path+'/messages',{content:'你好'});assert.equal(sent.streamVersion,1);
  await ready.promise;
  const url=`${app.origin}${path}/stream?version=${sent.version}&projectId=`;
  assert.equal((await fetch(url+'other')).status,400);
  const wrong=await fetch(url+projectId,{headers:{Origin:'https://example.invalid'}});assert.equal(wrong.status,403);
  const open=async()=>{
    const r=await fetch(url+projectId,{signal:AbortSignal.timeout(5000)});assert.equal(r.status,200);
    assert.match(r.headers.get('content-type'),/event-stream/);
    return turnFrames(r.body,sent.version);
  };
  const stream=await open();const start=await stream.next();assert.equal(start.value.text,'实测🙂');
  const before=(await app.request(path+'/events')).events.length;
  const started=performance.now();response.write(packet('分片'));
  const delta=await stream.next();t.diagnostic(`本地分片从上游写入到订阅读取 ${Math.round(performance.now()-started)} ms`);
  assert.equal(delta.value.type,'delta');assert.equal(delta.value.text,'实测🙂分片');
  assert.equal((await app.request(path+'/events')).events.length,before);
  const second=await open();assert.equal((await second.next()).value.text,'实测🙂分片');
  await stream.return();await app.request(path+'/stop',{});
  assert.equal((await second.next()).done,true);assert.equal((await (await open()).next()).done,true);
  const last=await app.request(path);assert.equal(last.liveAnswer,undefined);assert.equal(last.status,'stopped');assert.equal(calls,1);
  assert.equal(last.events.filter(e=>e.kind==='answer').length,0);
});
