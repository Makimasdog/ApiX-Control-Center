import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,dirname,resolve} from 'node:path';
import {pathToFileURL} from 'node:url';

// The original test helper chooses ephemeral ports. Restrict it in the test worker only.
const [rangeStart,rangeEnd]=(process.env.APIX_VERIFY_PORT_RANGE??'19430-19460').split('-').map(Number);
assert.ok(Number.isInteger(rangeStart)&&Number.isInteger(rangeEnd)&&rangeStart>0&&rangeEnd<=65536&&rangeStart<rangeEnd,'APIX_VERIFY_PORT_RANGE 无效');
const local=`import crypto from 'node:crypto';import {syncBuiltinESMExports} from 'node:module';
const random=crypto.randomInt;crypto.randomInt=(a,b,...rest)=>a===49152&&b===65536?random(${rangeStart},${rangeEnd}):random(a,b,...rest);syncBuiltinESMExports();`;
const regression=['launch-controls','executor-policy','project-root-guard','autonomy','successful-plan','scheduling','workflow-recovery','workflow-recovery-http','task-recovery-actions'].map(n=>'test/'+n+'.test.mjs');
if(process.argv[2]!=='--edge-worker'){
 const home=mkdtempSync(join(tmpdir(),'apix-team-'));
 try{
  const env={HOME:home,USERPROFILE:home,TEMP:home,TMP:home,APPDATA:home,LOCALAPPDATA:home,PATH:[dirname(process.execPath),'D:/Git/cmd','C:/Windows/System32'].join(';'),SystemRoot:process.env.SystemRoot,COMSPEC:process.env.COMSPEC,...(process.env.ProgramFiles?{ProgramFiles:process.env.ProgramFiles}:{}),...(process.env['ProgramFiles(x86)']?{'ProgramFiles(x86)':process.env['ProgramFiles(x86)']}:{}),GIT_CONFIG_NOSYSTEM:'1',APIX_PLAYWRIGHT_MODULE:process.env.APIX_PLAYWRIGHT_MODULE,APIX_VERIFY_PORT_RANGE:`${rangeStart}-${rangeEnd}`};
  const tests=process.argv[2]==='--regression'?regression:process.argv[2]==='--tests'?['test/team-autonomy.test.mjs','test/team-autonomy-integration.test.mjs']:null;
  const args=tests?['--test','--test-concurrency=1',...tests]:[process.argv[1],'--edge-worker'];
  const result=spawnSync(process.execPath,['--import','data:text/javascript,'+encodeURIComponent(local),...args],{env,stdio:'inherit'});
  process.exitCode=result.status??1;
 }finally{rmSync(home,{force:true,recursive:true,maxRetries:5});}
}else await verify();

