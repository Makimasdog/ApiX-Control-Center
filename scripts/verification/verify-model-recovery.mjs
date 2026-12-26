// 隔离浏览器回归：401 认证提示/单会话覆盖/配置跳转/重试，以及普通断流免确认重试与敏感故障确认保留。
// 新脚本，需在 package.json 登记入口（如 test:ui:model-recovery）。仅使用本机回环替身模型与临时数据目录。
import assert from 'node:assert/strict';
import http from 'node:http';
import {spawn} from 'node:child_process';
import {mkdtemp,mkdir,rm} from 'node:fs/promises';
import {isAbsolute,join,resolve,sep} from 'node:path';
import {pathToFileURL} from 'node:url';
import {tmpdir} from 'node:os';
import {authorizePage,fetch} from '../../test/local-fetch.mjs';
import {listenFixtureHttp,serviceDiagnostics,waitServiceReady,stopService} from '../../test/service-diagnostics.mjs';

const moduleName=process.env.APIX_PLAYWRIGHT_MODULE??'playwright';
const {chromium}=await import(isAbsolute(moduleName)?pathToFileURL(moduleName).href:moduleName);
const upstreamLeak='sk-upstream-secret-leak-98765',upstreamRaw='UPSTREAM_RAW_PRIVATE_DETAIL';
let mode='401',chatCalls=[],toolTurn=0;
const frame=value=>`data: ${JSON.stringify(value)}\n\n`;
const finishContent=text=>JSON.stringify({action:'finish',outcome:'completed',message:text});
const model=http.createServer(async(req,res)=>{
  let raw='';for await(const chunk of req)raw+=chunk;
  const body=JSON.parse(raw||'{}'),prompt=body.messages?.at(-1)?.content??'';
  if(prompt.startsWith('APIX_CONNECTION_TEST')){
    const nonce=(prompt.match(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/)??[])[0];
    res.setHeader('Content-Type','application/json');
    res.end(JSON.stringify({choices:[{finish_reason:'stop',message:{content:JSON.stringify({nonce})}}]}));return;
  }
  chatCalls.push({model:body.model});
  if(mode==='401'||mode==='403'){
    res.writeHead(Number(mode.slice(0,3)),{'Content-Type':'application/json'});
    res.end(JSON.stringify({error:{message:`invalid_api_key ${upstreamLeak} ${upstreamRaw}`,code:'invalid_api_key'}}));return;
  }
  if(mode==='http-500-after-tool'&&toolTurn++===0){
    res.setHeader('Content-Type','text/event-stream');
    res.end(frame({choices:[{index:0,delta:{role:'assistant',content:JSON.stringify({action:'tool',tool:'read_file',args:{path:'README.md'},message:'先读项目入口文档'})},finish_reason:null}]})
      +frame({choices:[{index:0,delta:{},finish_reason:'stop'}]})+'data: [DONE]\n\n');
    return;
  }
  if(mode==='http-500'||mode==='http-500-after-tool'){
    res.writeHead(500,{'Content-Type':'application/json'});res.end(upstreamRaw);return;
  }
  res.setHeader('Content-Type','text/event-stream');
  if(mode==='empty-reply'){
    res.end(frame({choices:[{index:0,delta:{role:'assistant',content:finishContent('')},finish_reason:null}]})
      +frame({choices:[{index:0,delta:{},finish_reason:'stop'}]})+'data: [DONE]\n\n');
    return;
  }
  if(mode==='break-once'){
    mode='break-retry-ok';
    res.end(frame({choices:[{index:0,delta:{role:'assistant',content:'{"action":"finish","outcome":"completed","message":"半截正文'}}]})+'\n');
    return;
  }
  const text=mode==='break-retry-ok'?'断流重试成功':'401修复后重试成功';
  res.end(frame({choices:[{index:0,delta:{role:'assistant',content:finishContent(text)},finish_reason:null}]})
    +frame({choices:[{index:0,delta:{},finish_reason:'stop'}]})+'data: [DONE]\n\n');
});

