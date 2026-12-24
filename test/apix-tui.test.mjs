/**
 * ApiX 终端客户端集成测试
 *
 * 隔离条件：
 *   - 每个用例用 mkdtemp 创建独立数据目录与项目目录，APIX_DATA_DIR 指向临时目录
 *   - 模型调用走本地协议夹具（test/delivery-fixture.mjs），不触达任何真实或付费模型
 *   - 服务端口随机分配，服务端 child 进程在用例结束时清理
 * 覆盖：参数解析、复用/自动启动服务、CWD 项目匹配与新项目注册、单次提问、
 *      命令菜单、操作审批、跨端同步、-c / --resume 的项目隔离（不得跨项目误选）。
 */
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {spawn} from 'node:child_process';
import {realpathSync} from 'node:fs';
import {mkdtemp,mkdir,rm,readFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join,resolve,sep} from 'node:path';
import {stripVTControlCharacters} from 'node:util';
import {startDeliveryFixture} from './delivery-fixture.mjs';
import {listenFixtureHttp} from './service-diagnostics.mjs';
import {createClient} from '../src/tui/client.mjs';
import {createApp} from '../src/tui/app.mjs';

import {startLocalServer} from '../src/tui/service.mjs';
import {parseArgs} from '../src/tui/main.mjs';

const MAIN=resolve('src/tui/main.mjs');
const sleep=ms=>new Promise(done=>setTimeout(done,ms));
const plainOf=text=>stripVTControlCharacters(text);

/** tempDirectory - 只创建在系统临时目录下的隔离目录，并在用例结束时清理 */
async function tempDirectory(t,prefix){
  const dir=await mkdtemp(join(tmpdir(),prefix));
  t.after(async()=>{
    assert.ok(resolve(dir).startsWith(resolve(tmpdir())+sep),'只清理临时目录');
    await rm(dir,{recursive:true,force:true,maxRetries:10,retryDelay:200});
  });
  return dir;
}

/** spawnTui - 以非 TTY 管道方式运行真实入口，可增量观察输出 */
function spawnTui({cwd,port,args=[],env={}}){
  const child=spawn(process.execPath,[MAIN,...(port?['--port',String(port)]:[]),...args],{
    cwd,env:{...process.env,...env},windowsHide:true,stdio:['pipe','pipe','pipe'],
  });
  let stdout='',stderr='',exited=false;
  const finished=new Promise(done=>{
    child.on('close',code=>{
      exited=true;
      done(code);
    });
    child.on('error',error=>{
      exited=true;
      done(`spawn 失败：${error.message}`);
    });
  });
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stdout.on('data',data=>{
    stdout+=data;
  });
  child.stderr.on('data',data=>{
    stderr+=data;
  });
  return {
    child,
    get plain(){return plainOf(stdout);},
    get stderr(){return stderr;},
    get exited(){return exited;},
    send(line){child.stdin.write(`${line}\n`);},
    finished,
    /** waitFor - 等输出出现指定文本/正则/谓词；超时把已收到的输出带出来便于定位 */
    async waitFor(pattern,timeoutMs=40000){
      const deadline=Date.now()+timeoutMs;
      const hit=()=>{
        const text=plainOf(stdout);
        if(typeof pattern==='string')return text.includes(pattern);
        if(pattern instanceof RegExp)return pattern.test(text);
        return Boolean(pattern(text));
      };
      while(Date.now()<deadline){
        if(hit())return plainOf(stdout);
        if(exited)break;
        await sleep(40);
      }
      throw new Error(`等待输出 ${pattern} 超时\n--- stdout ---\n${plainOf(stdout)}\n--- stderr ---\n${stderr}`);
    },
    async dispose(){
      if(exited)return;
      child.stdin.end();
      const timer=setTimeout(()=>child.kill(),5000);
      await finished;
      clearTimeout(timer);
    },
  };
}

