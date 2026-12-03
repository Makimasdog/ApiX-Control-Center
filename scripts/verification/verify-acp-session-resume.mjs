import assert from 'node:assert/strict';
import {resolve,join,isAbsolute} from 'node:path';
import {pathToFileURL} from 'node:url';
import {startDeliveryFixture} from '../../test/delivery-fixture.mjs';

// ACP 历史续跑入口的浏览器验收：从「任务与员工」进入，确认按钮可见、对话框可打开、
// 且普通模式（legacy:false）下入口真的能拿到 ACP 员工的会话列表。
const moduleName=process.env.APIX_PLAYWRIGHT_MODULE??'playwright';
const {chromium}=await import(isAbsolute(moduleName)?pathToFileURL(moduleName).href:moduleName);
const fixture=await startDeliveryFixture({legacy:false,startupMs:30000});
let browser;
try{
  const employee=(await fixture.request('/api/employees',{name:'ACP 浏览器员工',runtime:'codex',role:'只读核查'})).id;
  await fixture.request('/api/employees/'+employee+'/acp-provider',{name:'本地 ACP 夹具',command:process.execPath,args:[resolve('test/fake-acp-agent.mjs')]});
  await fixture.request('/api/employees/'+employee+'/runtime-settings',{expectedVersion:0,backend:'acp',acknowledgeExperimental:true});
  await fixture.request('/api/permissions',{projectId:fixture.projectId,subject:employee,mode:'full_access',version:0});

  browser=await chromium.launch({headless:true});
  const page=await browser.newPage({viewport:{width:1440,height:960}}),errors=[];
  page.on('pageerror',e=>errors.push(e.message));
  await fixture.authorize(page);await page.goto(fixture.origin);

  await page.locator('#sidebar-more-popover > summary').click();
  await page.locator('.nav-item[data-page-target="missions"]').click();
  const entry=page.locator('#acp-resume');
  await entry.waitFor({state:'visible'});
  assert.equal(await entry.isVisible(),true,'ACP 历史续跑入口应可见');
  await entry.click();
  const dialog=page.locator('#acp-resume-dialog');
  await dialog.waitFor({state:'visible'});
  await page.waitForFunction(()=>document.querySelector('#acp-resume-form select[name=employeeId]')?.options.length>0);
  assert.equal(await page.locator('#acp-resume-form select[name=employeeId] option').count(),1,'只列出可续跑的 ACP 员工');
  await page.locator('#acp-resume-query').click();
  await page.waitForFunction(()=>document.querySelector('#acp-resume-status')?.textContent?.startsWith('会话目录：'));
  assert.match(await page.locator('#acp-resume-status').textContent(),/会话目录：/, '应显示会话目录与审批提示');
  await page.locator('#acp-resume-form textarea[name=prompt]').fill('浏览器续跑任务');
  await page.locator('#acp-resume-submit').click();
  await page.waitForFunction(()=>!document.querySelector('#acp-resume-dialog')?.open);
  const workspace=page.locator('#page-workspace');
  await workspace.getByText('已导入 ACP 会话',{exact:true}).waitFor();
  await workspace.getByRole('button',{name:'批准启动',exact:true}).waitFor();
  await workspace.getByRole('button',{name:'运行记录',exact:true}).click();
  assert.match(await page.locator('#task-list').innerText(),/浏览器续跑任务/);
  assert.equal(errors.length,0,errors.join('\n'));
  console.log('ACP 历史续跑浏览器入口验收通过');
}finally{
  await browser?.close();
  await fixture.close();
}
