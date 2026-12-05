import assert from 'node:assert/strict';
import {isAbsolute} from 'node:path';
import {pathToFileURL} from 'node:url';
import {startDeliveryFixture} from '../../test/delivery-fixture.mjs';

const moduleName = process.env.APIX_PLAYWRIGHT_MODULE ?? 'playwright';
const {chromium} = await import(isAbsolute(moduleName) ? pathToFileURL(moduleName).href : moduleName);
const fixture = await startDeliveryFixture({legacy:false,startupMs:30000});
let browser;
try {
  browser = await chromium.launch({headless:true});
  const page = await browser.newPage({viewport:{width:1440,height:960}});
  const errors = [];
  page.on('pageerror',error=>errors.push(error.message));
  await fixture.authorize(page);
  await page.goto(fixture.origin);

  const workspace = page.locator('#page-workspace');
  const openWorkspace = () => page.getByRole('button',{name:'Agent 会话',exact:true}).click();
  await openWorkspace();
  const agent = workspace.getByLabel('会话 Agent');
  await agent.selectOption('runtime:codex');
  await workspace.getByLabel('任务内容').fill('第一条会话任务');
  await workspace.getByRole('button',{name:'提交本轮'}).click();
  const first = workspace.getByRole('button',{name:/第一条会话任务.*等待启动审批/});
  await first.waitFor();
  await workspace.getByRole('button',{name:'批准启动'}).click();
  const approval = page.locator('#confirm-dialog');
  await approval.waitFor();
  await approval.locator('#confirm-accept').click();
  await workspace.locator('#chat-list').getByText('Codex result: 第一条会话任务',{exact:false}).waitFor();
  await workspace.getByLabel('任务内容').fill('保留第一条会话的草稿');

  await workspace.getByRole('button',{name:'新建会话'}).click();
  await agent.selectOption('runtime:codex');
  await workspace.getByLabel('任务内容').fill('第二条会话任务');
  await workspace.getByRole('button',{name:'提交本轮'}).click();
  await workspace.getByRole('button',{name:/第二条会话任务.*等待启动审批/}).waitFor();
  await workspace.getByRole('button',{name:/第一条会话任务.*已完成/}).click();
  assert.equal(await agent.inputValue(),'runtime:codex');
  assert(await agent.isDisabled(),'已存在的会话绑定原 Agent');
  assert.equal(await workspace.getByLabel('任务内容').inputValue(),'保留第一条会话的草稿');
  assert.equal(await workspace.locator('#chat-list').getByText('第二条会话任务').count(),0);
  await workspace.getByRole('button',{name:'查看事件'}).click();
  await page.locator('#task-details-dialog[open]').waitFor();
  await page.keyboard.press('Escape');

  await workspace.getByRole('button',{name:'运行记录'}).click();
  await page.locator('#run-filter').selectOption('approval');
  assert.equal(await page.locator('#task-list .mission-card').count(),1);
  assert.match(await page.locator('#task-list').innerText(),/第二条会话任务/);
  await page.locator('#task-list').getByRole('button',{name:'查看对话与事件'}).click();
  await workspace.getByRole('button',{name:'批准启动'}).waitFor();
  assert.equal(await workspace.locator('#conversation-name').innerText(),'第二条会话任务');

  await page.reload();
  await openWorkspace();
  await workspace.getByRole('button',{name:'批准启动'}).waitFor();
  await page.setViewportSize({width:390,height:844});
  assert(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1));
  assert.deepEqual(errors,[]);
  const state = await fixture.request('/api/snapshot');
  assert.equal(state.employees.length,0);
  assert.equal(state.conversations.length,2);
  console.log('通过 Agent 会话浏览器回归，覆盖创建、审批、切换、事件、运行筛选与刷新恢复。');
} finally {
  await browser?.close();
  await fixture.close();
}
