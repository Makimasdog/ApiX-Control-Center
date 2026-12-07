import {fetch} from './local-fetch.mjs';
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {spawn,execFileSync} from 'node:child_process';
import {createHash,randomUUID} from 'node:crypto';
import {mkdtemp,rm,mkdir,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {dirname,join,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {DatabaseSync} from 'node:sqlite';
import {startModelFixture} from './fake-model-http.mjs';
import {serviceDiagnostics,stopService,waitServiceReady} from './service-diagnostics.mjs';
import {rebuildProjection} from '../scripts/verify/rebuild-projection.mjs';

/**
 * P2 Step 2 只读重建校验器验收：
 * 用真实服务（隔离临时数据目录 + fake-pi + 模型 fixture）跑完整协作轮，
 * 再跑 scripts/verify/rebuild-projection.mjs 核对——
 * 1. 真实一轮后全覆盖零差异（green）；
 * 2. 注入无账本证据的历史会话/任务 → 标未覆盖（yellow），不得谎报绿；
 * 3. 旁路篡改任务状态（无事件）→ 投影差异（red，退出码 1）。
 * 全程只使用合成临时 DB，不接触线上或用户数据库。
 */
const root=resolve(dirname(fileURLToPath(import.meta.url)),'..');
const post=async(port,path,body,expected=200)=>{
  const response=await fetch(`http://127.0.0.1:${port}${path}`,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});
  const data=await response.json();
  assert.equal(response.status,expected,JSON.stringify(data));
  return data;
};
const get=async(port,path)=>{const response=await fetch(`http://127.0.0.1:${port}${path}`);assert.equal(response.status,200);return response.json();};
async function waitFor(predicate,timeout=20000){
  const started=Date.now();
  while(Date.now()-started<timeout){const result=await predicate();if(result)return result;await new Promise(done=>setTimeout(done,100));}
  throw new Error('等待服务状态超时');
}
async function freePort(){
  const {createServer}=await import('node:net');
  return new Promise((resolvePort,reject)=>{const server=createServer();server.once('error',reject);server.listen(0,'127.0.0.1',()=>{const port=server.address().port;server.close(()=>resolvePort(port));});});
}
async function isolatedProject(dataDir){
  const project=join(dataDir,'project');
  await mkdir(project);
  execFileSync('git',['-c','core.autocrlf=false','init','-q',project]);
  await writeFile(join(project,'README.md'),'隔离校验项目\n');
  execFileSync('git',['-c','core.autocrlf=false','add','README.md'],{cwd:project});
  execFileSync('git',['-c','core.autocrlf=false','-c','user.name=ApiX Test','-c','user.email=test@example.invalid','commit','-qm','fixture'],{cwd:project});
  return project;
}
/** 跑校验器 CLI，返回退出码与 JSON 报告；verifier 用于跑指定脚本（如基线提交的旧校验器） */
function runVerifier(dbPath,...flags){
  const list=[...flags];
  const verifier=list[0]?.verifier??join(root,'scripts','verify','rebuild-projection.mjs');
  const args=list[0]?.verifier?list.slice(1):list;
  return new Promise(resolveRun=>{
    const child=spawn(process.execPath,[verifier,'--db',dbPath,'--json',...args],{cwd:root,windowsHide:true,stdio:['ignore','pipe','pipe']});
    let stdout='',stderr='';
    child.stdout.on('data',c=>stdout+=c);
    child.stderr.on('data',c=>stderr+=c);
    child.on('close',code=>{
      let report=null;try{report=JSON.parse(stdout);}catch{}
      resolveRun({code,report,stderr});
    });
  });
}
/** 创建→澄清→确认一个会话（模型 fixture 返回单步 api 计划，权限 ask 不自动派发） */
async function readySession(port,projectId,goal){
  let session=await post(port,'/api/coordination/sessions',{projectId,goal});
  for(const [field,value] of Object.entries({scope:'仅隔离项目文件',constraints:'不扩大范围，不启动额外 Agent',deliverable:'实现与验证证据',acceptance:'实际检查通过后人工验收'}))
    session=await post(port,`/api/coordination/sessions/${session.id}/answers`,{revision:session.revision,field,value});
  return session;
}

test('rebuild-projection：真实一轮 green；历史缺证据 yellow；旁路篡改 red',async()=>{
  const dataDir=await mkdtemp(join(tmpdir(),'apix-rebuild-test-'));
  const port=await freePort();
  const model=await startModelFixture();
  let server;
  const dbPath=join(dataDir,'data','apix.sqlite');
  try{
    const project=await isolatedProject(dataDir);
    server=spawn(process.execPath,[join(root,'server.mjs')],{cwd:root,windowsHide:true,env:{...process.env,APIX_LEGACY_API:'0',APIX_DATA_DIR:join(dataDir,'data'),PORT:String(port),APIX_PI_ENTRY:join(root,'test','fake-pi.mjs'),APIX_CODEX_ENTRY:join(root,'test','fake-codex.mjs'),APIX_CLAUDE_ENTRY:join(root,'test','fake-claude.mjs')},stdio:['ignore','ignore','pipe']});
    let stderr='';server.stderr.on('data',c=>stderr=String(stderr+c).slice(-4000));
    await waitServiceReady(serviceDiagnostics(server),`http://127.0.0.1:${port}/api/snapshot`,{timeoutMs:30000});
    await post(port,'/api/manager/settings',{baseUrl:model.baseUrl,model:'fixture-model',apiType:'openai-completions',apiKeyEnv:''});
    const {id:projectId}=await post(port,'/api/projects',{name:'重建校验',path:project});
    // 本用例要观察「确认后停在 plan_review、再手动派发」的全过程，所以显式选逐次确认。
    await post(port,'/api/permissions',{projectId,subject:'apix',mode:'ask_approval',version:0});
    const {id:employeeId}=await post(port,'/api/employees',{name:'实现员工',runtime:'pi',role:'实现'});

    // 会话 A：派发→fake-pi 完成→验收驳回（needs_revision，走 acceptTask 事务）
    let a=await readySession(port,projectId,'完成模块 A');
    a=await post(port,`/api/coordination/sessions/${a.id}/confirm`,{revision:a.revision});
    assert.equal(a.status,'plan_review');
    const taskA=a.tasks[0].id;
    a=await post(port,`/api/coordination/sessions/${a.id}/dispatch`,{planVersion:a.planVersion});
    await waitFor(async()=>(await get(port,`/api/coordination/sessions/${a.id}`)).tasks[0].status==='completed');
    await post(port,`/api/tasks/${taskA}/review`,{accepted:false});
    await waitFor(async()=>(await get(port,`/api/coordination/sessions/${a.id}`)).tasks[0].status==='needs_revision');

    // 会话 B：editPlan 替换计划（旧任务取消须留可重放事件）→hold 运行→stopRun→stopSession
    let b=await readySession(port,projectId,'保持运行后停止');
    b=await post(port,`/api/coordination/sessions/${b.id}/confirm`,{revision:b.revision});
    const oldTaskB=b.tasks[0].id;
    b=await post(port,`/api/coordination/sessions/${b.id}/plan`,{revision:b.revision,planVersion:b.planVersion,steps:[{prompt:'hold',employeeId,dependsOn:[]}]});
    const taskB=b.tasks.find(t=>t.status==='awaiting_approval').id;
    b=await post(port,`/api/coordination/sessions/${b.id}/dispatch`,{planVersion:b.planVersion});
    await waitFor(async()=>(await get(port,`/api/coordination/sessions/${b.id}`)).tasks.find(t=>t.id===taskB)?.status==='running');
    const runB=(await get(port,'/api/snapshot')).runs.find(r=>r.task_id===taskB&&['starting','running'].includes(r.status));
    assert(runB,'hold 运行应存在');
    await post(port,`/api/runs/${runB.id}/stop`,{});
    await waitFor(async()=>(await get(port,`/api/coordination/sessions/${b.id}`)).tasks.find(t=>t.id===taskB)?.status==='cancelled');
    b=await get(port,`/api/coordination/sessions/${b.id}`);
    await post(port,`/api/coordination/sessions/${b.id}/stop`,{revision:b.revision});
    await stopService(server);server=null;

    // 1) 真实一轮：全覆盖零差异
    const green=await runVerifier(dbPath,'--strict');
    assert.equal(green.code,0,green.stderr);
    assert.equal(green.report.verdict,'green',JSON.stringify(green.report.mismatches));
    assert.equal(green.report.mismatchCount,0);
    assert.equal(green.report.uncoveredCount,0);
    assert.equal(green.report.covered.session,2);
    assert.equal(green.report.covered.plan,3,'A 一个计划 + B 编辑前后两个计划');
    assert.equal(green.report.covered.task,3);
    assert.equal(green.report.diffRate,0);

    // 只读直调 also 可用（CLI 之外以 readOnly 打开核对同一结论）
    const readOnly=new DatabaseSync(dbPath,{readOnly:true});
    try{assert.equal(rebuildProjection(readOnly).verdict,'green');}finally{readOnly.close();}

    // 1b) result 兜底证据重放：状态写与 task.result_recorded 事件一致 → 仍 green
    const fallbackResult='Pi result: provider-error\nstderr 兜底证据';
    const withResult=new DatabaseSync(dbPath);
    try{
      withResult.prepare('UPDATE tasks SET result=? WHERE id=?').run(fallbackResult,taskA);
      withResult.prepare('INSERT INTO apix_ledger(project_id,aggregate_id,kind,actor,payload,created_at) VALUES (?,?,?,?,?,?)').run(projectId,taskA,'task.result_recorded','apix',JSON.stringify({result:fallbackResult,reason:'failed-stderr'}),'2026-11-21T00:00:00.000Z');
    }finally{withResult.close();}
    const resultReplay=await runVerifier(dbPath);
    assert.equal(resultReplay.code,0,resultReplay.stderr);
    assert.equal(resultReplay.report.verdict,'green',JSON.stringify(resultReplay.report.mismatches));

    // 2) 注入无账本证据的历史会话/任务 → 未覆盖，yellow，不得报绿
    const write=new DatabaseSync(dbPath);
    try{
      write.prepare("INSERT INTO coordination_sessions(id,project_id,title,status,requirements_json,revision,created_at,updated_at) VALUES ('legacy-s',?,'历史会话','running','{\"goal\":\"历史\"}',1,'2026-01-01T00:00:00.000Z','2026-01-01T00:00:00.000Z')").run(projectId);
      write.prepare("INSERT INTO tasks(id,project_id,runtime,prompt,status,result,created_at,updated_at) VALUES ('legacy-t',?,'pi','历史任务','completed','','2026-01-01T00:00:00.000Z','2026-01-01T00:00:00.000Z')").run(projectId);
    }finally{write.close();}
    const yellow=await runVerifier(dbPath);
    assert.equal(yellow.code,0,yellow.stderr);
    assert.equal(yellow.report.verdict,'yellow');
    assert.equal(yellow.report.mismatchCount,0);
    assert(yellow.report.uncovered.some(u=>u.entity==='session'&&u.id==='legacy-s'));
    assert(yellow.report.uncovered.some(u=>u.entity==='task'&&u.id==='legacy-t'));
    assert.equal((await runVerifier(dbPath,'--strict')).code,1);
    assert.equal((await runVerifier(dbPath,'--project','missing-project')).code,2);

    // 3) 旁路篡改任务状态与结果（无事件）→ 投影差异 red
    // 在隔离的 fixture 中模拟绕过应用约束的数据损坏。
    const tamper=new DatabaseSync(dbPath,{enableForeignKeyConstraints:false});
    try{tamper.prepare("UPDATE tasks SET status='failed',result='旁路篡改' WHERE id=?").run(taskA);tamper.prepare('DELETE FROM tasks WHERE id=?').run(oldTaskB);}finally{tamper.close();}
    const red=await runVerifier(dbPath);
    assert.equal(red.code,1);
    assert.equal(red.report.verdict,'red');
    const mismatch=red.report.mismatches.find(m=>m.entity==='task'&&m.id===taskA&&m.field==='status');
    assert(mismatch,JSON.stringify(red.report.mismatches));
    assert.equal(mismatch.projected,'needs_revision');
    assert.equal(mismatch.actual,'failed');
    const resultMismatch=red.report.mismatches.find(m=>m.entity==='task'&&m.id===taskA&&m.field==='result');
    assert(resultMismatch,'result 旁路篡改也必须被核对出来');
    assert.equal(resultMismatch.projected,fallbackResult);
    assert(red.report.mismatches.some(m=>m.entity==='task'&&m.id===oldTaskB&&m.field==='exists'),'账本记录的任务被删除时应报告差异');
  }finally{
    if(server)await stopService(server).catch(()=>{});
    await model.close();
    await rm(dataDir,{recursive:true,force:true,maxRetries:5,retryDelay:200}).catch(()=>{});
  }
});

/**
 * artifact.collected 引用重放回归。
 *
 * recordOutput 自 2026-11-18 起只向账本写引用（artifactId/runId/digest/contentBytes），全文在 artifacts 表。
 * 校验器此前只读 p.content：正常流程里引用事件与快照同事务、快照紧随其后，缺口被快照吸收；
 * 引用事件一旦落在最近快照之后（如任务重试后的第二次运行），旧校验器读不到新结果。
 *
 * 用真实服务跑出真实 artifact，再按 recordOutput 的写入顺序追加第二次运行（快照后增量），
 * 并用基线提交的旧校验器跑同一份数据库，固定「修复前不 green、修复后正确重放」。
 * 每个场景用基线库的独立副本，互不叠加；全程隔离 fixture，不接触个人数据库。
 */
const BASELINE_VERIFIER_COMMIT='ed55f53';
const STAMP='2026-11-29T00:00:00.000Z';
const SECOND_RUN='11111111-1111-4111-8111-111111111111',SECOND_ARTIFACT='22222222-2222-4222-8222-222222222222';
const SECOND_RESULT='Pi result: 第二次运行的交付正文';
const refOf=text=>({artifactId:SECOND_ARTIFACT,runId:SECOND_RUN,digest:createHash('sha256').update(text).digest('hex'),contentBytes:Buffer.byteLength(text),status:'completed'});

/**
 * 在任务聚合上追加一条 artifact.collected 事件（序号在现有快照之后）。
 * recordTask 真实写入是成对的：任务聚合直写 + 会话聚合镜像（{taskId,payload}），这里保持同一形状与顺序，
 * 只是不追加其后的快照——这样才能得到「引用事件落在最近快照之后」的增量。
 */
function appendArtifactEvent(db,projectId,taskId,payload){
  const insert=db.prepare('INSERT INTO apix_ledger(project_id,aggregate_id,kind,actor,payload,created_at) VALUES (?,?,?,?,?,?)');
  insert.run(projectId,taskId,'artifact.collected','apix',JSON.stringify(payload),STAMP);
  const session=db.prepare('SELECT b.session_id FROM coordination_plan_briefs b JOIN tasks t ON t.plan_id=b.plan_id WHERE t.id=?').get(taskId);
  if(session)insert.run(projectId,session.session_id,'artifact.collected','apix',JSON.stringify({taskId,payload}),STAMP);
}
/** 按 recordOutput 的真实写入顺序追加一次运行：runs、artifacts、账本引用事件，最后把 tasks.result 写成事件声明的值 */
function appendSecondRun(db,projectId,taskId,payload,result){
  db.prepare("INSERT INTO runs(id,task_id,runtime,status,status_source,started_at,ended_at) VALUES (?,?,'pi','completed','process',?,?)").run(SECOND_RUN,taskId,STAMP,STAMP);
  db.prepare("INSERT INTO artifacts(id,run_id,kind,content,created_at) VALUES (?,?,'agent-response',?,?)").run(SECOND_ARTIFACT,SECOND_RUN,SECOND_RESULT,STAMP);
  appendArtifactEvent(db,projectId,taskId,payload);
  db.prepare('UPDATE tasks SET result=? WHERE id=?').run(result,taskId);
}
/** 基线库的独立副本：场景之间互不叠加 */
function copyDatabase(dataDir,source){
  const copy=join(dataDir,`replay-${randomUUID()}.sqlite`);
  const db=new DatabaseSync(source);
  try{db.exec(`VACUUM INTO '${copy}'`);}finally{db.close();}
  return copy;
}

test('artifact.collected 引用重放：旧校验器读不到，新校验器核对归属与摘要后重放',async()=>{
  const dataDir=await mkdtemp(join(tmpdir(),'apix-replay-ref-'));
  const port=await freePort();
  const model=await startModelFixture();
  let server;
  const dbPath=join(dataDir,'data','apix.sqlite');
  try{
    const project=await isolatedProject(dataDir);
    server=spawn(process.execPath,[join(root,'server.mjs')],{cwd:root,windowsHide:true,env:{...process.env,APIX_LEGACY_API:'0',APIX_DATA_DIR:join(dataDir,'data'),PORT:String(port),APIX_PI_ENTRY:join(root,'test','fake-pi.mjs'),APIX_CODEX_ENTRY:join(root,'test','fake-codex.mjs'),APIX_CLAUDE_ENTRY:join(root,'test','fake-claude.mjs')},stdio:['ignore','ignore','pipe']});
    await waitServiceReady(serviceDiagnostics(server),`http://127.0.0.1:${port}/api/snapshot`,{timeoutMs:30000});
    await post(port,'/api/manager/settings',{baseUrl:model.baseUrl,model:'fixture-model',apiType:'openai-completions',apiKeyEnv:''});
    const {id:projectId}=await post(port,'/api/projects',{name:'引用重放',path:project});
    // 同上：确认后必须停在 plan_review 才能手动派发，这里显式选逐次确认。
    await post(port,'/api/permissions',{projectId,subject:'apix',mode:'ask_approval',version:0});
    await post(port,'/api/employees',{name:'实现员工',runtime:'pi',role:'实现'});
    // 两个会话各跑完一个任务：taskA 是被核对的任务，taskB 只用来提供「别人的产物」
    const completedTask=async goal=>{
      let s=await readySession(port,projectId,goal);
      s=await post(port,`/api/coordination/sessions/${s.id}/confirm`,{revision:s.revision});
      s=await post(port,`/api/coordination/sessions/${s.id}/dispatch`,{planVersion:s.planVersion});
      await waitFor(async()=>(await get(port,`/api/coordination/sessions/${s.id}`)).tasks[0].status==='completed');
      return s.tasks[0].id;
    };
    const taskA=await completedTask('完成模块 A');
    const taskB=await completedTask('完成模块 B');
    await stopService(server);server=null;

    const baseline=join(dataDir,'baseline-rebuild-projection.mjs');
    await writeFile(baseline,execFileSync('git',['show',`${BASELINE_VERIFIER_COMMIT}:scripts/verify/rebuild-projection.mjs`],{cwd:root}));
    const read=new DatabaseSync(dbPath,{readOnly:true});
    let artifactB;
    try{artifactB=read.prepare('SELECT a.id,a.run_id,a.content FROM artifacts a JOIN runs r ON r.id=a.run_id WHERE r.task_id=?').get(taskB);}finally{read.close();}
    const validRef=refOf(SECOND_RESULT);
    const baselineRun=db=>runVerifier(db,{verifier:baseline});

    // 0) 控制组：不追加任何增量，两版校验器都 green（说明下面的差异确实来自增量重放）
    const control=copyDatabase(dataDir,dbPath);
    assert.equal((await baselineRun(control)).report.verdict,'green');
    assert.equal((await runVerifier(control)).report.verdict,'green');

    // 1) 有效引用落在最近快照之后：旧校验器只读 p.content，把合法状态误报为 result 差异
    const valid=copyDatabase(dataDir,dbPath);
    const w1=new DatabaseSync(valid);
    try{appendSecondRun(w1,projectId,taskA,validRef,SECOND_RESULT);}finally{w1.close();}
    const before=await baselineRun(valid);
    assert.equal(before.report.verdict,'red','旧校验器读不到快照后的产物引用');
    assert(before.report.mismatches.some(m=>m.entity==='task'&&m.id===taskA&&m.field==='result'),JSON.stringify(before.report.mismatches));
    const after=await runVerifier(valid);
    assert.equal(after.code,0,after.stderr);
    assert.equal(after.report.verdict,'green',JSON.stringify(after.report.mismatches));
    assert.equal(after.report.mismatchCount,0);
    assert.equal(after.report.uncoveredCount,0);

    // 2) 引用有效但真实表被旁路改写：新校验器仍然抓到，修复没有变宽松
    const tampered=copyDatabase(dataDir,dbPath);
    const w2=new DatabaseSync(tampered);
    try{appendSecondRun(w2,projectId,taskA,validRef,'旁路改写，不是产物全文');}finally{w2.close();}
    const tamperedReport=await runVerifier(tampered);
    assert.equal(tamperedReport.code,1);
    assert.equal(tamperedReport.report.verdict,'red');
    assert(tamperedReport.report.mismatches.some(m=>m.entity==='task'&&m.id===taskA&&m.field==='result'&&m.projected===SECOND_RESULT));

    // 3) 旧格式内联 content 落在快照之后：两版校验器都按原文重放
    const inline=copyDatabase(dataDir,dbPath);
    const w3=new DatabaseSync(inline);
    try{appendSecondRun(w3,projectId,taskA,{...validRef,content:'旧格式内联正文'},'旧格式内联正文');}finally{w3.close();}
    assert.equal((await baselineRun(inline)).report.verdict,'green');
    assert.equal((await runVerifier(inline)).report.verdict,'green');

    // 4) 失效引用：产物行不存在 → 证据不足，yellow；--strict 退出 1，不得报 green
    const missing=copyDatabase(dataDir,dbPath);
    const w4=new DatabaseSync(missing);
    try{appendSecondRun(w4,projectId,taskA,{...validRef,artifactId:'00000000-0000-0000-0000-000000000000'},SECOND_RESULT);}finally{w4.close();}
    const missingReport=await runVerifier(missing);
    assert.equal(missingReport.report.verdict,'yellow',JSON.stringify(missingReport.report.mismatches));
    assert.equal(missingReport.report.mismatchCount,0);
    assert(missingReport.report.uncovered.some(u=>u.entity==='task'&&u.id===taskA&&/产物引用缺失/.test(u.reason)),JSON.stringify(missingReport.report.uncovered));
    assert.equal((await runVerifier(missing,'--strict')).code,1);

    // 5) 跨归属引用：taskA 的事件引用 taskB 的产物 → red，退出码 1，不得报 green
    const foreign=copyDatabase(dataDir,dbPath);
    const w5=new DatabaseSync(foreign);
    const foreignRef={...validRef,artifactId:artifactB.id,runId:artifactB.run_id,digest:createHash('sha256').update(artifactB.content).digest('hex'),contentBytes:Buffer.byteLength(artifactB.content)};
    try{appendSecondRun(w5,projectId,taskA,foreignRef,SECOND_RESULT);}finally{w5.close();}
    const foreignReport=await runVerifier(foreign);
    assert.equal(foreignReport.code,1);
    assert.equal(foreignReport.report.verdict,'red');
    assert(foreignReport.report.mismatches.some(m=>m.entity==='task'&&m.id===taskA&&/产物归属不符/.test(m.reason)),JSON.stringify(foreignReport.report.mismatches));

    // 6) 同归属但 digest 与实际产物不符 → red
    const stale=copyDatabase(dataDir,dbPath);
    const w6=new DatabaseSync(stale);
    try{appendSecondRun(w6,projectId,taskA,{...validRef,digest:'deadbeef'.repeat(8)},SECOND_RESULT);}finally{w6.close();}
    const staleReport=await runVerifier(stale);
    assert.equal(staleReport.code,1);
    assert.equal(staleReport.report.verdict,'red');
    assert(staleReport.report.mismatches.some(m=>m.entity==='task'&&m.id===taskA&&/产物摘要不符/.test(m.reason)),JSON.stringify(staleReport.report.mismatches));

    // 7) 同归属但 contentBytes 与实际产物不符 → red
    const wrongLength=copyDatabase(dataDir,dbPath);
    const w7=new DatabaseSync(wrongLength);
    try{appendSecondRun(w7,projectId,taskA,{...validRef,contentBytes:1},SECOND_RESULT);}finally{w7.close();}
    const wrongLengthReport=await runVerifier(wrongLength);
    assert.equal(wrongLengthReport.code,1);
    assert.equal(wrongLengthReport.report.verdict,'red');
    assert(wrongLengthReport.report.mismatches.some(m=>m.entity==='task'&&m.id===taskA&&/产物长度不符/.test(m.reason)),JSON.stringify(wrongLengthReport.report.mismatches));

    // 8) 过渡格式：引用只带 artifactId/runId，没有 digest/contentBytes 可核对 → 不误报，green
    const partial=copyDatabase(dataDir,dbPath);
    const w8=new DatabaseSync(partial);
    try{appendSecondRun(w8,projectId,taskA,{artifactId:SECOND_ARTIFACT,runId:SECOND_RUN,status:'completed'},SECOND_RESULT);}finally{w8.close();}
    const partialReport=await runVerifier(partial);
    assert.equal(partialReport.code,0,partialReport.stderr);
    assert.equal(partialReport.report.verdict,'green',JSON.stringify(partialReport.report.mismatches));
  }finally{
    if(server)await stopService(server).catch(()=>{});
    await model.close();
    await rm(dataDir,{recursive:true,force:true,maxRetries:5,retryDelay:200}).catch(()=>{});
  }
});
