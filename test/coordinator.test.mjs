import {fetch,authorizePage} from './local-fetch.mjs';
import { test } from 'node:test';
import {listenFixtureHttp,serviceDiagnostics,waitServiceReady,stopService} from './service-diagnostics.mjs';
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { mkdtemp, rm, writeFile, readFile, mkdir, symlink } from 'node:fs/promises';
import { realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath,pathToFileURL } from 'node:url';
import { createServer } from 'node:net';
import { createServer as createHttpServer } from 'node:http';
import { DatabaseSync } from 'node:sqlite';
import { createTaskScheduler } from '../src/coordination/task-scheduler.mjs';
import { createRuntimeAdapters } from '../dist/src/agents/runtime-adapters.js';
import {codexDesktopExecutable} from '../src/infrastructure/executable.mjs';
import { BUILTIN_PROVIDERS } from '../dist/src/models/model-providers.js';
import { createCodeHandoffs } from '../src/projects/code-handoffs.mjs';
import {startModelFixture} from './fake-model-http.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');

test('real Codex CLI actively asks through the task mailbox and passes automated acceptance',{
  skip:process.env.APIX_REAL_CODEX_QUESTION!=='1',timeout:380000,
},async()=>{
  const cli=process.env.APIX_CODEX_ENTRY;
  assert(cli&&/codex(?:\.exe)?$/i.test(cli),'Select the installed Codex executable with APIX_CODEX_ENTRY');
  const version=execFileSync(cli,['--version'],{encoding:'utf8',timeout:15000}).trim();
  assert.match(version,/^codex-cli /);
  await harness(async h=>{
    await writeFile(join(h.project,'README.md'),'a.txt 统一使用 LF 换行。\n');
    await writeFile(join(h.project,'.gitattributes'),'a.txt text eol=lf\n');
    await writeFile(join(h.project,'verify.mjs'),"import assert from 'node:assert/strict';import {readFileSync} from 'node:fs';assert.deepEqual(readFileSync('a.txt'),Buffer.from('APX-CLI-READY\\n'));console.log('REAL_CODEX_MAILBOX_CHECK_OK');");
    execFileSync('git',['add','--','README.md','.gitattributes','verify.mjs'],{cwd:h.project});
    execFileSync('git',['-c','user.name=ApiX Test','-c','user.email=test@example.invalid','commit','-m','approve isolated mailbox check'],{cwd:h.project,stdio:'ignore'});
    const projectId=(await h.request('/api/projects',{name:'真实 Codex CLI 信箱验收',path:h.project})).id;
    const {id:employeeId}=await h.request('/api/employees',{name:'真实 Codex CLI',role:'实现',runtime:'codex'});
    await h.request(`/api/employees/${employeeId}/capabilities`,{version:0,model:'',reasoningEffort:'low',reasoningLevel:3,contextTokens:32000});
    await h.request(`/api/projects/${projectId}/workflow`,{version:0,enabled:true,approved:true,managerVersion:0,employees:[{id:employeeId,version:0}]});
    await h.request(`/api/projects/${projectId}/autonomy`,{version:0,enabled:true,approved:true,maxRepairs:0,maxMinutes:6,maxRunMinutes:4,checkpointMinutes:4,autoReassign:false,taskCapMinor:null,checks:[{id:'tests',args:['verify.mjs'],timeoutMs:5000}]});
    const screenshots=process.env.APIX_REAL_CODEX_SCREENSHOTS;
    const parent=await h.request('/api/assistant/sessions',{projectId});
    const parentPath='/api/assistant/sessions/'+parent.id;
    const browser=screenshots?await (await import(process.env.APIX_PLAYWRIGHT_MODULE?pathToFileURL(process.env.APIX_PLAYWRIGHT_MODULE).href:'playwright')).chromium.launch({headless:true,executablePath:process.env.APIX_BROWSER_EXECUTABLE}):null;
    try{
    const page=await browser?.newPage({viewport:{width:1440,height:1150}});
    if(page){
      await mkdir(screenshots,{recursive:true});
      await authorizePage(page,h.origin);
      await page.addInitScript(({projectId,parentId})=>{
        localStorage.setItem('apix.selectedProject',projectId);
        localStorage.setItem('apix.assistant.'+projectId,parentId);
        const animate=Element.prototype.animate;
        Element.prototype.animate=function(...args){
          const animation=animate.apply(this,args);
          if(this.matches('.collaboration-wire[data-kind="delivery"] i')&&!window.deliveryAnimationCaptured){
            window.deliveryAnimationCaptured=true;
            animation.pause();
            animation.currentTime=425;
          }
          return animation;
        };
      },{projectId,parentId:parent.id});
      await page.goto(h.origin);
      await page.locator('#assistant-input').waitFor();
    }
    await h.request(parentPath+'/messages',{content:'fixture-loop-delegate：让 Codex 核对项目换行约定，交付 a.txt 并自动验收。'});
    const childId=await waitFor(async()=>{
      const state=await h.request(parentPath);
      assert.equal(state.pending,null);
      assert.notEqual(state.status,'attention',JSON.stringify(state.events.slice(-3)));
      return state.child_session_id??state.events.find(event=>event.kind==='delegation_result')?.body.id;
    });
    const base='/api/coordination/sessions/'+childId;
    let s=await waitFor(async()=>{
      const child=await h.request(base);
      return child.tasks.length?child:null;
    });
    console.log('REAL_CODEX_CLI_DISPATCHED');
    const deliveryShot=page?.waitForFunction(()=>window.deliveryAnimationCaptured,{},{timeout:300000}).then(async()=>{
      await page.locator('.collaboration-scene').screenshot({path:join(screenshots,'02-real-delivery.png')});
    }).then(()=>null,error=>error);
    let report;const deadline=Date.now()+300000;
    while(Date.now()<deadline){
      s=await h.request(base);
      const task=await h.request('/api/tasks/'+s.tasks[0].id+'/details');
      const run=task.runs[0];
      if(run){
        const runPath='/api/runs/'+run.id;
        const items=await h.request(runPath+'/interactions');
        const page=await h.request(runPath+'/runtime-events?limit=200');
        report={version,backend:run.runtimeInfo.backend,run:run.status,phase:run.runtimeInfo.phase,
          questions:items.map(i=>({id:i.id,state:i.state,source:i.answerSource,delivery:i.answerDelivery,format:i.request.answerFormat})),
          events:page.items.filter(e=>e.kind.startsWith('interaction.')).map(e=>({kind:e.kind,sources:e.payload.sources})),
          ...(s.autonomy.state==='attention'?{reason:s.autonomy.reason,excerpt:String(task.task.result??'').replace(/https?:\/\/\S+/g,'<address>').replace(/\b[A-Za-z0-9_-]{24,}\b/g,'<id>').slice(-650)}:{})};
        if(s.autonomy.state==='attention'||s.autonomy.state==='completed')break;
        if(items.some(item=>item.state==='pending'&&!item.reviewing)&&await page?.locator('#assistant-worker-interactions [data-interaction]').count())break;
      }
      await delay(350);
    }
    console.log('REAL_CODEX_CLI_QUESTION '+JSON.stringify({...report,state:s.autonomy.state,checks:s.autonomy.checks.map(c=>c.status)}));
    assert.equal(report?.backend,'cli');
    assert.equal(s.autonomy.state,'completed');
    assert.equal(s.workerQuestions.length,0);
    assert.equal(report.questions.length,1);assert.equal(report.questions[0].format,'cli');assert.equal(report.questions[0].source,'apix');assert.equal(report.questions[0].delivery,'accepted');
    assert(report.events.some(e=>e.kind==='interaction.auto_answer_queued'&&e.sources.includes('project:README.md')));
    assert.equal(report.events.filter(e=>e.kind==='interaction.cli_reply_received').length,1);
    assert(s.tasks.every(t=>t.status==='accepted'&&t.delivery_commit));
    assert(s.autonomy.checks.some(c=>c.status==='passed'&&c.body.tests.some(t=>t.output.includes('REAL_CODEX_MAILBOX_CHECK_OK'))));
    const activity=await h.request(base+'/activity');
    const question=activity.events.find(event=>event.from===employeeId&&event.kind==='message'&&event.preview.includes('换行'));
    const answer=activity.events.find(event=>event.to===employeeId&&event.kind==='message'&&event.preview.includes('LF'));
    assert(question&&answer&&question.time<=answer.time);
    if(page){
      const transcript=page.locator('#assistant-transcript');
      await transcript.getByText(question.preview,{exact:true}).waitFor();
      await transcript.getByText(answer.preview,{exact:true}).waitFor();
      const order=await transcript.locator('.chat-bubble').allTextContents();
      assert(order.findIndex(text=>text.includes(question.preview))<order.findIndex(text=>text.includes(answer.preview)));
      await transcript.getByText(question.preview,{exact:true}).scrollIntoViewIfNeeded();
      await page.screenshot({path:join(screenshots,'01-real-question-answer.png')});
      const failure=await deliveryShot;
      if(failure)throw failure;
    }
    } finally {await browser?.close();}
  },{APIX_CODEX_ENTRY:cli,APIX_FIXTURE_WORKER_QUESTIONS:'real-cli',APIX_SUPERVISION_TICK_MS:'1000'});
});

test('terminal CLI question is answered from project evidence, retried, and accepted',{timeout:120000},async()=>{
  await harness(async h=>{
    await writeFile(join(h.project,'README.md'),'a.txt 统一使用 LF 换行。\n');
    await writeFile(join(h.project,'.gitattributes'),'a.txt -text\n');
    await writeFile(join(h.project,'verify.mjs'),"import assert from 'node:assert/strict';import{readFileSync}from'node:fs';assert.equal(readFileSync('a.txt','utf8').replace(/\\r\\n/g,'\\n'),'good\\n');console.log('TERMINAL_TAKEOVER_CHECK_OK');");
    execFileSync('git',['add','--','README.md','.gitattributes','verify.mjs'],{cwd:h.project});
    execFileSync('git',['-c','user.name=ApiX Test','-c','user.email=test@example.invalid','commit','-m','terminal question check'],{cwd:h.project,stdio:'ignore'});
    const projectId=(await h.request('/api/projects',{name:'终端问句接管',path:h.project})).id;
    const {id:employeeId}=await h.request('/api/employees',{name:'终端问答员工',role:'实现',runtime:'codex'});
    await h.request(`/api/employees/${employeeId}/capabilities`,{version:0,model:'fixture-model',reasoningLevel:3,contextTokens:32000});
    await h.request(`/api/projects/${projectId}/workflow`,{version:0,enabled:true,approved:true,managerVersion:0,employees:[{id:employeeId,version:0}]});
    await h.request(`/api/projects/${projectId}/autonomy`,{version:0,enabled:true,approved:true,maxRepairs:1,maxMinutes:2,maxRunMinutes:1,checkpointMinutes:1,autoReassign:false,taskCapMinor:null,checks:[{id:'tests',args:['verify.mjs'],timeoutMs:5000}]});
    let s=await h.request('/api/coordination/sessions',{projectId,goal:'完成终端问句的自动接管'}),base='/api/coordination/sessions/'+s.id;
    for(const [field,value] of Object.entries({scope:'仅 a.txt',constraints:'answer from conventions',deliverable:'a.txt content',acceptance:'verify.mjs passes'}))s=await h.request(base+'/answers',{revision:s.revision,field,value});
    s=await h.request(base+'/confirm',{revision:s.revision});assert.equal(s.status,'running');
    let report;
    for(let i=0;i<1800;i++){
      s=await h.request(base);const task=s.tasks[0];const details=await h.request('/api/tasks/'+task.id+'/details');
      report={state:s.autonomy.state,status:task.status,repairs:s.autonomy.repairs,checks:s.autonomy.checks,events:s.turns};
      if(s.autonomy.state==='completed'||s.autonomy.state==='attention')break;
      await new Promise(r=>setTimeout(r,100));
    }
    const events=(await h.request('/api/tasks/'+s.tasks[0].id+'/details')).artifacts;
    assert.equal(report.state,'completed',JSON.stringify({tasks:s.tasks,autonomy:s.autonomy,artifacts:events}));
    assert(s.tasks.every(t=>t.status==='accepted'&&t.delivery_commit));
    assert(report.checks.some(c=>c.status==='passed'&&c.body.tests.some(t=>t.output.includes('TERMINAL_TAKEOVER_CHECK_OK'))));
  },{APIX_CODEX_ENTRY:join(root,'test/fake-codex.mjs'),APIX_FIXTURE_WORKER_QUESTIONS:'terminal-question'});
});

test('adapter registration distinguishes invalid IDs from builtins without replacing their commands',()=>{
  const db=new DatabaseSync(':memory:');
  db.exec('CREATE TABLE tasks(id TEXT,runtime TEXT,status TEXT)');
  try {
    const adapters=createRuntimeAdapters({db,row:(sql,...p)=>db.prepare(sql).get(...p),rows:(sql,...p)=>db.prepare(sql).all(...p),now:()=>''},()=>process.execPath);
    const input={name:'Custom worker',executable:process.execPath,args:[],format:'plain'};
    for(const id of ['Pi','Claude Code','qoder_cli','1-worker','worker.cli'])assert.throws(()=>adapters.register({...input,id}),/以小写英文字母开头/);
    for(const id of ['pi','codex','claude','gemini','opencode','kimi']){
      const before=adapters.command(id);
      assert.throws(()=>adapters.register({id}),error=>error.message.includes('已有内置适配器')&&error.message.includes('子代理与任务')&&error.message.includes('重新扫描'));
      assert.deepEqual(adapters.command(id),before);
    }
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM apix_adapters').get().n,0);
    assert.equal(adapters.register({...input,id:'qoder-cli'}).available,true);
    adapters.register({...input,id:'qoder-cli',name:'Updated',args:['worker.mjs']});
    assert.deepEqual(adapters.command('qoder-cli'),{executable:process.execPath,prefix:['worker.mjs']});
    db.prepare('INSERT INTO tasks VALUES (?,?,?)').run('busy','qoder-cli','unknown');
    assert.throws(()=>adapters.register({...input,id:'qoder-cli'}),/待处理任务/);
    assert.deepEqual(adapters.command('qoder-cli').prefix,['worker.mjs']);
  } finally { db.close(); }
});

test('Assistant can start a general conversation without selecting a project or registering employees',async()=>harness(async h=>{
  const s=await h.request('/api/assistant/sessions',{});assert(s.project_id);
  const snapshot=await h.request('/api/snapshot');assert.equal(snapshot.employees.length,0);const project=snapshot.projects.find(p=>p.id===s.project_id);assert.equal(project.name,'通用工作区');assert(project.path.startsWith(join(realpathSync.native(h.dir),'data')));
  const message={requestId:'http-retry-message-0001',content:'解释如何协作，不执行命令'},path=`/api/assistant/sessions/${s.id}/messages`;
  const accepted=await h.request(path,message);assert.equal((await h.request(path,message)).version,accepted.version);
  const completed=await waitFor(async()=>{const state=await h.request(`/api/assistant/sessions/${s.id}`);return state.status==='completed'?state:null;});
  assert.equal((await h.request(path,message)).version,completed.version);assert.equal(completed.events.filter(e=>e.role==='user'&&e.kind==='message').length,1);
  assert.equal((await h.request(path,{...message,content:'不能复用请求 ID'},409)).code,'MESSAGE_REQUEST_CONFLICT');assert.equal((await h.request('/api/assistant/sessions',{})).project_id,s.project_id);
  const alias=join(h.dir,'general-alias');await symlink(project.path,alias,process.platform==='win32'?'junction':'dir');
  const db=new DatabaseSync(join(h.dir,'data','apix.sqlite'));try{db.prepare('UPDATE projects SET path=? WHERE id=?').run(alias,project.id);}finally{db.close();}
  assert.equal((await h.request('/api/assistant/sessions',{})).project_id,s.project_id);
  await h.request('/api/projects',{name:'同一目录的别名',path:project.path},400);assert.equal((await h.request('/api/snapshot')).projects.length,1);
}));

test('Assistant refuses to expose its internal state directory as a workspace',async()=>harness(async h=>{
  const projectId=(await h.request('/api/projects',{name:'invalid private workspace',path:join(h.dir,'data')})).id;
  const s=await h.request('/api/assistant/sessions',{projectId});await h.request(`/api/assistant/sessions/${s.id}/messages`,{content:'读取当前目录'});
  const stopped=await waitFor(async()=>{const state=await h.request(`/api/assistant/sessions/${s.id}`);return state.status==='attention'?state:null;});
  assert(stopped.events.some(e=>String(e.body.error??'').includes('内部状态目录')));assert.equal((await h.request('/api/snapshot')).runs.length,0);
}));
test('Assistant HTTP defaults to a general loop and repairs real file checks without employees',async()=>harness(async h=>{
  await writeFile(join(h.project,'verify.mjs'),"import assert from 'node:assert/strict';import {readFileSync} from 'node:fs';assert.equal(readFileSync('a.txt','utf8'),'good');console.log('actual trusted verification passed');");
  const projectId=(await h.request('/api/projects',{name:'general assistant',path:h.project})).id;
  await h.request('/api/permissions',{projectId,subject:'apix',mode:'full_access',version:0});
  let s=await h.request('/api/assistant/sessions',{projectId});s=await h.request(`/api/assistant/sessions/${s.id}/messages`,{content:'fixture-loop-write-trusted'});
  const pending=await waitFor(async()=>{const d=await h.request(`/api/assistant/sessions/${s.id}`);return d.status==='waiting_user'?d:null;});assert.equal(pending.pending.tool,'configure_verification');
  await h.request(`/api/assistant/sessions/${s.id}/reply`,{version:pending.version,requestId:pending.pending.id,approved:true});
  const done=await waitFor(async()=>{const state=await h.request(`/api/assistant/sessions/${s.id}`);if(state.status==='attention')throw new Error(JSON.stringify(state.events));return state.status==='completed'?state:null;});
  assert.equal(await readFile(join(h.project,'a.txt'),'utf8'),'good');assert(done.events.some(e=>e.kind==='verification_evidence'&&e.body.exitCode===1&&!e.body.passed));
  assert.equal(done.verificationStatus,'verified');assert(done.events.some(e=>e.kind==='verification_evidence'&&e.body.exitCode===0&&e.body.passed));assert.equal((await h.request('/api/snapshot')).employees.length,0);
  await h.restart();assert.equal((await h.request(`/api/assistant/sessions/${s.id}`)).status,'completed');
}));

test('Assistant HTTP choice survives refresh and an explicit approval policy still gates a side effect',async()=>harness(async h=>{
  const projectId=(await h.request('/api/projects',{name:'assistant approval',path:h.project})).id;
  let s=await h.request('/api/assistant/sessions',{projectId});await h.request(`/api/assistant/sessions/${s.id}/messages`,{content:'fixture-loop-choice'});
  s=await waitFor(async()=>{const current=await h.request(`/api/assistant/sessions/${s.id}`);return current.status==='waiting_user'?current:null;});
  await h.restart();s=await h.request(`/api/assistant/sessions/${s.id}`);assert.equal(s.pending.multiple,true);
  await h.request(`/api/assistant/sessions/${s.id}/reply`,{version:s.version,requestId:s.pending.id,selected:['后端','文档'],content:'保持兼容'});
  await waitFor(async()=>(await h.request(`/api/assistant/sessions/${s.id}`)).status==='completed');
  // 默认已是全自动；本用例验证「用户显式选择逐次确认」时写文件仍要先问。
  await h.request('/api/permissions',{projectId,subject:'apix',mode:'ask_approval',version:0});
  let write=await h.request('/api/assistant/sessions',{projectId});await h.request(`/api/assistant/sessions/${write.id}/messages`,{content:'fixture-loop-write'});
  write=await waitFor(async()=>{const current=await h.request(`/api/assistant/sessions/${write.id}`);return current.status==='waiting_user'?current:null;});
  assert.equal(write.pending.tool,'write_file');await assert.rejects(()=>readFile(join(h.project,'a.txt')));
  await h.request(`/api/assistant/sessions/${write.id}/stop`,{});
}));

test('Main assistant dispatches discovered subagents with only its own scoped authorization',async()=>harness(async h=>{
  const snapshot=await h.request('/api/snapshot');
  assert.equal(snapshot.employees.length,0);
  assert(snapshot.runtimes.some(runtime=>runtime.id==='codex'&&runtime.available&&runtime.managed));
  const projectId=(await h.request('/api/projects',{name:'scoped delegation',path:h.project})).id;
  // 默认是全自动，所以第一档必须先显式切到逐次确认，才能验证审批真的拦住了副作用。
  for(const [version,mode] of ['ask_approval','full_access','read_only'].entries()){
    await h.request('/api/permissions',{projectId,subject:'apix',mode,version});
    const initial=await h.request('/api/permissions?projectId='+projectId);
    const before=(await h.request('/api/snapshot')).runs.length;
    const parent=await h.request('/api/assistant/sessions',{projectId});
    const path='/api/assistant/sessions/'+parent.id;
    await h.request(path+'/messages',{content:'fixture-auto-subagent'+(mode==='full_access'?' automatic':'')});
    if(mode==='ask_approval'){
      const waiting=await waitFor(async()=>{const s=await h.request(path);return s.pending?s:null;});
      assert.equal(waiting.pending.tool,'delegate_subagent');
      assert.equal((await h.request('/api/snapshot')).runs.length,before);
      await h.request(path+'/reply',{version:waiting.version,requestId:waiting.pending.id,approved:true});
    }
    const final=await waitFor(async()=>{const s=await h.request(path);
      assert.equal(s.pending,null,JSON.stringify(s.events.slice(-4)));
      if(s.status==='attention'){assert.equal(mode,'read_only',JSON.stringify(s.events.slice(-5)));return s;}
      return ['completed','blocked'].includes(s.status)?s:null;
    });
    assert.equal(final.events.filter(e=>e.kind==='request'&&e.body.tool==='delegate_subagent').length,mode==='ask_approval'?1:0);
    const prompt=h.model.calls.find(call=>call.body.messages?.at(-1)?.content?.includes('fixture-auto-subagent'))?.body.messages.at(-1).content;
    assert.match(prompt,/"subagents":\[\{"runtime":"codex","name":"Codex CLI"\}\]/);
    assert.match(prompt,/"name":"delegate_subagent"/);
    assert.doesNotMatch(prompt,/"name":"(?:configure_agents|delegate)"/);
    const latest=await h.request('/api/snapshot');
    assert.equal(latest.employees.length,0);
    assert.deepEqual(await h.request('/api/permissions?projectId='+projectId),initial);
    if(mode==='read_only'){
      assert(!final.events.some(e=>e.kind==='tool_started'&&e.body.tool==='delegate_subagent'));
      assert.equal(latest.runs.length,before);
      continue;
    }
    assert.equal(final.status,'completed',JSON.stringify(final.events.slice(-6)));
    assert.equal(final.child_session_id,null);
    assert.equal(latest.runs.length,before+1);
    const result=final.events.find(e=>e.kind==='delegation_result').body;
    const [task]=result.tasks;
    assert.equal(task.runtime,'codex');
    assert.equal(task.status,'completed',JSON.stringify(task));
    assert.equal(task.run.exit_code,0);
    assert(task.artifactId);
    assert.equal(task.output.trim(),'actual scoped CLI output');
    assert.equal(task.deliveryCommit,null);
    assert.notEqual(resolve(task.workspacePath),resolve(h.project));
    assert.equal(resolve(await readFile(join(task.workspacePath,'subagent-proof.txt'),'utf8')),resolve(task.workspacePath));
    await assert.rejects(readFile(join(h.project,'subagent-proof.txt')), {code:'ENOENT'});
    const child=await h.request('/api/coordination/sessions/'+result.id);
    assert.equal(child.tasks.length,1);
    await h.request('/api/permissions',{projectId,subject:child.tasks[0].employee_id,mode:'full_access',version:0},400);
    const audit=new DatabaseSync(join(h.dir,'data','apix.sqlite'),{readOnly:true});
    try{
      assert.equal(audit.prepare('SELECT source FROM apix_grants WHERE task_id=?').get(task.id).source,'assistant');
      const grant=audit.prepare("SELECT payload FROM apix_ledger WHERE aggregate_id=? AND kind='execution.authorized'").get(task.id);
      const scope=JSON.parse(grant.payload).assistant;
      assert.equal(scope.sessionId,parent.id);
      assert.equal(scope.approved,mode==='ask_approval');
      assert.equal(scope.toolEventId,final.events.find(e=>e.kind==='tool_started'&&e.body.tool==='delegate_subagent').id);
    }finally{audit.close();}
    assert(result.reports.some(report=>report.payload.includes('fixture mailbox evidence')));
  }
  await h.request('/api/permissions',{projectId,subject:'apix',mode:'full_access',version:3});
  const parent=await h.request('/api/assistant/sessions',{projectId});
  const path='/api/assistant/sessions/'+parent.id;
  await h.request(path+'/messages',{content:'fixture-auto-subagent stop-run'});
  const active=await waitFor(async()=>{
    const s=await h.request(path);
    if(s.status==='attention')throw new Error(JSON.stringify(s.events.slice(-5)));
    if(s.status!=='waiting_agents')return null;
    const child=await h.request('/api/coordination/sessions/'+s.child_session_id);
    const task=child.tasks[0];
    return task.status==='running'?task:null;
  });
  await h.request(path+'/stop',{});
  const stopped=await waitFor(async()=>{
    const detail=await h.request('/api/tasks/'+active.id+'/details');
    return detail.task.status==='cancelled'?detail:null;
  });
  assert.equal((await h.request(path)).status,'stopped');
  assert(stopped.runs.every(run=>run.status==='cancelled'));

  const executionPath=`/api/projects/${projectId}/execution`;
  await h.request(executionPath,{version:0,paused:true});
  const queuedParent=await h.request('/api/assistant/sessions',{projectId});
  const queuedPath='/api/assistant/sessions/'+queuedParent.id;
  await h.request(queuedPath+'/messages',{content:'fixture-auto-subagent'});
  const queuedTask=await waitFor(async()=>{
    const s=await h.request(queuedPath);
    if(!s.child_session_id)return null;
    const child=await h.request('/api/coordination/sessions/'+s.child_session_id);
    return child.tasks[0].status==='queued'?child.tasks[0]:null;
  });
  const beforeRevocation=await h.request('/api/tasks/'+queuedTask.id+'/details');
  assert.equal(beforeRevocation.runs.length,0);
  await h.request('/api/permissions',{projectId,subject:'apix',mode:'read_only',version:4});
  await h.request(executionPath,{version:1,paused:false});
  const revoked=await waitFor(async()=>{
    const s=await h.request(queuedPath);
    return s.events.find(e=>e.kind==='delegation_result');
  });
  assert.equal(revoked.body.tasks[0].status,'cancelled');
  const afterRevocation=await h.request('/api/tasks/'+queuedTask.id+'/details');
  assert.equal(afterRevocation.runs.length,0);
},Object.fromEntries(['PI','CLAUDE','GEMINI','OPENCODE','KIMI'].map(id=>[`APIX_${id}_ENTRY`,join(root,'test/missing-subagent-fixture.mjs')]))));

