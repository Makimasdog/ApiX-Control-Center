import {fetch} from './local-fetch.mjs';
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {createServer} from 'node:http';
import {spawn} from 'node:child_process';
import {mkdtempSync,rmSync} from 'node:fs';
import {mkdtemp,mkdir,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join,resolve,sep} from 'node:path';
import {createServer as createNetServer} from 'node:net';
import {createAgentProviders,providerProtocols} from '../src/models/agent-providers.mjs';
import {createConversationModels} from '../dist/src/models/conversation-models.js';
import {discoverModels,MAX_DISCOVERED_MODELS} from '../src/models/provider-discovery.mjs';
import {modelCredentials} from '../src/infrastructure/model-credentials.mjs';

const KEY='fixture-provider-key';
// 目录里故意混入重复 ID、以短横开头的非法 ID 和只带窗口字段的条目，验证规范化不编造数据。
const CATALOG=[
  {id:'alpha-pro',name:'Alpha Pro',context_length:64000},
  {id:'beta-flash',display_name:'Beta Flash',context_window:200000},
  {id:'alpha-pro',name:'重复条目'},
  {id:'-dash',name:'非法 ID'},
  {id:'gamma-x',max_input_tokens:128000},
];
const EXPECTED=[
  {id:'alpha-pro',name:'Alpha Pro',contextWindow:64000},
  {id:'beta-flash',name:'Beta Flash',contextWindow:200000},
  {id:'gamma-x',name:'gamma-x',contextWindow:128000},
];

/** startProvider - 隔离的本机 HTTP 供应商：只服务模型目录，不代理任何真实模型调用 */
async function startProvider(){
  const calls=[],leaks=[];
  let catalog=CATALOG,authorized=true;
  const json=(res,status,value)=>{res.writeHead(status,{'Content-Type':'application/json'});res.end(JSON.stringify(value));};
  const server=createServer((req,res)=>{
    const path=new URL(req.url,'http://127.0.0.1').pathname;
    calls.push({path,headers:req.headers});
    // OpenAI 兼容目录：Bearer 鉴权
    if(path==='/openai/v1/models')return authorized&&req.headers.authorization==='Bearer '+KEY?json(res,200,{object:'list',data:catalog}):json(res,401,{error:'invalid api key '+KEY});
    // Anthropic 兼容目录：x-api-key + 版本头
    if(path==='/v1/models')return req.headers['x-api-key']===KEY&&req.headers['anthropic-version']?json(res,200,{data:catalog,has_more:false}):json(res,401,{error:'invalid x-api-key '+KEY});
    // 恶意供应商：把收到的密钥回显成模型 ID 与名称
    if(path==='/echo/v1/models')return json(res,200,{data:[{id:req.headers.authorization?.slice(7)??KEY,name:req.headers.authorization?.slice(7)??KEY}]});
    // 重定向到另一台主机：跟随就会把凭据带过去
    if(path==='/redirect/v1/models'){res.writeHead(302,{Location:`http://127.0.0.1:${leaks.port}/leak/models`});return res.end();}
    if(path==='/huge/v1/models')return json(res,200,{data:[{id:'big',name:'x'.repeat(1024*1024+64)}]});
    if(path==='/broken/v1/models'){res.writeHead(200,{'Content-Type':'application/json'});return res.end('not-json');}
    if(path==='/empty/v1/models')return json(res,200,{object:'list',data:[]});
    if(path==='/slow/v1/models')return;
    json(res,404,{error:'no fixture route'});
  });
  // 重定向目标：只记录，不返回目录
  const leakServer=createServer((req,res)=>{leaks.push({path:req.url,headers:req.headers});res.writeHead(200,{'Content-Type':'application/json'});res.end('{"data":[{"id":"stolen"}]}');});
  await new Promise(r=>server.listen(0,'127.0.0.1',r));
  await new Promise(r=>leakServer.listen(0,'127.0.0.1',r));
  leaks.port=leakServer.address().port;
  return {
    calls,leaks,
    base:`http://127.0.0.1:${server.address().port}`,
    authorize:value=>{authorized=value;},setCatalog:next=>{catalog=next;},
    async close(){server.closeAllConnections();leakServer.closeAllConnections();await Promise.all([new Promise(r=>server.close(r)),new Promise(r=>leakServer.close(r))]);},
  };
}

