import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {createServer} from 'node:http';
import {once} from 'node:events';
import {createHttpHandler} from '../src/infrastructure/http-handler.mjs';
import {createPlanStore} from '../src/coordination/plan-store.mjs';
import {resolve} from 'node:path';
import {createExecutorPolicy} from '../src/coordination/executor-policy.mjs';
import {createLaunchPreview} from '../src/execution/launch-preview.mjs';
import {dispatchHistory} from '../dist/src/coordination/dispatch-history.js';
import {createTeamPlan,createTeamPlanRoutes,validateTeamPlan,planFingerprint,toCollaborativePlanInput,modelPreviewBody} from '../dist/src/coordination/team-plan/index.js';

const input = {projectId:'p',goal:'实现导出；新增筛选',acceptance:['测试通过','更新文档']};
const signal = new AbortController().signal;
function fixture(t) {
  const db = new DatabaseSync(':memory:');
  t.after(()=>db.close());
  db.exec(`CREATE TABLE projects(id,path);
    CREATE TABLE employees(id,name,runtime,enabled,deleted_at,projectId,role);
    CREATE TABLE apix_policies(project_id,subject,mode,version,executor_identity);
    CREATE TABLE apix_adapters(id);
    CREATE TABLE tasks(id,project_id,status);
    CREATE TABLE runs(id,task_id,started_at,ended_at);
    CREATE TABLE scheduling_attempts(run_id,employee_id,kind,observed_model);
    CREATE TABLE events(run_id,source,kind,payload);
    CREATE TABLE scheduling_reservations(id,project_id,state,actual,currency);
    INSERT INTO projects VALUES('p','.');
    INSERT INTO employees VALUES ('a','甲','fake',1,NULL,'p','开发'),('b','乙','fake',1,NULL,'p','测试'),
    ('c','丙','fake',1,NULL,'p','开发'),('other','外组','fake',1,NULL,'q','开发'),
    ('runtime:fake','自动发现','fake',1,NULL,'p','开发'),('gone','已撤销','fake',1,NULL,'p','开发');
    INSERT INTO apix_policies VALUES('p','executor:gone','read_only',1,NULL);
    INSERT INTO tasks VALUES('t','p','completed');
    INSERT INTO runs VALUES('r','t','2026-12-01 10:00:00','2026-12-01 10:00:02');
    INSERT INTO scheduling_attempts VALUES('r','c','implementation',NULL);
    INSERT INTO events VALUES('r','user','task_reviewed','{"accepted":true}');
    INSERT INTO scheduling_reservations VALUES('r','p','settled',4,'USD');`);
  const store = {db,row:(sql,...args)=>db.prepare(sql).get(...args),rows:(sql,...args)=>db.prepare(sql).all(...args)};
  const settings=()=>({backend:'cli'}), commandFor=()=>({executable:process.execPath,prefix:[resolve('test/fake-pi.mjs')]});
  const executorPolicy=createExecutorPolicy({...store,runtimeSettings:settings,commandFor});
  const launchPreview=createLaunchPreview(store,{executorPolicy,settings,commandFor,brake:{assertOpen(){},state:()=>({revision:1})},permissions:{decision:()=>'',get:()=>null},profile:()=>({}),provider:()=>null});
  return {db,launchPreview,executorPolicy,history:id=>dispatchHistory(store,id),members:()=>store.rows('SELECT * FROM employees'),projectExists:id=>!!store.row('SELECT id FROM projects WHERE id=?',id)};
}

test('本地规则、真实授权交集、验收历史与冷启动，不写任务',async t=>{
  const deps=fixture(t);
  const before=deps.db.prepare('SELECT total_changes() AS n').get();
  const plan=await createTeamPlan(input,deps,signal);
  assert.deepEqual(plan.steps.map(s=>s.employeeId),['c','c','b','a']);
  assert.equal(plan.steps[0].historySamples,1);
  assert.match(plan.steps[0].reasons.join(),/2000 ms.*4.00 USD/);
  assert.equal(plan.steps[2].historySamples,0);
  assert.match(plan.steps[2].reasons.join(),/暂无足够历史样本/);
  assert.match(plan.warnings.join(),/规则.*未授权.*撤权/);
  assert.equal(plan.fingerprint,(await createTeamPlan(input,deps,signal)).fingerprint);
  assert.deepEqual(deps.db.prepare('SELECT total_changes() AS n').get(),before);
  for(const id of ['gone','runtime:fake','other']) await assert.rejects(createTeamPlan({...input,allowedEmployeeIds:[id]},deps,signal),/授权/);
});