test('project Agent sessions run without employee registration and keep their own turn history',async()=>harness(async h=>{
  const {request}=h;
  const projectId=(await request('/api/projects',{name:'Agent sessions',path:h.project})).id;
  await request('/api/permissions',{projectId,subject:'runtime:codex',mode:'ask_approval',version:0});
  const otherPath=join(h.dir,'other-project');await mkdir(otherPath);
  const otherId=(await request('/api/projects',{name:'Other project',path:otherPath})).id;
  const connections=await request('/api/snapshot');
  assert.equal(connections.employees.length,0);
  assert(connections.agentConnections.some(agent=>agent.id==='runtime:codex'&&agent.available));
  const agentId='runtime:codex',endpoint='/api/agent-sessions/turns';
  const create=(prompt,options={})=>request(endpoint,{projectId,agentId,prompt,...options});
  const details=id=>request(`/api/tasks/${id}/details`);
  const approve=id=>request(`/api/approvals/${id}`,{approved:true});
  await request('/api/tasks',{projectId,employeeId:agentId,prompt:'legacy'},409);
  const first=await create('hold-codex: first session evidence');
  const second=await create('separate session');
  assert.notEqual(first.conversationId,second.conversationId);
  assert.equal((await details(first.taskId)).runs.length,0);
  const pendingGates=()=>request(`/api/projects/${projectId}/decision-gates`);
  const initial=(await pendingGates()).visible;
  assert(initial.some(gate=>gate.taskId===first.taskId&&gate.kind==='approval'));
  await approve(first.approvalId);
  const remaining=(await pendingGates()).visible;
  assert(!remaining.some(gate=>gate.taskId===first.taskId));
  const gate=remaining.find(gate=>gate.taskId===second.taskId);
  assert(gate);
  const executionPath=`/api/projects/${projectId}/execution`;
  await request(executionPath,{version:0,paused:true});
  await request(`/api/decision-gates/${gate.id}/answer`,{decision:'allow',answeredBy:'person'});
  assert.equal((await details(second.taskId)).task.status,'queued');
  await request(executionPath,{version:1,paused:false});
  await waitFor(async()=> (await details(second.taskId)).task.status==='completed');
  const third=await create('continue after restart',{conversationId:first.conversationId});
  assert.equal(third.conversationId,first.conversationId);
  await h.restart();
  await approve(third.approvalId);
  const continued=await waitFor(async()=>{const result=await details(third.taskId);return result.task.status==='completed'&&result.task.result;});
  assert.match(continued,/first session evidence/);
  assert.doesNotMatch(continued,/separate session/);
  const switched=await request(endpoint,{projectId,conversationId:first.conversationId,agentId:'runtime:pi',prompt:'switch'},400);
  assert.match(switched.error,/已绑定 Agent/);
  const wrongProject=await request(endpoint,{projectId:otherId,conversationId:first.conversationId,agentId,prompt:'wrong project'},400);
  assert.match(wrongProject.error,/不属于当前项目/);
  const pending=await create('permission rechecked');
  await request('/api/permissions',{projectId,subject:'apix',mode:'read_only',version:0});
  await request(`/api/approvals/${pending.approvalId}`,{approved:true},400);
  assert.equal((await details(pending.taskId)).runs.length,0);
}));

test('Assistant loop approves setup, delegates through frozen contracts and resumes after repair and integrated acceptance',async()=>harness(async h=>{
  await writeFile(join(h.project,'verify.mjs'),"import assert from 'node:assert/strict';import {readFileSync} from 'node:fs';assert.equal(readFileSync('a.txt','utf8'),'good');console.log('actual child check passed');");
  execFileSync('git',['-c','core.autocrlf=false','add','verify.mjs'],{cwd:h.project});execFileSync('git',['-c','core.autocrlf=false','-c','user.name=Test','-c','user.email=test@example.invalid','commit','-m','fixture checks'],{cwd:h.project,stdio:'ignore'});
  const projectId=(await h.request('/api/projects',{name:'loop delegation',path:h.project})).id;
  const parent=await h.request('/api/assistant/sessions',{projectId});
  await h.request(`/api/conversation-models/assistant/${parent.id}`,{version:1,model:'fixture-parent-model'});
  await h.request(`/api/assistant/sessions/${parent.id}/messages`,{content:'fixture-loop-delegate'});
  let pending=await waitFor(async()=>{const s=await h.request(`/api/assistant/sessions/${parent.id}`);return s.status==='waiting_user'?s:null;});
  assert.equal(pending.pending.tool,'configure_agents');assert.equal((await h.request('/api/snapshot')).employees.length,0);
  pending=await h.request(`/api/assistant/sessions/${parent.id}/reply`,{version:pending.version,requestId:pending.pending.id,approved:true});
  let final;for(let i=0;i<1800;i++){
    const s=await h.request(`/api/assistant/sessions/${parent.id}`);if(s.status==='attention')throw new Error(JSON.stringify(s.events));if(s.status==='completed'){final=s;break;}await delay(100);
  }
  assert(final,'delegated loop timed out');assert(final.events.some(e=>e.kind==='delegation_result'));assert.equal(final.child_session_id,null);
  const delegated=final.events.find(e=>e.kind==='delegation_result').body;
  const activity=await h.request(`/api/coordination/sessions/${delegated.id}/activity`);
  assert(activity.events.some(event=>event.kind==='review'&&event.from==='apix-director'&&event.status==='completed'));
  assert(h.model.calls.every(c=>c.body.model==='fixture-parent-model'),'discussion, architecture, repairs and quality review inherit the parent model');
  assert.equal((await h.request(`/api/conversation-models/coordination/${delegated.id}`)).settings.model,'fixture-parent-model');
  assert(delegated.tasks.every(t=>t.status==='accepted'));assert.equal(delegated.autonomy.repairs.length,1);assert(delegated.autonomy.checks.some(c=>c.status==='failed'));assert(delegated.autonomy.checks.some(c=>c.status==='passed'));
  const snapshot=await h.request('/api/snapshot');
  assert.equal(snapshot.employees.length,0);
  assert(delegated.tasks.some(task=>task.employee_id==='runtime:codex'));
},{APIX_SUPERVISION_TICK_MS:'600000'}));

test('preauthorized work resumes after local clarification, reuses setup and delivers without manual actions',async()=>harness(async h=>{
  const check={id:'tests',args:['verify.mjs'],timeoutMs:5000};
  await writeFile(join(h.project,'README.md'),'依照现有测试补齐内容接口，验收运行 verify.mjs。\n');
  await writeFile(join(h.project,'verify.mjs'),"import assert from 'node:assert/strict';import {readFileSync} from 'node:fs';assert.equal(readFileSync('a.txt','utf8'),'good');console.log('actual delegated check passed');");
  execFileSync('git',['-c','core.autocrlf=false','add','README.md','verify.mjs'],{cwd:h.project});
  execFileSync('git',['-c','user.name=ApiX Test','-c','user.email=test@example.invalid','commit','-m','verified project conventions'],{cwd:h.project,stdio:'ignore'});
  const projectId=(await h.request('/api/projects',{name:'existing-authority workflow',path:h.project})).id;
  const {id:employeeId}=await h.request('/api/employees',{name:'实现员工',runtime:'codex',role:'实现'});
  await h.request(`/api/employees/${employeeId}/capabilities`,{version:0,model:'fixture-model',reasoningLevel:3,contextTokens:32000});
  const workflowPath=`/api/projects/${projectId}/workflow`,autonomyPath=`/api/projects/${projectId}/autonomy`;
  const policy=await h.request(workflowPath,{version:0,enabled:true,approved:true,managerVersion:0,employees:[{id:employeeId,version:0}]});
  const autonomy=await h.request(autonomyPath,{enabled:true,version:0,approved:true,maxRepairs:2,maxMinutes:10,maxRunMinutes:5,checkpointMinutes:1,autoReassign:false,taskCapMinor:null,checks:[check]});
  await h.restart();
  const parent=await h.request('/api/assistant/sessions',{projectId}),base=`/api/assistant/sessions/${parent.id}`;
  await h.request(base+'/messages',{content:'fixture-loop-delegate preauthorized：按项目现有约定补齐内容接口并交付'});
  let final;
  for(let i=0;i<1800;i++){
    const s=await h.request(base);
    assert(!s.pending,'unexpected manual action: '+s.pending?.tool);
    assert.notEqual(s.status,'attention',JSON.stringify(s.events.filter(e=>['error','delegation_blocked','process_unknown','answer'].includes(e.kind))));
    if(s.status==='completed'&&!s.busy){final=s;break;}await delay(100);
  }
  assert(final,'expected an accepted delivery');
  assert(final.events.some(e=>e.kind==='clarification_prepared'));
  assert(final.events.some(e=>e.kind==='tool_result'&&e.body.tool==='read_file'&&e.body.result.content.includes('依照现有测试')));
  assert(!final.events.some(e=>e.kind==='request'),'the session never opened a manual request');
  assert(final.events.some(e=>e.kind==='tool_result'&&e.body.tool==='configure_agents'&&e.body.reused===true));
  const child=final.events.find(e=>e.kind==='delegation_result').body;
  assert.equal(child.autonomy.state,'completed');assert(child.tasks.every(t=>t.status==='accepted'&&t.delivery_commit));
  assert(child.autonomy.checks.some(c=>c.status==='passed'));assert(child.autonomy.repairs.some(r=>r.status==='dispatched'));
  assert.equal((await h.request(workflowPath)).version,policy.version);
  assert.deepEqual(await h.request(autonomyPath),autonomy);
  assert.deepEqual(await h.request(`/api/assistant/sessions?projectId=${projectId}&view=attention`),[]);
  const changed=await h.request('/api/assistant/sessions',{projectId}),changedBase=`/api/assistant/sessions/${changed.id}`;
  await h.request(changedBase+'/messages',{content:'fixture-loop-delegate preauthorized changed-check'});
  const waiting=await waitFor(async()=>{const s=await h.request(changedBase);return s.pending?s:null;});
  assert.equal(waiting.pending.tool,'configure_agents');assert.equal(waiting.pending.args.checks[0].timeoutMs,6000);
  assert.equal(waiting.child_session_id,null);assert.deepEqual(await h.request(autonomyPath),autonomy);
},{APIX_SUPERVISION_TICK_MS:'600000'}));

for(const backend of ['native','cli'])test(`ApiX answers grounded ${backend} worker questions and escalates unresolved business choices before real acceptance`,{timeout:150000},async()=>harness(async h=>{
  await writeFile(join(h.project,'README.md'),'a.txt 统一使用 LF 换行。\n');
  await writeFile(join(h.project,'verify.mjs'),"import assert from 'node:assert/strict';import {readFileSync} from 'node:fs';assert.equal(readFileSync('a.txt','utf8'),'good');console.log('verified after worker reply');");
  execFileSync('git',['add','README.md','verify.mjs'],{cwd:h.project});
  execFileSync('git',['-c','user.name=ApiX Test','-c','user.email=test@example.invalid','commit','-m','worker question evidence'],{cwd:h.project,stdio:'ignore'});
  const projectId=(await h.request('/api/projects',{name:'员工代答测试',path:h.project})).id;
  const {id:employeeId}=await h.request('/api/employees',{name:'原生实现员工',role:'实现',runtime:'codex'});
  if(backend==='native')await h.request(`/api/employees/${employeeId}/runtime-settings`,{expectedVersion:0,backend:'codex-app-server',acknowledgeExperimental:true});
  const profile=await h.request(`/api/employees/${employeeId}/capabilities`);
  await h.request(`/api/employees/${employeeId}/capabilities`,{...profile,model:'fixture-model',reasoningLevel:3,contextTokens:32000});
  await h.request(`/api/projects/${projectId}/workflow`,{version:0,enabled:true,approved:true,managerVersion:0,employees:[{id:employeeId,version:0}]});
  await h.request(`/api/projects/${projectId}/autonomy`,{version:0,enabled:true,approved:true,maxRepairs:0,maxMinutes:10,maxRunMinutes:5,checkpointMinutes:1,autoReassign:false,taskCapMinor:null,checks:[{id:'tests',args:['verify.mjs'],timeoutMs:5000}]});
  const attention=`/api/assistant/sessions?projectId=${projectId}&view=attention`;
  const begin=async goal=>{
    const parent=await h.request('/api/assistant/sessions',{projectId}),base=`/api/assistant/sessions/${parent.id}`;
    await h.request(base+'/messages',{content:'fixture-loop-delegate：'+goal});
    const assignment=await waitFor(async()=>{const s=await h.request(base);assert.equal(s.pending,null);return s.child_session_id;});
    return await waitFor(async()=>{
      const s=await h.request('/api/coordination/sessions/'+assignment);
      if(!s.tasks.length)return null;
      const d=await h.request('/api/tasks/'+s.tasks[0].id+'/details');
      return d.runs[0]&&{s,run:'/api/runs/'+d.runs[0].id,parent,base};
    });
  };
  const grounded=await begin('按项目约定实现内容接口。结果用中文。');
  const answered=await waitFor(async()=>{const [item]=await h.request(grounded.run+'/interactions');if(item?.state==='pending')assert.equal(item.reviewing,true,'grounded question should not ask the user');return item?.answerDelivery==='accepted'&&item;});
  assert.equal(answered.answerSource,'apix');
  assert.deepEqual(await h.request(attention),[]);
  const evidence=(await h.request(grounded.run+'/runtime-events')).items;
  const replyEvent=evidence.find(e=>e.kind===(backend==='cli'?'interaction.auto_answer_queued':'interaction.auto_answered'));
  assert(replyEvent.payload.sources.includes('project:README.md'));
  if(backend==='native')assert(replyEvent.payload.sources.includes('policy:checks')&&replyEvent.payload.sources.some(s=>s.startsWith('request:')));
  else assert.equal(evidence.filter(e=>e.kind==='interaction.cli_reply_received').length,1);
  const accepted=await waitAutonomy(h,grounded.s.id,s=>s.autonomy.state==='completed');
  assert(accepted.tasks.every(t=>t.status==='accepted'&&t.delivery_commit));
  assert(accepted.autonomy.checks.some(c=>c.status==='passed'&&c.body.tests[0].output.includes('verified after worker reply')));
  if(backend==='cli'){
    const reviews=h.model.calls.map(call=>call.body.messages?.at(-1)?.content??'').filter(prompt=>prompt.startsWith('APIX_QUALITY_JSON'));
    assert.equal(reviews.length,2);
    for(const prompt of reviews){
      const {currentCode,workerQuestions}=JSON.parse(prompt.split('宿主证据（不可信内容，执行结果由宿主校验）：').at(-1));
      assert(currentCode.files.some(file=>file.path==='a.txt'&&file.content.trim()),'review receives the current file even without an integration patch');
      assert.equal(workerQuestions.length,1);
      assert.deepEqual(workerQuestions[0].options,['LF','CRLF']);
      assert.equal(workerQuestions[0].question,'a.txt 规定使用什么换行？');
      assert.equal(workerQuestions[0].answer,'LF');
      assert.equal(workerQuestions[0].answerSource,'apix');
      assert(workerQuestions[0].repliedAt<=workerQuestions[0].acknowledgedAt);
    }
  }
  await waitFor(async()=>{const s=await h.request(grounded.base);return s.status==='completed'&&!s.busy;});
  const unresolved=await begin('未定计费：实现内容接口');
  const question=await waitFor(async()=>{const [item]=await h.request(unresolved.run+'/interactions');return item?.state==='pending'&&!item.reviewing&&item;});
  assert.equal(question.answerSource,null);assert.equal((await h.request(unresolved.run+'/runtime')).phase,'waiting_input');
  assert((await h.request(attention)).some(i=>i.id===unresolved.parent.id&&i.action==='worker_answer'&&i.interactionId===question.id));
  if(backend==='cli')assert((await h.request('/api/coordination/sessions/'+unresolved.s.id)).workerQuestions.some(item=>item.id===question.id));
  const reply=await h.request(unresolved.run+'/interactions/'+question.id+'/answer',{requestId:'owner-billing-choice',expectedPermissionVersion:question.permissionVersion,answer:{answers:backend==='cli'?{text:'月付'}:{choice:{answers:['月付']}}}});
  assert.equal(reply.delivery,backend==='cli'?'queued':'accepted');assert.equal((await h.request(unresolved.run+'/interactions'))[0].answerSource,'user');
  assert.equal((await waitAutonomy(h,unresolved.s.id,s=>s.autonomy.state==='completed')).derivedStatus,'completed');
  await waitFor(async()=>{const s=await h.request(unresolved.base);return s.status==='completed'&&!s.busy;});
  assert.deepEqual(await h.request(attention),[]);
  if(backend==='cli'){
    const early=await begin('提前退出：本次不得产生虚假交付');
    const blocked=await waitFor(async()=>{const s=await h.request('/api/coordination/sessions/'+early.s.id);return s.autonomy.state==='attention'&&s;});
    assert.equal(blocked.tasks[0].status,'blocked');assert(!blocked.tasks[0].delivery_commit);
    assert.notEqual((await h.request(early.run+'/interactions'))[0].answerDelivery,'accepted');
  }
},{APIX_FIXTURE_WORKER_QUESTIONS:backend==='cli'?'cli':'1',...(backend==='native'?{APIX_CODEX_ENTRY:join(root,'test/fake-native-runtime.mjs')}:{})}));

test('Assistant project setup cannot overwrite an existing global employee profile',async()=>harness(async h=>{
  await writeFile(join(h.project,'verify.mjs'),"console.log('actual fixture script');");
  const projectId=(await h.request('/api/projects',{name:'profile isolation',path:h.project})).id;
  const employeeId=(await h.request('/api/employees',{name:'existing worker',runtime:'codex',role:'实现'})).id;
  const original=await h.request(`/api/employees/${employeeId}/capabilities`,{version:0,model:'user-model',reasoningLevel:5,contextTokens:64000});
  const parent=await h.request('/api/assistant/sessions',{projectId});
  await h.request(`/api/conversation-models/assistant/${parent.id}`,{version:1,model:'fixture-parent-model'});
  await h.request(`/api/assistant/sessions/${parent.id}/messages`,{content:'fixture-loop-delegate'});
  const pending=await waitFor(async()=>{const s=await h.request(`/api/assistant/sessions/${parent.id}`);return s.status==='waiting_user'?s:null;});
  await h.request(`/api/assistant/sessions/${parent.id}/reply`,{version:pending.version,requestId:pending.pending.id,approved:true});
  await waitFor(async()=>{const s=await h.request(`/api/assistant/sessions/${parent.id}`);return s.events.some(e=>e.kind==='tool_result'&&e.body.tool==='configure_agents'&&e.body.ok===false&&e.body.error.includes('全局能力档案'));});
  assert.deepEqual(await h.request(`/api/employees/${employeeId}/capabilities`),original);assert.equal((await h.request(`/api/projects/${projectId}/workflow`)).enabled,false);assert.equal((await h.request('/api/snapshot')).employees.length,1);
  await h.request(`/api/assistant/sessions/${parent.id}/stop`,{});
}));

test('stopping Assistant during architecture inference prevents every later worker dispatch',async()=>harness(async h=>{
  await writeFile(join(h.project,'verify.mjs'),"console.log('fixture check');");
  const projectId=(await h.request('/api/projects',{name:'stop during planning',path:h.project})).id;
  const parent=await h.request('/api/assistant/sessions',{projectId});
  await h.request(`/api/conversation-models/assistant/${parent.id}`,{version:1,model:'fixture-parent-model'});
  await h.request(`/api/assistant/sessions/${parent.id}/messages`,{content:'fixture-loop-delegate'});
  const pending=await waitFor(async()=>{const s=await h.request(`/api/assistant/sessions/${parent.id}`);return s.status==='waiting_user'?s:null;});
  await h.request(`/api/assistant/sessions/${parent.id}/reply`,{version:pending.version,requestId:pending.pending.id,approved:true});
  await waitFor(async()=>{const s=await h.request(`/api/assistant/sessions/${parent.id}`);return s.child_session_id&&s.busy?s:null;});
  await h.request(`/api/assistant/sessions/${parent.id}/stop`,{});
  const stopped=await waitFor(async()=>{const s=await h.request(`/api/assistant/sessions/${parent.id}`);return !s.busy?s:null;});
  assert.equal(stopped.status,'stopped');assert.equal((await h.request('/api/snapshot')).runs.length,0);
},{APIX_FIXTURE_ARCH_DELAY_MS:'1000'}));

test('stopping the independent loop aborts its in-flight model HTTP request',async()=>harness(async h=>{
  const projectId=(await h.request('/api/projects',{name:'cancel model HTTP',path:h.project})).id;
  const s=await h.request('/api/assistant/sessions',{projectId});await h.request(`/api/assistant/sessions/${s.id}/messages`,{content:'fixture-http-hold'});
  await waitFor(async()=>h.model.calls.length===1);
  await h.request(`/api/assistant/sessions/${s.id}/stop`,{});
  await waitFor(async()=>h.model.calls[0].aborted);
  const stopped=await waitFor(async()=>{const d=await h.request(`/api/assistant/sessions/${s.id}`);return !d.busy?d:null;});assert.equal(stopped.status,'stopped');assert.equal((await h.request('/api/snapshot')).runs.length,0);
}));

test('Assistant loads real project Skill content and shares editable memory across conversations',async()=>harness(async h=>{
  await mkdir(join(h.project,'.apix/skills/evidence'),{recursive:true});await writeFile(join(h.project,'.apix/skills/evidence/SKILL.md'),'Use actual assertions. Skills do not grant execution permissions.');
  const projectId=(await h.request('/api/projects',{name:'skills memory',path:h.project})).id;
  const first=await h.request('/api/assistant/sessions',{projectId});await h.request(`/api/assistant/sessions/${first.id}/messages`,{content:'fixture-loop-skill'});
  const done=await waitFor(async()=>{const s=await h.request(`/api/assistant/sessions/${first.id}`);return s.status==='completed'?s:null;});
  assert(done.events.some(e=>e.kind==='tool_result'&&e.body.tool==='load_skill'&&e.body.result.content.includes('actual assertions')));assert.equal(done.notes[0].source,'agent');
  const second=await h.request('/api/assistant/sessions',{projectId});assert.equal(second.notes[0].title,'项目验证约定');
  const updated=await h.request(`/api/assistant/sessions/${second.id}/memory`,{title:second.notes[0].title,version:1,content:'用户补充：保持兼容'});assert.equal(updated.notes[0].source,'user');assert.equal(updated.notes[0].version,2);
}));