/** runOneShot - 关闭 stdin 跑完整个进程，返回退出码与输出 */
async function runOneShot({cwd,port,args=[],input='',env={},timeoutMs=60000}){
  const run=spawnTui({cwd,port,args,env});
  if(input)run.child.stdin.write(input);
  run.child.stdin.end();
  const timer=setTimeout(()=>run.child.kill(),timeoutMs);
  const code=await run.finished;
  clearTimeout(timer);
  return {code,plain:run.plain,stderr:run.stderr};
}

async function freePort(){
  const server=createServer();
  const port=await listenFixtureHttp(server);
  await new Promise(done=>server.close(done));
  return port;
}

const lastSessionId=text=>{
  const found=[...text.matchAll(/会话：([0-9a-f-]{36})/g)];
  return found.length?found.at(-1)[1]:null;
};

test('未配置模型时先选模型，取消不发送，选好只发一次',async()=>{
  const sent=[],input=['未发送','你好','/exit'];let picks=0,model='';
  const session={id:'s',project_id:'p',events:[],status:'idle'};
  const client={projects:async()=>[{id:'p',name:'测试',path:process.cwd()}],safe:v=>v,
    createSession:async()=>session,session:async()=>session,
    get:async()=>({providers:[]}),conversationModel:async()=>({settings:{model,baseUrl:'http://localhost:42'},models:[{id:'local-chat'}]}),
    saveConversationModel:async(_,target)=>{model=target.model;return {settings:{model}};},
    sendMessage:async(id,text)=>{sent.push([id,text,model]);return session;}};
  const ui={interactive:true,header:()=>{},line:()=>{},ask:async()=>input.shift()??null,
    pickModel:async()=>++picks===1?null:{index:0}};
  await createApp({client,ui}).start();
  assert.equal(picks,2);assert.deepEqual(sent,[['s','你好','local-chat']]);
});

test('停止后普通输入可明确选择新对话发送一次，绝不重放旧任务',async()=>{
  const sent=[],lines=[],input=['你好','继续聊天','/exit'];
  let n=0;
  const session=id=>({id,project_id:'p',events:[],status:id==='1'&&sent.length?'stopped':'idle'});
  const client={projects:async()=>[{id:'p',name:'测试',path:process.cwd()}],
    createSession:async()=>session(String(++n)),session:async id=>session(id),
    conversationModel:async()=>({settings:{model:'fixture'}}),
    sendMessage:async(id,text)=>{sent.push([id,text]);return session(id);},
    resumeSession:async()=>assert.fail('不应调用恢复接口')};
  const ui={interactive:true,header:()=>{},line:(_,s)=>lines.push(s),ask:async()=>input.shift()??null,
    choose:async(title,items)=>items.findIndex(item=>item.label.includes('新建对话并发送'))};
  await createApp({client,ui}).start();
  assert.deepEqual(sent,[['1','你好'],['2','继续聊天']]);
  assert.ok(lines.some(s=>s.includes('已新建会话')));
});

test('输入期间未完成的旧轮询不能覆盖 /new 后的会话',{timeout:10000},async()=>{
  const polling=Promise.withResolvers(),release=Promise.withResolvers();
  let count=0,asks=0;
  const session=id=>({id,project_id:'p',events:[],status:'idle'});
  const client={
    projects:async()=>[{id:'p',name:'测试',path:process.cwd()}],
    createSession:async()=>session(String(++count)),
    conversationModel:async()=>({settings:{model:'fixture'}}),
    session:async(id,signal)=>{
      if(!signal)return session(id);
      polling.resolve();
      await release.promise;
      return {...session(id),events:[{id:1,kind:'answer',body:{content:'旧响应'}}]};
    },
  };
  const output=[];
  const ui={header:h=>output.push(h.session),line:(_,s)=>output.push(s),ask:async()=>{
    if(!asks++){
      await polling.promise;
      return '/new';
    }
    release.resolve();
    await sleep(20);
    return '/exit';
  }};
  assert.equal(await createApp({client,ui}).start(),0);
  assert.ok(output.includes('2'));
  assert.ok(!output.includes('旧响应'));
});

