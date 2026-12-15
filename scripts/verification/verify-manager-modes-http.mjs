import assert from 'node:assert/strict';
import {isAbsolute} from 'node:path';
import {pathToFileURL} from 'node:url';
import {startDeliveryFixture} from '../../test/delivery-fixture.mjs';

// 用真实页面贯通创建会话、保存模式和模型上下文，不在浏览器中拦截 API。
const seen=[];
const app=await startDeliveryFixture({startupMs:45000,decide:ctx=>{
  seen.push(ctx.workMode);
  return {action:'finish',outcome:'completed',message:`收到工作模式 ${ctx.workMode}`};
}});
let browser;
try {
  const moduleName=process.env.APIX_PLAYWRIGHT_MODULE??'playwright';
  const {chromium}=await import(isAbsolute(moduleName)?pathToFileURL(moduleName).href:moduleName);
  browser=await chromium.launch({headless:true,channel:process.env.APIX_BROWSER_CHANNEL});
  const page=await browser.newPage({viewport:{width:1440,height:900}});
  await app.authorize(page);
  page.setDefaultTimeout(18000);
  const errors=[];
  page.on('pageerror',e=>errors.push(e.message));
  await page.goto(app.origin);
  const mode=page.locator('#assistant-work-mode');
  const input=page.locator('#assistant-input');
  await page.locator('[data-tree-dir="src"]').waitFor();
  assert.equal(await mode.inputValue(),'hybrid');
  async function checkLayout(){
    for(const width of [320,360,390,768,1024,1280,1440]){
      await page.setViewportSize({width,height:900});
      await page.evaluate(()=>new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r))));
      const layout=await page.locator('#assistant-form').evaluate(form=>{
        const style=getComputedStyle(form),box=form.getBoundingClientRect();
        const send=form.querySelector('.send-button').getBoundingClientRect();
        const padding=parseFloat(style.paddingRight)+parseFloat(style.borderRightWidth);
        return {right:box.right-send.right-padding,overflow:form.scrollWidth-form.clientWidth,visible:send.right<=innerWidth && send.bottom<=innerHeight};
      });
      assert.ok(layout.visible && Math.abs(layout.right)<=1 && layout.overflow<=1,JSON.stringify({width,layout}));
    }
  }
  await checkLayout();
  const permissions=()=>app.request(`/api/permissions?projectId=${app.projectId}`);
  const before=await permissions();
  for(const choice of ['manager','solo','hybrid']){
    await page.waitForFunction(()=>!document.querySelector('#assistant-work-mode').disabled);
    const saved=page.waitForResponse(r=>r.url().endsWith('/work-mode')&&r.request().method()==='POST');
    await mode.selectOption(choice);
    await input.fill(`只说明工作模式 ${choice}`);
    // 已有对话会先保存模式，保存期间表单禁用发送。新对话首次发送才创建会话。
    await page.locator('#assistant-form .send-button:enabled').waitFor();
    await input.press('Enter');
    const response=await saved;
    assert.equal(response.status(),200);
    const session=await response.json();
    assert.equal(session.workMode,choice);
    await page.locator('#assistant-transcript').getByText(`收到工作模式 ${choice}`,{exact:false}).first().waitFor();
    assert.equal(seen.at(-1),choice);
    await page.reload();
    await page.waitForFunction(({choice,id})=>document.querySelector('#assistant-work-mode')?.value===choice && document.querySelector('#workspace-tabs [aria-selected=true]')?.getAttribute('data-tab')===`chat:${id}`,{choice,id:session.id});
    assert.equal((await app.request(`/api/assistant/sessions/${session.id}`)).workMode,choice);
  }
  await checkLayout();
  assert.deepEqual(seen,['manager','solo','hybrid']);
  assert.deepEqual(await permissions(),before);
  assert.deepEqual(errors,[]);
  console.log('浏览器 → 真实 HTTP → 模型上下文三种模式一致，刷新还原、权限不变、无重复请求');
}finally{
  await browser?.close();
  await app.close();
}