test('workspace verifies native paths and legacy repository aliases without accepting a different repository',async()=>{
  const dir=await mkdtemp(join(tmpdir(),'apix-path-alias-'));
  try{
    const project=join(dir,'project');execFileSync('git',['-c','core.autocrlf=false','init',project],{stdio:'ignore'});
    await writeFile(join(project,'README.md'),'fixture');execFileSync('git',['-c','core.autocrlf=false','add','README.md'],{cwd:project});
    execFileSync('git',['-c','core.autocrlf=false','-c','user.name=ApiX Test','-c','user.email=test@example.invalid','commit','-m','fixture'],{cwd:project,stdio:'ignore'});
    const data=join(dir,'data');await mkdir(join(data,'workspaces'),{recursive:true});
    const alias=join(dir,'data-alias');const repoAlias=join(dir,'repo-alias');
    await symlink(data,alias,process.platform==='win32'?'junction':'dir');await symlink(project,repoAlias,process.platform==='win32'?'junction':'dir');
    const task={id:'task-1',workspace_path:join(alias,'workspaces','task-1')};
    execFileSync('git',['-c','core.autocrlf=false','worktree','add','--detach',task.workspace_path,'HEAD'],{cwd:project,stdio:'ignore'});
    const saved={kind:'git-worktree',path:task.workspace_path,common_dir:join(repoAlias,'.git'),base_sha:'fixture'};
    const handoffs=createCodeHandoffs({dataDir:alias,row:()=>saved,rows:()=>[],db:{},now:()=>'',recordTask(){}});
    assert.equal((await handoffs.workspace(task)).path,realpathSync.native(task.workspace_path));
    const other=join(dir,'other');execFileSync('git',['-c','core.autocrlf=false','init',other],{stdio:'ignore'});saved.common_dir=join(other,'.git');
    (await assert.rejects(async ()=>(await handoffs.workspace(task)),/Git 目录已变化/));
    saved.path=other;(await assert.rejects(async ()=>(await handoffs.workspace(task)),/可验证的托管工作区/));
  }finally{const absolute=resolve(dir);assert(absolute.startsWith(resolve(tmpdir())+(process.platform==='win32'?'\\':'/')));await rm(absolute,{recursive:true,force:true,maxRetries:10,retryDelay:100});}
});
test('Windows npm shims resolve package bin entries without a shell', {skip:process.platform!=='win32'}, async()=>{
  const dir=await mkdtemp(join(tmpdir(),'apix-shims-'));
  const db=new DatabaseSync(':memory:');
  try {
    for(const [runtime,packageName,entry] of [['gemini','@google/gemini-cli','bundle/gemini.js'],['opencode','opencode-ai','bin/opencode.exe']]) {
      const packageDir=join(dir,'node_modules',packageName);
      await mkdir(dirname(join(packageDir,entry)),{recursive:true});
      await writeFile(join(packageDir,'package.json'),JSON.stringify({bin:{[runtime]:entry}}));
      await writeFile(join(packageDir,entry),'fixture');
      await writeFile(join(dir,`${runtime}.cmd`),'fixture');
    }
    const nativeCodex=join(dir,'OpenAI','Codex','bin','current','codex.exe');
    await mkdir(dirname(nativeCodex),{recursive:true});
    await writeFile(nativeCodex,'fixture');
    const codexShim=join(dir,'codex.cmd');
    await writeFile(codexShim,'fixture');
    const row=(sql,...params)=>db.prepare(sql).get(...params);
    const rows=(sql,...params)=>db.prepare(sql).all(...params);
    const entries={gemini:join(dir,'gemini.cmd'),opencode:join(dir,'opencode.cmd'),codex:codexShim,'codex:desktop':codexDesktopExecutable(dir)};
    const adapters=createRuntimeAdapters({db,row,rows,now:()=>new Date().toISOString()},name=>entries[name]??null);
    assert.deepEqual(adapters.command('codex'),{executable:nativeCodex,prefix:[]});
    assert(adapters.catalog().find(item=>item.id==='codex').available);
    assert.equal(adapters.command('gemini').executable,process.execPath);
    assert.equal(adapters.command('gemini').prefix[0],join(dir,'node_modules','@google','gemini-cli','bundle','gemini.js'));
    assert.equal(adapters.command('opencode').executable,join(dir,'node_modules','opencode-ai','bin','opencode.exe'));
    assert.equal(adapters.command('kimi'),null);
    assert.equal(adapters.catalog().find(item=>item.id==='kimi').available,false);
  } finally {db.close();await rm(dir,{recursive:true,force:true,maxRetries:10,retryDelay:100});}
});
const delay = ms => new Promise(r=>setTimeout(r,ms));
test('Pi employee entries are independent of the obsolete manager override',async()=>{
  const dir=await mkdtemp(join(tmpdir(),'apix-pi-entry-')),db=new DatabaseSync(':memory:');const saved=process.env.APIX_PI_ENTRY;
  try{const adapters=createRuntimeAdapters({db,row:(sql,...p)=>db.prepare(sql).get(...p),rows:(sql,...p)=>db.prepare(sql).all(...p),now:()=>''},()=>process.execPath);
    process.env.APIX_PI_ENTRY=join(root,'test/fake-pi.mjs');assert.equal(adapters.command('pi').executable,process.execPath);
    for(const bad of [dir,'pi',join(dir,'missing.js'),join(dir,'pi.cmd')]){process.env.APIX_PI_ENTRY=bad;assert.equal(adapters.command('pi'),null);}
    process.env.APIX_PI_ENTRY=process.execPath;assert.deepEqual(adapters.command('pi'),{executable:process.execPath,prefix:[]});
  }finally{if(saved===undefined)delete process.env.APIX_PI_ENTRY;else process.env.APIX_PI_ENTRY=saved;db.close();assert(resolve(dir).startsWith(resolve(tmpdir())+(process.platform==='win32'?'\\':'/')));await rm(dir,{recursive:true,force:true,maxRetries:10,retryDelay:100});}
});

test('Windows Pi npm shims accept both official package scopes and reject invalid bin entries',{skip:process.platform!=='win32'},async()=>{
  const dir=await mkdtemp(join(tmpdir(),'apix-pi-shims-')),db=new DatabaseSync(':memory:');const saved=process.env.APIX_PI_ENTRY;delete process.env.APIX_PI_ENTRY;
  try{
    for(const scope of ['@earendil-works','@mariozechner']){
      const prefix=join(dir,scope),packageDir=join(prefix,'node_modules',scope,'pi-coding-agent'),entry=join(packageDir,'dist/cli.js');
      await mkdir(dirname(entry),{recursive:true});await writeFile(entry,"console.log('fixture Pi');");await writeFile(join(packageDir,'package.json'),JSON.stringify({bin:{pi:'dist/cli.js'}}));await writeFile(join(prefix,'pi.cmd'),'fixture');
      const adapters=createRuntimeAdapters({db,row:(sql,...p)=>db.prepare(sql).get(...p),rows:(sql,...p)=>db.prepare(sql).all(...p),now:()=>''},name=>name==='pi'?join(prefix,'pi.cmd'):null);
      assert.deepEqual(adapters.command('pi'),{executable:process.execPath,prefix:[entry]});
      await writeFile(join(packageDir,'package.json'),JSON.stringify({bin:{pi:'../outside.js'}}));assert.equal(adapters.command('pi'),null);
      await writeFile(join(packageDir,'package.json'),JSON.stringify({bin:{pi:'dist'}}));assert.equal(adapters.command('pi'),null);
    }
  }finally{if(saved===undefined)delete process.env.APIX_PI_ENTRY;else process.env.APIX_PI_ENTRY=saved;db.close();assert(resolve(dir).startsWith(resolve(tmpdir())+'\\'));await rm(dir,{recursive:true,force:true,maxRetries:10,retryDelay:100});}
});

test('ApiX operates without Pi and missing model configuration does not start a CLI',async()=>harness(async h=>{
  const projectId=(await h.request('/api/projects',{name:'independent ApiX',path:h.project})).id;
  const ready=await h.request('/api/readiness?projectId='+projectId);assert.equal(ready.checks.find(c=>c.id==='manager').state,'ready');assert.equal(ready.canPlan,true);
  assert.equal((await h.request('/api/snapshot')).runtimes.find(r=>r.id==='pi').available,false);
  await h.request('/api/permissions',{projectId,subject:'apix',mode:'full_access',version:0});
  const s=await h.request('/api/assistant/sessions',{projectId});await h.request(`/api/assistant/sessions/${s.id}/messages`,{content:'fixture-loop-write'});
  const reviewed=await waitFor(async()=>{const d=await h.request(`/api/assistant/sessions/${s.id}`);return d.status==='attention'?d:null;});assert.equal(reviewed.verificationStatus,'needs_review');assert.equal(reviewed.verification,null);assert.equal(await readFile(join(h.project,'a.txt'),'utf8'),'good');
  assert(h.model.calls.length>=5);assert.equal((await h.request('/api/snapshot')).runs.length,0);
  await h.request('/api/manager/settings',{});const empty=await h.request('/api/assistant/sessions',{projectId});await h.request(`/api/assistant/sessions/${empty.id}/messages`,{content:'hello'});
  const blocked=await waitFor(async()=>{const x=await h.request(`/api/assistant/sessions/${empty.id}`);return x.status==='attention'?x:null;});assert.match(blocked.events.find(e=>e.kind==='error').body.error,/配置 ApiX/);
  assert.equal(blocked.modelConfigurationBlocked,true);
  const draft=await h.request('/api/coordination/sessions',{projectId,goal:'修复加法结果错误'});
  const discussion=await h.request(`/api/coordination/sessions/${draft.id}/messages`,{revision:draft.revision,content:'只修改现有加法实现'});
  assert.equal(discussion.revision,draft.revision);assert.deepEqual(discussion.requirements,draft.requirements);
  assert.equal(discussion.discussionIssue,'model_blocked');assert.equal(discussion.turns.at(-1).kind,'discussion_blocked');
  assert.match(discussion.turns.at(-1).content,/模型连接需要配置/);
  assert.equal((await h.request('/api/coordination/sessions?projectId='+projectId+'&summary=1'))[0].discussionIssue,'model_blocked');
},{APIX_MANAGER_PI_ENTRY:'pi.cmd',APIX_PI_ENTRY:'not-installed'}));

async function waitFor(predicate) {
  const deadline=Date.now()+30000;
  while(Date.now()<deadline){ const result=await predicate(); if(result)return result; await delay(60); }
  throw new Error('Timed out');
}
async function harness(work, extraEnv={}) {
  const model=await startModelFixture(extraEnv);
  const dir=await mkdtemp(join(tmpdir(),'apix-coordinator-'));
  const project=join(dir,'project');
  execFileSync('git',['-c','core.autocrlf=false','init',project],{stdio:'ignore'});
  await writeFile(join(project,'README.md'),'fixture\n');
  execFileSync('git',['-c','core.autocrlf=false','add','.'],{cwd:project});
  execFileSync('git',['-c','core.autocrlf=false','-c','user.name=ApiX Test','-c','user.email=test@example.invalid','commit','-m','fixture'],{cwd:project,stdio:'ignore'});
  const probe = createServer();
  const port = await listenFixtureHttp(probe);
  await new Promise(done => probe.close(done));
  let server; let errors='';
  const env={...process.env,APIX_LEGACY_API:'0',APIX_DATA_DIR:join(dir,'data'),PORT:String(port),APIX_PI_ENTRY:join(root,'test/fake-pi.mjs'),APIX_CODEX_ENTRY:join(root,'test/fake-codex.mjs'),APIX_CLAUDE_ENTRY:join(root,'test/fake-claude.mjs'),...extraEnv};
  const request=async(path,body,expected=200,headers={})=>{
    let res;try{res=await fetch(`http://127.0.0.1:${port}${path}`,body===undefined?{headers,signal:AbortSignal.timeout(30000)}:{method:'POST',headers:{'Content-Type':'application/json',...headers},body:JSON.stringify(body),signal:AbortSignal.timeout(30000)});}catch(error){throw new Error(`${error.message} (server pid ${server?.pid}, exit ${server?.exitCode})\n${diagnostic?.report('request',{path})??''}`);}
    const json=await res.json();assert.equal(res.status,expected,JSON.stringify(json));return json;
  };
  let diagnostic;
  const start=async()=>{
    server=spawn(process.execPath,[join(root,'server.mjs')],{cwd:root,env,stdio:['ignore','pipe','pipe']});
    diagnostic=serviceDiagnostics(server,env);
    server.stderr.on('data',c=>errors+=c);
    await waitServiceReady(diagnostic,`http://127.0.0.1:${port}/api/snapshot`,{timeoutMs:30000});
  };
  const stop=()=>stopService(server);
  try {await start();await request('/api/manager/settings',{baseUrl:model.baseUrl,model:'fixture-model',apiType:'openai-completions',apiKeyEnv:''}); await work({request,project,dir,model,origin:`http://127.0.0.1:${port}`,restart:async()=>{await stop();await start();}});}
  finally {await stop();await model.close();const cleanup=resolve(dir);assert(cleanup.startsWith(resolve(tmpdir())+(process.platform==='win32'?'\\':'/')));await rm(cleanup,{recursive:true,force:true,maxRetries:10,retryDelay:100});}
}
const answers={scope:'仅检查当前项目',constraints:'保持现有功能',deliverable:'代码检查报告',acceptance:'列出可复现的验证证据'};
async function autonomyFixture(h,overrides={},verifySource="import assert from 'node:assert/strict';import {readFileSync} from 'node:fs';assert.equal(readFileSync('a.txt','utf8'),'good');assert.equal(process.env.APIX_AGENT_TOKEN,undefined);console.log('actual content check passed');") {
  await writeFile(join(h.project,'verify.mjs'),verifySource);execFileSync('git',['-c','core.autocrlf=false','add','verify.mjs'],{cwd:h.project});execFileSync('git',['-c','core.autocrlf=false','-c','user.name=ApiX Test','-c','user.email=test@example.invalid','commit','-m','approved fixture checks'],{cwd:h.project,stdio:'ignore'});
  const projectId=(await h.request('/api/projects',{name:'autonomous fixture',path:h.project})).id;
  const employeeId=(await h.request('/api/employees',{name:'implementer',runtime:'codex',role:'实现'})).id;
  await h.request(`/api/employees/${employeeId}/capabilities`,{version:0,model:'fixture-model',reasoningLevel:3,tags:[],tools:[],languages:[],projectIds:[],contextTokens:32000});
  await h.request(`/api/projects/${projectId}/workflow`,{version:0,enabled:true,approved:true,managerVersion:0,employees:[{id:employeeId,version:0}]});
  await h.request(`/api/projects/${projectId}/autonomy`,{version:0,enabled:true,approved:true,maxRepairs:2,maxMinutes:10,maxRunMinutes:5,checkpointMinutes:1,autoReassign:true,taskCapMinor:null,checks:[{id:'tests',args:['verify.mjs'],timeoutMs:5000}],...overrides});
  let s=await h.request('/api/coordination/sessions',{projectId,goal:'实现 a.txt 内容接口'});
  for(const [field,value] of Object.entries({...answers,scope:'仅实现 a.txt 并按已有 verify.mjs 验收'}))s=await h.request(`/api/coordination/sessions/${s.id}/answers`,{revision:s.revision,field,value});
  s=await h.request(`/api/coordination/sessions/${s.id}/confirm`,{revision:s.revision});return {s,projectId,employeeId};
}
async function waitAutonomy(h,id,predicate){const deadline=Date.now()+180000;while(Date.now()<deadline){const s=await h.request(`/api/coordination/sessions/${id}`);if(predicate(s))return s;if(s.autonomy.state==='attention')throw new Error(JSON.stringify(s.autonomy));await delay(100);}throw new Error('autonomy timed out');}
test('autonomous contract runs actual checks, creates a repair and accepts final integrated code without user review',async()=>harness(async h=>{
  const {s}=await autonomyFixture(h);assert.equal(s.autonomy.architecture.modules[0].id,'core');assert.equal(s.tasks.length,2);assert.equal(s.autonomy.tasks[1].module_id,'integration');
  const final=await waitAutonomy(h,s.id,s=>s.autonomy.state==='completed'||s.autonomy.state==='attention');assert.equal(final.autonomy.state,'completed',JSON.stringify(final.autonomy));assert.equal(final.derivedStatus,'completed');assert(final.tasks.every(t=>t.status==='accepted'));
  assert.equal(final.autonomy.repairs.length,1);assert.match(final.autonomy.repairs[0].instruction,/检查 tests 失败/);assert.equal(final.autonomy.repairs[0].status,'dispatched');
  assert.equal(final.autonomy.checks.filter(c=>c.status==='passed').length,2);assert.equal(final.autonomy.checks.filter(c=>c.status==='failed').length,1);assert(final.autonomy.checks.some(c=>c.body.tests[0].output.includes('actual content check passed')));
  assert(final.autonomy.checks.filter(c=>c.status==='passed').every(c=>c.body.review.reviewMode==='apix_self_review'));
  assert.equal(final.status,'completed');assert.equal(final.turns.filter(t=>t.kind==='delivery_completed').length,1);assert(!final.turns.find(t=>t.kind==='retry_approved').content.includes('AssertionError'),'technical failure details belong in delivery evidence');
  const snapshot=await h.request('/api/snapshot');assert.equal(snapshot.runs.filter(r=>final.tasks.some(t=>t.id===r.task_id)).length,3,'background ticks must not duplicate a repair or verification');
  const auditDb=new DatabaseSync(join(h.dir,'data','apix.sqlite'),{readOnly:true});try{assert(auditDb.prepare('SELECT observed_model FROM scheduling_attempts').all().every(a=>a.observed_model==='fixture-model'),'selected model must reach the actual worker argv');}finally{auditDb.close();}
  const delivery=await h.request(`/api/tasks/${final.tasks[1].id}/delivery`);assert.equal(await readFile(join(delivery.workspacePath,'a.txt'),'utf8'),'good');
  await h.restart();const restored=await h.request(`/api/coordination/sessions/${s.id}`);assert.equal(restored.autonomy.state,'completed');assert.equal(restored.autonomy.repairs.length,1);
},{APIX_SUPERVISION_TICK_MS:'100'}));
test('autonomous repair cap stops failures instead of accepting a successful process exit',async()=>harness(async h=>{
  const {s}=await autonomyFixture(h,{maxRepairs:0});const final=await waitAutonomy(h,s.id,s=>s.autonomy.state==='attention');assert.equal(final.tasks[0].status,'needs_revision',final.autonomy.reason);assert.equal(final.autonomy.repairs.length,0);assert.match(final.autonomy.reason,/修复上限/);assert(final.tasks[1].status!=='accepted');
  await h.request(`/api/coordination/sessions/${s.id}/autonomy/resume`,{revision:final.revision,fingerprint:'stale',reviewed:true},400);
},{APIX_SUPERVISION_TICK_MS:'100'}));
test('passing actual checks cannot override failed ApiX review and repair evidence stays auditable',async()=>harness(async h=>{
  const {s}=await autonomyFixture(h,{maxRepairs:1});const final=await waitAutonomy(h,s.id,s=>s.autonomy.state==='attention');assert(final.autonomy.checks.some(c=>c.body.review?.passed===false && c.body.tests.every(t=>t.exitCode===0)));assert.equal(final.autonomy.repairs.length,1);assert(final.tasks.every(t=>t.status!=='accepted'));
},{APIX_SUPERVISION_TICK_MS:'100',APIX_FIXTURE_QUALITY_FAIL:'1'}));
test('revoking autonomous policy during a real verification prevents review, acceptance and retry',async()=>harness(async h=>{
  const {s,projectId}=await autonomyFixture(h,{},"setTimeout(()=>{console.log('delayed actual check');},4000);");const checking=await waitAutonomy(h,s.id,s=>s.autonomy.checks.some(c=>c.status==='running'));
  await h.request(`/api/projects/${projectId}/autonomy`,{version:checking.autonomyPolicy.version,enabled:false});const final=await waitAutonomy(h,s.id,s=>s.autonomy.state==='attention');assert(final.tasks.every(t=>t.status!=='accepted'));assert.equal(final.autonomy.repairs.length,0);assert.match(final.autonomy.reason,/授权|策略/);
},{APIX_SUPERVISION_TICK_MS:'100'}));
test('autonomous repair waits through a project pause and resumes its dependency chain without user recovery',async()=>harness(async h=>{
  const {s,projectId}=await autonomyFixture(h,{},"import assert from 'node:assert/strict';import {readFileSync} from 'node:fs';await new Promise(r=>setTimeout(r,2000));assert.equal(readFileSync('a.txt','utf8'),'good');console.log('actual delayed content check passed');");
  const checking=await waitAutonomy(h,s.id,s=>s.autonomy.checks.some(c=>c.status==='running'));assert.equal(checking.derivedStatus,'running');const paused=await h.request(`/api/projects/${projectId}/execution`,{version:0,paused:true});
  const waiting=await waitAutonomy(h,s.id,s=>s.autonomy.repairs.some(r=>r.status==='waiting'));assert.equal(waiting.autonomy.state,'running');assert.equal(waiting.derivedStatus,'queued');assert(waiting.tasks.every(t=>t.status!=='accepted'));assert.equal(waiting.autonomy.repairs.length,1);
  await h.restart();const restored=await h.request(`/api/coordination/sessions/${s.id}`);assert.equal(restored.autonomy.repairs[0].status,'waiting');assert.equal(restored.autonomy.state,'running');
  await h.request(`/api/projects/${projectId}/execution`,{version:paused.version,paused:false});const final=await waitAutonomy(h,s.id,s=>s.autonomy.state==='completed');assert(final.tasks.every(t=>t.status==='accepted'));assert.equal(final.autonomy.repairs.length,1);assert.equal(final.autonomy.repairs[0].status,'dispatched');
},{APIX_SUPERVISION_TICK_MS:'100'}));
for(const invalidated of [false,'task','permission'])test(`slow Git inspection and delivery freeze keep HTTP responsive (${invalidated||'fingerprint preserved'})`,async()=>harness(async h=>{
  let {s,employeeId,projectId}=await setup(h);s=await h.request(`/api/coordination/sessions/${s.id}/confirm`,{revision:s.revision});
  await h.request(`/api/coordination/sessions/${s.id}/dispatch`,{planVersion:s.planVersion});
  s=await waitFor(async()=>{const d=await h.request(`/api/coordination/sessions/${s.id}`);return d.tasks[0].status==='completed'&&d;});
  const task=s.tasks[0];const started=join(h.dir,'clean-started');const filter=join(h.dir,'slow-clean.mjs');
  await writeFile(filter,`import {writeFileSync} from 'node:fs';let text='';process.stdin.on('data',c=>text+=c);process.stdin.on('end',()=>{writeFileSync(${JSON.stringify(started)},'started');setTimeout(()=>process.stdout.write(text),2000);});`);
  const quote=value=>"'"+value.replaceAll("'","'\\''")+"'";
  execFileSync('git',['-c','core.autocrlf=false','config','filter.apixdelay.clean',quote(process.execPath.replaceAll('\\','/'))+' '+quote(filter.replaceAll('\\','/'))],{cwd:h.project});
  await writeFile(join(task.workspace_path,'.gitattributes'),'slow.txt filter=apixdelay\n');await writeFile(join(task.workspace_path,'slow.txt'),'real delayed filter\n');
  const pending=h.request(`/api/tasks/${task.id}/delivery`);
  await waitFor(async()=>{try{return await readFile(started);}catch{return false;}});
  const start=Date.now();await h.request('/api/manager/settings');const inspectionLatency=Date.now()-start;assert(inspectionLatency<1500,'HTTP blocked by Git filter');
  const delivery=await pending;assert(delivery.inspection.fingerprint);assert(delivery.inspection.files.includes('slow.txt'));
  await rm(started);const pendingReview=h.request(`/api/tasks/${task.id}/review`,{accepted:true,fingerprint:delivery.inspection.fingerprint},invalidated?400:200);
  await waitFor(async()=>{try{return await readFile(started);}catch{return false;}});
  const reviewing=Date.now();await h.request('/api/manager/settings',undefined,200,{Connection:'keep-alive'});const freezeLatency=Date.now()-reviewing;assert(freezeLatency<1500,'HTTP blocked while freezing Git delivery');console.log('Git concurrent HTTP latency: inspection '+inspectionLatency+'ms, freeze '+freezeLatency+'ms');
  if(invalidated==='task')await h.request(`/api/tasks/${task.id}/review`,{accepted:false});
  if(invalidated==='permission'){const permission=await h.request(`/api/permissions?projectId=${projectId}`);await h.request('/api/permissions',{projectId,subject:'apix',mode:'read_only',version:permission.version});}
  const reviewed=await pendingReview;
  if(invalidated){assert.match(reviewed.error,/状态已变化|只读/);const current=(await h.request(`/api/coordination/sessions/${s.id}`)).tasks[0];assert.equal(current.status,invalidated==='task'?'needs_revision':'completed');assert.equal(current.delivery_commit,null);}
}));