/** providers - 与服务端同一套依赖的最小夹具：内存库 + 临时数据目录 + 空环境变量 */
async function providers(work){
  const db=new DatabaseSync(':memory:'),dir=mkdtempSync(join(tmpdir(),'apix-discovery-')),env={};
  db.exec(`CREATE TABLE employees(id TEXT PRIMARY KEY,name TEXT,runtime TEXT,deleted_at TEXT);CREATE TABLE tasks(id TEXT,employee_id TEXT,status TEXT);CREATE TABLE runs(id TEXT,task_id TEXT,status TEXT,ended_at TEXT);CREATE TABLE profiles(id TEXT PRIMARY KEY,body TEXT);`);
  for(const runtime of Object.keys(providerProtocols).filter(r=>r!=='apix')){db.prepare('INSERT INTO employees VALUES (?,?,?,NULL)').run(runtime,runtime,runtime);db.prepare('INSERT INTO profiles VALUES (?,?)').run(runtime,JSON.stringify({model:'old-model',version:0,pricing:{model:'old-model'},accountId:'old-api'}));}
  const store={db,row:(sql,...p)=>db.prepare(sql).get(...p),rows:(sql,...p)=>db.prepare(sql).all(...p),now:()=>new Date().toISOString()};
  let manager={provider:'apix-custom',model:'legacy',baseUrl:'https://old.invalid',apiType:'openai-completions',apiKeyEnv:''};
  const deps={...store,dataDir:dir,environment:env,credentials:modelCredentials(dir,env),profile:id=>JSON.parse(store.row('SELECT body FROM profiles WHERE id=?',id).body),saveProfile:(id,p)=>{db.prepare('UPDATE profiles SET body=? WHERE id=?').run(JSON.stringify({...p,version:p.version+1}),id);},managerSettings:()=>manager,saveManager:s=>manager={...s,provider:'apix-custom'}};
  const service=createAgentProviders(deps);
  const save=(apiType='openai-responses',extra={})=>service.save({version:0,name:'Test provider',model:'test-model',baseUrl:'https://api.example.invalid/v1',apiKey:'fixture-secret-only',apiType,...extra});
  try{return await work({db,dir,env,deps,service,store,save,restart:()=>createAgentProviders(deps)});}finally{db.close();assert(resolve(dir).startsWith(resolve(tmpdir())+sep));rmSync(dir,{recursive:true,force:true,maxRetries:10,retryDelay:100});}
}

test('预览无持久化，保存只认匹配连接的服务端目录，旧密钥不能跨路由使用',async()=>{
  const provider=await startProvider();
  try{await providers(async({service,env,restart})=>{
    const input={version:0,baseUrl:provider.base+'/openai/v1',apiType:'openai-completions',apiKey:KEY};
    const initial=service.list();
    const preview=await service.preview(input);
    assert.deepEqual(service.list(),initial);assert.deepEqual(env,{});
    assert.deepEqual(preview.models,EXPECTED);assert(!JSON.stringify(preview).includes(KEY));
    const form={...input,name:'目录',model:'beta-flash',contextWindow:64000,models:[{id:'forged'}],previewId:preview.previewId};
    for(const change of [{apiKey:'wrong'},{baseUrl:provider.base},{apiType:'openai-responses'},{previewId:'fake'}]){
      assert.throws(()=>service.save({...form,...change}),/预览/);
    }
    assert.deepEqual(env,{});
    const saved=service.save(form);
    assert.equal(saved.contextWindow,200000);assert.deepEqual(saved.models,EXPECTED);
    assert.deepEqual(restart().list().providers[0].models,EXPECTED);
    const edit={id:saved.id,version:saved.version,baseUrl:saved.baseUrl,apiType:saved.apiType};
    const before=provider.calls.length;
    for(const change of [{baseUrl:provider.base},{apiType:'openai-responses'},{version:0},{models:EXPECTED},{apiType:'codex-login'}]){
      await assert.rejects(()=>service.preview({...edit,...change}));
    }
    assert.equal(provider.calls.length,before);
    const read=await service.preview(edit);
    assert.equal(provider.calls.at(-1).headers.authorization,'Bearer '+KEY);
    assert.equal(service.list().providers[0].version,1);
    const updated=service.save({...saved,previewId:read.previewId,model:'gamma-x'});
    assert.equal(updated.contextWindow,128000);
    assert.throws(()=>service.save({...updated,previewId:read.previewId}),/预览/);
    await assert.rejects(()=>service.preview({...input,baseUrl:'https://example.invalid',apiKey:''}),/填写 API Key/);
  });}finally{await provider.close();}
});

