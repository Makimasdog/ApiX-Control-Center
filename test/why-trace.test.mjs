import {test} from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {trace, summarize, formatLine} from '../scripts/inspect/why.mjs';

/**
 * why 追溯验收：内存库只放账本与最小关联表，验证「一条链按序号串起来」的语义。
 * 账本是 append-only，序号即时间顺序，所以断言只依赖 sequence 与事件归属。
 */
function fixture(work){
  const db=new DatabaseSync(':memory:');
  db.exec(`CREATE TABLE apix_ledger(sequence INTEGER PRIMARY KEY AUTOINCREMENT,schema_version INTEGER NOT NULL DEFAULT 1,project_id TEXT NOT NULL,aggregate_id TEXT NOT NULL,kind TEXT NOT NULL,actor TEXT NOT NULL,payload TEXT NOT NULL,created_at TEXT NOT NULL);
    CREATE TABLE coordination_sessions(id TEXT PRIMARY KEY,project_id TEXT,plan_id TEXT,status TEXT);
    CREATE TABLE tasks(id TEXT PRIMARY KEY,project_id TEXT,plan_id TEXT,employee_id TEXT,status TEXT);
    CREATE TABLE runs(id TEXT PRIMARY KEY,task_id TEXT,status TEXT);
    CREATE TABLE coordination_plan_briefs(plan_id TEXT PRIMARY KEY,session_id TEXT,revision INTEGER,requirements_json TEXT);
    INSERT INTO coordination_sessions VALUES ('s1','p1','plan1','running');
    INSERT INTO tasks VALUES ('t1','p1','plan1','a','running'),('t2','p1','plan1','b','queued'),('other','p2','plan2','c','running');
    INSERT INTO runs VALUES ('r1','t1','running');
    INSERT INTO coordination_plan_briefs VALUES ('plan1','s1',1,'{}');`);
  const led=(aggregateId,kind,payload,actor='apix')=>db.prepare('INSERT INTO apix_ledger(project_id,aggregate_id,kind,actor,payload,created_at) VALUES (?,?,?,?,?,?)').run('p1',aggregateId,kind,actor,JSON.stringify(payload),'2026-11-21T10:00:00.000Z');
  try{work({db,led});}finally{db.close();}
}