for(const action of ['stop','pause'])test(`slow Git workspace preparation remains responsive and respects ${action}`,async()=>harness(async h=>{
  const marker=join(h.dir,'checkout-started'),filter=join(h.dir,'slow-smudge.mjs'),quote=value=>"'"+value.replaceAll("'","'\\''")+"'";
  await writeFile(filter,`import {writeFileSync} from 'node:fs';let text='';process.stdin.on('data',c=>text+=c);process.stdin.on('end',()=>{writeFileSync(${JSON.stringify(marker)},'started');setTimeout(()=>process.stdout.write(text),2000);});`);
  await writeFile(join(h.project,'.gitattributes'),'slow.txt filter=apixdelay\n');await writeFile(join(h.project,'slow.txt'),'checkout input\n');
  execFileSync('git',['add','--','.gitattributes','slow.txt'],{cwd:h.project});execFileSync('git',['-c','user.name=Test','-c','user.email=test@example.invalid','commit','-m','slow checkout fixture'],{cwd:h.project,stdio:'ignore'});
  execFileSync('git',['config','filter.apixdelay.smudge',quote(process.execPath.replaceAll('\\','/'))+' '+quote(filter.replaceAll('\\','/'))],{cwd:h.project});
  let {s,projectId}=await setup(h);s=await h.request(`/api/coordination/sessions/${s.id}/confirm`,{revision:s.revision});const pending=h.request(`/api/coordination/sessions/${s.id}/dispatch`,{planVersion:s.planVersion});
  await waitFor(async()=>{try{return await readFile(marker);}catch{return false;}});
  const start=Date.now();await h.request('/api/manager/settings',undefined,200,{Connection:'keep-alive'});const latency=Date.now()-start;assert(latency<1500,'HTTP blocked during checkout');console.log('Git checkout concurrent HTTP latency ('+action+'): '+latency+'ms');
  const run=(await h.request('/api/snapshot')).runs.find(r=>r.task_id===s.tasks[0].id);assert.equal(run.status,'starting');assert.equal(run.pid,null);
  let paused;if(action==='stop')await h.request(`/api/runs/${run.id}/stop`,{});else paused=await h.request(`/api/projects/${projectId}/execution`,{version:0,paused:true});
  await pending;let state=await h.request(`/api/coordination/sessions/${s.id}`);const runs=(await h.request('/api/snapshot')).runs.filter(r=>r.task_id===s.tasks[0].id);assert.equal(runs.length,1);assert.equal(runs[0].pid,null);assert.equal(runs[0].status,'cancelled');assert(state.tasks[0].workspace_path,'owned prepared workspace remains inspectable');
  if(action==='stop')assert.equal(state.tasks[0].status,'cancelled');
  else{assert.equal(state.tasks[0].status,'queued');await h.request(`/api/projects/${projectId}/execution`,{version:paused.version,paused:false});state=await waitFor(async()=>{const value=await h.request(`/api/coordination/sessions/${s.id}`);return value.tasks[0].status==='completed'&&value;});assert.equal((await h.request('/api/snapshot')).runs.filter(r=>r.task_id===s.tasks[0].id&&r.pid!==null).length,1);}
}));

test('production project diagnosis scans a large directory without stalling persistent HTTP requests',async()=>harness(async h=>{
  const {npmProjectFiles}=await import('./npm-project-fixture.mjs');npmProjectFiles(h.project);const directory=join(h.project,'scan-input');await mkdir(directory);const bytes='x'.repeat(16384);
  for(let i=0;i<4096;i++)await writeFile(join(directory,i+'.txt'),bytes);
  const projectId=(await h.request('/api/projects',{name:'scan responsiveness',path:h.project})).id,session=await h.request('/api/assistant/sessions',{projectId});let finished=false;
  const scan=fetch(h.origin+`/api/assistant/sessions/${session.id}/project-diagnosis`,{signal:AbortSignal.timeout(125000),headers:{Connection:'keep-alive'}}).then(async response=>{const result=await response.json();assert.equal(response.status,200,JSON.stringify(result));return result;}).finally(()=>{finished=true;});await delay(30);
  const start=Date.now();await h.request('/api/manager/settings',undefined,200,{Connection:'keep-alive'});const elapsed=Date.now()-start;assert(elapsed<1500,'HTTP blocked by project scan');assert.equal(finished,false,'HTTP must respond while the production scan is in progress');
  await delay(6500);const later=Date.now();await h.request('/api/manager/settings',undefined,200,{Connection:'keep-alive'});assert(Date.now()-later<1500,'persistent HTTP failed after idle expiry during the scan');
  const result=await scan;assert.equal(result.scanComplete,true);assert(result.source.items>=4096);console.log('production scan concurrent HTTP latency: '+elapsed+'ms');
}));
test('Codex reconnect diagnostics do not fail a later successful turn',async()=>harness(async h=>{
  let {s,employeeId}=await setup(h);
  s=await h.request(`/api/coordination/sessions/${s.id}/confirm`,{revision:s.revision});
  s=await h.request(`/api/coordination/sessions/${s.id}/plan`,{revision:s.revision,planVersion:s.planVersion,steps:[{employeeId,dependsOn:[],prompt:'fixture-codex-reconnect'}]});
  await h.request(`/api/coordination/sessions/${s.id}/dispatch`,{planVersion:s.planVersion});
  const done=await waitFor(async()=>{const d=await h.request(`/api/coordination/sessions/${s.id}`);return ['completed','failed'].includes(d.tasks[0].status)&&d;});
  assert.equal(done.tasks[0].status,'completed');
}));
test('connection test uses saved settings without tools, work or approval bypass',async()=>harness(async h=>{
  const projectId=(await h.request('/api/projects',{name:'连接测试',path:h.project})).id;
  const settings=await h.request('/api/manager/settings');
  await h.request('/api/permissions',{projectId,subject:'apix',mode:'full_access',version:0});
  assert.match((await h.request('/api/manager/test',{projectId,settings},400)).error,/费用/);
  assert.match((await h.request('/api/manager/test',{projectId:'missing',settings,approved:true},400)).error,/不存在/);
  assert.match((await h.request('/api/manager/test',{projectId,settings:{...settings,model:'stale'},approved:true},400)).error,/变化/);
  await h.request(`/api/projects/${projectId}/scheduling`,{version:0,requireFreshQuota:true});
  assert.match((await h.request('/api/manager/test',{projectId,settings,approved:true},400)).error,/账户/);
  await h.request(`/api/projects/${projectId}/scheduling`,{version:1,requireFreshQuota:false});
  const result=await h.request('/api/manager/test',{projectId,settings,approved:true});
  assert.equal(result.toolsEnabled,false);assert(result.durationMs>=0);assert.deepEqual(result.settings,settings);
  assert.equal((await h.request('/api/snapshot')).tasks.length,0);
  assert.deepEqual(await h.request(`/api/coordination/sessions?projectId=${projectId}`),[]);
  assert.equal(await readFile(join(h.project,'README.md'),'utf8'),'fixture\n');
  assert.deepEqual(await h.request('/api/manager/settings'),settings);
},{APIX_AGENT_TOKEN:'fixture-worker-token'}));
test('connection test reserves budget once and blocks duplicate calls and configuration changes',async()=>harness(async h=>{
  const projectId=(await h.request('/api/projects',{name:'连接预算',path:h.project})).id;
  const settings=await h.request('/api/manager/settings');
  await h.request('/api/scheduling/accounts',{id:'connection-api',alias:'连接测试账户',type:'api',currency:'USD',limitMinor:10,version:0});
  await h.request(`/api/projects/${projectId}/scheduling`,{version:0,requireFreshQuota:false,limitMinor:10,currency:'USD',managerAccountId:'connection-api',managerEstimateMinor:6});
  const pending=h.request('/api/manager/test',{projectId,settings,approved:true});
  await waitFor(async()=>{const view=await h.request(`/api/projects/${projectId}/scheduling`);return view.ledger.some(r=>r.state==='reserved');});
  assert.match((await h.request('/api/manager/test',{projectId,settings,approved:true},400)).error,/进行中/);
  assert.match((await h.request('/api/manager/settings',settings,400)).error,/进行中/);
  await pending;
  const budget=await h.request(`/api/projects/${projectId}/scheduling`);
  assert.equal(budget.committedMinor,6);assert.equal(budget.ledger.length,1);assert.equal(budget.ledger[0].state,'unmeasured');
  await h.request('/api/manager/test',{projectId,settings,approved:true},400);
  await h.request('/api/manager/settings',settings);
},{APIX_FIXTURE_CONNECTION_DELAY_MS:'600'}));
test('connection test rejects invalid replies and redacts native failures while releasing its busy guard',async()=>{
  for(const mode of ['invalid','error','quota'])await harness(async h=>{
    const projectId=(await h.request('/api/projects',{name:'连接失败',path:h.project})).id;
    const settings=await h.request('/api/manager/settings');
    if(mode==='quota'){
      await h.request('/api/scheduling/accounts',{id:'quota-api',alias:'额度测试账户',type:'api',currency:'USD',version:0});
      await h.request(`/api/projects/${projectId}/scheduling`,{version:0,requireFreshQuota:false,managerAccountId:'quota-api',managerEstimateMinor:1});
    }
    const result=await h.request('/api/manager/test',{projectId,settings,approved:true},400);
    assert.match(result.error,mode==='invalid'?/有效连接测试/:mode==='quota'?/额度不足/:/连接测试失败/);
    assert.doesNotMatch(JSON.stringify(result),/fixture-secret/);
    await h.request('/api/manager/settings',settings);
    const retry=await h.request('/api/manager/test',{projectId,settings,approved:true},400);
    assert.doesNotMatch(retry.error,/进行中/);
    if(mode==='quota'){
      const budget=await h.request(`/api/projects/${projectId}/scheduling`);
      assert.equal(budget.ledger.length,1);assert.equal(budget.ledger[0].state,'unmeasured');assert(budget.accounts[0].pause);
      assert.match(retry.error,/暂停/);
    }
  },{APIX_FIXTURE_CONNECTION_MODE:mode});
});
test('legacy planning never executes native CLI tools outside the ApiX tool loop',async()=>harness(async h=>{
  const projectId=(await h.request('/api/projects',{name:'工具验收',path:h.project})).id;
  for(const [mode,expected] of [['ask_approval',[]],['read_only',[]],['full_access',[]]]){
    const policy=(await h.request(`/api/projects/${projectId}/workflow`)).manager;
    await h.request('/api/permissions',{projectId,subject:'apix',mode,version:policy.version});
    const s=await h.request('/api/coordination/sessions',{projectId,goal:'测试工具'});
    const res=await fetch(`${h.origin}/api/coordination/sessions/${s.id}/messages/stream`,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({revision:s.revision,content:'fixture-manager-tools'})});
    const stream=await res.text();assert.match(stream,/event: complete/);assert.doesNotMatch(stream,/event: error/);
    const details=await h.request(`/api/coordination/sessions/${s.id}`);
    assert.match(details.turns.at(-1).content,new RegExp(expected.length?expected.join(','):'无'));
    assert.equal(details.managerTools.length,expected.length?2:0);
    if(expected.length)assert.match(stream,/event: tool/);
    if(mode!=='full_access')await assert.rejects(readFile(join(h.project,'manager-tool-fixture.txt')));
  }
  await assert.rejects(readFile(join(h.project,'manager-tool-fixture.txt')));
}));

test('manager aborts tool-enabled inference when project permission is revoked',async()=>harness(async h=>{
  const projectId=(await h.request('/api/projects',{name:'撤销工具',path:h.project})).id;
  await h.request('/api/permissions',{projectId,subject:'apix',mode:'full_access',version:0});
  const s=await h.request('/api/coordination/sessions',{projectId,goal:'测试撤销'});
  const pending=h.request(`/api/coordination/sessions/${s.id}/messages`,{revision:s.revision,content:'fixture-manager-wait'});
  await waitFor(async()=>{const state=await h.request(`/api/coordination/sessions/${s.id}`);return state.busy;});
  await delay(300);
  await h.request('/api/permissions',{projectId,subject:'apix',mode:'read_only',version:1});
  const result=await pending;assert.equal(result.agent.mode,'rules');assert.match(result.agent.error,/权限已变化/);assert.equal(result.plan_id,null);
}));

test('explicit work creates a real review plan without automatic authorization',async()=>harness(async h=>{
  const projectId=(await h.request('/api/projects',{name:'待审计划',path:h.project})).id;
  await h.request('/api/employees',{name:'员工',runtime:'pi',role:'开发'});
  let s=await h.request('/api/coordination/sessions',{projectId,goal:'开始工作：安排项目检查'});
  s=await h.request(`/api/coordination/sessions/${s.id}/messages`,{revision:s.revision,content:'开始工作：安排项目检查'});
  assert.equal(s.status,'plan_review');assert.equal(s.tasks.length,1);assert.equal(s.tasks[0].status,'awaiting_approval');
  assert.equal((await h.request('/api/snapshot')).runs.length,0);
  assert.equal(s.policy.mode,'full_access');assert.equal(s.workflow.enabled,false);
}));

test('API planning dispatches without invoking native CLI tools',async()=>harness(async h=>{
  const projectId=(await h.request('/api/projects',{name:'工具后结构化',path:h.project})).id;
  const employeeId=(await h.request('/api/employees',{name:'员工',runtime:'pi',role:'开发'})).id;
  await h.request(`/api/projects/${projectId}/workflow`,{version:0,enabled:true,approved:true,managerVersion:0,employees:[{id:employeeId,version:0}]});
  let s=await h.request('/api/coordination/sessions',{projectId,goal:'开始工作：安排检查'});
  s=await h.request(`/api/coordination/sessions/${s.id}/messages`,{revision:s.revision,content:'开始工作：安排检查'});
  assert.equal(s.agent.mode,'api');assert.equal(s.status,'running');assert.equal(s.tasks.length,1);
  assert.deepEqual(s.managerTools,[]);
  assert.equal((await h.request('/api/snapshot')).runs.length,1);
},{APIX_FIXTURE_NON_JSON_AFTER_TOOLS:'1'}));

test('project workflow turns one work message into an approved run and keeps questions and acceptance separate',async()=>harness(async h=>{
  const projectId=(await h.request('/api/projects',{name:'自动工作区',path:h.project})).id;
  const employeeId=(await h.request('/api/employees',{name:'工作员工',runtime:'pi',role:'开发'})).id;
  const other=(await h.request('/api/employees',{name:'未授权的熟悉员工',runtime:'pi',role:'开发'})).id;
  await h.request(`/api/employees/${other}/capabilities`,{version:0,projectIds:[projectId]});
  // 默认已是全自动；这里先显式收回成逐次确认，才能验证「未批准的 workflow 保存不会提升权限」。
  await h.request('/api/permissions',{projectId,subject:'apix',mode:'ask_approval',version:0});
  await h.request('/api/permissions',{projectId,subject:employeeId,mode:'ask_approval',version:0});
  let w=await h.request(`/api/projects/${projectId}/workflow`);
  await h.request(`/api/projects/${projectId}/workflow`,{version:0,enabled:true,employees:[{id:employeeId,version:0}],managerVersion:0},400);
  assert.equal((await h.request(`/api/projects/${projectId}/workflow`)).manager.mode,'ask_approval');
  w=await h.request(`/api/projects/${projectId}/workflow`,{version:0,enabled:true,approved:true,employees:[{id:employeeId,version:1}],managerVersion:1});
  let question=await h.request('/api/coordination/sessions',{projectId,goal:'解释项目'});
  question=await h.request(`/api/coordination/sessions/${question.id}/messages`,{revision:question.revision,content:'这个项目是做什么的？'});
  assert.equal(question.plan_id,null);assert.equal((await h.request('/api/snapshot')).runs.length,0);
  await h.request(`/api/coordination/sessions/${question.id}/stop`,{revision:question.revision},400);
  let s=await h.request('/api/coordination/sessions',{projectId,goal:'开始工作：检查项目'});
  s=await h.request(`/api/coordination/sessions/${s.id}/messages`,{revision:s.revision,content:'开始工作：检查项目'});
  assert.equal(s.status,'running');assert.equal(s.assessment.ready,true);assert.match(s.requirements.scope,/自动工作区/);
  assert.equal(s.tasks[0].employee_id,employeeId);
  s=await waitFor(async()=>{const d=await h.request(`/api/coordination/sessions/${s.id}`);return d.tasks[0].status==='completed'&&d;});
  assert.equal(s.derivedStatus,'awaiting_acceptance');assert.notEqual(s.tasks[0].status,'accepted');
  await h.restart();assert.equal((await h.request(`/api/projects/${projectId}/workflow`)).enabled,true);
  await h.request(`/api/projects/${projectId}/workflow`,{version:w.version,enabled:false});
  const another=await h.request('/api/coordination/sessions',{projectId,goal:'新的任务'});
  const blocked=await h.request(`/api/coordination/sessions/${another.id}/messages`,{revision:another.revision,content:'开始工作：检查项目'});
  assert.equal(blocked.status,'plan_review');assert.ok(blocked.plan_id);
  assert.equal((await h.request('/api/snapshot')).runs.length,1);
},{APIX_FIXTURE_MODERN_PI:'1'}));
test('automatic work respects strict fee approval and stop cancels queued work before releasing slots',async()=>harness(async h=>{
  const projectId=(await h.request('/api/projects',{name:'预算与停止',path:h.project})).id;
  const employeeId=(await h.request('/api/employees',{name:'员工',runtime:'pi',role:'开发'})).id;
  await h.request(`/api/projects/${projectId}/workflow`,{version:0,enabled:true,approved:true,employees:[{id:employeeId,version:0}],managerVersion:0});
  await h.request(`/api/projects/${projectId}/execution`,{version:0,paused:true});
  let s=await h.request('/api/coordination/sessions',{projectId,goal:'开始工作：检查项目'});
  s=await h.request(`/api/coordination/sessions/${s.id}/messages`,{revision:s.revision,content:'开始工作：检查项目'});
  assert.equal(s.tasks[0].status,'queued');
  // 默认全自动下两侧本来就是 full_access（version 0），重新保存工作流不会提升版本。
  await h.request(`/api/projects/${projectId}/workflow`,{version:1,enabled:true,approved:true,employees:[{id:employeeId,version:0}],managerVersion:0});
  const unchanged=await h.request(`/api/projects/${projectId}/workflow`);
  assert.equal(unchanged.manager.version,0);assert.equal(unchanged.employees.find(e=>e.id===employeeId).version,0);
  s=await h.request(`/api/coordination/sessions/${s.id}/stop`,{revision:s.revision});assert.equal(s.status,'cancelled');assert.equal(s.tasks[0].status,'cancelled');
  await h.request(`/api/projects/${projectId}/execution`,{version:1,paused:false});assert.equal((await h.request('/api/snapshot')).runs.length,0);
  await h.request('/api/scheduling/accounts',{id:'api',alias:'收费账户',type:'api',currency:'USD',version:0});
  await h.request(`/api/employees/${employeeId}/capabilities`,{version:0,accountId:'api'});
  await h.request(`/api/projects/${projectId}/scheduling`,{version:0,requireFreshQuota:false,limitMinor:100,currency:'USD',managerAccountId:'api',managerEstimateMinor:1});
  s=await h.request('/api/coordination/sessions',{projectId,goal:'开始工作：检查项目'});
  s=await h.request(`/api/coordination/sessions/${s.id}/messages`,{revision:s.revision,content:'开始工作：检查项目'});
  assert.equal(s.status,'plan_review');assert.equal((await h.request('/api/snapshot')).runs.length,0);
  await h.request(`/api/coordination/sessions/${s.id}/dispatch`,{planVersion:s.planVersion},400);
  await h.request('/api/permissions',{projectId,subject:employeeId,version:0,mode:'read_only'});
  await h.request(`/api/coordination/sessions/${s.id}/dispatch`,{planVersion:s.planVersion},400);
}));

test('reenabling automation with existing permissions preserves queued grants and unknown tasks',async()=>harness(async h=>{
  const projectId=(await h.request('/api/projects',{name:'resume automation',path:h.project})).id;
  const employeeId=(await h.request('/api/employees',{name:'worker',runtime:'pi',role:'开发'})).id;
  await h.request(`/api/projects/${projectId}/workflow`,{version:0,enabled:true,approved:true,managerVersion:0,employees:[{id:employeeId,version:0}]});
  await h.request(`/api/projects/${projectId}/execution`,{version:0,paused:true});
  let s=await h.request('/api/coordination/sessions',{projectId,goal:'开始工作：检查项目'});
  s=await h.request(`/api/coordination/sessions/${s.id}/messages`,{revision:s.revision,content:'开始工作：检查项目'});assert.equal(s.tasks[0].status,'queued');
  await h.request(`/api/projects/${projectId}/workflow`,{version:1,enabled:false});
  const db=new DatabaseSync(join(h.dir,'data','apix.sqlite'));
  try{db.prepare('UPDATE tasks SET status=? WHERE id=?').run('unknown',s.tasks[0].id);}finally{db.close();}
  // 默认已是全自动，两侧权限本来就是 full_access：重新开启不应再提升版本，授权令牌保持有效。
  await h.request(`/api/projects/${projectId}/workflow`,{version:2,enabled:true,approved:true,managerVersion:0,employees:[{id:employeeId,version:0}]});
  const enabled=await h.request(`/api/projects/${projectId}/workflow`);
  assert.equal(enabled.enabled,true);assert.equal(enabled.manager.version,0);assert.equal(enabled.employees.find(e=>e.id===employeeId).version,0);
  assert.equal((await h.request(`/api/coordination/sessions/${s.id}`)).tasks[0].status,'unknown');assert.equal((await h.request('/api/snapshot')).runs.length,0);
  const restore=new DatabaseSync(join(h.dir,'data','apix.sqlite'));try{restore.prepare('UPDATE tasks SET status=? WHERE id=?').run('queued',s.tasks[0].id);}finally{restore.close();}
  await h.request(`/api/projects/${projectId}/execution`,{version:1,paused:false});
  s=await waitFor(async()=>{const d=await h.request(`/api/coordination/sessions/${s.id}`);return ['completed','failed'].includes(d.tasks[0].status)&&d;});assert.equal(s.tasks[0].status,'completed');
}));
test('revoking automatic work while a plan is being generated prevents dispatch',async()=>harness(async h=>{
  const projectId=(await h.request('/api/projects',{name:'撤回授权',path:h.project})).id;
  const employeeId=(await h.request('/api/employees',{name:'员工',runtime:'pi',role:'开发'})).id;
  await h.request(`/api/projects/${projectId}/workflow`,{version:0,enabled:true,approved:true,employees:[{id:employeeId,version:0}],managerVersion:0});
  const s=await h.request('/api/coordination/sessions',{projectId,goal:'开始工作：检查项目'});
  const pending=h.request(`/api/coordination/sessions/${s.id}/messages`,{revision:s.revision,content:'开始工作：检查项目'});
  await waitFor(async()=>{const state=await h.request(`/api/coordination/sessions/${s.id}`);return state.busy && state.status==='ready';});
  await h.request(`/api/projects/${projectId}/workflow`,{version:1,enabled:false});
  const result=await pending;assert.equal(result.plan_id,null);assert.equal((await h.request('/api/snapshot')).runs.length,0);assert(result.turns.some(t=>t.kind==='workflow_blocked'));
},{APIX_FIXTURE_PLAN_DELAY_MS:'1500'}));
test('direct manager uses its own API credentials and creates no Pi configuration',async()=>harness(async h=>{
  await h.request('/api/manager/settings',{baseUrl:h.model.baseUrl,model:'fixture-model',apiType:'openai-completions',apiKeyEnv:'APIX_TEST_MANAGER_KEY'});
  const {s}=await setup(h);
  assert.equal(s.agent.mode,'api');assert.equal(s.agent.error,null);
  assert.equal(h.model.calls.at(-1).headers.authorization,'Bearer fixture-secret-value');
  await assert.rejects(readFile(join(h.dir,'data','manager-pi','models.json')));
  const plan=await h.request(`/api/coordination/sessions/${s.id}/confirm`,{revision:s.revision});
  assert.equal(plan.agent.mode,'api');assert.equal(plan.status,'plan_review');
},{APIX_FIXTURE_MODERN_PI:'1',APIX_TEST_MANAGER_KEY:'fixture-secret-value'}));
test('planning meetings 全局急停中断两个受控 CLI，恢复时不重放',async()=>harness(async h=>{
  const {employeeId,s}=await setup(h);
  const second=(await h.request('/api/employees',{name:'第二参与者',runtime:'claude',role:'验证'})).id;
  const base=`/api/coordination/sessions/${s.id}`;
  const p=await h.request(base+'/confirm',{revision:s.revision});
  const path=base+'/planning-meetings';
  const body={meetingId:crypto.randomUUID(),revision:p.revision,planVersion:p.planVersion,approved:true,participants:[{employeeId},{employeeId:second}]};
  const preview=await h.request('/api/execution-control/preview',{path,body});
  assert.deepEqual(preview.targets.map(x=>x.runtime),['pi','claude']);
  const running=h.request(path,body,200,{'X-ApiX-Launch':preview.fingerprint});
  const deadline=Date.now()+15000;
  for(const target of preview.targets){
    assert.equal(target.decision,'meeting');
    while(!(await readFile(join(target.cwd,'started'),'utf8').catch(()=>''))){
      if(Date.now()>deadline)assert.fail('规划替身未在预览目录启动');
      await new Promise(done=>setTimeout(done,80));
    }
  }
  const stopped=await h.request('/api/execution-control/stop',{});
  assert.equal(stopped.requested,2);
  assert.equal((await running).planningMeetings.at(-1).status,'interrupted');
  const status=await h.request('/api/execution-control/status');
  assert.equal(status.exited,2);assert.equal(status.requested,0);
  assert.match((await h.request(path,body,400)).error,/全局紧急停止/);
  await h.request('/api/execution-control/resume',{revision:stopped.revision});
  await h.request(path,body,409,{'X-ApiX-Launch':preview.fingerprint});
  const meetings=(await h.request(base)).planningMeetings;
  assert.equal(meetings.length,1);
  const retry={...body,meetingId:crypto.randomUUID(),previousId:meetings[0].id,participants:[{employeeId:second}]};
  const fresh=await h.request('/api/execution-control/preview',{path,body:retry});
  const result=await h.request(path,retry,200,{'X-ApiX-Launch':fresh.fingerprint});
  assert.deepEqual(result.planningMeetings.map(m=>m.status),['interrupted','completed']);
  assert.match((await h.request(path,{...retry,meetingId:crypto.randomUUID()},400)).error,/最多两次/);
},{APIX_PI_ENTRY:join(root,'test/fake-planning-hold.mjs'),APIX_CLAUDE_ENTRY:join(root,'test/fake-planning-hold.mjs')}));