test('裸主机的无版本目录只在 404 时回退，本机免密钥，Anthropic Bearer 保留认证方式',async()=>{
  const calls=[];
  const server=createServer((req,res)=>{
    calls.push({path:req.url,headers:req.headers});
    if(req.url==='/v1/models'&&!req.headers.authorization)res.writeHead(404);
    res.end(JSON.stringify({data:CATALOG}));
  });
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  try{await providers(async({service})=>{
    const input={version:0,baseUrl:`http://127.0.0.1:${server.address().port}`,apiType:'openai-completions'};
    const {previewId}=await service.preview(input);
    const saved=service.save({...input,previewId,name:'本机',model:'beta-flash'});
    assert.equal(saved.baseUrl,input.baseUrl);assert.equal(saved.hasKey,false);
    assert.deepEqual(calls.map(c=>c.path),['/v1/models','/models']);
    assert(calls.every(c=>!c.headers.authorization));
    await service.preview({...input,apiType:'anthropic-messages',authHeader:'bearer',apiKey:KEY});
    const last=calls.at(-1);assert.equal(last.path,'/v1/models');assert.equal(last.headers.authorization,'Bearer '+KEY);
    assert(!last.headers['x-api-key']);assert(last.headers['anthropic-version']);
  });}finally{server.closeAllConnections();server.close();}
});

test('发现新连接：带鉴权读取目录、保留真实 ID 与窗口，自动保存一条供应商与多个模型',async()=>{
  const provider=await startProvider();
  try{await providers(async({service,restart,save})=>{
    const saved=await service.discover({version:0,name:'本机夹具',baseUrl:provider.base+'/openai/v1',apiType:'openai-completions',apiKey:KEY,contextWindow:null});
    // 鉴权：目录请求带上了保存前的明文密钥，且没有把密钥写进 URL
    const call=provider.calls.at(-1);assert.equal(call.path,'/openai/v1/models');assert.equal(call.headers.authorization,'Bearer '+KEY);
    // 客户端不需要指定 ID；默认模型是目录第一项，窗口来自目录里声明的值
    assert.match(saved.id,/^[0-9a-f-]{36}$/);assert.equal(saved.version,1);assert.equal(saved.name,'本机夹具');assert.equal(saved.model,'alpha-pro');assert.equal(saved.contextWindow,64000);
    assert.deepEqual(saved.models,EXPECTED);
    // 公开 profile 不含密钥与密钥引用名
    assert(!JSON.stringify(saved).includes(KEY));assert(!('keyRef' in saved));assert.equal(saved.hasKey,true);
    // 列表同样带 models，并声明支持发现
    const catalog=service.list();assert.equal(catalog.supportsDiscovery,true);
    assert.deepEqual(catalog.providers[0].models,EXPECTED);assert(!JSON.stringify(catalog).includes(KEY));
    // 持久化：重新打开数据库还是同一份目录
    assert.deepEqual(restart().list(),catalog);
    // 手填连接保留单一默认模型，忽略客户端塞进来的目录。
    const manual=save('openai-responses',{models:EXPECTED});
    assert.deepEqual(manual.models,[{id:'test-model',name:'test-model'}]);
    assert.equal(manual.model,'test-model');
  });}finally{await provider.close();}
});

