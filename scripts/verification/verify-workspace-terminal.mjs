import assert from 'node:assert/strict';
import {mkdir,writeFile} from 'node:fs/promises';
import {isAbsolute,join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {startDeliveryFixture} from '../../test/delivery-fixture.mjs';

const moduleName=process.env.APIX_PLAYWRIGHT_MODULE??'playwright';
const {chromium}=await import(isAbsolute(moduleName)?pathToFileURL(moduleName).href:moduleName);
const browser=await chromium.launch({headless:true,channel:process.env.APIX_BROWSER_CHANNEL});
const win=process.platform==='win32';
let h,page;
try {
  h=await startDeliveryFixture({startupMs:30000,setup:dir=>writeFile(join(dir,'sample.txt'),'preview-ready')});
  const path=join(h.dir,'second');
  await mkdir(path);
  const second=(await h.request('/api/projects',{name:'Second',path})).id;
  await h.request('/api/permissions',{projectId:second,subject:'apix',mode:'full_access',version:0});
  page=await browser.newPage({viewport:{width:1520,height:860},permissions:['clipboard-read','clipboard-write']});
  page.setDefaultTimeout(12000);
  const errors=[];
  page.on('console',msg=>{if(msg.type()==='error' && !msg.location().url.endsWith('/favicon.ico')) errors.push([msg.location().url,msg.text().slice(0,320)]);});
  page.on('pageerror',e=>{errors.push(e.message);console.error(e.message);});
  await h.authorize(page);
  await page.addInitScript(id=>localStorage.setItem('apix.selectedProject',id),h.projectId);
  await page.addInitScript(()=>{
    const observer=new MutationObserver(()=>{
      if(!document.head) return;
      observer.disconnect();
      const meta=document.createElement('meta');
      meta.httpEquiv='Content-Security-Policy';
      meta.content=`default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self' data:; connect-src 'self' ws://${location.host}; object-src 'none'; base-uri 'none'; frame-src 'none'`;
      document.head.prepend(meta);
    });
    observer.observe(document,{childList:true,subtree:true});
  });
  await page.goto(h.origin);
  const pane=page.locator('.terminal-pane:not([hidden])');
  const tab=n=>page.locator(`[data-tab="terminal:${n}"]`);
  const waitText=text=>page.waitForFunction(expected=>document.querySelector('.terminal-pane:not([hidden]) .xterm-rows')?.textContent.replace(/\s/g,'').includes(expected),text.replace(/\s/g,''));
  const command=async text=>{await page.keyboard.type(text);await page.keyboard.press('Enter');};
  const ready=()=>waitText(win?'>':'$');
  const verifyDirectory=async dir=>{
    await ready(); await command(win?`echo ('HERE'+$pwd.Path)`:'echo HERE$PWD'); await waitText('HERE'+dir);
  };
  await page.locator('#assistant-files-toggle').waitFor();
  const keys=[];
  page.on('websocket',ws=>ws.on('framesent',({payload})=>{
    const [kind,text]=JSON.parse(String(payload));
    if(kind==='input')keys.push(text);
  }));
  await page.locator('#workspace-terminal').click();
  await verifyDirectory(h.project);
  const cdp=await page.context().newCDPSession(page);
  const compose=async (pinyin,text)=>{
    await cdp.send('Input.imeSetComposition',{text:pinyin,selectionStart:pinyin.length,selectionEnd:pinyin.length});
    await page.keyboard.insertText(text);
    await page.waitForTimeout(80);
  };

  keys.length=0;
  await compose('xianzai','现在');
  await compose('ceshi','测试');
  await compose('ge','个');
  await page.keyboard.press('1');
  await waitText('现在测试个1');
  assert.equal(keys.join(''),'现在测试个1');
  await page.keyboard.type('ab');
  await compose('xianzai','现在');
  await compose('xianzai','现在');
  await compose('hao','好');
  await waitText('现在测试个1ab现在现在好');
  assert.equal(keys.join(''),'现在测试个1ab现在现在好');
  await page.keyboard.press('Control+c');
  await cdp.detach();
  await command(win?`$marker='retained'`:'marker=retained');
  await page.keyboard.press('Control+Backquote');
  await tab(2).waitFor(); await ready();
  await command(win?`echo (1000+217)`:'echo $((1000+217))'); await waitText('1217');
  await tab(1).click();
  await page.locator('[data-tab^="chat:"]').first().click();
  await page.locator('#assistant-input').waitFor();
  const file=page.locator('[data-tree-file="sample.txt"]');
  if (!await file.isVisible()) await page.locator('#assistant-files-toggle').click();
  await file.click(); await page.getByText('preview-ready',{exact:true}).waitFor();
  await tab(1).click();
  await command(win?`echo ('VALUE'+$marker)`:'echo VALUE$marker'); await waitText('VALUEretained');
  const width=async label=>{
    await command(win?`echo ('${label}'+$Host.UI.RawUI.WindowSize.Width)`:`echo ${label}$(tput cols)`);
    await page.waitForFunction(l=>new RegExp(l+'[0-9]+').test(document.querySelector('.terminal-pane:not([hidden]) .xterm-rows').textContent),label);
    return Number((await pane.locator('.xterm-rows').textContent()).match(new RegExp(label+'([0-9]+)'))[1]);
  };
  const wide=await width('WIDE');
  await page.setViewportSize({width:1090,height:700});
  await page.waitForFunction(cols=>document.querySelector('.terminal-pane:not([hidden]) .xterm-screen').clientWidth<cols*8,wide);
  const narrow=await width('NARROW'); assert.ok(narrow<wide);
  await command(win?'Start-Sleep 60':'sleep 60'); await waitText(win?'Start-Sleep60':'sleep60');
  await page.keyboard.press('Control+c');
  await page.waitForFunction(()=>/[>$#]$/.test(document.querySelector('.terminal-pane:not([hidden]) .xterm-rows').textContent.trim()));
  await command(win?'echo (7000+83)':'echo $((7000+83))'); await waitText('7083');
  await page.evaluate(()=>navigator.clipboard.writeText('echo pasted'));
  await page.keyboard.press('Control+v'); await page.keyboard.press('Enter'); await waitText('pastedpasted');
  const row=pane.locator('.xterm-rows > div').filter({hasText:/^pasted\s*$/}).last();
  const box=await row.boundingBox();
  await page.mouse.dblclick(box.x+12,box.y+box.height/2);
  await page.keyboard.press('Control+c');
  await page.waitForFunction(async()=>await navigator.clipboard.readText()==='pasted');
  const backgrounds=[];
  for(const theme of ['dark','light']) {
    await page.evaluate(value=>{document.documentElement.dataset.theme=value;},theme);
    backgrounds.push(await pane.evaluate(el=>getComputedStyle(el).backgroundColor));
  }
  assert.notEqual(...backgrounds);
  await pane.locator('[data-clear]').click();
  await page.waitForFunction(()=>!document.querySelector('.terminal-pane:not([hidden]) .xterm-rows').textContent.includes('7083'));
  await command('exit'); await pane.locator('[data-restart]').click(); await ready();
  await page.locator('[data-dismiss="terminal:2"]').click(); assert.equal(await tab(2).count(),0);
  await page.evaluate(id=>document.dispatchEvent(new CustomEvent('apix:select-project',{detail:id})),second);
  await tab(1).waitFor({state:'detached'}); assert.equal(await page.locator('.terminal-pane').count(),0);
  await page.locator('#workspace-terminal').click(); await verifyDirectory(path);
  await page.locator('[data-dismiss^="terminal:"]').click(); await page.locator('#assistant-input').waitFor();
  assert.deepEqual(errors,[]); assert.deepEqual(h.calls.filter(call=>call.phase!=='connection_test'),[]);
  console.log({wide,narrow,passed:'cwd, output, shortcut, tabs, chat, preview, state, interrupt, paste, clear, exit, reopen, close, project switch'});
} catch (error) {
  if(page) console.error((await page.locator('.terminal-pane:not([hidden])').textContent({timeout:1000}).catch(()=>null))?.slice(-800));
  throw error;
} finally {await browser.close(); await h?.close();}
