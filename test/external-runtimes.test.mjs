import {test} from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {resolve,join} from 'node:path';
import {mkdtempSync,mkdirSync,writeFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {createRuntimeAdapters} from '../dist/src/agents/runtime-adapters.js';
import {createRuntimeController} from '../dist/src/agents/runtime-controller.js';
import {openCliRuntime} from '../dist/src/agents/cli-runtime.js';
import {startDeliveryFixture} from './delivery-fixture.mjs';
import {setTimeout as wait} from 'node:timers/promises';

test('通过任务 API 使用内置 ACP 运行时并读取各自的实际回传用量',{timeout:100000},async()=>{
  const simulated=resolve('test/fake-acp-agent.mjs');
  const app=await startDeliveryFixture({legacy:true,startupMs:30000,runtimeEntries:{APIX_OMP_ENTRY:simulated,APIX_ANTIGRAVITY_ENTRY:simulated}});
  try {
    for(const runtime of ['omp','antigravity']){
      const employeeId=(await app.request('/api/employees',{name:`测试 ${runtime}`,runtime,role:'验证'})).id;
      await app.request('/api/permissions',{projectId:app.projectId,subject:employeeId,mode:'full_access',version:0});
      const {taskId}=await app.request('/api/tasks',{projectId:app.projectId,employeeId,prompt:'模拟执行'});
      let details;
      for(let i=0;i<180;i++){
        details=await app.request(`/api/tasks/${taskId}/details`);
        if(['completed','failed','blocked','cancelled'].includes(details.task.status))break;
        await wait(100);
      }
      assert.equal(details.task.status,'completed',`${runtime} ${details.task.status}`);
      const id=details.runs[0].id;
      assert.equal((await app.request(`/api/runs/${id}/runtime`)).backend,'acp');
      const row=(await app.request(`/api/employees/${employeeId}/details`)).runs.find(r=>r.id===id);
      assert.deepEqual([row.input_tokens,row.output_tokens],[14,7]);
    }
  } finally {await app.close();}
});

function fixture(t,find=()=>process.execPath){
  const db=new DatabaseSync(':memory:');
  t.after(()=>db.close());
  for(const key of ['APIX_OMP_ENTRY','APIX_ANTIGRAVITY_ENTRY','APIX_AMP_ENTRY']){
    const original=process.env[key];
    delete process.env[key];
    t.after(()=>{if(original!==undefined)process.env[key]=original;else delete process.env[key];});
  }
  const store={db,row:(q,...p)=>db.prepare(q).get(...p),rows:(q,...p)=>db.prepare(q).all(...p),now:()=>new Date().toISOString()};
  return {store,adapters:createRuntimeAdapters(store,find)};
}

test('existing custom IDs retain their original commands, format and mailbox',t=>{
  const {store,adapters}=fixture(t);
  assert.deepEqual(adapters.catalog().map(c=>c.id),['pi','codex','claude','gemini','opencode','kimi','omp','antigravity','amp']);
  for(const id of ['amp','omp','antigravity']){
    assert.throws(()=>adapters.register({id}),/内置/);
    store.db.prepare('INSERT INTO apix_adapters VALUES (?,?,?,?,?,?)').run(id,'Custom',process.execPath,'["custom.js"]','jsonl',1);
    assert.deepEqual(adapters.command(id),{executable:process.execPath,prefix:['custom.js']});
    assert.deepEqual(adapters.args(id,true,false),[]);
    assert.equal(adapters.format(id),'jsonl');
    const entries=adapters.catalog().filter(c=>c.id===id);
    assert.equal(entries.length,1);
    assert.equal(entries[0].mailbox,true);
  }
});

test('Windows discovery resolves native binaries and a pinned Bun script without executing shims',{skip:process.platform!=='win32'},t=>{
  const dir=mkdtempSync(join(tmpdir(),'apix external '));
  const local=process.env.LOCALAPPDATA;
  process.env.LOCALAPPDATA=dir;
  t.after(()=>{if(local===undefined)delete process.env.LOCALAPPDATA;else process.env.LOCALAPPDATA=local;rmSync(dir,{force:true,recursive:true});});
  const {adapters}=fixture(t,name=>join(dir,name+'.cmd'));
  for(const id of ['omp','amp','antigravity'])assert.equal(adapters.command(id),null);
  const bun=join(dir,'bun.exe'),script=join('.omp-runtime','19.4.9','package','dist','cli.js');
  for(const folder of ['magpie-agy-cli',join(script,'..'),'node_modules/@sourcegraph/amp/bin'])mkdirSync(join(dir,folder),{recursive:true});
  for(const file of ['magpie-agy-cli/agy.exe',script,'bun.exe','node_modules/@sourcegraph/amp/bin/amp.exe','amp.cmd'])writeFileSync(join(dir,file),'');
  writeFileSync(join(dir,'node_modules/@sourcegraph/amp/package.json'),JSON.stringify({bin:{amp:'bin/amp.exe'}}));
  writeFileSync(join(dir,'omp.cmd'),`@echo off\r\n"${bun}" "%~dp0${script}" %*\r\n`);
  assert.deepEqual(adapters.command('omp'),{executable:bun,prefix:[join(dir,script),'--mode','acp'],protocol:'acp'});
  assert.equal(adapters.command('amp').executable,join(dir,'node_modules/@sourcegraph/amp/bin/amp.exe'));
  assert.equal(adapters.command('antigravity').executable,join(dir,'magpie-agy-cli/agy.exe'));
  writeFileSync(join(dir,'omp.cmd'),'@echo unsupported');
  assert.equal(adapters.command('omp'),null);
});

for(const runtime of ['omp','antigravity'])test(`${runtime} uses ACP with read-only refusal, approval and persisted usage`,{timeout:30000},async t=>{
  const {store,adapters}=fixture(t,name=>name===(runtime==='omp'?'omp':'agy')?process.execPath:null);
  const command=adapters.command(runtime);
  assert.deepEqual(command.prefix,runtime==='omp'?['--mode','acp']:['acp']);
  command.prefix.unshift(resolve('test/fake-acp-agent.mjs'));
  store.db.exec(`CREATE TABLE employees(id TEXT PRIMARY KEY,runtime TEXT,deleted_at TEXT);
    CREATE TABLE tasks(id TEXT PRIMARY KEY,employee_id TEXT,status TEXT);
    CREATE TABLE runs(id TEXT PRIMARY KEY,task_id TEXT,status TEXT,started_at TEXT);
    CREATE TABLE agent_messages(id TEXT PRIMARY KEY,status TEXT);
    CREATE TABLE agent_acp_session_imports(task_id TEXT,employee_id TEXT,source_task_id TEXT,native_session_id TEXT,cwd TEXT,provider_command TEXT,provider_args_json TEXT,provider_version INTEGER);
    CREATE TABLE apix_run_usage(run_id TEXT PRIMARY KEY,input_tokens INTEGER,output_tokens INTEGER,cached_tokens INTEGER,source TEXT,updated_at TEXT);
    INSERT INTO tasks VALUES ('t','e','running');`);
  store.db.prepare('INSERT INTO employees VALUES (?,?,NULL)').run('e',runtime);
  store.db.prepare('INSERT INTO runs VALUES (?,?,?,?)').run('r','t','running',store.now());
  const controller=createRuntimeController(store);
  controller.setHooks({snapshot:()=>({runtime}),assert:()=>{},record:()=>{}});
  const input={command,args:adapters.args(runtime,false,false),format:adapters.format(runtime),cwd:process.cwd(),env:process.env,runtime,prompt:'普通任务',runId:'r',fullAccess:false};
  assert.throws(()=>controller.open({...input,readOnly:true},'e'),/只读/);
  const handle=controller.open(input,'e');
  t.after(()=>handle.close());
  assert.equal(controller.details('r').backend,'acp');
  let output='',approved=false,outcome;
  for await(const event of handle.events){
    if(event.kind==='runtime'){
      controller.observe('r',event.name,event.payload);
      if(event.name==='interaction.opened'){
        assert.equal(controller.details('r').phase,'waiting_approval');
        const saved=store.row('SELECT * FROM agent_runtime_interactions');
        await controller.interactions.answer('r',saved.id,{requestId:'test-approve',expectedPermissionVersion:saved.permission_version,answer:{decision:'approve'}});
        approved=true;
      }
    }
    if(event.kind==='output')output+=event.text;
    if(event.kind==='closed'){outcome=event.outcome;controller.finish('r',outcome,event.evidence);}
  }
  assert.ok(approved);
  assert.match(output,/通过/);
  assert.equal(outcome,'completed');
  const usage=store.row('SELECT * FROM apix_run_usage');
  assert.deepEqual([usage.input_tokens,usage.output_tokens,usage.cached_tokens],[14,7,3]);
});

function ampInput(t,program){
  const {adapters}=fixture(t);
  const command=adapters.command('amp');
  command.prefix.push('-e',program,'--');
  return {command,args:adapters.args('amp',true,false),cwd:process.cwd(),env:process.env,runtime:'amp',format:adapters.format('amp'),prompt:'多行\n输入 & %',runId:'run',fullAccess:true};
}

test('Amp requires full access and passes the prompt only on stdin',async t=>{
  const input=ampInput(t,"process.stdout.write(JSON.stringify(process.argv.slice(1)));process.stdin.pipe(process.stdout)");
  assert.throws(()=>openCliRuntime({...input,fullAccess:false}),/逐次审批/);
  assert.throws(()=>openCliRuntime({...input,readOnly:true}),/只读/);
  const events=await Array.fromAsync(openCliRuntime(input).events);
  assert.equal(events.filter(e=>e.kind==='output').map(e=>e.text).join(''),'["--execute"]'+input.prompt);
  assert.equal(events.at(-1).code,0);
});

test('Amp preserves stderr and nonzero exit status',async t=>{
  const events=await Array.fromAsync(openCliRuntime(ampInput(t,"process.stdin.resume();console.error('failed');process.exitCode=7")).events);
  assert.ok(events.some(e=>e.kind==='stderr' && e.text.includes('failed')));
  assert.equal(events.at(-1).code,7);
});

test('Amp cancellation closes the process tree',{timeout:15000},async t=>{
  const handle=openCliRuntime(ampInput(t,"console.log('ready');setInterval(()=>{},1000)"));
  t.after(()=>handle.close());
  let closed;
  for await(const event of handle.events){
    if(event.kind==='output')handle.interrupt();
    if(event.kind==='closed')closed=event;
  }
  assert.equal(closed.outcome,'cancelled');
  assert.equal(closed.evidence,'quiescent');
});
