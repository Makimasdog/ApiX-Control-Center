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
let mode='401',chatCalls=[];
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
  if(mode==='http-500'){
    res.writeHead(500,{'Content-Type':'application/json'});res.end(upstreamRaw);return;
  }
  res.setHeader('Content-Type','text/event-stream');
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
  assert.match(await page.locator('#assistant-resume-status').innerText(),/HTTP 401 认证失败/);
  assert.equal(await page.locator('#assistant-resume').innerText(),'配置模型');
  assert.doesNotMatch(await page.locator('body').innerText(),new RegExp(`${upstreamLeak}|${upstreamRaw}`));

  // 配置跳转必须落到设置页供应商分区，而不是路由分区。
  await page.locator('#assistant-resume').click();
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

  // 2. 普通断流（SSE 中途结束且无终止帧）：给出直接重试按钮，点击不弹敏感确认、不重复用户消息。
  mode='break-once';chatCalls=[];
  await page.evaluate(()=>{window.__confirmCalls=0;window.confirm=()=>{window.__confirmCalls++;return false;};});
  await page.locator('#assistant-input').fill('你好，再介绍一下你自己');
  await page.locator('#assistant-input').press('Enter');
  await page.waitForFunction(()=>document.querySelector('#assistant-resume')?.textContent==='直接重试本轮');
  assert.match(await page.locator('#assistant-resume-status').innerText(),/未执行工具/);
  await page.locator('#assistant-resume').click();
  await page.locator('#assistant-transcript').getByText('断流重试成功').first().waitFor();
  assert.equal(await page.evaluate(()=>window.__confirmCalls),0);
  assert.equal(chatCalls.length,2,'断流与重试各调用一次模型');
  const afterStream=await request('/api/assistant/sessions/'+session.id);
  assert.equal(afterStream.status,'completed');
  assert.equal(afterStream.events.filter(e=>e.kind==='answer'&&e.body.content==='断流重试成功').length,1);

  // 3. 非断流类模型故障（HTTP 500）：仍走“检查并继续”和 window.confirm 敏感确认。
  mode='http-500';
  await page.locator('#assistant-input').fill('继续概括一下项目入口文档');
  await page.locator('#assistant-input').press('Enter');
  await page.waitForFunction(()=>document.querySelector('#assistant-resume')?.textContent==='检查并继续',undefined,{timeout:45000});
  await page.evaluate(()=>{window.__confirmCalls=0;});
  await page.locator('#assistant-resume').click();
  await page.waitForFunction(()=>window.__confirmCalls===1);
  assert.equal((await request('/api/assistant/sessions/'+session.id)).status,'attention');
  assert.doesNotMatch(await page.locator('body').innerText(),new RegExp(upstreamRaw));
  assert.deepEqual(pageErrors,[]);
  console.log('PASS 401原因/实际模型/单会话覆盖提示/供应商配置跳转/覆盖切回重试、普通断流免确认直接重试、HTTP 500 保留敏感确认、无密钥与原始错误泄露');
}catch(error){
  if(page)console.error((await page.locator('body').innerText().catch(()=>''))?.slice(-1500));
  throw error;
}finally{
  await browser?.close();
  if(child){await stopService(child);}
  model.closeAllConnections();await new Promise(r=>model.close(r));
  assert(resolve(dir).startsWith(resolve(tmpdir())+sep));
  await rm(dir,{recursive:true,force:true,maxRetries:10,retryDelay:100});
}
