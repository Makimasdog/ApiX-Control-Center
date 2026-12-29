import assert from 'node:assert/strict';
import {mkdir, mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {registerHooks} from 'node:module';
import {DatabaseSync} from 'node:sqlite';

const home = await mkdtemp(join(tmpdir(), 'apix-b13-rework-'));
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
  const emp=[
    {id:'11111111-1111-4111-8111-111111111111',name:'张三',runtime:'pi'},
    {id:'22222222-2222-4222-8222-222222222222',name:'李四',runtime:'pi'},
    {id:'33333333-3333-4333-8333-333333333333',name:'王五',runtime:'pi'},
  ];
  const budget={currency:'CNY',capMinor:null,maxCalls:20,maxRepairs:1,maxRecoveries:3,maxRelays:2,deadlineAt:null};
  const scope=(goal,extra={})=>({projectId:app.projectId,goal,acceptance:['验收通过'],employeeIds:emp.map(e=>e.id),roles:['correctness','tests'],autoRelay:false,unknownCostAccepted:true,budget:{...budget,...extra}});
  const at=Date.now(),iso=new Date(at).toISOString();
  const db=new DatabaseSync(join(app.dir,'data','apix.sqlite'));db.exec('PRAGMA busy_timeout=5000');
  try {
    for(const e of emp)db.prepare('INSERT OR REPLACE INTO employees(id,name,runtime,role,department,enabled,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?)').run(e.id,e.name,e.runtime,'开发','',1,iso,iso);
    const repo=createTeamRepository(db);
    const run=(id,phase,goal,steps,extra={})=>({id,projectId:app.projectId,phase,revision:1,stopRevision:0,scope:scope(goal,extra.budget),steps,fingerprint:'fp-'+id,warnings:[],mode:'local_rules',modelCost:false,counts:{calls:0,repairs:0,recoveries:0,relays:0},reason:extra.reason??'',createdAt:at,updatedAt:at,current:extra.current,...(extra.restartHold?{restartHold:true}:{})});
    repo.save(run('run-names','awaiting_decision','姓名映射核对',[
      {id:'work-1',title:'实现',role:'开发',prompt:'实现',acceptance:['验收通过'],dependsOn:[],employeeId:emp[0].id,reason:'手工'},
      {id:'verify',title:'验证',role:'测试',prompt:'验证',acceptance:['验收通过'],dependsOn:['work-1'],employeeId:emp[1].id,reason:'手工'},
      {id:'finish',title:'交付检查',role:'审查',prompt:'检查',acceptance:['验收通过'],dependsOn:['verify'],employeeId:emp[2].id,reason:'手工'},
    ],{reason:'存在未解决的审查意见',current:'work-1'}),'seed');
    repo.save(run('run-confirm','awaiting_confirmation','确认边界与费用',[
      {id:'work-1',title:'实现',role:'开发',prompt:'实现',acceptance:['验收通过'],dependsOn:[],employeeId:emp[0].id,reason:'手工'},
    ],{budget:{capMinor:500}}),'seed');
    repo.save(run('run-evidence','awaiting_decision','缺测试证据与审查发现',[
      {id:'work-1',title:'实现',role:'开发',prompt:'实现',acceptance:['验收通过'],dependsOn:[],employeeId:emp[0].id,reason:'手工',passed:true,taskId:'task-evidence-1'},
      {id:'verify',title:'验证',role:'测试',prompt:'验证',acceptance:['验收通过'],dependsOn:['work-1'],employeeId:emp[1].id,reason:'手工',taskId:'task-evidence-2'},
      {id:'finish',title:'交付检查',role:'审查',prompt:'检查',acceptance:['验收通过'],dependsOn:['verify'],employeeId:emp[2].id,reason:'手工'},
    ],{reason:'缺少测试证据：没有检查退出码',current:'verify'}),'seed');
    db.prepare('INSERT OR REPLACE INTO tasks(id,project_id,runtime,prompt,status,result,created_at,updated_at,employee_id) VALUES(?,?,?,?,?,?,?,?,?)').run('run-task-1',app.projectId,'pi','全局急停运行中','running','',iso,iso,emp[0].id);
    db.prepare('INSERT OR REPLACE INTO runs(id,task_id,runtime,status,status_source,pid,started_at,ended_at,exit_code,stop_requested_at) VALUES(?,?,?,?,?,?,?,?,?,?)').run('run-running-run','run-task-1','pi','running','exit',null,iso,null,null,null);
    db.prepare('INSERT OR REPLACE INTO team_steps(run_id,step_id,task_id,revision,employee_id,kind) VALUES(?,?,?,?,?,?)').run('run-running','work-1','run-task-1',1,emp[0].id,'dispatch');
    repo.save(run('run-running','running','全局急停验证',[
      {id:'work-1',title:'实现',role:'开发',prompt:'实现',acceptance:['验收通过'],dependsOn:[],employeeId:emp[0].id,reason:'手工',taskId:'run-task-1'},
    ],{current:'work-1'}),'seed');
    repo.save(run('run-board','awaiting_decision','看板团队子任务',[
      {id:'work-1',title:'实现',role:'开发',prompt:'实现',acceptance:['验收通过'],dependsOn:[],employeeId:emp[0].id,reason:'手工',taskId:'team-task-1'},
    ],{reason:'等待人工决定',current:'work-1'}),'seed');
    repo.save(run('run-board-passed','running','团队运行中的已通过步骤',[
      {id:'work-1',title:'实现',role:'开发',prompt:'实现',acceptance:['验收通过'],dependsOn:[],employeeId:emp[0].id,reason:'手工',taskId:'team-task-2',passed:true},
      {id:'verify',title:'验证',role:'测试',prompt:'验证',acceptance:['验收通过'],dependsOn:['work-1'],employeeId:emp[1].id,reason:'手工'},
    ],{current:'verify'}),'seed');
    repo.save(run('run-delivery','awaiting_delivery','待交付已通过步骤',[
      {id:'work-1',title:'实现',role:'开发',prompt:'实现',acceptance:['验收通过'],dependsOn:[],employeeId:emp[0].id,reason:'手工',taskId:'team-task-3',passed:true},
    ],{}),'seed');
    db.prepare('INSERT OR REPLACE INTO team_steps(run_id,step_id,task_id,revision,employee_id,kind) VALUES(?,?,?,?,?,?)').run('run-board','work-1','team-task-1',1,emp[0].id,'dispatch');
    db.prepare('INSERT OR REPLACE INTO team_steps(run_id,step_id,task_id,revision,employee_id,kind) VALUES(?,?,?,?,?,?)').run('run-board-passed','work-1','team-task-2',1,emp[0].id,'dispatch');
    db.prepare('INSERT OR REPLACE INTO team_steps(run_id,step_id,task_id,revision,employee_id,kind) VALUES(?,?,?,?,?,?)').run('run-delivery','work-1','team-task-3',1,emp[0].id,'dispatch');
    const reviewBody={files:['src/a.ts','src/b.ts'],checks:[{command:'node check',exitCode:1}],added:1,deleted:0,reports:[{reviewerId:emp[0].id,lens:'correctness',model:'review-model-x',verdict:'changes_requested',findings:[
      {severity:'P1',path:'src/a.ts',line:12,evidence:'P1证据文本',recommendation:'P1建议文本'},
      {severity:'P2',path:'src/b.ts',line:3,evidence:'P2证据文本',recommendation:'P2建议文本'},
    ]}],result:{action:'arbitrate',reason:'存在未解决的审查意见'}};
    db.prepare('INSERT INTO team_reviews(run_id,task_id,fingerprint,body) VALUES(?,?,?,?)').run('run-evidence','task-evidence-2','fp-evidence',JSON.stringify(reviewBody));
    for(const [id,prompt] of [['team-task-1','团队步骤'],['team-task-2','团队运行中已通过步骤'],['team-task-3','团队待交付步骤'],['normal-task-1','普通任务']])db.prepare('INSERT OR REPLACE INTO tasks(id,project_id,runtime,prompt,status,result,created_at,updated_at,employee_id) VALUES(?,?,?,?,?,?,?,?,?)').run(id,app.projectId,'pi',prompt,'completed','已完成',iso,iso,emp[0].id);
  } finally { db.close(); }
  const caps=await app.request('/api/team-autonomy/capabilities?projectId='+app.projectId);
  assert.deepEqual(caps.modules,{plan:true,relay:true,review:true,recovery:true});
  for(const e of emp)assert.ok(caps.employees.some(item=>item.id===e.id&&item.name===e.name),JSON.stringify(caps.employees));
  browser = await chromium.launch();
  const page = await browser.newPage({serviceWorkers:'block'});
  page.setDefaultTimeout(15000);
  const errors=[];
  page.on('pageerror',error=>errors.push(error.message));
  await page.route('**/*', route => new URL(route.request().url()).origin === app.origin ? route.continue() : route.abort());
  await app.authorize(page);
  await page.addInitScript(id => localStorage.setItem('apix.selectedProject',id), app.projectId);
  const openRun=async id=>{
    await page.evaluate(detail=>window.dispatchEvent(new CustomEvent('apix:open-team-autonomy',{detail})),{projectId:app.projectId,teamRunId:id,tab:'run'});
    await page.locator('#team-console[open]').waitFor();
  };
  const closeConsole=async()=>{
    await page.locator('#team-console [data-close]').click();
    await page.locator('#team-console[open]').waitFor({state:'hidden'});
  };

  await page.setViewportSize({width:1360,height:844});
  await page.goto(app.origin);
  await page.locator('#agent-center-open').waitFor();
  await page.evaluate(detail=>window.dispatchEvent(new CustomEvent('apix:open-team-autonomy',{detail})),{projectId:app.projectId,tab:'create'});
  await page.locator('#team-console[open]').waitFor();
  const title=page.locator('#team-console .team-dialog-title');
  await title.waitFor();assert.equal(await title.innerText(),'自主开发模式');
  await page.locator('#team-console #team-wizard-employees label').first().waitFor();
  await page.locator('#team-wizard-autonomy:not([hidden])').waitFor();
  assert.match(await page.locator('#team-wizard-autonomy').innerText(),/当前项目未开启验收命令检查/);
  const contrast=await page.evaluate(()=>{
    const label=document.querySelector('#team-console #team-wizard-employees label'),dialog=document.querySelector('#team-console');
    const checkbox=document.querySelector('#team-console #team-wizard-employees input[type=checkbox]');
    const parse=c=>c.match(/\d+/g).slice(0,3).map(Number);
    const lum=rgb=>{const f=v=>{v/=255;return v<=0.03928?v/12.92:Math.pow((v+0.055)/1.055,2.4)};return 0.2126*f(rgb[0])+0.7152*f(rgb[1])+0.0722*f(rgb[2])};
    const fg=getComputedStyle(label).color,bg=getComputedStyle(dialog).backgroundColor;
    const l1=lum(parse(fg)),l2=lum(parse(bg));
    return {fg,bg,ratio:(Math.max(l1,l2)+0.05)/(Math.min(l1,l2)+0.05),scheme:getComputedStyle(dialog).colorScheme,boxScheme:getComputedStyle(checkbox).colorScheme};
  });
  assert.ok(contrast.ratio>=4.5,JSON.stringify(contrast));
  assert.equal(contrast.scheme,'light');assert.equal(contrast.boxScheme,'light');
  await closeConsole();
  await page.setViewportSize({width:390,height:844});
  await page.evaluate(detail=>window.dispatchEvent(new CustomEvent('apix:open-team-autonomy',{detail})),{projectId:app.projectId,tab:'create'});
  await page.locator('#team-console[open]').waitFor();
  await page.locator('#team-console #team-wizard-employees label').first().waitFor();
  const overflow=await page.evaluate(()=>{const d=document.querySelector('#team-console');return {client:d.clientWidth,scroll:d.scrollWidth,docClient:document.documentElement.clientWidth,docScroll:document.documentElement.scrollWidth}});
  assert.ok(overflow.scroll<=overflow.client&&overflow.docScroll<=overflow.docClient,JSON.stringify(overflow));
  await closeConsole();

  await page.setViewportSize({width:1360,height:844});
  await openRun('run-names');
  const rows=page.locator('#team-console article > section').first().locator('ol li');
  await rows.first().waitFor();
  const rowsText=await rows.allInnerTexts();
  assert.ok(rowsText.every(text=>!text.includes(emp[0].id)&&!text.includes(emp[1].id)&&!text.includes(emp[2].id)),JSON.stringify(rowsText));
  assert.ok(rowsText[0].includes('张三')&&rowsText[1].includes('李四')&&rowsText[2].includes('王五'));
  const candidate=page.locator('#team-candidate');
  assert.equal(await candidate.locator('option').first().getAttribute('value'),emp[0].id);
  const optionTexts=await candidate.locator('option').allInnerTexts();
  assert.ok(optionTexts[0].includes('张三')&&optionTexts[1].includes('李四')&&optionTexts[2].includes('王五'),JSON.stringify(optionTexts));
  assert.ok(optionTexts[0].includes('当前负责人'));
  await closeConsole();

  await openRun('run-confirm');
  await page.locator('#team-console [data-action="confirm"]').click();
  await page.locator('#confirm-dialog[open]').waitFor();
  assert.equal(await page.locator('#confirm-title').innerText(),'确认自主开发范围');
  const message=await page.locator('#confirm-message').innerText();
  assert.match(message,/不会自动合并或推送/);
  assert.match(message,/¥5\.00（500 分）/);
  assert.doesNotMatch(message,/500 CNY/);
  await page.locator('#confirm-cancel').click();
  await page.locator('#confirm-dialog[open]').waitFor({state:'hidden'});
  const info=page.locator('#team-console > p[role="alert"]');
  await info.filter({hasText:'已取消本次操作确认，未提交新的执行'}).waitFor();
  assert.equal(await info.getAttribute('data-kind'),'info');
  assert.doesNotMatch(await info.innerText(),/已取消启动|未启动草稿/);
  const infoColor=await info.evaluate(el=>getComputedStyle(el).color);
  assert.equal(infoColor,'rgb(25, 56, 50)');
  assert.equal((await app.request('/api/team-runs/run-confirm')).phase,'awaiting_confirmation');
  await page.locator('#team-console [data-action="stop"]').click();
  await page.locator('#confirm-dialog[open]').waitFor();
  await page.locator('#confirm-accept').click();
  await page.locator('#team-console').getByText('已停止，未交付（未合并）').waitFor();
  assert.equal(await page.locator('#team-console').getByText('尚未合并，等待你检查与决定').count(),0);
  await closeConsole();

  await openRun('run-evidence');
  const reviewSection=page.locator('#team-console article > section').nth(1);
  await reviewSection.getByText('交叉审查结果').waitFor();
  const reviewText=await reviewSection.innerText();
  assert.match(reviewText,/P1 严重/);assert.match(reviewText,/P2 一般/);
  assert.match(reviewText,/证据：P1证据文本/);assert.match(reviewText,/建议：P1建议文本/);assert.match(reviewText,/建议：P2建议文本/);
  const reviewBtn=page.locator('#team-console [data-action="review"]');
  assert.equal(await reviewBtn.isDisabled(),true);
  assert.match(await reviewBtn.innerText(),/先补充测试证据后再审查（当前缺少检查退出码）/);
  const acceptBtn=page.locator('#team-console [data-action="accept"]');
  assert.match(await acceptBtn.innerText(),/结束整个团队任务并接受当前状态（剩余 2 个步骤不再执行）/);
  await page.locator('#team-console').getByText('当前缺少可识别的测试退出码').waitFor();
  await closeConsole();

  await page.evaluate(()=>document.querySelector('.workspace-view-switch [data-workspace-view-target="B"]').click());
  await page.waitForFunction(()=>document.body.dataset.workspaceView==='B');
  await page.locator('[data-wv-action="select-task"][data-task-id="team-task-1"]').click();
  await page.getByText('该团队子任务尚未通过交叉审查，请在「自主开发」控制台处理。').waitFor();
  await page.getByText('团队子任务',{exact:true}).first().waitFor();
  assert.equal(await page.locator('[data-wv-action="review-accept"]').isDisabled(),true);
  const openTeam=page.locator('[data-wv-action="open-team-run"]');
  await openTeam.waitFor();
  await openTeam.click();
  await page.locator('#team-console[open]').waitFor();
  await page.locator('#team-console').getByText('看板团队子任务').first().waitFor();
  await closeConsole();
  await page.locator('[data-wv-action="select-task"][data-task-id="team-task-2"]').click();
  await page.getByText('团队整体尚未进入待交付，请在「自主开发」控制台查看与处理。').waitFor();
  assert.equal(await page.locator('[data-wv-action="review-accept"]').isDisabled(),true);
  await page.locator('[data-wv-action="open-team-run"]').waitFor();
  await page.locator('[data-wv-action="select-task"][data-task-id="team-task-3"]').click();
  await page.getByText('团队子任务',{exact:true}).first().waitFor();
  await page.locator('[data-wv-reason]').getByText('团队子任务由「自主开发」控制台统一推进与验收；下方提示说明当前是否可操作。').waitFor();
  assert.equal(await page.getByText('团队整体尚未进入待交付，请在「自主开发」控制台查看与处理。').count(),0);
  assert.equal(await page.getByText('该团队子任务尚未通过交叉审查，请在「自主开发」控制台处理。').count(),0);
  assert.equal(await page.locator('[data-wv-action="open-team-run"]').count(),0);
  await page.waitForFunction(()=>{const button=document.querySelector('[data-wv-action="review-accept"]');return button&&!button.disabled;});
  assert.equal(await page.locator('[data-wv-action="review-accept"]').isDisabled(),false);
  await page.locator('[data-wv-action="select-task"][data-task-id="normal-task-1"]').click();
  await page.getByText('独立任务',{exact:true}).first().waitFor();
  await page.locator('[data-wv-reason]').getByText('运行已结束并产出交付结果，等待你核对交付与代码变更后通过验收或要求修改。').waitFor();
  assert.equal(await page.locator('[data-wv-action="open-team-run"]').count(),0);
  assert.equal(await page.getByText('该团队子任务尚未通过交叉审查，请在「自主开发」控制台处理。').count(),0);
  const normalAccept=page.locator('[data-wv-action="review-accept"]');
  await normalAccept.waitFor();
  await page.waitForFunction(()=>{const button=document.querySelector('[data-wv-action="review-accept"]');return button&&!button.disabled;});
  assert.equal(await normalAccept.isDisabled(),false);
  const denied1=await app.request('/api/tasks/team-task-1/review',{accepted:true},409);
  assert.match(denied1.error,/该团队子任务尚未通过交叉审查，请在团队控制台处理/);
  const denied2=await app.request('/api/tasks/team-task-2/review',{accepted:true},409);
  assert.match(denied2.error,/团队整体尚未进入待交付，请在团队控制台查看与处理/);
  await app.request('/api/tasks/team-task-3/review',{accepted:true});
  await app.request('/api/tasks/normal-task-1/review',{accepted:true});

  await openRun('run-running');
  await page.locator('#team-console [data-action="global-stop"]').click();
  await page.locator('#team-console[open]').waitFor();
  const stopNotice=page.locator('#team-console > p[role="alert"]');
  await stopNotice.filter({hasText:'已触发全局紧急停止：所有项目调度已暂停。恢复全局调度请先关闭本弹窗，再点击顶栏「已急停 · 恢复」'}).waitFor();
  assert.equal(await stopNotice.getAttribute('data-kind'),'info');
  await page.locator('#global-stop-status:not([hidden])').waitFor();
  assert.match(await page.locator('#global-stop-status').innerText(),/所有项目已暂停调度/);
  assert.equal(await page.locator('#global-emergency-stop').innerText(),'已急停 · 恢复');
  const stopState=await app.request('/api/execution-control/status');
  assert.equal(stopState.paused,1);
  await page.waitForFunction(async()=>{const r=await fetch('/api/team-runs/run-running');return (await r.json()).phase==='paused';});
  await page.locator('#team-console [data-action="resume"]').waitFor();
  assert.equal(await page.locator('#team-console [data-action="resume"]').innerText(),'恢复并核对现场');
  await closeConsole();
  await page.locator('#global-emergency-stop').click();
  await page.locator('#confirm-dialog[open]').waitFor();
  assert.match(await page.locator('#confirm-title').innerText(),/恢复所有项目的调度/);
  await page.locator('#confirm-accept').click();
  await page.locator('#global-stop-status').waitFor({state:'hidden'});
  assert.equal(await page.locator('#global-emergency-stop').innerText(),'■ 紧急停止');
  const restored=await app.request('/api/execution-control/status');
  assert.equal(restored.paused,0);
  assert.equal((await app.request('/api/team-runs/run-running')).phase,'paused');
  await page.goto(app.origin);
  await page.locator('#agent-center-open').waitFor();
  await page.evaluate(detail=>window.dispatchEvent(new CustomEvent('apix:open-team-autonomy',{detail})),{projectId:app.projectId,tab:'create'});
  await page.locator('#team-console[open]').waitFor();
  await page.locator('#team-console [data-action="global-stop"]').click();
  await page.locator('#team-console[open]').waitFor();
  await page.locator('#team-console > p[role="alert"]').filter({hasText:'已触发全局紧急停止'}).waitFor();
  await page.locator('#global-stop-status:not([hidden])').waitFor();
  assert.equal((await app.request('/api/execution-control/status')).paused,1);
  await closeConsole();
  await page.locator('#global-emergency-stop').click();
  await page.locator('#confirm-dialog[open]').waitFor();
  await page.locator('#confirm-accept').click();
  await page.locator('#global-stop-status').waitFor({state:'hidden'});
  assert.equal((await app.request('/api/execution-control/status')).paused,0);
  {
    const db=new DatabaseSync(join(app.dir,'data','apix.sqlite'));db.exec('PRAGMA busy_timeout=5000');
    try{
      const repo=createTeamRepository(db);
      const revision=db.prepare('SELECT revision FROM execution_brake WHERE id=1').get().revision;
      const at2=Date.now(),iso2=new Date(at2).toISOString();
      db.prepare('INSERT OR REPLACE INTO tasks(id,project_id,runtime,prompt,status,result,created_at,updated_at,employee_id) VALUES(?,?,?,?,?,?,?,?,?)').run('runtime-pause-task-1',app.projectId,'pi','排队等待恢复运行时','queued','',iso2,iso2,emp[0].id);
      db.prepare('INSERT OR REPLACE INTO runtime_pauses(project_id,runtime,paused,reason,source_run_id,updated_at) VALUES(?,?,?,?,?,?)').run(app.projectId,'pi',1,'429 供应商限流保护',null,iso2);
      repo.save({id:'run-runtime-pause',projectId:app.projectId,phase:'running',revision:1,stopRevision:revision,scope:scope('运行时限流暂停'),
        steps:[{id:'work-1',title:'实现',role:'开发',prompt:'实现',acceptance:['验收通过'],dependsOn:[],employeeId:emp[0].id,reason:'手工',taskId:'runtime-pause-task-1'}],
        fingerprint:'fp-run-runtime-pause',warnings:[],mode:'local_rules',modelCost:false,counts:{calls:1,repairs:0,recoveries:0,relays:0},
        reason:'执行器运行时 pi 已被限流安全暂停，当前任务在排队等待、不会自动启动。请点击「前往恢复运行时」到设置页点「已检查额度，恢复新启动」，恢复后队列会自动继续执行。',createdAt:at2,updatedAt:at2,current:'work-1'},'seed');
      db.prepare('INSERT OR REPLACE INTO team_steps(run_id,step_id,task_id,revision,employee_id,kind) VALUES(?,?,?,?,?,?)').run('run-runtime-pause','work-1','runtime-pause-task-1',1,emp[0].id,'dispatch');
    }finally{db.close();}
  }
  await openRun('run-runtime-pause');
  const runtimeButton=page.locator('#team-console [data-action="runtime-settings"]');
  await runtimeButton.waitFor();
  assert.equal(await runtimeButton.innerText(),'前往恢复运行时');
  await runtimeButton.click();
  await page.locator('#team-console[open]').waitFor({state:'hidden'});
  await page.locator('#settings-panel-execution').waitFor({state:'visible'});
  assert.equal(await page.locator('#settings-tab-execution').getAttribute('aria-selected'),'true');
  await page.locator('#settings-panel-execution').getByText('执行限额与暂停').waitFor();
  assert.match(await page.locator('#settings-panel-execution').innerText(),/执行限额与暂停/);
  assert.deepEqual(errors,[]);
  console.log('返修界面：标题/深色标签/390 无溢出、姓名映射、确认取消与停止文案、缺证据与 findings、团队子任务看板、全局急停恢复与费用文案通过');
} finally {
  await browser?.close();
  await app?.close();
  ports.deregister();
  await rm(home,{recursive:true,force:true,maxRetries:10});
}
