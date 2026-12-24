import {test} from 'node:test';import assert from 'node:assert/strict';import {writeFileSync,readFileSync,unlinkSync,mkdirSync,symlinkSync} from 'node:fs';import {execFileSync} from 'node:child_process';import {join} from 'node:path';import {codingFixture,finish,action} from './coding-harness.mjs';import {createHash,randomUUID} from 'node:crypto';
import {reviewSnapshot,reviewDiff} from '../dist/src/assistant/assistant-delivery.js';import {deliveryView} from '../dist/web/delivery-view.js';
const hash=s=>createHash('sha256').update(s).digest('hex');
const contract=action('configure_verification',{checks:[{id:'unit',args:['check.cjs'],timeoutMs:5000}],writablePaths:['src']});
async function code(h,...actions){writeFileSync(join(h.root,'src/a.cjs'),'// user pre-existing\nmodule.exports=1;');writeFileSync(join(h.root,'check.cjs'),"require('node:assert/strict').equal(require('./src/a.cjs'),2)");h.queue(contract);(await h.service.message(h.id,{content:'Fix source to 2'}));await h.idle();return h.approve(...actions,action('run_check',{checkId:'unit'}),finish);}
async function decide(h,s,action='accept',requestId=randomUUID(),comment=''){const d=s.review.latestDelivery;return (await h.service.reviewDelivery(h.id,{version:s.version,deliveryId:d.id,deliveryVersion:d.version,action,requestId,comment}));}
test('an explicit task exposes a stable task and a frozen readonly delivery',()=>codingFixture(async h=>{
 h.queue(finish);(await h.service.message(h.id,{content:'新任务：Explain this project'}));const s=await h.idle();assert(s.review.task.id);assert.equal(s.review.latestDelivery.taskId,s.review.task.id);assert.equal(s.review.latestDelivery.status,'awaiting_review');assert.equal(s.review.latestDelivery.requiresVerification,false);
}));
for(const git of [false,true])test(`net changes merge edits, exclude user changes and freeze readable versions (${git?'Git':'non-Git'})`,{timeout:20000},()=>codingFixture(async h=>{
 if(git){execFileSync('git',['init',h.root],{stdio:'ignore'});writeFileSync(join(h.root,'src/user'),'not committed');}
 const s=await code(h,action('write_file',{path:'src/a.cjs',content:'// user pre-existing\nmodule.exports=3;'}),action('write_file',{path:'src/a.cjs',content:'// user pre-existing\nmodule.exports=2;'}));const d=s.review.latestDelivery;assert.equal(d.netChanges.length,1);assert.equal(d.netChanges[0].source,'agent_file_operations');assert(!d.netChanges[0].diff.includes('pre-existing'));assert(d.netChanges[0].diff.includes('-module.exports=1'));assert(!d.netChanges[0].diff.includes('=3'));assert.equal(d.verification.verificationStatus,'verified');
 const before=h.service.deliveryFile(h.id,d.id,{version:d.version,path:'src/a.cjs',side:'before'});assert(before.text.endsWith('=1;'));const accepted=(await decide(h,s,'accept','same'));assert.equal(accepted.acceptanceStatus,'accepted');assert.equal((await decide(h,s,'accept','same')).acceptanceStatus,'accepted');
 writeFileSync(join(h.root,'src/a.cjs'),'external');const expired=(await h.service.details(h.id));assert.equal(expired.review.latestDelivery.status,'stale');assert(expired.review.latestDelivery.historicalAcceptance);assert.equal(expired.acceptanceStatus,'not_accepted');assert(h.service.deliveryFile(h.id,d.id,{version:d.version,path:'src/a.cjs',side:'after'}).text.endsWith('=2;'));
}));
test('reverted edits disappear; command creation/deletion and external edits remain unattributed',{timeout:20000},()=>codingFixture(async h=>{
 writeFileSync(join(h.root,'src/old'),'old');writeFileSync(join(h.root,'src/revert'),'before');h.queue(contract);writeFileSync(join(h.root,'check.cjs'),'process.exit(0)');(await h.service.message(h.id,{content:'work'}));await h.idle();const s=await h.approve(action('write_file',{path:'src/revert',content:'temporary'}),action('write_file',{path:'src/revert',content:'before'}),action('run_command',{executable:'node',args:['-e',"const f=require('node:fs');f.unlinkSync('src/old');f.writeFileSync('src/new','created')"]}),()=>{writeFileSync(join(h.root,'src/external'),'external');return action('run_check',{checkId:'unit'});},finish);const files=s.review.latestDelivery.netChanges;assert.deepEqual(files.map(f=>f.path),['src/external','src/new','src/old']);assert(files.every(f=>f.source==='unattributed_or_external'));assert.equal(files.at(-1).kind,'deleted');
}));
test('requests for changes persist, invalidate old checks and create a second frozen delivery in the same task',{timeout:20000},()=>codingFixture(async h=>{
 let s=await code(h,action('write_file',{path:'src/a.cjs',content:'// user pre-existing\nmodule.exports=2;'}));const first=s.review.latestDelivery,task=s.review.task.id;s=(await decide(h,s,'request_changes','feedback','Add a useful comment'));assert.equal(s.review.latestDelivery.status,'changes_requested');assert.equal(s.verificationStatus,'unverified');assert.equal(s.policy.mode,'full_access');h.queue(action('write_file',{path:'src/a.cjs',content:'// user pre-existing\n// useful comment\nmodule.exports=2;'}),action('run_check',{checkId:'unit'}),finish);(await h.service.message(h.id,{content:'Apply saved feedback'}));s=await h.idle();assert.equal(s.review.task.id,task);assert.equal(s.review.latestDelivery.version,2);assert.equal((await h.service.delivery(h.id,first.id)).feedback[0].comment,'Add a useful comment');assert(h.prompts.at(-1).includes('Add a useful comment'));(await assert.rejects(async ()=>(await h.service.reviewDelivery(h.id,{version:s.version,deliveryId:first.id,deliveryVersion:1,action:'accept',requestId:'old'})),/新交付|变化|审阅/));s=(await decide(h,s));h.restart();assert.equal((await h.service.details(h.id)).acceptanceStatus,'accepted');const next=(await h.service.startTask(h.id,{version:s.version,description:'Task B'}));assert.notEqual(next.review.task.id,task);assert.equal(next.review.latestDelivery,null);h.queue(action('write_file',{path:'src/second',content:'new task'}),action('run_check',{checkId:'unit'}),finish);(await h.service.message(h.id,{content:'second task'}));s=await h.idle();assert.deepEqual(s.review.latestDelivery.netChanges.map(f=>f.path),['src/second']);(await assert.rejects(async ()=>(await h.service.reviewDelivery(h.id,{version:s.version,deliveryId:first.id,deliveryVersion:1,action:'accept',requestId:'cross-task'})),/任务/));
}));
test('stale contract/content, missing evidence, foreign session and failed acceptance writes never accept',{timeout:20000},()=>codingFixture(async h=>{
 let s=await code(h,action('write_file',{path:'src/a.cjs',content:'// user pre-existing\nmodule.exports=2;'}));const d=s.review.latestDelivery,other=(await h.service.create({projectId:'p'}));(await assert.rejects(async ()=>(await h.service.delivery(other.id,d.id)),/不属于/));h.db.exec("CREATE TRIGGER deny_accept BEFORE INSERT ON assistant_events WHEN NEW.kind='delivery_accepted' BEGIN SELECT RAISE(FAIL,'review unavailable');END;");(await assert.rejects(async ()=>(await decide(h,s)),/review unavailable/));assert.equal((await h.service.details(h.id)).acceptanceStatus,'not_accepted');h.db.exec('DROP TRIGGER deny_accept');
 const output=d.verification.checks[0].outputRef,saved=h.db.prepare('SELECT * FROM assistant_outputs WHERE id=?').get(output);h.db.prepare('DELETE FROM assistant_outputs WHERE id=?').run(output);(await assert.rejects(async ()=>(await decide(h,(await h.service.details(h.id)))),/证据/));h.db.prepare('INSERT INTO assistant_outputs VALUES (?,?,?,?,?,?)').run(saved.id,saved.session_id,saved.event_id,saved.body,saved.sha256,saved.created_at);
 writeFileSync(join(h.root,'check.cjs'),'process.exit(0)');(await assert.rejects(async ()=>(await decide(h,(await h.service.details(h.id)))),/契约|变化/));writeFileSync(join(h.root,'src/a.cjs'),'external');(await assert.rejects(async ()=>(await decide(h,(await h.service.details(h.id)))),/变化|契约/));
}));
test('unknown operations and archive prevent acceptance; readiness rejects links and metadata is honest',()=>codingFixture(async h=>{
 h.queue(finish);(await h.service.message(h.id,{content:'新任务：read only'}));let s=await h.idle();h.db.prepare("INSERT INTO assistant_events(session_id,role,kind,body,created_at) VALUES (?,'system','process_unknown','{}',?)").run(h.id,new Date().toISOString());(await assert.rejects(async ()=>(await decide(h,s)),/核对|执行/));h.db.prepare('UPDATE assistant_sessions SET archived_at=? WHERE id=?').run(new Date().toISOString(),h.id);(await assert.rejects(async ()=>(await h.service.delivery(h.id,s.review.latestDelivery.id)),/归档/));
 writeFileSync(join(h.root,'src/binary'),Buffer.from([0,1]));const snapshot=reviewSnapshot(h.root);assert.equal(snapshot.files.find(f=>f.path==='src/binary').detail,'binary');symlinkSync(join(h.root,'src'),join(h.root,'link'),process.platform==='win32'?'junction':'dir');assert.throws(()=>reviewSnapshot(h.root),/链接/);const html=deliveryView({task:{id:'task',description:'<script>x</script>'},latestDelivery:null},false);assert(!html.includes('<script>'));assert(html.includes('&lt;script&gt;'));
}));
test('explicit next task separates a persistent conversation; ordinary clarification retains its task',()=>codingFixture(async h=>{
 writeFileSync(join(h.root,'src/a.cjs'),'module.exports=1');h.queue(finish);(await h.service.message(h.id,{content:'Explain A'}));let s=await h.idle(),first=s.review.task.id;h.queue(finish);(await h.service.message(h.id,{content:'Clarify the explanation'}));s=await h.idle();assert.equal(s.review.task.id,first);(await h.service.startTask(h.id,{version:s.version,description:'Task B'}));assert.notEqual((await h.service.details(h.id)).review.task.id,first);
}));

