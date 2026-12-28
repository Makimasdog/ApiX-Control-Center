import assert from 'node:assert/strict';
import {mkdir,readFile} from 'node:fs/promises';
import {isAbsolute,join} from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';
import ts from 'typescript';

const moduleName=process.env.APIX_PLAYWRIGHT_MODULE??'playwright';
const {chromium}=await import(isAbsolute(moduleName)?pathToFileURL(moduleName).href:moduleName);
const root=fileURLToPath(new URL('../../',import.meta.url));
const output=join(root,'.tmp/verification/provider-appearance');
await mkdir(output,{recursive:true});
const source=file=>readFile(join(root,'web',file),'utf8');
const index=await source('index.html');
const styles=[...index.matchAll(/<link rel="stylesheet" href="\.\/([\w-]+\.css)"[^>]*>/g)].filter(m=>m[1]!=='xterm.css').map(m=>m[0]).join('');
const origin='https://appearance.invalid';
const models=['group/u2-flash','group/gpt-astra','group/auto-router','group/mini','group/free-model','group/'+'long'.repeat(46)].map((id,i)=>({id,name:['Flash','GPT Astra','智能分流','Mini','Free','长名称测试'][i],contextWindow:64000*(i+1)}));
const provider={id:'magpi',name:'magpi',version:1,apiType:'openai-completions',baseUrl:'https://models.invalid/v1',hasKey:true,model:models[4].id,models:[models[4]]};
const previews=[],saves=[],errors=[];
const browser=await chromium.launch({channel:process.env.APIX_BROWSER_CHANNEL,headless:true,args:['--no-proxy-server']});
try{
  const page=await browser.newPage({viewport:{width:1360,height:960},reducedMotion:'reduce',serviceWorkers:'block'});
  page.setDefaultTimeout(6000);
  page.on('pageerror',e=>errors.push(e.message));
  // Serve only local sources, transpiled in memory. No server, dist files or live credentials.
  await page.route('**/*',async route=>{
    const req=route.request(),url=new URL(req.url()),path=url.pathname;
    if(url.origin!==origin){errors.push(url.href);return route.abort();}
    if(path==='/')return route.fulfill({contentType:'text/html; charset=utf-8',body:`<!doctype html><html lang="zh-CN"><head>${styles}</head><body>
      <svg hidden>${index.match(/<symbol id="icon-close".*?<\/symbol>/)[0]}</svg>
      <main class="page settings-page active-page" id="page-settings"><div id="application-settings" class="application-settings"><section class="settings-panel" id="settings-panel-providers"></section><section id="routes" hidden></section></div></main></body></html>`});
    if(/^\/[\w-]+\.css$/.test(path))return route.fulfill({contentType:'text/css',body:await source('styles'+path)});
    if(/^\/[\w-]+\.js$/.test(path)){
      const {outputText}=ts.transpileModule(await source(path.slice(1,-3)+'.ts'),{compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.ESNext}});
      return route.fulfill({contentType:'text/javascript',body:outputText});
    }
    if(path==='/api/manager/providers')return route.fulfill({json:{providers:[]}});
    if(path==='/api/manager/settings')return route.fulfill({json:provider});
    if(path==='/api/agent-providers/preview'){
      previews.push(req.postDataJSON());return route.fulfill({json:{previewId:'preview-'+previews.length,models}});
    }
    if(path==='/api/agent-providers'){
      if(req.method()==='POST'){
        const saved=req.postDataJSON();saves.push(saved);provider.model=saved.model;provider.models=models;
        return route.fulfill({json:provider});
      }
      return route.fulfill({json:{providers:[provider],agents:[{id:'apix',name:'ApiX',runtime:'apix',providerId:provider.id,version:1,model:provider.model}],protocols:{apix:[provider.apiType]}}});
    }
    errors.push(path);return route.abort();
  });
  await page.goto(origin);
  const themes=await page.evaluate(async()=>{
    const {THEME_ORDER,mountAppearance}=await import('/workspace-appearance.js');
    window.appearance=mountAppearance();
    const {providerCenter}=await import('/provider-center.js');
    providerCenter(document.querySelector('#settings-panel-providers'),{routes:document.querySelector('#routes'),showProviders(){}});
    return THEME_ORDER;
  });
  assert.equal(new Set(themes).size,13);
  const drawer=page.locator('[data-provider-drawer]'),control=id=>drawer.locator(`[data-provider-${id}]`),field=name=>drawer.locator(`[name="${name}"]`);
  const select=id=>drawer.locator(`[data-provider-model="${id}"]`);
  const edit=async()=>{await page.locator('[data-provider-edit]').click();await control('discover').click();};
  const snapshot=name=>drawer.screenshot({path:join(output,name+'.png'),animations:'disabled'});
  await edit();await select(models[0].id).waitFor();
  assert.equal(previews.length,1);assert.equal(previews[0].apiKey,'');
  assert.match(await control('discovery-status').innerText(),/已保存 1 个.*探测到 6 个.*保存后/);
  assert.equal(await control('model').count(),6);
  for(const width of [1360,390]){
    await page.setViewportSize({width,height:width===390?844:960});
    if(width===390){
      await control('close-editor').click();await edit();await select(models[0].id).waitFor();
      assert(await select(models[4].id).evaluate(el=>{
        const row=el.getBoundingClientRect(),list=el.parentElement.getBoundingClientRect();
        return row.top>=list.top&&row.bottom<=list.bottom;
      }),'Default row must be visible on first preview');
    }
    await snapshot('connection-'+width);
    for(const [i,theme] of themes.entries()){
      const density=['normal','compact','cozy'][i%3];
      await page.evaluate(({theme,density})=>window.appearance.setState({theme,density,followSystem:false}),{theme,density});
      await drawer.evaluate(async el=>{
        getComputedStyle(el).backgroundColor;
        await Promise.allSettled(el.getAnimations({subtree:true}).filter(a=>a instanceof CSSTransition).map(a=>a.finished));
      });
      const result=await drawer.evaluate(el=>{
        const $=s=>el.querySelector(s),body=$('.provider-scroll'),list=$('[data-provider-model-list]'),footer=$('.provider-actions');
        body.scrollTop=0;
        const top=footer.getBoundingClientRect().top;
        $('.provider-models').scrollIntoView({block:'start'});
        const root=document.documentElement,style=getComputedStyle(el);
        return {theme:root.dataset.appearanceTheme,density:root.dataset.density,bg:style.backgroundColor,
          panel:style.getPropertyValue('--surface-float').trim(),scheme:style.colorScheme,mode:root.dataset.theme,
          overflow:[el,body,list,...list.children].some(n=>n.scrollWidth>n.clientWidth+1),
          full:Math.abs(list.offsetWidth-(body.clientWidth-2*parseFloat(getComputedStyle(body).paddingLeft)))<2,
          fixed:body.scrollTop>0&&footer.getBoundingClientRect().top===top&&footer.getBoundingClientRect().bottom<=innerHeight+1};
      });
      const info=JSON.stringify({width,...result});
      assert.equal(result.theme,theme,info);assert.equal(result.density,density,info);
      assert.equal(result.mode,result.scheme,info);
      assert.equal(result.bg,await page.evaluate(color=>{const e=document.createElement('span');e.style.color=color;document.body.append(e);const c=getComputedStyle(e).color;e.remove();return c;},result.panel),info);
      assert(result.full&&result.fixed&&!result.overflow,info);
      await snapshot(`${theme}-${width}`);
    }
  }
  await control('model-search').fill('astra');assert.equal(await control('model').count(),1);
  assert.match(await control('selection').innerText(),/free-model/);
  await page.keyboard.press('Tab');await page.keyboard.press('Enter');
  assert.equal(await field('model').inputValue(),models[1].id);
  assert.equal(await field('contextWindow').inputValue(),'128000');
  assert(await select(models[1].id).evaluate(el=>el.matches(':focus-visible')&&getComputedStyle(el).outlineStyle!=='none'));
  await control('model-search').clear();await select(models[5].id).click();
  assert.match(await control('selection').innerText(),/当前默认.*待保存.*long/);
  assert(await control('model-list').evaluate(el=>el.scrollWidth<=el.clientWidth+1));
  await snapshot('long-id-390');
  await page.keyboard.press('Escape');await edit();await select(models[5].id).waitFor();
  assert.equal(await field('model').inputValue(),models[5].id);
  await control('discover').click();await control('discovery-status').filter({hasText:'选择默认模型'}).waitFor();
  assert.equal(previews.length,4);
  await drawer.getByRole('button',{name:'保存供应商',exact:true}).click();
  await drawer.locator('[data-drawer-status]').filter({hasText:'供应商已保存'}).waitFor();
  assert.equal(saves[0].previewId,'preview-4');assert.equal(saves[0].apiKey,'');assert.equal(saves[0].model,models[5].id);
  await field('baseUrl').fill('https://other.invalid/v1');assert(await control('discover').isDisabled());
  await control('close-editor').click();await page.locator('[data-provider-add]').click();await page.locator('[data-provider-template="custom"]').click();
  await snapshot('new-390');
  await field('apiType').selectOption('codex-login');
  for(const id of ['key','url','catalog'])assert(await control(id).isHidden(),id);
  await field('model').fill('manual');assert.equal(await field('model').inputValue(),'manual');
  assert.deepEqual(errors,[]);console.log(`PASS ${themes.length} themes × 2 widths, draft, refresh, save, login and keyboard`);
}finally{await browser.close();}
