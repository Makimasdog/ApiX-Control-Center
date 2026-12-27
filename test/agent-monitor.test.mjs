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
const commandEvent=(seconds,exit=1,command='private-command-marker')=>({
  source:'codex-jsonl',kind:'item.completed',run_id:'ra',created_at:new Date(now-seconds*1000).toISOString(),
  payload:{item:{id:String(seconds),type:'command_execution',command,status:exit?'failed':'completed',exit_code:exit,aggregated_output:'private-output-marker'}},
});
test('recent failed command and high frequency completion warnings omit command and output',()=>{
  const failed=[0,25,60].map(s=>commandEvent(s));
  const rows=monitorRows('p',[task],[run],failed,now);
  assert.match(monitorMarkup(rows,{}),/疑似命令循环.*60 秒.*3 次，失败 3 次/);
  assert.doesNotMatch(JSON.stringify(rows)+monitorMarkup(rows,{}),/private-/);
  assert.match(view([task],[run],[0,5,10,15,20].map(s=>commandEvent(s,0))),/20 秒.*5 次，失败 0 次/);
  assert.doesNotMatch(monitorMarkup(monitorRows('p',[task],[run],failed,now+1),{}),/命令循环/);
});
test('spaced checks, duplicates, progress, different runs and missing evidence break the signal',()=>{
  const [a,b,c]=[0,1,2].map(s=>commandEvent(s));
  for(const events of [[],[a,b],[a,a,a],[a,b,{...c,run_id:'old'}],[a,b,{...c,run_id:'other'}],
    [a,b,{...c,created_at:undefined}],[a,b,{...c,kind:'item.started'}],[a,b,commandEvent(2,1,'different')],
    [a,b,commandEvent(2,0)],[a,b,commandEvent(61)],[a,b,{...c,payload:{item:{type:'file_change'}}},c],
    [0,10,20,30,40].map(s=>commandEvent(s,0))])assert.doesNotMatch(view([task],[run],events),/命令循环/);
  for(const change of [{pending_interactions:1},{status:'completed'},{runtime_phase:'waiting_input'}])assert.doesNotMatch(view([task],[{...run,...change}],[a,b,c]),/命令循环/);
});
test('paired tool results across runtimes count confirmed edits and commands only',()=>{
  const other={...task,id:'b'},runs=[run,{...run,id:'rb',task_id:'b'}];
  const event=(source,kind,payload)=>({source,kind,payload,created_at:new Date(now).toISOString(),run_id:'ra'});
  const codex={...event('codex-jsonl','item.completed',{item:{type:'file_change',status:'completed',changes:[{path:'a.ts'}]}}),run_id:'rb'};
  const tools=[
    (cmd,err,id)=>[event('pi-rpc','tool_execution_end',{toolName:cmd?'bash':'edit',isError:err}),event('pi-rpc','tool_execution_start',{toolName:cmd?'bash':'edit',args:cmd?{command:'check'}:{path:'a.ts'},id})],
    (cmd,err,id)=>[event('claude-stream','user',{message:{content:[{type:'tool_result',tool_use_id:id,is_error:err}]}}),event('claude-stream','assistant',{message:{content:[{type:'tool_use',id,name:cmd?'Bash':'Write',input:cmd?{command:'check'}:{file_path:'a.ts'}}]}})],
    (cmd,err,id)=>[event('gemini-stream','tool_result',{tool_id:id,status:err?'error':'success'}),event('gemini-stream','tool_use',{tool_id:id,tool_name:cmd?'run_shell_command':'replace',parameters:cmd?{command:'check'}:{file_path:'a.ts'}})],
    (cmd,err,id)=>[event('opencode-stream','tool_use',{part:{type:'tool',tool:cmd?'bash':'edit',callID:id,state:{status:err?'error':'completed',input:cmd?{command:'check'}:{filePath:'a.ts'}}}})],
  ];
  for(const tool of tools){
    const render=events=>view([task,other],runs,[codex,...events]);
    assert.match(render(tool(false,false,'1')),/文件重叠/);
    assert.doesNotMatch(render(tool(false,true,'1')),/文件重叠/);
    assert.doesNotMatch(render(tool(false,false,'1').slice(1)),/文件重叠/);
    assert.match(render(['1','2','3'].flatMap(id=>tool(true,true,id))),/命令循环/);
  }
  const [end,start]=tools[0](false,false,'1');
  assert.doesNotMatch(view([task,other],runs,[codex,end,end,start,start]),/文件重叠/);
});

test('project committed amounts warn at 80%, unknown values never warn',()=>{
  const line=(committedMinor,limitMinor=100,currency='USD')=>budgetLine({policy:{currency,limitMinor},committedMinor});
  assert.match(budgetLine(),/未知/);
  assert.match(line(80),/预警/);
  assert.match(line(100),/已达上限/);
  for(const text of [line(79),line(null),line(100,null),line(100,100,null)])assert.doesNotMatch(text,/预警|已达上限/);
});