test('session update failure rolls back acceptance and task creation; request identity cannot change action',()=>codingFixture(async h=>{
 h.queue(finish);(await h.service.message(h.id,{content:'新任务：explain'}));let s=await h.idle();const task=s.review.task.id;
 h.db.exec("CREATE TRIGGER ignore_review_update BEFORE UPDATE ON assistant_sessions BEGIN SELECT RAISE(IGNORE);END;");
 (await assert.rejects(async ()=>(await decide(h,s)),/未确认/));assert.equal((await h.service.details(h.id)).acceptanceStatus,'not_accepted');
 (await assert.rejects(async ()=>(await h.service.startTask(h.id,{version:s.version,description:'must roll back'})),/未确认/));assert.equal((await h.service.details(h.id)).review.task.id,task);
 h.db.exec('DROP TRIGGER ignore_review_update');s=(await decide(h,s,'accept','same-action'));(await assert.rejects(async ()=>(await decide(h,s,'request_changes','same-action','different')),/不匹配/));
}));

test('frozen pages preserve Unicode and credential exclusions; expired logs cannot authorize acceptance',{timeout:20000},()=>codingFixture(async h=>{
 writeFileSync(join(h.root,'src/unicode.txt'),'x'.repeat(5999)+'😀尾');writeFileSync(join(h.root,'.env'),'TOP_SECRET=never-freeze');
 const s=await code(h,action('write_file',{path:'src/a.cjs',content:'// user pre-existing\nmodule.exports=2;'})),d=s.review.latestDelivery;
 const a=h.service.deliveryFile(h.id,d.id,{version:d.version,path:'src/unicode.txt',side:'after'});assert.equal(a.nextOffset,5999);const b=h.service.deliveryFile(h.id,d.id,{version:d.version,path:'src/unicode.txt',side:'after',offset:a.nextOffset});assert.equal(a.text+b.text,'x'.repeat(5999)+'😀尾');
 assert.throws(()=>h.service.deliveryFile(h.id,d.id,{version:d.version,path:'.env',side:'after'}),/范围/);
 (await decide(h,s));const refs=d.verification.checks.flatMap(c=>[c.log.stdoutRef,c.log.stderrRef]);for(const ref of refs)h.db.prepare('UPDATE assistant_outputs SET created_at=? WHERE id=?').run('2000-01-01T00:00:00Z',ref);const expired=(await h.service.details(h.id));assert.equal(expired.acceptanceStatus,'not_accepted');assert(expired.review.latestDelivery.historicalAcceptance);(await assert.rejects(async ()=>(await decide(h,expired)),/过期|证据/));
}));