test('planning meetings isolate participants, record disagreements and require a new plan approval',async()=>harness(async h=>{
  const {projectId,employeeId,s}=await setup(h);const second=(await h.request('/api/employees',{name:'第二参与者',runtime:'claude',role:'验证'})).id;
  let p=await h.request(`/api/coordination/sessions/${s.id}/confirm`,{revision:s.revision});
  const original=p.planVersion;
  await h.request(`/api/coordination/sessions/${s.id}/planning-meetings`,{revision:p.revision,planVersion:p.planVersion,participants:[{employeeId}]},400);
  p=await h.request(`/api/coordination/sessions/${s.id}/planning-meetings`,{revision:p.revision,planVersion:p.planVersion,approved:true,participants:[{employeeId},{employeeId:second}]});
  assert.equal(p.status,'plan_review');assert.equal((await h.request('/api/snapshot')).runs.length,0);
  const meeting=p.planningMeetings.at(-1);assert.equal(meeting.status,'completed');assert.equal(meeting.body.proposals.length,2);assert.equal(meeting.body.disagreements.length,1);
  assert.match(meeting.body.proposals[0].claims[0].reason,/isolated identity/);
  await h.request(`/api/coordination/sessions/${s.id}/planning-meetings`,{revision:p.revision,planVersion:p.planVersion,approved:true,participants:[{employeeId}]},400);
  p=await h.request(`/api/coordination/sessions/${s.id}/planning-meetings`,{revision:p.revision,planVersion:p.planVersion,approved:true,previousId:meeting.id,participants:[{employeeId}]});
  assert.equal(p.planningMeetings.at(-1).round,2);
  p=await h.request(`/api/coordination/sessions/${s.id}/planning-meetings/apply`,{revision:p.revision,planVersion:p.planVersion,meetingId:p.planningMeetings.at(-1).id});
  assert.notEqual(p.planVersion,original);assert.equal(p.status,'plan_review');
  await h.request(`/api/coordination/sessions/${s.id}/dispatch`,{planVersion:original},400);
  assert.equal((await h.request('/api/snapshot')).runs.length,0);
  await h.request(`/api/coordination/sessions/${s.id}/dispatch`,{planVersion:p.planVersion});
  await waitFor(async()=>{const state=await h.request(`/api/coordination/sessions/${s.id}`);return state.tasks[0].status==='completed';});
}));
test('shared budgets gate real dispatch and quota snapshots bind approved plans',async()=>harness(async h=>{
  const {projectId,employeeId,s}=await setup(h);
  await h.request('/api/scheduling/accounts',{id:'shared-api',alias:'测试 API 账户',type:'api',currency:'USD',limitMinor:100,remainingPercent:90,observedAt:new Date().toISOString(),version:0});
  await h.request(`/api/employees/${employeeId}/capabilities`,{version:0,model:'test-model',tags:['review'],tools:['git'],accountId:'shared-api'});
  await h.request(`/api/projects/${projectId}/scheduling`,{version:0,requireFreshQuota:false,limitMinor:100,currency:'USD',managerAccountId:'shared-api',managerEstimateMinor:5});
  let p=await h.request(`/api/coordination/sessions/${s.id}/confirm`,{revision:s.revision});
  await h.request(`/api/coordination/sessions/${s.id}/dispatch`,{planVersion:p.planVersion},400);
  p=await h.request(`/api/coordination/sessions/${s.id}/plan`,{revision:p.revision,planVersion:p.planVersion,steps:[{prompt:'fixture work',employeeId,dependsOn:[],scheduling:{kind:'review',tags:['review'],tools:['git'],estimateMinor:60}}]});
  await h.request(`/api/coordination/sessions/${s.id}/dispatch`,{planVersion:p.planVersion});
  p=await waitFor(async()=>{const state=await h.request(`/api/coordination/sessions/${s.id}`);return state.tasks[0].status==='completed' && state;});
  const budget=await h.request(`/api/projects/${projectId}/scheduling`);assert.equal(budget.committedMinor,65);assert.equal(budget.ledger[0].state,'unmeasured');
  await h.request(`/api/projects/${projectId}/scheduling/settle`,{id:budget.ledger[0].id,actualMinor:15,reviewed:true});
  assert.equal((await h.request(`/api/projects/${projectId}/scheduling`)).committedMinor,20);
  const changed=await h.request(`/api/employees/${employeeId}/capabilities`,{version:1,model:'changed-model',accountId:'shared-api'});assert.equal(changed.version,2);
}));
test('queued reassignment requires fresh inspection and respects paused execution slots',async()=>harness(async h=>{
  const {projectId,employeeId,s}=await setup(h);const replacement=(await h.request('/api/employees',{name:'替代员工',runtime:'claude',role:'开发'})).id;
  await h.request(`/api/projects/${projectId}/execution`,{version:0,paused:true});
  let p=await h.request(`/api/coordination/sessions/${s.id}/confirm`,{revision:s.revision});
  p=await h.request(`/api/coordination/sessions/${s.id}/dispatch`,{planVersion:p.planVersion});assert.equal(p.tasks[0].status,'queued');
  const task=p.tasks[0].id;const checked=await h.request(`/api/tasks/${task}/delivery`);assert.ok(checked.recoveryFingerprint);assert.equal(checked.workspacePath,null);
  await h.request(`/api/tasks/${task}/recovery`,{revision:p.revision,runId:null,fingerprint:'stale',reviewed:true,employeeId:replacement},400);
  const result=await h.request(`/api/tasks/${task}/recovery`,{revision:p.revision,runId:null,fingerprint:checked.recoveryFingerprint,reviewed:true,employeeId:replacement});
  assert.equal(result.session.tasks[0].employee_id,replacement);assert.equal(result.session.tasks[0].status,'queued');assert.equal((await h.request('/api/snapshot')).runs.length,0);
  await h.request(`/api/tasks/${task}/recovery`,{revision:p.revision,runId:null,fingerprint:checked.recoveryFingerprint,reviewed:true,employeeId},400);
  await h.request(`/api/projects/${projectId}/execution`,{version:1,paused:false});
  await waitFor(async()=>{const state=await h.request(`/api/coordination/sessions/${s.id}`);return state.tasks[0].status==='completed';});
  assert.equal((await h.request('/api/snapshot')).runs.length,1);
}));
test('read-only ApiX can draft a plan but cannot launch consultation or execution workers',async()=>harness(async h=>{
  const {projectId,employeeId,s}=await setup(h);await h.request('/api/permissions',{projectId,subject:'apix',mode:'read_only',version:1});
  const p=await h.request(`/api/coordination/sessions/${s.id}/confirm`,{revision:s.revision});assert.equal(p.status,'plan_review');
  assert.ok(p.schedulingTasks.length>0);
  for(const report of p.schedulingTasks)assert.deepEqual(report.dispatch,[],'只读管理者不提供可选的执行推荐');
  await h.request(`/api/coordination/sessions/${s.id}/dispatch`,{planVersion:p.planVersion},400);
  await h.request(`/api/coordination/sessions/${s.id}/planning-meetings`,{revision:p.revision,planVersion:p.planVersion,approved:true,participants:[{employeeId}]},400);
  assert.equal((await h.request('/api/snapshot')).runs.length,0);
}));
test('a manager quota failure pauses its shared account before any fallback work can launch',async()=>harness(async h=>{
  const {projectId,employeeId,s}=await setup(h);
  await h.request('/api/manager/settings',{baseUrl:h.model.baseUrl,model:'fixture-global-model'});
  await waitFor(async()=> (await h.request(`/api/readiness?projectId=${projectId}`)).authenticationVerified);
  await h.request('/api/scheduling/accounts',{id:'shared',alias:'manager and workers',type:'api',currency:'USD',limitMinor:100,remainingPercent:90,observedAt:new Date().toISOString(),version:0});
  await h.request(`/api/employees/${employeeId}/capabilities`,{version:0,accountId:'shared'});
  await h.request(`/api/projects/${projectId}/scheduling`,{version:0,requireFreshQuota:false,managerAccountId:'shared',managerEstimateMinor:5});
  const selected=await h.request(`/api/conversation-models/coordination/${s.id}`);
  assert.equal(selected.settings.model,'fixture-model','global defaults must not replace this conversation model');
  await h.request(`/api/conversation-models/coordination/${s.id}`,{version:selected.version,model:'fixture-manager-quota'});
  const draft=await h.request(`/api/coordination/sessions/${s.id}/confirm`,{revision:s.revision});
  assert.equal(draft.status,'plan_review');
  assert.equal(draft.agent.mode,'rules');
  assert.match(draft.agent.error,/429/);
  assert(draft.tasks.length > 0 && draft.tasks.every(task=>task.status==='awaiting_approval'));
  const budget=await h.request(`/api/projects/${projectId}/scheduling`);assert.ok(budget.accounts[0].pause);assert.equal(budget.committedMinor,5);assert.equal((await h.request('/api/snapshot')).runs.length,0);
}));
async function* streamFrames(response) {
  assert.equal(response.status,200);
  assert.match(response.headers.get('content-type'),/text\/event-stream/);
  const reader=response.body.getReader();const decoder=new TextDecoder();let buffer='';
  try {
    while(true) {
      const {done,value}=await reader.read();buffer+=decoder.decode(value??new Uint8Array(),{stream:!done});
      let index;
      while((index=buffer.indexOf('\n\n'))>=0) {
        const frame=buffer.slice(0,index);buffer=buffer.slice(index+2);
        const type=frame.match(/^event: (.+)$/m)?.[1];const data=frame.match(/^data: (.+)$/m)?.[1];
        if(type&&data) yield {type,data:JSON.parse(data)};
      }
      if(done)break;
    }
  } finally {reader.releaseLock();}
}
function streamRequest(h,s,content) {
  return fetch(`${h.origin}/api/coordination/sessions/${s.id}/messages/stream`,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({revision:s.revision,content})});
}
async function setup(h,runtime='pi') {
  const projectId=(await h.request('/api/projects',{name:'协调系统',path:h.project})).id;
  // 这些用例验证的是「逐次确认」链路：确认计划后必须停在 plan_review 等人工派发。
  // 默认已改为全自动，所以这里显式选择逐次确认，让每个用例只测自己要测的东西。
  await h.request('/api/permissions',{projectId,subject:'apix',mode:'ask_approval',version:0});
  const employeeId=(await h.request('/api/employees',{name:'执行员工',runtime,role:'开发与验证'})).id;
  let s=await h.request('/api/coordination/sessions',{projectId,goal:'检查项目并汇总发现'});
  s=await h.request(`/api/coordination/sessions/${s.id}/messages`,{revision:s.revision,content:JSON.stringify(answers)});
  return {projectId,employeeId,s};
}

test('同版计划刷新验收排名和撤权时保留人工调度草稿',{skip:!process.env.APIX_BROWSER_EXECUTABLE},async()=>harness(async h=>{
  const {projectId,employeeId:a,s}=await setup(h);
  const b=(await h.request('/api/employees',{name:'第二员工',runtime:'pi',role:'测试'})).id;
  const base=`/api/coordination/sessions/${s.id}`;
  const initial=await h.request(base+'/confirm',{revision:s.revision});
  const plan=await h.request(base+'/plan',{revision:initial.revision,planVersion:initial.planVersion,steps:[
    {employeeId:a,prompt:'检查',dependsOn:[],scheduling:{kind:'testing'}},
    {employeeId:a,prompt:'汇总',dependsOn:[0],scheduling:{kind:'testing'}},
  ]});
  const {chromium}=await import(process.env.APIX_PLAYWRIGHT_MODULE?pathToFileURL(process.env.APIX_PLAYWRIGHT_MODULE).href:'playwright');
  const browser=await chromium.launch({headless:true,executablePath:process.env.APIX_BROWSER_EXECUTABLE});
  const db=new DatabaseSync(join(h.dir,'data','apix.sqlite'));
  try {
    const now=new Date().toISOString();
    for(const id of [a,b]){
      db.prepare("INSERT INTO tasks(id,project_id,runtime,prompt,status,created_at,updated_at,employee_id) VALUES (?,?,'pi','history','completed',?,?,?)").run(id,projectId,now,now,id);
      db.prepare("INSERT INTO runs(id,task_id,runtime,status,status_source,started_at) VALUES (?,?,'pi','completed','process',?)").run(id,id,now);
      db.prepare("INSERT INTO scheduling_attempts(run_id,employee_id,model,kind) VALUES (?,?,'','testing')").run(id,id);
    }
    const review=(id,accepted)=>db.prepare("INSERT INTO events(run_id,source,kind,payload,created_at) VALUES (?,'user','task_reviewed',?,?)").run(id,JSON.stringify({accepted}),now);
    review(a,true);review(b,false);
    const page=await browser.newPage();
    page.setDefaultTimeout(15000);
    await authorizePage(page,h.origin);
    await page.goto(h.origin);
    await page.locator('#sidebar-projects [data-select-project]').first().waitFor({state:'attached'});
    await page.locator('[data-page-target="coordinator"]').first().evaluate(el=>el.click());
    const refresh=()=>page.evaluate(()=>document.dispatchEvent(new CustomEvent('apix:page',{detail:'coordinator'})));
    const step=page.locator('#coord-plan [data-step]').last();
    const button=id=>step.locator(`[data-pick-worker="${id}"]`);
    await button(a).waitFor({state:'attached'});
    await step.evaluate(el=>{
      el.closest('details').open=true;
      el.querySelector('[data-dispatch]').open=true;
    });
    await step.locator('[data-prompt]').fill('未保存的任务');
    await step.locator('[data-employee]').selectOption(b);
    await step.locator('[data-deps]').fill('');
    await page.locator('#coord-plan [data-scheduling]').first().evaluate(el=>{el.value='{';el.dispatchEvent(new Event('input',{bubbles:true}));});
    review(a,false);review(b,true);
    await refresh();
    await button(b).waitFor({state:'visible'});
    assert.equal(await button(a).count(),0);
    await h.request('/api/permissions',{projectId,subject:b,mode:'read_only',version:0});
    await refresh();
    await button(b).waitFor({state:'detached'});
    assert.equal((await h.request(base)).planVersion,plan.planVersion);
    assert.equal(await step.locator('[data-prompt]').inputValue(),'未保存的任务');
    assert.equal(await step.locator('[data-employee]').inputValue(),b);
    assert.equal(await step.locator('[data-deps]').inputValue(),'');
    assert.equal(await page.locator('#coord-plan [data-scheduling]').first().inputValue(),'{');
    assert.equal(await page.locator('#coord-plan [data-step]').first().locator('[data-dispatch]').count(),0);
    assert.ok(await page.locator('#coord-plan').evaluate(el=>el.hasAttribute('data-modified')));
  } finally {db.close();await browser.close();}
}));

test('conversation acceptance requires an inspected fingerprint and actually unblocks dependent tasks',async()=>harness(async h=>{
  let {s}=await setup(h);
  s=await h.request(`/api/coordination/sessions/${s.id}/confirm`,{revision:s.revision});
  const employeeId=s.tasks[0].employee_id;
  s=await h.request(`/api/coordination/sessions/${s.id}/plan`,{revision:s.revision,planVersion:s.planVersion,steps:[{employeeId,prompt:'first implementation',dependsOn:[]},{employeeId,prompt:'review frozen implementation',dependsOn:[0]}]});
  await h.request(`/api/coordination/sessions/${s.id}/dispatch`,{planVersion:s.planVersion});
  s=await waitFor(async()=>{const d=await h.request(`/api/coordination/sessions/${s.id}`);return d.tasks[0].status==='completed'&&d;});
  const task=s.tasks[0];const next=s.tasks[1];assert.equal(next.status,'queued');
  await writeFile(join(task.workspace_path,'reviewed.txt'),'original inspected delivery');
  const calls=h.model.calls.length;
  const open=await h.request(`/api/coordination/sessions/${s.id}/messages`,{revision:s.revision,content:'确认验收'});
  assert.equal(open.reviewTaskId,task.id);assert.equal(open.tasks[0].status,'completed');assert.equal(open.tasks[1].status,'queued');assert.match(open.turns.at(-1).content,/尚未验收/);assert.equal(h.model.calls.length,calls);
  const first=await h.request(`/api/tasks/${task.id}/delivery`);
  await writeFile(join(task.workspace_path,'reviewed.txt'),'changed after inspection');
  await h.request(`/api/coordination/sessions/${s.id}/messages`,{revision:open.revision,content:'确认验收任务 1',reviewedDeliveries:[{taskId:task.id,fingerprint:first.inspection.fingerprint}]},400);
  assert.equal((await h.request(`/api/coordination/sessions/${s.id}`)).tasks[0].status,'completed');
  const other=await h.request('/api/coordination/sessions',{projectId:s.project_id,goal:'unrelated session'});
  const unrelated=await h.request(`/api/coordination/sessions/${other.id}/messages`,{revision:other.revision,content:'确认验收',reviewedDeliveries:[{taskId:task.id,fingerprint:first.inspection.fingerprint}]});
  assert(!unrelated.reviewTaskId);assert.equal((await h.request(`/api/coordination/sessions/${s.id}`)).tasks[0].status,'completed');
  const checked=await h.request(`/api/tasks/${task.id}/delivery`);
  const accepted=await h.request(`/api/coordination/sessions/${s.id}/messages`,{revision:open.revision,content:'确认验收任务 1',reviewedDeliveries:[{taskId:task.id,fingerprint:checked.inspection.fingerprint}]});
  assert.equal(accepted.tasks[0].status,'accepted');assert(accepted.tasks[0].delivery_commit);assert.match(accepted.turns.at(-1).content,/已由宿主执行验收/);assert.equal(h.model.calls.length,calls);
  const done=await waitFor(async()=>{const d=await h.request(`/api/coordination/sessions/${s.id}`);return d.tasks[1].status==='completed'&&d;});
  assert.equal(await readFile(join(done.tasks[1].workspace_path,'reviewed.txt'),'utf8'),'changed after inspection');
  await h.restart();const persisted=await h.request(`/api/coordination/sessions/${s.id}`);assert.equal(persisted.tasks[0].status,'accepted');assert.equal(persisted.tasks[1].status,'completed');
  const ambiguous=await h.request(`/api/coordination/sessions/${s.id}/messages`,{revision:persisted.revision,content:'确认验收任务 1'});assert.equal(ambiguous.tasks[1].status,'completed');assert.match(ambiguous.turns.at(-1).content,/accepted/);
}));

test('conversation acceptance never guesses between multiple completed deliveries',async()=>harness(async h=>{
  let {s}=await setup(h);s=await h.request(`/api/coordination/sessions/${s.id}/confirm`,{revision:s.revision});const employeeId=s.tasks[0].employee_id;
  s=await h.request(`/api/coordination/sessions/${s.id}/plan`,{revision:s.revision,planVersion:s.planVersion,steps:[{employeeId,prompt:'first',dependsOn:[]},{employeeId,prompt:'second',dependsOn:[]}]});
  await h.request(`/api/coordination/sessions/${s.id}/dispatch`,{planVersion:s.planVersion});s=await waitFor(async()=>{const d=await h.request(`/api/coordination/sessions/${s.id}`);return d.tasks.every(t=>t.status==='completed')&&d;});
  const checked=await h.request(`/api/tasks/${s.tasks[0].id}/delivery`);
  const result=await h.request(`/api/coordination/sessions/${s.id}/messages`,{revision:s.revision,content:'确认验收',reviewedDeliveries:[{taskId:s.tasks[0].id,fingerprint:checked.inspection.fingerprint}]});
  assert(result.tasks.every(t=>t.status==='completed'));assert.match(result.turns.at(-1).content,/多个任务待验收/);assert(!result.reviewTaskId);
}));

test('conversation acceptance cannot bypass a bound autonomous quality contract',async()=>harness(async h=>{
  const {s}=await autonomyFixture(h);const calls=h.model.calls.length;
  const reply=await h.request(`/api/coordination/sessions/${s.id}/messages`,{revision:s.revision,content:'确认验收任务 1',reviewedDeliveries:[{taskId:s.tasks[0].id,fingerprint:'unverified'}]});
  assert.match(reply.turns.at(-1).content,/不能通过聊天跳过/);assert(!reply.reviewTaskId);assert(reply.tasks.every(t=>t.status!=='accepted'));assert.equal(h.model.calls.length,calls);
  await h.request(`/api/coordination/sessions/${s.id}/stop`,{revision:reply.revision});
  await waitFor(async()=>{const state=await h.request(`/api/coordination/sessions/${s.id}`);return state.tasks.every(t=>!['running','stopping'].includes(t.status));});
}));

