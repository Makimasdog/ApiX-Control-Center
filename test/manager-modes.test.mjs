import assert from 'node:assert/strict';
import {test} from 'node:test';
import {createServer} from 'node:http';
import {execFileSync} from 'node:child_process';
import {writeFile,readFile} from 'node:fs/promises';
import {join,resolve} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {startDeliveryFixture} from './delivery-fixture.mjs';
import {assistantPromptContext} from './assistant-prompt-fixture.mjs';

const sessions='/api/assistant/sessions';
const tool=(tool,args={})=>({action:'tool',tool,args,message:'fixture '+tool});
const finish={action:'finish',outcome:'completed',message:'核对完毕'};
const requirements={scope:'生成 alpha、beta 和汇总文件',constraints:'只修改约定文件，保留验收脚本',deliverable:'三个模块的文本产物',acceptance:'各模块及集成检查实际通过'};
const delegate=tool('delegate',{goal:'生成并检查三个模块',requirements});
const fakeEntries=Object.fromEntries(['OMP','ANTIGRAVITY','AMP'].map(id=>['APIX_'+id+'_ENTRY',resolve('test/fake-codex.mjs')]));
async function change(h,s,workMode,status=200){return h.request(`${sessions}/${s.id}/work-mode`,{version:s.version,workMode},status);}
async function create(h,mode='hybrid'){
  const s=await h.request(sessions,{projectId:h.projectId});
  assert.equal(s.workMode,'hybrid');
  return mode==='hybrid'?s:change(h,s,mode);
}
async function send(h,s,content){await h.request(`${sessions}/${s.id}/messages`,{content});return h.idle(s.id);}

test('HTTP modes persist before the first turn, reject stale versions and enforce model tool boundaries',async t=>{
  let decision=finish,seen;
  const h=await startDeliveryFixture({startupMs:30000,runtimeEntries:fakeEntries,decide(ctx,state){seen=ctx;if(state.called)return finish;state.called=true;return decision;}});
  t.after(()=>h.close());
  const parent=await create(h),other=await create(h);
  await change(h,parent,['solo'],400);
  const solo=await change(h,parent,'solo');
  assert.equal(solo.version,parent.version+1);
  await change(h,parent,'manager',400);
  await h.restart();
  assert.equal((await h.request(`${sessions}/${solo.id}`)).workMode,'solo');
  assert.equal((await h.request(`${sessions}/${other.id}`)).workMode,'hybrid');
  for(const [mode,tools] of [['solo',['delegate_subagent','delegate','send_bot_message']],['manager',['write_file','run_command','run_check','configure_agents','configure_verification','remember','skill_file_write','mcp_shell','send_bot_message','delegate_subagent','delegate']]]){
    for(const name of tools){
      const s=await create(h,mode);
      decision=name==='delegate'?delegate:tool(name,{path:'denied.txt',content:'no'});
      const result=await send(h,s,'attempt '+name);
      assert.equal(seen.workMode,mode);
      assert.deepEqual(seen.context.subagents,[]);
      assert.equal(result.status,'attention',name);
      assert.equal(result.pending,null);
      assert.equal(result.child_session_id,null);
      assert(!result.events.some(e=>e.kind==='tool_started'));
      assert.match(result.events.find(e=>e.kind==='answer').body.content,/模式|协作设置/);
    }
  }
  decision=tool('run_command',{executable:'Z:/missing-fixture/codex.exe',args:[]});
  const direct=await send(h,await create(h,'solo'),'绕过目录');
  assert.equal(direct.status,'attention');
  assert(!direct.events.some(e=>e.kind==='tool_started'));
  assert.equal((await h.request('/api/snapshot')).runs.length,0);
  await assert.rejects(readFile(join(h.project,'denied.txt')),{code:'ENOENT'});
  decision=tool('search_tools',{query:'delegate'});
  const read=await send(h,await create(h,'manager'),'查看可用工具');
  assert.equal(read.status,'completed');
  assert.deepEqual(read.events.find(e=>e.kind==='tool_result').body.result.tools,[]);
  assert.match(seen.delegationUnavailable,/授权.*验收/);
  decision=tool('delegate_subagent',{goal:'read',requirements,runtime:'amp'});
  const temp=await send(h,await create(h),'只读委派');
  assert(!seen.context.subagents.some(item=>['amp','omp','antigravity'].includes(item.runtime)));
  assert.equal(temp.status,'attention');
  assert(!temp.events.some(e=>e.kind==='tool_started'));
  assert.match(temp.events.find(e=>e.kind==='tool_result').body.error,/显式授权/);
  const workflow='/api/projects/'+h.projectId+'/workflow';
  decision=tool('configure_agents',{runtimes:['codex'],checks:[{id:'unit',args:['check.cjs'],timeoutMs:5000}]});
  const setup=await send(h,await create(h),'直接构造项目授权请求');
  assert.equal(setup.pending.tool,'configure_agents');
  assert.equal((await h.request(workflow)).enabled,false);
  await change(h,setup,'manager',400);
  await h.restart();
  await h.request(sessions+'/'+setup.id+'/reply',{version:setup.version,requestId:setup.pending.id,approved:false});
  await h.idle(setup.id);
  assert.equal((await h.request(workflow)).enabled,false);
  await h.request('/api/permissions',{projectId:h.projectId,subject:'apix',mode:'ask_approval',version:1});
  decision=tool('write_file',{path:'denied.txt',content:'no'});
  const pending=await send(h,solo,'请求审批');
  assert.equal(pending.pending.tool,'write_file');
  await change(h,pending,'manager',400);
  await h.request(`${sessions}/${solo.id}/reply`,{requestId:pending.pending.id,version:pending.version,approved:false});
  await h.idle(solo.id);
  await assert.rejects(readFile(join(h.project,'denied.txt')),{code:'ENOENT'});
});