test('编辑后检查环、自依赖、缺失、角色、验收、重复 ID 与跨项目',async t=>{
  const plan=await createTeamPlan(input,fixture(t),signal);
  const scope={projectId:'p',employeeIds:['a','b','c'],goal:input.goal};
  for(const patch of [{dependsOn:['finish']},{dependsOn:['work-1']},{dependsOn:['missing']},{role:' '},{acceptance:[]},{id:'verify'},{employeeId:'other'}]) {
    const bad=structuredClone(plan);
    Object.assign(bad.steps[0],patch);
    assert.equal(validateTeamPlan(bad,scope).valid,false);
  }
  plan.steps.reverse();
  assert.throws(()=>toCollaborativePlanInput(plan,scope),/重新校验/);
  plan.fingerprint=planFingerprint(plan.steps);
  const converted=toCollaborativePlanInput(plan,scope);
  assert.deepEqual(converted.steps[2].dependsOn,[1,0]);
  assert.deepEqual(converted.steps[3].dependsOn,[2]);
  assert.match(converted.steps[2].prompt,/角色：测试.*测试通过/s);
  plan.steps[1].dependsOn.reverse();
  assert.equal(planFingerprint(plan.steps),plan.fingerprint);
});

test('限制预算、上下文和中止',async t=>{
  const deps=fixture(t);
  for(const maxSteps of [1,13,2.5]) await assert.rejects(createTeamPlan({...input,maxSteps},deps,signal),/预算/);
  assert.equal((await createTeamPlan({...input,maxSteps:2},deps,signal)).steps.length,2);
  await assert.rejects(createTeamPlan({...input,contextSummary:'x'.repeat(4001)},deps,signal),/上下文/);
  await assert.rejects(createTeamPlan(input,deps,AbortSignal.abort()),{name:'AbortError'});
});

test('复用启动预览，模型须显式确认，异常结构只回退一次',async t=>{
  const deps=fixture(t);
  let calls=0;
  deps.decompose=async()=>{calls++;return [{employeeId:'gone'}]};
  await createTeamPlan(input,deps,signal);
  const model={...input,useModel:true,modelEmployeeId:'a'};
  await assert.rejects(createTeamPlan(model,deps,signal),/预览/);
  model.launchFingerprint=deps.launchPreview('/api/tasks',modelPreviewBody(model)).fingerprint;
  await assert.rejects(createTeamPlan({...model,goal:'变更'},deps,signal),/预览/);
  await assert.rejects(createTeamPlan({...model,modelEmployeeId:'gone'},deps,signal),/授权/);
  assert.equal(calls,0);
  assert.match((await createTeamPlan(model,deps,signal)).warnings.join(),/回退/);
  assert.equal(calls,1);
  const item={id:'x',role:'开发',prompt:'实现导出',acceptance:input.acceptance,dependsOn:[]};
  deps.decompose=async()=>JSON.stringify([item,{...item,id:'y',role:'测试',acceptance:['生成报告'],dependsOn:['x']}]);
  const verified=await createTeamPlan(model,deps,signal);
  assert.equal(verified.steps[1].employeeId,'b');
  assert.deepEqual(verified.steps[1].acceptance,['生成报告',...input.acceptance]);
  deps.decompose=async()=>[item,{...item,id:'y',extra:true}];
  assert.match((await createTeamPlan(model,deps,signal)).warnings.join(),/回退/);
});

