// 视觉对比截图：明暗 × 1440/390 × 五个路由，改前/改后各一轮，写入 协作/截图/YYYY-MM/。
// 仅使用隔离夹具，不读个人数据。用法：
//   node scripts/verification/visual-capture.mjs before|after
//   APIX_PLAYWRIGHT_MODULE=E:/path/to/playwright.mjs node scripts/verification/visual-capture.mjs before
import {mkdir} from 'node:fs/promises';
import {resolve, join, isAbsolute} from 'node:path';
import {pathToFileURL} from 'node:url';
import {startDeliveryFixture} from '../../test/delivery-fixture.mjs';

const stage = process.argv[2];
if (!['before','after'].includes(stage)) throw new Error('用法：visual-capture.mjs before|after');
const moduleName = process.env.APIX_PLAYWRIGHT_MODULE ?? 'playwright';
const {chromium} = await import(isAbsolute(moduleName) ? pathToFileURL(moduleName).href : moduleName);
// 文件名沿用仓库既定风格：20261207-视觉对比-深色-1440-总览-改前.png
const now = new Date();
const ymd = `${now.getFullYear()}${String(now.getMonth()+1).padStart(2,'0')}${String(now.getDate()).padStart(2,'0')}`;
const ym = `${now.getFullYear()}-${String(now.getMonth()+1).padStart(2,'0')}`;
const output = resolve('协作', '截图', ym);
await mkdir(output, {recursive:true});
const themeLabel = {light:'浅色', dark:'深色'};
const routeLabel = {assistant:'助手', overview:'总览', settings:'设置', missions:'运行记录', knowledge:'知识库'};
const stageLabel = {before:'改前', after:'改后'};

const fixture = await startDeliveryFixture({name:'ApiX 界面验收项目',startupMs:20000});
let browser;
try {
  browser = await chromium.launch({headless:true});
  const page = await browser.newPage();
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  for (const theme of ['light','dark']) {
    await page.emulateMedia({colorScheme:theme});
    for (const width of [1440,390]) {
      await page.setViewportSize({width,height:900});
      await fixture.authorize(page); await page.goto(fixture.origin, {waitUntil:'load'});
      await page.waitForSelector('#assistant-input');
      await page.waitForSelector('.sidebar-project', {state:'attached'});
      await page.waitForSelector('.provider-center [data-provider-refresh]', {state:'attached'});
      await page.waitForFunction(() => document.querySelector('[aria-current="page"]')?.dataset.pageTarget === 'assistant');
      for (const route of ['assistant','overview','settings','missions','knowledge']) {
        if (width <= 760) {
          await page.evaluate(() => {
            if (document.body.hasAttribute('data-navigation-open')) return;
            const menu = document.querySelector('#assistant-menu');
            const toggle = document.querySelector('#navigation-toggle');
            (menu?.checkVisibility({visibilityProperty:true}) ? menu : toggle)?.click();
          });
          await page.waitForFunction(() => document.body.hasAttribute('data-navigation-open'));
        }
        const target = page.locator(`.nav-item[data-page-target="${route}"]`);
        if (await target.evaluate(el=>el.closest('details') && !el.closest('details').open)) {
          await page.locator('.assistant-more > summary').click();
          await page.waitForFunction(() => document.querySelector('#sidebar-more-popover')?.open === true);
        }
        await target.evaluate(el => el.click());
        await page.waitForSelector(`#page-${route}.active-page`);
        await page.waitForTimeout(250);
        const name = `${ymd}-视觉对比-${themeLabel[theme]}-${width}-${routeLabel[route]}-${stageLabel[stage]}.png`;
        await page.screenshot({path:join(output,name)});
      }
    }
  }
  console.log(JSON.stringify({passed:true,stage,files:output,errors}));
} finally {
  await browser?.close();
  await fixture.close();
}
