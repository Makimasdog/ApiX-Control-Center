import {fetch} from './local-fetch.mjs';
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {createConversationModels,modelCatalog,supportedEfforts,reasoningParameters} from '../dist/src/models/conversation-models.js';
import {inferModel} from '../dist/src/models/model-backend.js';
import {createApiXAgent} from '../dist/src/coordination/apix-agent.js';
import {taskEventList} from '../dist/web/task-events.js';
import {spawn} from 'node:child_process';
import {mkdtemp,mkdir,rm,readFile} from 'node:fs/promises';
import {join,resolve,sep} from 'node:path';
import {tmpdir} from 'node:os';
import {createServer} from 'node:net';
import {startModelFixture} from './fake-model-http.mjs';
import http from 'node:http';
import https from 'node:https';
import {syncBuiltinESMExports} from 'node:module';
const defaults={provider:'apix-custom',model:'deepseek-flash',baseUrl:'https://api.deepseek.com/v1',apiType:'openai-completions',apiKeyEnv:'DEEPSEEK_API_KEY'};

test('selected application configuration follows ApiX provider changes while explicit conversation choices stay frozen',()=>{
 const db=new DatabaseSync(':memory:'),store={db,row:(q,...p)=>db.prepare(q).get(...p),rows:(q,...p)=>db.prepare(q).all(...p),now:()=>new Date().toISOString()};let current={...defaults};
 try{const models=createConversationModels(store,()=>current);models.initialize('assistant','linked');models.initialize('assistant','custom');const v=models.get('assistant','custom').version;models.save('assistant','custom',{version:v,model:'deepseek-v4-pro',reasoningEffort:''});
 const global=models.save('assistant','linked',{version:models.get('assistant','linked').version,useGlobal:true});assert.equal(global.followsManager,true);current={...defaults,model:'new-manager-model',baseUrl:'https://new.example.invalid/v1'};
 assert.equal(models.get('assistant','linked').settings.model,'new-manager-model');assert.equal(models.get('assistant','custom').settings.model,'deepseek-v4-pro');}finally{db.close();}
});
test('default windows follow the application and reset when a different model is selected',()=>{
 const db=new DatabaseSync(':memory:'),store={db,row:(q,...p)=>db.prepare(q).get(...p),now:()=>new Date().toISOString()};let current={...defaults,contextWindow:64000};
 try{const models=createConversationModels(store,()=>current);models.initialize('assistant','a');current={...current,contextWindow:128000};assert.equal(models.get('assistant','a').settings.contextWindow,128000);const changed=models.save('assistant','a',{version:2,model:'deepseek-v4-pro',reasoningEffort:''});assert.equal(changed.settings.contextWindow,null);assert.equal(models.save('assistant','a',{version:3,useGlobal:true}).settings.contextWindow,128000);}finally{db.close();}
});
test('conversation models isolate sessions, freeze provider settings, survive reopen and reject stale updates',()=>{
 const db=new DatabaseSync(':memory:');const deps={db,row:(q,...p)=>db.prepare(q).get(...p),rows:(q,...p)=>db.prepare(q).all(...p),now:()=>new Date().toISOString()};let current={...defaults};let models=createConversationModels(deps,()=>current);
 try{models.initialize('assistant','a');models.initialize('assistant','b');models.initialize('coordination','a');
 const a=models.save('assistant','a',{version:1,model:'deepseek-v4-pro',reasoningEffort:'max'});assert.equal(a.settings.reasoningEffort,'max');assert.equal(models.get('assistant','b').settings.model,'deepseek-flash');assert.equal(models.get('coordination','a').settings.model,'deepseek-flash');
 assert.throws(()=>models.save('assistant','a',{version:1,model:'deepseek-flash'}),/已变化/);assert.throws(()=>models.save('assistant','a',{version:2,model:'unknown',reasoningEffort:'max'}),/不支持/);
 current={...defaults,baseUrl:'http://localhost:9000',model:'other'};models=createConversationModels(deps,()=>current);assert.equal(models.get('assistant','a').settings.baseUrl,defaults.baseUrl);assert.equal(models.get('assistant','a').settings.model,'deepseek-v4-pro');assert.equal(models.get('assistant','new').settings.model,'other');
 const v=models.get('assistant','a').version;assert.throws(()=>models.save('assistant','a',{version:v,model:'-invalid'}),/无效/);assert.equal(models.get('assistant','a').version,v);
 const adopted=models.save('assistant','a',{version:v,useGlobal:true});assert.equal(adopted.settings.baseUrl,current.baseUrl);assert.equal(adopted.settings.model,current.model);assert.equal(models.get('assistant','b').settings.baseUrl,current.baseUrl);assert.throws(()=>models.save('assistant','a',{version:v,useGlobal:true}),/已变化/);
 }finally{db.close();}
});
const providerProfile=(extra={})=>({id:'p1',version:3,name:'备用线路',model:'provider-model',baseUrl:'https://gw.example.invalid/v1',apiType:'openai-completions',authHeader:'default',contextWindow:64000,keyRef:'APIX_MANAGER_KEY_11111111111111111111111111111111',...extra});
test('a conversation selects a saved provider by reference only, records its identity and never follows global afterwards',()=>{
 const db=new DatabaseSync(':memory:'),store={db,row:(q,...p)=>db.prepare(q).get(...p),rows:(q,...p)=>db.prepare(q).all(...p),now:()=>new Date().toISOString()};
 const blank={provider:'',model:'',baseUrl:'',apiType:'openai-completions',apiKeyEnv:''};let current={...blank},available=providerProfile();
 const profiles=id=>{if(!available||available.id!==id)throw new Error('供应商不存在，请刷新');if(available.apiType==='codex-login')throw new Error('供应商协议或认证方式与 apix 不兼容');return available;};
 try{const models=createConversationModels(store,()=>current,profiles);
 // 空白未初始化会话：还没有全局模型，也没有本会话记录
 const empty=models.get('assistant','a');assert.equal(empty.version,0);assert.equal(empty.followsManager,true);assert.equal(empty.selectedProviderId,null);
 const chosen=models.save('assistant','a',{version:0,providerId:'p1',providerVersion:3,model:'provider-model',reasoningEffort:''});
 // 版本 0 落成 1 会被 get() 当成“跟随全局”而读回空配置，所以显式选择必须落在 2 以上
 assert.equal(chosen.version,2);assert.equal(chosen.followsManager,false);assert.equal(chosen.selectedProviderId,'p1');assert.equal(chosen.selectedProviderVersion,3);
 assert.deepEqual(chosen.settings,{provider:'apix-custom',model:'provider-model',baseUrl:'https://gw.example.invalid/v1',apiType:'openai-completions',apiKeyEnv:'APIX_MANAGER_KEY_11111111111111111111111111111111',contextWindow:64000,reasoningEffort:''});
 // 客户端不能覆盖服务地址、协议、上下文窗口或凭据，只能给供应商引用和它的模型
 assert.throws(()=>models.save('assistant','a',{version:2,providerId:'p1',providerVersion:3,model:'provider-model',baseUrl:'https://elsewhere.invalid/v1'}),/只能使用服务端保存的供应商配置/);
 assert.throws(()=>models.save('assistant','a',{version:2,providerId:'p1',providerVersion:3,model:'provider-model',apiKeyEnv:'APIX_MANAGER_KEY_FAKE'}),/只能使用服务端保存的供应商配置/);
 assert.throws(()=>models.save('assistant','a',{version:2,providerId:'p1',providerVersion:3,model:'provider-model',contextWindow:128000}),/只能使用服务端保存的供应商配置/);
 assert.throws(()=>models.save('assistant','a',{version:2,providerId:'p1',providerVersion:2,model:'provider-model'}),/供应商配置已变化/);
 assert.throws(()=>models.save('assistant','a',{version:2,providerId:'p1',providerVersion:3,model:'other-model'}),/只能选择该供应商保存的模型/);
 assert.throws(()=>models.save('assistant','a',{version:2,providerId:'missing',providerVersion:3,model:'provider-model'}),/供应商不存在/);
 assert.throws(()=>models.save('assistant','a',{version:2,providerId:'p1',providerVersion:3,model:'provider-model',reasoningEffort:'high'}),/不支持/);
 assert.throws(()=>models.save('coordination','a',{version:0,providerId:'p1',providerVersion:3,model:'provider-model'}),/只有助手会话/);
 assert.throws(()=>createConversationModels(store,()=>current).save('assistant','a',{version:2,providerId:'p1',providerVersion:3,model:'provider-model'}),/没有可选的供应商配置来源/);
 assert.equal(models.get('assistant','a').version,2);assert.equal(models.get('assistant','a').selectedProviderId,'p1');
 // 全局配置随后就绪：已选供应商的会话保持冻结，其他会话照旧跟随全局
 current={...defaults};
 const kept=models.get('assistant','a');assert.equal(kept.settings.model,'provider-model');assert.equal(kept.settings.baseUrl,'https://gw.example.invalid/v1');assert.equal(kept.selectedProviderId,'p1');assert.equal(kept.followsManager,false);
 const following=models.get('assistant','b');assert.equal(following.followsManager,true);assert.equal(following.settings.model,'deepseek-flash');assert.equal(following.selectedProviderId,null);
 // 已被初始化并跟随全局的会话（版本 1）同样可以直接切到保存的供应商
 const switched=models.save('assistant','b',{version:1,providerId:'p1',providerVersion:3,model:'provider-model'});
 assert.equal(switched.version,2);assert.equal(switched.followsManager,false);assert.equal(switched.selectedProviderId,'p1');assert.equal(models.get('assistant','a').settings.model,'provider-model');
 // 改用不兼容的供应商配置：服务端判定后拒绝，原选择保持不变
 available=providerProfile({id:'p2',model:'incompatible-model',apiType:'codex-login'});
 assert.throws(()=>models.save('assistant','a',{version:2,providerId:'p2',providerVersion:3,model:'incompatible-model'}),/供应商不存在|不兼容/);
 assert.equal(models.get('assistant','a').settings.model,'provider-model');
 // 恢复跟进全局配置会清掉供应商身份，手动输入模型也不保留身份
 const restored=models.save('assistant','a',{version:2,useGlobal:true});
 assert.equal(restored.followsManager,true);assert.equal(restored.selectedProviderId,null);assert.equal(restored.settings.model,'deepseek-flash');
 const manual=models.save('assistant','a',{version:restored.version,model:'deepseek-v4-pro',reasoningEffort:'max'});
 assert.equal(manual.selectedProviderId,null);assert.equal(manual.settings.reasoningEffort,'max');
 }finally{db.close();}
});
test('only documented provider capabilities are offered, and no reasoning parameter is sent by default',()=>{
 assert(modelCatalog({...defaults,baseUrl:'https://api.deepseek.com'}).models.some(m=>m.id==='deepseek-v4-pro'));
 assert.deepEqual(supportedEfforts(defaults),['none','low','high','max']);assert.deepEqual(supportedEfforts({...defaults,baseUrl:'http://localhost:9000'}),[]);assert.deepEqual(supportedEfforts({...defaults,model:'unknown'}),[]);
 assert.deepEqual(reasoningParameters(defaults),{});assert.deepEqual(reasoningParameters({...defaults,reasoningEffort:'none'}),{thinking:{type:'disabled'}});
 assert.deepEqual(reasoningParameters({...defaults,reasoningEffort:'high'}),{thinking:{type:'enabled'},reasoning_effort:'high'});
 assert.deepEqual(reasoningParameters({...defaults,apiType:'openai-responses',reasoningEffort:'max'}),{reasoning:{effort:'max'}});
 assert.deepEqual(reasoningParameters({...defaults,apiType:'anthropic-messages',reasoningEffort:'low'}),{thinking:{type:'enabled'},output_config:{effort:'low'}});
 assert.throws(()=>reasoningParameters({...defaults,reasoningEffort:'medium'}),/不支持/);
});
test('actual HTTP request body contains selected model and protocol-specific effort without a paid model call',async()=>{
 const previous=https.request,secret=process.env.APIX_EFFORT_FIXTURE;process.env.APIX_EFFORT_FIXTURE='fixture';const calls=[];
 const server=http.createServer(async(req,res)=>{let raw='';for await(const chunk of req)raw+=chunk;const body=JSON.parse(raw);calls.push({...body,fixtureHeaders:req.headers});res.end(JSON.stringify(body.input?{status:'completed',output:[{type:'message',role:'assistant',content:[{type:'output_text',text:'ok'}]}]}:body.max_tokens?{stop_reason:'end_turn',content:[{type:'text',text:'ok'}]}:{choices:[{finish_reason:'stop',message:{content:'ok'}}]}));});
 await new Promise(r=>server.listen(0,'127.0.0.1',r));
 // Map only this documented provider's transport to loopback; retain capability validation.
 https.request=(url,options,callback)=>{assert.equal(url.hostname,'api.deepseek.com');return http.request(`http://127.0.0.1:${server.address().port}${url.pathname}`,options,callback);};syncBuiltinESMExports();
 try{for(const apiType of ['openai-completions','openai-responses','anthropic-messages'])assert.equal(await inferModel({...defaults,model:'deepseek-v4-pro',apiKeyEnv:'APIX_EFFORT_FIXTURE',apiType,reasoningEffort:'max'},'fixture'),'ok');assert(calls.every(c=>c.model==='deepseek-v4-pro'));assert.equal(calls[0].fixtureHeaders.authorization,'Bearer fixture');assert.equal(calls[2].fixtureHeaders['x-api-key'],'fixture');assert.equal(calls[0].reasoning_effort,'max');assert.equal(calls[1].reasoning.effort,'max');assert.equal(calls[2].output_config.effort,'max');}
 finally{https.request=previous;syncBuiltinESMExports();server.closeAllConnections();await new Promise(r=>server.close(r));if(secret===undefined)delete process.env.APIX_EFFORT_FIXTURE;else process.env.APIX_EFFORT_FIXTURE=secret;}
});
test('event viewer filters by type and content and keeps the complete long log escaped',()=>{
 const events=[{kind:'stderr',created_at:'2026-10-17T12:00:00Z',payload:{text:'<script>unsafe</script>'+('长日志'.repeat(1000))}},{kind:'tool_result',created_at:'2026-10-17T12:00:01Z',payload:{text:'unique query'}}];
 const all=taskEventList(events);assert(!all.includes('<script>'));assert(all.includes('&lt;script&gt;'));assert(all.includes('长日志'.repeat(1000)));assert(all.includes('<details'));
 assert.match(taskEventList(events,'tool_result','unique'),/显示 1 \/ 2/);assert(!taskEventList(events,'tool_result','unique').includes('长日志'));assert.match(taskEventList(events,'stderr','missing'),/没有符合条件/);
});
test('HTTP conversations route their own models, reject active changes, persist across restart and guard missing sessions',async()=>{
 const dir=await mkdtemp(join(tmpdir(),'apix-chat-model-'));const project=join(dir,'project');await mkdir(project);const model=await startModelFixture();
 const port=await new Promise(r=>{const s=createServer();s.listen(0,'127.0.0.1',()=>{const p=s.address().port;s.close(()=>r(p));});});const base=`http://127.0.0.1:${port}`;let child,errors='';
 const request=async(path,body,status=200)=>{const res=await fetch(base+path,body===undefined?{}:{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});const data=await res.json();assert.equal(res.status,status,JSON.stringify(data));return data;};
 const wait=async predicate=>{for(let i=0;i<200;i++){const result=await predicate();if(result)return result;await new Promise(r=>setTimeout(r,50));}throw new Error('fixture timed out: '+errors);};
 const start=async()=>{child=spawn(process.execPath,['server.mjs'],{cwd:resolve('.'),env:{...process.env,PORT:String(port),APIX_DATA_DIR:join(dir,'data')},windowsHide:true,stdio:['ignore','ignore','pipe']});child.stderr.on('data',c=>errors+=c);await wait(async()=>{try{return(await fetch(base+'/api/snapshot')).ok;}catch{return false;}});};
 const stop=async()=>{if(child&&child.exitCode===null){child.kill();await new Promise(r=>child.once('exit',r));}};
 try{await start();const projectId=(await request('/api/projects',{name:'独立模型',path:project})).id;
 // 空白会话：应用里还没有任何全局模型配置，本会话也没有落库记录
 const blank=await request('/api/assistant/sessions',{projectId}),blankPath='/api/conversation-models/assistant/'+blank.id;
 let blankConfig=await request(blankPath);
 assert.equal(blankConfig.version,0);assert.equal(blankConfig.supportsProviderSelection,true);assert.equal(blankConfig.selectedProviderId,null);assert.equal(blankConfig.followsManager,true);
 // 服务端已保存但未绑定给 ApiX 的供应商，空白会话可以直接选它
 const provider=await request('/api/agent-providers',{version:0,name:'备用线路',model:'provider-model',baseUrl:model.baseUrl+'/alt',apiType:'openai-completions',apiKey:'fixture-provider-secret'});
 assert(!JSON.stringify(provider).includes('fixture-provider-secret'));
 blankConfig=await request(blankPath,{version:0,providerId:provider.id,providerVersion:provider.version,model:'provider-model',reasoningEffort:''});
 assert(blankConfig.version>1);assert.equal(blankConfig.followsManager,false);assert.equal(blankConfig.selectedProviderId,provider.id);
 assert.equal(blankConfig.settings.model,'provider-model');assert.equal(blankConfig.settings.baseUrl,model.baseUrl+'/alt');
 assert(!JSON.stringify(blankConfig).includes('fixture-provider-secret'));assert.match(blankConfig.settings.apiKeyEnv,/^APIX_MANAGER_KEY_[A-F0-9]{32}$/);
 await request(blankPath,{version:blankConfig.version,providerId:provider.id,providerVersion:provider.version+1,model:'provider-model'},400);
 await request(blankPath,{version:blankConfig.version,providerId:provider.id,providerVersion:provider.version,model:'provider-model',baseUrl:'https://elsewhere.invalid/v1'},400);
 await request(blankPath,{version:blankConfig.version,providerId:provider.id,providerVersion:provider.version,model:'provider-model',apiKeyEnv:'APIX_MANAGER_KEY_FAKE'},400);
 await request(blankPath,{version:blankConfig.version,providerId:provider.id,providerVersion:provider.version,model:'not-the-saved-model'},400);
 await request(blankPath,{version:blankConfig.version,providerId:'missing-provider',providerVersion:1,model:'provider-model'},400);
 assert.equal((await request(blankPath)).settings.model,'provider-model');
 await request('/api/manager/settings',{baseUrl:model.baseUrl,model:'qwen3.8-27b',apiType:'openai-completions',apiKeyEnv:''});
 const a=await request('/api/assistant/sessions',{projectId}),b=await request('/api/assistant/sessions',{projectId}),c=await request('/api/coordination/sessions',{projectId,goal:'解释项目'});
 const path='/api/conversation-models/assistant/'+a.id;let config=await request(path);config=await request(path,{version:config.version,model:'selected-model',reasoningEffort:''});
 await request(path,{version:1,model:'stale'},400);await request(path,{version:config.version,model:'invalid-effort',reasoningEffort:'high'},400);assert.equal((await request('/api/conversation-models/assistant/'+b.id)).settings.model,'qwen3.8-27b');
 await request('/api/assistant/sessions/'+a.id+'/messages',{content:'解释如何工作'});await wait(async()=>(await request('/api/assistant/sessions/'+a.id)).status==='completed');assert.equal(model.calls.at(-1).body.model,'selected-model');
 await request('/api/conversation-models/coordination/'+c.id,{version:1,model:'coord-model'});await request('/api/coordination/sessions/'+c.id+'/messages',{revision:c.revision,content:'解释如何工作'});assert.equal(model.calls.at(-1).body.model,'coord-model');
 await request('/api/manager/settings',{baseUrl:model.baseUrl,model:'new-default',apiType:'openai-completions',apiKeyEnv:''});await stop();await start();assert.equal((await request(path)).settings.model,'selected-model');assert.equal((await request('/api/conversation-models/assistant/'+b.id)).settings.model,'new-default');
 // 选中的供应商在重启后仍是本会话的冻结配置，其他会话继续跟随全局
 assert.equal((await request(blankPath)).settings.model,'provider-model');assert.equal((await request(blankPath)).settings.baseUrl,model.baseUrl+'/alt');assert.equal((await request(blankPath)).selectedProviderId,provider.id);
 await request('/api/assistant/sessions/'+blank.id+'/messages',{content:'解释如何工作'});await wait(async()=>(await request('/api/assistant/sessions/'+blank.id)).status==='completed');
 assert.equal(model.calls.at(-1).body.model,'provider-model');assert(model.calls.at(-1).url.includes('/alt/'));assert.equal(model.calls.at(-1).headers.authorization,'Bearer fixture-provider-secret');
 // 恢复全局配置会清掉供应商身份，回到应用默认模型
 const restored=await request(blankPath,{version:(await request(blankPath)).version,useGlobal:true});
 assert.equal(restored.followsManager,true);assert.equal(restored.selectedProviderId,null);assert.equal(restored.settings.model,'new-default');
 await request('/api/assistant/sessions/'+a.id+'/messages',{content:'fixture-http-hold'});await wait(async()=>model.calls.at(-1).body.messages?.at(-1)?.content.includes('fixture-http-hold'));await request(path,{version:config.version,model:'blocked'},400);await request('/api/assistant/sessions/'+a.id+'/stop',{});
 await request('/api/conversation-models/assistant/missing',undefined,400);await request('/api/conversation-models/coordination/'+a.id,undefined,400);
 }finally{await stop();await model.close();assert(resolve(dir).startsWith(resolve(tmpdir())+sep));await rm(dir,{recursive:true,force:true,maxRetries:10,retryDelay:100});}
});

test('provider center is the only model configuration form',async()=>{
 const source=await readFile('web/coordinator.ts','utf8'),settings=await readFile('web/application-settings.ts','utf8');assert.equal(source.split('id="coord-model"').length-1,0);assert.equal(settings.split('id="coord-model"').length-1,0);
 assert(settings.includes('providerCenter'));assert.equal(source.split('id="coord-conversation-model"').length-1,1);
});

test('employee supervision carries the conversation identity to its inference backend',async()=>{
 let received;const agent=createApiXAgent({infer:async(_prompt,_delta,context)=>{received=context;return JSON.stringify({action:'observe',focus:'verification'});}});
 const context={sessionId:'selected-chat',projectId:'p',purpose:'discussion'};
 const result=await agent.guide({goal:'check',scope:'scope',constraints:'keep',deliverable:'report',acceptance:'evidence'},'task',{summary:'working',blocked:false},context);
 assert.equal(result.mode,'api');assert.equal(received,context);
});