test('所有者路由重查成员和授权，拒绝伪造证据与失效员工',async t=>{
  const deps=fixture(t);
  const [preview,validate]=createTeamPlanRoutes(deps);
  const call=(route,body,id='p')=>route.handler({body,m:route.pattern.exec('/api/projects/'+id+'/team-plan/'+(route===preview?'preview':'validate'))});
  for(const route of [preview,validate]) {
    assert.equal(route.strictOwner,true);
    await assert.rejects(call(route,input,'q'),/项目/);
    await assert.rejects(call(route,{...input,projectId:'q'}),/项目/);
  }
  const {plan,employees}=await call(preview,{...input,allowedEmployeeIds:['b','other','gone']});
  assert.deepEqual(employees.map(e=>e.id),['b']);
  plan.steps[0].title='编辑';
  plan.steps[0].historySamples=99;
  assert.equal((await call(validate,{plan,allowedEmployeeIds:['a']})).valid,false);
  const checked=await call(validate,{plan});
  assert.equal(checked.plan.steps[0].historySamples,0);
  assert.notEqual(checked.fingerprint,plan.fingerprint);
  deps.db.exec("INSERT INTO apix_policies VALUES('p','executor:b','read_only',1,NULL)");
  assert.equal((await call(validate,{plan})).fingerprint,null);
});

test('步骤标识和引用禁止分隔符、空白和超长字符串，计划和步骤拒绝额外键',async t=>{
  const deps=fixture(t);
  const plan=await createTeamPlan(input,deps,signal);
  const scope={projectId:'p',employeeIds:['a','b','c']};
  for(const id of ['a,b','a，b','a、b',' a','a ','a b','a\nb','a'.repeat(65)]) {
    const edited=structuredClone(plan);
    edited.steps[0].id=id;
    edited.steps[2].dependsOn[0]=id;
    assert.equal(validateTeamPlan(edited,scope).valid,false,id);
  }
  for(const key of ['__proto__','constructor','extra']) for(const top of [true,false]) {
    const edited=structuredClone(plan);
    Object.defineProperty(top?edited:edited.steps[0],key,{value:{},enumerable:true});
    const result=validateTeamPlan(JSON.parse(JSON.stringify(edited)),scope);
    assert.equal(result.valid,false);
    assert.match(result.errors.join(),/非法字段/);
  }
  const model={...input,useModel:true,modelEmployeeId:'a'};
  model.launchFingerprint=deps.launchPreview('/api/tasks',modelPreviewBody(model)).fingerprint;
  const draft={role:'开发',prompt:'导出',acceptance:['通过'],dependsOn:[]};
  deps.decompose=async()=>[{...draft,id:'a,b'},{...draft,id:'end',dependsOn:['a,b']}];
  assert.match((await createTeamPlan(model,deps,signal)).warnings.join(),/回退/);
});

test('模型拒绝、急停、未知错误原样上抛，只有可恢复错误回退并提示计费',async t=>{
  const deps=fixture(t);
  const model={...input,useModel:true,modelEmployeeId:'a'};
  model.launchFingerprint=deps.launchPreview('/api/tasks',modelPreviewBody(model)).fingerprint;
  for(const fields of [{},{code:'PERMISSION_DENIED'},{status:401,code:'ETIMEDOUT'},{statusCode:403},{executorPolicyViolation:true,code:'ECONNRESET'},{name:'AbortError',code:'ETIMEDOUT'}]) {
    const error=Object.assign(new Error('执行器未授权'),fields);
    deps.decompose=async()=>{throw error};
    await assert.rejects(createTeamPlan(model,deps,signal),e=>e===error);
  }
  const controller=new AbortController();
  deps.decompose=async()=>{controller.abort();return 'invalid'};
  await assert.rejects(createTeamPlan(model,deps,controller.signal),{name:'AbortError'});
  for(const fn of [async()=>'{',async()=>{throw Object.assign(new Error(),{code:'ETIMEDOUT'})}]) {
    deps.decompose=fn;
    assert.match((await createTeamPlan(model,deps,signal)).warnings.join(),/已尝试.*费用.*回退/);
  }
});

