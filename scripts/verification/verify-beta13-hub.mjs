import assert from 'node:assert/strict';
import {mkdir, mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {registerHooks} from 'node:module';

const home = await mkdtemp(join(tmpdir(), 'apix-hub-'));
const [rangeStart,rangeEnd]=(process.env.APIX_VERIFY_PORT_RANGE??'19460-19490').split('-').map(Number);
assert.ok(Number.isInteger(rangeStart)&&Number.isInteger(rangeEnd)&&rangeStart>0&&rangeEnd<=65536&&rangeStart<rangeEnd,'APIX_VERIFY_PORT_RANGE 无效');
// 同时限制模型端口和传给子进程的 PORT，不改共享夹具文件。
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
  const existing = process.argv[2];
  if (existing) {
    assert(['onboarding','workspace-navigation','agent-center','coordination-navigation'].includes(existing));
    await import(`./verify-${existing}.mjs`);
  } else {
    const {startDeliveryFixture} = await import('../../test/delivery-fixture.mjs');
    app = await startDeliveryFixture({fresh:'empty', startupMs:60000});
    browser = await chromium.launch();
    const page = await browser.newPage({serviceWorkers:'block'});
    const errors = [];
    page.on('pageerror', e => errors.push(e.message));
    await page.route('**/*', route => new URL(route.request().url()).origin === app.origin ? route.continue() : route.abort());
    await app.authorize(page);
    await exits(page);
    await checkHub(page);
    await checkToast(page);
    await checkIndependentProjects(page);
    assert.deepEqual(errors, []);
  }
} finally {
  await browser?.close();
  await app?.close();
  ports.deregister();
  await rm(home,{recursive:true,force:true,maxRetries:10});
}

