import {test} from 'node:test';
import assert from 'node:assert/strict';
import {PassThrough} from 'node:stream';
import {stripVTControlCharacters} from 'node:util';
import {createRequire} from 'node:module';
import {createView} from '../src/tui/view.mjs';

import {cells,fit,layout} from '../src/tui/layout.mjs';
import {pickModel,renderModelPanel} from '../src/tui/model-panel.mjs';
import {modelCatalog} from '../src/tui/model-catalog.mjs';
import {manageModels} from '../src/tui/provider-actions.mjs';
import {contextLines,workspaceDiff} from '../src/tui/workspace-tools.mjs';
import {createServer} from 'node:http';
import {once} from 'node:events';
import {addProvider} from '../src/tui/provider-form.mjs';
const pty=createRequire(import.meta.url)('node-pty');

test('添加供应商表单：粘贴不提交、保存请求完整、取消与失败不泄露密钥',async()=>{
  async function run(keys,{fail=false}={}){
    const input=new PassThrough(),out=new PassThrough();out.columns=80;out.rows=22;out.resume();
    let sent=[],frame='';out.on('data',b=>{frame+=b.toString();});
    const save=async payload=>{sent.push(payload);if(fail)throw Object.assign(new Error('secret-key-12345 invalid body'),{status:400});return {id:'p1',...payload};};
    const result=addProvider({input,out,presets:[],save});
    input.write(keys);
    if(fail){await new Promise(resolve=>setImmediate(resolve));input.write('\x03');}
    const value=await result;
    assert.equal(input.listenerCount('keypress'),0);assert.equal(out.listenerCount('resize'),0);
    return {value,sent,frame};
  }
  const submit=url=>run(`MAGPIE\r${url}\r\r\r\r\r\x03`);
  const magpie=await submit('127.0.0.1:3425/V1');
  assert.equal(magpie.sent[0]?.baseUrl,'http://127.0.0.1:3425/v1');
  assert.equal(magpie.sent[0].apiKey,'');
  assert.equal((await submit('localhost:3425/V1/')).sent[0]?.baseUrl,'http://localhost:3425/v1');
  assert.equal((await submit('[::1]:3425/v1')).sent[0]?.baseUrl,'http://[::1]:3425/v1');
  assert.match((await submit('example.org/v1')).frame,/地址格式/);
  assert.match((await submit('https://127.0.0.1.example.org/v1')).frame,/请填写 API Key/);
  assert.equal((await submit('127.0.0.1:3425@other.example/v1')).sent.length,0);
  const auto=await run('本地\rhttp://localhost:2\r\r64000\r\r\r');
  assert.equal(auto.sent.length,1);assert.ok(!Object.hasOwn(auto.value,'model'));
  assert.equal(auto.value.contextWindow,64000);assert.doesNotMatch(auto.frame,/模型 ID/);
  const ok=await run('\x0e本地\rhttp://localhost:2\rlocal-model\r\r\r\x1b[200~secret-key-12345\r\n\x1b[201~\r\r');
  assert.equal(ok.value.apiKey,'secret-key-12345');assert.equal(ok.value.model,'local-model');
  assert.equal(ok.sent.length,1);assert.ok(!ok.frame.includes('secret-key-12345'));
  assert.ok(!ok.frame.includes('\r\nsecret-key'));
  const cancelled=await run('测试\x03');
  assert.equal(cancelled.value,null);assert.equal(cancelled.sent.length,0);
  const failed=await run('本地\rhttp://localhost:2\r\r\rsecret-key-12345\r\r',{fail:true});
  assert.equal(failed.sent.length,1);assert.equal(failed.value,null);
  assert.match(failed.frame,/保存失败/);assert.doesNotMatch(failed.frame,/secret-key|invalid body/);
});