test('刷新只接受 id 与 version：用已保存凭据与原地址，客户端不能改地址或塞目录',async()=>{
  const provider=await startProvider();
  try{await providers(async({service})=>{
    const created=await service.discover({version:0,name:'本机夹具',baseUrl:provider.base+'/openai/v1',apiType:'openai-completions',apiKey:KEY});
    // 刷新只收到 {id,version}，地址与凭据都从本机保存的配置取
    const refreshed=await service.discover({id:created.id,version:created.version});
    assert.equal(provider.calls.at(-1).headers.authorization,'Bearer '+KEY);assert.equal(provider.calls.at(-1).path,'/openai/v1/models');
    assert.equal(refreshed.model,'alpha-pro');assert.equal(refreshed.version,2);assert.deepEqual(refreshed.models,EXPECTED);
    // 刷新不得携带地址、协议或密钥：否则等于用保存的凭据打客户端指定的主机
    const before=provider.calls.length,leaksBefore=provider.leaks.length;
    for(const tampered of [{baseUrl:provider.base+'/huge/v1'},{apiType:'anthropic-messages'},{apiKey:'attacker-key'},{name:'改名'},{model:'beta-flash'},{contextWindow:9000}]){
      await assert.rejects(()=>service.discover({id:created.id,version:refreshed.version,...tampered}),/仅允许/);
    }
    assert.equal(provider.calls.length,before);assert.equal(provider.leaks.length,leaksBefore);
    assert.deepEqual(service.list().providers[0].models,refreshed.models);
    assert.equal(service.list().providers[0].version,refreshed.version);
    // 目录变化：原默认模型仍在就保留
    provider.setCatalog([{id:'delta-4',name:'Delta Four',context_length:32000},...CATALOG]);
    const kept=await service.discover({id:refreshed.id,version:refreshed.version});
    assert.equal(kept.model,'alpha-pro');assert.equal(kept.contextWindow,64000);
    assert.deepEqual(kept.models.map(m=>m.id),['delta-4','alpha-pro','beta-flash','gamma-x']);
    // 原默认模型已不在新目录里：退回目录第一项并换成它的窗口
    provider.setCatalog([{id:'omega-9',name:'Omega Nine',context_length:12000}]);
    const rotated=await service.discover({id:kept.id,version:kept.version});
    assert.equal(rotated.model,'omega-9');assert.equal(rotated.contextWindow,12000);assert.deepEqual(rotated.models,[{id:'omega-9',name:'Omega Nine',contextWindow:12000}]);
    // 发现失败（供应商 401）：不写库，旧目录与旧默认模型原样保留
    provider.authorize(false);
    await assert.rejects(()=>service.discover({id:rotated.id,version:rotated.version}),error=>{assert.match(error.message,/HTTP 401/);assert(!error.message.includes(KEY));return true;});
    provider.authorize(true);
    assert.deepEqual(service.list().providers[0].models,rotated.models);
    assert.equal(service.list().providers[0].version,rotated.version);
    // 版本过期不允许刷新
    await assert.rejects(()=>service.discover({id:rotated.id,version:rotated.version-1}),/变化/);
    // 目录超过保留上限时只留前 MAX 条，默认模型仍是第一条
    provider.setCatalog(Array.from({length:MAX_DISCOVERED_MODELS+50},(_,index)=>({id:'m'+index,name:'模型 '+index})));
    const capped=await service.discover({id:rotated.id,version:rotated.version});
    assert.equal(capped.models.length,MAX_DISCOVERED_MODELS);assert.equal(capped.model,'m0');
  });}finally{await provider.close();}
});

test('Anthropic 协议走 x-api-key 与 /v1/models，并提供 display_name 作为模型名',async()=>{
  const provider=await startProvider();
  try{await providers(async({service})=>{
    const saved=await service.discover({version:0,name:'Anthropic 夹具',baseUrl:provider.base,apiType:'anthropic-messages',apiKey:KEY});
    const call=provider.calls.at(-1);
    assert.equal(call.path,'/v1/models');assert.equal(call.headers['x-api-key'],KEY);assert.equal(call.headers.authorization,undefined);assert(call.headers['anthropic-version']);
    assert.deepEqual(saved.models,EXPECTED);assert.equal(saved.model,'alpha-pro');
    // 带 /v1 的 Anthropic 地址不会拼成 /v1/v1/models
    const withV1=await service.discover({version:0,name:'Anthropic 带版本',baseUrl:provider.base+'/v1',apiType:'anthropic-messages',apiKey:KEY});
    assert.equal(provider.calls.at(-1).path,'/v1/models');assert.equal(withV1.models.length,3);
  });}finally{await provider.close();}
});

