import test from 'node:test';
import assert from 'node:assert/strict';
import {setTimeout as delay} from 'node:timers/promises';
import {DatabaseSync} from 'node:sqlite';
import {join} from 'node:path';
import {fixture,startTeamServer,scope} from './team-autonomy-fixture.mjs';
import {fetch} from './local-fetch.mjs';
import {deliveryReport} from '../dist/src/coordination/team/delivery-report.js';

test('急停同步撤销两套退避和旧队列，解除不重放',async t=>{
 for(const state of ['queued','failed']){
  const f=await fixture(t,{state,incident:'503'});let r=await f.start();r=await f.tick(r);r=await f.tick(r);
  if(state==='failed')assert.equal(f.r.pending(r.id).status,'planned');
  const stop=f.globalStop.stop();r=f.r.get(r.id);assert.equal(r.phase,'paused');
  r=await f.send(r,'resume');assert.equal(r.phase,'paused');assert.match(r.reason,/全局急停尚未解除，请先恢复全局调度/);
  assert.equal(f.row("SELECT COUNT(*) n FROM fixture_attempts WHERE status='planned'").n,0);assert.equal(f.r.pending(r.id),undefined);
  f.globalStop.resume(stop.revision);r=await f.send(r,'resume');assert.equal(r.phase,'running');r=await f.tick(r);assert.equal(f.launches.length,2);assert.equal(f.pumped.length,0);
 }
});
test('交付汇总保留失败与未知金额，知情决定才能交付',async t=>{
 const f=await fixture(t,{repair:true});let r=await f.start({budget:{maxRepairs:0}});r=await f.tick(r);r=await f.tick(r);
 await assert.rejects(f.send(r,'decide',{action:'accept'}));r=await f.send(r,'decide',{action:'accept',acknowledgeRisk:true});assert.equal(r.phase,'awaiting_delivery');
 const report=deliveryReport(f.r,r.id);assert.equal(report.costMinor,null);assert.equal(report.checks[0].exitCode,1);assert.match(report.notice,/尚未合并/);
});
test('真实 HTTP、项目校验、撤权、一次确认、队列急停与恢复',async t=>{
 const app=await startTeamServer();const {origin,request,projectId}=app;
 const db=new DatabaseSync(join(app.dir,'data','apix.sqlite'));t.after(async()=>{db.close();await app.close();});
 const base='/api/projects/'+projectId,url=base+'/team-runs';
 const post=(path,body,sig)=>fetch(origin+path,{method:'POST',headers:{'Content-Type':'application/json',...(sig?{'x-apix-launch':sig}:{})},body:JSON.stringify(body)});
 const preview=(path,body)=>request('/api/execution-control/preview',{path,body});
 assert.equal((await globalThis.fetch(origin+url)).status,401);
 assert.equal((await request('/api/team-autonomy/capabilities')).available,true);
 const draft=async()=>{const plan=await request(url+'/preview',{...scope,employeeIds:['runtime:pi']});assert.equal(plan.mode,'local_rules');assert.equal(plan.modelCost,false);return request(url,plan);};
 const a=await draft(),path='/api/team-runs/'+a.id+'/confirm',body={revision:a.revision,fingerprint:a.fingerprint};
 const before=await preview(path,body);assert.equal((await post(path,body)).status,409);
 const access=(await request(base+'/workflow')).executors.find(e=>e.id==='runtime:pi');
 const executor={id:access.id,identity:access.identity,version:access.version};
 await request(base+'/executors',{...executor,authorized:false});assert.equal((await post(path,body,before.fingerprint)).status,409);
 await request(base+'/executors',{...executor,authorized:true,version:access.version+1});assert.equal((await post(path,body,(await preview(path,body)).fingerprint)).status,409);
 assert.equal(db.prepare('SELECT COUNT(*) n FROM runs').get().n,0);
 await request(base+'/execution',{version:0,projectLimit:1,employeeLimit:1,paused:true});
 const r=await draft(),p='/api/team-runs/'+r.id,c={revision:r.revision,fingerprint:r.fingerprint};
 const sig=(await preview(p+'/confirm',c)).fingerprint;
 assert.equal((await post(p+'/confirm',c,sig)).status,200);assert.equal((await post(p+'/confirm',c,sig)).status,409);
 assert.equal((await fetch(origin+p+'?projectId=wrong')).status,403);
 const beforeMixed=await request(p);
 const mixed=await fetch(origin+p+'/pause?projectId=other',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({projectId})});
 assert.equal(mixed.status,400);assert.equal((await mixed.json()).error,'项目参数不一致');
 assert.equal((await post(p+'/pause',{projectId:'wrong'})).status,403);
 assert.equal((await request(p)).revision,beforeMixed.revision);
 const task=()=>db.prepare('SELECT t.status FROM tasks t JOIN team_steps s ON s.task_id=t.id WHERE s.run_id=?').get(r.id);
 for(let i=0;i<60&&task()?.status!=='queued';i++)await delay(150);
 assert.equal(task()?.status,'queued',JSON.stringify(await request(p+'/events')));
 const summary=(await request(url)).find(x=>x.id===r.id);assert.equal(summary.taskIds.length,1);assert.equal(summary.status,'running');
 assert.equal((await post('/api/tasks/'+summary.taskIds[0]+'/review',{accepted:true})).status,409);
 assert.equal((await post('/api/tasks/'+summary.taskIds[0]+'/recovery-action',{action:'retry'})).status,409);
 const brake=await request('/api/execution-control/stop',{});assert.equal((await request(p)).phase,'paused');assert.equal(task().status,'cancelled');
 for(const action of ['confirm','resume','reassign','revise','decide'])assert.equal((await post(p+'/'+action,{})).ok,false);
 assert.equal((await post(p+'/pause',{})).ok,true);await request('/api/execution-control/resume',{revision:brake.revision});
 await request(base+'/execution',{version:1,projectLimit:1,employeeLimit:1,paused:false});await delay(600);
 assert.equal(db.prepare('SELECT COUNT(*) n FROM runs').get().n,0);assert.equal((await request(p+'/report')).history.length,1);
 await request(p+'/stop',{});assert.equal((await request(p)).phase,'stopped');
 const next=await draft(),nextPath='/api/team-runs/'+next.id,confirm={revision:next.revision,fingerprint:next.fingerprint};
 assert.ok((await post(nextPath+'/confirm',confirm,(await preview(nextPath+'/confirm',confirm)).fingerprint)).ok);
 let result;for(let i=0;i<100;i++){result=await request(nextPath);if(result.phase==='awaiting_decision')break;await delay(150);}
 const report=await request(nextPath+'/report');
 assert.equal(report.history.length,1);assert.equal(report.history[0].status,'completed',JSON.stringify(report.events));assert.equal(report.history[0].exit_code,0);
 assert.equal(result.phase,'awaiting_decision');assert.equal(result.steps[0].passed,undefined);assert.equal(db.prepare('SELECT COUNT(*) n FROM runs').get().n,1);
 assert.equal(db.prepare('SELECT COUNT(*) n FROM autonomy_checks').get().n,0);
 assert.equal(db.prepare('SELECT COUNT(*) n FROM task_dependencies').get().n,0);
 // 团队子任务测试未通过停在待决定时，看板「通过验收」必须被后端拒绝，不能绕过团队交叉审查。
 const teamTask=db.prepare('SELECT task_id FROM team_steps WHERE run_id=? ORDER BY rowid DESC LIMIT 1').get(next.id).task_id;
 const denied=await post('/api/tasks/'+teamTask+'/review',{accepted:true});
 assert.equal(denied.status,409);
 assert.match((await denied.json()).error,/该团队子任务尚未通过交叉审查，请在团队控制台处理/);
 assert.equal(db.prepare('SELECT status FROM tasks WHERE id=?').get(teamTask).status,'completed');
 const details=await request('/api/tasks/'+teamTask+'/details');
 assert.equal(details.team.managed,true);assert.equal(details.team.runId,next.id);assert.equal(details.team.passed,false);
});