test('同名供应商按 ID 管理，刷新第二个连接、删除取消与确认',async()=>{
  const profiles={protocols:{apix:['openai-completions']},providers:['one','two'].map(id=>({id,name:'本地',version:4,model:'a',baseUrl:'http://localhost:1234',apiType:'openai-completions',models:[{id:'a'},{id:'b'}]}))};
  const models=await modelCatalog({safe:v=>v,get:async()=>({providers:[]})},{supportsProviderSelection:true,settings:{},models:[]},profiles);
  assert.equal(models.length,4);
  assert.deepEqual(models[3].target,{model:'b',providerId:'two',providerVersion:4});
  async function press(keys){
    const input=new PassThrough(),out=new PassThrough();out.columns=98;out.rows=22;out.resume();
    const result=pickModel({input,out,models,initialIndex:3});
    input.write(keys);return result;
  }
  assert.deepEqual(await press('\x12'),{refresh:{id:'two',version:4}});
  assert.equal(await press('\x04n\x03'),null);
  assert.deepEqual(await press('\x04y'),{remove:{id:'two',version:4}});
});

test('旧服务新建时客户端读取真实目录，明确告知仅持久化首个模型',async t=>{
  const server=createServer((req,res)=>{assert.equal(req.url,'/v1/models');res.end(JSON.stringify({data:[{id:'one'},{id:'two'}]}));});
  server.listen(0,'127.0.0.1');await once(server,'listening');t.after(()=>server.close());
  const profiles=[];
  const client={safe:v=>v,conversationModel:async()=>({settings:{},models:[]}),
    get:async path=>path.includes('manager')?{providers:[]}:{providers:profiles,protocols:{apix:['openai-completions']}},
    post:async(path,payload)=>{assert.equal(path,'/api/agent-providers');assert.equal(payload.model,'one');
      const p={id:'one-id',version:1,model:payload.model,name:payload.name,apiType:payload.apiType};profiles.push(p);return p;}};
  let displayed;
  const ui={interactive:true,addProvider:(_,save)=>save({name:'local',apiType:'openai-completions',baseUrl:`http://127.0.0.1:${server.address().port}/v1`}),pickModel:props=>{displayed=props;return null;}};
  await manageModels({state:{},ui,client,info:()=>{}},null,null,'add');
  assert.deepEqual(displayed.models.map(m=>m.id),['one','two']);assert.match(displayed.notice,/旧服务只保存首个模型/);
});