test('stable saving prefix drops discovered write tools when switching modes and explains missing authorization',async t=>{
  let seen;
  const h=await startDeliveryFixture({startupMs:30000,decide(ctx){
    seen=ctx;
    if(ctx.workMode==='manager')return delegate;
    if(!ctx.history.some(e=>e.kind==='tool_result'))return tool('search_tools',{query:'write_file'});
    return finish;
  }});
  t.after(()=>h.close());
  const s=await create(h);
  await h.request(sessions+'/'+s.id+'/optimization',{version:s.version,mode:'saving',promptStrategy:'stable-prefix-v1',promptSettingsVersion:s.promptSettingsVersion});
  const discovered=await send(h,s,'查找写入工具');
  assert(seen.availableDiscoveredTools.some(t=>t.name==='write_file'));
  const manager=await change(h,discovered,'manager');
  const blocked=await send(h,manager,'请求团队执行');
  assert.equal(seen.workMode,'manager');
  assert.equal(blocked.status,'attention');
  assert(!seen.availableDiscoveredTools.some(t=>t.name==='write_file'));
  assert.match(seen.delegationUnavailable,/授权.*验收命令.*协作设置/);
  assert.equal(blocked.child_session_id,null);
});

// Two independent workers, then a dependent module, followed by the host's integration task.
const modules=['alpha','beta','summary'].map((id,i)=>({id,name:id,paths:[id+'.txt'],dependsOn:i===2?['alpha','beta']:[],risk:'low',difficulty:2,
  workload:{inputTokens:1000,outputTokens:500,calls:1},interfaces:[],dataStructures:[],acceptance:['文件内容正确'],checkIds:[id]}));