test('真实模型参数、提问、保留请求、停止与压缩',{timeout:60000},async t=>{
  const app=await startDeliveryFixture({serverEnv:{APIX_OWNER_TOKEN_REQUIRED:'1'},
    decide:()=>({action:'ask',question:'确认下一步？',options:['继续'],multiple:false})});
  t.after(()=>app.close());
  const {defaultBotId}=await app.request('/api/bots');
  const local={cwd:app.project,port:new URL(app.origin).port,env:{APIX_DATA_DIR:join(app.dir,'data')}};
  const result=await runOneShot({...local,args:['--agent',defaultBotId,'--model','fixture-local','--team','solo'],
    input:'/compact\n测试提问\n0\n/stop\n/status\n/exit\n'});
  assert.equal(result.code,0);
  assert.match(result.plain,/超过上下文预算/);
  assert.match(result.plain,/确认下一步/);
  const id=lastSessionId(result.plain);
  const details=await app.request('/api/assistant/sessions/'+id);
  assert.equal(details.status,'stopped');
  assert.equal(details.pending,null);
  assert.equal(details.workMode,'solo');
  assert.equal(details.bot.id,defaultBotId);
  assert.ok(app.calls.some(call=>call.model==='fixture-local'));
  const failure=await runOneShot({...local,args:['--resume',id,'不要自动重放']});
  assert.equal(failure.code,1);
  assert.ok(!failure.plain.includes(process.env.APIX_OWNER_TOKEN));
});
test('参数解析：默认值、单次提问与互斥选项',()=>{
  assert.deepEqual(parseArgs([]).options,{continue:false,resume:undefined,model:'',agent:'',team:'',port:null,prompt:'',help:false,version:false});
  assert.equal(parseArgs(['--port','5000']).options.port,5000);
  assert.equal(parseArgs(['-p','5001']).options.port,5001);
  assert.equal(parseArgs(['--port','abc']).error,'端口无效：abc');
  assert.equal(parseArgs(['--port']).error,'选项 --port 缺少参数值');
  assert.equal(parseArgs(['--resume']).options.resume,true);
  assert.equal(parseArgs(['--resume','abc-123']).options.resume,'abc-123');
  assert.equal(parseArgs(['--resume','--model','x']).options.resume,true);
  assert.equal(parseArgs(['-c','--resume','abc']).error,'-c 与 --resume 只能指定一个');
  assert.equal(parseArgs(['请','解释这个仓库']).options.prompt,'请 解释这个仓库');
  assert.equal(parseArgs(['--unknown']).error,'未知选项：--unknown');
  assert.equal(parseArgs(['--model','glm-4.6','--agent','助手','--team','hybrid']).options.model,'glm-4.6');
});

test('帮助、版本与错误参数不需要服务在运行',async()=>{
  const help=await runOneShot({cwd:process.cwd(),args:['--help']});
  assert.equal(help.code,0);
  assert.match(help.plain,/用法: apix/);
  assert.match(help.plain,/APIX_OWNER_TOKEN/);

  const version=await runOneShot({cwd:process.cwd(),args:['--version']});
  assert.equal(version.code,0);
  assert.match(version.plain,/^apix \d+\.\d+\.\d+/);

  const bad=await runOneShot({cwd:process.cwd(),args:['--port','99999']});
  assert.equal(bad.code,2);
  assert.match(bad.stderr,/端口无效/);
});

test('默认本地访问模式：单次提问真实对接服务与事件流，且不输出任何凭据',{timeout:120000},async t=>{
  const app=await startDeliveryFixture({
    serverEnv:{APIX_OWNER_TOKEN_REQUIRED:'0'},
    setup:async project=>{await mkdir(join(project,'src'),{recursive:true});},
    decide:()=>({action:'finish',outcome:'completed',message:'本地协议夹具已答复：这是事件流里的回答。'}),
  });
  t.after(()=>app.close());
  const result=await runOneShot({
    cwd:app.project,
    port:new URL(app.origin).port,
    args:['请说明现在的状态'],
    // 不提供任何令牌来源，验证默认免验证的本机访问方式
    env:{APIX_DATA_DIR:join(app.dir,'data'),APIX_OWNER_TOKEN:''},
  });
  assert.equal(result.code,0,`退出码应为 0\n${result.plain}\n${result.stderr}`);
  assert.match(result.plain,/请说明现在的状态/, '用户消息应作为事件渲染');
  assert.match(result.plain,/本地协议夹具已答复/,'模型回答应渲染到终端');
  assert.ok(!result.plain.includes('启动本机 ApiX 服务'),'已有服务在运行时不得再启动一个');
  assert.ok(!result.plain.includes(process.env.APIX_OWNER_TOKEN??'∅'),'不得输出本机访问令牌');
  assert.equal(result.stderr,'');
});

