// Optional Playwright audit: no remote model calls or personal application data.
import assert from 'node:assert/strict';
import {mkdir, writeFile} from 'node:fs/promises';
import {resolve, join, isAbsolute} from 'node:path';
import {pathToFileURL} from 'node:url';
import {startDeliveryFixture} from '../../test/delivery-fixture.mjs';

const moduleName = process.env.APIX_PLAYWRIGHT_MODULE ?? 'playwright';
const {chromium} = await import(isAbsolute(moduleName) ? pathToFileURL(moduleName).href : moduleName);
const output = resolve('.tmp-ui-review');
await mkdir(output, {recursive: true});
const fixture = await startDeliveryFixture({name:'ApiX 界面验收项目',startupMs:20000});
let browser;
const report = {cases:[],errors:[],contrasts:{}};
function contrast(a,b) {
  const channels = value => {
    // color-mix() 在 Chromium 里序列化为 color(srgb r g b)，分量是 0..1 浮点。
    const srgb = String(value).match(/color\(srgb\s+([^)]+)\)/);
    if (srgb) return srgb[1].split(/\s+/).filter(Boolean).slice(0,3).map(Number);
    const rgb = String(value).match(/rgba?\(([^)]+)\)/);
    if (rgb) return rgb[1].split(',').slice(0,3).map(v=>parseFloat(v)/255);
    const hex = String(value).trim().replace('#','');
    return hex.match(/../g).map(n=>parseInt(n,16)/255);
  };
  const luminance = value => {
    const rgb = channels(value).map(v=>v<=.04045?v/12.92:((v+.055)/1.055)**2.4);
    return rgb[0]*.2126+rgb[1]*.7152+rgb[2]*.0722;
  };
  const values=[luminance(a),luminance(b)].sort((x,y)=>y-x);
  return (values[0]+.05)/(values[1]+.05);
}
try {
  browser = await chromium.launch({headless:true});
  const page = await browser.newPage();
  page.on('pageerror', error => report.errors.push(error.message));
  const routes = ['assistant','overview','settings','coordinator','missions','memory','projects','knowledge','resources'];
  for (const theme of ['light','dark']) {
    await page.emulateMedia({colorScheme:theme,reducedMotion:'reduce'});
    for (const width of [1440,1024,768,390]) {
      console.log(`UI audit: ${theme} ${width}px`);
      await page.setViewportSize({width,height:900});
      await fixture.authorize(page);await page.goto(fixture.origin, {waitUntil:'load'});
      await page.waitForSelector('#assistant-input');
      await page.waitForSelector('.sidebar-project', {state:'attached'});
      // 供应商编辑表单改为按需抽屉（data-provider-drawer），页面就绪以工具栏为准。
      await page.waitForSelector('.provider-center [data-provider-refresh]', {state:'attached'});
      await page.waitForFunction(() => document.querySelector('[aria-current="page"]')?.dataset.pageTarget === 'assistant');
      if (width === 1440) {
        // 自定义属性的 getPropertyValue 仍可能返回 var() 文本；用探针元素让浏览器解析成 rgb()。
        const tokens = await page.evaluate(()=>{
          const read = name => {
            const probe = document.createElement('i');
            probe.style.color = `var(--${name})`;
            document.body.append(probe);
            const value = getComputedStyle(probe).color;
            probe.remove();
            return value;
          };
          return Object.fromEntries(['text-primary','text-secondary','text-muted','surface','app-bg','on-accent','accent','success','success-subtle','warning','warning-subtle','danger','danger-subtle'].map(name=>[name,read(name)]));
        });
        report.contrasts[theme] = Object.fromEntries([['text-primary','surface'],['text-secondary','surface'],['text-muted','app-bg'],['on-accent','accent'],['success','success-subtle'],['warning','warning-subtle'],['danger','danger-subtle']].map(([a,b])=>[a,Math.round(contrast(tokens[a],tokens[b])*100)/100]));
      }
      for (const route of routes) {
        // 对话页合并顶栏后，移动端菜单按钮是会话内 #assistant-menu；其余页面仍是 #navigation-toggle。
        // 只在抽屉确实关闭时才点按钮，并等状态落定，避免“点开又点关”的时序抖动。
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
        try {
          if (await target.evaluate(el=>el.closest('details') && !el.closest('details').open)) {
            await page.locator('.assistant-more > summary').click();
            await page.waitForFunction(() => {
              const popover = document.querySelector('#sidebar-more-popover');
              const panel = popover?.querySelector('.sidebar-popover-panel');
              return popover?.open === true && (!panel || panel.checkVisibility({visibilityProperty:true,contentVisibilityAuto:true}));
            });
          }
          // 抽屉与气泡面板偶尔晚一帧完成排版，等目标有真实尺寸再点。
          await page.waitForFunction(route => {
            const box = document.querySelector(`.nav-item[data-page-target="${route}"]`)?.getBoundingClientRect();
            return Boolean(box && box.width > 0 && box.height > 0);
          }, route);
          await target.click();
        } catch (error) {
          await page.screenshot({path:join(output,`${theme}-${width}-${route}-failure.png`)});
          const state = await page.evaluate(route => {
            const box = document.querySelector(`.nav-item[data-page-target="${route}"]`)?.getBoundingClientRect();
            return {navigationOpen:document.body.hasAttribute('data-navigation-open'),popoverOpen:document.querySelector('#sidebar-more-popover')?.open ?? null,item:box?{x:Math.round(box.x),y:Math.round(box.y),width:Math.round(box.width),height:Math.round(box.height)}:null};
          }, route);
          throw new Error(`${theme}-${width}-${route}: ${error instanceof Error ? error.message : String(error)} ${JSON.stringify(state)}`);
        }
        await page.waitForSelector(`#page-${route}.active-page`);
        await page.waitForTimeout(150);
        const result = await page.evaluate(() => {
          const active = document.querySelector('.page.active-page');
          const box = active.getBoundingClientRect();
          const overflow = [...active.querySelectorAll('*')].filter(el => {
            const rect = el.getBoundingClientRect();
            return rect.width > 0 && rect.right > innerWidth + 2 && getComputedStyle(el).position !== 'fixed';
          }).slice(0,5).map(el => ({tag:el.tagName,id:el.id,class:el.className}));
          return {documentWidth:document.documentElement.scrollWidth,viewport:innerWidth,pageRight:Math.round(box.right),overflow,
            navigationClosed:!document.body.hasAttribute('data-navigation-open'),
            titleMatches:document.title===`${document.querySelector('#breadcrumb-page').textContent} · ApiX`,
            missingInputNames:[...active.querySelectorAll('input:not([type="hidden"]),select,textarea')].filter(el=>el.checkVisibility({visibilityProperty:true}) && !el.disabled &&
              !(el.labels?.length||el.getAttribute('aria-label')||el.getAttribute('aria-labelledby')||el.title)).map(el=>el.id||el.name),
            missingButtonNames:[...active.querySelectorAll('button')].filter(el => el.checkVisibility({visibilityProperty:true}) && !el.disabled &&
              !(el.getAttribute('aria-label')||el.getAttribute('aria-labelledby')||el.innerText.trim()||el.title)).map(el=>el.id||el.className)};
        });
        const key = `${theme}-${width}-${route}`;
        report.cases.push({key,...result});
        if (width === 1440 || width === 390) await page.screenshot({path:join(output,key+'.png')});
      }
      if (width === 1440) {
        await page.locator('#skills-tab').focus();
        await page.keyboard.press('ArrowRight');
        assert.equal(await page.locator('#mcp-tab').getAttribute('aria-selected'),'true');
        assert(await page.locator('#skills-panel').evaluate(el=>el.classList.contains('hidden')));
        assert.equal(await page.evaluate(()=>document.activeElement?.id),'mcp-tab');
        await page.keyboard.press('ArrowLeft');
        assert.equal(await page.locator('#skills-tab').getAttribute('aria-selected'),'true');
      }
      if (theme === 'light' && width === 1440) {
        await page.locator('.nav-item[data-page-target="memory"]').evaluate(el=>el.click());
        let submissions = 0;
        await page.route('**/api/projects/*/profile',async route=>{submissions++;await new Promise(resolve=>setTimeout(resolve,250));await route.continue();});
        await page.locator('#profile-form [name="summary"]').fill('界面提交状态验证');
        await page.locator('#profile-form').evaluate(form=>{form.requestSubmit();form.requestSubmit();});
        await page.waitForFunction(()=>document.querySelector('#profile-form').getAttribute('aria-busy')==='true');
        assert(await page.locator('#profile-form button[type="submit"]').isDisabled());
        await page.waitForFunction(()=>document.querySelector('#profile-form').getAttribute('aria-busy')==='false');
        assert.equal(submissions,1,'重复提交应只产生一次请求');
        assert(!await page.locator('#profile-form button[type="submit"]').isDisabled());
        await page.unroute('**/api/projects/*/profile');
        report.formBusy={submissions};
      }
      await page.locator('.nav-item[data-page-target="assistant"]').evaluate(el=>el.click());
      await page.locator('#assistant-details').click();
      assert(await page.locator('#assistant-inspector').isVisible(), '工作详情应可展开');
      await page.locator('#assistant-details').click();
      assert(!await page.locator('#assistant-inspector').isVisible(), '工作详情应可收起');
      if (width === 1440) {
        await page.locator('#assistant-items').click();
        const itemsDialog = page.locator('#bot-items-dialog[open]');
        await itemsDialog.waitFor();
        assert(await page.evaluate(() => document.querySelector('#bot-items-dialog').contains(document.activeElement)), '弹窗打开后焦点应在弹窗内');
        await page.keyboard.press('Tab');
        assert(await page.evaluate(() => document.querySelector('#bot-items-dialog').contains(document.activeElement)), 'Tab 不应把焦点移出弹窗');
        await page.keyboard.press('Escape');
        await itemsDialog.waitFor({state: 'detached'});
        assert.equal(await page.evaluate(() => document.activeElement?.id), 'assistant-items', 'Esc 关闭后焦点应回到触发按钮');
      }
      if (width <= 760) {
        await page.evaluate(() => {
          if (document.body.hasAttribute('data-navigation-open')) return;
          const menu = document.querySelector('#assistant-menu');
          const toggle = document.querySelector('#navigation-toggle');
          (menu?.checkVisibility({visibilityProperty:true}) ? menu : toggle)?.click();
        });
        await page.waitForFunction(() => document.body.hasAttribute('data-navigation-open'));
        await page.screenshot({path:join(output,`${theme}-${width}-navigation.png`)});
        await page.keyboard.press('Shift+Tab');
        const focus = await page.evaluate(()=>({inside:document.querySelector('#main-navigation').contains(document.activeElement),id:document.activeElement?.id,dialogs:[...document.querySelectorAll('dialog[open]')].map(el=>el.id)}));
        assert(focus.inside,JSON.stringify(focus));
        await page.keyboard.press('Escape');
        assert.equal(await page.locator('#navigation-toggle').getAttribute('aria-expanded'),'false');
        assert(await page.locator('#main-navigation').evaluate(el=>el.inert));
        assert(await page.evaluate(() => {
          const menu=document.querySelector('#assistant-menu');
          const expected=menu && getComputedStyle(menu).display !== 'none' ? menu : document.querySelector('#navigation-toggle');
          return expected===document.activeElement;
        }));
      }
    }
  }
  await writeFile(join(output,'report.json'),JSON.stringify(report,null,2));
  assert.deepEqual(report.errors,[],'页面存在未处理的 JavaScript 错误');
  const failures = report.cases.filter(c=>c.documentWidth>c.viewport+1 || c.pageRight>c.viewport+1 || !c.navigationClosed || !c.titleMatches || c.missingButtonNames.length || c.missingInputNames.length);
  assert.deepEqual(failures,[], '页面溢出、标题、导航或控件名称检查失败，详见 .tmp-ui-review/report.json');
  // 打开协调页会触发既有的「保存配置后自动验证连接」；只允许这一类，不允许任务推理。
  assert(fixture.calls.every(call=>call.phase==='connection_test'),'UI 检查不应触发任务推理：'+JSON.stringify(fixture.calls));
  assert(Object.values(report.contrasts).every(theme=>Object.values(theme).every(ratio=>ratio>=4.5)), '语义文字配色未达到 4.5:1');
  console.log(JSON.stringify({passed:true,cases:report.cases.length,screenshots:output,modelCalls:fixture.calls.length}));
} finally {
  await writeFile(join(output,'report.json'),JSON.stringify(report,null,2));
  await browser?.close();
  await fixture.close();
}
