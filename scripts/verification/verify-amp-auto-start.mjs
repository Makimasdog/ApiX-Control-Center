import assert from 'node:assert/strict';
import {writeFile} from 'node:fs/promises';
import {isAbsolute,join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {startDeliveryFixture} from '../../test/delivery-fixture.mjs';

// 只用隔离的标准输入/输出夹具，绝不启动本机 Amp 或发送外部请求。
const moduleName=process.env.APIX_PLAYWRIGHT_MODULE??'playwright';
const {chromium}=await import(isAbsolute(moduleName)?pathToFileURL(moduleName).href:moduleName);
const runtimeEntries={};
const app=await startDeliveryFixture({name:'deep_learning_notes',runtimeEntries,startupMs:45000,setup:async project=>{
  runtimeEntries.APIX_AMP_ENTRY=join(project,'..','local-amp.mjs');
  await writeFile(runtimeEntries.APIX_AMP_ENTRY,`let task='';for await(const chunk of process.stdin)task+=chunk;
    if(!process.argv.includes('--execute')||!task.includes('hello'))process.exit(2);
    console.log('amp-local-success');`);
}});
let browser;
try {
  browser=await chromium.launch({headless:true,channel:process.env.APIX_BROWSER_CHANNEL});
  const page=await browser.newPage({viewport:{width:1024,height:1012}});
  page.setDefaultTimeout(15000);
  const approvals=[],errors=[];
  page.on('request',r=>{if(r.method()==='POST' && r.url().includes('/api/approvals/'))approvals.push(r.url());});
  page.on('pageerror',err=>errors.push(err.message));
  await app.authorize(page);
  await page.goto(app.origin);
  await page.locator('[data-mode-jump="workspace"]').click();
  await page.locator('#session-agent').selectOption('runtime:amp');
  const panel=page.locator('#page-workspace');
  const conversation=[];
  for(const prompt of ['hello','hello again']) {
    const response=page.waitForResponse(r=>r.url().endsWith('/api/agent-sessions/turns')&&r.request().method()==='POST');
    await page.locator('#chat-input').fill(prompt);
    await panel.getByRole('button',{name:'提交本轮'}).click();
    const created=await (await response).json();
    assert.equal(created.status,'queued','完全访问下提交后应自动进入队列');
    conversation.push(created.conversationId);
    await panel.locator('#chat-list').getByText(/amp-local-success/).nth(conversation.length-1).waitFor();
    const snapshot=await app.request('/api/snapshot');
    const task=snapshot.tasks.find(t=>t.id===created.taskId);
    assert.equal(task.status,'completed');
    assert.equal(snapshot.approvals.find(a=>a.task_id===task.id).status,'approved');
    assert.equal(snapshot.runs.filter(r=>r.task_id===task.id).length,1);
    assert.equal((await app.request(`/api/projects/${app.projectId}/decision-gates`)).visible.filter(g=>g.taskId===task.id).length,0);
    assert.doesNotMatch(await panel.innerText(),/每轮启动需审批|等待启动审批|等待你审批启动|批准启动/);
  }
  assert.equal(conversation[0],conversation[1]);
  assert.deepEqual(approvals,[]);
  assert.deepEqual(errors,[]);
  console.log('Amp hello 首轮及续轮均自动完成，手动批准请求 0，重复运行 0，待审批卡片 0。');
} finally {await browser?.close();await app.close();}