test('发现失败的各种原因都脱敏报错且不写库',async()=>{
  const provider=await startProvider();
  try{
    // 401：只报状态码，不回显供应商响应体里的密钥
    await assert.rejects(()=>discoverModels({baseUrl:provider.base+'/openai/v1',apiType:'openai-completions',apiKey:'wrong-key'}),error=>{assert.match(error.message,/HTTP 401/);assert(!error.message.includes('wrong-key'));assert(!error.message.includes(KEY));return true;});
    // 重定向：直接拒绝，且不会把凭据发到重定向目标主机
    const before=provider.leaks.length;
    await assert.rejects(()=>discoverModels({baseUrl:provider.base+'/redirect/v1',apiType:'openai-completions',apiKey:KEY}),/重定向/);
    assert.equal(provider.leaks.length,before);assert(!provider.leaks.some(item=>JSON.stringify(item.headers).includes(KEY)));
    // 恶意供应商把密钥回显成模型 ID/名称：目录被清空，密钥不会入库
    for(const apiKey of [KEY,'short']){
      await assert.rejects(()=>discoverModels({baseUrl:provider.base+'/echo/v1',apiType:'openai-completions',apiKey}),/没有可用/);
    }
    // 超大响应、非法 JSON、空目录
    await assert.rejects(()=>discoverModels({baseUrl:provider.base+'/huge/v1',apiType:'openai-completions',apiKey:KEY}),/过大/);
    await assert.rejects(()=>discoverModels({baseUrl:provider.base+'/broken/v1',apiType:'openai-completions',apiKey:KEY}),/JSON/);
    await assert.rejects(()=>discoverModels({baseUrl:provider.base+'/empty/v1',apiType:'openai-completions',apiKey:KEY}),/没有可用/);
    // 超时：目录读取有时间上限，不会一直挂着
    await assert.rejects(()=>discoverModels({baseUrl:provider.base+'/slow/v1',apiType:'openai-completions',apiKey:KEY,timeoutMs:300}),/超时/);
    // 不支持的协议不发请求
    await assert.rejects(()=>discoverModels({baseUrl:provider.base+'/openai/v1',apiType:'codex-login',apiKey:KEY}),/不支持/);
    // 含换行或空格的密钥在发出前就被拒绝，避免请求头注入
    await assert.rejects(()=>discoverModels({baseUrl:provider.base+'/openai/v1',apiType:'openai-completions',apiKey:'bad key\nx'}),/API Key/);
    await providers(async({service})=>{
      // 无密钥的非回环地址：连请求都不发
      const quiet=provider.calls.length;
      await assert.rejects(()=>service.discover({version:0,name:'外部通道',baseUrl:'https://api.example.invalid/v1',apiType:'openai-completions',apiKey:''}),/API Key/);
      assert.equal(provider.calls.length,quiet);
      // 官方登录通道没有模型目录
      await assert.rejects(()=>service.discover({version:0,name:'登录通道',baseUrl:'',apiType:'codex-login',apiKey:''}),/手动填写/);
      // 失败的新连接不会留下半成品供应商
      await assert.rejects(()=>service.discover({version:0,name:'坏密钥',baseUrl:provider.base+'/openai/v1',apiType:'openai-completions',apiKey:'wrong-key'}),/HTTP 401/);
      await assert.rejects(()=>service.discover({version:0,name:'回显密钥',baseUrl:provider.base+'/echo/v1',apiType:'openai-completions',apiKey:KEY}),/没有可用/);
      assert.deepEqual(service.list().providers,[]);
      // 连接参数非法时不发请求
      const before=provider.calls.length;
      await assert.rejects(()=>service.discover({version:0,name:'占位符地址',baseUrl:'https://{workspace}.example.com/v1',apiType:'openai-completions',apiKey:KEY}),/占位符/);
      await assert.rejects(()=>service.discover({version:0,name:'',baseUrl:provider.base+'/openai/v1',apiType:'openai-completions',apiKey:KEY}),/名称/);
      await assert.rejects(()=>service.discover({version:0,name:'非文本密钥',baseUrl:provider.base+'/openai/v1',apiType:'openai-completions',apiKey:{value:KEY}}),/文本|API Key/);
      assert.equal(provider.calls.length,before);
    });
  }finally{await provider.close();}
});