async function checkIndependentProjects(page) {
  await page.goto(app.origin+'/sandbox.html');
  const {projects:[{id:a}]} = await app.request('/api/snapshot');
  const path = join(app.dir,'second');
  await mkdir(path);
  const {id:b} = await app.request('/api/projects',{name:'慢项目',path});
  const data = await app.request('/api/snapshot');
  data.employees = data.agentConnections;
  await page.route('**/api/snapshot',route=>route.fulfill({json:data}));
  const url = id=>`${app.origin}/api/projects/${id}/team-runs`;
  let slow = true, code = 200, fastReads = 0, slowReads = 0, started;
  await page.route(url(a),route=>{
    started ??= Date.now();
    fastReads++;
    return route.fulfill({status:code,json:[{id:'fast',projectId:a,status:'awaiting_delivery',goal:'快项目交付'}]});
  });
  await page.route(url(b),route=>{
    slowReads++;
    if (slow) return;
    return route.fulfill({json:[{id:'slow',projectId:b,status:'awaiting_confirmation',goal:'慢项目恢复'}]});
  });
  const snapshot = () => page.evaluate(detail=>document.dispatchEvent(new CustomEvent('apix:snapshot',{detail})),
    {projectId:data.projects.some(p=>p.id===a)?a:b,data});
  const notify = projectId=>page.evaluate(id=>window.dispatchEvent(new CustomEvent('apix:team-runs-changed',{detail:{projectId:id}})),projectId);
  const overview = page.locator('[data-team-overview]');
  const closeConsole = async () => {
    const dialog = page.locator('#team-console[open]');
    if (!await dialog.count()) return;
    await dialog.locator('[data-close]').click();
    await page.locator('#team-console[open]').waitFor({state:'hidden'});
  };
  const fast = overview.getByText('快项目交付');
  const timeout = page.waitForEvent('requestfailed',{predicate:r=>r.url()===url(b),timeout:14000});
  await page.goto(app.origin);
  await fast.waitFor({state:'attached',timeout:5000});
  const latency = Date.now()-started;
  assert(latency<5000);
  await timeout;
  await page.waitForTimeout(8000);
  await snapshot();
  await page.waitForTimeout(2000);
  assert.match(await overview.textContent(),/待交付 1/);
  assert(fastReads>=2);
  assert.equal(slowReads,1);
  console.log('fast ms, elapsed ms, reads A/B',latency,Date.now()-started,fastReads,slowReads);
  slow = false;
  await notify(b);
  const center = page.locator('[data-team-center]');
  await center.filter({hasText:'待确认 1'}).waitFor({state:'attached'});
  assert.equal(slowReads,2);

  // 只推进 Date.now，网络、通知防抖和 8 秒超时仍使用真实时间。
  const base = Date.now();
  const tick = async seconds=>{
    await page.clock.setFixedTime(new Date(base+seconds*1000));
    await snapshot();
    await page.waitForTimeout(250);
  };
  const before = fastReads;
  code = 404;
  for (const [seconds,expected] of [[16,1],[32,1],[47,2],[63,2],[108,3],[124,3],[140,3],[156,3],[227,3]]) {
    await tick(seconds);
    assert.equal(fastReads-before,expected,`404 at ${seconds}s`);
  }
  code = 200;
  await notify(a);
  await fast.waitFor({state:'attached'});
  assert.equal(fastReads-before,4);
  await tick(243);
  assert.equal(fastReads-before,5);
  code = 500;
  await tick(259);
  await fast.waitFor({state:'detached'});
  code = 200;
  const consoleRead = page.waitForResponse(url(a));
  await overview.getByText('打开自主开发').evaluate(button=>button.click());
  await consoleRead;
  await fast.waitFor({state:'attached'});
  assert.equal(fastReads-before,8);
  await closeConsole();
  const previousB = slowReads;
  const both = Promise.all([page.waitForResponse(url(a)),page.waitForResponse(url(b))]);
  await notify();
  await both;
  assert.equal(fastReads-before,9);
  assert.equal(slowReads,previousB+1);
  console.log('404 requests at 16/47/108s, none through 227s; notify, normal cadence, click retry and global refresh OK');

  await page.evaluate(()=>document.querySelector('#agent-center-open').click());
  const filter = page.locator('[data-center-project]');
  await filter.selectOption(a);
  assert.match(await center.innerText(),/待确认 0.*待交付 1/);
  slow = true;
  const pending = page.waitForRequest(url(b));
  await notify(b);
  await pending;
  data.projects = data.projects.filter(p=>p.id!==a);
  await snapshot();
  assert.equal(await filter.inputValue(),'');
  assert.match(await center.innerText(),/待确认 1.*待交付 0/);
  await center.click();
  assert.deepEqual(await page.evaluate(()=>window.opened.at(-1)),{tab:'runs'});
  await closeConsole();
  console.log('removed filter during pending B: all projects, confirmation 1, delivery 0, detail {tab:runs}');
  await page.evaluate(async()=>{
    const hub = await import('/dist/web/team-autonomy-hub.js');
    hub.mountTeamAutonomyHub()();
    window.opened.length = 0;
    document.querySelector('#agent-center-open').click();
  });
  await center.click();
  assert.deepEqual(await page.evaluate(()=>window.opened),[]);
  await closeConsole();
  await page.evaluate(async()=>{ (await import('/dist/web/team-autonomy-hub.js')).mountTeamAutonomyHub(); });
  await center.click();
  assert.deepEqual(await page.evaluate(()=>window.opened),[{tab:'runs'}]);
  await closeConsole();
  console.log('center redraw after unmount: 0 events; remount: 1 event');
}

