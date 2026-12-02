import assert from 'node:assert/strict';
import {truncate,writeFile} from 'node:fs/promises';
import {isAbsolute,join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {startDeliveryFixture} from '../../test/delivery-fixture.mjs';

const moduleName=process.env.APIX_PLAYWRIGHT_MODULE??'playwright';
const {chromium}=await import(isAbsolute(moduleName)?pathToFileURL(moduleName).href:moduleName);
const h=await startDeliveryFixture({startupMs:30000,requestMs:30000,decide:()=>({action:'finish',outcome:'completed',message:'已整理项目说明'})});
let browser;
try{
  const file=join(h.project,'large.bin');
  await writeFile(file,'');
  await truncate(file,256*1024*1024+1);
  const {id}=await h.request('/api/assistant/sessions',{projectId:h.projectId});
  browser=await chromium.launch({headless:true});
  const page=await browser.newPage({viewport:{width:1440,height:1000}});
  await h.authorize(page);
  await page.addInitScript(({projectId,id})=>{
    localStorage.setItem('apix.selectedProject',projectId);
    localStorage.setItem('apix.assistant.'+projectId,id);
  },{projectId:h.projectId,id});
  await page.goto(h.origin);
  const input=page.locator('#assistant-input');
  const recovery=page.locator('#assistant-resume-bar');
  const button=recovery.locator('#assistant-resume');
  await input.fill('核对项目范围');
  await page.locator('#assistant-form button[type="submit"]').click();
  await recovery.getByText(/交付待核对.*256 MiB/).waitFor();
  assert(await button.isHidden());
  assert(await input.isEnabled());
  assert.equal(h.calls.length,1);
  await h.request(`/api/assistant/sessions/${id}/stop`,{});
  await recovery.getByText('任务已停止',{exact:true}).waitFor();
  const stopped=page.waitForEvent('dialog').then(async dialog=>{
    try{assert.match(dialog.message(),/原命令已停止/);}finally{await dialog.dismiss();}
  });
  await Promise.all([stopped,button.click()]);
  console.log('通过：交付待核对显示原因、隐藏恢复按钮，主动停止仍需确认。');
}finally{await browser?.close();await h.close();}