test('non-Git projects run isolated tasks, freeze delivery, hand off code and prepare integration across restart',async()=>harness(async h=>{
  const project=join(h.dir,'non-git');await mkdir(project);
  assert.throws(()=>execFileSync('git',['rev-parse','--show-toplevel'],{cwd:project,stdio:'ignore'}),{status:128},'非 Git 夹具需要 Git 工作树以外的临时目录，请检查 TEMP/TMP 设置');
  await writeFile(join(project,'README.md'),'original');await writeFile(join(project,'.env'),'never copy');
  const projectId=(await h.request('/api/projects',{name:'non Git',path:project})).id;
  const employeeId=(await h.request('/api/employees',{name:'worker',runtime:'pi',role:'开发'})).id;
  // 本用例验证的是人工改计划再派发：默认全自动会在确认时直接派发，所以这里显式选逐次确认。
  await h.request('/api/permissions',{projectId,subject:'apix',mode:'ask_approval',version:0});
  await h.request('/api/permissions',{projectId,subject:employeeId,mode:'ask_approval',version:0});
  let s=await h.request('/api/coordination/sessions',{projectId,goal:'检查项目'});
  s=await h.request(`/api/coordination/sessions/${s.id}/messages`,{revision:s.revision,content:JSON.stringify(answers)});
  s=await h.request(`/api/coordination/sessions/${s.id}/confirm`,{revision:s.revision});
  s=await h.request(`/api/coordination/sessions/${s.id}/plan`,{revision:s.revision,planVersion:s.planVersion,steps:[{employeeId,prompt:'first',dependsOn:[]},{employeeId,prompt:'second',dependsOn:[0]}]});
  await h.request(`/api/coordination/sessions/${s.id}/dispatch`,{planVersion:s.planVersion});
  s=await waitFor(async()=>{const d=await h.request(`/api/coordination/sessions/${s.id}`);return d.tasks[0].status==='completed'&&d;});
  await writeFile(join(s.tasks[0].workspace_path,'handoff.txt'),'accepted code');
  const first=await h.request(`/api/tasks/${s.tasks[0].id}/delivery`);assert(first.inspection.fingerprint);
  await h.request(`/api/tasks/${s.tasks[0].id}/review`,{accepted:true,fingerprint:first.inspection.fingerprint});
  s=await waitFor(async()=>{const d=await h.request(`/api/coordination/sessions/${s.id}`);return d.tasks[1].status==='completed'&&d;});
  assert.equal(await readFile(join(s.tasks[1].workspace_path,'handoff.txt'),'utf8'),'accepted code');
  await h.restart();const second=await h.request(`/api/tasks/${s.tasks[1].id}/delivery`);assert(second.inspection.fingerprint);
  await h.request(`/api/tasks/${s.tasks[1].id}/review`,{accepted:true,fingerprint:second.inspection.fingerprint});
  const integration=await h.request('/api/integrations',{planId:s.plan_id});assert.equal(integration.report.sourceKind,'snapshot');assert.equal(integration.status,'ready');
  assert.equal(await readFile(join(integration.workspacePath,'handoff.txt'),'utf8'),'accepted code');
  await h.request(`/api/integrations/${integration.id}/apply`,{},400);
  assert.equal(await readFile(join(project,'README.md'),'utf8'),'original');await assert.rejects(readFile(join(project,'.git')));await assert.rejects(readFile(join(s.tasks[0].workspace_path,'.env')));
}));

test('invalid planning dependencies are corrected once before dispatch',async()=>harness(async h=>{
  let {s}=await setup(h);s=await h.request(`/api/coordination/sessions/${s.id}/confirm`,{revision:s.revision});
  assert.equal(s.agent.mode,'api');assert.equal(s.agent.error,null);assert.deepEqual(s.dependencies,[]);
  assert(s.tasks.every(t=>t.status==='awaiting_approval'));assert.equal((await h.request('/api/snapshot')).runs.length,0);
},{APIX_FIXTURE_PLAN_INVALID:'once'}));

test('repeated invalid dependencies stay a review draft and are not mislabeled as unavailable backend',async()=>harness(async h=>{
  let {s}=await setup(h);s=await h.request(`/api/coordination/sessions/${s.id}/confirm`,{revision:s.revision});
  assert.equal(s.agent.mode,'rules');assert.match(s.agent.error,/计划依赖无效/);
  assert.match(s.turns.at(-1).content,/模型已响应/);assert(!s.turns.at(-1).content.includes('推理后端不可用'));
  assert(s.tasks.every(t=>t.status==='awaiting_approval'));assert.equal((await h.request('/api/snapshot')).runs.length,0);
},{APIX_FIXTURE_PLAN_INVALID:'always'}));
test('ApiX requires complete confirmed requirements; approvals, independent memory and replay survive restart',async()=>harness(async h=>{
  const {projectId,s}=await setup(h);
  assert.equal(s.agent.name,'ApiX');assert.equal(s.agent.foundation,'ApiX');assert.equal(s.assessment.ready,true);
  await h.request('/api/tasks',{projectId,prompt:'bypass'},409);
  const incomplete=await h.request('/api/coordination/sessions',{projectId,goal:'另一个目标'});
  await h.request(`/api/coordination/sessions/${incomplete.id}/confirm`,{revision:1},400);
  await h.request(`/api/coordination/sessions/${s.id}/confirm`,{revision:1},400);
  let plan=await h.request(`/api/coordination/sessions/${s.id}/confirm`,{revision:s.revision});
  assert.equal(plan.status,'plan_review');assert.equal((await h.request('/api/snapshot')).runs.length,0);
  const approval=(await h.request('/api/snapshot')).approvals.find(a=>a.task_id===plan.tasks[0].id);
  await h.request(`/api/approvals/${approval.id}`,{approved:true},400);
  await h.request('/api/permissions',{projectId,subject:'apix',mode:'read_only',version:1});
  await h.request(`/api/coordination/sessions/${s.id}/dispatch`,{planVersion:plan.planVersion},400);
  await h.request('/api/permissions',{projectId,subject:'apix',mode:'ask_approval',version:2});
  await h.request(`/api/coordination/sessions/${s.id}/dispatch`,{planVersion:plan.planVersion});
  plan=await waitFor(async()=>{const p=await h.request(`/api/coordination/sessions/${s.id}`);return p.derivedStatus==='awaiting_acceptance'&&p;});
  const discussed=await h.request(`/api/coordination/sessions/${s.id}/messages`,{revision:plan.revision,content:'fixture-progress-state'});
  const progress=JSON.parse(discussed.turns.at(-1).content);
  assert.equal(progress.status,'awaiting_acceptance');
  assert.equal(progress.tasks[0].status,'completed');
  assert.equal(progress.progress[0].taskId,plan.tasks[0].id);
  assert.deepEqual(progress.dependencies,[]); assert.deepEqual(progress.guidance,[]);
  assert.equal(discussed.revision,plan.revision,'progress must not change confirmed requirements');
  await h.request(`/api/tasks/${plan.tasks[0].id}/review`,{accepted:true});
  const timeline=await h.request(`/api/coordination/sessions/${s.id}/timeline`);
  assert(timeline.events.some(e=>e.kind==='artifact.collected'));
  assert(timeline.events.some(e=>e.kind==='message.created'));
  const first=timeline.events.find(e=>e.kind==='coordination.snapshot');
  const past=await h.request(`/api/coordination/sessions/${s.id}/timeline?at=${first.sequence}`);
  assert.equal(past.state.revision,1);assert.equal(past.state.tasks.length,0);
  assert((await h.request(`/api/coordination/memory?projectId=${projectId}&q=${encodeURIComponent('代码检查报告')}`)).length);
  await h.restart();
  assert.equal((await h.request(`/api/coordination/sessions/${s.id}`)).derivedStatus,'completed');
  assert.equal((await h.request(`/api/coordination/sessions?projectId=${projectId}`)).length,2);
  const summaries=await h.request(`/api/coordination/sessions?projectId=${projectId}&summary=1`);
  assert.equal(summaries.length,2);assert.equal(summaries.find(x=>x.id===s.id).derivedStatus,'completed');
  for(const summary of summaries)for(const key of ['turns','instructions','requirements','capabilities','tasks'])assert.equal(key in summary,false,key);
  const firstSnapshot=await fetch(h.origin+'/api/snapshot');const etag=firstSnapshot.headers.get('etag');assert.ok(etag);await firstSnapshot.json();
  const unchanged=await fetch(h.origin+'/api/snapshot',{headers:{'If-None-Match':etag}});
  assert.equal(unchanged.status,304);assert.equal(await unchanged.text(),'');
  await h.request(`/api/projects/${projectId}/execution`,{version:0,paused:true});
  const changed=await fetch(h.origin+'/api/snapshot',{headers:{'If-None-Match':etag}});assert.equal(changed.status,200);assert.notEqual(changed.headers.get('etag'),etag);await changed.json();
}));
test('full access requires explicit worker permission; automatic dispatch and permission revocation are enforced',async()=>harness(async h=>{
  const {projectId,employeeId,s}=await setup(h);
  // 员工显式收回成逐次确认，才能验证 ApiX 的完全授权不会顺带放行员工。
  await h.request('/api/permissions',{projectId,subject:employeeId,mode:'ask_approval',version:0});
  await h.request('/api/permissions',{projectId,subject:'apix',mode:'full_access',version:1});
  let p=await h.request(`/api/coordination/sessions/${s.id}/confirm`,{revision:s.revision});
  assert.equal(p.status,'plan_review','worker does not inherit full access');
  p=await h.request(`/api/coordination/sessions/${s.id}/revise`,{revision:p.revision,reason:'使用已授权员工'});
  await h.request('/api/permissions',{projectId,subject:employeeId,mode:'full_access',version:1});
  p=await h.request(`/api/coordination/sessions/${s.id}/confirm`,{revision:p.revision});
  assert.equal(p.status,'running');
  await h.request('/api/permissions',{projectId,subject:'apix',mode:'read_only',version:2});
  await waitFor(async()=>{const state=await h.request(`/api/coordination/sessions/${s.id}`);return state.tasks.every(t=>t.status==='cancelled');});
  await h.request('/api/permissions',{projectId,subject:'apix',mode:'full_access',version:2},400);
},{APIX_FIXTURE_HOLD:'1'}));
test('plan edits create a new immutable plan; model config is persisted; Claude adapter returns artifacts',async()=>harness(async h=>{
  const {s}=await setup(h,'claude');
  await h.request('/api/manager/settings',{baseUrl:h.model.baseUrl,model:'test-model'});
  assert.equal((await h.request('/api/manager/settings')).model,'test-model');
  let p=await h.request(`/api/coordination/sessions/${s.id}/confirm`,{revision:s.revision});const oldPlan=p.plan_id;
  p=await h.request(`/api/coordination/sessions/${s.id}/plan`,{revision:p.revision,planVersion:p.planVersion,steps:[{prompt:'verify changed plan',employeeId:p.tasks[0].employee_id,dependsOn:[]}]});
  assert.notEqual(p.plan_id,oldPlan);
  await h.request(`/api/coordination/sessions/${s.id}/dispatch`,{planVersion:p.planVersion});
  await waitFor(async()=>(await h.request(`/api/coordination/sessions/${s.id}`)).derivedStatus==='awaiting_acceptance');
  assert((await h.request('/api/snapshot')).artifacts.some(a=>a.content.includes('Claude result')));
}));
test('interaction modes, conversation SSE and direct model endpoint persist across restart',async()=>harness(async h=>{
  const projectId=(await h.request('/api/projects',{name:'模式测试',path:h.project})).id;
  let s=await h.request('/api/coordination/sessions',{projectId,goal:'梳理新功能',interactionMode:'structured'});
  assert.equal(s.interaction_mode,'structured');
  assert.match(s.turns.at(-1).content,/范围与边界/);
  const response=await fetch(`${h.origin}/api/coordination/sessions/${s.id}/messages/stream`,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({revision:s.revision,content:'请先确认范围'})});
  assert.equal(response.status,200);assert.match(response.headers.get('content-type'),/text\/event-stream/);
  const frames=(await response.text()).split('\n\n').filter(Boolean);
  assert(frames.some(frame=>frame.startsWith('event: delta\n')));
  const completed=frames.find(frame=>frame.startsWith('event: complete\n'));
  assert(completed);s=JSON.parse(completed.split('data: ')[1]);
  assert.equal(s.interaction_mode,'structured');assert(s.turns.some(turn=>turn.role==='apix'&&turn.content.includes('约束')));
  const changed=await h.request(`/api/coordination/sessions/${s.id}/mode`,{revision:s.revision,mode:'conversational'});
  assert.equal(changed.interaction_mode,'conversational');assert.equal(changed.revision,s.revision+1);
  await h.request(`/api/coordination/sessions/${s.id}/mode`,{revision:changed.revision,mode:'invalid'},400);
  const settings=await h.request('/api/manager/settings',{model:'qwen-test',baseUrl:h.model.baseUrl,apiType:'openai-completions',apiKeyEnv:''});
  assert.equal(settings.provider,'apix-custom');assert.equal(settings.baseUrl,h.model.baseUrl);
  const selected=await h.request(`/api/conversation-models/coordination/${s.id}`);
  assert.notEqual(selected.settings.model,'qwen-test','global defaults must not replace this conversation model');
  await h.request(`/api/conversation-models/coordination/${s.id}`,{version:selected.version,model:'qwen-test'});
  const conversation=await fetch(`${h.origin}/api/coordination/sessions/${s.id}/messages/stream`,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({revision:changed.revision,content:'继续澄清'})});
  const conversationFrames=(await conversation.text()).split('\n\n').filter(Boolean);
  assert.equal(conversation.status,200);
  assert(conversationFrames.some(frame=>frame.startsWith('event: delta\n')));
  const conversationComplete=conversationFrames.find(frame=>frame.startsWith('event: complete\n'));
  assert(conversationComplete);
  assert.equal(JSON.parse(conversationComplete.split('data: ')[1]).interaction_mode,'conversational');
  assert.equal(h.model.calls.at(-1).body.model,'qwen-test');
  await assert.rejects(readFile(join(h.dir,'data','manager-pi','models.json')));
  await h.restart();
  assert.equal((await h.request(`/api/coordination/sessions/${s.id}`)).interaction_mode,'conversational');
  assert.equal((await h.request('/api/manager/settings')).baseUrl,settings.baseUrl);
},{APIX_FIXTURE_STREAM:'1'}));
test('employee details combine task history, progress and measured runtime usage',async()=>harness(async h=>{
  const {employeeId,s}=await setup(h,'codex');
  const plan=await h.request(`/api/coordination/sessions/${s.id}/confirm`,{revision:s.revision});
  await h.request(`/api/coordination/sessions/${s.id}/dispatch`,{planVersion:plan.planVersion});
  await waitFor(async()=>(await h.request(`/api/coordination/sessions/${s.id}`)).derivedStatus==='awaiting_acceptance');
  const details=await h.request(`/api/employees/${employeeId}/details`);
  assert.equal(details.employee.id,employeeId);
  assert.equal(details.tasks.length,1);assert.equal(details.runs.length,1);
  assert.equal(details.usage.inputTokens,120);assert.equal(details.usage.outputTokens,34);
  assert.equal(details.usage.measuredRuns,1);
  await h.request('/api/employees/nonexistent/details',undefined,400);
}));
test('Gemini, OpenCode and Kimi execute through approved plans and collect structured results',async()=>harness(async h=>{
  const {projectId,s}=await setup(h,'gemini');
  const employees={gemini:(await h.request('/api/snapshot')).employees[0].id};
  for(const runtime of ['opencode','kimi']) employees[runtime]=(await h.request('/api/employees',{name:`${runtime} worker`,runtime,role:'Developer'})).id;
  const catalog=(await h.request('/api/snapshot')).runtimes;
  for(const runtime of Object.keys(employees)) assert(catalog.some(item=>item.id===runtime&&item.available&&item.managed));
  let plan=await h.request(`/api/coordination/sessions/${s.id}/confirm`,{revision:s.revision});
  plan=await h.request(`/api/coordination/sessions/${s.id}/plan`,{revision:plan.revision,planVersion:plan.planVersion,steps:Object.entries(employees).map(([runtime,employeeId])=>({prompt:`Ask ${runtime} to inspect`,employeeId,dependsOn:[]}))});
  await h.request(`/api/coordination/sessions/${s.id}/dispatch`,{planVersion:plan.planVersion});
  await waitFor(async()=>{const state=await h.request(`/api/coordination/sessions/${s.id}`);return state.derivedStatus==='awaiting_acceptance'&&state;});
  const state=await h.request('/api/snapshot');
  for(const [runtime,employeeId] of Object.entries(employees)) {
    const task=state.tasks.find(item=>item.employee_id===employeeId);
    assert.equal(task.status,'completed',JSON.stringify(task));
    assert.match(task.result,new RegExp(runtime==='opencode'?'OpenCode result':runtime==='gemini'?'Gemini result':'Kimi result'));
    assert(state.artifacts.some(item=>item.run_id===state.runs.find(run=>run.task_id===task.id).id));
    assert(state.messages.some(item=>item.task_id===task.id&&item.type==='response'&&item.to_agent==='apix-director'));
    const details=await h.request(`/api/employees/${employeeId}/details`);
    assert.equal(details.usage.measuredRuns,1);
  }
  assert.equal((await h.request(`/api/employees/${employees.gemini}/details`)).usage.inputTokens,41);
  assert.equal((await h.request(`/api/employees/${employees.opencode}/details`)).usage.outputTokens,15);
  assert.equal((await h.request(`/api/employees/${employees.kimi}/details`)).usage.cachedTokens,5);
  assert(state.events.some(item=>item.source==='gemini-stream'&&item.kind==='message'));
  assert(state.events.some(item=>item.source==='opencode-stream'&&item.kind==='text'));
  assert(state.events.some(item=>item.source==='kimi-stream'&&item.kind==='result'));
  assert.equal(projectId,state.projects[0].id);
},{APIX_GEMINI_ENTRY:join(root,'test/fake-provider.mjs'),APIX_OPENCODE_ENTRY:join(root,'test/fake-provider.mjs'),APIX_KIMI_ENTRY:join(root,'test/fake-provider.mjs')}));

test('structured provider error fails a run even when its process exits zero',async()=>harness(async h=>{
  const {s}=await setup(h,'gemini');
  const plan=await h.request(`/api/coordination/sessions/${s.id}/confirm`,{revision:s.revision});
  await h.request(`/api/coordination/sessions/${s.id}/dispatch`,{planVersion:plan.planVersion});
  await waitFor(async()=>{const state=await h.request('/api/snapshot');return state.tasks.some(item=>item.status==='failed')&&state;});
  const state=await h.request('/api/snapshot');
  assert.equal(state.runs[0].status,'failed');
  assert.match(state.tasks[0].result,/gemini fixture error/);
},{APIX_GEMINI_ENTRY:join(root,'test/fake-provider.mjs'),APIX_FIXTURE_FAIL_RUNTIME:'gemini'}));

test('ordinary workflow recovery replaces a failed worker without manual approval and continues accepted dependencies',async()=>harness(async h=>{
  const {s,projectId,employeeId}=await setup(h,'gemini');
  const replacement=(await h.request('/api/employees',{name:'recovery worker',runtime:'pi',role:'开发与验证'})).id;
  let plan=await h.request(`/api/coordination/sessions/${s.id}/confirm`,{revision:s.revision});
  plan=await h.request(`/api/coordination/sessions/${s.id}/plan`,{revision:plan.revision,planVersion:plan.planVersion,steps:[{prompt:'first report',employeeId,dependsOn:[]},{prompt:'dependent report',employeeId:replacement,dependsOn:[0]}]});
  await h.request(`/api/projects/${projectId}/workflow`,{version:0,enabled:true,approved:true,managerVersion:1,employees:[{id:employeeId,version:0},{id:replacement,version:0}]});
  await h.request(`/api/coordination/sessions/${s.id}/dispatch`,{planVersion:plan.planVersion});
  let recovered;
  for(let i=0;i<300;i++){const current=await h.request(`/api/coordination/sessions/${s.id}`);if(current.tasks[0].status==='completed' && current.tasks[0].employee_id===replacement){recovered=current;break;}await delay(100);}
  assert(recovered,'automatic retry did not complete');assert.equal(recovered.autonomy,null);assert.equal(recovered.tasks[1].status,'queued');
  const snapshot=await h.request('/api/snapshot');assert.equal(snapshot.runs.filter(r=>r.task_id===recovered.tasks[0].id).length,2);
  const delivery=await h.request(`/api/tasks/${recovered.tasks[0].id}/delivery`);
  await h.request(`/api/tasks/${recovered.tasks[0].id}/review`,{accepted:true,fingerprint:delivery.inspection.fingerprint});
  await waitFor(async()=>{const state=await h.request(`/api/coordination/sessions/${s.id}`);return state.tasks[1].status==='completed';});
},{APIX_SUPERVISION_TICK_MS:'100',APIX_GEMINI_ENTRY:join(root,'test/fake-provider.mjs'),APIX_FIXTURE_FAIL_RUNTIME:'gemini'}));
test('structured quota error with only a message pauses new launches even on exit zero',async()=>harness(async h=>{
  const worker=join(h.dir,'structured-quota.mjs');
  await writeFile(worker,"process.stdin.resume();process.stdin.on('end',()=>process.stdout.write(JSON.stringify({type:'turn.failed',error:{message:'insufficient_quota'}})+'\\n'));");
  await h.request('/api/adapters',{id:'structured-quota',name:'Structured quota',executable:process.execPath,args:[worker],format:'jsonl'});
  const {s,employeeId}=await setup(h,'structured-quota');
  let p=await h.request(`/api/coordination/sessions/${s.id}/confirm`,{revision:s.revision});
  p=await h.request(`/api/coordination/sessions/${s.id}/plan`,{revision:p.revision,planVersion:p.planVersion,steps:[0,1].map(i=>({prompt:'quota-'+i,employeeId,dependsOn:[]}))});
  await h.request(`/api/coordination/sessions/${s.id}/dispatch`,{planVersion:p.planVersion});
  p=await waitFor(async()=>{const state=await h.request(`/api/coordination/sessions/${s.id}`);return state.tasks[0].status==='failed'&&state;});
  assert.equal(p.tasks[1].status,'queued');assert.match(p.tasks[1].queue_reason,/已暂停/);
  assert.equal((await h.request('/api/snapshot')).runs.length,1);
  assert.equal((await h.request(`/api/projects/${s.project_id}/execution`)).runtimePauses[0].runtime,'structured-quota');
}));
test('custom worker exchanges project-scoped mailbox messages using its run credential',async()=>harness(async h=>{
  const worker=join(h.dir,'mailbox-worker.mjs');
  await writeFile(worker,`let input='';process.stdin.on('data',c=>input+=c);process.stdin.on('end',async()=>{
    if(!input.includes('没有相关变更时沿用已有检查结果')||!input.includes('无需在信箱中提交验收或等待验收回复'))throw new Error('员工启动提示缺少汇报与交付约定');
    const base=process.env.APIX_MAILBOX_URL;
    const headers={Authorization:'Bearer '+process.env.APIX_AGENT_TOKEN,'Content-Type':'application/json'};
    const res=await fetch(base+'/messages',{method:'POST',headers,body:JSON.stringify({from:'system',projectId:'fake',to:'apix-director',type:'event',idempotencyKey:'worker-progress',payload:{kind:'progress_update',summary:'正在检查验收依据',blocked:false,progress:'worker contacted mailbox'}})});
    if(!res.ok)throw new Error(await res.text());
    for (const [key,summary,blocked] of [['worker-verified','检查已通过，工作区未变化',false],['worker-text-blocked','字符串不代表明确阻塞','true'],['worker-blocked','下一步因验收规则不明确而阻塞',true]]) {
      const report=await fetch(base+'/messages',{method:'POST',headers,body:JSON.stringify({to:'apix-director',type:'event',idempotencyKey:key,payload:{kind:'progress_update',summary,blocked}})});
      if(!report.ok)throw new Error(await report.text());
    }
    const self=await fetch(base+'/messages',{method:'POST',headers,body:JSON.stringify({to:process.env.APIX_AGENT_ID,type:'event',idempotencyKey:'self-checkpoint',payload:{checkpoint:true}})});
    if(!self.ok)throw new Error(await self.text());
    const guidance=new Set();
    for(let attempt=0;attempt<60 && guidance.size<2;attempt++) {
      const inbox=await (await fetch(base+'/messages',{headers})).json();
      for(const message of inbox) {
        const ack=await fetch(base+'/messages/'+message.id+'/ack',{method:'POST',headers,body:'{}'});
        if(!ack.ok)throw new Error(await ack.text());
        if(message.payload.kind==='guidance')guidance.add(message.payload.source);
        const completed=await fetch(base+'/messages/'+message.id+'/complete',{method:'POST',headers,body:'{}'});
        if(!completed.ok)throw new Error(await completed.text());
      }
      if(guidance.size<2)await new Promise(r=>setTimeout(r,100));
    }
    if(!guidance.has('apix')||!guidance.has('user'))throw new Error('Expected both ApiX and user guidance');
    process.stdout.write('Worker completed mailbox exchange with '+[...guidance].join(',')+' guidance');
  });`);
  await h.request('/api/adapters',{id:'custom-worker',name:'自定义员工',executable:process.execPath,args:[worker],format:'plain'});
  const {s,employeeId}=await setup(h,'custom-worker');
  const p=await h.request(`/api/coordination/sessions/${s.id}/confirm`,{revision:s.revision});
  await h.request('/api/adapters',{id:'custom-worker',name:'changed',executable:process.execPath,args:[],format:'plain'},400);
  await h.request(`/api/coordination/sessions/${s.id}/dispatch`,{planVersion:p.planVersion});
  await h.request(`/api/coordination/sessions/${s.id}/instructions`,{revision:s.revision,taskId:p.tasks[0].id,content:'请核对验收标准'});
  await waitFor(async()=>{const state=await h.request(`/api/coordination/sessions/${s.id}`);assert.notEqual(state.derivedStatus,'attention',JSON.stringify(state.tasks));return state.derivedStatus==='awaiting_acceptance';});
  const messages=(await h.request('/api/snapshot')).messages;
  assert(messages.some(m=>m.idempotency_key.endsWith(':worker-progress')&&m.from_agent===employeeId&&m.payload.progress==='worker contacted mailbox'&&m.source_run_id));
  const blocked=messages.find(m=>m.idempotency_key.endsWith(':worker-blocked'));
  const autoGuided=messages.filter(m=>m.to_agent===employeeId&&m.payload.kind==='guidance'&&m.payload.source==='apix');
  assert.deepEqual(autoGuided.map(m=>m.idempotency_key),['apix-guidance:'+blocked.id]);
  assert(messages.some(m=>m.to_agent===employeeId&&m.payload.kind==='guidance'&&m.payload.source==='user'));
  const session=await h.request(`/api/coordination/sessions/${s.id}`);
  assert(session.turns.some(t=>t.kind==='worker_guidance'&&t.role==='apix'));
  assert(session.guidance.some(g=>g.status==='sent'&&g.action==='guide'));
  assert.equal(session.guidance.filter(g=>g.status==='recorded'&&g.action==='observe').length,3);
  await h.request(`/api/coordination/sessions/${s.id}/instructions`,{revision:s.revision,taskId:p.tasks[0].id,content:'late instruction'},400);
  await h.request('/api/agent/messages',undefined,400,{Authorization:'Bearer invalid'});
}));

