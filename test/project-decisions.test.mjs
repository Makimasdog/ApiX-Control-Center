import assert from 'node:assert/strict';
import {test} from 'node:test';
import {DatabaseSync} from 'node:sqlite';
import {createProjectMemory} from '../dist/src/assistant/project-memory.js';
import {startDeliveryFixture} from './delivery-fixture.mjs';

const input={version:0,scope:'project',title:'包管理器',value:'pnpm',source:'会议纪要 #42',reason:'沿用锁文件',expiresAt:null};
test('project decisions respect expiry, version, source, scope and recall boundaries',t=>{
  const db=new DatabaseSync(':memory:');t.after(()=>db.close());
  db.exec("CREATE TABLE projects(id TEXT PRIMARY KEY); INSERT INTO projects VALUES ('p'),('q')");
  let at='2026-12-01T00:00:00.000Z';
  const store={db,now:()=>at,row:(sql,...args)=>db.prepare(sql).get(...args),rows:(sql,...args)=>db.prepare(sql).all(...args)};
  const memory=createProjectMemory(store),api=memory.decisions;
  const [d]=api.save('p',input);
  assert.deepEqual(api.list('q'),[]);
  assert.throws(()=>api.save('q',d),/不存在/);
  assert.throws(()=>api.save('p',{...d,version:0}),/版本/);
  assert.throws(()=>api.save('p',{...d,scope:'task'}),/范围/);
  assert.throws(()=>api.save('p',{...d,source:''}),/字段/);
  assert.throws(()=>api.save('p',{...d,reason:'password=exampleOnly'}),/敏感/);
  assert.throws(()=>api.save('p',{...d,expiresAt:'2026-02-31T00:00:00.000Z'}),/时间/);
  assert.throws(()=>api.save('p',input),/同名/);
  const ctx=(query,project='p',agent='assistant')=>memory.context(project,query,'s',agent).projectDecisions;
  assert.equal(ctx('','q'),undefined);
  assert.equal(ctx('pnpm','p','worker'),undefined);
  for(const query of ['改用 npm 吗？','包管理器=npm','决策：包管理器=pnpm','决策：别的=npm'])assert.deepEqual(ctx(query).conflicts,[]);
  assert.equal(memory.usage('p')[0].note_id,d.id);
  const expiresAt='2026-12-02T00:00:00.000Z';
  api.save('p',{...d,value:'npm',expiresAt});
  assert.equal(ctx('').active[0].version,2);
  assert(!JSON.stringify(ctx('')).includes('pnpm'));
  memory.saveSettings('p',{version:0,enabled:false});assert.equal(ctx(''),undefined);
  memory.saveSettings('p',{version:1,enabled:true});at=expiresAt;
  assert.equal(ctx('决策：包管理器=yarn'),undefined);
  assert.equal(api.list('p')[0].expired,true);
  assert.equal(api.list('p')[0].history[0].value,'pnpm');
});

test('HTTP persists revisions and pauses before inference, then injects only active references',async t=>{
  const seen=[];
  const app=await startDeliveryFixture({startupMs:30000,decide(ctx){seen.push(ctx);return {action:'finish',outcome:'completed',message:'已核对'};}});
  t.after(()=>app.close());
  const {projectId,request}=app,path=`/api/projects/${projectId}/decisions`;
  assert.equal((await fetch(app.origin+path)).status,401);
  assert.equal((await fetch(app.origin+path,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(input)})).status,401);
  const [d]=await request(path,input);
  await request(path,{...d,reason:'新版锁文件'});
  await request(path,{...input,title:'过期记录',value:'expired-marker',expiresAt:'2000-01-01T00:00:00.000Z'});
  await app.restart();
  const [current]=await request(path);
  assert.equal(current.history[0].reason,input.reason);
  const pending=[];
  for(const [name,eol] of [['LF','\n'],['CRLF','\r\n']]){
    const session=await request('/api/assistant/sessions',{projectId}),base='/api/assistant/sessions/'+session.id;
    await request(base+'/messages',{content:['请检查依赖','决策：包管理器=npm','说明改动'].join(eol)});
    const waiting=await app.idle(session.id);
    assert.equal(waiting.status,'waiting_user',name);
    assert.equal(seen.length,0,name);
    assert.match(waiting.pending.question,/pnpm.*npm/,name);
    pending.push({base,waiting});
  }
  for(const {base,waiting} of pending){
    await request(base+'/reply',{version:waiting.version,requestId:waiting.pending.id,selected:[waiting.pending.options[1]]});
    assert.equal((await app.idle(waiting.id)).status,'completed');
  }
  assert.equal(seen.length,2);
  assert.equal(seen[0].projectDecisions.authority,'reference_only');
  assert.deepEqual(seen[0].projectDecisions.active.map(d=>[d.id,d.version,d.reason]),[[d.id,2,'新版锁文件']]);
  assert(!JSON.stringify(seen[0]).includes('expired-marker'));
  assert.match(JSON.stringify(seen[0].history),/本轮按消息中的新值/);
  assert.equal((await request(path))[0].value,'pnpm');
});
