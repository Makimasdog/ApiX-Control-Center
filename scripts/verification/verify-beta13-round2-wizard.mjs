import assert from 'node:assert/strict';
import {mkdir, mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {registerHooks} from 'node:module';
import {DatabaseSync} from 'node:sqlite';

const home = await mkdtemp(join(tmpdir(), 'apix-b13-round2-wizard-'));
const [rangeStart,rangeEnd]=(process.env.APIX_VERIFY_PORT_RANGE??'19500-19519').split('-').map(Number);
assert.ok(Number.isInteger(rangeStart)&&Number.isInteger(rangeEnd)&&rangeStart>0&&rangeEnd<=65536&&rangeStart<rangeEnd,'APIX_VERIFY_PORT_RANGE 无效');
const ports = registerHooks({load(url,context,next) {
  const module = next(url,context);
  if (url !== new URL('../../test/service-diagnostics.mjs',import.meta.url).href) return module;
  const source = String(module.source);
  assert(source.includes('randomInt(49152,65536)'));
  return {...module,source:source.replace('randomInt(49152,65536);',`randomInt(${rangeStart},${rangeEnd}); console.log('fixture port',port);`)};
}});
for (const key of Object.keys(process.env)) {
  if (!/^(systemroot|windir|comspec|programfiles(?:\\(x86\\))?|programw6432|systemdrive|pathext)$/i.test(key)) delete process.env[key];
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
  app = await startDeliveryFixture({startupMs:60000});
  const emp=[
    {id:'11111111-1111-4111-8111-111111111111',name:'张三',runtime:'pi'},
    {id:'22222222-2222-4222-8222-222222222222',name:'李四',runtime:'pi'},
    {id:'33333333-3333-4333-8333-333333333333',name:'王五',runtime:'pi'},
  ];
  const db=new DatabaseSync(join(app.dir,'data','apix.sqlite'));db.exec('PRAGMA busy_timeout=5000');
  try {
    const at=Date.now(),iso=new Date(at).toISOString();
    for(const e of emp)db.prepare('INSERT OR REPLACE INTO employees(id,name,runtime,role,department,enabled,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?)').run(e.id,e.name,e.runtime,'开发','',1,iso,iso);
  } finally { db.close(); }
  const caps=await app.request('/api/team-autonomy/capabilities?projectId='+app.projectId);
  for(const e of emp)assert.ok(caps.employees.some(item=>item.id===e.id&&item.name===e.name),JSON.stringify(caps.employees));

  browser = await chromium.launch();
  const page = await browser.newPage({serviceWorkers:'block'});
  page.setDefaultTimeout(15000);
  const errors=[];
  page.on('pageerror',error=>errors.push(error.message));
  await page.route('**/*', route => new URL(route.request().url()).origin === app.origin ? route.continue() : route.abort());
  await app.authorize(page);
  await page.addInitScript(id => localStorage.setItem('apix.selectedProject',id), app.projectId);
  await page.setViewportSize({width:1360,height:844});
  await page.goto(app.origin);
  await page.locator('#agent-center-open').waitFor();

  const openCreate=async()=>{
    await page.evaluate(detail=>window.dispatchEvent(new CustomEvent('apix:open-team-autonomy',{detail})),{projectId:app.projectId,tab:'create'});
    await page.locator('#team-console[open]').waitFor();
    await page.locator('#team-console #team-wizard-employees label').first().waitFor();
  };
  const closeConsole=async()=>{
    await page.locator('#team-console [data-close]').click();
    await page.locator('#team-console[open]').waitFor({state:'hidden'});
  };
  const form=page.locator('#team-console form');
  const panel=page.locator('#team-console article > section');
  const fieldsetOf=id=>page.locator('#team-console article > section fieldset').filter({has:page.locator('legend',{hasText:new RegExp('^'+id+'$')})});
  const employeeChecks=page.locator('#team-console #team-wizard-employees input[type=checkbox]');
  const preview=async()=>{
    await form.locator('button').click();
    await panel.waitFor();
    await fieldsetOf('verify').waitFor();
  };
  const latestRun=async goal=>{
    const runs=await app.request('/api/projects/'+app.projectId+'/team-runs');
    const found=runs.find(r=>r.goal===goal);
    assert.ok(found,'找不到刚保存的草稿：'+goal);
    return found;
  };

  // 场景 1：手动改派理由同步 → 改预算不隐藏预览 → 保存后落库的是手动执行者与最新预算 → 确认弹窗提前警示
  await openCreate();
  await form.locator('[name=goal]').fill('实现购物车小计');
  await form.locator('[name=acceptance]').fill('数量为零时返回零');
  await employeeChecks.nth(0).check();
  const warning=page.locator('#team-wizard-employees-warning');
  await warning.waitFor({state:'visible'});
  assert.match(await warning.innerText(),/当前已勾选 1 名执行器（建议 1 名作者 \+ 2 名审查者共至少 3 名）/);
  await employeeChecks.nth(1).check();
  await employeeChecks.nth(2).check();
  await warning.waitFor({state:'hidden'});
  await preview();
  const verifyField=fieldsetOf('verify');
  const verifySelect=verifyField.locator('select');
  const autoAssignee=await verifySelect.inputValue();
  const options=await verifySelect.evaluate(el=>[...el.options].map(o=>({id:o.value,name:o.textContent})));
  const manual=options.find(o=>o.id!==autoAssignee);
  assert.ok(manual&&manual.name,'下拉缺少可改派的执行者');
  await verifySelect.selectOption(manual.id);
  assert.equal(await verifyField.locator('.team-step-reason').innerText(),`用户手动指定为「${manual.name}」`);
  await form.locator('[name=cap]').fill('500');
  assert.equal(await panel.evaluate(el=>el.hidden),false);
  assert.equal(await verifySelect.inputValue(),manual.id);
  assert.equal(await verifyField.locator('.team-step-reason').innerText(),`用户手动指定为「${manual.name}」`);
  await panel.locator('button').first().click();
  await page.locator('#team-console [data-action="confirm"]').waitFor();
  const first=await latestRun('实现购物车小计');
  const firstVerify=first.steps.find(s=>s.id==='verify');
  assert.equal(first.scope.budget.capMinor,500);
  assert.equal(first.scope.unknownCostAccepted,false);
  assert.equal(firstVerify.employeeId,manual.id);
  assert.equal(firstVerify.reason,`用户手动指定为「${manual.name}」`);
  assert.deepEqual(firstVerify.reasons,[`用户手动指定为「${manual.name}」`]);
  await page.locator('#team-console [data-action="confirm"]').click();
  await page.locator('#confirm-dialog[open]').waitFor();
  const firstMessage=await page.locator('#confirm-message').innerText();
  assert.match(firstMessage,/不会自动合并或推送/);
  assert.match(firstMessage,/上限 ¥5\.00（500 分）/);
  assert.match(firstMessage,/注意：当前预算下费用未知，确认后可能在调用前停在「等你决定」（尚未调用模型）。届时可按提示「重新规划」将「金额上限」留空后再确认。/);
  await page.locator('#confirm-cancel').click();
  await page.locator('#confirm-dialog[open]').waitFor({state:'hidden'});
  assert.equal((await app.request('/api/team-runs/'+first.id)).phase,'awaiting_confirmation');
  await closeConsole();

  // 场景 2：勾选接受费用未知并留空金额上限；非预算字段仍会隐藏旧预览；重规划保留手动改派；确认弹窗不再出现提前警示
  await openCreate();
  await form.locator('[name=goal]').fill('实现购物车折扣');
  await form.locator('[name=acceptance]').fill('数量为零时返回零');
  for(let i=0;i<3;i++)await employeeChecks.nth(i).check();
  await form.locator('[name=cost]').check();
  await preview();
  const secondField=fieldsetOf('verify'),secondSelect=secondField.locator('select');
  const secondAuto=await secondSelect.inputValue();
  const secondOptions=await secondSelect.evaluate(el=>[...el.options].map(o=>({id:o.value,name:o.textContent})));
  const secondManual=secondOptions.find(o=>o.id!==secondAuto);
  assert.ok(secondManual&&secondManual.name,'下拉缺少可改派的执行者');
  await secondSelect.selectOption(secondManual.id);
  await form.locator('[name=acceptance]').fill('数量为零时返回零\n折扣向上取整');
  assert.equal(await panel.evaluate(el=>el.hidden),true);
  await preview();
  assert.match(await panel.innerText(),/已保留你对 1 个步骤的手动改派/);
  assert.equal(await secondSelect.inputValue(),secondManual.id);
  assert.equal(await secondField.locator('.team-step-reason').innerText(),`用户手动指定为「${secondManual.name}」`);
  await panel.locator('button').first().click();
  await page.locator('#team-console [data-action="confirm"]').waitFor();
  const second=await latestRun('实现购物车折扣');
  assert.equal(second.scope.budget.capMinor,null);
  assert.equal(second.scope.unknownCostAccepted,true);
  assert.equal(second.steps.find(s=>s.id==='verify').employeeId,secondManual.id);
  await page.locator('#team-console [data-action="confirm"]').click();
  await page.locator('#confirm-dialog[open]').waitFor();
  const secondMessage=await page.locator('#confirm-message').innerText();
  assert.match(secondMessage,/无硬金额上限/);
  assert.doesNotMatch(secondMessage,/当前预算下费用未知/);
  await page.locator('#confirm-cancel').click();
  await page.locator('#confirm-dialog[open]').waitFor({state:'hidden'});
  await closeConsole();

  assert.deepEqual(errors,[]);
  console.log('Edge 向导：勾选提示措辞、手动改派理由即时同步、改预算不隐藏预览、保存落库执行者与预算、重规划保留改派、确认弹窗费用未知提前警示与接受后不再警示全部通过');
} finally {
  await browser?.close();
  await app?.close();
  ports.deregister();
  await rm(home,{recursive:true,force:true,maxRetries:10});
}