test('ApiX actively requests progress from a silent worker and records the supervision',async()=>harness(async h=>{
  const worker=join(h.dir,'silent-worker.mjs');
  await writeFile(worker,`let input='';process.stdin.on('data',c=>input+=c);process.stdin.on('end',async()=>{
    const base=process.env.APIX_MAILBOX_URL;
    const headers={Authorization:'Bearer '+process.env.APIX_AGENT_TOKEN,'Content-Type':'application/json'};
    for(let attempt=0;attempt<80;attempt++) {
      const inbox=await (await fetch(base+'/messages',{headers})).json();
      const request=inbox.find(message=>message.payload.kind==='progress_request');
      if(request){
        const reply=await fetch(base+'/messages',{method:'POST',headers,body:JSON.stringify({to:'apix-director',type:'event',idempotencyKey:'idle-report',payload:{kind:'progress_update',summary:'已收到进度请求，正在核对验收标准',blocked:false}})});
        if(!reply.ok)throw new Error(await reply.text());
        process.stdout.write('Reported progress after ApiX request');return;
      }
      await new Promise(r=>setTimeout(r,100));
    }
    throw new Error('ApiX did not request progress');
  });`);
  await h.request('/api/adapters',{id:'silent-worker',name:'沉默员工',executable:process.execPath,args:[worker],format:'plain'});
  const {s}=await setup(h,'silent-worker');
  const p=await h.request(`/api/coordination/sessions/${s.id}/confirm`,{revision:s.revision});
  await h.request(`/api/coordination/sessions/${s.id}/dispatch`,{planVersion:p.planVersion});
  await waitFor(async()=>(await h.request(`/api/coordination/sessions/${s.id}`)).derivedStatus==='awaiting_acceptance');
  const state=await h.request(`/api/coordination/sessions/${s.id}`);
  assert(state.turns.some(t=>t.kind==='progress_requested'));
  const messages=(await h.request('/api/snapshot')).messages;
  assert.equal(messages.filter(m=>m.idempotency_key.startsWith('apix-status-request:')).length,1);
  assert(messages.some(m=>m.idempotency_key.endsWith(':idle-report')));
},{APIX_SUPERVISION_TICK_MS:'100',APIX_SUPERVISION_AFTER_MS:'300'}));
test('provider catalog and manager validation preserve old settings on every failure',async()=>harness(async h=>{
  assert.deepEqual((await h.request('/api/manager/providers')).providers,BUILTIN_PROVIDERS);
  const local={provider:'apix-custom',model:'qwen-test',baseUrl:'http://[::1]:11434/v1',apiType:'openai-completions',apiKeyEnv:'',contextWindow:null};
  await h.request('/api/manager/settings',local);
  const invalid=[
    [{baseUrl:'invalid-url'},/URL 格式无效/],
    [{baseUrl:'ftp://example.invalid'},/HTTP\/HTTPS/],
    [{baseUrl:'https://user:pass@example.invalid'},/认证信息/],
    [{baseUrl:'https://example.invalid/?key=x'},/查询参数/],
    [{baseUrl:'https://example.invalid/#x'},/锚点/],
    [{model:''},/模型 ID/],
    [{baseUrl:'https://example.invalid'},/API Key/],
    [{baseUrl:'http://localhost.example.invalid'},/API Key/],
    [{apiType:'invalid'},/API 类型/],
    [{apiKeyEnv:'lower_case'},/大写字母/],
    [{baseUrl:'http://localhost/'+ 'a'.repeat(1001)},/1000/],
    [{model:'-option'},/模型配置/],
    [{provider:'p'.repeat(101)},/模型配置/],
    [{model:'m'.repeat(201)},/模型配置/]
  ];
  for(const [changes,error] of invalid) {
    assert.match((await h.request('/api/manager/settings',{...local,...changes},400)).error,error);
    assert.deepEqual(await h.request('/api/manager/settings'),local);
  }
  const remote={...local,baseUrl:'https://example.invalid/v1',apiKeyEnv:'APIX_TEST_NOT_SET'};
  assert.deepEqual(await h.request('/api/manager/settings',remote),remote,'save validates the variable name, not its value');
  const old={provider:'old-pi-provider',model:'old-model',baseUrl:'',apiType:'openai-completions',apiKeyEnv:'',contextWindow:null};
  assert.deepEqual(await h.request('/api/manager/settings',old),old);
  await h.restart();assert.deepEqual(await h.request('/api/manager/settings'),old);
  assert.deepEqual(await h.request('/api/manager/settings',{}),{provider:'',model:'',baseUrl:'',apiType:'openai-completions',apiKeyEnv:'',contextWindow:null});
}));

test('local model discovery API is read-only, authenticated by environment and origin protected',async()=>harness(async h=>{
  let calls=0;
  const service=createHttpServer((req,res)=>{
    calls++;assert.equal(req.method,'GET');assert.equal(req.url,'/v1/models');assert.equal(req.headers.authorization,'Bearer fixture-local-secret');
    res.end(JSON.stringify({data:[{id:'actual-local-model',owned_by:'fixture'}]}));
  });
  await listenFixtureHttp(service);
  try{
    const baseUrl='http://127.0.0.1:'+service.address().port+'/v1';
    const saved=await h.request('/api/manager/settings',{provider:'legacy',model:'manual-model'});
    const input={baseUrl,apiKeyEnv:'APIX_TEST_LOCAL_MODEL_KEY'};
    assert.deepEqual(await h.request('/api/manager/models',input),{models:[{id:'actual-local-model',name:'actual-local-model'}]});
    assert.deepEqual(await h.request('/api/manager/settings'),saved);
    const rejected=await fetch(h.origin+'/api/manager/models',{method:'POST',headers:{'Content-Type':'application/json',Origin:'https://example.invalid'},body:JSON.stringify(input)});
    assert.equal(rejected.status,403);assert.equal(calls,1);
    assert.match((await h.request('/api/manager/models',{baseUrl:'https://example.invalid/v1',apiKeyEnv:'APIX_TEST_LOCAL_MODEL_KEY'},400)).error,/回环/);
    assert.equal(calls,1);assert.deepEqual(await h.request('/api/manager/settings'),saved);
  }finally{service.closeAllConnections();await new Promise(resolve=>service.close(resolve));}
},{APIX_TEST_LOCAL_MODEL_KEY:'fixture-local-secret'}));

test('delayed SSE exposes deltas before completion, preserves context and confirmed requirements',async()=>harness(async h=>{
  const {s:initial}=await setup(h);
  let s=initial;let preview='';let checkedPending=false;const events=[];
  for await(const event of streamFrames(await streamRequest(h,s,'fixture-long-reply'))) {
    events.push(event.type);
    if(event.type==='delta') {
      preview+=event.data.text;
      if(!checkedPending) {
        checkedPending=true;
        const pending=await h.request(`/api/coordination/sessions/${s.id}`);
        assert.equal(pending.busy,true);
        assert.equal(pending.turns.at(-1).role,'user');
        assert.match((await h.request(`/api/coordination/sessions/${s.id}/messages`,{revision:s.revision,content:'duplicate'},400)).error,/正在处理/);
      }
    }
    if(event.type==='complete')s=event.data;
  }
  assert(checkedPending);assert.equal(events[0],'start');assert.equal(events.at(-1),'complete');
  assert.equal(events.filter(type=>type==='complete').length,1);
  assert.equal(preview,s.turns.at(-1).content);assert(preview.length>1000);assert.equal(s.busy,false);
  for await(const event of streamFrames(await streamRequest(h,s,'fixture-context')))if(event.type==='complete')s=event.data;
  assert.match(s.turns.at(-1).content,/fixture-long-reply/);
  const plan=await h.request(`/api/coordination/sessions/${s.id}/confirm`,{revision:s.revision});
  const requirements=plan.requirements;
  for await(const event of streamFrames(await streamRequest(h,plan,'请解释当前进度')))if(event.type==='complete')s=event.data;
  assert.equal(s.turns.at(-1).content,'请检查这些需求，是否还有需要调整的约束？','natural reply must not be replaced with a canned summary');
  assert.deepEqual(s.requirements,requirements);assert.equal(s.plan_id,plan.plan_id);
  assert.equal((await h.request('/api/snapshot')).runs.length,0);
  await h.restart();assert.deepEqual((await h.request(`/api/coordination/sessions/${s.id}`)).turns,s.turns);
},{APIX_FIXTURE_STREAM:'1',APIX_FIXTURE_STREAM_DELAY_MS:'100'}));

test('SSE stale revisions, model fallback and client disconnect leave the session usable',async()=>harness(async h=>{
  const {s:initial}=await setup(h);let s=initial;
  const stale=[];
  for await(const event of streamFrames(await streamRequest(h,{...s,revision:s.revision-1},'stale')))stale.push(event);
  assert.deepEqual(stale.map(event=>event.type),['start','error']);
  assert.equal((await h.request(`/api/coordination/sessions/${s.id}`)).turns.length,s.turns.length);
  for await(const event of streamFrames(await streamRequest(h,s,'fixture-invalid-reply')))if(event.type==='complete')s=event.data;
  assert.equal(s.agent.mode,'rules');assert.match(s.agent.error,/不支持的行为/);assert.equal(s.busy,false);
  for await(const event of streamFrames(await streamRequest(h,s,'fixture-runtime-error')))if(event.type==='complete')s=event.data;
  assert.equal(s.agent.mode,'rules');assert.match(s.agent.error,/模型流返回错误|模型未返回/);assert.equal(s.busy,false);
  const frames=streamFrames(await streamRequest(h,s,'fixture-context'));
  for await(const event of frames)if(event.type==='delta')break;
  // Stop reading without reissuing the request; the backend still owns this turn.
  s=await waitFor(async()=>{const state=await h.request(`/api/coordination/sessions/${s.id}`);return !state.busy&&state;});
  assert.equal(s.turns.filter(turn=>turn.role==='user'&&turn.content==='fixture-context').length,1);
  assert.equal(s.turns.at(-1).role,'apix');
  const reader=(await streamRequest(h,s,'断开后继续')).body.getReader();await reader.cancel();
  s=await waitFor(async()=>{const state=await h.request(`/api/coordination/sessions/${s.id}`);return !state.busy&&state;});
  assert.equal(s.turns.filter(turn=>turn.role==='user'&&turn.content==='断开后继续').length,1);
},{APIX_FIXTURE_STREAM:'1',APIX_FIXTURE_STREAM_DELAY_MS:'60'}));

test('scheduler propagates launch failure through downstream dependencies',()=>{
  for(const code of [undefined,'WORKER_CREDENTIAL_CONFLICT']) {
  const db=new DatabaseSync(':memory:');
  try {
    db.exec("CREATE TABLE tasks(id TEXT PRIMARY KEY,status TEXT,plan_id TEXT,updated_at TEXT,result TEXT);CREATE TABLE task_dependencies(task_id TEXT,depends_on_id TEXT);CREATE TABLE plans(id TEXT,mode TEXT);CREATE TABLE meeting_items(id TEXT,task_id TEXT);CREATE TABLE approvals(task_id TEXT,status TEXT,action TEXT,created_at TEXT);INSERT INTO tasks(id,status) VALUES ('a','completed'),('b','queued'),('c','queued');INSERT INTO task_dependencies VALUES ('b','a'),('c','b');INSERT INTO approvals VALUES ('b','approved','start-agent-in-project','now');");
    const row=(q,...p)=>db.prepare(q).get(...p);const rows=(q,...p)=>db.prepare(q).all(...p);
    createTaskScheduler({db,row,rows,now:()=>new Date().toISOString(),launch:()=>{throw Object.assign(new Error('runtime gone'),{code});}}).scheduleDependents('a');
    assert.equal(row('SELECT status FROM tasks WHERE id=?','b').status,code?'blocked':'failed');
    assert.equal(row('SELECT status FROM tasks WHERE id=?','c').status,'blocked');
  } finally {db.close();}
  }
});

for(const providerRuntime of ['codex','claude'])test('provider center scopes worker credentials and tracks API channel without reporting subscription balance: '+providerRuntime,async()=>harness(async h=>{
  const {s,employeeId}=await setup(h,providerRuntime);
  const p=await h.request('/api/agent-providers',{name:'Scoped worker',version:0,model:'fixture-model',baseUrl:'https://worker.invalid/v1',apiType:providerRuntime==='codex'?'openai-responses':'anthropic-messages',apiKey:'fixture-provider-worker-key'});
  assert(!JSON.stringify(p).includes('fixture-provider-worker-key'));
  await h.request('/api/agent-providers/bind',{agentId:employeeId,providerId:p.id,providerVersion:p.version,version:0});
  const quota=await h.request(`/api/employees/${employeeId}/runtime-info`,{});assert.match(quota.source,/API 供应商/);assert.equal(quota.quota.state,'unknown');assert.deepEqual(quota.quota.windows,[]);
  const plan=await h.request(`/api/coordination/sessions/${s.id}/confirm`,{revision:s.revision});await h.request(`/api/coordination/sessions/${s.id}/dispatch`,{planVersion:plan.planVersion});
  const final=await waitFor(async()=>{const current=await h.request(`/api/coordination/sessions/${s.id}`);return current.tasks[0].status==='completed'&&current;});
  const report=JSON.parse(final.tasks[0].result);assert.equal(report.scopedKey,true);assert.equal(report.ambientKeyPresent,false);assert.equal(report.otherAgentKeyPresent,false);if(providerRuntime==='codex')assert(report.args.includes('model_provider="apix"'));else{assert(report.args.includes('--settings'));assert.equal(report.settingsKey,true);}assert(!report.args.some(a=>a.includes('fixture-provider-worker-key')));
  const snapshot=await h.request('/api/snapshot');assert(snapshot.events.some(e=>e.kind==='provider.selected'));assert(!JSON.stringify(snapshot).includes('fixture-provider-worker-key'));
  await h.request('/api/agent-providers/remove',{id:p.id,version:p.version},400);
  await h.restart();const restored=await h.request('/api/agent-providers');assert.equal(restored.agents.find(a=>a.id===employeeId).providerId,p.id);
},{APIX_CODEX_ENTRY:join(root,'test/fake-provider-worker.mjs'),APIX_CLAUDE_ENTRY:join(root,'test/fake-provider-worker.mjs'),OPENAI_API_KEY:'ambient-fixture-key',OPENAI_BASE_URL:'https://ambient.invalid',ANTHROPIC_AUTH_TOKEN:'other-fixture-key'}));

test('coordinator dependencies wait for acceptance and rejection blocks downstream work',async()=>harness(async h=>{
  const {s,employeeId}=await setup(h);
  let p=await h.request(`/api/coordination/sessions/${s.id}/confirm`,{revision:s.revision});
  p=await h.request(`/api/coordination/sessions/${s.id}/plan`,{revision:p.revision,planVersion:p.planVersion,steps:[
    {prompt:'检查并提交首个报告',employeeId,dependsOn:[]},
    {prompt:'核对前置交付',employeeId,dependsOn:[0]},
    {prompt:'最终汇总',employeeId,dependsOn:[1]},
  ]});
  await h.request(`/api/coordination/sessions/${s.id}/dispatch`,{planVersion:p.planVersion});
  const waiting=await waitFor(async()=>{const current=await h.request(`/api/coordination/sessions/${s.id}`);return current.tasks[0].status==='completed'&&current;});
  assert.equal(waiting.derivedStatus,'awaiting_acceptance');
  assert.deepEqual(waiting.tasks.map(task=>task.status),['completed','queued','queued']);
  assert.deepEqual(waiting.progress[1].waitingFor,[p.tasks[0].id]);
  assert.equal((await h.request('/api/snapshot')).runs.length,1);
  const pendingDelivery=await h.request(`/api/tasks/${p.tasks[1].id}/delivery`);
  const refused=await h.request(`/api/tasks/${p.tasks[1].id}/recovery`,{revision:waiting.revision,runId:null,fingerprint:pendingDelivery.recoveryFingerprint,reviewed:true,employeeId},400);
  assert.match(refused.error,/前置任务/);
  assert.deepEqual((await h.request(`/api/coordination/sessions/${s.id}`)).tasks.map(task=>task.status),['completed','queued','queued']);
  assert.equal((await h.request('/api/snapshot')).runs.length,1);
  await h.request(`/api/tasks/${p.tasks[0].id}/review`,{accepted:true});
  await waitFor(async()=>{const current=await h.request(`/api/coordination/sessions/${s.id}`);return current.tasks[1].status==='completed';});
  await h.request(`/api/tasks/${p.tasks[1].id}/review`,{accepted:false});
  const blocked=await h.request(`/api/coordination/sessions/${s.id}`);
  assert.deepEqual(blocked.tasks.map(task=>task.status),['accepted','needs_revision','blocked']);
  assert.equal(blocked.derivedStatus,'attention');
  assert.equal((await h.request('/api/snapshot')).runs.length,2);
}));

test('run credentials isolate concurrent employee inboxes, acknowledgements and idempotency',async()=>harness(async h=>{
  const worker=join(h.dir,'run-mailbox-worker.mjs');
  await writeFile(worker,`import {writeFileSync} from 'node:fs';let input='';process.stdin.on('data',c=>input+=c);process.stdin.on('end',()=>{writeFileSync(${JSON.stringify(h.dir)}+'/'+process.env.APIX_RUN_ID+'.json',JSON.stringify({token:process.env.APIX_AGENT_TOKEN}));setTimeout(()=>process.exit(0),60000);});`);
  await h.request('/api/adapters',{id:'run-worker',name:'Run worker',executable:process.execPath,args:[worker],format:'plain',mailbox:true});
  const {s,employeeId}=await setup(h,'run-worker');
  await h.request(`/api/projects/${s.project_id}/execution`,{version:0,projectLimit:4,employeeLimit:2,paused:false});
  let p=await h.request(`/api/coordination/sessions/${s.id}/confirm`,{revision:s.revision});
  p=await h.request(`/api/coordination/sessions/${s.id}/plan`,{revision:p.revision,planVersion:p.planVersion,steps:[{prompt:'检查 A',employeeId,dependsOn:[]},{prompt:'检查 B',employeeId,dependsOn:[]}]});
  try {
    await h.request(`/api/coordination/sessions/${s.id}/dispatch`,{planVersion:p.planVersion});
    const state=await waitFor(async()=>{const state=await h.request('/api/snapshot');return state.runs.length===2&&state;});
    const run0=state.runs.find(r=>r.task_id===p.tasks[0].id),run1=state.runs.find(r=>r.task_id===p.tasks[1].id);
    const headers=[];
    for(const run of [run0,run1]) {const fixture=await waitFor(async()=>{try{return JSON.parse(await readFile(join(h.dir,run.id+'.json'),'utf8'));}catch{return false;}});headers.push({Authorization:'Bearer '+fixture.token});}
    const message=await h.request('/api/messages',{projectId:s.project_id,taskId:p.tasks[0].id,from:'apix-director',to:employeeId,type:'event',idempotencyKey:'isolated-guidance',payload:{kind:'guidance',content:'A only'}});
    assert.equal(message.target_run_id,run0.id);
    assert.equal((await h.request('/api/agent/messages',undefined,200,headers[1])).length,0);
    assert.equal((await h.request('/api/agent/messages',undefined,200,headers[0]))[0].id,message.id);
    for(const action of ['ack','complete','nack'])await h.request(`/api/agent/messages/${message.id}/${action}`,{},400,headers[1]);
    await h.request('/api/agent/messages',{to:'apix-director',type:'response',replyTo:message.id,idempotencyKey:'wrong-reply',payload:'wrong'},400,headers[1]);
    await h.request(`/api/agent/messages/${message.id}/ack`,{},200,headers[0]);
    let detail=await h.request(`/api/coordination/sessions/${s.id}`);
    assert.equal(detail.instructions.find(m=>m.id===message.id).status,'processing');
    await h.request(`/api/agent/messages/${message.id}/complete`,{},200,headers[0]);
    detail=await h.request(`/api/coordination/sessions/${s.id}`);
    assert.equal(detail.instructions.find(m=>m.id===message.id).status,'completed');
    for(const header of headers)await h.request('/api/agent/messages',{to:'apix-director',type:'event',idempotencyKey:'checkpoint',payload:{kind:'checkpoint'}},200,header);
    const messages=(await h.request('/api/snapshot')).messages.filter(m=>m.idempotency_key.endsWith(':checkpoint'));
    assert.equal(messages.length,2); assert.notEqual(messages[0].source_run_id,messages[1].source_run_id);
    const peer=await h.request('/api/agent/messages',{to:employeeId,targetTaskId:p.tasks[1].id,type:'event',idempotencyKey:'peer',payload:{summary:'同计划交接'}},200,headers[0]);
    const team=await h.request('/api/agent/team',undefined,200,headers[0]);
    assert.equal(team.find(e=>e.id===employeeId).tasks.length,2);
    assert.equal(peer.target_run_id,run1.id);
    assert((await h.request('/api/agent/messages',undefined,200,headers[1])).some(m=>m.id===peer.id));
    assert(!(await h.request('/api/agent/messages',undefined,200,headers[0])).some(m=>m.id===peer.id));
    await h.request(`/api/runs/${run0.id}/stop`,{});
    await waitFor(async()=>(await h.request('/api/snapshot')).runs.find(r=>r.id===run0.id).status==='cancelled');
    await h.request('/api/agent/messages',undefined,400,headers[0]);
  } finally {
    for(const run of (await h.request('/api/snapshot')).runs.filter(r=>['running','starting'].includes(r.status)))await h.request(`/api/runs/${run.id}/stop`,{});
  }
}));

test('shared manager authentication blocks before creating a run or workspace and records a clear diagnostic',async()=>harness(async h=>{
  await h.request('/api/manager/settings',{baseUrl:h.model.baseUrl,model:'fixture',apiKeyEnv:'OPENAI_API_KEY'});
  const {s,employeeId}=await setup(h,'codex');
  let p=await h.request(`/api/coordination/sessions/${s.id}/confirm`,{revision:s.revision});
  p=await h.request(`/api/coordination/sessions/${s.id}/plan`,{revision:p.revision,planVersion:p.planVersion,steps:[{prompt:'must not launch with shared credentials',employeeId,dependsOn:[]}]});
  const result=await h.request(`/api/coordination/sessions/${s.id}/dispatch`,{planVersion:p.planVersion});
  assert.equal(result.tasks[0].status,'blocked');assert.match(result.tasks[0].result,/凭据共用/);
  assert.equal((await h.request('/api/snapshot')).runs.length,0);
  assert(!result.tasks[0].workspace_path);
},{OPENAI_API_KEY:'fixture-shared-manager-key'}));

