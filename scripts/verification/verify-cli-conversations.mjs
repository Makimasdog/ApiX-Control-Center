import assert from 'node:assert/strict';
import {isAbsolute} from 'node:path';
import {pathToFileURL} from 'node:url';
import {cliFixture} from '../../test/cli-fixture.mjs';

const moduleName=process.env.APIX_PLAYWRIGHT_MODULE??'playwright';
const {chromium}=await import(isAbsolute(moduleName)?pathToFileURL(moduleName).href:moduleName);
const browser=await chromium.launch({headless:true,channel:process.env.APIX_BROWSER_CHANNEL});
let h;
try {
  h=await cliFixture();
  const page=await browser.newPage({viewport:{width:1520,height:860}});
  page.setDefaultTimeout(12000);
  const errors=[];
  page.on('pageerror',error=>errors.push(error.message));
  await h.authorize(page);
  await page.addInitScript(id=>localStorage.setItem('apix.selectedProject',id),h.projectId);
  await page.goto(h.origin);
  const pane=page.locator('.terminal-pane:not([hidden])');
  const input=pane.locator('.cli-compose input');
  const log=pane.locator('.cli-transcript');
  const open=async()=>{
    await page.locator('#assistant-bot').click();
    await page.locator('#workspace-cli').click();
    await page.locator('#bot-quick').waitFor({state:'hidden'});
    assert.equal(await page.locator('#bot-dialog[open]').count(),0);
    await page.locator('.cli-records button').filter({hasText:'历史消息 demo'}).waitFor();
    assert.doesNotMatch(await page.locator('.cli-records').textContent(),/foreign/);
    await page.getByRole('button',{name:'新建 OMP',exact:true}).click();
    await pane.locator('.xterm-rows').getByText(/READY/).first().waitFor();
    return (await pane.locator('.xterm-rows').textContent()).match(/READY\s+(\d+)/)[1];
  };
  async function send(text){await input.fill(text);await input.press('Enter');}
  const first=await open();
  await send('第一条独立消息');
  await log.getByText(`REPLY ${first} 第一条独立消息`).waitFor();
  const second=await open();
  assert.notEqual(first,second);
  await send('second-only');
  await log.getByText(`REPLY ${second} second-only`).waitFor();
  assert.doesNotMatch(await log.textContent(),/第一条/);
  await page.locator('[data-tab="terminal:1"]').click();
  await send('/help');
  await pane.getByRole('button',{name:'聊天',exact:true}).click();
  await log.getByText(`REPLY ${first} /help`).waitFor();
  assert.doesNotMatch(await log.textContent(),/second-only/);
  await page.locator('[data-dismiss="terminal:1"]').click();
  await page.locator('#assistant-bot').click();
  await page.locator('#workspace-cli').click();
  await page.locator('.cli-records button').filter({hasText:'第一条独立消息'}).click();
  await log.getByText(`REPLY ${first} /help`).waitFor();
  await send('continued');
  await log.getByText(/REPLY \d+ continued/).waitFor();
  assert.doesNotMatch(await log.textContent(),/second-only/);
  assert.deepEqual(errors,[]);
  console.log('双 OMP 进程、中文消息、斜杠切换、历史恢复与续聊通过');
} finally {
  await browser.close();
  await h?.close();
}
