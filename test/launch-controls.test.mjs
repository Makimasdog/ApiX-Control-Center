import {test} from 'node:test';
import assert from 'node:assert/strict';
import {resolve} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {fetch} from './local-fetch.mjs';
import {startDeliveryFixture} from './delivery-fixture.mjs';

import {DatabaseSync} from 'node:sqlite';
import {seedRelay} from './task-relay-fixture.mjs';

const runtimeEntries={APIX_PI_ENTRY:resolve('test/fake-direct-pi.mjs'),APIX_OMP_ENTRY:resolve('test/fake-acp-agent.mjs')};
async function until(read,check) {
  const deadline=Date.now()+25000;
  let value;
  do {value=await read(); if(check(value))return value;await delay(120);} while(Date.now()<deadline);
  assert.fail(`未到达预期状态 ${JSON.stringify(value).slice(0,320)}`);
}

test('全局急停打断等待本地替身回复的主助手，禁止继续',async t=>{
  const pending=Promise.withResolvers();
  let started=false;
  const app=await startDeliveryFixture({runtimeEntries,startupMs:90000,requestMs:30000,decide:async()=>{
    started=true;
    await pending.promise;
    return {action:'finish',outcome:'completed',message:'迟到结果'};
  }});
  t.after(async()=>{pending.resolve();await app.close();});
  const session=await app.request('/api/assistant/sessions',{projectId:app.projectId});
  const path='/api/assistant/sessions/'+session.id;
  const channel=path+'/channel-messages';
  const plain={content:'请检查项目中加法函数的行为',format:'plain',requestId:crypto.randomUUID()};
  const body={...plain,taskLimits:{files:'read',network:true,commands:false}};
  const preview=await app.request('/api/execution-control/preview',{path:channel,body});
  assert.deepEqual(preview.targets[0].taskLimits,body.taskLimits);
  const send=(payload,fingerprint=preview.fingerprint)=>fetch(app.origin+channel,{method:'POST',headers:{'Content-Type':'application/json','X-ApiX-Launch':fingerprint},body:JSON.stringify(payload)});
  const offline={...body,requestId:crypto.randomUUID(),taskLimits:{...body.taskLimits,network:false}};
  const denied=await app.request('/api/execution-control/preview',{path:channel,body:offline});
  assert.equal((await send(offline,denied.fingerprint)).status,403);
  assert.equal(started,false);
  assert.equal((await send(plain)).status,409);
  assert.equal((await send({...body,taskLimits:{...body.taskLimits,commands:true}})).status,409);
  assert.equal((await send(body)).status,200);
  await until(()=>started,Boolean);
  await app.request('/api/execution-control/stop',{});
  pending.resolve();
  const stopped=await until(()=>app.request(path),s=>!s.busy);
  assert.equal(stopped.status,'stopped');
  const summary=await app.request('/api/execution-control/status');
  assert.equal(summary.sessionsStopped,1);
  assert.equal(summary.exited,0);
  await app.request(path+'/resume',{version:stopped.version},400);
});