test('会话可以从已发现目录里选任一模型并带上它自己的上下文窗口，手填连接仍只认自己的模型',async()=>{
  const provider=await startProvider();
  try{await providers(async({service,store,save})=>{
    const discovered=await service.discover({version:0,name:'本机夹具',baseUrl:provider.base+'/openai/v1',apiType:'openai-completions',apiKey:KEY});
    const defaults={provider:'',model:'',baseUrl:'',apiType:'openai-completions',apiKeyEnv:''};
    const models=createConversationModels(store,()=>defaults,id=>service.selectable(id));
    // 默认模型用供应商默认窗口
    const first=models.save('assistant','s',{version:0,providerId:discovered.id,providerVersion:discovered.version,model:'alpha-pro',reasoningEffort:''});
    assert.equal(first.settings.contextWindow,64000);assert.equal(first.selectedProviderId,discovered.id);
    // 切到目录里的第二个模型：允许，且上下文窗口跟着换成该模型的窗口
    const second=models.save('assistant','s',{version:first.version,providerId:discovered.id,providerVersion:discovered.version,model:'beta-flash',reasoningEffort:''});
    assert.equal(second.settings.model,'beta-flash');assert.equal(second.settings.contextWindow,200000);
    const third=models.save('assistant','s',{version:second.version,providerId:discovered.id,providerVersion:discovered.version,model:'gamma-x',reasoningEffort:''});
    assert.equal(third.settings.contextWindow,128000);
    // 目录外的模型仍然拒绝，且不改变已落库的选择
    assert.throws(()=>models.save('assistant','s',{version:third.version,providerId:discovered.id,providerVersion:discovered.version,model:'not-in-catalog'}),/只能选择该供应商保存的模型/);
    assert.equal(models.get('assistant','s').settings.model,'gamma-x');
    // 手填连接没有目录，只能选它自己保存的模型
    const manual=save('openai-completions',{contextWindow:32000});
    const pinned=models.save('assistant','manual',{version:0,providerId:manual.id,providerVersion:manual.version,model:'test-model',reasoningEffort:''});
    assert.equal(pinned.settings.contextWindow,32000);
    assert.throws(()=>models.save('assistant','manual',{version:pinned.version,providerId:manual.id,providerVersion:manual.version,model:'other-model'}),/只能选择该供应商保存的模型/);
  });}finally{await provider.close();}
});

