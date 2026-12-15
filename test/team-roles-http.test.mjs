import test from 'node:test';
import assert from 'node:assert/strict';
import {setTimeout as delay} from 'node:timers/promises';
import {startDeliveryFixture} from './delivery-fixture.mjs';

test('同一 CLI 的角色配置独立持久化，按派工身份注入，保留旧员工和项目授权',async t=>{
  const app=await startDeliveryFixture({startupMs:45000});
  t.after(()=>app.close());
  const {request,projectId}=app;
  const snapshot=()=>request('/api/snapshot');
  const before=await snapshot();
  const workflow=()=>request(`/api/projects/${projectId}/workflow`);
  const initial=await workflow();
  const role={runtime:'codex',name:'审查',role:'核对证据',department:'研发'};
  const profile={version:0,tags:['review','review'],rolePrompt:'ROLE_A_PRIVATE'};
  const {id:a}=await request('/api/employees',{...role,profile});
  const {id:b}=await request('/api/employees',{...role,name:'验证',profile:{...profile,rolePrompt:'ROLE_B_PRIVATE'}});
  const {id:old}=await request('/api/employees',{...role,name:'历史员工'});
  const roles=()=>request('/api/team-roles');
  const read=async id=>(await roles()).find(r=>r.id===id);
  assert.equal((await read(old)).version,0);
  assert.equal((await read(old)).rolePrompt,'');
  assert.deepEqual((await read(a)).tags,['review']);
  assert.deepEqual((await snapshot()).sessionPolicies,before.sessionPolicies);
  assert.equal((await workflow()).enabled,initial.enabled);
  assert.deepEqual((await workflow()).employeeIds,initial.employeeIds);
  assert.deepEqual(app.calls,[]);
  assert.equal((await snapshot()).tasks.length,0);
  await request('/api/employees',{...role,profile:{...profile,rolePrompt:'x'.repeat(4001)}},400);
  assert.equal((await roles()).length,3);
  await request(`/api/employees/${a}`,{...role,name:'过期',profile},400);
  assert.equal((await read(a)).name,role.name);
  await request(`/api/employees/${a}/capabilities`,{version:1,tags:['review'],tools:['lint']});
  await request(`/api/employees/${a}`,{...role,name:'新名称',enabled:false,profile:{...profile,version:2,rolePrompt:'ROLE_A_UPDATED'}});
  assert.equal((await read(a)).enabled,0);
  await request(`/api/employees/${a}`,{...role,enabled:true});
  await app.restart();
  assert.equal((await read(a)).rolePrompt,'ROLE_A_UPDATED');
  assert.equal((await read(b)).rolePrompt,'ROLE_B_PRIVATE');
  const capability=await request(`/api/employees/${a}/capabilities`);
  assert.deepEqual(capability.tools,['lint']);
  assert.equal(capability.rolePrompt,undefined);
  assert.deepEqual((await snapshot()).sessionPolicies,before.sessionPolicies);
  async function run(agentId){
    const prompt='验证角色隔离';
    const turn=await request('/api/agent-sessions/turns',{projectId,agentId,prompt});
    if(agentId===a||agentId===b){
      assert.equal(turn.status,'awaiting_approval');
      await request(`/api/approvals/${turn.approvalId}`,{approved:true});
    }else assert.equal(turn.status,'queued');
    for(let i=0;i<150;i++){
      const task=(await snapshot()).tasks.find(t=>t.id===turn.taskId);
      assert.equal(task.prompt,prompt);
      if(task.result){assert.match(task.result,/Codex result/);return task.result.match(/ROLE_\w+/g)??[];}
      await delay(100);
    }
    assert.fail(`模拟 CLI 未返回 ${agentId}`);
  }
  assert.deepEqual(await run(a),['ROLE_A_UPDATED']);
  assert.deepEqual(await run(b),['ROLE_B_PRIVATE']);
  assert.deepEqual(await run('runtime:codex'),[]);
  assert.deepEqual(await run(old),[]);
  await request(`/api/employees/${a}`,{...role,profile:{version:capability.version,tags:[],rolePrompt:''}});
  assert.equal((await read(a)).rolePrompt,'');
  assert.deepEqual(await run(a),[]);
  const other=(await request('/api/projects',{name:'另一个项目',path:app.project+'/src'})).id;
  const policy=id=>request(`/api/permissions?projectId=${id}&subject=${a}`);
  assert.equal((await policy(other)).mode,'ask_approval');
  await request('/api/permissions',{projectId,subject:a,mode:'read_only',version:0});
  assert.equal((await policy(projectId)).mode,'read_only');
  assert.equal((await policy(other)).mode,'ask_approval');
  assert.deepEqual(app.calls,[]);
});