async function verify(){
 const {chromium}=await import(pathToFileURL(resolve(process.env.APIX_PLAYWRIGHT_MODULE??'../../node_modules/playwright/index.mjs')).href);
 const {startTeamServer}=await import('../../test/team-autonomy-fixture.mjs');
 const app=await startTeamServer();let browser;
 try{
  const {mkdirSync,writeFileSync}=await import('node:fs');
  writeFileSync(join(app.project,'workspace-note.txt'),'draft\n');
  const home=process.env.HOME,localDir=join(home,'AppData','Local'),roaming=join(home,'AppData','Roaming');
  for(const dir of [localDir,roaming])mkdirSync(dir,{recursive:true});
  const env={HOME:home,USERPROFILE:home,APPDATA:roaming,LOCALAPPDATA:localDir,TEMP:home,TMP:home,PATH:process.env.PATH,SystemRoot:process.env.SystemRoot,windir:process.env.SystemRoot,ProgramData:'C:/ProgramData',ProgramFiles:'C:/Program Files','ProgramFiles(x86)':'C:/Program Files (x86)'};
  browser=await chromium.launchPersistentContext(resolve(app.dir,'edge-profile'),{env,channel:'msedge',headless:true,timeout:15000,serviceWorkers:'block',args:['--disable-features=DevToolsRemoteDebuggingRestrictions','--disable-background-networking','--disable-sync','--no-first-run','--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1']});
  const page=await browser.newPage();await app.authorize(page);page.setDefaultTimeout(8000);
  const violations=[];
  await page.route('**/*',route=>{
   const req=route.request();
   if(!req.url().startsWith(app.origin+'/')||page.url().endsWith('/team-sandbox.html')&&['fetch','xhr','eventsource'].includes(req.resourceType())){violations.push(req.resourceType());return route.abort();}
   return route.continue();
  });
  page.on('websocket',()=>violations.push('ws'));
  page.on('response',r=>{if(r.status()>=400&&r.url().includes('team-'))violations.push(r.status());});
  for(const width of [1360,390,320]){
   await page.setViewportSize({width,height:850});
   await page.goto(app.origin+'/team-sandbox.html');
   assert.equal(await page.evaluate(()=>performance.getEntriesByType('resource').filter(r=>['fetch','xmlhttprequest','beacon'].includes(r.initiatorType)).length),0);
   for(const [i,phase] of ['awaiting_delivery','awaiting_delivery','awaiting_delivery','awaiting_decision','paused'].entries()){
    await page.locator('[data-scene]').nth(i).click();
    assert.equal(await page.locator('#phase').textContent(),phase);
    if(i===1)assert.match(await page.innerText('#log'),/P1[\s\S]*修复/);
    if(i===2)assert.match(await page.innerText('#log'),/429[\s\S]*接力/);
    assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
   }
   await page.click('#resume');assert.match(await page.innerText('#log'),/重放 0/);
   await page.click('a[href="/#quick-start"]');await page.waitForURL('**/#quick-start');
   await page.waitForSelector('#external-agents[open]');await page.keyboard.press('Escape');await page.waitForSelector('#external-agents[open]',{state:'hidden'});
   await page.waitForSelector('#team-entry');
   await page.evaluate(()=>document.body.dataset.workspaceMode='simple');
   if(width<500){
    await page.click('#navigation-toggle:visible, #assistant-menu:visible');
    await page.click('.team-drawer');await page.click('#team-console [data-close]');
   }
   await page.click('#team-entry');await page.waitForSelector('#team-console[open]');
   await page.waitForSelector('#team-console form');
   const bounds=await page.locator('#team-console').evaluate(el=>[el.clientWidth,el.scrollWidth,...[...el.querySelectorAll('*')].filter(c=>c.getBoundingClientRect().right>el.getBoundingClientRect().right).map(c=>[c.tagName,c.className,c.clientWidth])]);
   assert.equal(bounds[0],bounds[1],JSON.stringify(bounds));
   await page.evaluate(projectId=>window.dispatchEvent(new CustomEvent('apix:open-team-autonomy',{detail:{tab:'create',projectId}})),app.projectId);
   await page.fill('#team-console [name=goal]','购物车边界');await page.fill('#team-console [name=acceptance]','数量为零');
   await page.check('#team-console [value="runtime:pi"]');await page.check('#team-console [name=cost]');
   await page.click('#team-console form button');
   await page.waitForSelector('#team-console section:not([hidden])');
   const previewText=await page.innerText('#team-console section');
   assert.match(previewText,/当前工作区已有未提交变更（1 个文件）/);
   assert.match(previewText,/workspace-note\.txt/);
   assert.match(previewText,/交叉审查将基于当前工作区差异取证/);
   await page.click('#team-console section button');
   await page.click('#team-console [data-action=confirm]');await page.waitForSelector('#confirm-dialog[open]');
   assert.equal(await page.evaluate(()=>document.activeElement.id),'confirm-cancel');await page.click('#confirm-cancel');
   const teamRunId=JSON.parse(new URL(page.url()).searchParams.get('team')).teamRunId;
   await page.click('#team-console [data-close]');await page.waitForSelector('#team-console[open]',{state:'hidden'});
   await page.evaluate(detail=>window.dispatchEvent(new CustomEvent('apix:open-team-autonomy',{detail})),{projectId:app.projectId,teamRunId,tab:'run'});
   await page.waitForSelector('#team-console [data-action=confirm]');
   await page.reload();await page.waitForSelector('#team-console[open]');
   const {DatabaseSync}=await import('node:sqlite');
   const db=new DatabaseSync(join(app.dir,'data','apix.sqlite'));db.exec('PRAGMA busy_timeout=5000');
   const saved=JSON.parse(String(db.prepare('SELECT body FROM team_runs WHERE id=?').get(teamRunId).body));
   const setRun=patch=>db.prepare('UPDATE team_runs SET phase=?,body=? WHERE id=?').run(patch.phase,JSON.stringify({...saved,...patch}),teamRunId);
   const deep=()=>app.origin+'/?team='+encodeURIComponent(JSON.stringify({projectId:app.projectId,teamRunId,tab:'run'}));
   setRun({phase:'awaiting_decision',restartHold:true,reason:'服务已重启，已暂停旧恢复计划，请核实现场后点击恢复继续'});
   await page.goto(deep());await page.waitForSelector('#team-console[open]');
   await page.waitForSelector('#team-console [data-action=resume]');
   assert.equal(await page.innerText('#team-console [data-action=resume]'),'核实后恢复');
   setRun({phase:'awaiting_decision',restartHold:false,reason:'存在未解决的审查意见'});
   await page.goto(deep());await page.waitForSelector('#team-console[open]');
   await page.waitForSelector('#team-console [data-action=revise]');
   assert.equal(await page.locator('#team-console [data-action=resume]').count(),0);
   db.close();
   await page.click('#team-console a[href="/team-sandbox.html"]');await page.waitForURL('**/team-sandbox.html');
   assert.equal(await page.textContent('#phase'),'draft');
   await page.goto(app.origin+'/?team='+encodeURIComponent(JSON.stringify({projectId:app.projectId,teamRunId,tab:'run'}))+'#quick-start');
   await page.waitForSelector('#team-console[open]');
   assert.deepEqual(await page.evaluate(()=>[...document.querySelectorAll('dialog[open]')].map(item=>item.id)),['team-console']);
   await page.keyboard.press('Escape');
   await page.waitForSelector('#team-console[open]',{state:'hidden'});
   assert.deepEqual(await page.evaluate(()=>[...document.querySelectorAll('dialog[open]')].map(item=>item.id)),[]);
   console.log(width,'五场景、零重放、简洁入口、刷新、退出、深链单弹窗、工作区提示及重启恢复按钮通过');
  }
  assert.deepEqual(violations,[]);
 }finally{await browser?.close();await app.close();}
}
