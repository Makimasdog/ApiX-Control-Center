import assert from 'node:assert/strict';
import test from 'node:test';
import {mkdir,writeFile,access} from 'node:fs/promises';
import {join} from 'node:path';
import {startDeliveryFixture} from './delivery-fixture.mjs';

test('被动就绪和重扫只读取本地状态，不触发推理或运行新发现的命令',async t=>{
  const app=await startDeliveryFixture({startupMs:30000});
  t.after(()=>app.close());
  const bin=join(app.dir,'bin'),marker=join(bin,'executed');
  await mkdir(bin);
  const readiness=await app.request('/api/readiness?passive=1&projectId='+app.projectId);
  assert.match(readiness.checks.find(c=>c.id==='project').message,/Git 状态未核实/);
  assert.match(readiness.checks.find(c=>c.id==='model').message,/尚无验证结果/);
  const catalog=await app.request('/api/runtimes/scan',{});
  assert.equal(catalog.find(r=>r.id==='codex').available,true);
  const {agentConnections}=await app.request('/api/snapshot');
  const agent=agentConnections.find(a=>a.id==='runtime:codex');
  assert.equal(typeof agent.modelConfigured,'boolean');
  assert.equal(Object.hasOwn(agent,'apiKey'),false);
  assert.deepEqual(app.calls,[]);
  await writeFile(join(bin,'probe.mjs'),`import {writeFileSync} from 'node:fs';writeFileSync(${JSON.stringify(marker)},'unexpected');`);
  await app.request('/api/adapters',{id:'probe',name:'离线夹具',executable:process.execPath,args:[join(bin,'probe.mjs')],format:'plain'});
  assert.equal((await app.request('/api/runtimes/scan',{})).find(r=>r.id==='probe').available,true);
  await assert.rejects(access(marker),{code:'ENOENT'});
  assert.deepEqual(app.calls,[]);
});