test('HTTP：发现接口自动保存、列表声明能力、刷新、会话切第二个模型、删除保护与失败回退',async()=>{
  const provider=await startProvider();
  const dir=await mkdtemp(join(tmpdir(),'apix-discovery-http-')),project=join(dir,'project');await mkdir(project);
  const port=await new Promise(r=>{const s=createNetServer();s.listen(0,'127.0.0.1',()=>{const p=s.address().port;s.close(()=>r(p));});});
  const base=`http://127.0.0.1:${port}`;let child,errors='';
  const request=async(path,body,status=200)=>{const res=await fetch(base+path,body===undefined?{}:{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});const data=await res.json();assert.equal(res.status,status,JSON.stringify(data));return data;};
  const wait=async predicate=>{for(let i=0;i<400;i++){const result=await predicate();if(result)return result;await new Promise(r=>setTimeout(r,50));}throw new Error('fixture timed out: '+errors);};
  const start=async()=>{child=spawn(process.execPath,['server.mjs'],{cwd:resolve('.'),env:{...process.env,PORT:String(port),APIX_DATA_DIR:join(dir,'data'),APIX_MESSAGE_CHANNELS:''},windowsHide:true,stdio:['ignore','ignore','pipe']});child.stderr.on('data',c=>errors+=c);await wait(async()=>{try{return(await fetch(base+'/api/snapshot')).ok;}catch{return false;}});};
  const stop=async()=>{if(child&&child.exitCode===null){child.kill();await new Promise(r=>child.once('exit',r));}};
  try{await start();
    // 新连接：客户端只提交连接信息，不提交任何供应商或模型 ID
    const created=await request('/api/agent-providers/discover',{version:0,name:'本机发现夹具',baseUrl:provider.base+'/openai/v1',apiType:'openai-completions',apiKey:KEY,contextWindow:null});
    assert.equal(created.name,'本机发现夹具');assert.equal(created.model,'alpha-pro');assert.equal(created.version,1);
    assert.deepEqual(created.models,EXPECTED);assert(!JSON.stringify(created).includes(KEY));assert(!('keyRef' in created));
    assert.equal(provider.calls.at(-1).headers.authorization,'Bearer '+KEY);
    // 列表带 models 与能力声明
    const catalog=await request('/api/agent-providers');
    assert.equal(catalog.supportsDiscovery,true);assert.deepEqual(catalog.providers[0].models,EXPECTED);assert(!JSON.stringify(catalog).includes(KEY));
    // 刷新只接受 id 与 version：塞进地址或密钥的请求被拒，且不会用保存的凭据去连别处
    const before=provider.calls.length;
    await request('/api/agent-providers/discover',{id:created.id,version:created.version,baseUrl:provider.base+'/huge/v1'},400);
    await request('/api/agent-providers/discover',{id:created.id,version:created.version,apiKey:'attacker-key'},400);
    assert.equal(provider.calls.length,before);
    // 刷新：目录新增一项，原默认模型仍在所以保留
    provider.setCatalog([...CATALOG,{id:'delta-4',name:'Delta Four',context_length:32000}]);
    const refreshed=await request('/api/agent-providers/discover',{id:created.id,version:created.version});
    assert.equal(refreshed.model,'alpha-pro');assert.equal(refreshed.contextWindow,64000);assert.equal(refreshed.version,created.version+1);
    assert.deepEqual(refreshed.models.map(m=>m.id),['alpha-pro','beta-flash','gamma-x','delta-4']);
    // 发现失败：错误脱敏、不得覆盖旧目录
    const failure=await request('/api/agent-providers/discover',{version:0,name:'坏密钥',baseUrl:provider.base+'/openai/v1',apiType:'openai-completions',apiKey:'wrong-fixture-key'},400);
    assert(!JSON.stringify(failure).includes('wrong-fixture-key'));
    assert.deepEqual((await request('/api/agent-providers')).providers.map(p=>p.id),[created.id]);
    // 单会话选择已发现的第二个模型：落库并带上它自己的上下文窗口
    const projectId=(await request('/api/projects',{name:'发现目录',path:project})).id;
    const session=await request('/api/assistant/sessions',{projectId}),sessionPath='/api/conversation-models/assistant/'+session.id;
    const blank=await request(sessionPath);
    const chosen=await request(sessionPath,{version:blank.version,providerId:refreshed.id,providerVersion:refreshed.version,model:'beta-flash',reasoningEffort:''});
    assert.equal(chosen.settings.model,'beta-flash');assert.equal(chosen.settings.contextWindow,200000);
    assert.equal(chosen.selectedProviderId,refreshed.id);assert(!JSON.stringify(chosen).includes(KEY));
    await request(sessionPath,{version:chosen.version,providerId:refreshed.id,providerVersion:refreshed.version,model:'not-in-catalog'},400);
    // 删除保护：绑定到 ApiX 后不能删除；解绑后才能删
    const agent=(await request('/api/agent-providers')).agents.find(a=>a.id==='apix');
    await request('/api/agent-providers/bind',{agentId:'apix',version:agent.version,providerId:refreshed.id,providerVersion:refreshed.version});
    await request('/api/agent-providers/remove',{id:refreshed.id,version:refreshed.version},400);
    // 绑定状态下仍可刷新，且不动已绑定会话的冻结设置
    const whileBound=await request('/api/agent-providers/discover',{id:refreshed.id,version:refreshed.version});
    assert.equal(whileBound.model,'alpha-pro');assert.equal((await request(sessionPath)).settings.model,'beta-flash');
    await request('/api/manager/settings',{baseUrl:provider.base+'/v1',model:'unbound',apiType:'openai-completions',apiKeyEnv:''});
    const removed=await request('/api/agent-providers/remove',{id:whileBound.id,version:whileBound.version});
    assert.deepEqual(removed.providers,[]);assert.equal(removed.supportsDiscovery,true);
    // 重启后仍然记得会话冻结的设置
    await stop();await start();
    assert.equal((await request(sessionPath)).settings.model,'beta-flash');assert.equal((await request(sessionPath)).settings.contextWindow,200000);
  }finally{await stop();await provider.close();await rm(dir,{recursive:true,force:true,maxRetries:10,retryDelay:100});}
});
