import assert from 'node:assert/strict';
import {chromium} from 'playwright';
import {startDeliveryFixture} from '../../test/delivery-fixture.mjs';
import {seedRelay} from '../../test/task-relay-fixture.mjs';

const h = await startDeliveryFixture({startupMs:60000, requestMs:30000});
let browser;
try {
  const employeeId = await seedRelay(h);
  browser = await chromium.launch({channel:process.env.APIX_BROWSER_CHANNEL || 'msedge', headless:true}).catch(() => chromium.launch());
  const page = await browser.newPage();
  page.setDefaultTimeout(15000);
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  await h.authorize(page);
  await page.addInitScript(id => localStorage.setItem('apix.selectedProject',id),h.projectId);
  await page.goto(h.origin);
  await page.locator('#task-feedback-open').waitFor();
  await page.evaluate(() => document.dispatchEvent(new CustomEvent('apix:board-select-task',{detail:{taskId:'relay-source'}})));
  const retry = page.locator('[data-wv-action="recovery-retry"]');
  await page.locator('[data-wv-retry-employee]').selectOption(employeeId);
  await retry.click();
  const dialog = page.locator('.task-relay-dialog');
  const area = dialog.locator('textarea');
  assert.doesNotMatch(await area.inputValue(), /fixtureValue/);
  await dialog.getByText('取消').click();
  assert.equal((await h.request('/api/tasks/relay-source/recovery-state')).supersedingTaskId,null);
  await retry.click();
  await area.fill('只检查加法并补测');
  const send = dialog.getByText('授权接力');
  assert.ok(await send.isDisabled());
  await dialog.getByRole('checkbox').check();
  await send.click();
  await page.getByText('回看来源任务').click();
  await page.getByText('查看接手任务').click();
  await page.locator('.wv-task-prompt').filter({hasText:'只检查加法并补测'}).waitFor();
  assert.deepEqual(errors,[]);
  console.log('接力预览、取消、授权、来源与交付回看通过');
} finally {
  await browser?.close();
  await h.close();
}
