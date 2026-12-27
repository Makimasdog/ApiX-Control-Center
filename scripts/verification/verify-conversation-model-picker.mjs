import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {chromium} from 'playwright';
import {startDeliveryFixture,verifyInitialProbe} from '../../test/delivery-fixture.mjs';
import {listenFixtureHttp} from '../../test/service-diagnostics.mjs';

const data=['free-model','u2-flash','gpt-astra','auto-router','alpha','beta'].map((name,i)=>({id:'group/'+name,name,context_length:64000+i*1000}));
const calls=[],turns=[],errors=[],gate=Promise.withResolvers();
const provider=createServer(async(req,res)=>{
  calls.push(req.url);
  if(req.headers.authorization!=='Bearer fixture-picker'){res.writeHead(401).end();return;}
  res.setHeader('Content-Type','application/json');
  if(req.url==='/v1/models'){res.end(JSON.stringify({data}));return;}
  if(req.url!=='/v1/chat/completions'){res.writeHead(404).end();return;}
  let raw='';for await(const chunk of req)raw+=chunk;
  const body=JSON.parse(raw),prompt=body.messages.at(-1).content;
  if(prompt.startsWith('APIX_CONNECTION_TEST')){
    calls.pop();const nonce=prompt.match(/[0-9a-f-]{36}/)?.[0];
    res.end(JSON.stringify({choices:[{finish_reason:'stop',message:{content:JSON.stringify({nonce})}}]}));return;
  }
  turns.push(body.model);await gate.promise;
  res.end(JSON.stringify({choices:[{finish_reason:'stop',message:{content:JSON.stringify({action:'finish',outcome:'completed',message:'已完成解释。'})}}]}));
});
const h=await startDeliveryFixture({startupMs:30000,serverEnv:{APIX_MESSAGE_CHANNELS:''}});
let browser;
try{
  await verifyInitialProbe(h);
  const baseUrl='http://127.0.0.1:'+await listenFixtureHttp(provider)+'/v1';
  const endpoint='/api/agent-providers',model=data[0].id;
  const saved=await h.request(endpoint,{name:'magpi',version:0,apiKey:'fixture-picker',model,baseUrl,apiType:'openai-completions'});
  await h.request(endpoint,{name:'other',version:0,model,baseUrl:baseUrl+'/other',apiType:'openai-completions'});
  const bind=async p=>h.request(endpoint+'/bind',{agentId:'apix',version:(await h.request(endpoint)).agents.find(a=>a.id==='apix').version,providerId:p.id,providerVersion:p.version});
  await bind(saved);
  const create=()=>h.request('/api/assistant/sessions',{projectId:h.projectId});
  const a=await create(),b=await create(),path='/api/conversation-models/assistant/';
  browser=await chromium.launch({args:['--no-proxy-server']});
  const page=await browser.newPage({viewport:{width:1440,height:960}});page.setDefaultTimeout(6000);
  page.on('pageerror',e=>errors.push(e.message));await h.authorize(page);
  await page.addInitScript(({project,id})=>{localStorage.setItem('apix.selectedProject',project);localStorage.setItem('apix.assistant.'+project,id);},{project:h.projectId,id:a.id});
  await page.goto(h.origin);await page.locator('[data-page-target="assistant"]').first().click();
  const trigger=page.locator('#assistant-model input[aria-label="本对话模型"]'),draft=page.locator('#assistant-input');
  const options=page.locator(`[data-model-provider="${saved.id}"]`);
  const waitModel=value=>page.waitForFunction(v=>document.querySelector('#assistant-model input')?.value===v,value);
  await waitModel(model);await draft.fill('解释一下什么是缓存');await trigger.click();
  await page.locator('.model-directory small').filter({hasText:'按 Enter 保存'}).waitFor();
  await options.nth(5).waitFor();assert.equal(await options.count(),6);
  assert.equal(await page.locator('[data-model-provider]').count(),7);
  await page.getByLabel('搜索模型或供应商').fill('astra');assert.equal(await options.count(),1);
  const saving=Promise.withResolvers();
  await page.route(h.origin+path+a.id,async route=>{await saving.promise;await route.continue();},{times:1});
  const savedResponse=page.waitForResponse(r=>r.url()===h.origin+path+a.id&&r.request().method()==='POST');
  const switchTo=id=>page.evaluate(id=>document.dispatchEvent(new CustomEvent('apix:open-assistant',{detail:id})),id);
  await options.first().click();await draft.press('Enter');
  await page.locator('#assistant-model [role=status]').filter({hasText:'稍后发送'}).waitFor();
  await switchTo(b.id);await waitModel(model);assert.equal(await draft.inputValue(),'');
  saving.resolve();assert((await savedResponse).ok());assert.equal(await trigger.inputValue(),model);
  await switchTo(a.id);await waitModel(data[2].id);
  assert.equal(await draft.inputValue(),'解释一下什么是缓存');
  const selected=await h.request(path+a.id);assert.equal(selected.settings.contextWindow,66000);assert.equal(selected.selectedProviderId,saved.id);
  assert.equal((await h.request(path+b.id)).settings.model,model);
  assert.equal((await h.request(endpoint)).providers[0].models.length,1);
  assert.deepEqual(calls,['/v1/models']);
  const refreshed=await h.request(endpoint+'/discover',{id:saved.id,version:saved.version});await bind(refreshed);
  await trigger.click();await page.locator('.model-directory [data-use-global-model]').click();await waitModel(model);
  await page.setViewportSize({width:390,height:820});await trigger.click();await options.nth(5).waitFor();
  const box=await page.locator('.model-directory').boundingBox();assert(box.x>=0&&box.x+box.width<=390&&box.y>=0&&box.y+box.height<=820);
  await options.nth(1).click();await waitModel(data[1].id);assert.equal(calls.length,2);
  await page.setViewportSize({width:1440,height:960});await draft.press('Enter');
  await page.locator('#assistant-transcript[data-busy=true]').waitFor();await trigger.click();await options.nth(3).click();
  await page.locator('#assistant-model [role=status]').filter({hasText:'预选'}).waitFor();
  assert.equal((await h.request(path+a.id)).settings.model,data[1].id);
  await h.request(path+a.id,{version:(await h.request(path+a.id)).version,model:'blocked'},400);
  gate.resolve();await waitModel(data[3].id);
  await draft.fill('解释一下什么是内存');
  await Promise.all([page.waitForResponse(r=>r.url().includes('/assistant/sessions/'+a.id)&&r.request().method()==='POST'),draft.press('Enter')]);await h.idle(a.id);
  assert.equal(turns[0],data[1].id);assert.equal(turns.at(-1),data[3].id);
  await page.locator('#assistant-transcript[data-busy=false]').waitFor();
  await trigger.click();await trigger.fill('manual-id');await trigger.press('Enter');
  await page.locator('#assistant-model [role=status]').filter({hasText:'已保存'}).waitFor();
  assert.match(await page.locator('#assistant-model [role=status]').innerText(),/尚未验证可用性/);
  const manual=await h.request(path+a.id);assert.equal(manual.settings.model,'manual-id');assert.equal(manual.settings.contextWindow,null);
  await trigger.click();await options.nth(5).waitFor();
  await h.request(path+a.id,{version:manual.version,model:'changed-elsewhere'});
  await options.nth(4).click();await page.locator('#assistant-model [role=status]').filter({hasText:'已变化'}).waitFor();
  await waitModel('changed-elsewhere');
  assert.equal((await h.request(path+b.id)).settings.model,model);assert.deepEqual(errors,[]);
  console.log('主入口六模型、旧配置预览、默认目录、窄屏、会话隔离、忙时预选及下一轮请求通过');
}finally{gate.resolve();await browser?.close();await h.close();provider.closeAllConnections();provider.close();}