test('命令真实对接既有接口：/status /help /new /agent /team /skills /model /exit',{timeout:180000},async t=>{
  const app=await startDeliveryFixture({
    serverEnv:{APIX_OWNER_TOKEN_REQUIRED:'0'},
    setup:async project=>{await mkdir(join(project,'src'),{recursive:true});},
    decide:()=>({action:'finish',outcome:'completed',message:'夹具完成'}),
  });
  t.after(()=>app.close());
  const run=spawnTui({cwd:app.project,port:new URL(app.origin).port,env:{APIX_DATA_DIR:join(app.dir,'data'),APIX_OWNER_TOKEN:''}});
  t.after(()=>run.dispose());

  await run.waitFor('项目 P11 交付审阅演示');

  run.send('/status');
  const first=await run.waitFor(/会话：[0-9a-f-]{36}/);
  assert.match(first,/连接：http:\/\/127\.0\.0\.1:\d+（复用已运行的服务）/);
  assert.match(first,/权限：full_access/);
  const firstSession=lastSessionId(first);

  run.send('/help');
  await run.waitFor('/compact');

  run.send('/new');
  await run.waitFor(/已新建会话 [0-9a-f]{8}/);
  run.send('/status');
  const second=await run.waitFor(text=>lastSessionId(text)!==null&&lastSessionId(text)!==firstSession);
  assert.notEqual(lastSessionId(second),firstSession,'/new 应切到新会话');

  run.send('/agent');
  await run.waitFor('选择助手身份');
  run.send('1');
  await run.waitFor(/助手身份已切换为 /);

  run.send('/team');
  await run.waitFor(/协作模式（当前 /);
  run.send('1');
  await run.waitFor(/协作模式已切换为 solo/);

  run.send('/skills');
  await run.waitFor('本项目还没有安装技能');

  run.send('/model 夹具模型-A');
  await run.waitFor(/本会话模型已切换为 夹具模型-A/);

  run.send('/exit');
  assert.equal(await run.finished,0);
  assert.ok(!run.plain.includes(process.env.APIX_OWNER_TOKEN??'∅'),'不得输出本机访问令牌');
});