test('上下文占用与本地 Git 摘要',async()=>{
  const lines=contextLines({usedTokens:100,windowTokens:400,remainingTokens:300,categories:{history:70,tools:30}});
  assert.match(lines[1],/25.0%/);assert.match(lines[2],/历史消息.*70/);
  assert.match(await workspaceDiff(process.cwd()),/^## /);
});

const panelModels=['a','b','c'].map((id,i)=>({id,name:'模型'+id,provider:i?'第二家':'供应商一',
  current:i===0,effort:'',efforts:i?[]:['low','high'],available:i!==2,category:i?'代码':'推理',contextWindow:64000}));
test('模型窗口宽窄切换、中文列宽和当前标识',()=>{
  for(const columns of [24,42,65,80,120])for(const rows of [8,12,32]){
    const frame=renderModelPanel({models:panelModels,columns,rows,followsManager:true});
    const lines=frame.split('\n');
    assert.equal(lines.length,rows);assert.ok(lines.every(s=>cells(s)<columns),frame);
    if(columns>=65)assert.match(frame,/供应商一/);
    if(columns>=80)assert.match(frame,/64k ctx/);
  }
});
test('模型面板供应商复选、分类、搜索、强度循环、取消与按键回收',async()=>{
  async function select(keys){
    const input=new PassThrough(),out=new PassThrough();out.columns=90;out.rows=20;out.resume();
    const result=pickModel({models:panelModels,input,out});
    input.write(keys);
    const value=await result;
    assert.equal(input.listenerCount('keypress'),0);assert.equal(out.listenerCount('resize'),0);
    return value;
  }
  assert.deepEqual(await select('\x05\x05\r'),{index:0,effort:'high'});
  assert.deepEqual(await select('\x05\x05\x05\r'),{index:0,effort:''});
  assert.deepEqual(await select('\x01'),{addProvider:true});
  assert.deepEqual(await select('\t\x1b[B\x1b[B\r'),{addProvider:true});
  assert.equal((await select('\t\x1b[B\x1b[B\x1b[B \t\r')).index,1);
  assert.equal((await select('\x1b[C\r')).index,0); // 全部 → 推理
  assert.equal((await select('\x1b[C\x1b[C\r')).index,1); // 全部 → 推理 → 代码
  assert.equal((await select('模型b\r')).index,1);
  assert.equal(await select('模型c\r\x03'),null);
  assert.deepEqual(await select('\x07'),{global:true});
  assert.deepEqual(await select('\x0e'),{manual:true});
});
test('未配置目录不可选，旧服务不向错误连接发送其他供应商模型',async()=>{
  const current={providerName:'本地',settings:{baseUrl:'http://localhost:1',model:'local'},models:[],efforts:[]};
  const client={safe:v=>v,get:async path=>path.includes('manager')?{providers:[{name:'预设',baseUrl:'https://example.org',models:[{id:'disabled'}]}]}:
    {protocols:{apix:['openai-completions']},providers:[{id:'p',model:'saved',version:3,apiType:'openai-completions',name:'已保存',baseUrl:'http://localhost:2'}]}};
  const old=await modelCatalog(client,current);
  assert.deepEqual(old.map(x=>x.available),[true,false,false]);
  const recent=await modelCatalog(client,{...current,supportsProviderSelection:true});
  assert.deepEqual(recent[1].target,{model:'saved',providerId:'p',providerVersion:3});
  assert.deepEqual(recent.map(x=>x.available),[true,true,false]);
});

test('连续问答按显示宽度排版，表格、列表、引用和代码不丢内容',()=>{
  const sample=['**TLS** 在 `TCP` 之上。','## 三个目标','| 目标 | 手段 |','|:---|---:|','| 机密性 | `AES-GCM` |','| 身份认证 | 验证证书链和域名 |','> 注意证书有效期','1. 发送 `ClientHello`','```text','A | B | **C**','```'].join('\n');
  for(const n of [12,24,42,90]){
    const ui=layout({paint:(code,s)=>`\x1b[${code}m${s}\x1b[0m`,width:()=>n,state:{},out:{rows:24}});
    const raw=ui.message('assistant',sample),plain=stripVTControlCharacters(raw);
    const lines=plain.split('\n');
    assert.ok(lines.every(row=>cells(row)<=n),plain);
    assert.doesNotMatch(plain,/◆ ApiX|## |\*\*TLS\*\*|`TCP`/);
    assert.match(raw,/\x1b\[1;35m/);assert.match(raw,/\x1b\[3;90m/);
    assert.match(plain.replace(/[\s│]/g,''),/验证证书链和域名/);
    if(n>=42){
      const grid=lines.filter(s=>/^ [┌│├└]/.test(s)).slice(0,6);
      assert.equal(grid.length,6);assert.equal(new Set(grid.map(cells)).size,1);
      assert.match(plain,/│ A \| B \| \*\*C\*\*/);
    }
  }
});

test('欢迎面板在中英文、组合字素与窄屏下不越界',()=>{
  assert.equal(cells('中a👩‍💻é'),6);
  assert.equal(fit('中文abc',4),'中…');
  for(const n of [28,42,64,86,120]){
    const ui=layout({paint:(_,s)=>s,width:()=>n,out:{rows:30},state:{project:'项目'.repeat(40),version:'0.4.0',session:'12345678',status:'idle',model:'model'.repeat(40)}});
    const lines=ui.welcome().split('\n').filter(Boolean);
    assert.ok(lines.every(row=>cells(row)<=n+1));
    if(n>=64)assert.equal(new Set(lines.map(cells)).size,1);
    assert.ok(cells(ui.footer())<=n);
    assert.match(ui.message('assistant','## 结果\n```js\nconst n=1;\n```'),/│ const n=1;/);
  }
});

test('输入即筛选、方向选择、多行粘贴、异步更新后保留草稿',async()=>{
  const input=new PassThrough(),out=new PassThrough();
  input.isTTY=out.isTTY=true;input.setRawMode=()=>{};out.columns=80;out.rows=26;
  const ui=createView(input,out);
  try{
    const first=ui.ask();input.write('/s');await Promise.resolve();
    const frame=stripVTControlCharacters(out.read().toString()).split('❯ /s').at(-1);
    assert.match(frame,/\/status/);assert.match(frame,/\/stop/);assert.doesNotMatch(frame,/\/model/);
    input.write('\x1b[B\r');assert.equal(await first,'/status');
    const draft=ui.ask();input.write('\x1b[200~现在\r\n测试\x1b[201~');await Promise.resolve();
    ui.line('assistant','网页同步');out.columns=38;out.emit('resize');
    input.write('\x0c好\r');assert.equal(await draft,'现在\n测试好');
    const chinese=ui.ask();input.write('/自动获取\r');assert.equal(await chinese,'/providers');
    assert.equal(out.listenerCount('resize'),0);
  }finally{ui.close();}
});

test('非交互模式保留中文、流式内容和多行管道，移除控制序列',async()=>{
  const input=new PassThrough(),out=new PassThrough();
  const ui=createView(input,out);
  input.end('现在\n测试\n2\n');
  assert.equal(await ui.ask(),'现在');
  assert.equal(await ui.ask(),'测试');
  assert.equal(await ui.choose('选择',[{label:'甲'},{label:'乙'}]),1);
  assert.equal(await ui.ask(),null);
  ui.delta('上');ui.delta('\x1b[2J海');ui.end();ui.line('tool','完成');ui.close();
  assert.equal(out.read().toString(),'选择\n1. 甲\n2. 乙\n上海\n完成\n');
});

test('真实 PTY 中英文输入、窄屏、方向键、取消、补全和 Ctrl+C 后可继续',{timeout:25000},async t=>{
  const code=`import {createView} from './src/tui/view.mjs';
    const ui=createView();
    ui.header({project:'示例项目',agent:'助手',model:'Local',session:'123456789'});
    const msg=await ui.ask();
    ui.line('info','收到='+msg);
    const items=[{label:'甲'},{label:'乙'}];
    ui.line('info','选择='+await ui.choose('智能体',items));
    ui.line('info','返回='+await ui.choose('会话',items));
    ui.line('info','补全='+await ui.ask());
    await new Promise(done=>{ui.setInterrupt(done);ui.line('info','运行中');});
    ui.setInterrupt(null);ui.line('info','已中断');
    ui.line('info','中断后='+await ui.ask());
    ui.close();`;
  const term=pty.spawn(process.execPath,['--input-type=module','-e',code],{cols:42,rows:14,cwd:process.cwd(),env:{...process.env,NO_COLOR:'1'}});
  let output='',exited=false;
  const done=new Promise(resolve=>term.onExit(({exitCode})=>{exited=true;resolve(exitCode);}));
  // Windows 上子进程自行退出后仍需释放 ConPTY 的管道工作线程。
  t.after(()=>{
    if(!exited)term.kill();
    else if(process.platform==='win32')term._agent?._conoutSocketWorker?.dispose();
  });
  term.onData(s=>{output+=s;});
  async function until(text){
    const deadline=Date.now()+3500;
    while(true){
      const plain=stripVTControlCharacters(output).replace(/\s/g,'');
      if(Array.isArray(text)?text.every(token=>plain.includes(token)):plain.includes(text)){output='';return;}
      if(Date.now()>deadline||exited)assert.fail(`缺少 ${text}，屏幕为 ${plain.slice(-200)}`);
      await new Promise(r=>setTimeout(r,25));
    }
  }
  await until('❯');term.write('现在测试个1ab现在现在好\r');
  await until('收到=现在测试个1ab现在现在好');
  term.write('\x1b[B\r');await until('选择=1');
  term.write('\x1b');await until('返回=-1');
  term.write('/res\t\r');await until(['补全=/resume','运行中']);
  term.write('\x03');await until('已中断');term.write('/exit\r');
  assert.equal(await done,0);
  assert.match(stripVTControlCharacters(output),/中断后=\/exit/);
});