async function team(t,maxRepairs=1){
  const serverEnv={...fakeEntries};
  const h=await startDeliveryFixture({startupMs:30000,idleMs:90000,serverEnv,async setup(project){
    const worker=join(project,'..','worker.mjs');serverEnv.APIX_CODEX_ENTRY=worker;
    await writeFile(worker,`import {writeFileSync,readFileSync} from 'node:fs';
      let prompt='';for await(const chunk of process.stdin)prompt+=chunk;
      const markers=prompt.match(/PRIVATE_ROLE_[a-f0-9-]+/g)??[];
      writeFileSync(new URL('./'+process.env.APIX_RUN_ID+'.json',import.meta.url),JSON.stringify(markers));
      const id=prompt.match(/fixture-module-(alpha|beta|summary)/)?.[1];
      if(id){
        if(id==='summary')for(const dep of ['alpha','beta'])if(readFileSync(dep+'.txt','utf8')!==dep)throw Error('missing dependency');
        await new Promise(resolve=>setTimeout(resolve,2000));
        writeFileSync(id+'.txt',id==='alpha'&&!prompt.includes('ApiX 修复任务')?'bad':id);
      }
      console.log(JSON.stringify({type:'item.completed',item:{type:'agent_message',text:'fixture result'}}));
      console.log(JSON.stringify({type:'turn.completed',usage:{input_tokens:10,output_tokens:10}}));`);
    for(const {id} of modules)await writeFile(join(project,id+'.mjs'),`import {readFileSync} from 'node:fs';import assert from 'node:assert/strict';assert.equal(readFileSync('${id}.txt','utf8'),'${id}');`);
    const git=(...args)=>execFileSync('git',args,{cwd:project,stdio:'ignore'});
    git('init');git('add','*.mjs');git('-c','user.name=Fixture','-c','user.email=test@example.invalid','commit','-m','fixture checks');
  }});
  t.after(()=>h.close());
  const employees=[];
  for(const name of ['A','B']){
    const {id}=await h.request('/api/employees',{name,runtime:'codex',role:'实现'});
    await h.request(`/api/employees/${id}/capabilities`,{version:0,model:'fixture-model',reasoningLevel:3,contextTokens:32000});
    employees.push({id,version:0});
  }
  const project=`/api/projects/${h.projectId}`;
  await h.request(project+'/workflow',{version:0,enabled:true,approved:true,managerVersion:1,employees});
  await h.request(project+'/autonomy',{version:0,enabled:true,approved:true,maxRepairs,maxMinutes:10,maxRunMinutes:5,checkpointMinutes:1,autoReassign:false,taskCapMinor:null,checks:modules.map(({id})=>({id,args:[id+'.mjs'],timeoutMs:5000}))});
  const prompts=[];let invalid=false;
  const model=createServer(async(req,res)=>{
    let raw='';for await(const chunk of req)raw+=chunk;
    const prompt=JSON.parse(raw).messages.at(-1).content;prompts.push(prompt);
    let answer;
    if(prompt.startsWith('APIX_CONNECTION_TEST'))answer={nonce:prompt.match(/"nonce":"([^"]+)"/)[1]};
    else if(prompt.startsWith('APIX_AGENT_LOOP_JSON')){
      const ctx=assistantPromptContext(prompt);
      answer=ctx.context.child||ctx.history.some(e=>e.kind==='delegation_result')?finish:delegate;
    }else if(prompt.startsWith('APIX_ARCHITECTURE_JSON'))answer={summary:'frozen modules',modules:invalid?[]:modules};
    else if(prompt.startsWith('APIX_PLAN_JSON'))answer={steps:modules.map(({id},i)=>({moduleId:id,prompt:'fixture-module-'+id,employeeId:employees[i%2].id,dependsOn:i===2?[0,1]:[]}))};
    else if(prompt.startsWith('APIX_QUALITY_JSON'))answer={passed:true,findings:[]};
    else {res.writeHead(400);res.end('{}');return;}
    res.setHeader('Content-Type','application/json');res.end(JSON.stringify({choices:[{finish_reason:'stop',message:{content:JSON.stringify(answer)}}]}));
  });
  await new Promise(r=>model.listen(0,'127.0.0.1',r));t.after(()=>{model.closeAllConnections();model.close();});
  await h.request('/api/manager/settings',{baseUrl:`http://127.0.0.1:${model.address().port}/v1`,model:'fixture-model',apiType:'openai-completions',apiKeyEnv:''});
  return {...h,prompts,employees,setInvalid(value){invalid=value;}};
}

test('failed acceptance stops false completion and reports the affected task for intervention',{timeout:120000},async t=>{
  const h=await team(t,0);
  const parent=await create(h,'manager'),path=sessions+'/'+parent.id;
  await h.request(path+'/messages',{content:'验收失败时停止'});
  let blocked;
  for(let i=0;i<400;i++){
    const s=await h.request(path);
    assert.notEqual(s.status,'completed');
    if(s.status==='attention'&&!s.busy){blocked=s;break;}
    await delay(200);
  }
  assert(blocked?.child_session_id);
  assert.match(blocked.childAttention.reason,/修复上限/);
  assert(blocked.childAttention.taskId&&blocked.childAttention.reason.includes(blocked.childAttention.taskId));
  assert(blocked.events.some(e=>e.kind==='supervision_event'));
  assert(blocked.events.some(e=>e.kind==='delegation_blocked'));
  assert(!blocked.events.some(e=>e.kind==='delegation_result'));
  await change(h,blocked,'hybrid',400);
  await h.request(path+'/stop',{});
});