test('所有者确认目标，急停取消队列并等待真实退出，恢复不重放',async t=>{
  const app=await startDeliveryFixture({runtimeEntries,startupMs:90000,requestMs:30000});
  t.after(()=>app.close());
  const {request,projectId,origin}=app;
  const api='/api/execution-control/';
  const path='/api/agent-sessions/turns';
  const agentId='runtime:pi';
  const body={projectId,agentId,prompt:'chat-hold 离线任务'};
  const dc=`/api/projects/${projectId}/direct-chat/`;
  const post=(url,input,fingerprint)=>fetch(origin+url,{method:'POST',headers:{'Content-Type':'application/json',...(fingerprint?{'X-ApiX-Launch':fingerprint}:{})},body:JSON.stringify(input)});
  assert.equal((await globalThis.fetch(origin+api+'stop',{method:'POST',headers:{'Content-Type':'application/json'},body:'{}'})).ok,false);
  await request(`/api/projects/${projectId}/execution`,{version:0,projectLimit:2,employeeLimit:2,paused:false});
  const preview=()=>request(api+'preview',{path,body});
  const initial=await preview();
  assert.equal(initial.targets[0].authorized,true);
  const base=`/api/projects/${projectId}`;
  const access=(await request(base+'/workflow')).executors.find(e=>e.id===agentId);
  const executor={id:agentId,identity:access.identity,version:access.version};
  await request(base+'/executors',{...executor,authorized:false});
  assert.equal((await preview()).targets[0].authorized,false);
  await request(base+'/executors',{...executor,authorized:true,version:access.version+1});
  assert.equal((await post(path,body,initial.fingerprint)).status,409);
  const before=await preview();
  assert.equal(before.targets[0].agent,agentId);
  assert.match(before.targets[0].cost,/未知/);
  await request('/api/permissions',{projectId,subject:agentId,mode:'ask_approval',version:0});
  assert.equal((await post(path,body,before.fingerprint)).status,409);
  const pending=await request(path,body);
  await request('/api/permissions',{projectId,subject:agentId,mode:'full_access',version:1});
  const {fingerprint}=await preview();
  assert.equal((await post(path,{...body,taskLimits:{files:'none',network:false,commands:false}},fingerprint)).status,409);
  const run=await post(path,body,fingerprint);
  assert.equal(run.status,200);
  const task=await run.json();
  const details=id=>request(`/api/tasks/${id}/details`);
  await until(()=>details(task.taskId),d=>d.runs.some(r=>r.status==='running'));
  const chat=await request(dc+'messages',{agentId,content:'chat-hold 直聊'});
  const thread=()=>request(dc+'threads/'+chat.threadId);
  await until(thread,d=>d.turns[0].status==='running');
  await request(`/api/projects/${projectId}/execution`,{version:1,projectLimit:2,employeeLimit:2,paused:true});
  const waiting=await request(path,body);
  const later=await request(dc+'messages',{threadId:chat.threadId,agentId,content:'下一轮'});
  assert.equal((await details(waiting.taskId)).task.status,'queued');
  const stopped=await request(api+'stop',{});
  assert.equal(stopped.paused,1);
  assert.equal(stopped.cancelled,2);
  assert.equal(stopped.requested+stopped.exited,2);
  assert.equal((await details(waiting.taskId)).task.status,'cancelled');
  assert.equal((await thread()).turns.find(x=>x.id===later.turnId).status,'cancelled');
  for(const [url,input] of [[path,body],[dc+'messages',{agentId,content:'不应开始'}],['/api/approvals/'+pending.approvalId,{approved:true}],[api+'resume',{revision:0}]])assert.equal((await post(url,input)).ok,false,url);
  assert.equal((await details(pending.taskId)).task.status,'awaiting_approval');
  const final=await until(()=>request(api+'status'),s=>s.requested===0);
  assert.equal(final.exited,2);
  assert.equal(final.unknown,0);
  await app.restart();
  assert.equal((await request(api+'status')).paused,1);
  await request(api+'resume',{revision:stopped.revision});
  assert.equal((await post(path,body,fingerprint)).status,409);
  assert.equal((await details(waiting.taskId)).runs.length,0);
  const employeeId=await seedRelay(app);
  const relay=await request(api+'preview',{path:'/api/tasks/relay-source/recovery-action',body:{employeeId,action:'relay'}});
  assert.equal(relay.targets[0].agent,employeeId);
  const db=new DatabaseSync(resolve(app.dir,'data','apix.sqlite'));
  try {
    const stamp=new Date().toISOString();
    db.prepare("INSERT INTO plans(id,project_id,goal,status,created_at,updated_at,mode) VALUES ('p',?,'离线计划','planned',?,?,'coordinator')").run(projectId,stamp,stamp);
    db.prepare("INSERT INTO coordination_sessions(id,project_id,title,status,requirements_json,revision,created_at,updated_at,plan_id) VALUES ('plan',?,'预览','plan_review','{}',1,?,?,'p')").run(projectId,stamp,stamp);
    db.prepare("UPDATE tasks SET plan_id='p' WHERE id='relay-source'").run();
    const plan=await request(api+'preview',{path:'/api/coordination/sessions/plan/dispatch',body:{planVersion:1}});
    assert.equal(plan.targets[0].cwd,resolve(app.dir,'data','workspaces','relay-source'));
    assert.notEqual(plan.targets[0].agent,employeeId);
    db.prepare("UPDATE runs SET status='unknown',status_source='recovery',pid=? WHERE id='relay-run'").run(process.pid);
  } finally {db.close();}
  const orphan=await request(api+'stop',{});
  assert.equal(orphan.unknown,1);
  assert.equal(orphan.exited,0);
  assert.equal(orphan.requested,0);
  for (const [url,input] of [[`/api/projects/${projectId}/arenas/draft/authorize`,{confirmed:true}],['/api/coordination/sessions/plan/dispatch',{}],['/api/tasks/relay-source/recovery-action',{employeeId,action:'relay'}],[dc+'turns/'+later.turnId+'/retry',{}],['/api/assistant/sessions/absent/messages',{}]]) {
    const denial=await post(url,input);
    assert.match((await denial.json()).error,/全局紧急停止/,url);
  }
});