test('会话追溯：按账本序号升序串起计划、派发、交互、指导与熔断，且不混入其它项目',()=>fixture(({db,led})=>{
  led('s1','plan.created',{planId:'plan1',revision:3,steps:[{},{},{}]});
  led('s1','plan.dispatched',{planId:'plan1',source:'user'});
  led('s1','interaction.recorded',{role:'apix',kind:'message',content:'已拆成三个模块'});
  led('t1','guidance.sent',{taskId:'t1',messageId:'m1',content:'先改 A 模块'},'user');
  led('t1','chain.capped',{rootTaskId:'t1',hop:9,from:'b',to:'a',messageId:'m9'});
  led('other','guidance.sent',{taskId:'other',content:'不该出现'});
  const before=db.prepare('SELECT COUNT(*) AS n FROM apix_ledger').get().n;
  const result=trace(db,{sessionId:'s1'});
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM apix_ledger').get().n,before,'追溯必须只读，不能写账本');
  assert.equal(result.subject.projectId,'p1');
  assert.deepEqual(result.subject.taskIds.sort(),['t1','t2']);
  assert.deepEqual(result.events.map(e=>e.kind),['plan.created','plan.dispatched','interaction.recorded','guidance.sent','chain.capped']);
  assert.deepEqual([...result.events.map(e=>e.sequence)].sort((a,b)=>a-b),result.events.map(e=>e.sequence),'必须按序号升序');
  assert.match(result.events[0].summary,/3 个步骤/);
  assert.match(result.events[3].summary,/先改 A 模块/);
  assert.match(result.events[4].summary,/熔断 hop=9/);
  assert.equal(result.events.some(e=>e.summary.includes('不该出现')),false,'不能混入其它项目的事件');
  assert.match(formatLine(result.events[0]),/^#1\s+\d\d-\d\d \d\d:\d\d:\d\d\s+plan\.created/);
}));

test('任务与运行追溯：由 run 反推任务并带上所属会话的计划事件',()=>fixture(({db,led})=>{
  led('s1','plan.created',{planId:'plan1',revision:1,steps:[{}]});
  led('t1','guidance.progress_requested',{taskId:'t1',runId:'r1'});
  led('t2','autonomy.timeout',{runId:'r2'});
  const byRun=trace(db,{runId:'r1'});
  assert.equal(byRun.subject.taskId,'t1');
  assert.equal(byRun.subject.sessionId,'s1');
  assert.deepEqual(byRun.events.map(e=>e.kind),['plan.created','guidance.progress_requested']);
  const byTask=trace(db,{taskId:'t1',limit:1});
  assert.equal(byTask.events.length,1,'limit 生效');
  assert.throws(()=>trace(db,{runId:'missing'}),/运行 missing 不存在/);
}));

test('未知事件类型回退为载荷摘要，空载荷不报错',()=>{
  assert.equal(summarize('unknown.kind',{a:1,b:'x'}),'a=1 b=x');
  assert.equal(summarize('unknown.kind',{}),'');
  assert.equal(summarize('guidance.decided',{taskId:'t',action:'guide'}),'监督决策 guide → 任务 t');
});

test('新增账本类型给出一行人话摘要并带上关键字段',()=>{
  assert.equal(summarize('task.status_changed',{status:'blocked',reason:'前置任务失败'}),'任务状态 → blocked：前置任务失败');
  assert.equal(summarize('task.status_changed',{status:'rejected',approvalId:'ap-1'}),'任务状态 → rejected（审批 ap-1）');
  assert.equal(summarize('artifact.collected',{artifactId:'art-1',contentBytes:3210,status:'completed'}),'产出归档 completed，3210 字节 → art-1');
  assert.equal(summarize('agent.failure',{runId:'r1',fault:{category:'quota',strategy:'stop'}}),'员工失败（运行 r1）：quota → stop');
  assert.equal(summarize('execution.authorized',{employeeId:'a',source:'user',manager:{mode:'full_access'},employee:{mode:'ask_approval'}}),'执行授权 → 员工 a（来源 user，策略 full_access/ask_approval）');
  assert.equal(summarize('autonomy.pending_replanned',{previousEmployeeId:'b',employeeId:'a',scope:'原模块、接口和依赖保持一致'}),'排队任务改派 b → a：原模块、接口和依赖保持一致');
  assert.equal(summarize('runtime.recovery',{status:'unknown',reason:'服务重启，无法重新接管原进程'}),'运行恢复：状态 unknown，服务重启，无法重新接管原进程');
  assert.equal(summarize('budget.manually_settled',{id:'budget-1',actualMinor:1250,source:'user_reported'}),'预算人工结算 budget-1：1250 分（来源 user_reported）');
  assert.equal(summarize('manager.tool',{toolName:'read_file',phase:'end'}),'主管工具 read_file end');
  assert.equal(summarize('manager.tool',{toolName:'write',phase:'start',isError:true}),'主管工具 write start（失败）');
  assert.equal(summarize('manager.connection_test',{provider:'anthropic',model:'claude-sonnet-5-5',durationMs:842}),'模型连接测试 anthropic/claude-sonnet-5-5：842 毫秒');
  assert.equal(summarize('model.retry',{attempt:2,delayMs:1200,fault:{category:'rate_limit'}}),'模型重试第 2 次，等待 1200 毫秒（rate_limit）');
  assert.equal(summarize('task.parallel_scope_unverified',{taskId:'t1',parallelWith:['t2']}),'并行写入范围未声明 → 任务 t1，与 1 个任务并行');
  assert.equal(summarize('interaction.terminal_answer',{runId:'r1',question:'用哪个端口？',answer:'8080'}),'终端问答（运行 r1）：用哪个端口？ → 8080');
  assert.equal(summarize('interaction.terminal_takeover_failed',{runId:'r1',error:'worker evidence timeout'}),'终端接管失败（运行 r1）：worker evidence timeout');
});

test('新增类型空载荷不报错且缺字段显示 ?，未知类型仍回退',()=>{
  const kinds=['task.status_changed','artifact.collected','agent.failure','execution.authorized','autonomy.pending_replanned','runtime.recovery','budget.manually_settled','manager.tool','manager.connection_test','model.retry','task.parallel_scope_unverified','interaction.terminal_answer','interaction.terminal_takeover_failed'];
  for(const kind of kinds){
    const summary=summarize(kind,{});
    assert.equal(typeof summary,'string',`${kind} 空载荷应返回字符串`);
    assert.ok(summary.length>0,`${kind} 空载荷应仍有可读摘要`);
  }
  assert.equal(summarize('task.status_changed',{}),'任务状态 → ?');
  assert.equal(summarize('agent.failure',{}),'员工失败（运行 ?）：? → ?');
  assert.equal(summarize('unknown.kind',{a:1,b:'x'}),'a=1 b=x');
});
