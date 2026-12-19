import assert from 'node:assert/strict';
import {isAbsolute,join,resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {stripVTControlCharacters} from 'node:util';
import {setTimeout as wait} from 'node:timers/promises';
import {createRequire} from 'node:module';

import {createServer} from 'node:http';
import {once} from 'node:events';
import {startDeliveryFixture} from '../../test/delivery-fixture.mjs';

const moduleName=process.env.APIX_PLAYWRIGHT_MODULE??'playwright';
const playwright=await import(isAbsolute(moduleName)?pathToFileURL(moduleName).href:moduleName);
const {chromium}=playwright.default??playwright;
const pty=createRequire(import.meta.url)('node-pty');
const app=await startDeliveryFixture({startupMs:30000,serverEnv:{APIX_OWNER_TOKEN_REQUIRED:'0'},
  usage:{prompt_tokens:120,completion_tokens:30},
  decide:()=>({action:'finish',outcome:'completed',message:'双端测试答复'})});
let term,browser,exited=false,output='',requests=0;
const directory=createServer((req,res)=>{
  if(req.method!=='GET'||req.url!=='/v1/models'){res.writeHead(404);return res.end();}
  requests++;
  res.setHeader('Content-Type','application/json');
  res.end(JSON.stringify({data:[{id:'panel-first'},{id:'panel-second',context_window:64000},...(requests>1?[{id:'panel-third'}]:[])]}));
});
try{
  directory.listen(0,'127.0.0.1');await once(directory,'listening');
  const installed=process.platform==='win32'&&process.argv.includes('--installed');
  const port=new URL(app.origin).port;
  const {Terminal}=createRequire(import.meta.url)('@xterm/xterm');
  const screen=new Terminal({cols:96,rows:44,allowProposedApi:true});
  const args=installed?['-NoProfile','-Command',`apix --port ${port}; Write-Output 'previous-screen'; apix --port ${port}`]:[resolve('src/tui/main.mjs'),'--port',port];
  term=pty.spawn(installed?'powershell.exe':process.execPath,args,{cols:96,rows:44,cwd:app.project,
    env:{...process.env,APIX_DATA_DIR:join(app.dir,'data'),APIX_OWNER_TOKEN:'',APIX_PORT:port}});
  term.onData(text=>{output+=text;screen.write(text);});
  const done=new Promise(resolveExit=>term.onExit(({exitCode})=>{exited=true;resolveExit(exitCode);}));
  async function until(text){
    const deadline=Date.now()+25000;
    while(!stripVTControlCharacters(output).includes(text)){
      if(exited||Date.now()>deadline)throw Error(`没有显示 ${text}，进程退出 ${exited}`);
      await wait(60);
    }
    output='';
  }
  await until('❯');
  if(installed){
    term.write('/exit\r');await until('❯');
    await new Promise(done=>screen.write('',done));
    const buffer=screen.buffer.active;
    const rows=Array.from({length:buffer.length},(_,i)=>buffer.getLine(i).translateToString(true));
    const visible=rows.slice(buffer.viewportY,buffer.viewportY+screen.rows);
    const banners=visible.filter(row=>row.includes('快速开始')).length;
    console.log('重启后可见欢迎面板数量',banners);
    assert.equal(banners,1);
    assert.ok(!visible.some(row=>row.includes('previous-screen')||row.includes('会话已保留')));
    assert.ok(visible.slice(0,3).some(row=>row.includes('ApiX')));
    assert.ok(rows.slice(0,buffer.viewportY).some(row=>row.includes('快速开始')),'旧面板仍可向上滚动查看');
  }
  const [session]=await app.request('/api/assistant/sessions?projectId='+app.projectId);
  assert.ok(session.id);
  const route='/api/conversation-models/assistant/'+session.id;
  const baseline=await app.request(route);
  const before=(await app.request('/api/agent-providers')).providers.length;
  term.write('/model\r');await until('选择模型');
  term.write('\x10');await until('全部模型');
  term.write('\x01');await until('获取模型并保存');
  term.write('取消测试\x1b');await until('全部模型');
  assert.equal((await app.request('/api/agent-providers')).providers.length,before);
  term.write('\x01');await until('获取模型并保存');
  term.write(`本地验收\rhttp://127.0.0.1:${directory.address().port}/v1\r\r\r\r\r`);
  await until('panel-second');
  const after=(await app.request('/api/agent-providers')).providers;
  assert.equal(after.length,before+1);
  const saved=after.find(p=>p.name==='本地验收');
  assert.deepEqual(saved.models.map(m=>m.id),['panel-first','panel-second']);
  assert.equal((await app.request(route)).version,baseline.version);
  term.write('\x12');await until('panel-third');
  assert.equal(requests,2);
  term.write('panel-second\r');await until('本会话模型已切换');
  const changed=await app.request(route);
  assert.equal(changed.settings.model,'panel-second');
  assert.equal(changed.settings.contextWindow,64000);
  assert.equal(changed.followsManager,false);
  term.write('/model\r');await until('供应商');term.write('\x1b');await until('已取消');
  assert.equal((await app.request(route)).version,changed.version);
  term.write('/model\r');await until('供应商');term.write('\x07');await until('已沿用全局配置');
  const restored=await app.request(route);
  assert.equal(restored.followsManager,true);
  assert.equal(restored.settings.model,baseline.settings.model);
  term.write('/providers\r');await until('panel-second');
  term.write('panel-third\x04');await until('仅 y 确认');
  term.write('n');await until('panel-third');
  assert.ok((await app.request('/api/agent-providers')).providers.some(p=>p.id===saved.id));
  term.write('\x04');await until('仅 y 确认');term.write('y');await until('已删除连接');
  assert.equal((await app.request('/api/agent-providers')).providers.length,before);
  term.write('\x1b');await until('❯');
  console.log('无 ID 自动发现、刷新、选用第二个模型、恢复全局、取消删除及确认删除通过');
  term.write('你好\r');await until('150 tok');
  term.write('第二轮对话\r');await until('300 tok');
  const turns=await app.request('/api/assistant/sessions/'+session.id);
  assert.equal(turns.status,'completed');
  assert.equal(turns.events.filter(e=>e.kind==='answer').length,2);
  console.log('同一终端连续两轮消息均收到答复');
  const report=await app.request('/api/assistant/sessions/'+session.id+'/context');
  const latest=report.usage.recent[0];
  assert.equal(latest.outputTokens,30);
  term.write('/usage\r');
  await until(latest.durationMs>0?`${(30000/latest.durationMs).toFixed(1)} tok/s`:'累计耗时');
  console.log('终端会话 Token 和最近请求速度与服务账本一致');
  term.write('/new\r');await until('已新建会话');
  term.write('/sessions\r');await until('你好');
  term.write('你好');await until('Ctrl+O 预览');
  term.write('\x0f');await until('最近对话');
  term.write('q');await until('Ctrl+O 预览');
  term.write('\r');await until('已进入会话');
  term.write('/status\r');await until(session.id);
  console.log('会话面板按标题搜索并切回原 ID 通过');
  browser=await chromium.launch({headless:true,channel:process.env.APIX_BROWSER_CHANNEL});
  const page=await browser.newPage();
  page.setDefaultTimeout(15000);
  await app.authorize(page);
  await page.addInitScript(({project,id})=>{
    localStorage.setItem('apix.selectedProject',project);
    localStorage.setItem('apix.assistant.'+project,id);
  },{project:app.projectId,id:session.id});
  await page.goto(app.origin);
  await page.getByText('双端测试答复',{exact:false}).first().waitFor();
  await page.locator('#assistant-input').fill('网页继续测试');
  await page.locator('#assistant-form [type=submit]').click();
  await until('网页继续测试');
  term.write('/exit\r');
  const timer=setTimeout(()=>term.kill(),12000);
  try{assert.equal(await done,0);}finally{clearTimeout(timer);}
  const details=await app.request('/api/assistant/sessions/'+session.id);
  assert.deepEqual(details.events.filter(e=>e.kind==='message').map(e=>e.body.content),['你好','第二轮对话','网页继续测试']);
  console.log('同一会话验证通过，终端发起、网页显示并接续、终端同步、退出成功');
}finally{
  directory.close();directory.closeAllConnections();
  if(term&&!exited)term.kill();
  else if(process.platform==='win32')term?._agent?._conoutSocketWorker?.dispose();
  await browser?.close();await app.close();
}
