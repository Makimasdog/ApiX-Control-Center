import {test} from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {join} from 'node:path';
import {startDeliveryFixture} from './delivery-fixture.mjs';
import {estimateCost,presetRange,fillDaily} from '../dist/web/activity-insights.js';

test('活动按项目与时间隔离，运行、重试、缓存和结算不重计',async()=>{
  const h=await startDeliveryFixture({startupMs:45000});
  const db=new DatabaseSync(join(h.dir,'data','apix.sqlite'));
  const url='/api/activity-insights?projectId='+h.projectId;
  const at='2026-02-01T00:00:00.000Z',end='2026-02-02T00:00:00.000Z';
  try{
    await h.request('/api/activity-insights',undefined,400);
    await h.request(url+'&from=bad',undefined,400);
    await h.request(url+'&from='+end+'&to='+at,undefined,400);
    await h.request(url+'&page=-1',undefined,400);
    assert.equal((await h.request(url)).totals.input,null);
    const session=await h.request('/api/assistant/sessions',{projectId:h.projectId});
    const usage=db.prepare(`INSERT INTO model_token_usage(id,invocation_id,attempt,project_id,session_id,purpose,provider,model,api_type,status,input_tokens,output_tokens,cached_input_tokens,estimated_prompt_tokens,created_at)
      VALUES (?,?,?,?,?,'assistant_loop','local','demo','api',?,?,?,?,9999,?)`);
    usage.run('a','inv',1,h.projectId,session.id,'failed',0,null,null,at);
    usage.run('b','inv',2,h.projectId,session.id,'completed',100,10,80,at);
    usage.run('c','later',1,h.projectId,null,'pending',null,null,null,end);
    usage.run('d','other',1,'another',session.id,'completed',500,50,null,at);
    db.prepare(`INSERT INTO tasks(id,project_id,runtime,prompt,status,created_at,updated_at) VALUES('t',?,'codex','private prompt','completed',?,?)`).run(h.projectId,at,at);
    for(const id of ['first','next','missing']){
      db.prepare(`INSERT INTO runs(id,task_id,runtime,status,status_source,started_at) VALUES (?,'t','codex','completed','test',?)`).run(id,at);
      if(id!=='missing')db.prepare(`INSERT INTO apix_run_usage VALUES (?,50,5,20,'codex-jsonl',?)`).run(id,at);
    }
    db.prepare("UPDATE runs SET ended_at=? WHERE id='first'").run(at);
    db.prepare("INSERT INTO approvals(id,task_id,action,status,created_at) VALUES('review','t','private action','approved',?)").run(at);
    const cost=db.prepare(`INSERT INTO scheduling_reservations VALUES (?,?,NULL,999,?,?,?,?)`);
    cost.run('first',h.projectId,'USD','settled',0,at);
    cost.run('next',h.projectId,'USD','reserved',null,at);
    const range=url+'&from='+at+'&to='+end;
    const {events,totals:t,costs}=await h.request(range);
    assert.equal(events.length,8);
    assert.equal(events.find(e=>e.kind==='ended').actual,null);
    assert.equal(events.find(e=>e.kind==='approval').taskId,'t');
    assert.equal(JSON.stringify(events).includes('private prompt'),false);
    assert.equal(events.find(e=>e.id==='b').sessionId,session.id);
    assert.equal(events.find(e=>e.id==='first').taskId,'t');
    assert.deepEqual([t.runs,t.calls,t.failures,t.input,t.output,t.cached,t.inputs,t.outputs,t.eligible],[3,2,1,200,20,120,4,3,2]);
    assert.deepEqual(costs,[{currency:'USD',actual:0,unlinked:0}]);
    assert.equal(estimateCost(t,2,4),0.00036);
    assert.equal(estimateCost(t,-1,0),null);
    assert.equal(estimateCost(t,NaN,0),null);
    const other=await h.request('/api/projects',{name:'另一项目',path:join(h.project,'src')});
    cost.run('missing',other.id,'USD','settled',9,at);
    const isolated=await h.request('/api/activity-insights?projectId='+other.id);
    assert.deepEqual(isolated.costs,[{currency:'USD',actual:9,unlinked:1}]);
    assert.equal(isolated.totals.runs,0);
    cost.run('assistant:other',h.projectId,'CNY','settled',7,at);
    const updated=await h.request(range);
    assert.equal(updated.totals.eligible,1);
    assert.deepEqual(updated.costs,[{currency:'CNY',actual:7,unlinked:1},...costs]);
    await h.request('/api/chat-history/assistant/'+session.id,{action:'delete',version:session.version});
    assert.equal((await h.request(range)).events.find(e=>e.id==='a').sessionId,null);
    for(let i=0;i<41;i++)usage.run('page'+i,'page'+i,1,h.projectId,null,'completed',1,1,null,at);
    const a=await h.request(range),b=await h.request(range+'&page=2');
    assert.equal(a.totals.input,241);
    assert.deepEqual(a.totals,b.totals);
    assert.equal(new Set([...a.events,...b.events].map(e=>e.kind+e.id)).size,50);
  }finally{db.close();await h.close();}
});


