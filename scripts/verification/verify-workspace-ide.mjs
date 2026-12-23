import assert from 'node:assert/strict';
import {writeFile} from 'node:fs/promises';
import {isAbsolute,join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {git} from '../../src/projects/git.mjs';
import {startDeliveryFixture} from '../../test/delivery-fixture.mjs';

const moduleName = process.env.APIX_PLAYWRIGHT_MODULE ?? 'playwright';
const {chromium} = await import(isAbsolute(moduleName)?pathToFileURL(moduleName).href:moduleName);
const fixture = await startDeliveryFixture({startupMs:45000,setup:async dir=>{
  await writeFile(join(dir,'one.ts'),'const original = 1;\n');
  await writeFile(join(dir,'two.txt'),'second');
  for(const args of [['init'],['add','one.ts','two.txt'],['-c','user.name=Fixture','-c','user.email=test@example.invalid','commit','-m','fixture']]) await git(dir,args);
}});
let browser;
try {
  const session = await fixture.request('/api/assistant/sessions',{projectId:fixture.projectId});
  browser = await chromium.launch({headless:true,channel:process.env.APIX_BROWSER_CHANNEL}).catch(()=>chromium.launch({headless:true,channel:'msedge'}));
  const page = await browser.newPage({viewport:{width:1366,height:900},reducedMotion:'reduce'});
  page.setDefaultTimeout(30000);
  const errors=[], sockets=[];
  page.on('pageerror',error=>{errors.push(error.message);console.error(error.message);});
  page.on('websocket',socket=>{if(socket.url().endsWith('/terminal'))sockets.push(socket);});
  await fixture.authorize(page);
  await page.goto(fixture.origin);
  const loc = selector=>page.locator(selector);
  const click = selector=>loc(selector).click();
  const view = name=>click(`.workspace-view-switch [data-workspace-view-target="${name}"]`);
  const panel = name=>click(`[data-ide-panel="${name}"]`);
  const input = loc('#assistant-input');
  const chat = loc(`[data-tab="chat:${session.id}"]`);
  await chat.waitFor();
  await input.fill('保留这段草稿');
  await page.keyboard.press('Alt+4');
  await loc('body[data-workspace-view="IDE"]').waitFor();
  await click('[data-tree-file="one.ts"]');
  const editor = loc('[data-editor-primary] .monaco-editor').first();
  await editor.click();
  await page.keyboard.press('Control+End');
  await page.keyboard.insertText('// unsaved');
  await loc('[data-tab="file:one.ts"] .workspace-tab-dirty').waitFor();
  await page.keyboard.press('Control+a');
  await click('[data-editor-sel-action="draft"]');
  const draft = await input.inputValue();
  assert.match(draft,/保留这段草稿[\s\S]*one.ts[\s\S]*unsaved/);
  await click('#ws-terminal-dock-toggle');
  await page.waitForFunction(()=>document.querySelector('.xterm-rows')?.textContent.trim());
  const terminal = loc('.terminal-pane');
  const preview = loc('[data-files-preview]');
  const original = await preview.elementHandle();
  await click('[data-tree-file="two.txt"]');
  await loc('[data-editor-path]').filter({hasText:'two.txt'}).waitFor();
  await click('[data-tab="file:one.ts"]');
  await loc('.view-lines').filter({hasText:'unsaved'}).first().waitFor();
  const bounds = async selector=>{
    const box = await loc(selector).boundingBox();
    assert(box && box.width>0 && box.height>0,selector);
    return box;
  };
  const tree = await bounds('#assistant-files-pane'), code = await bounds('[data-files-preview]'), agent = await bounds('#assistant-input'), term = await bounds('.terminal-pane');
  assert(tree.x+tree.width<=code.x && code.x+code.width<=agent.x && term.y>=code.y+code.height-1,JSON.stringify({tree,code,agent,term}));
  for(const [name,dx,dy] of [['files',36,0],['chat',-30,0],['terminal',0,-30]]) {
    const selector = `.ide-split.ide-${name}`;
    const {x,y} = await bounds(selector);
    const before = await loc(selector).getAttribute('aria-valuenow');
    await page.mouse.move(x+2,y+2);
    await page.mouse.down();
    await page.mouse.move(x+2+dx,y+2+dy);
    await page.mouse.up();
    assert.notEqual(await loc(selector).getAttribute('aria-valuenow'),before);
  }
  await panel('files');
  assert(await loc('#assistant-files-pane').isHidden());
  await panel('files');
  await loc('#assistant-files-pane').waitFor();
  await click('#ws-terminal-dock-toggle');
  assert(await terminal.isHidden());
  await click('#ws-terminal-dock-toggle');
  await view('A');
  await view('B');
  await view('C');
  await view('IDE');
  await chat.waitFor();
  assert.equal(await input.inputValue(),draft);
  assert(await original.evaluate(el=>el===document.querySelector('[data-files-preview]')));
  assert(await terminal.isVisible());
  await loc('.view-lines').filter({hasText:'unsaved'}).first().waitFor();
  await click('[data-editor-save]:enabled');
  await loc('#ide-git-count').filter({hasText:'1'}).waitFor();
  await click('#ide-review');
  await loc('[data-wv-view="C"]').filter({hasText:'one.ts'}).waitFor();
  await view('IDE');
  await click('#workspace-appearance-open');
  const themes = await loc('.wa-theme-card').evaluateAll(cards=>cards.map(card=>card.dataset.theme));
  assert.equal(new Set(themes).size,13);
  for(const theme of themes){
    await click('#theme-card-'+theme);
    assert.equal(await loc('html').getAttribute('data-appearance-theme'),theme);
    assert(await input.isVisible() && await editor.isVisible() && await terminal.isVisible());
  }
  await page.keyboard.press('Escape');
  await page.setViewportSize({width:390,height:844});
  for(const [name,selector] of [['files','#assistant-files-pane'],['chat','#assistant-input'],['editor','[data-files-preview]']]){
    await panel(name);
    const box = await bounds(selector);
    assert(box.x>=0 && box.x+box.width<=391 && box.y+box.height<=845,JSON.stringify(box));
    assert(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
  }
  assert.equal(sockets.length,1);
  assert(!sockets[0].isClosed());
  await page.setViewportSize({width:1366,height:900});
  await panel('chat');
  await loc('.ide-files').press('ArrowRight');
  await page.reload();
  await view('IDE');
  assert(await input.isHidden());
  assert.equal(await loc('.ide-files').getAttribute('aria-valuenow'),'284');
  assert.equal(sockets.length,1,'重新加载页面不应自动启动终端');
  assert.deepEqual(errors,[]);
  console.log('IDE browser passed: Monaco, draft, review, terminal, layout, 13 themes, 390px');
} finally {
  await browser?.close();
  await fixture.close();
}