async function checkHub(page) {
  const {id:projectId} = await app.request('/api/projects',{name:'本地联动',path:app.project});
  const {id:roleId} = await app.request('/api/employees',{name:'本地角色',runtime:'pi',role:'Developer'});
  let reads = 0;
  let status = 200;
  await page.route(`**/api/projects/${projectId}/team-runs`,route=>{
    assert.equal(route.request().method(),'GET');
    reads++;
    if (!status) return route.abort();
    return route.fulfill({status,json:{runs:[
      {id:'r1',projectId,goal:'确认分工 <img>',status:'awaiting_confirmation',steps:[{roleId,status:'done',taskId:'linked'} ,{roleId,status:'pending'}]},
      {id:'r2',projectId,goal:'审查意见',status:'awaiting_decision'},
      {id:'r3',projectId,goal:'验收',status:'awaiting_delivery'},
      {id:'r4',projectId:'other',goal:'其他项目',status:'running'},
    ]}});
  });
  await page.route('**/api/snapshot',async route=>{
    const response = await route.fetch();
    if (response.status()===304) return route.fulfill({response});
    const snapshot = await response.json();
    snapshot.tasks.push({id:'linked',project_id:projectId,status:'running',runtime:'pi',prompt:'联动验证',created_at:new Date().toISOString()});
    await route.fulfill({response,json:snapshot});
  });
  await page.addInitScript(id=>{
    localStorage.setItem('apix.selectedProject',id);
    window.opened = [];
    window.addEventListener('apix:open-team-autonomy',e=>window.opened.push(e.detail));
  },projectId);
  await page.setViewportSize({width:1360,height:844});
  await page.goto(app.origin);
  const expectOpen = async detail => assert.deepEqual(await page.evaluate(()=>window.opened.splice(0)),[detail]);
  const command = async query => {
    await page.keyboard.press('Control+k');
    const input = page.locator('#agent-navigator input');
    await input.fill(query);
    await input.press('Enter');
    try {
      await page.locator('#team-console[open]').waitFor({state:'visible',timeout:1500});
    } catch {
      return;
    }
    await page.locator('#team-console [data-close]').click();
    await page.locator('#team-console[open]').waitFor({state:'hidden'});
  };
  const closeConsole = async () => {
    const dialog = page.locator('#team-console[open]');
    if (!await dialog.count()) return;
    await dialog.locator('[data-close]').click();
    await page.locator('#team-console[open]').waitFor({state:'hidden'});
  };
  const overview = page.locator('[data-team-overview]');
  await overview.getByText('确认分工 <img>').waitFor({state:'attached'});
  await command('自动分工');
  await expectOpen({projectId,tab:'create'});
  await command('换人接着做');
  await expectOpen({projectId,tab:'runs'});
  await command('任务做到哪了');
  await page.locator('[data-team-board]').click();
  await expectOpen({projectId,tab:'runs'});
  await closeConsole();
  await page.locator('.wv-card[data-task-id="linked"] + .team-hub-badge').click();
  await expectOpen({projectId,teamRunId:'r1',tab:'run'});
  await closeConsole();
  await page.evaluate(()=>document.querySelector('#team-roles-open').click());
  await page.getByText('跨项目参与 1 个自主任务').waitFor();
  await page.keyboard.press('Escape');
  await command('协作进度');
  await overview.waitFor();
  assert.match(await overview.innerText(),/1\/2/);
  assert.doesNotMatch(await overview.innerText(),/其他项目/);
  assert.equal(await overview.locator('img').count(),0);
  await overview.getByText('确认分工 <img>').click();
  await expectOpen({projectId,teamRunId:'r1',tab:'run'});
  await closeConsole();
  await overview.getByText('打开自主开发').click();
  await expectOpen({projectId,tab:'runs'});
  await closeConsole();
  await page.evaluate(()=>document.querySelector('#agent-center-open').click());
  const center = page.locator('[data-team-center]');
  assert.match(await center.innerText(),/待确认 1 · 待仲裁 1 · 待交付 1/);
  await center.click();
  await expectOpen({tab:'runs'});
  await closeConsole();
  const changed = () => page.evaluate(id=>{
    for(let i=0;i<3;i++) window.dispatchEvent(new CustomEvent('apix:team-runs-changed',{detail:{projectId:id}}));
  },projectId);
  for(const code of [404,200,0]) {
    const before = reads;
    status = code;
    const request = page.waitForRequest(`**/api/projects/${projectId}/team-runs`);
    await changed();
    await request;
    await overview.locator('.team-hub-list').waitFor({state:code===200?'attached':'detached'});
    assert.equal(reads,before+1);
  }
  console.log('hub navigation, roles, progress, refresh, 404/offline OK');
  await page.goto(app.origin);
  await page.locator('body[data-workspace-mode]').waitFor();
}