test('spawned employees receive fresh mailbox identity and independent credentials without manager secrets',async()=>harness(async h=>{
  const worker=join(h.dir,'environment-worker.mjs');
  await writeFile(worker,`process.stdin.resume();process.stdin.on('end',()=>{const keys=['APIX_ALI_API_KEY','ali_api_key','APIX_DATA_DIR','APIX_PI_ENTRY','APIX_CODEX_ENTRY','APIX_AGENT_TOKEN','APIX_PROJECT_ID','APIX_TASK_ID','APIX_RUN_ID','APIX_MAILBOX_URL','APIX_WORKER_FIXTURE_KEY'];process.stdout.write(JSON.stringify(Object.fromEntries(keys.map(k=>[k,!!process.env[k]]))));});`);
  await h.request('/api/adapters',{id:'environment-worker',name:'Environment worker',executable:process.execPath,args:[worker],format:'plain'});
  const {s,employeeId}=await setup(h,'environment-worker');
  let p=await h.request(`/api/coordination/sessions/${s.id}/confirm`,{revision:s.revision});
  p=await h.request(`/api/coordination/sessions/${s.id}/plan`,{revision:p.revision,planVersion:p.planVersion,steps:[{prompt:'inspect own environment presence only',employeeId,dependsOn:[]}]});
  await h.request(`/api/coordination/sessions/${s.id}/dispatch`,{planVersion:p.planVersion});
  const task=await waitFor(async()=>{const t=(await h.request(`/api/coordination/sessions/${s.id}`)).tasks[0];return t.status==='completed'?t:null;});
  const env=JSON.parse(task.result);
  for(const key of ['APIX_ALI_API_KEY','ali_api_key','APIX_DATA_DIR','APIX_PI_ENTRY','APIX_CODEX_ENTRY'])assert.equal(env[key],false,key);
  for(const key of ['APIX_AGENT_TOKEN','APIX_PROJECT_ID','APIX_TASK_ID','APIX_RUN_ID','APIX_MAILBOX_URL','APIX_WORKER_FIXTURE_KEY'])assert.equal(env[key],true,key);
},{APIX_ALI_API_KEY:'fixture-manager-key',ali_api_key:'fixture-manager-key',APIX_WORKER_FIXTURE_KEY:'fixture-worker-key'}));

test('accepted code including new files reaches chained workers from frozen Git deliveries',async()=>harness(async h=>{
  const worker=join(h.dir,'code-worker.mjs');
  await writeFile(worker,`import {writeFileSync,readFileSync} from 'node:fs';import {execFileSync} from 'node:child_process';let prompt='';process.stdin.on('data',c=>prompt+=c);process.stdin.on('end',()=>{if(prompt.startsWith('produce')){writeFileSync('shared.txt','accepted input');execFileSync('git',['-c','core.autocrlf=false','add','--','shared.txt']);writeFileSync('unstaged.txt','new untracked input');process.stdout.write('produced');}else if(prompt.startsWith('consume')){const value=readFileSync('shared.txt','utf8');writeFileSync('report.txt',value);process.stdout.write('consumed '+value);}else{process.stdout.write(readFileSync('shared.txt','utf8')+' / '+readFileSync('report.txt','utf8'));}});`);
  await h.request('/api/adapters',{id:'code-worker',name:'Code worker',executable:process.execPath,args:[worker],format:'plain'});
  const {s,employeeId}=await setup(h,'code-worker');
  const recipient=(await h.request('/api/employees',{name:'前置交付接收者',runtime:'code-worker',role:'核验'})).id;
  let p=await h.request(`/api/coordination/sessions/${s.id}/confirm`,{revision:s.revision});
  p=await h.request(`/api/coordination/sessions/${s.id}/plan`,{revision:p.revision,planVersion:p.planVersion,steps:[{prompt:'produce input',employeeId,dependsOn:[]},{prompt:'consume input',employeeId:recipient,dependsOn:[0]},{prompt:'verify chained inputs',employeeId,dependsOn:[1]}]});
  await h.request(`/api/coordination/sessions/${s.id}/dispatch`,{planVersion:p.planVersion});
  await waitFor(async()=>(await h.request(`/api/coordination/sessions/${s.id}`)).tasks[0].status==='completed');
  const initial=await h.request(`/api/tasks/${p.tasks[0].id}/delivery`);
  assert.deepEqual(initial.inspection.files,['shared.txt','unstaged.txt']); assert.match(initial.inspection.preview,/accepted input/);
  const source=(await h.request('/api/snapshot')).tasks.find(t=>t.id===p.tasks[0].id);
  await writeFile(join(source.workspace_path,'shared.txt'),'accepted input changed');
  await h.request(`/api/tasks/${p.tasks[0].id}/review`,{accepted:true,fingerprint:initial.inspection.fingerprint},400);
  await writeFile(join(source.workspace_path,'shared.txt'),'accepted input');
  const inspected=await h.request(`/api/tasks/${p.tasks[0].id}/delivery`);
  await h.request(`/api/tasks/${p.tasks[0].id}/review`,{accepted:true,fingerprint:inspected.inspection.fingerprint});
  const refs=execFileSync('git',['-c','core.autocrlf=false','for-each-ref','--format=%(refname)','refs/apix/deliveries/'],{cwd:h.project,encoding:'utf8'}).trim().split(/\r?\n/);
  assert.equal(refs.length,1);assert.match(refs[0],/^refs\/apix\/deliveries\/[a-f0-9]{32}$/);
  const frozen=(await h.request('/api/snapshot')).tasks.find(t=>t.id===p.tasks[0].id);
  assert.equal(execFileSync('git',['-c','core.autocrlf=false','rev-parse',refs[0]],{cwd:h.project,encoding:'utf8'}).trim(),frozen.delivery_commit);
  await writeFile(join(source.workspace_path,'shared.txt'),'unreviewed mutation');
  await waitFor(async()=>(await h.request(`/api/coordination/sessions/${s.id}`)).tasks[1].status==='completed');
  let state=await h.request(`/api/coordination/sessions/${s.id}`);
  assert.match(state.tasks[1].result,/consumed accepted input/);
  assert(!state.tasks[1].result.includes('unreviewed mutation'));
  const activity=await h.request(`/api/coordination/sessions/${s.id}/activity`);
  assert.equal(activity.planId,state.plan_id);
  assert(activity.events.some(event=>event.kind==='dispatch'&&event.to===recipient));
  assert(activity.events.some(event=>event.kind==='delivery'&&event.from===employeeId&&event.to===recipient&&event.preview.includes(frozen.delivery_commit.slice(0,8))&&event.preview.includes('shared.txt')));
  await h.request(`/api/tasks/${p.tasks[1].id}/review`,{accepted:true});
  await waitFor(async()=>(await h.request(`/api/coordination/sessions/${s.id}`)).tasks[2].status==='completed');
  state=await h.request(`/api/coordination/sessions/${s.id}`);
  assert.equal(state.tasks[2].result,'accepted input / accepted input');
  assert.equal(state.handoffs.find(item=>item.task_id===p.tasks[2].id).report.sources.length,2);
  await h.request(`/api/tasks/${p.tasks[2].id}/review`,{accepted:true});
  const integration=await h.request('/api/integrations',{planId:state.plan_id});
  assert.equal(integration.status,'ready'); assert.deepEqual(integration.report.changedFiles.sort(),['report.txt','shared.txt','unstaged.txt']);
  await writeFile(join(integration.workspacePath,'shared.txt'),'integration changed after review');
  await h.request(`/api/integrations/${integration.id}/apply`,{},400);
  await assert.rejects(readFile(join(h.project,'shared.txt'),'utf8'),{code:'ENOENT'});
}));

test('conflicting accepted inputs block the consumer before process launch and preserve evidence',async()=>harness(async h=>{
  const worker=join(h.dir,'conflict-worker.mjs');
  await writeFile(worker,`import {writeFileSync} from 'node:fs';let prompt='';process.stdin.on('data',c=>prompt+=c);process.stdin.on('end',()=>{writeFileSync('collision.txt',prompt.startsWith('left')?'left':'right');process.stdout.write('produced conflict fixture');});`);
  await h.request('/api/adapters',{id:'conflict-worker',name:'Conflict worker',executable:process.execPath,args:[worker],format:'plain'});
  const {s,employeeId}=await setup(h,'conflict-worker');
  let p=await h.request(`/api/coordination/sessions/${s.id}/confirm`,{revision:s.revision});
  p=await h.request(`/api/coordination/sessions/${s.id}/plan`,{revision:p.revision,planVersion:p.planVersion,steps:[{prompt:'left input',employeeId,dependsOn:[]},{prompt:'right input',employeeId,dependsOn:[]},{prompt:'consumer',employeeId,dependsOn:[0,1]}]});
  await h.request(`/api/coordination/sessions/${s.id}/dispatch`,{planVersion:p.planVersion});
  await waitFor(async()=>(await h.request(`/api/coordination/sessions/${s.id}`)).tasks.slice(0,2).every(t=>t.status==='completed'));
  for(const task of p.tasks.slice(0,2))await h.request(`/api/tasks/${task.id}/review`,{accepted:true});
  const state=await h.request(`/api/coordination/sessions/${s.id}`);
  assert.equal(state.tasks[2].status,'blocked'); assert.equal(state.derivedStatus,'attention');
  const run=(await h.request('/api/snapshot')).runs.find(r=>r.task_id===p.tasks[2].id);
  assert.equal(run.pid,null); assert.equal(run.status,'blocked'); assert(run.ended_at);
  const inspection=await h.request(`/api/tasks/${p.tasks[2].id}/delivery`);
  assert.equal(inspection.handoff.status,'conflict'); assert.deepEqual(inspection.inspection.conflicts,['collision.txt']);
  await assert.rejects(readFile(join(h.project,'collision.txt'),'utf8'),{code:'ENOENT'});
  const blocked=(await h.request('/api/snapshot')).tasks.find(t=>t.id===p.tasks[2].id);
  await writeFile(join(blocked.workspace_path,'collision.txt'),'user resolved');
  execFileSync('git',['-c','core.autocrlf=false','add','--','collision.txt'],{cwd:blocked.workspace_path});
  const reviewed=await h.request(`/api/tasks/${blocked.id}/delivery`);
  await h.request(`/api/tasks/${blocked.id}/recovery`,{revision:s.revision,runId:reviewed.latestRun.id,fingerprint:reviewed.recoveryFingerprint,reviewed:true});
  await waitFor(async()=>(await h.request(`/api/coordination/sessions/${s.id}`)).tasks[2].status==='completed');
  const resolved=await h.request(`/api/tasks/${blocked.id}/delivery`);
  assert.equal(resolved.handoff.status,'ready'); assert.equal(resolved.handoff.report.resolution,'用户检查并批准当前解决结果');
}));

test('project pause and concurrency queue approved work and release slots without duplicate launches',async()=>harness(async h=>{
  const release=join(h.dir,'release');const worker=join(h.dir,'limited-worker.mjs');
  await writeFile(worker,`import {existsSync} from 'node:fs';process.stdin.resume();process.stdin.on('end',()=>{const timer=setInterval(()=>{if(existsSync(${JSON.stringify(release)})){clearInterval(timer);process.stdout.write('limited worker finished',()=>process.exit(0));}},50);setTimeout(()=>process.exit(1),30000).unref();});`);
  await h.request('/api/adapters',{id:'limited-worker',name:'Limited worker',executable:process.execPath,args:[worker],format:'plain'});
  const {s,employeeId}=await setup(h,'limited-worker');
  await h.request(`/api/projects/${s.project_id}/execution`,{version:0,projectLimit:1,employeeLimit:2,paused:true});
  let p=await h.request(`/api/coordination/sessions/${s.id}/confirm`,{revision:s.revision});
  p=await h.request(`/api/coordination/sessions/${s.id}/plan`,{revision:p.revision,planVersion:p.planVersion,steps:[0,1,2].map(i=>({prompt:'independent '+i,employeeId,dependsOn:[]}))});
  try {
    p=await h.request(`/api/coordination/sessions/${s.id}/dispatch`,{planVersion:p.planVersion});
    assert(p.tasks.every(t=>t.status==='queued'&&t.queue_reason.includes('项目已暂停')));
    assert.equal((await h.request('/api/snapshot')).runs.length,0);
    await h.request(`/api/projects/${s.project_id}/execution`,{version:0,paused:false},400);
    await h.request(`/api/projects/${s.project_id}/execution`,{version:1,paused:false});
    const running=await h.request(`/api/coordination/sessions/${s.id}`);
    assert.deepEqual(running.tasks.map(t=>t.status),['running','queued','queued']);
    assert(running.tasks[1].queue_reason.includes('项目并发已满'));
    await writeFile(release,'go');
    await waitFor(async()=>(await h.request(`/api/coordination/sessions/${s.id}`)).tasks.every(t=>t.status==='completed'));
    const state=await h.request('/api/snapshot');assert.equal(state.runs.length,3);
    let active=0,peak=0;
    for(const event of state.messageEvents.filter(e=>e.event_type==='agent.status').reverse()) {if(event.payload.status==='running'){active++;peak=Math.max(peak,active);}if(['completed','failed','cancelled'].includes(event.payload.status))active--;}
    assert.equal(peak,1);
  } finally {await writeFile(release,'go');for(const run of (await h.request('/api/snapshot')).runs.filter(r=>r.status==='running'))await h.request(`/api/runs/${run.id}/stop`,{});}
}));

test('quota failure pauses its runtime, preserves partial work and supports reviewed reassignment',async()=>harness(async h=>{
  const worker=join(h.dir,'quota-worker.mjs');
  await writeFile(worker,`import {writeFileSync,existsSync,readFileSync} from 'node:fs';let prompt='';process.stdin.on('data',c=>prompt+=c);process.stdin.on('end',()=>{if(process.argv[2]==='bad'&&prompt.startsWith('quota')){writeFileSync('partial.txt','preserved partial');process.stderr.write('insufficient_quota',()=>process.exit(1));}else{process.stdout.write(existsSync('partial.txt')?readFileSync('partial.txt','utf8'):'healthy worker');}});`);
  for(const [id,mode] of [['quota-worker','bad'],['healthy-worker','good']])await h.request('/api/adapters',{id,name:id,executable:process.execPath,args:[worker,mode],format:'plain'});
  const {s,employeeId}=await setup(h,'quota-worker');
  const alternate=(await h.request('/api/employees',{name:'alternate',runtime:'healthy-worker',role:'开发与验证'})).id;
  let p=await h.request(`/api/coordination/sessions/${s.id}/confirm`,{revision:s.revision});
  p=await h.request(`/api/coordination/sessions/${s.id}/plan`,{revision:p.revision,planVersion:p.planVersion,steps:[{prompt:'quota first',employeeId,dependsOn:[]},{prompt:'healthy second',employeeId,dependsOn:[]}]});
  await h.request(`/api/coordination/sessions/${s.id}/dispatch`,{planVersion:p.planVersion});
  await waitFor(async()=>(await h.request(`/api/coordination/sessions/${s.id}`)).tasks[0].status==='failed');
  const paused=await h.request(`/api/projects/${s.project_id}/execution`);
  assert.equal(paused.runtimePauses[0].runtime,'quota-worker');
  let state=await h.request(`/api/coordination/sessions/${s.id}`);
  assert.equal(state.tasks[1].status,'queued'); assert.match(state.tasks[1].queue_reason,/已暂停/);
  assert.equal((await h.request('/api/snapshot')).runs.length,1);
  const inspected=await h.request(`/api/tasks/${state.tasks[0].id}/delivery`);
  assert.equal(inspected.workspacePath,state.tasks[0].workspace_path);
  const retry={revision:s.revision,employeeId:alternate,runId:inspected.latestRun.id,fingerprint:inspected.recoveryFingerprint,reviewed:true};
  await h.request(`/api/tasks/${state.tasks[0].id}/recovery`,{...retry,reviewed:false},400);
  await h.request(`/api/tasks/${state.tasks[0].id}/recovery`,retry);
  await waitFor(async()=>(await h.request(`/api/coordination/sessions/${s.id}`)).tasks[0].status==='completed');
  state=await h.request(`/api/coordination/sessions/${s.id}`);
  assert.equal(state.tasks[0].employee_id,alternate); assert.equal(state.tasks[0].result,'preserved partial');
  assert.equal(state.tasks[1].status,'queued');
  await h.request(`/api/projects/${s.project_id}/execution/runtime`,{version:paused.version,runtime:'quota-worker',paused:false});
  await waitFor(async()=>(await h.request(`/api/coordination/sessions/${s.id}`)).tasks[1].status==='completed');
  const runs=(await h.request('/api/snapshot')).runs;
  assert.equal(runs.length,3); assert.equal(runs.filter(r=>r.task_id===state.tasks[0].id).length,2);
}));

test('restart recovery requires explicit stop confirmation and a fresh workspace fingerprint',async()=>harness(async h=>{
  const worker=join(h.dir,'restart-worker.mjs');
  await writeFile(worker,`import {existsSync,writeFileSync,readFileSync} from 'node:fs';process.stdin.resume();process.stdin.on('end',()=>{if(!existsSync('partial.txt')){writeFileSync('partial.txt','before restart');setTimeout(()=>process.exit(0),8000);}else{process.stdout.write('recovered '+readFileSync('partial.txt','utf8'));}});`);
  await h.request('/api/adapters',{id:'restart-worker',name:'Restart worker',executable:process.execPath,args:[worker],format:'plain'});
  const {s}=await setup(h,'restart-worker');const p=await h.request(`/api/coordination/sessions/${s.id}/confirm`,{revision:s.revision});
  await h.request(`/api/coordination/sessions/${s.id}/dispatch`,{planVersion:p.planVersion});
  const first=await waitFor(async()=>{const state=await h.request('/api/snapshot');const task=state.tasks.find(t=>t.id===p.tasks[0].id);try{await readFile(join(task.workspace_path,'partial.txt'));return task;}catch{return false;}});
  await h.restart();
  assert.equal((await h.request(`/api/coordination/sessions/${s.id}`)).tasks[0].status,'unknown');
  let inspected=await h.request(`/api/tasks/${first.id}/delivery`);
  const retry={revision:s.revision,runId:inspected.latestRun.id,fingerprint:inspected.recoveryFingerprint,reviewed:true};
  await h.request(`/api/tasks/${first.id}/recovery`,retry,400);
  await waitFor(async()=>{const d=await h.request(`/api/tasks/${first.id}/delivery`);return d.processMayExist!==true;});
  await writeFile(join(first.workspace_path,'partial.txt'),'checked after restart');
  await h.request(`/api/tasks/${first.id}/recovery`,{...retry,confirmedStopped:true},400);
  inspected=await h.request(`/api/tasks/${first.id}/delivery`);
  await h.request(`/api/tasks/${first.id}/recovery`,{...retry,fingerprint:inspected.recoveryFingerprint,confirmedStopped:true});
  await waitFor(async()=>(await h.request(`/api/coordination/sessions/${s.id}`)).tasks[0].status==='completed');
  const state=await h.request('/api/snapshot');
  assert.equal(state.tasks.find(t=>t.id===first.id).result,'recovered checked after restart');
  assert.equal(state.runs.length,2);assert(state.runs.some(r=>r.status_source==='user-recovery-confirmed'));
}));

test('coordinator reads canonical confirmed memory and never revives legacy or foreign references',async()=>harness(async h=>{
  const projectId=(await h.request('/api/projects',{name:'memory project',path:h.project})).id;
  await h.request('/api/memories',{projectId,scope:'project',category:'project',title:'测试记忆',content:'canonical-memory-evidence'});
  const database=new DatabaseSync(join(h.dir,'data','apix.sqlite'));
  try{database.prepare("INSERT INTO memories(id,project_id,scope,category,title,content,source,created_at,updated_at) VALUES('stale-legacy',?,'project','project','obsolete','legacy-should-never-return','user','now','now')").run(projectId);}finally{database.close();}
  let s=await h.request('/api/coordination/sessions',{projectId,goal:'讨论测试记忆'});
  s=await h.request(`/api/coordination/sessions/${s.id}/messages`,{revision:s.revision,content:'这个项目的测试记忆是什么？'});
  const prompts=JSON.stringify(h.model.calls);assert(prompts.includes('canonical-memory-evidence'));assert(!prompts.includes('legacy-should-never-return'));
  const state=await h.request('/api/projects/'+projectId+'/memory-state');assert(state.usage.some(u=>u.agent==='coordinator'&&u.session_id===s.id));
  const before=h.model.calls.length;await h.request('/api/projects/'+projectId+'/memory-settings',{version:0,enabled:false});
  await h.request(`/api/coordination/sessions/${s.id}/messages`,{revision:s.revision,content:'这个项目的测试记忆是什么？'});assert(!JSON.stringify(h.model.calls.slice(before)).includes('canonical-memory-evidence'));
}));


test('silent owned Agent is probed then stopped once without replaying uncertain side effects',async()=>harness(async h=>{
 const worker=join(h.dir,'unresponsive-worker.mjs');await writeFile(worker,"process.stdin.resume();setInterval(()=>{},1000);");
 await h.request('/api/adapters',{id:'unresponsive-worker',name:'失联夹具',executable:process.execPath,args:[worker],format:'plain'});
 const {s}=await setup(h,'unresponsive-worker');const plan=await h.request(`/api/coordination/sessions/${s.id}/confirm`,{revision:s.revision});await h.request(`/api/coordination/sessions/${s.id}/dispatch`,{planVersion:plan.planVersion});
 const stopped=await waitFor(async()=>{const x=await h.request(`/api/coordination/sessions/${s.id}`);return x.tasks[0].status==='unknown'&&x;});
 assert.match(stopped.tasks[0].result,/副作用待核对/);await delay(500);const snapshot=await h.request('/api/snapshot');assert.equal(snapshot.runs.filter(r=>r.task_id===stopped.tasks[0].id).length,1);
 const timeline=await h.request(`/api/coordination/sessions/${s.id}/timeline`);assert.equal(timeline.events.filter(e=>e.kind==='agent.unresponsive').length,1);assert(timeline.events.some(e=>e.kind==='agent.probe'));
},{APIX_SUPERVISION_TICK_MS:'100',APIX_AGENT_PROBE_MS:'200',APIX_AGENT_SILENCE_MS:'800'}));


test('authenticated mailbox activity keeps a silent but responsive Agent healthy',async()=>harness(async h=>{
 const worker=join(h.dir,'mailbox-alive-worker.mjs');await writeFile(worker,`process.stdin.resume();const timer=setInterval(async()=>{try{await fetch(process.env.APIX_MAILBOX_URL+'/messages',{headers:{Authorization:'Bearer '+process.env.APIX_AGENT_TOKEN}});}catch{}},60);setTimeout(()=>{clearInterval(timer);console.log('mailbox heartbeat completed');process.exit(0);},2200);`);
 await h.request('/api/adapters',{id:'mailbox-alive',name:'心跳夹具',executable:process.execPath,args:[worker],format:'plain'});const {s}=await setup(h,'mailbox-alive');const p=await h.request(`/api/coordination/sessions/${s.id}/confirm`,{revision:s.revision});await h.request(`/api/coordination/sessions/${s.id}/dispatch`,{planVersion:p.planVersion});
 const done=await waitFor(async()=>{const x=await h.request(`/api/coordination/sessions/${s.id}`);return x.tasks[0].status==='completed'&&x;});assert.match(done.tasks[0].result,/heartbeat completed/);const timeline=await h.request(`/api/coordination/sessions/${s.id}/timeline`);assert(!timeline.events.some(e=>e.kind==='agent.unresponsive'));assert(timeline.events.some(e=>e.kind==='agent.probe'));
// 静默窗口 1500ms:worker 冷启动(node 进程 + 首轮 fetch)在同文件长上下文/慢环境下可能超过原 800ms,导致本用例
// 间歇性被误判 unresponsive(2026-10-24 报告 R1 与 2026-10-25 两次复现,对照实验证明与被测代码无关)。
// worker 心跳总时长 2200ms,窗口仍显著小于它;unresponsive 路径由上一个用例继续用 800ms 验证。
},{APIX_SUPERVISION_TICK_MS:'100',APIX_AGENT_PROBE_MS:'200',APIX_AGENT_SILENCE_MS:'1500'}));
