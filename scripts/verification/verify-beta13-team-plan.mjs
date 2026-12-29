import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {createServer} from 'node:http';
import {isAbsolute} from 'node:path';
import {pathToFileURL} from 'node:url';

const moduleName=process.env.APIX_PLAYWRIGHT_MODULE??'playwright';
const {chromium}=await import(isAbsolute(moduleName)?pathToFileURL(moduleName).href:moduleName);
const source=await readFile(new URL('../../dist/web/team-plan-preview.js',import.meta.url));
const port=Number(process.env.APIX_VERIFY_PORT??19324);
assert.ok(Number.isInteger(port)&&port>0&&port<65536,'APIX_VERIFY_PORT 无效');
const origin='http://127.0.0.1:'+port;
const server=createServer((req,res)=>{
  if(req.url==='/dist/web/team-plan-preview.js') return res.writeHead(200,{'Content-Type':'text/javascript'}).end(source);
  res.writeHead(200,{'Content-Type':'text/html;charset=utf-8'}).end('<main></main>');
});
await new Promise((resolve,reject)=>server.once('error',reject).listen(port,'127.0.0.1',resolve));
let browser;
try {
  browser=await chromium.launch({executablePath:process.env.APIX_EDGE_PATH??'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',headless:true,
    args:['--disable-background-networking','--disable-component-update','--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1']});
  const page=await browser.newPage({viewport:{width:390,height:844}});
  await page.route('**/*',r=>new URL(r.request().url()).origin===origin?r.continue():r.abort());
  const errors=[];
  page.on('pageerror',error=>errors.push(error.message));
  await page.goto(origin);
  await page.evaluate(async()=>{
    const {mountTeamPlanPreview}=await import('/dist/web/team-plan-preview.js');
    const step={id:'one',title:'初稿',role:'开发',prompt:'实现导出',dependsOn:[],employeeId:'a',acceptance:['可下载'],historySamples:2,reasons:['匹配开发角色']};
    window.preview=mountTeamPlanPreview(document.querySelector('main'),{
      plan:{steps:[step,{...step,id:'two',dependsOn:['one']}],warnings:['本地规则拆解','x'.repeat(240)],fingerprint:'old'},
      employees:[{id:'a',name:'甲'},{id:'b',name:'乙'}],onChange:plan=>window.edited=plan,
    });
  });
  assert.match(await page.locator('main').innerText(),/本地规则拆解.*历史样本 2 次.*匹配开发角色/s);
  const card=page.locator('article').last();
  const dependencies=card.getByLabel('依赖步骤');
  await dependencies.fill('one、two');
  assert.match(await card.getByRole('alert').innerText(),/依赖 ID 无效/);
  await dependencies.fill(' one ,  ');
  assert.deepEqual(await page.evaluate(()=>window.edited.steps[1].dependsOn),['one']);
  assert.equal(await card.getByRole('alert').innerText(),'');
  for(const [name,value] of [['标题','改稿'],['角色','测试'],['任务提示','回归'],['验收要求','可下载\n无报错'],['依赖步骤','']]) await card.getByLabel(name).fill(value);
  await card.getByLabel('执行员工').selectOption('b');
  const edited=await page.evaluate(()=>window.edited);
  assert.equal(edited.fingerprint,'');
  assert.deepEqual(edited.steps[1],{id:'two',title:'改稿',role:'测试',prompt:'回归',acceptance:['可下载','无报错'],dependsOn:[],employeeId:'b',historySamples:0,reasons:['用户手动指定为「乙」']});
  assert.match(await card.innerText(),/历史样本 0 次\s+用户手动指定为「乙」/);
  assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=390));
  await page.evaluate(async()=>{
    const {mountTeamPlanPreview}=await import('/dist/web/team-plan-preview.js');
    const steps=['a','b','a,b','end'].map(id=>({...window.edited.steps[0],id,dependsOn:id==='end'?['a,b']:[]}));
    window.preview=mountTeamPlanPreview(document.querySelector('main'),{plan:{...window.edited,steps},employees:[{id:'a',name:'甲'}]});
  });
  await dependencies.fill('a,b ');
  assert.match(await card.getByRole('alert').innerText(),/步骤 ID 无效/);
  assert.deepEqual(await page.evaluate(()=>window.preview.getPlan().steps[3].dependsOn),['a,b']);
  assert.deepEqual(errors,[]);
  await page.evaluate(()=>window.preview.destroy());
  assert.equal(await page.locator('article').count(),0);
  console.log('Edge 390px 预览、警告、推荐、六项编辑、指纹失效、无横向溢出与卸载通过');
} finally {
  await browser?.close();
  server.close();
}
