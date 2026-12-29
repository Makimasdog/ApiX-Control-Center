import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {mkdtemp,readFile,rm} from 'node:fs/promises';
import {createServer} from 'node:http';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {promisify} from 'node:util';

const moduleText = await readFile(new URL('../../dist/web/team-relay-panel.js',import.meta.url));
const html=`<!doctype html><meta charset="utf-8"><main></main><script type="module">
import {mountTeamRelayPanel as mount} from '/panel.js';
const root=document.querySelector('main');
let calls=0;
const preview={kind:'relay',employeeId:'e',source:'任务 A',draft:'补测',mandatory:'保留改动',confirmReason:'需确认',
  handoffSummary:{failure:'rate_limit',attempts:2,evidence:'HTTP 429'},
  candidates:[{employeeId:'e',label:'<img src=x>',reasons:['项目已授权'],warnings:['费用未知']}]};
mount(root,{preview,onConfirm:value=>{if (value===preview) calls++;}});
if(root.querySelector('img') || !['HTTP 429','补测','保留改动','费用未知','项目已授权'].every(s=>root.innerText.includes(s))) throw Error('preview');
const btn=root.querySelector('button');btn.click();btn.click();await Promise.resolve();
if(calls!==1 || !btn.disabled) throw Error('confirmation');
mount(root,{preview:{kind:'manual_required',reason:'请先停止',details:[]}});
if(!root.querySelector('button') && root.innerText.includes('请先停止')) document.body.dataset.result='passed';
</script>`;
const server=createServer((req,res)=>{
  res.setHeader('Content-Security-Policy',"default-src 'self' 'unsafe-inline'");
  if(req.url==='/panel.js') {res.setHeader('Content-Type','text/javascript');res.end(moduleText);}
  else res.end(html);
});
const profile=await mkdtemp(join(tmpdir(),'relay-edge-'));
const port=Number(process.env.APIX_VERIFY_PORT??19348);
assert.ok(Number.isInteger(port)&&port>0&&port<65536,'APIX_VERIFY_PORT 无效');
try {
  await new Promise((resolve,reject)=>server.once('error',reject).listen(port,'127.0.0.1',resolve));
  const edge=process.env.APIX_BROWSER_EXECUTABLE || 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';
  const {stdout}=await promisify(execFile)(edge,['--headless=new','--no-first-run','--disable-background-networking','--disable-sync','--disable-component-update',
    '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1','--user-data-dir='+profile,'--dump-dom','http://127.0.0.1:'+port+'/'],{timeout:30000,windowsHide:true});
  assert.ok(stdout.includes('data-result="passed"'));
  console.log('Edge '+port+': preview, safe text, single confirmation and manual block passed');
} finally {
  server.closeAllConnections();
  server.close();
  await rm(profile,{recursive:true,force:true,maxRetries:10,retryDelay:200});
}