async function checkToast(page) {
  for(const width of [320,360,390,430,1360]) {
    await page.setViewportSize({width,height:844});
    for(const mode of width===1360 ? ['closed','dialog'] : ['closed','drawer','dialog']) {
      if(mode==='drawer') {
        await page.locator('#assistant-menu').click();
        await page.locator('body[data-navigation-open]').waitFor();
      }
      if(mode==='dialog') {
        await page.evaluate(()=>document.querySelector('#agent-center-open').click());
        await page.locator('#agent-center[open]').waitFor();
      }
      const toast = page.locator(mode==='dialog'?'#agent-center .toast':'#toast');
      const metrics = await toast.evaluate(async el=>{
        el.textContent = '权限不足，已拦截操作。'.repeat(5)+'UnbrokenLongEnglish'.repeat(12);
        el.classList.add('show');
        await Promise.all(el.getAnimations().map(a=>a.finished));
        const {left,right} = el.getBoundingClientRect();
        const data = {left,right,width:innerWidth,scroll:el.scrollWidth,client:el.clientWidth,visible:getComputedStyle(el).visibility};
        el.classList.remove('show');
        await Promise.all(el.getAnimations().map(a=>a.finished));
        return data;
      });
      console.log(mode,JSON.stringify(metrics));
      assert.equal(metrics.width,width);
      assert.equal(metrics.visible,'visible');
      assert(metrics.left>=8 && metrics.right<=width-8 && metrics.scroll<=metrics.client);
      if(mode!=='closed') await page.keyboard.press('Escape');
      await page.locator('body:not([data-navigation-open]):not(:has(dialog[open]))').waitFor();
    }
  }
}

async function exits(page) {
  const guide = page.locator('#external-guide');
  for (const width of [1360,390]) {
    await page.setViewportSize({width,height:844});
    await page.goto(app.origin+'/#quick-start');
    await guide.waitFor();
    for (const method of ['center','left-top','right-top','left-bottom','right-bottom','DOM','Tab','selector']) {
      for (const step of ['direct','advanced','repeat']) {
        await guide.locator('[data-trial]').click();
        await page.locator('#history li').first().waitFor();
        assert.equal(await page.locator('#history li').count(),1);
        if (step === 'advanced') {
          await page.locator('#next').click();
          await page.locator('#next').click();
        }
        const link = page.locator('a');
        const point = await link.evaluate((a,method) => {
          const r = a.getBoundingClientRect();
          const x = method.startsWith('left') ? r.left+2 : method.startsWith('right') ? r.right-2 : r.left+r.width/2;
          const y = method.endsWith('top') ? r.top+3 : method.endsWith('bottom') ? r.bottom-3 : r.top+r.height/2;
          return {x,y,hit:document.elementFromPoint(x,y)?.tagName};
        },method);
        assert.equal(point.hit,'A');
        if (method === 'DOM') await link.evaluate(a=>a.click());
        else if (method === 'Tab') {
          await page.evaluate(()=>document.activeElement.blur());
          for(let i=0;i<12 && !await link.evaluate(a=>a===document.activeElement);i++) await page.keyboard.press('Tab');
          assert(await link.evaluate(a=>a===document.activeElement));
          await page.keyboard.press('Enter');
        } else if (method === 'selector') await page.click('a');
        else await page.mouse.click(point.x,point.y);
        await guide.waitFor();
        assert.equal(new URL(page.url()).hash,'');
        console.log(width,method,step,point.hit,'OK');
      }
    }
  }
  await guide.locator('[data-skip]').click();
}
