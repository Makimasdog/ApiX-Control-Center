// Optional Playwright audit: no remote model calls or personal application data.
import {useProfessionalMode} from './professional-mode.mjs';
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
async function verifyWorkspace(page) {
  await fixture.authorize(page);
  await page.setViewportSize({width:1280,height:800});
  const empty = async route => {
    const response = await route.fetch();
    await route.fulfill({response,json:{...await response.json(),projects:[]}});
  };
  await page.route('**/api/snapshot',empty);
  await page.goto(fixture.origin);
  await useProfessionalMode(page);
  await page.locator('#sidebar-projects').getByText('暂无项目').waitFor();
  await page.screenshot({path:join(output,'empty.png')});
  await page.locator('[data-create-project]').click();
  await page.locator('#editor-dialog[open] [name=path]').waitFor();
  assert(await page.locator('#editor-dialog [name=createDirectory]').isVisible());
  await page.unroute('**/api/snapshot',empty);
  const editor = page.locator('#editor-dialog');
  await editor.locator('[name=name]').fill('临时项目');
  await editor.locator('[name=path]').fill(join(fixture.dir,'workspace-onboarding'));
  await editor.locator('[name=createDirectory]').check();
  await editor.locator('#dialog-submit').click();
  await editor.waitFor({state:'hidden'});
  await page.locator('#assistant-compose-project-name').filter({hasText:'临时项目'}).waitFor();
  await page.locator('#sidebar-add-project').click();
  await editor.waitFor();
  await page.keyboard.press('Escape');
  await page.locator(`#sidebar-projects [data-select-project="${fixture.projectId}"]`).click();
  await page.waitForFunction(id=>localStorage.getItem('apix.selectedProject')===id,fixture.projectId);
  await page.reload();
  const input = page.locator('#assistant-input');
  const start = page.locator('[data-starter]');
  await start.first().waitFor();
  assert.equal(await start.count(),3);
  assert.equal(await page.locator('#assistant-compose-project-name').innerText(),'ApiX 界面验收项目');
  await page.screenshot({path:join(output,'workspace.png')});
  const heading = await page.locator('.assistant-welcome h1').boundingBox();
  const form = await page.locator('#assistant-form').boundingBox();
  assert(Math.abs(heading.x-form.x)<=1, '空态与输入框左边缘应对齐');
  assert.match(await page.locator('#assistant-mode-hint').innerText(),/修改文件.*运行命令.*费用/);
  // 提升到「自动执行」会弹一次确认；只接受文案正确的那个弹窗，其余一律拒绝（见 escalation-dialog.mjs）。
  const {watchEscalationConfirm} = await import('./escalation-dialog.mjs');
  watchEscalationConfirm(page);
  for (const [mode,warning] of [['read_only',/只读.*费用/],['ask_approval',/逐次确认.*费用/],['full_access',/修改文件.*运行命令.*费用/]]) {
    await page.selectOption('#assistant-execution-mode',mode);
    assert.match(await page.locator('#assistant-mode-hint').innerText(),warning);
  }
  await page.locator('#sidebar-history > summary').click();
  await page.locator('#sidebar-quick-search').click();
  assert.equal(await page.evaluate(()=>document.activeElement.id),'assistant-history-search');
  const posts = [];
  const track = request => { if(request.method()==='POST' && request.url().includes('/api/assistant/')) posts.push(request.url()); };
  page.on('request',track);
  for (const [index,expected] of [/项目结构/,/工作区的改动/,/验收标准/].entries()) {
    await input.fill('');
    await start.nth(index).click();
    const draft = await input.inputValue();
    assert.match(draft,expected);
    assert(await input.evaluate(el=>el===document.activeElement));
    await input.fill('手写内容\n'+draft);
    await start.nth((index+1)%3).click();
    assert.equal(await input.inputValue(),'手写内容\n'+draft);
  }
  assert.deepEqual(posts,[]);
  page.off('request',track);
  await input.fill('');
  await page.locator('#agent-center-open').click();
  await page.locator('#agent-center [data-tab="2"]').waitFor();
  await page.screenshot({path:join(output,'center.png'),animations:'disabled'});
  await page.keyboard.press('Escape');
  for (const width of [1280,764,390,320]) {
    await page.setViewportSize({width,height:width===320?568:800});
    assert(await page.locator('.assistant-main').evaluate(el=>el.scrollWidth<=el.clientWidth+1));
    for (const selector of ['#assistant-checkpoints-toggle','#assistant-input']) {
      await page.locator(selector).click({trial:true, timeout:5000});
      const box = await page.locator(selector).boundingBox();
      assert(box && box.width > 0 && box.height > 0 && box.x >= -1 && box.x + box.width <= width+1 && box.y >= -1 && box.y + box.height <= page.viewportSize().height+1, selector+' '+width+' '+JSON.stringify(box));
    }
    await page.locator('#assistant-mode-hint').scrollIntoViewIfNeeded();
    assert(await page.locator('#assistant-mode-hint').evaluate(el=>el.getBoundingClientRect().bottom<=innerHeight+1));
    const tools = page.locator('#assistant-tools summary');
    await tools.press('Enter');
    await page.keyboard.press('Tab');
    assert.equal(await page.evaluate(()=>document.activeElement.id),'assistant-items');
    assert(await page.locator('.tool-options').evaluate(el=>el.getBoundingClientRect().left>=0 && el.getBoundingClientRect().right<=innerWidth));
    await page.keyboard.press('Escape');
    assert(await tools.evaluate(el=>el===document.activeElement && !el.parentElement.open));
    if(width>=768) continue;
    const menu = page.locator('#assistant-menu');
    await menu.click();
    await page.locator('#sidebar-more-popover summary').click();
    await page.keyboard.press('Escape');
    assert.equal(await menu.getAttribute('aria-expanded'),'true');
    await page.keyboard.press('Escape');
    assert(await menu.evaluate(el=>el===document.activeElement && el.getAttribute('aria-expanded')==='false'));
  }
}
try {
  browser = await chromium.launch({headless:true});
  const page = await browser.newPage();
  page.on('pageerror', error => report.errors.push(error.message));
  await verifyWorkspace(page);
  const routes = ['assistant','overview','settings','coordinator','missions','memory','projects','knowledge','resources'];
  for (const theme of ['light','dark']) {
    await page.emulateMedia({colorScheme:theme,reducedMotion:'reduce'});
    for (const width of [1440,1024,768,390]) {
      console.log(`UI audit: ${theme} ${width}px`);
      await page.setViewportSize({width,height:900});
      await fixture.authorize(page);await page.goto(fixture.origin, {waitUntil:'load'});
      await useProfessionalMode(page);
      await page.waitForSelector('#assistant-input');
      await page.waitForSelector('.sidebar-project', {state:'attached'});
      // 供应商编辑表单改为按需抽屉（data-provider-drawer），页面就绪以工具栏为准。
      await page.waitForSelector('.provider-center [data-provider-refresh]', {state:'attached'});
      await page.waitForFunction(() => document.querySelector('[aria-current="page"]')?.dataset.pageTarget === 'assistant');
      if (width === 1440) {
        // 自定义属性的 getPropertyValue 仍可能返回 var() 文本；用探针元素让浏览器解析成 rgb()。
        // 控件描边（--border-control）用独立探针：它可能带 alpha，需要按实际底色合成后算比值。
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
        // 控件描边对两种底色都必须 ≥3:1：卡面 --surface 与画布 --app-bg。
        // 深色描边是半透明白，必须在页面里按底色合成后再比；只读 rgba 原值会把 1.54:1 误报成合格。
        const control = await page.evaluate(()=>{
          // 每次读取用新探针：复用同一个元素改 style.color 会读到上一次的值。
          const read = name => {
            const probe = document.createElement('i');
            probe.style.color = `var(--${name})`;
            document.body.append(probe);
            const value = getComputedStyle(probe).color;
            probe.remove();
            return value;
          };
          const parse = value => {
            const m = String(value).match(/rgba?\(([^)]+)\)/);
            const parts = m[1].split(',').map(v=>parseFloat(v));
            return {rgb:parts.slice(0,3).map(v=>v/255), a:parts[3] ?? 1};
          };
          const raw = read('border-control');
          const border = parse(raw);
          const bases = {surface:parse(read('surface')), canvas:parse(read('app-bg'))};
          const over = base => `rgb(${border.rgb.map((v,i)=>Math.round((v*border.a+base.rgb[i]*(1-border.a))*255)).join(',')})`;
          return {
            raw,
            borderAtSurface: over(bases.surface),
            surfaceBase: `rgb(${bases.surface.rgb.map(v=>Math.round(v*255)).join(',')})`,
            borderAtCanvas: over(bases.canvas),
            canvasBase: `rgb(${bases.canvas.rgb.map(v=>Math.round(v*255)).join(',')})`,
          };
        });
        report.borderControl = report.borderControl ?? {};
        report.borderControl[theme] = {
          raw: control.raw,
          againstSurface: Math.round(contrast(control.borderAtSurface, control.surfaceBase)*100)/100,
          againstCanvas: Math.round(contrast(control.borderAtCanvas, control.canvasBase)*100)/100,
        };
        assert(report.borderControl[theme].againstSurface >= 3 && report.borderControl[theme].againstCanvas >= 3,
          `控件描边对卡面/画布未达到 3:1（${theme}）：${JSON.stringify(report.borderControl[theme])}`);
        // 浮层表面 96% 不透明，压在不同底色上会合成出不同明度；正文对比度按最坏的两档底色（画布、卡面）算。
        const float = await page.evaluate(()=>{
          const read = name => {
            const probe = document.createElement('i');
            probe.style.color = `var(--${name})`;
            document.body.append(probe);
            const value = getComputedStyle(probe).color;
            probe.remove();
            return value;
          };
          const parse = value => {
            const m = String(value).match(/rgba?\(([^)]+)\)/);
            const parts = m[1].split(',').map(v=>parseFloat(v));
            return {rgb:parts.slice(0,3).map(v=>v/255), a:parts[3] ?? 1};
          };
          const raw = read('surface-float');
          const layer = parse(raw);
          const bases = {canvas:parse(read('app-bg')), surface:parse(read('surface')),
            raised:parse(read('surface-raised')), hover:parse(read('surface-hover')),
            inset:parse(read('surface-inset')), active:parse(read('nav-active'))};
          const text = {primary:read('text-primary'), secondary:read('text-secondary'), muted:read('text-muted')};
          const over = base => `rgb(${layer.rgb.map((v,i)=>Math.round((v*layer.a+base.rgb[i]*(1-layer.a))*255)).join(',')})`;
          return {raw, bases:Object.fromEntries(Object.entries(bases).map(([name,base])=>[name,over(base)])), text};
        });
        report.floatContrast = report.floatContrast ?? {};
        // 浮层 96% 不透明，压在六档底色上各合成一个值；配 --text-primary / --text-secondary / --text-muted 取最低。
        report.floatContrast[theme] = Object.fromEntries(Object.entries(float.bases).map(([base,color])=>[base,
          Object.fromEntries(Object.entries(float.text).map(([name,value])=>[name,Math.round(contrast(value,color)*100)/100]))
        ]));
        const floatRatios = Object.values(report.floatContrast[theme]).flatMap(set=>Object.values(set));
        assert(floatRatios.every(ratio=>ratio>=4.5),
          `浮层表面上的文字未达到 4.5:1（${theme}）：${JSON.stringify(report.floatContrast[theme])}`);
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
        if (!await page.locator('#assistant-tools').evaluate(el => el.open)) await page.locator('#assistant-tools summary').click();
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