test('倒序 12 步链经协作入口完整入库，逐项保留验收和依赖',async t=>{
  const deps=fixture(t), {db}=deps;
  const [base]=(await createTeamPlan(input,deps,signal)).steps;
  const steps=Array.from({length:12},(_,i)=>({...base,id:'s'+i,acceptance:['验收标记-'+i],dependsOn:i?['s'+(i-1)]:[]})).reverse();
  const converted=toCollaborativePlanInput({steps,warnings:[],fingerprint:planFingerprint(steps)},
    {projectId:'p',goal:input.goal,employeeIds:[base.employeeId],maxSteps:12});
  db.exec(`CREATE TABLE plans(id,project_id,goal,status,created_at,updated_at,pack_id,pack_version,mode);
    CREATE TABLE approvals(id,task_id,action,status,created_at,target_path,prompt_hash);
    CREATE TABLE task_dependencies(task_id,depends_on_id);`);
  for(const column of ['runtime','prompt','created_at','updated_at','employee_id','plan_id','repository_id','department_id']) db.exec('ALTER TABLE tasks ADD COLUMN '+column);
  const store=createPlanStore({db,row:(sql,...args)=>db.prepare(sql).get(...args),now:()=>new Date().toISOString(),runtimes:()=>[{id:'fake',available:true}]});
  const {id,taskIds}=store.createCollaborativePlan(converted);
  const rows=db.prepare('SELECT id,prompt,status FROM tasks WHERE plan_id=? ORDER BY rowid').all(id);
  assert.equal(rows.length,12);
  for(const [i,row] of rows.entries()) {
    assert.equal(row.prompt.split('\n').at(-1),'验收标记-'+i);
    assert.equal(row.status,'awaiting_approval');
    assert.deepEqual(converted.steps[i].dependsOn,i?[i-1]:[]);
    const parents=db.prepare('SELECT depends_on_id FROM task_dependencies WHERE task_id=?').all(row.id);
    assert.deepEqual(parents.map(p=>p.depends_on_id),i?[taskIds[i-1]]:[]);
  }
});

test('真实 HTTP 出口拒绝非所有者，失效目录仅返回固定 400 文案',async t=>{
  const deps=fixture(t);
  deps.db.prepare('UPDATE projects SET path=?').run(resolve('missing-b13-team-plan-root'));
  deps.decompose=async()=>assert.fail('失效路径不应调用模型');
  const server=createServer();
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  t.after(()=>server.close());
  const {port}=server.address();
  let verified=false;
  server.on('request',createHttpHandler({port,ownerAccess:{authorized:()=>true,verified:()=>verified},apiRoutes:createTeamPlanRoutes(deps)}));
  const request=()=>fetch('http://127.0.0.1:'+port+'/api/projects/p/team-plan/preview',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({...input,useModel:true,modelEmployeeId:'a'})});
  assert.equal((await request()).status,401);
  verified=true;
  for(const code of [null,'ENOTDIR','EACCES','EPERM']) {
    if(code) deps.launchPreview=()=>{throw Object.assign(new Error('Z:/no-b13'),{code})};
    const response=await request();
    assert.equal(response.status,400);
    const body=await response.text();
    assert.doesNotMatch(body,/[a-z]:[\\/]|missing-b13|realpath|ENOENT/i);
    assert.deepEqual(JSON.parse(body),{error:'项目工作目录不存在或不可访问，请重新检查项目路径'});
  }
});

test('默认分工冷启动：开发步骤优先名字像作者的候选，审查步骤优先名字含审查者，理由如实区分',async t=>{
  const deps=fixture(t);
  deps.db.exec("DELETE FROM employees; INSERT INTO employees VALUES ('u-author','作者-实现','fake',1,NULL,'p','开发'),('u-rev-a','审查-A','fake',1,NULL,'p','开发'),('u-rev-b','审查-B','fake',1,NULL,'p','开发');");
  const plan=await createTeamPlan({...input,acceptance:['测试通过']},deps,signal);
  const byId=Object.fromEntries(plan.steps.map(s=>[s.id,s]));
  assert.equal(byId['work-1'].employeeId,'u-author');
  assert.equal(byId['work-2'].employeeId,'u-author');
  assert.match(byId['work-1'].reasons[0],/岗位匹配（开发）/);
  assert.equal(byId['finish'].employeeId,'u-rev-a');
  assert.match(byId['finish'].reasons[0],/名字符合「审查」倾向/);
  assert.match(byId['finish'].reasons.join(','),/冷启动暂无历史样本/);
  assert.doesNotMatch(byId['finish'].reasons.join(','),/角色匹配/);
});
