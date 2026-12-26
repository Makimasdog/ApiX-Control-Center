import assert from 'node:assert/strict';
import {isAbsolute} from 'node:path';
import {pathToFileURL} from 'node:url';
import {startDeliveryFixture} from '../../test/delivery-fixture.mjs';

const moduleName=process.env.APIX_PLAYWRIGHT_MODULE??'playwright';
const {chromium}=await import(isAbsolute(moduleName)?pathToFileURL(moduleName).href:moduleName);
const app=await startDeliveryFixture({fresh:'empty',startupMs:30000,decide:()=>({action:'finish',outcome:'completed',message:'本地重试成功'})});
let browser,page;
try{
  browser=await chromium.launch({headless:true});
  page=await browser.newPage({viewport:{width:1280,height:800}});
  page.setDefaultTimeout(10000);
  await page.route('**/*',route=>new URL(route.request().url()).origin===app.origin?route.continue():route.abort());
  await page.route('**/api/agent-providers/preview',route=>route.fulfill({status:400,json:{error:'离线手填模型'}}));
  await app.authorize(page);
  await page.goto(app.origin);
  const setup=page.locator('[data-model-setup]');
  await setup.waitFor();
  assert.match(await setup.innerText(),/只读.*收费/);
  await setup.locator('button').click();
  await page.locator('[data-provider-template="custom"]').waitFor();

  await page.locator('.provider-center [data-back-chat]').click();
  await page.locator('#assistant-execution-mode').selectOption('read_only');
  assert.match(await page.locator('#assistant-mode-hint').innerText(),/禁止写入项目.*收费/);
  const input=page.locator('#assistant-input'),writes=[];
  page.on('request',req=>{if(req.method()==='POST')writes.push(new URL(req.url()).pathname);});
  // ISS-017：纯空白首发在模型检查之前本地拦截，只给轻提示，保留输入且零写入。
  await input.fill('   ');
  await page.locator('#assistant-form .send-button').click();
  await input.press('Enter');
  await page.locator('#assistant-error').filter({hasText:'请输入内容后再发送'}).waitFor();
  assert.equal(await input.inputValue(),'   ');
  assert.deepEqual(writes,[],'纯空白首发不应产生任何 POST 写请求');
  await input.fill('  你好  ');
  await page.locator('#assistant-form .send-button').click();
  await input.press('Enter');
  await page.locator('#assistant-error').filter({hasText:'请先配置模型'}).waitFor();
  assert.equal(await input.inputValue(),'  你好  ');
  assert(await page.locator('[data-create-project]').isVisible());
  assert.deepEqual(writes,[]);
  await setup.locator('button').click();
  assert.equal(await page.locator('[data-provider-add]').evaluate(el=>el.classList.contains('primary-button')),false);
  await page.locator('[data-provider-template="custom"]').click();
  const form=page.locator('[data-provider-form]');
  assert.equal(await form.locator('[name=applyTarget]').inputValue(),'apix');
  assert.equal(await form.locator('[data-provider-save-apply]').isDisabled(),false);
  const targetBox=await form.locator('[name=applyTarget]').boundingBox();
  assert(targetBox && targetBox.y + targetBox.height <= 800, '应用目标应在首屏可视区内，无需滚动');
  await form.locator('[name=applyTarget]').selectOption('');
  assert.ok(await form.locator('[data-provider-save-apply]').isDisabled());
  await form.locator('[name=name]').fill('离线夹具');
  await form.locator('[name=baseUrl]').fill(app.modelUrl);
  await form.locator('[name=model]').fill('fixture');
  await form.locator('[name=applyTarget]').selectOption('apix');
  await form.getByText('保存供应商',{exact:true}).click();
  await form.locator('[data-drawer-status]').filter({hasText:'未绑定新目标'}).waitFor();
  assert.equal((await app.request('/api/agent-providers')).agents.find(a=>a.id==='apix').configured,false);
  assert.deepEqual(app.calls,[]);
  await form.locator('[data-provider-save-apply]').click();
  await page.locator('[data-provider-drawer]').waitFor({state:'hidden'});
  await page.locator('.provider-center [data-back-chat]').click();
  await page.locator('[data-choose-conversation-model]').filter({hasText:'fixture'}).waitFor();
  assert.equal(await input.inputValue(),'  你好  ');
  assert.equal(await page.locator('#assistant-execution-mode').inputValue(),'read_only');
  assert(!writes.includes('/api/assistant/sessions'));
  await input.press('Enter');
  await page.locator('#assistant-transcript').getByText(/本地重试成功/).first().waitFor();
  assert.equal(app.calls.filter(c=>c.model==='fixture').length,1);
  await page.waitForFunction(()=>{
    const jumps=document.querySelectorAll('#assistant-transcript .assistant-message.from-user, #assistant-transcript .assistant-turn').length;
    return jumps===2 && document.querySelector('#assistant-msg-count')?.textContent?.trim()==='2 条消息';
  });
  // 390px 窄屏下侧栏「更多」弹出菜单的导航项文字不能被隐藏
  await page.setViewportSize({width:390,height:844});
  await page.locator('#assistant-menu, #navigation-toggle').locator('visible=true').first().click();
  await page.locator('#sidebar-more-popover > summary').click();
  const hiddenPopoverLabels=await page.evaluate(()=>[...document.querySelectorAll('.sidebar-popover-panel .nav-item.popover-item span')].filter(el=>getComputedStyle(el).display==='none'||el.getBoundingClientRect().width<=0).length);
  assert.equal(hiddenPopoverLabels,0,'390px 更多菜单导航项文字不应隐藏');
  console.log('空白首发零写入、草稿保留、仅保存、应用关抽屉、返回手动发送、消息计数与390px更多菜单通过');
}catch(error){
  console.error((await page?.locator('body').innerText())?.slice(-1200));
  throw error;
}finally{await browser?.close();await app.close();}