test('stopping a queued manager plan cancels every task and releases the conversation only after stop',async t=>{
  const h=await team(t);
  await h.request('/api/projects/'+h.projectId+'/execution',{version:0,paused:true});
  const s=await send(h,await create(h,'manager'),'生成排队计划');
  assert.equal(s.status,'waiting_agents');
  await change(h,s,'solo',400);
  const path=sessions+'/'+s.id;
  await h.request(path+'/stop',{});
  let stopped=await h.request(path);
  for(let i=0;i<100&&stopped.child_session_id;i++){await delay(100);stopped=await h.request(path);}
  assert.equal(stopped.status,'stopped');assert.equal(stopped.child_session_id,null);
  const child=await h.request('/api/coordination/sessions/'+s.child_session_id);
  assert.equal(child.tasks.length,4);assert(child.tasks.every(task=>task.status==='cancelled'));
  assert.equal((await h.request('/api/snapshot')).runs.length,0);
  assert.equal((await change(h,stopped,'solo')).workMode,'solo');
});

test('HTTP manager delegates an authorized parallel DAG, supervises dependencies, repairs and integrated acceptance',{timeout:240000},async t=>{
  const h=await team(t);
  // 已授权旧员工补充角色指令，保留原能力、身份及授权。
  for(const r of await h.request('/api/team-roles')){
    await h.request(`/api/employees/${r.id}`,{...r,enabled:true,profile:{version:r.version,tags:r.tags,rolePrompt:`PRIVATE_ROLE_${r.id}`}});
  }
  h.setInvalid(true);
  const failed=await send(h,await create(h,'manager'),'检查规划失败');
  assert.equal(failed.status,'attention');assert.equal(failed.child_session_id,null);
  assert.match(JSON.stringify(failed.events.slice(-3)),/规划失败/);
  assert.equal((await h.request('/api/snapshot')).runs.length,0);
  await change(h,failed,'hybrid');
  h.setInvalid(false);
  const parent=await create(h,'manager'),path=sessions+'/'+parent.id;
  await h.request(path+'/messages',{content:'执行并验收所有模块'});
  let parallel=false,checked=false,final;
  const until=Date.now()+220000;
  while(Date.now()<until){
    const s=await h.request(path);
    if(!s.busy&&['completed','attention','waiting_user'].includes(s.status)){final=s;break;}
    if(s.child_session_id){
      if(!checked){await change(h,s,'solo',400);checked=true;}
      const child=await h.request('/api/coordination/sessions/'+s.child_session_id);
      if(child.tasks.filter(task=>task.status==='running').length>=2)parallel=true;
    }
    await delay(200);
  }
  assert.equal(final?.status,'completed',JSON.stringify(final?.events.slice(-5)).slice(-2500));
  assert(parallel);assert(checked);
  assert.equal(final.child_session_id,null);
  const results=final.events.filter(e=>e.kind==='delegation_result');assert.equal(results.length,1);
  const result=results[0].body;
  assert.equal(result.tasks.length,4);assert.equal(result.dependencies.length,5);
  assert.deepEqual(result.tasks.map(t=>t.moduleId).sort(),['alpha','beta','integration','summary']);
  assert(result.tasks.every(task=>task.status==='accepted'&&h.employees.some(e=>e.id===task.employee_id)));
  assert.equal(result.autonomy.state,'completed');assert.equal(result.autonomy.repairs.length,1);
  assert(result.autonomy.checks.some(c=>c.status==='failed'));assert(result.autonomy.checks.some(c=>c.status==='passed'));
  const {tasks,runs}=await h.request('/api/snapshot');
  const dispatched=new Set();
  for(const run of runs){
    const task=tasks.find(t=>t.id===run.task_id);
    const markers=JSON.parse(await readFile(join(h.dir,run.id+'.json'),'utf8'));
    assert.deepEqual(markers,[`PRIVATE_ROLE_${task.employee_id}`]);
    dispatched.add(task.employee_id);
  }
  assert.deepEqual(dispatched,new Set(h.employees.map(e=>e.id)));
  assert.ok(h.prompts.every(p=>!p.includes('PRIVATE_ROLE_')));
  const prompt=h.prompts.find(p=>p.startsWith('APIX_AGENT_LOOP_JSON'));
  assert.match(prompt,/"name":"delegate"/);
  assert.doesNotMatch(prompt,/"name":"(?:write_file|configure_agents|delegate_subagent|run_command|verify)"/);
});
