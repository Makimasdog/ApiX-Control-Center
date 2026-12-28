import {useProfessionalMode} from './professional-mode.mjs';
import assert from 'node:assert/strict';
import {chromium} from 'playwright';
import {startDeliveryFixture} from '../../test/delivery-fixture.mjs';

const app=await startDeliveryFixture({startupMs:45000});
let browser;
try {
  browser=await chromium.launch({headless:true,channel:process.env.APIX_BROWSER_CHANNEL});
  const page=await browser.newPage({viewport:{width:1366,height:820},colorScheme:'light',reducedMotion:'reduce'});
  page.setDefaultTimeout(10000);
  const errors=[],writes=[];
  page.on('pageerror',e=>errors.push(e.message));
  page.on('request',r=>{if(r.method()==='POST')writes.push(new URL(r.url()).pathname);});
  await app.authorize(page);
  const catalog=await app.request('/api/bots');
  const original=catalog.bots.find(bot=>bot.id===catalog.defaultBotId);
  assert.equal(original.name,'ApiX');
  const custom='验收 Bot · 员工 <Agent>';
  const other=await app.request('/api/bots',{name:custom,template:'notes'});
  const shot=name=>page.screenshot({path:`.tmp/verification/unified-${name}.png`,animations:'disabled'});
  const nav=page.locator('.module-nav button');
  const bot=page.locator('#bot-dialog');
  const close=async()=>{
    await page.keyboard.press('Escape');
    await page.locator('dialog[open]').waitFor({state:'hidden'});
  };
  async function checkRow(){
    await nav.first().waitFor();
    assert.deepEqual(await nav.allInnerTexts(),['智能体','团队','接入']);
    assert.ok(await nav.evaluateAll(buttons=>buttons.every((b,i)=>{
      const r=b.getBoundingClientRect();
      return r.height>=44 && r.top===buttons[0].getBoundingClientRect().top && r.left>=0 && r.right<=innerWidth && r.bottom<=innerHeight &&
        (!i||r.left>=buttons[i-1].getBoundingClientRect().right) && b.scrollWidth<=b.clientWidth && b.querySelector('svg use')?.getBBox().width>0;
    })));
  }
  await page.goto(app.origin);
  await useProfessionalMode(page);
  await page.locator('#assistant-bot[aria-label="消息接收方：ApiX 助手"]').waitFor();
  await checkRow();
  await page.locator('#assistant-bot').getByText('智能体 · ApiX 助手',{exact:true}).waitFor();
  await nav.first().focus();
  await page.keyboard.press('Tab');
  await page.keyboard.press('Shift+Tab');
  assert.ok(await nav.first().evaluate(b=>b===document.activeElement && getComputedStyle(b).outlineStyle!=='none'));
  await shot('desktop');
  await page.keyboard.press('Enter');
  await bot.getByText('ApiX 助手',{exact:true}).waitFor();
  await page.locator('#bot-create input[name=name]').fill(' ApiX 助手 ');
  await page.locator('#bot-create button').click();
  await page.locator('#bot-status').getByText(/名称已存在/).waitFor();
  assert.ok(!writes.includes('/api/bots'));
  await bot.getByText(custom,{exact:true}).click();
  await page.locator(`#bot-list [data-bot-id="${other.id}"][aria-pressed=true]`).waitFor();
  assert.equal(await page.locator('#assistant-bot').getAttribute('aria-label'),`消息接收方：${custom}`);
  for(const [name,selector] of [['工作项','#bot-items-dialog'],['消息与自动化','#bot-ops-dialog'],['个人记忆','.personal-memory-dialog']]){
    await bot.getByRole('button',{name,exact:true}).click();
    const tool=page.locator(selector);
    await tool.waitFor();
    if(name!=='个人记忆')await tool.getByText(`当前智能体：${custom}`,{exact:true}).waitFor();
    if(name==='消息与自动化')assert.equal(await tool.locator(`option[value="${original.id}"]`).textContent(),'ApiX 助手');
    await close();
    await nav.first().click();
  }
  await bot.getByText('ApiX 助手',{exact:true}).click();
  await close();
  await page.locator('#bot-open:focus').waitFor();
  const created=page.waitForResponse(r=>r.url().endsWith('/api/assistant/sessions')&&r.request().method()==='POST');
  await page.locator('#sidebar-quick-new').click();
  const session=await (await created).json();
  assert.equal(session.bot_id,original.id);
  await page.locator('#assistant-form[aria-busy=false]').waitFor();
  await nav.first().click();
  for(const [id,name] of [[other.id,custom],[original.id,'ApiX 助手']]){
    await bot.getByText(name,{exact:true}).click();
    await bot.getByText(`当前对话：${name}`,{exact:true}).waitFor();
    assert.equal((await app.request('/api/assistant/sessions/'+session.id)).bot_id,id);
  }
  await close();
  assert.equal((await app.request('/api/bots')).bots.find(b=>b.id===original.id).name,'ApiX');
  const trigger=page.locator('#assistant-bot');
  const quick=page.locator('#bot-quick');
  await trigger.click();
  await quick.waitFor();
  assert.equal(await bot.isVisible(),false);
  assert.equal(await quick.locator('form').count(),0);
  await page.keyboard.press('Escape');
  await quick.waitFor({state:'hidden'});
  await page.locator('#assistant-bot:focus').waitFor();
  await trigger.click();
  await page.locator('#assistant-input').click();
  await quick.waitFor({state:'hidden'});
  await trigger.click();
  await quick.locator(`[data-bot-id="${other.id}"]`).click();
  await quick.waitFor({state:'hidden'});
  await page.locator(`#assistant-bot[aria-label="消息接收方：${custom}"]`).waitFor();
  assert.equal((await app.request('/api/assistant/sessions/'+session.id)).bot_id,other.id);
  await trigger.click();
  const next=page.waitForResponse(r=>r.url().endsWith('/api/assistant/sessions')&&r.request().method()==='POST');
  await page.locator('#bot-quick-new').click();
  const newSession=await (await next).json();
  assert.notEqual(newSession.id,session.id);
  assert.equal(newSession.bot_id,other.id);
  await page.locator('#assistant-form[aria-busy=false]').waitFor();
  const disposable=await app.request('/api/bots',{name:'临时测试',template:'notes'});
  await nav.first().click();
  await bot.locator(`[data-bot-edit="${original.id}"]`).click();
  assert.ok(await page.locator('#bot-delete').isDisabled());
  await page.locator('#bot-edit-cancel').click();
  const edit=bot.locator(`[data-bot-edit="${disposable.id}"]`);
  await edit.click();
  await bot.locator('#bot-edit [name=name]').fill('测试改名');
  await bot.locator('#bot-edit [name=purpose]').fill('用途测试');
  await bot.locator('#bot-edit [name=modelBinding]').fill('{"model":"fixture"}');
  await bot.locator('#bot-edit [type=submit]').click();
  await bot.getByText('测试改名',{exact:true}).waitFor();
  const saved=(await app.request('/api/bots')).bots.find(b=>b.id===disposable.id);
  assert.equal(saved.purpose,'用途测试');
  assert.equal(JSON.parse(saved.model_binding).model,'fixture');
  await edit.click();
  page.once('dialog',dialog=>dialog.dismiss());
  await page.locator('#bot-delete').click();
  assert.ok(await edit.isVisible());
  page.once('dialog',dialog=>dialog.accept());
  await page.locator('#bot-delete').click();
  await edit.waitFor({state:'detached'});
  assert.ok(!(await app.request('/api/bots')).bots.some(b=>b.id===disposable.id&&b.status==='active'));
  await close();
  await page.locator('[data-mode-jump=workspace]').click();
  await nav.first().click();
  await bot.waitFor();
  await close();
  // 只在此页面隐藏夹具项目，保留真实角色、连接和智能体接口。
  await page.route('**/api/snapshot',async route=>{
    // 轮询可能携带旧 ETag，304 没有可供夹具裁剪的 JSON 正文。
    const response=await route.fetch({headers:{'if-none-match':''}});
    assert.equal(response.status(),200);
    await route.fulfill({response,json:{...await response.json(),projects:[]}});
  });
  await page.setViewportSize({width:360,height:740});
  await page.emulateMedia({colorScheme:'dark'});
  await page.reload();
  await trigger.click();
  await quick.waitFor();
  assert.ok(await quick.evaluate(el=>{
    const r=el.getBoundingClientRect();
    return r.left>=0 && r.right<=innerWidth && r.top>=0 && r.bottom<=innerHeight && el.scrollWidth<=el.clientWidth;
  }),'窄屏快捷菜单必须完整可见');
  await page.keyboard.press('Escape');
  await quick.waitFor({state:'hidden'});
  await page.locator('#assistant-menu').click();
  await shot('mobile');
  await checkRow();
  for(const [i,id] of ['bot-dialog','team-roles','external-agents'].entries()){
    await nav.nth(i).press('Enter');
    const dialog=page.locator('#'+id);
    await dialog.waitFor();
    assert.equal(await page.locator('dialog[open]').count(),1);
    if(i===0)await bot.getByText('ApiX 助手',{exact:true}).waitFor();
    if(i===1){
      await dialog.getByText(/选择项目后可设置权限/).waitFor();
      assert.equal(await dialog.locator('[data-settings],[data-policy],[data-start],[data-read]').count(),0);
    }
    if(i===2){
      await dialog.getByRole('button',{name:'接入管理'}).click();
      await dialog.getByText(/选择项目后可进入会话/).waitFor();
      assert.equal(await dialog.locator('[data-create],[data-policy],[data-start]').count(),0);
    }
    await shot(id);
    assert.ok(await dialog.evaluate(d=>d.scrollWidth<=d.clientWidth && d.getBoundingClientRect().right<=innerWidth));
    await close();
    assert.ok(await nav.nth(i).evaluate(b=>b===document.activeElement));
  }
  assert.deepEqual(errors,[]);
  assert.ok(!writes.some(path=>/permissions|workflow|turns|external-agents\/usage/.test(path)));
  assert.ok(app.calls.every(c=>c.phase==='connection_test'));
  console.log('三入口、键盘、默认与自定义身份、快捷工具、无项目和深色窄屏通过');
} finally {
  await browser?.close();
  await app.close();
}