test('单独输入 / 用选择菜单列出全部命令',{timeout:120000},async t=>{
  const app=await startDeliveryFixture({
    serverEnv:{APIX_OWNER_TOKEN_REQUIRED:'0'},
    setup:async project=>{await mkdir(join(project,'src'),{recursive:true});},
    decide:()=>({action:'finish',outcome:'completed',message:'夹具完成'}),
  });
  t.after(()=>app.close());
  const run=spawnTui({cwd:app.project,port:new URL(app.origin).port,env:{APIX_DATA_DIR:join(app.dir,'data'),APIX_OWNER_TOKEN:''}});
  t.after(()=>run.dispose());
  await run.waitFor('项目 P11 交付审阅演示');
  run.send('/');
  const menu=await run.waitFor('选择命令');
  for(const name of ['/help','/new','/resume','/model','/agent','/team','/skills','/compact','/status','/stop','/exit'])assert.ok(menu.includes(name),`菜单缺 ${name}`);
  const statusLine=menu.split(/\r?\n/).find(line=>line.includes('/status'));
  run.send(String(Number.parseInt(statusLine.trim(),10)));
  await run.waitFor(/连接：http:\/\//);
  run.send('/exit');
  assert.equal(await run.finished,0);
});

test('操作审批：等待批准后继续执行并完成本轮',{timeout:180000},async t=>{
  const app=await startDeliveryFixture({
    serverEnv:{APIX_OWNER_TOKEN_REQUIRED:'0'},
    setup:async project=>{await mkdir(join(project,'src'),{recursive:true});},
    decide:ctx=>{
      const wrote=ctx.history.filter(event=>event.kind==='tool_result'&&event.body.tool==='write_file');
      if(!wrote.length)return {action:'tool',tool:'write_file',args:{path:'note.md',content:'approved write\n'},message:'写入 note.md'};
      return {action:'finish',outcome:'completed',message:'文件已写入并结束本轮。'};
    },
  });
  t.after(()=>app.close());
  const policy=await app.request(`/api/permissions?projectId=${app.projectId}&subject=apix`);
  await app.request('/api/permissions',{projectId:app.projectId,subject:'apix',mode:'ask_approval',version:policy.version});
  const run=spawnTui({cwd:app.project,port:new URL(app.origin).port,env:{APIX_DATA_DIR:join(app.dir,'data'),APIX_OWNER_TOKEN:''}});
  t.after(()=>run.dispose());

  await run.waitFor('项目 P11 交付审阅演示');
  run.send('请写 note.md');
  const asked=await run.waitFor('需要你的决定');
  assert.match(asked,/工具 write_file/);
  assert.match(asked,/暂不处理/);
  run.send('3');
  await run.waitFor('已批准 write_file');
  await run.waitFor('还无法确认修改是否正确');
  assert.equal(await readFile(join(app.project,'note.md'),'utf8'),'approved write\n');
  run.send('/exit');
  assert.equal(await run.finished,0);
});

test('跨端同步：另一终端向同一会话发消息，本终端实时看到',{timeout:180000},async t=>{
  const app=await startDeliveryFixture({
    serverEnv:{APIX_OWNER_TOKEN_REQUIRED:'0'},
    setup:async project=>{await mkdir(join(project,'src'),{recursive:true});},
    decide:()=>({action:'finish',outcome:'completed',message:'夹具完成'}),
  });
  t.after(()=>app.close());
  const run=spawnTui({cwd:app.project,port:new URL(app.origin).port,env:{APIX_DATA_DIR:join(app.dir,'data'),APIX_OWNER_TOKEN:''}});
  t.after(()=>run.dispose());
  await run.waitFor('项目 P11 交付审阅演示');
  run.send('/status');
  const sessionId=lastSessionId(await run.waitFor(/会话：[0-9a-f-]{36}/));
  await app.request(`/api/assistant/sessions/${sessionId}/messages`,{content:'来自另一端的消息'});
  await run.waitFor('来自另一端的消息',30000);
  await run.waitFor('夹具完成',60000);
  run.send('/exit');
  assert.equal(await run.finished,0);
});

test('-c 与 --resume 只认当前项目，不误选其他项目的会话',{timeout:180000},async t=>{
  const app=await startDeliveryFixture({
    serverEnv:{APIX_OWNER_TOKEN_REQUIRED:'0'},
    setup:async project=>{await mkdir(join(project,'src'),{recursive:true});},
    decide:()=>({action:'finish',outcome:'completed',message:'夹具完成'}),
  });
  t.after(()=>app.close());
  const other=await tempDirectory(t,'apix-tui-other-');
  await mkdir(join(other,'src'),{recursive:true});
  const otherProject=(await app.request('/api/projects',{name:'另一个项目',path:other})).id;
  const otherSession=(await app.request('/api/assistant/sessions',{projectId:otherProject})).id;
  // 本项目的会话后建：若实现取“全局最近会话”，这里就会误选
  const hereSession=(await app.request('/api/assistant/sessions',{projectId:app.projectId})).id;

  const continued=spawnTui({cwd:other,port:new URL(app.origin).port,args:['-c'],env:{APIX_DATA_DIR:join(app.dir,'data'),APIX_OWNER_TOKEN:''}});
  t.after(()=>continued.dispose());
  await continued.waitFor('项目 另一个项目');
  continued.send('/status');
  const status=await continued.waitFor(/会话：[0-9a-f-]{36}/);
  assert.equal(lastSessionId(status),otherSession,'-c 必须恢复当前项目最近的会话');
  assert.ok(!status.includes(hereSession.slice(0,8)),'不得展示其他项目的会话');
  continued.send('/exit');
  assert.equal(await continued.finished,0);
  const local={cwd:join(other,'src'),port:new URL(app.origin).port,env:{APIX_DATA_DIR:join(app.dir,'data'),APIX_OWNER_TOKEN:''}};
  const resumeId=continued.plain.match(/--resume ([\da-f-]{36})/)[1];
  const resumed=await runOneShot({...local,args:['--resume',resumeId],input:'/status\n/exit\n'});
  assert.equal(lastSessionId(resumed.plain),otherSession);
  const cancel=await runOneShot({...local,args:['--resume']});
  assert.equal(cancel.code,0);
  assert.equal((await app.request('/api/assistant/sessions?projectId='+otherProject)).length,1);
  const failure=await runOneShot({...local,args:['-c','x'.repeat(10001)]});
  assert.equal(failure.code,1);
  assert.match(failure.plain,/10000/);

  const foreign=await runOneShot({cwd:other,port:new URL(app.origin).port,args:['--resume',hereSession],env:{APIX_DATA_DIR:join(app.dir,'data'),APIX_OWNER_TOKEN:''}});
  assert.equal(foreign.code,1,'恢复其他项目的会话必须失败');
  assert.match(foreign.plain,/该会话属于其他项目/);
  const untouched=await app.request(`/api/assistant/sessions/${hereSession}`);
  assert.equal(untouched.events.length,0,'失败时不得向其他项目的会话写入任何事件');
});

test('当前目录未注册时注册为新项目，可在任意 cwd 启动',{timeout:180000},async t=>{
  const app=await startDeliveryFixture({
    serverEnv:{APIX_OWNER_TOKEN_REQUIRED:'0'},
    setup:async project=>{await mkdir(join(project,'src'),{recursive:true});},
    decide:()=>({action:'finish',outcome:'completed',message:'新项目已接通'}),
  });
  t.after(()=>app.close());
  const fresh=await tempDirectory(t,'apix-tui-new-');
  const run=spawnTui({cwd:fresh,port:new URL(app.origin).port,args:['打个招呼'],env:{APIX_DATA_DIR:join(app.dir,'data'),APIX_OWNER_TOKEN:''}});
  t.after(()=>run.dispose());
  run.child.stdin.end();
  assert.equal(await run.finished,0);
  assert.match(run.plain,/新项目已接通/);
  const snapshot=await app.request('/api/snapshot');
  const registered=snapshot.projects.find(project=>project.path.toLowerCase()===realpathSync.native(fresh).toLowerCase());
  assert.ok(registered,'新项目应登记进项目清单');
  assert.equal((await app.request('/api/permissions?projectId='+registered.id)).mode,'ask_approval');
});

test('并发启动只拉起一次服务，非默认端口离线不自启',{timeout:60000},async()=>{
  const dir=await mkdtemp(join(tmpdir(),'apix-tui-start-'));
  const port=await freePort();
  const env={...process.env,APIX_DATA_DIR:dir,APIX_OWNER_TOKEN_REQUIRED:'1'};
  const client=createClient({port});
  const children=[];
  try{
    const offline=await runOneShot({cwd:dir,port,env});
    assert.equal(offline.code,1);
    assert.doesNotMatch(offline.plain,/启动本机/);
    const start=async()=>{
      const child=await startLocalServer({root:resolve('.'),port,client,env,notice:()=>{}});
      if(child)children.push(child);
    };
    await Promise.all([start(),start()]);
    assert.equal(children.length,1);
    const check=await runOneShot({cwd:dir,env:{...env,APIX_PORT:String(port)},args:['-c']});
    assert.match(check.plain,/当前目录没有已注册项目/);
    assert.ok(!check.plain.includes(env.APIX_OWNER_TOKEN));
  }finally{
    for(const child of children){
      child.ref();
      await new Promise(done=>{
        child.once('close',done);
        child.kill();
      });
    }
    await rm(dir,{recursive:true,force:true,maxRetries:10,retryDelay:200});
  }
});
