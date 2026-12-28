import {useProfessionalMode} from './professional-mode.mjs';
import assert from 'node:assert/strict';
import {isAbsolute} from 'node:path';
import {pathToFileURL} from 'node:url';
import {startDeliveryFixture} from '../../test/delivery-fixture.mjs';

const moduleName = process.env.APIX_PLAYWRIGHT_MODULE ?? 'playwright';
const {chromium} = await import(isAbsolute(moduleName) ? pathToFileURL(moduleName).href : moduleName);
const fixture = await startDeliveryFixture({legacy:false,startupMs:30000});
let browser;
try {
  await fixture.request('/api/permissions',{projectId:fixture.projectId,subject:'runtime:codex',mode:'ask_approval',version:0});
  browser = await chromium.launch({headless:true});
  const page = await browser.newPage({viewport:{width:1440,height:960}});
  const errors = [];
  page.on('pageerror',error=>errors.push(error.message));
  await fixture.authorize(page);
  await page.goto(fixture.origin);
  await useProfessionalMode(page);

  const workspace = page.locator('#page-workspace');
  const openWorkspace = () => page.getByRole('button',{name:'外部直聊',exact:true}).click();
  const createDevTask = async (agentId, prompt) => {
    await workspace.getByRole('button',{name:'发起开发任务'}).click();
    const dialog = page.locator('.dc-dev-task-dialog[open]');
    await dialog.locator('select[name="agent"]').selectOption(agentId);
    await dialog.locator('textarea[name="prompt"]').fill(prompt);
    await dialog.getByRole('button',{name:'创建开发任务'}).click();
    await dialog.waitFor({state:'hidden'});
    await workspace.locator(`[data-select-conversation]`).first().waitFor();
  };
  await openWorkspace();
  await createDevTask('runtime:codex', '第一条会话任务');
  const agent = workspace.getByLabel('会话外部 Agent');
  const hint = workspace.locator('#session-agent-status');
  await workspace.locator('[data-select-conversation]').first().waitFor();
  await workspace.getByRole('button',{name:'批准启动'}).click();
  const approval = page.locator('#confirm-dialog');
  await approval.waitFor();
  await approval.locator('#confirm-accept').click();
  await workspace.locator('#chat-list').getByText('Codex result: 第一条会话任务',{exact:false}).waitFor();
  await workspace.getByLabel('任务内容').fill('保留第一条会话的草稿');

  await createDevTask('runtime:codex', '第二条会话任务');
  await workspace.getByRole('button',{name:/第二条会话任务.*等待启动审批/}).waitFor();
  await workspace.locator('[data-select-conversation]').filter({hasText:'第一条会话任务'}).click();
  assert.equal(await agent.inputValue(),'runtime:codex');
  assert(await agent.isDisabled(),'已存在的会话绑定原 Agent');
  assert.equal(await workspace.getByLabel('任务内容').inputValue(),'保留第一条会话的草稿');
  assert.equal(await workspace.locator('#chat-list').getByText('第二条会话任务').count(),0);
  await workspace.locator('[data-view-task]').first().click();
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
  const other=await fixture.request('/api/projects',{name:'Beta',path:fixture.project+'/src'});
  await fixture.request(`/api/projects/${other.id}/execution`,{version:0,paused:true});
  await fixture.request('/api/permissions',{projectId:other.id,subject:'runtime:claude',mode:'read_only',version:0});
  await page.setViewportSize({width:1440,height:960});
  await page.locator('#workspace-project').selectOption(other.id);
  await page.waitForTimeout(1700);
  await createDevTask('runtime:codex', '暂停期间自动入队');
  await workspace.locator('#chat-list').getByText('排队中').first().waitFor();
  assert.match(await workspace.locator('#chat-list').innerText(),/暂停/);
  assert.equal(await workspace.getByRole('button',{name:'批准启动'}).count(),0);
  assert.deepEqual(errors,[]);
  console.log('通过 外部直聊浏览器回归，覆盖创建、审批、切换、事件、运行筛选与刷新恢复。');
} finally {
  await browser?.close();
  await fixture.close();
}
