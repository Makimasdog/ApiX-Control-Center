import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {chromium} from 'playwright';

const browser=await chromium.launch({channel:'msedge',headless:true,args:['--disable-background-networking']});
try {
  const page=await browser.newPage({viewport:{width:390,height:844}});
  await page.route('**/*',route=>{
    const url=new URL(route.request().url());
    if(url.host!=='local.invalid')return route.abort();
    const path=url.pathname;
    if(path==='/')return route.fulfill({contentType:'text/html',body:`<!doctype html><meta charset=utf-8><main id=page-assistant></main>
      <script type=module>import {openAgentRun} from '/agent-run-view.js';openAgentRun('run-1234','task')</script>`});
    if(path.endsWith('.js'))return route.fulfill({contentType:'application/javascript',body:readFileSync('dist/web'+path)});
    if(path.endsWith('interactions'))return route.fulfill({json:[{id:'i',kind:'approval',request:{summary:'W'.repeat(450),operation:'Read'},runId:'run-1234',state:'pending'}]});
    if(path.endsWith('details'))return route.fulfill({json:{task:{runtime:'codex',prompt:'W'.repeat(300)}}});
    if(path.endsWith('runtime'))return route.fulfill({json:{active:true,capabilities:{queue:true},pendingInteractions:1}});
    return route.fulfill({json:{items:[]}});
  });
  await page.goto('http://local.invalid/');
  await page.addStyleTag({path:'web/styles/agent-workbench.css'});
  await page.waitForSelector('[data-interaction] button',{timeout:8000});
  const metrics=await page.evaluate(()=>({width:document.documentElement.scrollWidth,
    overflow:[...document.querySelectorAll('dialog,.agent-run-panel,form')].map(e=>e.scrollWidth-e.clientWidth),
    heights:[...document.querySelectorAll('dialog button,dialog select')].filter(e=>e.offsetWidth).map(e=>e.offsetHeight)}));
  console.log(metrics);
  assert(metrics.width<=390 && Math.max(...metrics.overflow)<=0 && Math.min(...metrics.heights)>=44);
  await page.fill('[data-guidance] textarea','补测试');
  await page.click('[data-close]');
  assert.equal(await page.locator('dialog[open]').count(),0);
} finally { await browser.close(); }
