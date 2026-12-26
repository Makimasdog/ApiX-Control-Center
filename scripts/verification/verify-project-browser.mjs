import assert from 'node:assert/strict';
import {mkdir,writeFile} from 'node:fs/promises';
import {join,resolve,isAbsolute} from 'node:path';
import {pathToFileURL} from 'node:url';
import {startDeliveryFixture} from '../../test/delivery-fixture.mjs';
import {startNpmFixture} from '../../test/npm-service-fixture.mjs';
const moduleName=process.env.APIX_PLAYWRIGHT_MODULE??'playwright';
const {chromium}=await import(isAbsolute(moduleName)?pathToFileURL(moduleName).href:moduleName);
const output=resolve('.tmp/verification/project-browser');await mkdir(output,{recursive:true});
const reports=[],browser=await chromium.launch({headless:true});
try{
 for(const kind of ['delivery','npm']){
  const h=await(kind==='npm'?startNpmFixture():startDeliveryFixture({startupMs:30000}));
  const context=await browser.newContext({viewport:{width:1440,height:1000}}),page=await context.newPage(),errors=[];
  page.on('pageerror',error=>errors.push(error.message));
  try{
   const session=await h.request('/api/assistant/sessions',{projectId:h.projectId});
   await page.addInitScript(({project,id})=>{
     localStorage.setItem('apix.selectedProject',project);
     localStorage.setItem('apix.assistant.'+project,id);
   },{project:h.projectId,id:session.id});await h.authorize(page);await page.goto(h.origin);
   await page.locator('#assistant-input').waitFor();
   await page.waitForFunction(()=>document.querySelector('#assistant-status')?.textContent==='等待消息');
   // 提升到「自动执行」会弹一次确认：只接受文案正确的那个弹窗，其余一律拒绝。
   const {watchEscalationConfirm}=await import('./escalation-dialog.mjs');
   watchEscalationConfirm(page);
   await page.locator('#assistant-execution-mode').selectOption('full_access');
   await page.locator('#assistant-details').click();
   if(kind==='npm'){
    await page.locator('#npm-diagnose').click();await page.waitForFunction(()=>document.querySelector('#npm-diagnosis')?.textContent.includes('需要批准'));
    await page.locator('#npm-proposal input[name=paths]').fill('src');await page.locator('#npm-proposal input[name=network]').uncheck();await page.locator('#npm-proposal button').click();
    await page.locator('#npm-approve').click();await page.waitForFunction(()=>document.querySelector('#npm-plan')?.textContent.startsWith('已批准'));
    assert.deepEqual(h.calls.filter(call=>call.phase!=='connection_test'),[]);
   }
   await page.locator('#assistant-input').fill('修复加法，实际运行检查，保留用户内容并交付');await page.locator('#assistant-form button[type=submit]').click();
   if(kind==='delivery'){
    await page.locator('#assistant-open-request').waitFor();
    assert.equal(await page.locator('#assistant-dialog[open]').count(),0);
    await page.locator('#assistant-open-request').click();
    await page.locator('#assistant-approve').click();
   }
   await page.waitForFunction(()=>document.querySelector('#assistant-status')?.textContent==='本轮完成',{}, {timeout:120000});
   const current=async()=>{const sessions=await h.request('/api/assistant/sessions?projectId='+h.projectId);return h.request('/api/assistant/sessions/'+sessions[0].id);};
   let s=await current();assert.equal(s.verificationStatus,'verified');assert.equal(s.review.latestDelivery.version,1);
   assert((await page.locator('[data-reviewed-delivery]').innerText()).includes('src/add.cjs'));
   if(kind==='delivery'){
    // The real frozen diff carries @@ line N @@ and + - ' ' prefixes; rows are decorated and stay copyable.
    const frozen=s.review.latestDelivery.netChanges.find(f=>f.path==='src/add.cjs').diff,pre=page.locator('[data-reviewed-delivery] pre.delivery-diff');
    assert.match(frozen,/^@@ line \d+ @@\n/);
    await page.evaluate(()=>document.querySelector('[data-reviewed-delivery] details').open=true);
    await pre.waitFor({state:'visible'});
    assert.equal(await pre.textContent(),frozen);
    const kinds=await pre.locator('.delivery-diff-line').evaluateAll(elements=>elements.map(element=>element.classList.contains('delivery-diff-add')?'add':element.classList.contains('delivery-diff-del')?'del':'context'));
    assert.equal(kinds[0],'context');assert.deepEqual([...new Set(kinds)].sort(),['add','context','del']);
   }
   if(kind==='npm'){
    assert(s.events.some(e=>e.kind==='tool_result'&&e.body.tool==='read_output'));
    assert.equal(s.review.latestDelivery.verification.checks[0].npmValidation.status,'passed');
   }
   const originalSession=s.id,originalTask=s.review.task.id;
   const card=page.locator('#assistant-delivery article').first();
   await card.getByRole('button',{name:'继续修改',exact:true}).click();
   assert(await page.locator('#delivery-feedback').evaluate(field=>field===document.activeElement));
   await page.locator('#delivery-feedback').fill('补充修复注释并再次验证');await page.locator('[data-delivery-action=request_changes]').click();
   await page.waitForFunction(()=>document.querySelector('[data-reviewed-delivery] h4')?.textContent.includes('已请求修改'));
   if(kind==='npm')await page.locator('#delivery-feedback').fill('');
   await card.getByRole('button',{name:'继续修改',exact:true}).click();
   await page.waitForFunction(()=>document.querySelector('[data-reviewed-delivery] h4')?.textContent.includes('v2'),{}, {timeout:120000});
   s=await current();assert.equal(s.verificationStatus,'verified');assert.equal(s.review.latestDelivery.version,2);assert.equal(s.review.task.id,originalTask);
   const acceptedId=s.review.latestDelivery.id;await page.locator('[data-delivery-action=accept]').click();
   await page.waitForFunction(()=>document.querySelector('[data-reviewed-delivery] h4')?.textContent.includes('已验收'));
   await page.reload();await page.locator('[data-reviewed-delivery]').waitFor({state:'attached'});
   if(!await page.locator('[data-reviewed-delivery]').isVisible())await page.locator('#assistant-details').click();
   assert((await page.locator('[data-reviewed-delivery] h4').innerText()).includes('已验收'));
   if(kind==='delivery'){
    await card.getByRole('button',{name:'开始下一项任务'}).click();
    const goal=page.getByRole('textbox',{name:'下一任务目标'});
    assert(await goal.evaluate(field=>field===document.activeElement));
    await goal.fill('仅新增说明');
    const [submitted]=await Promise.all([
      page.waitForResponse(response=>response.request().method()==='POST'&&response.url().endsWith('/channel-messages')),
      page.locator('#assistant-task-form button[type=submit]').click(),
    ]);
    assert.equal(submitted.status(),200,await submitted.text());
    const followup=await current();
    const finished=await h.idle(followup.id);
    assert.equal(finished.status,'completed',JSON.stringify(finished.events.slice(-3)));
    await page.waitForFunction(()=>document.querySelector('[data-reviewed-delivery]')?.textContent.includes('src/note.md'));
    s=await current();assert.equal(s.id,originalSession);assert.notEqual(s.review.task.id,originalTask);assert.equal(s.review.task.description,'仅新增说明');assert.deepEqual(s.review.latestDelivery.netChanges.map(f=>f.path),['src/note.md']);
    const history=page.locator('[data-delivery-history="'+acceptedId+'"]');await page.locator('#assistant-delivery details').filter({has:history}).locator('summary').first().click();
    await history.click();await page.waitForFunction(()=>document.querySelector('#delivery-history-view')?.textContent.includes('验收'));
    // The read-only historical version renders the same decorated diff; review actions are removed while frozen-file reads stay.
    await page.locator('#delivery-history-view details summary').first().click();
    const historicalDiff=page.locator('#delivery-history-view pre.delivery-diff');
    assert.equal(await historicalDiff.locator('.delivery-diff-line.delivery-diff-del, .delivery-diff-line.delivery-diff-add').count()>0,true);
    const frozenVersion=await h.request('/api/assistant/sessions/'+s.id+'/deliveries/'+acceptedId);
    assert.equal(await historicalDiff.textContent(),frozenVersion.netChanges[0].diff);
    assert.equal(await page.locator('#delivery-history-view [data-delivery-action], #delivery-history-view #delivery-next-task, #delivery-history-view #delivery-continue, #delivery-history-view label').count(),0);
    assert.equal(await page.locator('#delivery-history-view [data-delivery-file]').count(),2);
   }
   for(const width of [1440,390]){await page.setViewportSize({width,height:1000});assert(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+2));await page.screenshot({path:join(output,kind+'-'+width+'.png'),animations:'disabled'});}
   assert.deepEqual(errors,[]);reports.push({kind,passed:true,checks:['real-browser-submit','verified-delivery','feedback','revision-v2','accept','reload','responsive',...(kind==='delivery'?['second-task-net-diff','historical-acceptance']:['offline-npm-approval','failed-check-log-read','npm-copy-verification'])],paidModelCalls:0,localProtocolCalls:h.calls.length});
  }catch(error){await page.screenshot({path:join(output,kind+'-failed.png')}).catch(()=>{});throw error;}
  finally{await context.close();await h.close();}
 }
 await writeFile(join(output,'report.json'),JSON.stringify({reports},null,2));console.log(JSON.stringify({reports,output}));
}finally{await browser.close();}