test('a real post-write evidence failure gates review and a new task after restart',{timeout:20000},()=>codingFixture(async h=>{
 let s=await code(h,action('write_file',{path:'src/a.cjs',content:'// user pre-existing\nmodule.exports=2;'}));(await decide(h,s));
 h.db.exec("CREATE TRIGGER fail_file_evidence BEFORE INSERT ON assistant_events WHEN NEW.kind='file_edit_result' BEGIN SELECT RAISE(FAIL,'file evidence unavailable');END;");
 h.queue(action('write_file',{path:'src/uncertain',content:'actual partial effects'}),finish);(await h.service.message(h.id,{content:'add file'}));s=await h.idle();assert.equal(s.status,'attention');assert(s.events.some(e=>e.kind==='process_unknown'&&e.body.resource==='file_operation'));
 h.db.exec('DROP TRIGGER fail_file_evidence');h.restart();s=(await h.service.details(h.id));assert.equal(s.acceptanceStatus,'not_accepted');assert(s.review.latestDelivery.historicalAcceptance);(await assert.rejects(async ()=>(await decide(h,s)),/核对|执行|安全/));(await assert.rejects(async ()=>(await h.service.startTask(h.id,{version:s.version,description:'unsafe new task'})),/核对|执行|安全/));
}));

for(const mode of ['stop','steer'])test(`asynchronous delivery scanning respects ${mode} before publishing completion`,{timeout:30000},()=>codingFixture(async h=>{
 writeFileSync(join(h.root,'large.dat'),Buffer.alloc(8*1024*1024,120));let timer,pending,failure;
 try{
  const final=await code(h,action('write_file',{path:'src/a.cjs',content:'// user pre-existing\nmodule.exports=2;'}),()=>{
   timer=setInterval(()=>{if(!h.db.prepare("SELECT 1 FROM assistant_events WHERE session_id=? AND kind='delivery_verified' LIMIT 1").get(h.id))return;clearInterval(timer);
    if(mode==='steer'){h.queue({...finish,message:'new completion'});pending=h.service.message(h.id,{content:'先处理这条新要求，再完成交付'});}else pending=h.service.stop(h.id);
    pending.catch(error=>{failure=error;});
   },1);return {...finish,message:'old completion'};
  });
  assert(pending,'the action must interrupt the real production delivery scan');await pending;if(failure)throw failure;
  assert.equal(final.status,mode==='stop'?'stopped':'completed');assert(!final.events.some(e=>e.kind==='answer'&&e.body.content==='old completion'));
  if(mode==='steer')assert(final.events.some(e=>e.kind==='answer'&&e.body.content==='new completion'));
 }finally{clearInterval(timer);}
},{idleMs:25000}));
