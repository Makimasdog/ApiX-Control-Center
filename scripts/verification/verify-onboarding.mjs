import assert from 'node:assert/strict';
import {chromium} from 'playwright';
import {startDeliveryFixture} from '../../test/delivery-fixture.mjs';

const app=await startDeliveryFixture({fresh:'empty',startupMs:30000});
let browser;
try{
  browser=await chromium.launch({channel:process.env.APIX_BROWSER_CHANNEL??'msedge',args:['--no-proxy-server']});
  const page=await browser.newPage({viewport:{width:390,height:844}});
  page.setDefaultTimeout(15000);
  page.setDefaultNavigationTimeout(45000);
  const unexpected=[];
  page.on('pageerror',e=>unexpected.push(e.name));
  await page.route('**/*',route=>{
    const url=new URL(route.request().url());
    if(url.origin!==app.origin||/\/preview$|\/manager\/test$|\/runtime-info$|\/send$/.test(url.pathname)){
      unexpected.push(url.pathname);return route.abort();
    }
    return route.continue();
  });
  await app.authorize(page);
  await page.goto(app.origin);
  const guide=page.locator('#external-guide'),dialog=page.locator('#external-agents');
  const open=async()=>{
    await page.evaluate(()=>document.querySelector('#external-agents-open').click());
    await dialog.getByText('快速开始',{exact:true}).click();
  };
  const fits=async()=>assert(await dialog.evaluate(d=>d.scrollWidth<=d.clientWidth+1));
  await guide.waitFor().catch(async error=>{
    console.log(await page.evaluate(()=>({dialogs:[...document.querySelectorAll('dialog[open]')].map(d=>d.id),guide:!!document.querySelector('#external-guide'),seen:localStorage.getItem('apix.quickStart.seen'),selected:!!localStorage.getItem('apix.selectedProject')})),unexpected);
    throw error;
  });await fits();
  for(let round=0;round<2;round++){
    await guide.locator('[data-trial]').click();
    await page.locator('#history li').first().waitFor();
    assert.equal(await page.locator('#history li').count(),1);
    assert.match(await page.locator('#source').innerText(),/price \+ count/);
    await page.locator('#next').click();await page.locator('#next').click();
    assert.match(await page.locator('#source').innerText(),/price \* count/);
    const exit=page.getByRole('link',{name:'退出试用，返回快速开始'});
    if(round===0)await exit.click();
    else {
      const {x,y}=await exit.evaluate(a=>{
        const r=a.getBoundingClientRect(),x=r.left+r.width/2,y=r.top+r.height/2;
        return {x,y,hit:document.elementFromPoint(x,y)===a};
      }).then(point=>{assert(point.hit);return point;});
      await page.mouse.click(x,y);
    }
    await guide.waitFor();
    assert.equal(new URL(page.url()).hash,'');
  }
  await guide.locator('[data-skip]').click();await page.reload();
  await page.waitForFunction(()=>document.querySelector('.provider-center')?.dataset.defaultModel!==undefined);
  assert.equal(await dialog.isVisible(),false);
  await open();await guide.locator('[data-question]').click();
  assert.match(await guide.innerText(),/请先打开项目/);
  await guide.locator('[data-agents]').click();await fits();
  await dialog.locator('[data-scan]').click();
  await dialog.getByText('已重新扫描本机 CLI').waitFor();
  assert.match(await dialog.innerText(),/登录未核实/);
  await dialog.getByText('快速开始',{exact:true}).click();await guide.locator('[data-model]').click();
  await page.locator('[data-provider-template="custom"]').click();
  const model=page.locator('[data-provider-form] [name=model]');
  assert(await model.evaluate(el=>{const r=el.getBoundingClientRect();return document.elementFromPoint(r.x+10,r.y+10)===el;}));
  assert.equal(await page.locator('[name=applyTarget] option[value=apix]').innerText(),'ApiX');
  await page.keyboard.press('Escape');await open();await guide.locator('[data-project]').click();
  await page.locator('#editor-dialog [name=path]').fill(app.project);
  await page.locator('#editor-dialog [name=name]').fill('固定离线项目');
  await page.locator('#editor-dialog [type=submit]').click();
  await page.locator('#editor-dialog').waitFor({state:'hidden'});
  await page.setViewportSize({width:1360,height:900});await open();await guide.locator('[data-question]').click();
  const input=page.locator('#assistant-input');
  assert.match(await input.inputValue(),/三句话/);
  await input.fill('已有草稿');await open();await guide.locator('[data-question]').click();
  assert.equal(await input.inputValue(),'已有草稿');
  await input.fill('');
  const projectId=await page.evaluate(()=>localStorage.getItem('apix.selectedProject'));
  const old=await app.request('/api/assistant/sessions',{projectId});
  await page.route('**/api/assistant/sessions/'+old.id,async route=>{
    const response=await route.fetch();
    await route.fulfill({response,json:{...await response.json(),pending:{id:'fixture',kind:'intent',question:'需要澄清'}}});
  });
  const restore=async()=>{
    await page.evaluate(id=>document.dispatchEvent(new CustomEvent('apix:open-assistant',{detail:id})),old.id);
    await page.locator('#assistant-open-request').waitFor();
  };
  await restore();await input.fill('澄清草稿');
  await open();await guide.locator('[data-question]').click();
  assert.match(await input.inputValue(),/三句话/);
  assert.equal(await page.locator('#assistant-open-request').count(),0);
  assert.equal(await page.evaluate(id=>localStorage.getItem('apix.assistant.'+id),projectId),null);
  await input.fill('');await restore();assert.equal(await input.inputValue(),'澄清草稿');
  const recipient=page.locator('#assistant-agent-select');
  await recipient.selectOption('runtime:codex');await input.fill('外部草稿');
  await open();await guide.locator('[data-question]').click();
  assert.equal(await recipient.inputValue(),'builtin');assert.match(await input.inputValue(),/三句话/);
  await recipient.selectOption('runtime:codex');assert.equal(await input.inputValue(),'外部草稿');
  await recipient.selectOption('builtin');
  let deny=false,release;
  const delayed=new Promise(resolve=>{release=resolve;});
  await page.route('**/api/projects/*/workflow',async route=>{
    if(deny){await delayed;return route.fulfill({status:403,json:{error:'fixture-denied'}});}
    return route.continue();
  });
  await page.route('**/api/projects/*/workflow',route=>route.fulfill({json:{}}),{times:1});
  await open();await guide.locator('[data-agents]').click();
  await dialog.getByText(/项目授权未核实/).first().waitFor();
  assert.equal(await dialog.locator('[data-start]').count(),0);
  await dialog.locator('[data-scan]').click();
  const codex=dialog.locator('article').filter({has:page.locator('[data-configure="runtime:codex"]')});
  await codex.getByText(/项目已授权/).waitFor();
  const project=(await app.request('/api/snapshot')).projects.find(p=>p.name==='固定离线项目');
  const base='/api/projects/'+project.id;
  const access=(await app.request(base+'/workflow')).executors.find(e=>e.id==='runtime:codex');
  const binding={id:access.id,identity:access.identity,version:access.version};
  await app.request(base+'/executors',{...binding,authorized:false});
  await dialog.locator('[data-scan]').click();await codex.getByText(/项目未授权/).waitFor();
  assert.match(await codex.innerText(),/已发现/);
  assert.equal(await codex.locator('[data-start]').count(),0);
  await app.request(base+'/executors',{...binding,authorized:true,version:access.version+1});
  await dialog.locator('[data-scan]').click();await codex.getByText(/项目已授权/).waitFor();
  await codex.locator('[data-start]').waitFor();
  deny=true;
  await dialog.locator('[data-scan]').click();await codex.getByText(/正在核实项目授权/).waitFor();
  assert.equal(await codex.locator('[data-start]').count(),0);
  release();await codex.getByText(/无权限查看项目授权/).waitFor();
  assert.equal(await codex.locator('[data-start]').count(),0);
  assert.doesNotMatch(await codex.innerText(),/可开始会话|fixture-denied/);
  deny=false;
  await dialog.locator('[data-policy]').click();
  await page.locator('#desktop-workflow').getByText('项目执行方式',{exact:true}).waitFor();
  await open();await guide.locator('[data-trial]').click();
  await page.waitForURL(app.origin+'/sandbox.html#quick-start');
  await page.getByText('修复购物车的小计',{exact:true}).waitFor();
  assert.deepEqual(unexpected,[]);assert.deepEqual(app.calls,[]);
  console.log('首次、跳过、重访、重扫、手填框命中、项目、待澄清与外部草稿隔离、慢请求和 403 通过，390×844 / 1360×900，无探测和发送');
}finally{await browser?.close();await app.close();}
