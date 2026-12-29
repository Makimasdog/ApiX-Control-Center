import assert from 'node:assert/strict';
import {mkdir, mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {registerHooks} from 'node:module';
import {DatabaseSync} from 'node:sqlite';

const home = await mkdtemp(join(tmpdir(), 'apix-b13-integration-'));
const [rangeStart,rangeEnd]=(process.env.APIX_VERIFY_PORT_RANGE??'19517-19519').split('-').map(Number);
assert.ok(Number.isInteger(rangeStart)&&Number.isInteger(rangeEnd)&&rangeStart>0&&rangeEnd<=65536&&rangeStart<rangeEnd,'APIX_VERIFY_PORT_RANGE 无效');
const ports = registerHooks({load(url,context,next) {
  const module = next(url,context);
  if (url !== new URL('../../test/service-diagnostics.mjs',import.meta.url).href) return module;
  const source = String(module.source);
  assert(source.includes('randomInt(49152,65536)'));
  return {...module,source:source.replace('randomInt(49152,65536);',`randomInt(${rangeStart},${rangeEnd}); console.log('fixture port',port);`)};
}});
for (const key of Object.keys(process.env)) {
  if (!/^(systemroot|windir|comspec|programfiles(?:\(x86\))?|programw6432|systemdrive|pathext)$/i.test(key)) delete process.env[key];
}
const local = join(home,'AppData','Local');
const roaming = join(home,'AppData','Roaming');
for (const folder of [local,roaming,join(home,'AppData','LocalLow')]) await mkdir(folder,{recursive:true});
Object.assign(process.env, {HOME:home, USERPROFILE:home, APPDATA:roaming, LOCALAPPDATA:local, TEMP:home, TMP:home,
  PATH:join(process.env.SystemRoot,'System32'), APIX_BROWSER_CHANNEL:'msedge'});
let browser, app;
try {
  const {chromium} = await import('playwright');
  const launch = chromium.launch.bind(chromium);
  const executablePath = join(process.env['ProgramFiles(x86)'] ?? 'C:/Program Files (x86)','Microsoft/Edge/Application/msedge.exe');
  chromium.launch = options => launch({...options, executablePath, channel:'msedge', args:[...options?.args ?? [], '--disable-background-networking','--no-proxy-server','--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1']});
  const {startDeliveryFixture} = await import('../../test/delivery-fixture.mjs');
  const {createTeamRepository} = await import('../../dist/src/coordination/team/repository.js');
  app = await startDeliveryFixture({startupMs:60000});
  const runId='seed-team-run';
  const db=new DatabaseSync(join(app.dir,'data','apix.sqlite'));
  try {
    const repo=createTeamRepository(db);
    repo.save({
      id:runId,projectId:app.projectId,phase:'awaiting_delivery',revision:1,stopRevision:0,
      scope:{projectId:app.projectId,goal:'购物车小计交付',acceptance:['数量为零'],employeeIds:['runtime:pi','runtime:codex'],roles:['correctness','tests'],budget:{currency:'CNY',capMinor:null,maxCalls:20,maxRepairs:1,maxRecoveries:3,maxRelays:2,deadlineAt:null},autoRelay:false,unknownCostAccepted:true},
      steps:[
        {id:'work-1',title:'实现小计',role:'开发',prompt:'实现',acceptance:['数量为零'],dependsOn:[],employeeId:'runtime:codex',reason:'本地规则',taskId:'seed-task-1',passed:true},
        {id:'verify',title:'验证交付',role:'测试',prompt:'验证',acceptance:['数量为零'],dependsOn:['work-1'],employeeId:'runtime:codex',reason:'本地规则',taskId:'seed-task-2',passed:true},
        {id:'finish',title:'交付检查',role:'审查',prompt:'检查',acceptance:['数量为零'],dependsOn:['verify'],employeeId:'runtime:pi',reason:'本地规则'},
      ],
      fingerprint:'seed-fingerprint',warnings:[],mode:'local_rules',modelCost:false,
      counts:{calls:2,repairs:0,recoveries:0,relays:0},reason:'',createdAt:Date.now()-1000,updatedAt:Date.now(),
    },'seed');
  } finally { db.close(); }
  const capabilities=await app.request('/api/team-autonomy/capabilities?projectId='+app.projectId);
  assert.deepEqual(capabilities.modules,{plan:true,relay:true,review:true,recovery:true});
  const runs=await app.request('/api/projects/'+app.projectId+'/team-runs');
  const seeded=runs.find(run=>run.id===runId);
  assert.equal(seeded.status,'awaiting_delivery');
  assert.deepEqual(seeded.steps.map(step=>step.status),['completed','completed','pending']);
  browser = await chromium.launch();
  const page = await browser.newPage({serviceWorkers:'block'});
  page.setDefaultTimeout(12000);
  const errors=[];
  page.on('pageerror',error=>errors.push(error.message));
  await page.route('**/*', route => new URL(route.request().url()).origin === app.origin ? route.continue() : route.abort());
  await app.authorize(page);
  await page.addInitScript(id => localStorage.setItem('apix.selectedProject',id), app.projectId);
  for(const width of [1360,390]){
    await page.setViewportSize({width,height:844});
    await page.goto(app.origin);
    await page.locator('#agent-center-open').waitFor();
    await page.waitForFunction(()=>document.querySelector('[data-team-overview]')?.textContent.includes('待交付 1'));
    const overview=await page.locator('[data-team-overview]').textContent();
    assert.match(overview,/待交付 1/);
    assert.match(overview,/待交付 · 2\/3\s*购物车小计交付/);
    await page.evaluate(()=>document.querySelector('[data-team-overview] button').click());
    await page.locator('#team-console[open]').waitFor();
    await page.locator('#team-console').getByText('购物车小计交付').first().waitFor();
    await page.locator('#team-console [data-close]').click();
    await page.locator('#team-console[open]').waitFor({state:'hidden'});
    await page.evaluate(()=>document.querySelector('#agent-center-open').click());
    await page.locator('#agent-center[open]').waitFor();
    const center=page.locator('#agent-center [data-team-center]');
    await center.waitFor();
    await page.waitForFunction(()=>document.querySelector('#agent-center [data-team-center]')?.textContent.includes('待交付 1'));
    assert.match(await center.textContent(),/自主任务 · 待确认 0 · 待仲裁 0 · 待交付 1/);
    await center.click();
    await page.locator('#agent-center[open]').waitFor({state:'hidden'});
    await page.locator('#team-console[open]').waitFor();
    await page.locator('#team-console').getByText('购物车小计交付').first().waitFor();
    await page.locator('#team-console [data-close]').click();
    await page.locator('#team-console[open]').waitFor({state:'hidden'});
    await page.keyboard.press('Control+k');
    const palette=page.locator('#agent-navigator');
    const search=palette.getByRole('combobox',{name:/搜索/});
    await palette.waitFor({state:'visible'});
    await search.fill('自主开发');
    const option=palette.locator('[role=option][data-item-type=action]').filter({hasText:'打开自主开发'}).first();
    await option.waitFor();
    await option.click();
    await palette.waitFor({state:'hidden'});
    await page.locator('#team-console[open]').waitFor();
    await page.locator('#team-console').getByText('购物车小计交付').first().waitFor();
    await page.locator('#team-console [data-close]').click();
    await page.locator('#team-console[open]').waitFor({state:'hidden'});
    const toast=page.locator('#toast');
    const metrics=await toast.evaluate(async el=>{
      el.textContent='权限不足，已拦截操作。'.repeat(5)+'UnbrokenLongEnglish'.repeat(12);
      el.classList.add('show');
      await Promise.all(el.getAnimations().map(a=>a.finished));
      const {left,right}=el.getBoundingClientRect();
      const data={left,right,width:innerWidth,scroll:el.scrollWidth,client:el.clientWidth,visible:getComputedStyle(el).visibility};
      el.classList.remove('show');
      await Promise.all(el.getAnimations().map(a=>a.finished));
      return data;
    });
    assert.equal(metrics.width,width);assert.equal(metrics.visible,'visible');
    assert.ok(metrics.left>=8&&metrics.right<=width-8&&metrics.scroll<=metrics.client,JSON.stringify(metrics));
    console.log(width+'px：hub 概览计数、任务中心入口、真实 team-console、Ctrl+K 自主开发入口与 toast 不越界通过');
  }
  assert.deepEqual(errors,[]);
} finally {
  await browser?.close();
  await app?.close();
  ports.deregister();
  await rm(home,{recursive:true,force:true,maxRetries:10});
}
