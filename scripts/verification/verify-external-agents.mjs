import {useProfessionalMode} from './professional-mode.mjs';
import assert from 'node:assert/strict';
import {readFile,mkdtemp,mkdir,writeFile,rm} from 'node:fs/promises';
import {isAbsolute,join} from 'node:path';
import {tmpdir} from 'node:os';
import {startDeliveryFixture} from '../../test/delivery-fixture.mjs';
import {pathToFileURL} from 'node:url';
import {staticFilePath} from '../../src/infrastructure/static-files.mjs';

const moduleName=process.env.APIX_PLAYWRIGHT_MODULE??'playwright';
const {chromium}=await import(isAbsolute(moduleName)?pathToFileURL(moduleName).href:moduleName);
const browser=await chromium.launch({headless:true,...(process.env.APIX_BROWSER_CHANNEL?{channel:process.env.APIX_BROWSER_CHANNEL}:{})});
try {
  const page=await browser.newPage({viewport:{width:1440,height:960},colorScheme:'light',serviceWorkers:'block'});
  page.setDefaultTimeout(15000);
  page.setDefaultNavigationTimeout(45000);
  const errors=[],calls=[],writes=[],assets=new Map();
  page.on('pageerror',e=>errors.push(e.stack?.split('\n').slice(0,3).join(' ')??e.message));
  await page.clock.install();
  const snapshot=Object.fromEntries('plans projects sessionPolicies conversations profiles memories directorThreads directorMessages directorProposals tasks taskImports runs approvals events artifacts employees dependencies workspaces departments repositories packs meetings meetingItems sharedArtifacts integrations mailboxes messages messageEvents messageAttempts messageArtifacts locks'.split(' ').map(key=>[key,[]]));
  snapshot.runtimes=['omp','amp','antigravity'].map(id=>({id,name:id.toUpperCase(),managed:true,available:id!=='amp'}));
  snapshot.agentConnections=snapshot.runtimes.map(r=>({...r,id:`runtime:${r.id}`,runtime:r.id,backend:'cli',enabled:1}));
  const origin='http://127.0.0.1:43210';
  const asOf=new Date().toISOString(),past=new Date(Date.now()-60000).toISOString(),future=new Date(Date.now()+600000).toISOString();
  const sample={label:'5h',observedAt:asOf,resetAt:future,usedPercent:24};
  const provider={id:'omp',name:'OMP',input:70,output:30,cached:40,total:100,requests:null,updatedAt:asOf,status:'partial',note:'<img src=x>',windows:[sample,{...sample,observedAt:past,usedPercent:99},{...sample,label:'周',resetAt:past},{...sample,label:'月',resetAt:null}]};
  let fail=false;
  // Fulfil every request in-process. No server, local log reader or runtime discovery is started.
  await page.route('**/*',async route=>{
    const req=route.request(),url=new URL(req.url()),path=url.pathname;
    if(url.origin!==origin)return route.abort();
    if(path==='/api/team-roles')return route.fulfill({json:[]});
    if(path==='/api/projects/demo/workflow')return route.fulfill({json:{executors:[{id:'runtime:omp',available:true,authorized:true}]}});
    if(path==='/api/snapshot')return route.fulfill({json:snapshot});
    if(path==='/api/external-agents/usage'){
      calls.push([req.method(),req.postDataJSON()]);
      if(fail)return route.fulfill({status:503,json:{error:'模拟失败'}});
      return route.fulfill({json:{days:req.postDataJSON().days,asOf,providers:[provider,{...provider,id:'amp',name:'Amp',status:'unsupported',total:null,windows:[{...sample,label:'7d',usedPercent:8}]}]}});
    }
    if(path.startsWith('/api/')){
      if(req.method()!=='GET')writes.push([path,req.postDataJSON()]);
      if(path==='/api/runtimes/scan')snapshot.agentConnections[1].available=true;
      if(path==='/api/employees')return route.fulfill({json:{id:'employee'}});
      if(path==='/api/runtimes/scan')return route.fulfill({json:{}});
      return route.fulfill({status:404,json:{error:'未配置夹具'}});
    }
    const file=staticFilePath(process.cwd(),path==='/'?'index.html':path.slice(1));
    if(!file)return route.abort();
    if(!assets.has(file)){
      const body=await readFile(file,'utf8');
      assets.set(file,{body,contentType:/\.m?js$/.test(file)?'text/javascript':file.endsWith('.css')?'text/css':'text/html'});
    }
    await route.fulfill(assets.get(file));
  });
  await page.addInitScript(()=>localStorage.setItem('apix.quickStart.seen','1'));
  await page.goto(origin);
  await useProfessionalMode(page);
  const open=page.locator('#external-agents-open'),dialog=page.locator('#external-agents');
  const click=name=>dialog.getByRole('button',{name,exact:true}).click();
  await dialog.waitFor({state:'attached'});
  await open.press('Enter');
  await click('接入管理');
  await dialog.getByText('选择项目后可进入会话。').waitFor();
  assert.equal(await dialog.getByRole('button',{name:'进入会话'}).count(),0);
  await click('重新扫描');
  await dialog.getByText('已重新扫描本机 CLI').waitFor();
  await click('用量与额度');
  const range=dialog.getByRole('combobox');
  await range.selectOption('7');
  assert.deepEqual(calls,[]);
  await click('读取本机用量');
  await dialog.getByText(/总量 100 Token · 请求 未知/).waitFor();
  assert.equal(await dialog.locator('img').count(),0);
  assert.match(await dialog.innerText(),/周 已过期/);
  assert.match(await dialog.innerText(),/月 有效期未知/);
  assert.match(await open.getAttribute('title'),/OMP · 5h 剩余 76%\nAmp · 7d 剩余 92%/);
  await range.selectOption('30');
  await dialog.getByText(/本地快照.*近 30 日/).waitFor();
  await range.selectOption('1');
  await dialog.getByText(/本地快照.*今日/).waitFor();
  fail=true;
  await click('刷新用量');
  await dialog.getByText(/模拟失败/).waitFor();
  assert.deepEqual(calls,[7,30,1,1].map((days,i)=>['POST',{days,refresh:i===3}]));
  await page.keyboard.press('Escape');
  await page.locator('#external-agents-open:focus').waitFor();
  assert.match(await open.innerText(),/OMP · 5h 剩余 76%\s+Amp · 7d 剩余 92%/);
  await page.clock.fastForward(610000);
  await open.getByText('暂无有效额度').waitFor();
  await page.locator('#activity-open').click();
  await page.locator('#activity-external').click();
  await click('关闭');
  await page.locator('#activity-close').click();
  assert.equal(calls.length,4);
  snapshot.agentConnections.push({id:'custom',runtime:'omp',name:'团队角色',available:true,backend:'cli',enabled:1});
  snapshot.sessionPolicies=[{project_id:'demo',subject:'runtime:omp',mode:'ask_approval'}];
  snapshot.projects=[{id:'demo',name:'Demo',path:'/demo'}];
  snapshot.agentConnections[1].available=false;
  snapshot.agentConnections.push({id:'runtime:acp',runtime:'acp',name:'ACP',available:true,backend:'acp',enabled:1});
  await page.reload();
  await dialog.waitFor({state:'attached'});
  await page.locator('#session-agent option[value="runtime:omp"]').waitFor({state:'attached'});
  await open.click();
  await click('接入管理');
  assert.equal(await dialog.locator('[data-start="runtime:amp"],[data-start="runtime:acp"]').count(),0);
  await dialog.locator('[data-start="runtime:omp"]').click();
  assert.equal(await page.locator('#session-agent').inputValue(),'runtime:omp');
  assert.match(await page.locator('#session-agent-status').innerText(),/需审批启动/);
  await page.locator('#chat-input').fill('未发送草稿');
  await open.click();
  await click('接入管理');
  assert.equal(await dialog.locator('[data-bind], [data-start=custom], [data-configure=custom]').count(),0);
  assert.doesNotMatch(await dialog.innerText(),/团队角色|绑定员工|绑定角色/);
  await dialog.getByText('安装指引').click();
  await dialog.locator('[data-close]').click();
  await page.locator('#team-roles-open').click();
  await page.locator('#team-roles [data-create]').click();
  const form=page.locator('#team-roles form');
  await form.locator('[name=runtime]').selectOption('antigravity');
  assert.equal(await form.locator('[name=runtime]').inputValue(),'antigravity');
  assert.deepEqual(writes,[['/api/runtimes/scan',{}]]);
  await form.locator('[name=name]').fill('本机员工');
  await form.locator('[name=role]').fill('审查');
  await form.locator('[type=submit]').click();
  await form.waitFor({state:'hidden'});
  await page.locator('#team-roles [data-close]').click();
  assert.equal(await page.locator('#chat-input').inputValue(),'未发送草稿');
  await open.click();
  await click('接入管理');
  const configuration=page.waitForRequest('**/api/employees/runtime%3Aomp/details');
  await dialog.locator('[data-configure="runtime:omp"]').click();
  await configuration;
  await page.locator('#page-employee.active-page').waitFor();
  await page.emulateMedia({colorScheme:'dark'});
  await page.setViewportSize({width:360,height:720});
  await page.locator('#navigation-toggle').click();
  await open.click();
  assert.equal(calls.length,4);
  fail=false;
  provider.note='long-note-'.repeat(25);
  await click('读取本机用量');
  await dialog.getByText(/总量 100 Token/).waitFor();
  const fits=()=>dialog.evaluate(d=>d.scrollWidth<=d.clientWidth && d.getBoundingClientRect().right<=innerWidth);
  assert.equal(await dialog.evaluate(d=>getComputedStyle(d).colorScheme),'dark');
  assert.ok(await fits());
  await click('接入管理');
  assert.ok(await fits());
  await click('接入自定义 CLI');
  await page.locator('#adapter-form input:focus').waitFor();
  assert.deepEqual(writes,[['/api/runtimes/scan',{}],['/api/employees',{name:'本机员工',role:'审查',department:'',runtime:'antigravity',enabled:true,profile:{version:0,tags:[],rolePrompt:''}}]]);
  assert.equal(calls.length,5);
  assert.deepEqual(calls.at(-1),['POST',{days:1,refresh:false}]);
  assert.deepEqual(errors,[]);
  await page.close();
  // 第二轮使用实际页面、HTTP 路由和扫描线程，临时用户目录里只有两条样例。
  const home=await mkdtemp(join(tmpdir(),'apix-local-usage-ui-'));
  let app;
  try {
    const folder=join(home,'.codex','sessions');
    await mkdir(folder,{recursive:true});
    const now=Date.now();
    const row={type:'event_msg',timestamp:new Date(now).toISOString(),payload:{type:'token_count',
      info:{total_token_usage:{input_tokens:50,cached_input_tokens:10,output_tokens:20}},
      rate_limits:{primary:{window_minutes:300,used_percent:27,resets_at:Math.floor(now/1000)+3600}}}};
    await writeFile(join(folder,'rollout-ui.jsonl'),[row,row].map(v=>JSON.stringify(v)).join('\n'));
    app=await startDeliveryFixture({startupMs:45000,serverEnv:{HOME:home,USERPROFILE:home}});
    const live=await browser.newPage({viewport:{width:1440,height:900}});
    live.setDefaultTimeout(15000);
    await app.authorize(live);
    const reads=[];
    live.on('request',req=>{if(req.url().endsWith('/api/external-agents/usage'))reads.push(req.postDataJSON());});
    await live.route('**/api/projects/*/workflow',async route=>{
      const response=await route.fetch();
      await route.fulfill({response,json:{...await response.json(),executors:[{id:'runtime:codex',authorized:true,available:true}]}});
    });
    await live.goto(app.origin);
    await useProfessionalMode(live);
    await live.locator('#external-agents-open').click();
    assert.deepEqual(reads,[]);
    await live.locator('#external-agents [data-read]').click();
    await live.getByText('总量 70 Token · 请求 1 次',{exact:true}).waitFor();
    await live.locator('#external-agents').getByText('5 小时 剩余 73%',{exact:true}).waitFor();
    assert.deepEqual(reads,[{days:1,refresh:false}]);
    await live.getByRole('button',{name:'接入管理',exact:true}).click();
    await live.locator('#external-agents [data-start="runtime:codex"]').click();
    assert.equal(await live.locator('#session-agent').inputValue(),'runtime:codex');
    await live.close();
  } finally {
    try {await app?.close();} finally {await rm(home,{recursive:true,force:true});}
  }
  console.log('External agents browser checks passed (isolated mocks and real local HTTP)');
} finally {await browser.close();}
