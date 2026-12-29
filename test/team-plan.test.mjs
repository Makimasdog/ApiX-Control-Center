import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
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
