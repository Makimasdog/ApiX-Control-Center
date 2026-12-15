import assert from 'node:assert/strict';
import {isAbsolute,join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {git} from '../../src/projects/git.mjs';
import {startDeliveryFixture} from '../../test/delivery-fixture.mjs';

const moduleName = process.env.APIX_PLAYWRIGHT_MODULE ?? 'playwright';
const {chromium} = await import(isAbsolute(moduleName) ? pathToFileURL(moduleName).href : moduleName);
const h = await startDeliveryFixture({name:'Alpha',startupMs:45000});
let browser;
try {
  await git(h.project,['init','-b','main']);
  await git(h.project,['-c','user.name=test','-c','user.email=test@example.org','commit','--allow-empty','-m','base']);
  const beta = await h.request('/api/projects',{name:'Beta',path:join(h.project,'src')});
  await h.request('/api/permissions',{projectId:h.projectId,subject:'runtime:codex',mode:'ask_approval',version:0});
  const turn = await h.request('/api/agent-sessions/turns',{projectId:h.projectId,conversationId:null,agentId:'runtime:codex',prompt:'Alpha 待审批'});
  browser = await chromium.launch({headless:true});
  const page = await browser.newPage();
  const errors = [];
  page.on('pageerror',error=>errors.push(error.message));
  page.setDefaultTimeout(10000);
  await h.authorize(page);
  await page.addInitScript(id=>localStorage.setItem('apix.selectedProject',id),h.projectId);
  await page.goto(h.origin);
  const panel = page.locator('#project-organizer');
  const activity = page.locator('#activity-insights');
  const tools = page.locator('.session-tools');
  const click = selector=>page.locator(selector).click();
  async function sidebar(selector) {
    if(await page.locator('#main-navigation').evaluate(el=>el.inert)) await click('#navigation-toggle:visible, #assistant-menu:visible');
    await click(selector);
  }
  async function check(dialog) {
    await dialog.waitFor();
    assert(await dialog.evaluate(el=>el.scrollWidth<=el.clientWidth+1),await dialog.getAttribute('id') ?? 'session-tools');
  }
  for(const width of [1440,390]) {
    await page.setViewportSize({width,height:844});
    for(const id of ['agent-center','agent-navigator']) {
      await sidebar(`#${id}-open`);
      await page.locator(`#${id}`).waitFor();
      await page.keyboard.press('Escape');
      await page.locator(`#${id}`).waitFor({state:'hidden'});
    }
    await sidebar('[data-mode-jump="workspace"]');
    await click('#open-templates');
    await check(tools);
    await tools.getByLabel('模板名称').fill('仅 Alpha');
    await tools.getByLabel('启动外部 Agent').selectOption('runtime:codex');
    await tools.getByLabel('任务内容').fill('项目独有');
    await tools.getByText('保存模板').click();
    await tools.getByText('关闭').click();
    await click('#open-split');
    await check(tools);
    assert.equal(await tools.getByLabel('左栏会话').inputValue(),turn.conversationId);
    await tools.getByLabel('右栏会话').selectOption(turn.conversationId);
    await tools.getByLabel('右栏任务').fill('草稿');
    await tools.getByText('关闭').click();
    await sidebar('#project-organizer-open');
    await panel.locator(`[data-project="${h.projectId}"] [data-trees]`).click();
    await panel.getByLabel('新分支名').waitFor();
    await check(panel);
    await panel.locator('[data-back]').click();
    await panel.locator(`[data-switch="${beta.id}"]`).click();
    await panel.waitFor({state:'hidden'});
    await sidebar('[data-mode-jump="workspace"]');
    await click('#open-templates');
    assert.equal(await tools.getByLabel('任务内容').inputValue(),'');
    await tools.getByText('关闭').click();
    await click('#open-split');
    assert.equal(await tools.getByLabel('左栏会话').locator('option').count(),1);
    await tools.getByText('关闭').click();
    await sidebar('#activity-open');
    await activity.getByText('所选范围暂无活动。').waitFor();
    assert.equal(await activity.locator('select').inputValue(),beta.id);
    await activity.locator('select').selectOption(h.projectId);
    await activity.getByText('查看任务').first().waitFor();
    await check(activity);
    await activity.getByText('查看任务').first().click();
    await page.locator('#chat-list').getByText('Alpha 待审批').first().waitFor();
    assert.equal(await page.locator('#workspace-project').inputValue(),h.projectId);
    console.log(width,'联合入口与跨项目回跳通过');
  }
  assert.deepEqual(errors,[]);
} finally {
  await browser?.close();
  await h.close();
}