test('跨项目汇总、趋势、分布、多维筛选与 ID 定位且隔离真实与估算',async()=>{
  const h=await startDeliveryFixture({startupMs:45000,name:'Alpha-用量'});
  const db=new DatabaseSync(join(h.dir,'data','apix.sqlite'));
  const day1='2026-03-01T04:00:00.000Z',day2='2026-03-02T06:00:00.000Z';
  try{
    const beta=await h.request('/api/projects',{name:'Beta-用量',path:join(h.project,'src')});
    await h.request('/api/activity-insights?projectId=all&size=0',undefined,400);
    await h.request('/api/activity-insights?projectId=all&size=101',undefined,400);
    await h.request('/api/activity-insights?projectId=all&kind=unknown',undefined,400);
    await h.request('/api/activity-insights?projectId=all&status=bad%20status',undefined,400);
    await h.request('/api/activity-insights?projectId=nonexistent',undefined,400);

    const session=await h.request('/api/assistant/sessions',{projectId:h.projectId});
    const usage=db.prepare(`INSERT INTO model_token_usage(id,invocation_id,attempt,project_id,session_id,purpose,provider,model,api_type,status,usage_complete,input_tokens,output_tokens,cached_input_tokens,estimated_prompt_tokens,created_at)
      VALUES (?,?,?,?,?,'assistant_loop',?,?, 'api',?,?,?,?,?,900,?)`);
    usage.run('m1','inv1',1,h.projectId,session.id,'p1','alpha-model','completed',1,100,20,40,day1);
    usage.run('m2','inv2',1,h.projectId,session.id,'p1','alpha-model','completed',0,50,10,10,day2);
    usage.run('m3','inv3',1,beta.id,null,'p1','beta-model','pending',0,null,null,null,day1);
    db.prepare('UPDATE model_token_usage SET estimated_prompt_tokens=? WHERE id=?').run(1234,'m3');

    for(const [id,project,runtime] of [['ta',h.projectId,'codex'],['tb',beta.id,'claude']]){
      db.prepare('INSERT INTO tasks(id,project_id,runtime,prompt,status,created_at,updated_at) VALUES(?,?,?,?,?,?,?)')
        .run(id,project,runtime,'secret-prompt-'+id,'completed',day1,day1);
      db.prepare('INSERT INTO runs(id,task_id,runtime,status,status_source,started_at) VALUES(?,?,?,?,?,?)')
        .run('run-'+id,id,runtime,'completed','test',day1);
      db.prepare('INSERT INTO apix_run_usage VALUES (?,200,30,50,?,?)').run('run-'+id,runtime+'-jsonl',day1);
    }

    const all=await h.request('/api/activity-insights?projectId=all');
    assert.equal(all.totals.runs,2);
    assert.equal(all.totals.calls,3);
    assert.equal(all.totals.input,550);
    assert.equal(all.totals.pendingCalls,1);
    assert.equal(all.totals.incompleteCalls,1);
    assert.equal(all.totals.estimatedUnknownCount,1);
    assert.equal(all.totals.estimatedUnknownInput,1234);
    assert.equal(JSON.stringify(all).includes('secret-prompt-'),false);
    assert.equal(all.projects.length,2);
    assert.ok(all.events.every(e=>typeof e.projectName==='string'));
    assert.equal(all.events.find(e=>e.id==='m3').estimatedPrompt,1234);

    const onlyBeta=await h.request('/api/activity-insights?projectId='+beta.id);
    assert.equal(onlyBeta.totals.runs,1);
    assert.equal(onlyBeta.totals.calls,1);
    assert.equal(onlyBeta.totals.input,200);
    assert.ok(onlyBeta.breakdown.byProject.every(p=>p.key===beta.id));

    const byRunId=await h.request('/api/activity-insights?projectId=all&taskId='+encodeURIComponent('run-tb'));
    assert.equal(byRunId.events.length,1);
    assert.equal(byRunId.events[0].id,'run-tb');
    assert.equal(byRunId.events[0].projectId,beta.id);

    const byKind=await h.request('/api/activity-insights?projectId=all&kind=api');
    assert.equal(byKind.events.every(e=>e.kind==='api'),true);
    assert.equal(byKind.totals.runs,0);

    const daily=await h.request('/api/activity-insights?projectId=all&tzOffsetMinutes=480');
    assert.equal(daily.daily.length,2);
    assert.equal(daily.daily[0].date,'2026-03-01');
    assert.equal(daily.daily[1].date,'2026-03-02');
    assert.equal(daily.breakdown.byModel.some(x=>x.key==='alpha-model'),true);
    assert.equal(daily.breakdown.byProject.length,2);

    const small=await h.request('/api/activity-insights?projectId=all&size=2&page=2');
    assert.equal(small.size,2);
    assert.equal(small.page,2);
    assert.equal(small.events.length,2);
  }finally{db.close();await h.close();}
});

test('日期预设与趋势补齐纯函数不伪造缺失零值',()=>{
  const now=new Date('2026-12-23T12:00:00');
  const r7=presetRange('7',now);
  assert.equal(r7.from.getDate(),17);
  assert.equal(r7.to.getDate(),23);
  assert.deepEqual(presetRange('all',now),{from:null,to:null});

  const filled=fillDaily([
    {date:'2026-12-22',input:100,output:20,runs:1,calls:0,failures:0},
  ],'2026-12-22T00:00:00.000Z','2026-12-24T00:00:00.000Z');
  assert.deepEqual(filled.map(d=>d.date),['2026-12-22','2026-12-23','2026-12-24']);
  assert.equal(filled[0].input,100);
  assert.equal(filled[1].input,null);
});
