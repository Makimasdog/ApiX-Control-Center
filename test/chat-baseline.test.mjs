import {test} from 'node:test';
import assert from 'node:assert/strict';
import {closeSync,existsSync,ftruncateSync,openSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {codingFixture,finish,action} from './coding-harness.mjs';

/** 统计真实工作区快照（含任务基线与最终冻结）次数。 */
const body=e=>typeof e.body==='string'?JSON.parse(e.body):e.body;
const snapshots=h=>h.db.prepare("SELECT COUNT(*) AS n FROM assistant_events WHERE session_id=? AND kind='review_snapshot'").get(h.id).n;

const reflection=`现在要反射调用场景里的另一个方法：

List<String> rerank(String query, List<String> docs)

1. 第 2 步 clazz.getMethod(...) 的参数该怎么写？（注意：Java 泛型在运行时会被擦除，List<String> 传什么 .class？）
2. 如果 rerank 方法在执行时内部抛出了 IllegalArgumentException，你 catch 到 InvocationTargetException e 后，怎么拿到原始的 IllegalArgumentException？
`;
const reply={...finish,message:'clazz.getMethod("rerank", String.class, List.class)，用 e.getCause() 取得原异常。'};
function oversized(h){
  const file=openSync(join(h.root,'large.bin'),'w');
  try{ftruncateSync(file,256*1024*1024+1);}finally{closeSync(file);}
}

test('截图原题：问候后两次 Java 反射咨询及追问均不启动项目扫描，保留真实答复',()=>codingFixture(async h=>{
  oversized(h);
  for(const content of ['你好',reflection,reflection,'泛型在运行期会被擦除吗？','程序执行期间抛出异常，怎么拿到原因？','请解释 JVM 的运行时数据区']){
    h.queue(reply);await h.service.message(h.id,{content});
    const state=await h.idle();
    assert.equal(state.status,'completed',content);
    assert.equal(state.events.at(-1).body.content,reply.message);
    assert.equal(state.needs_verification,0);assert.equal(snapshots(h),0);
    assert(!state.events.some(e=>['task_baseline_required','task_baseline_limited','completion_rejected','completion_unobserved'].includes(e.kind)));
  }
}));

// 用真实的失败流程生成超限和拒绝记录，再把两个输入还原成旧版误判的原题。
async function legacyChat(h){
  oversized(h);
  for(const content of ['你好','请执行检查','请再次执行检查']){
    h.queue(reply);await h.service.message(h.id,{content});await h.idle();
  }
  const old=await h.idle();assert.equal(old.status,'attention');
  assert.equal(old.events.filter(e=>e.kind==='completion_rejected').length,2);
  const update=h.db.prepare("UPDATE assistant_events SET body=json_set(body,'$.content',?) WHERE session_id=? AND id=?");
  for(const e of old.events.filter(e=>e.kind==='message').slice(1))update.run(reflection,h.id,e.id);
  h.restart();
}
for(const path of ['继续追问','显式恢复'])test(`旧版没有工具操作的误拦会话可原地${path}，读取不重放`,()=>codingFixture(async h=>{
  await legacyChat(h);
  const before=await h.service.details(h.id);
  assert.equal(before.status,'attention');assert.equal(before.needs_verification,1);
  assert.equal(before.chatRecoveryAvailable,true);assert.equal(h.prompts.length,3);
  h.queue(reply);
  if(path==='显式恢复'){
    await assert.rejects(h.service.resume(h.id,{version:before.version,confirmed:false}),/确认/);
    await assert.rejects(h.service.resume(h.id,{version:before.version-1,confirmed:true}),/最新版本/);
    await h.service.resume(h.id,{version:before.version,confirmed:true});
  }else await h.service.message(h.id,{content:'重新回答上一个问题'});
  const after=await h.idle();assert.equal(after.status,'completed');assert.equal(after.needs_verification,0);
  assert.equal(after.events.at(-1).body.content,reply.message);assert.equal(h.prompts.length,4);
  assert.equal(after.events.filter(e=>e.kind==='task_baseline_limited').length,2);
  assert.equal(after.events.filter(e=>e.kind==='completion_rejected').length,2);
  assert.equal(after.events.filter(e=>e.kind==='task_started').length,1);
  assert.equal(after.acceptanceStatus,'not_accepted');
  h.queue(reply);await h.service.message(h.id,{content:'请运行测试并修复项目'});
  const engineering=await h.idle();assert.equal(engineering.status,'attention');assert.equal(engineering.needs_verification,1);
}));

for(const command of ['请执行测试，为什么失败？','请运行时钟程序，怎么处理？','请运行时检查代码','新任务：解释运行时异常是什么？','运行时类型是什么？请修改文件并运行测试'])test(`明确工程操作不能被问句豁免：${command}`,()=>codingFixture(async h=>{
  oversized(h);h.queue(finish,reply);await h.service.message(h.id,{content:command});
  const blocked=await h.idle();assert.equal(blocked.status,'attention');assert.ok(!blocked.chatRecoveryAvailable);
  await h.service.message(h.id,{content:reflection});
  const after=await h.idle();assert.equal(after.status,'attention');assert.equal(after.needs_verification,1);
}));

test('实际写入未验收时，概念咨询不能清除既有验证要求',()=>codingFixture(async h=>{
  h.queue(action('write_file',{path:'src/changed.txt',content:'pending'}),finish,reply);
  await h.service.message(h.id,{content:'修改文件'});const before=await h.idle();assert.equal(before.status,'attention');
  await h.service.message(h.id,{content:reflection});const after=await h.idle();
  assert.equal(after.status,'attention');assert.equal(after.needs_verification,1);assert.ok(!after.chatRecoveryAvailable);
}));

test('纯问候及后续普通聊天不扫描工作区也能完成',()=>codingFixture(async h=>{
  writeFileSync(join(h.root,'src/existing.txt'),'existing');
  writeFileSync(join(h.root,'README.md'),'readme');
  h.queue(finish);
  await h.service.message(h.id,{content:'你好！'});
  let s=await h.idle();
  assert.equal(s.status,'completed');
  assert.equal(snapshots(h),0,'纯问候不应冻结或扫描工作区');
  assert(s.events.some(e=>e.kind==='task_baseline_deferred'),'应记录延迟基线凭据');
  assert(!s.events.some(e=>e.kind==='task_baseline'&&body(e).ref),'不应创建真实基线快照');
  assert.equal(s.review.latestDelivery.baselineRef,null);
  h.queue(finish);
  await h.service.message(h.id,{content:'谢谢，今天怎么样'});
  s=await h.idle();
  assert.equal(s.status,'completed');
  assert.equal(snapshots(h),0,'后续普通聊天仍不应扫描工作区');
}));

for(const content of ['只回复：可用。不要调用工具。','请解释一下什么是递归','如何提高睡眠质量？'])test(`超限工作区的普通消息不扫描：${content}`,()=>codingFixture(async h=>{
  const file=openSync(join(h.root,'large.bin'),'w');
  try{ftruncateSync(file,256*1024*1024+1);}finally{closeSync(file);}
  h.queue(finish);
  await h.service.message(h.id,{content});
  const chat=await h.idle();
  assert.equal(chat.status,'completed');
  assert.equal(snapshots(h),0);
  assert(!chat.events.some(e=>['task_baseline_limited','completion_unobserved','completion_rejected'].includes(e.kind)));
  h.queue(finish);
  await h.service.message(h.id,{content:'请问这个项目检查完成了吗？'});
  const project=await h.idle();
  assert.equal(project.status,'attention');
  assert(project.events.some(e=>e.kind==='completion_unobserved'));
}));

test('显式任务即使内容像问候也要建立基线',()=>codingFixture(async h=>{
  h.queue(finish);
  await h.service.message(h.id,{content:'新任务：你好'});
  const state=await h.idle();
  assert(state.review.latestDelivery.baselineRef);
  assert(!state.events.some(e=>e.kind==='task_baseline_deferred'));
}));

test('聊天意外发起写操作时也必须在执行前冻结基线',()=>codingFixture(async h=>{
  h.queue(action('write_file',{path:'src/a.txt',content:'change'}),finish);
  await h.service.message(h.id,{content:'只回复：可用。不要调用工具。'});
  const state=await h.idle();
  assert.equal(state.status,'attention');
  assert(state.events.find(e=>e.kind==='task_baseline').id<state.events.find(e=>e.kind==='tool_started').id);
  assert(state.events.some(e=>e.kind==='completion_rejected'));
}));

test('延迟基线在首次写入前补建并保留交付保护',()=>codingFixture(async h=>{
  writeFileSync(join(h.root,'src/a.cjs'),'module.exports=1;');
  h.queue(finish);
  await h.service.message(h.id,{content:'你好'});
  assert.equal((await h.idle()).status,'completed');
  assert.equal(snapshots(h),0);
  h.queue(action('write_file',{path:'src/a.cjs',content:'module.exports=2;'}),finish);
  await h.service.message(h.id,{content:'现在请修改文件'});
  const s=await h.idle();
  assert.equal(s.status,'attention','有未验证改动仍应被拦下');
  assert.equal(snapshots(h),1);
  const baseline=s.events.find(e=>e.kind==='task_baseline'&&body(e).ref);
  const started=s.events.find(e=>e.kind==='tool_started'&&body(e).tool==='write_file');
  assert(baseline&&started&&baseline.id<started.id,'基线必须先于首个副作用工具开始');
  const ref=body(baseline).ref;
  const saved=h.db.prepare('SELECT body FROM assistant_outputs WHERE id=?').get(ref);
  const frozen=JSON.parse(saved.body).snapshot;
  assert.equal(frozen.files.find(f=>f.path==='src/a.cjs')?.content,'module.exports=1;');
}));

test('延迟基线无法建立时拒绝副作用并记录原因',()=>codingFixture(async h=>{
  h.queue(finish);
  await h.service.message(h.id,{content:'你好'});
  assert.equal((await h.idle()).status,'completed');
  const file=openSync(join(h.root,'large.bin'),'w');
  try{ftruncateSync(file,256*1024*1024+1);}finally{closeSync(file);}
  h.queue(action('write_file',{path:'src/blocked.txt',content:'must not write'}));
  await h.service.message(h.id,{content:'执行修改'});
  const s=await h.idle();
  assert.equal(s.status,'attention');
  assert(!existsSync(join(h.root,'src/blocked.txt')),'基线不可用时不得写入');
  assert(s.events.some(e=>e.kind==='task_baseline_limited'));
},{idleMs:30000}));
