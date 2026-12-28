// Run from the repository root. All network requests stay inside this isolated Edge context.
import {useProfessionalMode} from './professional-mode.mjs';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {chromium} from 'playwright';
import ts from 'typescript';

const origin='http://127.0.0.1:31415';
const assets=new Map();
async function asset(path){
  if(assets.has(path))return assets.get(path);
  const vendor={'/xterm.mjs':'xterm/lib/xterm.mjs','/addon-fit.mjs':'addon-fit/lib/addon-fit.mjs','/xterm.css':'xterm/css/xterm.css'};
  let body,contentType='text/javascript';
  if(path.endsWith('.css'))contentType='text/css';
  if(path==='/'){
    contentType='text/html';body=await readFile('web/index.html');
  }else if(vendor[path])body=await readFile('node_modules/@xterm/'+vendor[path]);
  else if(path==='/dist/src/assistant/assistant-result.js'||/^\/dist\/web\/[\w-]+\.js$/.test(path)){
    const code=await readFile(path.slice(6,-2)+'ts','utf8');
    body=ts.transpileModule(code,{compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.ESNext}}).outputText;
  }else if(path==='/agent-os.js')body=await readFile('web/agent-os.js');
  else if(/^\/[\w-]+\.css$/.test(path))body=await readFile('web/styles'+path);
  else return {status:404};
  assets.set(path,{body,contentType});return assets.get(path);
}
const snapshot=Object.fromEntries('plans conversations profiles memories directorThreads directorMessages directorProposals tasks taskImports runs approvals events artifacts runtimes employees agentConnections dependencies workspaces departments repositories packs meetings meetingItems sharedArtifacts integrations mailboxes messages messageEvents messageAttempts messageArtifacts locks'.split(' ').map(k=>[k,[]]));
snapshot.projects=[{id:'p',name:'测试项目',path:'/fixture'}];
const policy={version:1,mode:'read_only'};
const worker={id:'worker',name:'模拟员工',version:2,runtime:'codex'};
const workflow={enabled:false,version:1,manager:policy,employees:[worker],employeeIds:[]};
const autonomy={enabled:false,version:1,checks:[],maxRepairs:1,maxMinutes:60,maxRunMinutes:20,checkpointMinutes:5};
const child={id:'goal',title:'测试协作计划',project_id:'p',plan_id:'plan',revision:1,status:'running',derivedStatus:'running',requirements:{},assessment:{conflicts:[],score:1},turns:[],agent:{},policy,workerPolicies:{},dependencies:[],tasks:['accepted','completed'].map((status,i)=>({id:'task'+i,employee_id:worker.id,employee_name:worker.name,runtime:worker.runtime,prompt:'步骤'+i,status}))};
const sessions=[];
function create(id){
  const s={id,title:'对话'+id,project_id:'p',status:'idle',version:1,policy,events:[],notes:[],workMode:'hybrid',steps:0};
  sessions.push(s);return s;
}
const posts=[],errors=[];
let fail=false,delay;
async function mock(route){
  const req=route.request(),url=new URL(req.url()),path=url.pathname;
  if(url.origin!==origin)return route.abort();
  if(!path.startsWith('/api/'))return route.fulfill(await asset(path));
  const json=value=>route.fulfill({json:value});
  const body=req.method()==='POST'?req.postDataJSON():null;
  if(body)posts.push({path,body});
  if(path==='/api/team-roles')return json([]);
  if(path==='/api/snapshot')return json(snapshot);
  if(path==='/api/assistant/sessions')return json(body?create('a'):sessions);
  if(path.startsWith('/api/assistant/sessions/')){
    const [, , , ,id,op]=path.split('/'),s=sessions.find(item=>item.id===id);
    if(!op)return json(s);
    if(op==='work-mode'){
      if(delay)await delay.promise;
      if(fail||body.version!==s.version)return route.fulfill({status:409,json:{error:'保存冲突'}});
      s.workMode=body.workMode;s.version++;return json(s);
    }
    if(op==='channel-messages')return json(s);
  }
  if(path==='/api/coordination/sessions')return json([{id:'other',title:'其他计划'},child]);
  if(path==='/api/coordination/sessions/goal')return json(child);
  if(path==='/api/projects/p/workflow')return json(workflow);
  if(path==='/api/projects/p/autonomy')return json(autonomy);
  if(path==='/api/projects/p/scheduling')return json({policy:{},accounts:[],profiles:[],ledger:[]});
  if(path==='/api/projects/p/execution')return json({runtimePauses:[],projectLimit:2,employeeLimit:1,version:1});
  if(path.endsWith('/bots'))return json({bots:[],templates:[]});
  return route.fulfill({status:404,json:{error:'未模拟 '+path}});
}
const browser=await chromium.launch({channel:'msedge',headless:true});
const page=await browser.newPage({viewport:{width:1440,height:900},serviceWorkers:'block'});
page.setDefaultTimeout(6000);
page.on('pageerror',e=>errors.push(e.stack));
await page.route('**/*',route=>mock(route).catch(e=>{errors.push(e.stack);return route.abort();}));
await page.routeWebSocket('**/*',socket=>socket.send('模拟终端'));
const mode=page.locator('#assistant-work-mode'),input=page.locator('#assistant-input');
const waitMode=value=>page.waitForFunction(v=>document.querySelector('#assistant-work-mode:enabled')?.value===v,value);
const open=id=>page.evaluate(detail=>document.dispatchEvent(new CustomEvent('apix:open-assistant',{detail})),id);
const messages=()=>posts.filter(p=>p.path.endsWith('/channel-messages'));
async function setup(section){
  await page.getByRole('button',{name:'团队设置',exact:true}).click();
  await page.locator(`[data-team-setup=${section}]`).click();
  await page.locator('#settings-tab-execution[aria-selected=true]').waitFor();
}
try{
  await page.goto(origin);
  await useProfessionalMode(page);
  await page.getByText('测试项目',{exact:true}).first().waitFor({state:'attached'});
  await waitMode('hybrid');
  await page.locator('#workspace-terminal').click();
  await page.locator('.terminal-pane .xterm').waitFor();
  assert.equal(await mode.isVisible(),false);
  await page.locator('#workspace-tabs [aria-selected=true]').press('Delete');
  await mode.waitFor();
  await mode.press('Home');await waitMode('solo');
  await page.reload();await waitMode('solo');
  await input.fill('首条消息');await input.press('Enter');
  await page.waitForFunction(()=>document.querySelector('#assistant-input').value==='');
  assert.deepEqual(posts.map(p=>p.path),['/api/assistant/sessions','/api/assistant/sessions/a/work-mode','/api/assistant/sessions/a/channel-messages']);
  assert.deepEqual(posts[1].body,{version:1,workMode:'solo'});
  await page.reload();await waitMode('solo');
  fail=true;await mode.selectOption('manager');
  await page.getByText('保存冲突',{exact:true}).waitFor();await waitMode('solo');fail=false;
  const b=create('b');delay=Promise.withResolvers();
  await mode.selectOption('manager');await input.fill('留在草稿');await input.press('Enter');
  await open('b');await page.waitForFunction(()=>document.querySelector('#assistant-project').textContent==='对话b');
  delay.resolve();delay=null;await waitMode('hybrid');assert.equal(messages().length,1);
  b.busy=true;await page.locator('#assistant-work-mode:disabled').waitFor();
  b.busy=false;await waitMode('hybrid');
  child.autonomy={state:'running',architecture:{modules:[]},tasks:[],repairs:[],checks:[
    {task_id:'task0',status:'passed'},{task_id:'task0',status:'failed'}
  ]};
  sessions[0].child_session_id='goal';await open('a');
  await page.locator('#assistant-work-mode:disabled').waitFor();
  await page.waitForFunction(()=>document.querySelector('#assistant-work-mode').value==='manager');
  assert.equal(await input.inputValue(),'留在草稿');
  await page.getByText(/已验收 1\/2/).waitFor();
  assert.equal(await page.locator('#assistant-workers [data-worker-task]').count(),2);
  await page.getByText('最近验收检查 · 通过',{exact:true}).waitFor();
  await page.getByRole('button',{name:'查看协作流程与验收'}).click();
  await page.locator('#page-coordinator.active-page #coord-tasks .workflow-node').first().waitFor();
  assert.equal(await page.locator('#coord-sessions .selected').getAttribute('data-session'),'goal');
  await page.locator('[data-mode-jump=assistant]').click();
  const beforeSetup=posts.length;
  await page.getByRole('button',{name:'团队设置',exact:true}).click();
  await page.locator('[data-team-setup=roles]').click();
  await page.locator('#team-roles [data-settings=workflow]').click();
  await page.locator('#settings-tab-execution[aria-selected=true]').waitFor();
  assert.equal(posts.length,beforeSetup);
  const employee=page.locator('#desktop-automation input[name=employee]');await employee.check();
  assert.equal(posts.length,5);
  await Promise.all([page.waitForResponse(r=>r.url().endsWith('/workflow')&&r.request().method()==='GET'),page.locator('#desktop-automation button').click()]);
  assert.deepEqual(posts.at(-1).body.employees,[{id:'worker',version:2}]);
  await page.locator('[data-mode-jump=assistant]').click();
  await page.setViewportSize({width:390,height:844});
  for(const colorScheme of ['light','dark']){
    await page.emulateMedia({colorScheme});
    for(const el of [mode,input,page.locator('#assistant-form .send-button')]){
      const box=await el.boundingBox();assert.ok(box&&box.x>=0&&box.x+box.width<=390&&box.y+box.height<=844,JSON.stringify(box));
    }
  }
  await setup('autonomy');
  const form=page.locator('[data-autonomy-policy]');
  await form.locator('textarea').fill('[{"id":"tests","args":["scripts/test.mjs"],"timeoutMs":60000}]');
  await form.locator('[name=approved]').check();
  await Promise.all([page.waitForRequest(r=>r.method()==='POST'&&r.url().endsWith('/autonomy')),form.locator('button').click()]);
  assert.equal(posts.at(-1).body.checks[0].args[0],'scripts/test.mjs');
  assert.equal(posts.at(-1).body.approved,true);
  // Simulate a fresh installation without employees. A failed first save must keep the draft.
  sessions.length=0;workflow.employees=[];fail=true;
  await page.evaluate(()=>{localStorage.clear();sessionStorage.clear();});
  await page.reload();await waitMode('hybrid');
  await page.locator('#assistant-compose-project:not([hidden])').waitFor({state:'attached'});
  await mode.selectOption('manager');await input.fill('不可误发');await input.press('Enter');
  await page.getByText('保存冲突',{exact:true}).waitFor();await waitMode('hybrid');
  assert.equal(messages().length,1);assert.equal(await input.inputValue(),'不可误发');
  await setup('workflow');
  await page.locator('[data-connect-worker]').click();
  await page.locator('#external-agents[open] #external-connections').waitFor();
  assert.deepEqual(errors,[]);console.log('Manager modes · Edge interaction checks passed');
}catch(e){
  console.error(errors.slice(0,3),posts.map(p=>p.path), (await page.locator('body').innerText()).slice(-600));throw e;
}finally{await browser.close();}
