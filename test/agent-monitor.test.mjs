import {test} from 'node:test';
import {DatabaseSync} from 'node:sqlite';
import {join} from 'node:path';
import {startDeliveryFixture} from './delivery-fixture.mjs';
import assert from 'node:assert/strict';
import {budgetLine,monitorRows,monitorMarkup} from '../dist/web/agent-monitor.js';

const now=Date.parse('2026-12-27T01:02:03Z');
const task={id:'a',project_id:'p',status:'running',prompt:'<script>attack</script>',workspace_path:'D:\\a'};
const run={id:'ra',task_id:'a',status:'running',started_at:'2026-12-27T01:00:00Z'};
const view=(tasks=[task],runs=[run],events=[])=>monitorMarkup(monitorRows('p',tasks,runs,events,now),{});

test('production snapshot joins health and the correct project ledger for the latest attempt',async()=>{
  const fixture=await startDeliveryFixture({startupMs:60000});
  try{
    const db=new DatabaseSync(join(fixture.dir,'data','apix.sqlite'));
    try{
      const at=run.started_at;
      db.prepare("INSERT INTO tasks(id,project_id,runtime,prompt,status,created_at,updated_at) VALUES('a',?,'codex','monitor','failed',?,?)").run(fixture.projectId,at,at);
      for(const id of ['old','ra'])db.prepare("INSERT INTO runs(id,task_id,runtime,status,status_source,started_at,ended_at) VALUES(?,'a','codex','failed','process-exit',?,?)").run(id,at,at);
      db.prepare("INSERT INTO agent_health(run_id,task_id,last_activity_at,state,misses) VALUES('ra','a',?,'ended',2)").run(at);
      db.prepare("INSERT INTO scheduling_reservations VALUES('ra',?,NULL,50,'USD','settled',23,?)").run(fixture.projectId,at);
      db.prepare("INSERT INTO scheduling_reservations VALUES('old','other',NULL,50,'USD','settled',40,?)").run(at);
    }finally{db.close();}
    const snapshot=await fixture.request('/api/snapshot');
    const attempts=snapshot.runs.filter(r=>r.task_id==='a');
    assert.equal(attempts[0].probe_count,2);
    assert.equal(attempts[1].actual_minor,null);
    const output=monitorMarkup(monitorRows(fixture.projectId,snapshot.tasks,snapshot.runs,snapshot.events,now),{});
    assert.match(output,/已结算 23 USD/);
    assert.match(output,/最近两次运行均失败/);
    assert.doesNotMatch(output,/疑似停滞/);
  }finally{await fixture.close();}
});

test('empty, missing, unknown and escaped task data stay distinct',()=>{
  assert.match(view([],[]),/暂无/);
  assert.match(view([task],[]),/无记录 · 耗时 未知 · 结算未知/);
  assert.match(view(),/data-overview-task="a"/);
  assert.match(view(),/&lt;script&gt;/);
  assert.doesNotMatch(view(),/<script>|疑似停滞|文件重叠/);
  assert.match(view([task],[{...run,started_at:'invalid'}]),/耗时 未知/);
});
test('live run and stopped clock, zero settlement and reservation',()=>{
  const paid={...run,cost_currency:'USD',actual_minor:0,cost_state:'settled'};
  assert.match(view([task],[paid]),/2 分 3 秒 · 已结算 0 USD/);
  assert.match(view([{...task,status:'completed'}],[{...paid,status:'completed',ended_at:'2026-12-27T01:00:15Z',cost_state:'unmeasured',reserved_minor:25}]),/0 分 15 秒 · 结算未知，预留 25 USD/);
  assert.match(view([{...task,status:'unknown'}]),/耗时 未知/);
});
test('two missed probes require suspicion and no user interaction',()=>{
  const silent={...run,health_state:'suspected',probe_count:2,last_activity_at:run.started_at};
  assert.match(view([task],[silent]),/疑似停滞.*2 分 3 秒/);
  for(const change of [{pending_interactions:1},{runtime_phase:'waiting_input'},{runtime_phase:'waiting_approval'},{probe_count:1},{health_state:'healthy'},{status:'stopping'}]){
    assert.doesNotMatch(view([task],[{...silent,...change}]),/疑似停滞/);
  }
  assert.doesNotMatch(view([{...task,automatic_wait:true}],[silent]),/疑似停滞/);
});
test('only consecutive failed runs of the same still-failed task',()=>{
  const tasks=[{...task,status:'failed'}];
  const fail={...run,status:'failed'},old={...fail,id:'older'};
  assert.match(view(tasks,[fail,old]),/最近两次运行均失败/);
  for(const attempts of [[fail],[fail,{...old,task_id:'b'}],[fail,{...run,status:'completed'},old],[run,fail,old]])assert.doesNotMatch(view(tasks,attempts),/最近两次/);
});
test('same repository and two live runs with confirmed edits required',()=>{
  const other={...task,id:'b',workspace_path:'D:/b'};
  const runs=[run,{...run,id:'rb',task_id:'b'}];
  const edit=(run_id,path,status='completed')=>({source:'codex-jsonl',kind:'item.completed',run_id,payload:{item:{type:'file_change',status,changes:[{path}]}}});
  const a=edit('ra','D:\\a\\src\\file.ts'),b=edit('rb','D:/b/src/file.ts');
  assert.equal(view([task,other],runs,[a,a,b]).match(/文件重叠.*?src\/file.ts/g)?.length,2);
  for(const change of [{project_id:'other'},{repository_id:'other'},{status:'completed'}])assert.doesNotMatch(view([task,{...other,...change}],runs,[a,b]),/文件重叠/);
  for(const event of [a,{...b,kind:'item.started'},{...b,run_id:'old'},edit('rb','src/file.ts','failed'),edit('rb','D:/outside/src/file.ts'),edit('rb','tests/file.ts')])assert.doesNotMatch(view([task,other],runs,[a,event]),/文件重叠/);
});
test('project committed amounts warn at 80%, unknown values never warn',()=>{
  const line=(committedMinor,limitMinor=100,currency='USD')=>budgetLine({policy:{currency,limitMinor},committedMinor});
  assert.match(budgetLine(),/未知/);
  assert.match(line(80),/预警/);
  assert.match(line(100),/已达上限/);
  for(const text of [line(79),line(null),line(100,null),line(100,100,null)])assert.doesNotMatch(text,/预警|已达上限/);
});
