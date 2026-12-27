import {test} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {readFile,writeFile} from 'node:fs/promises';
import {execFileSync} from 'node:child_process';
import {join} from 'node:path';
import {startDeliveryFixture} from './delivery-fixture.mjs';
async function until(read){const end=Date.now()+30000;while(Date.now()<end){const result=await read();if(result)return result;await new Promise(r=>setTimeout(r,50));}throw Error('recovery fixture deadline');}
for (const manual of [false,true]) test(manual ? '主动接力保留计划工作区与历史运行，验收后推进依赖' : 'failed employee is automatically reassigned with its workspace preserved and DAG waits for acceptance',{timeout:90000},async()=>{
 const marker='REMOVED_'+randomUUID();
 let primary,alternate;
 const h=await startDeliveryFixture({startupMs:30000,requestMs:30000,runtimeEntries:{APIX_SUPERVISION_TICK_MS:manual?'120000':'1000'},plan:()=>({steps:[{employeeId:primary,prompt:'first module',dependsOn:[]},{employeeId:alternate,prompt:'dependent module',dependsOn:[0]}]}),setup:async project=>{
  await writeFile(join(project,'README.md'),'recovery fixture');for(const args of [['init'],['config','user.name','Fixture'],['config','user.email','test@example.invalid'],['add','README.md'],['commit','-m','fixture']])execFileSync('git',args,{cwd:project,stdio:'ignore'});
 }});
 try{
  const received=join(h.dir,'received.txt');
  const worker=join(h.dir,'worker.mjs'),release=join(h.dir,'release');
  await writeFile(worker,`import{writeFileSync,readFileSync,existsSync}from'node:fs';import{setTimeout as delay}from'node:timers/promises';let prompt='';process.stdin.on('data',c=>prompt+=c);process.stdin.on('end',async()=>{if(process.argv[2]==='bad'){writeFileSync('partial.txt','preserved');process.stderr.write('expected 2 but received 3');process.exitCode=1;return;}if(existsSync('partial.txt'))writeFileSync(${JSON.stringify(received)},prompt);while(!existsSync(${JSON.stringify(release)}))await delay(50);process.stdout.write('finished '+(existsSync('partial.txt')?readFileSync('partial.txt','utf8'):'dependent'));});`);
  for(const [id,mode]of[['recovery-bad','bad'],['recovery-good','good']])await h.request('/api/adapters',{id,name:id,executable:process.execPath,args:[worker,mode],format:'plain'});
  primary=(await h.request('/api/employees',{name:'first worker',runtime:'recovery-bad',role:'implement'})).id;alternate=(await h.request('/api/employees',{name:'replacement',runtime:'recovery-good',role:'implement'})).id;
  const workflow=await h.request('/api/projects/'+h.projectId+'/workflow');await h.request('/api/projects/'+h.projectId+'/workflow',{version:workflow.version,enabled:true,approved:true,managerVersion:workflow.manager.version,employees:[primary,alternate].map(id=>({id,version:0}))});
  let s=await h.request('/api/coordination/sessions',{projectId:h.projectId,goal:'automatically recover first module then continue dependent '+marker});const base='/api/coordination/sessions/'+s.id;
  for(const[field,value]of Object.entries({scope:'README and partial.txt',constraints:'local files only',deliverable:'two reports',acceptance:'inspect actual run records'}))s=await h.request(base+'/answers',{revision:s.revision,field,value});
  s=await h.request(base+'/confirm',{revision:s.revision});if(s.status==='plan_review')s=await h.request(base+'/dispatch',{planVersion:s.planVersion});assert.equal(s.failures.length,0);
  const failure=await until(async()=>{const state=await h.request(base);return state.tasks[0].status==='failed'&&state;});
  if (manual) {
    const url='/api/tasks/'+failure.tasks[0].id+'/recovery-action';
    const preview=await h.request(url,{action:'relay-preview',employeeId:alternate});
    assert.match(preview.draft,/已改文件[^\n]*\n[^]*partial\.txt/);
    assert.ok(preview.draft.includes(marker));
    assert.match(preview.draft,/inspect actual run records/);
    assert.match(preview.draft,/expected 2 but received 3/);
    const draft=preview.draft.replaceAll(marker,'').replaceAll('first module','当前模块').trim();
    const submission={action:'relay',employeeId:alternate,authorized:true,fingerprint:preview.fingerprint,draft};
    const db=new DatabaseSync(join(h.dir,'data','apix.sqlite'));
    try {
      const setRule=db.prepare('INSERT INTO project_profiles(project_id,constraints,updated_at) VALUES (?,?,?) ON CONFLICT(project_id) DO UPDATE SET constraints=excluded.constraints');
      setRule.run(h.projectId,'限定只读文件',new Date().toISOString());
      assert.equal((await h.request(url,submission,409)).code,'RELAY_STALE');
      setRule.run(h.projectId,'password=blockedFixture',new Date().toISOString());
      const blocked=await h.request(url,{action:'relay-preview',employeeId:alternate},400);
      assert.match(blocked.error,/无法完整外发/);
      assert.doesNotMatch(JSON.stringify(blocked),/blockedFixture/);
      assert.equal((await h.request(base)).tasks[0].status,'failed');
      setRule.run(h.projectId,'',new Date().toISOString());
    } finally { db.close(); }
    const result=await h.request(url,submission);
    assert.equal(result.retriedInPlace,true);
    assert.equal(result.failure,null);
    const state=await h.request(base);
    assert.equal(state.tasks[0].employee_id,alternate);
    assert.ok(state.tasks[0].prompt.includes(preview.source));
    const actual=await until(()=>readFile(received,'utf8').catch(()=>null));
    assert.equal(actual.includes(marker),false,'运行时完整提示词不得恢复已删除的原需求');
    assert.match(preview.mandatory,/local files only/);
    assert.equal(actual.trim(),[preview.source,draft,preview.mandatory].join('\n\n'));
  } else {
  assert.equal(failure.derivedStatus,'queued');assert.equal(failure.tasks[0].recovery.automatic,true);assert.match(failure.tasks[0].result,/expected 2/);assert.equal(failure.tasks[1].status,'queued');
  const repairing=await until(async()=>{const state=await h.request(base);return state.tasks[0].employee_id===alternate&&state.tasks[0].status==='running'&&state.tasks[0].recovery.state==='dispatched'&&state;});
  assert.equal(repairing.tasks[0].recovery.attempts,1);assert.equal(repairing.tasks[1].status,'queued');assert.match(repairing.tasks[0].prompt,/expected 2 but received 3/);
  }
  await writeFile(release,'continue');s=await until(async()=>{const state=await h.request(base);return state.tasks[0].status==='completed'&&state;});assert.equal(s.tasks[0].result,'finished preserved');assert.equal(s.tasks[1].status,'queued');
  const delivery=await h.request('/api/tasks/'+s.tasks[0].id+'/delivery');await h.request('/api/tasks/'+s.tasks[0].id+'/review',{accepted:true,fingerprint:delivery.inspection.fingerprint});
  s=await until(async()=>{const state=await h.request(base);return state.tasks[1].status==='completed'&&state;});assert.equal(s.tasks[0].status,'accepted');
  const details=await h.request('/api/tasks/'+s.tasks[0].id+'/details');assert.equal(details.runs.length,2);assert.equal(details.runs[1].status,'failed');assert.equal(h.calls.length,1);
 }finally{await h.close();}
});
