import assert from 'node:assert/strict';
import {join} from 'node:path';
import {chromium} from 'playwright';
import {startDeliveryFixture} from '../../test/delivery-fixture.mjs';
import {useProfessionalMode} from './professional-mode.mjs';

const app = await startDeliveryFixture({startupMs: 60000});
let browser;
try {
  browser = await chromium.launch({channel:'msedge', args:['--disable-background-networking','--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1']});
  const page = await browser.newPage({serviceWorkers:'block', reducedMotion:'reduce'});
  const errors = [], writes = [];
  const state = {revision:0, paused:false, sessionsStopped:0, requested:0, cancelled:0, exited:0, unknown:0};
  page.on('pageerror', error => errors.push(error.message));
  page.on('dialog', dialog => dialog.accept());
  page.setDefaultTimeout(10000);
  await page.route('**/*', route => {
    const url = new URL(route.request().url());
    if (url.origin !== app.origin) return route.abort();
    if (url.pathname.startsWith('/api/execution-control/')) {
      const op = url.pathname.split('/').at(-1);
      if (op !== 'status') {
        writes.push(op);
        state.paused = op === 'stop';
        state.revision++;
      }
      return route.fulfill({json:state});
    }
    return route.continue();
  });
  await app.authorize(page);
  await page.goto(app.origin);
  await page.locator('body[data-workspace-mode="simple"] #workspace-mode').waitFor();
  const stop = page.locator('#global-emergency-stop');
  // 分支联调从指定构建读取真实模块，集成后直接验证页面已挂载的控件。
  if (!await stop.count() && process.env.APIX_CONTROLS_DIST) {
    for (const file of ['launch-controls.js','launch-path.js']) {
      await page.route(app.origin+'/nav-test/'+file, route => route.fulfill({path:join(process.env.APIX_CONTROLS_DIST,file), contentType:'text/javascript'}));
    }
    await page.evaluate(async () => (await import('/nav-test/launch-controls.js')).mountLaunchControls());
  }
  await stop.waitFor();
  for (const mode of ['simple','pro']) {
    if (mode === 'pro') await useProfessionalMode(page);
    for (const width of [1366,768,390,320]) {
      await page.setViewportSize({width,height:800});
      for (const paused of [false,true]) {
        const toolbar = page.locator('.workspace-toolbar');
        const controls = mode === 'simple' ? '.task-path button:visible' : '.workspace-view-switch button:visible';
        assert.equal(await toolbar.locator(controls).count(), mode === 'simple' ? 3 : 4);
        assert.ok(await page.locator('#workspace-mode').isVisible());
        assert.ok(await stop.isVisible());
        assert.match(await stop.innerText(), paused ? /恢复/ : /紧急停止/);
        if (paused) {
          await toolbar.locator(mode === 'simple' ? '[data-task-path="progress"]' : '[data-workspace-view-target="B"]').click();
          if (width < 768) await page.locator('#navigation-toggle').waitFor();
        }
        const issues = await page.locator('.workspace-toolbar').evaluate(bar => {
          const buttons = [...bar.querySelectorAll('button')].filter(b=>b.checkVisibility());
          return buttons.filter(b=>{
            const r=b.getBoundingClientRect();
            return r.left<0 || r.right>innerWidth || r.bottom>bar.getBoundingClientRect().bottom || !b.contains(document.elementFromPoint(r.x+r.width/2,r.y+r.height/2));
          }).map(b=>b.id||b.textContent);
        });
        assert.deepEqual(issues, [], `${mode} ${width}px ${issues.join(',')}`);
        if (paused) {
          await stop.press('Enter');
          await page.getByRole('button',{name:'确认恢复调度'}).click();
        } else await stop.click();
        await page.locator('#global-emergency-stop:enabled').filter({hasText:paused?/紧急停止/:/恢复/}).waitFor();
      }
      await page.locator('.workspace-toolbar').locator(mode === 'simple' ? '[data-task-path="start"]' : '[data-workspace-view-target="A"]').click();
      console.log(mode,width,'stop/resume OK');
    }
  }
  assert.deepEqual(writes, Array(8).fill(['stop','resume']).flat());
  assert.deepEqual(errors, []);
} finally {
  await browser?.close();
  await app.close();
}