const dir=await mkdtemp(join(tmpdir(),'apix-model-recovery-')),projectDir=join(dir,'project');
await mkdir(projectDir,{recursive:true});
let child,browser,page;
const probe=http.createServer(),portProbe=await listenFixtureHttp(probe);
await new Promise(r=>probe.close(r));
const origin=`http://127.0.0.1:${portProbe}`;
const request=async(path,body,status=200)=>{
  const response=await fetch(origin+path,body===undefined?{}:{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});
  const data=await response.json();
  assert.equal(response.status,status,`${path}: ${JSON.stringify(data)}`);
  return data;
};
try{
  const modelPort=await listenFixtureHttp(model);
  const env={...process.env,PORT:String(portProbe),APIX_DATA_DIR:join(dir,'data'),APIX_MANAGER_PI_ENTRY:'pi-missing-for-isolated-test'};
  child=spawn(process.execPath,['server.mjs'],{cwd:resolve('.'),env,windowsHide:true,stdio:['ignore','pipe','pipe']});
  const diagnostic=serviceDiagnostics(child,env);
  await waitServiceReady(diagnostic,origin+'/api/manager/providers',{timeoutMs:30000});
  const projectId=(await request('/api/projects',{name:'模型恢复隔离项目',path:projectDir})).id;
  const modelUrl=`http://127.0.0.1:${modelPort}/v1`;
  await request('/api/manager/settings',{baseUrl:modelUrl,model:'global-bad-model',apiType:'openai-completions',apiKeyEnv:''});

  browser=await chromium.launch({headless:true});
  page=await browser.newPage({viewport:{width:1280,height:800}});
  page.setDefaultTimeout(30000);
  const pageErrors=[];page.on('pageerror',error=>pageErrors.push(error.message));
  await page.route('**/*',route=>new URL(route.request().url()).origin===origin?route.continue():route.abort());
  await authorizePage(page,origin);
  await page.goto(origin);
  await page.locator('[data-page-target="assistant"]').first().click();

  // 1. 单会话模型覆盖下发生 401：提示真实模型、认证原因与覆盖说明，且不泄露上游原文或密钥。
  const session=await request('/api/assistant/sessions',{projectId});
  const modelConfig=await request('/api/conversation-models/assistant/'+session.id);
  await request('/api/conversation-models/assistant/'+session.id,{version:modelConfig.version,model:'session-override-401',reasoningEffort:''});
  await page.evaluate(id=>document.dispatchEvent(new CustomEvent('apix:open-assistant',{detail:id})),session.id);
  // 输入框在切换会话期间也可见，等实际覆盖模型就绪后再发送。
  await page.waitForFunction(()=>document.querySelector('#assistant-model input')?.value==='session-override-401');
  await page.locator('#assistant-input').fill('概括一下项目入口文档');
  await page.locator('#assistant-input').press('Enter');
  await page.locator('#assistant-retry-model').waitFor();
  await page.waitForFunction(()=>document.querySelector('#assistant-pending')?.textContent?.includes('session-override-401'));
  const pendingText=await page.locator('#assistant-pending').innerText();
  assert.match(pendingText,/HTTP 401 认证失败/);
  assert.match(pendingText,/session-override-401/);
  assert.match(pendingText,/单会话模型覆盖/);
  // 模型故障只在一处说明：恢复条不再复读同一长句，也不再重复同一组动作按钮。
  assert(await page.locator('#assistant-resume-bar').isHidden());
  assert.equal(await page.locator('#assistant-config-model').innerText(),'配置模型');
  assert.equal(await page.locator('#assistant-retry-model').innerText(),'重试本轮');
  assert.doesNotMatch(await page.locator('body').innerText(),new RegExp(`${upstreamLeak}|${upstreamRaw}`));

  // 配置跳转必须落到设置页供应商分区，而不是路由分区。
  await page.locator('#assistant-config-model').click();
  await page.locator('#settings-panel-providers:not([hidden])').waitFor();
  await page.locator('#settings-tab-providers[aria-selected="true"]').waitFor();
  assert(await page.locator('#page-settings').evaluate(el=>el.classList.contains('active-page')));
  assert.match(await page.locator('[data-provider-status]').innerText(),/本对话单独指定/);
  await page.locator('.provider-center [data-back-chat]').first().click();
  await page.locator('#assistant-retry-model').waitFor();

  // 切回 ApiX 默认模型后重试成功。
  await page.locator('#assistant-use-default-model').click();
  await page.waitForFunction(()=>{
    const text=document.querySelector('#assistant-pending')?.textContent??'';
    return text.includes('global-bad-model')&&!text.includes('单会话模型覆盖');
  });
  mode='ok';chatCalls=[];
  await page.locator('#assistant-retry-model').click();
  await page.locator('#assistant-transcript').getByText('401修复后重试成功').first().waitFor();
  assert(chatCalls.length>=1&&chatCalls.every(call=>call.model==='global-bad-model'),JSON.stringify(chatCalls));

  // 2. 普通断流（SSE 中途结束且无终止帧）：本轮零工具启动，给出“重试本轮”，点击不弹敏感确认、不重复用户消息。
  mode='break-once';chatCalls=[];
  await page.evaluate(()=>{window.__confirmCalls=0;window.confirm=()=>{window.__confirmCalls++;return false;};});
  await page.locator('#assistant-input').fill('你好，再介绍一下你自己');
  await page.locator('#assistant-input').press('Enter');
  await page.locator('#assistant-retry-model').waitFor({timeout:45000});
  assert.match(await page.locator('#assistant-pending').innerText(),/本轮没有执行任何工具/);
  assert(await page.locator('#assistant-resume-bar').isHidden());
  assert(await page.locator('#assistant-config-model').isHidden(),'非配置阻塞不给「配置模型」');
  await page.locator('#assistant-retry-model').click();
  await page.locator('#assistant-transcript').getByText('断流重试成功').first().waitFor();
  assert.equal(await page.evaluate(()=>window.__confirmCalls),0);
  assert.equal(chatCalls.length,2,'断流与重试各调用一次模型');
  const afterStream=await request('/api/assistant/sessions/'+session.id);
  assert.equal(afterStream.status,'completed');
  assert.equal(afterStream.events.filter(e=>e.kind==='answer'&&e.body.content==='断流重试成功').length,1);

  // 3. 零工具副作用的 HTTP 500：文案为纯中文并写出故障模型名，可按事实直接重试且不弹敏感确认。
  mode='http-500';chatCalls=[];
  await page.evaluate(()=>{window.__confirmCalls=0;});
  await page.locator('#assistant-input').fill('继续概括一下项目入口文档');
  await page.locator('#assistant-input').press('Enter');
  await page.locator('#assistant-retry-model').waitFor({timeout:45000});
  const failureText=await page.locator('#assistant-transcript').innerText();
  assert.match(failureText,/HTTP 500/);
  assert.match(failureText,/当前模型 global-bad-model/);
  assert.doesNotMatch(failureText,/transient/);
  assert.match(await page.locator('#assistant-pending').innerText(),/HTTP 500/);
  // 零工具事实成立时才说「本轮没有执行任何工具」，全局模型下没有「改用默认模型」。
  assert.match(await page.locator('#assistant-pending').innerText(),/本轮没有执行任何工具/);
  assert(await page.locator('#assistant-use-default-model').isHidden(),'跟随全局模型时不出现「改用默认模型」');
  assert.equal(await page.evaluate(()=>window.__confirmCalls),0);
  mode='ok';
  await page.locator('#assistant-retry-model').click();
  await page.waitForFunction(()=>document.querySelector('#assistant-status-text')?.textContent==='本轮完成'&&!document.querySelector('#assistant-retry-model')&&document.querySelector('#assistant-form')?.getAttribute('aria-busy')!=='true',undefined,{timeout:45000});
  await page.locator('#assistant-transcript').getByText('401修复后重试成功').last().waitFor({timeout:45000});
  assert.equal(await page.evaluate(()=>window.__confirmCalls),0);

  // 4. 已启动工具后的 HTTP 500：仍走“检查并继续”和 window.confirm 敏感确认，
  //    且提示按事实说「本轮已启动过工具」，不再无条件宣称零工具。
  mode='http-500-after-tool';toolTurn=0;
  await page.locator('#assistant-input').fill('查看项目文件后再总结');
  await page.locator('#assistant-input').press('Enter');
  await page.waitForFunction(()=>{
    const pending=document.querySelector('#assistant-pending')?.textContent??'';
    const bar=document.querySelector('#assistant-resume-bar');
    return pending.includes('HTTP 500')&&Boolean(bar)&&!bar.hidden;
  },undefined,{timeout:45000});
  const toolFailureText=await page.locator('#assistant-pending').innerText();
  assert.match(toolFailureText,/HTTP 500/);
  assert.match(toolFailureText,/本轮已启动过工具/);
  assert.doesNotMatch(toolFailureText,/本轮没有执行任何工具/);
  assert.equal(await page.locator('#assistant-resume').innerText(),'检查并继续');
  await page.evaluate(()=>{window.__confirmCalls=0;});
  await page.locator('#assistant-resume').click();
  await page.waitForFunction(()=>window.__confirmCalls===1);
  assert.equal((await request('/api/assistant/sessions/'+session.id)).status,'attention');
  assert.doesNotMatch(await page.locator('body').innerText(),new RegExp(upstreamRaw));

  // 5. 单会话覆盖下的空回复：归因于模型而不是输入非法，给出「重试本轮」与「改用默认模型」。
  const emptyConfig=await request('/api/conversation-models/assistant/'+session.id);
  await request('/api/conversation-models/assistant/'+session.id,{version:emptyConfig.version,model:'session-override-empty',reasoningEffort:''});
  await page.evaluate(id=>document.dispatchEvent(new CustomEvent('apix:open-assistant',{detail:id})),session.id);
  await page.waitForFunction(()=>document.querySelector('#assistant-model input')?.value==='session-override-empty');
  mode='empty-reply';chatCalls=[];
  await page.locator('#assistant-input').fill('再总结一下项目入口文档');
  await page.locator('#assistant-input').press('Enter');
  await page.waitForFunction(()=>document.querySelector('#assistant-pending')?.textContent?.includes('模型没有返回有效回复'),undefined,{timeout:45000});
  const emptyPending=await page.locator('#assistant-pending').innerText();
  assert.match(emptyPending,/模型没有返回有效回复/);
  assert.match(await page.locator('#assistant-transcript').innerText(),/模型返回了空内容/);
  assert.match(emptyPending,/session-override-empty/);
  assert.match(emptyPending,/单会话模型覆盖/);
  assert.match(emptyPending,/本轮没有执行任何工具/);
  assert.equal(await page.locator('#assistant-retry-model').innerText(),'重试本轮');
  assert.equal(await page.locator('#assistant-use-default-model').innerText(),'改用默认模型');
  assert(await page.locator('#assistant-config-model').isHidden(),'空回复不是配置阻塞');
  assert(await page.locator('#assistant-resume-bar').isHidden());
  assert.doesNotMatch(await page.locator('body').innerText(),/10000 字符/);
  mode='ok';
  await page.locator('#assistant-retry-model').click();
  await page.waitForFunction(()=>document.querySelector('#assistant-status-text')?.textContent==='本轮完成'&&!document.querySelector('#assistant-retry-model')&&document.querySelector('#assistant-form')?.getAttribute('aria-busy')!=='true',undefined,{timeout:45000});
  await page.locator('#assistant-transcript').getByText('401修复后重试成功').last().waitFor({timeout:45000});

  // 6. 单会话覆盖下已启动工具的 HTTP 500：仍能「检查并继续」，同时给出非 401 的「改用默认模型」。
  mode='http-500-after-tool';toolTurn=0;
  await page.locator('#assistant-input').fill('列出项目文件后再总结入口');
  await page.locator('#assistant-input').press('Enter');
  await page.waitForFunction(()=>{
    const pending=document.querySelector('#assistant-pending')?.textContent??'';
    const bar=document.querySelector('#assistant-resume-bar');
    return pending.includes('HTTP 500')&&pending.includes('session-override-empty')&&Boolean(bar)&&!bar.hidden;
  },undefined,{timeout:45000});
  const overridePending=await page.locator('#assistant-pending').innerText();
  assert.match(overridePending,/本轮已启动过工具/);
  assert.match(overridePending,/单会话模型覆盖/);
  assert.equal(await page.locator('#assistant-use-default-model').innerText(),'改用默认模型');
  assert.equal(await page.locator('#assistant-resume').innerText(),'检查并继续');
  assert(await page.locator('#assistant-retry-model').isHidden(),'已启动工具后不给免确认的「重试本轮」');
  await page.evaluate(()=>{window.__confirmCalls=0;});
  await page.locator('#assistant-resume').click();
  await page.waitForFunction(()=>window.__confirmCalls===1);
  assert.equal((await request('/api/assistant/sessions/'+session.id)).status,'attention');
  // 覆盖态下切回默认模型：后端确认不再跟随单会话覆盖，界面按当前全局模型重述同一处提示。
  await page.locator('#assistant-use-default-model').click();
  let switched=null;
  for(let attempt=0;attempt<40;attempt++){
    switched=await request('/api/assistant/sessions/'+session.id);
    if(switched.modelConfigurationDetail?.followsManager===true)break;
    await new Promise(r=>setTimeout(r,250));
  }
  assert.equal(switched.modelConfigurationDetail?.followsManager,true,'切回默认模型后不再跟随单会话覆盖');
  await page.waitForFunction(()=>{
    const text=document.querySelector('#assistant-pending')?.textContent??'';
    return text.includes('global-bad-model')&&!text.includes('单会话模型覆盖');
  },undefined,{timeout:20000});
  assert.doesNotMatch(await page.locator('body').innerText(),new RegExp(upstreamRaw));
  assert.deepEqual(pageErrors,[]);
  console.log('PASS 401原因/实际模型/单会话覆盖提示/供应商配置跳转/覆盖切回重试、零副作用断流与500免确认直接重试、500纯中文含模型名、已启动工具后保留敏感确认与事实文案、空回复归因与覆盖下改用默认模型、已启动工具覆盖500仍可检查并继续、无密钥与原始错误泄露');
}catch(error){
  if(page){
    console.error('PENDING>>',await page.locator('#assistant-pending').innerText().catch(()=>'<none>'));
    console.error('BAR_HIDDEN>>',await page.locator('#assistant-resume-bar').evaluate(el=>el.hidden).catch(()=>'?'));
    console.error('TRANSCRIPT>>',(await page.locator('#assistant-transcript').innerText().catch(()=>''))?.slice(-800));
  }
  throw error;
}finally{
  await browser?.close();
  if(child){await stopService(child);}
  model.closeAllConnections();await new Promise(r=>model.close(r));
  assert(resolve(dir).startsWith(resolve(tmpdir())+sep));
  await rm(dir,{recursive:true,force:true,maxRetries:10,retryDelay:100});
}
