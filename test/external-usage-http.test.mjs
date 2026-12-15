import assert from 'node:assert/strict';
import test from 'node:test';
import {mkdir, mkdtemp, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {startDeliveryFixture} from './delivery-fixture.mjs';

test('本机用量只通过所有者 POST 返回受限周期的汇总，刷新可见新增记录', async t => {
  const home = await mkdtemp(join(tmpdir(), 'apix-usage-http-'));
  t.after(() => rm(home, {recursive:true, force:true}));
  const dir = join(home, '.codex', 'sessions');
  await mkdir(dir, {recursive:true});
  const save = input => writeFile(join(dir,'rollout-api.jsonl'), JSON.stringify({
    type:'event_msg', timestamp:new Date().toISOString(), private:'DO_NOT_RETURN',
    payload:{type:'token_count',info:{last_token_usage:{input_tokens:input,output_tokens:3,cached_input_tokens:2}},
      rate_limits:{primary:{used_percent:20,window_minutes:300,resets_at:Math.floor(Date.now()/1000)+300}}}
  })+'\n');
  await save(9);
  const app = await startDeliveryFixture({serverEnv:{HOME:home,USERPROFILE:home,APIX_OWNER_TOKEN_REQUIRED:'0'}});
  try {
    const path='/api/external-agents/usage', opts={days:1,refresh:false};
    const anon=await fetch(app.origin+path,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(opts)});
    assert.equal(anon.status,401);
    await app.request(path,undefined,405);
    for(const payload of [{days:3,refresh:true},{...opts,refresh:1},{...opts,path:dir},{}]) {
      assert.equal((await app.request(path,payload,400)).code,'INVALID_ARGUMENTS');
    }
    const read=async refresh=>{
      const report=await app.request(path,{...opts,refresh});
      assert.equal(report.days,1);
      assert.ok(!JSON.stringify(report).includes('DO_NOT_RETURN'));
      assert.ok(!JSON.stringify(report).includes('apix-usage-http-'));
      return report.providers.find(row=>row.id==='codex');
    };
    const row=await read(false);
    assert.equal(row.windows[0].usedPercent,20);
    assert.equal(row.total,12);
    await save(25);
    assert.equal((await read(false)).total,12);
    assert.equal((await read(true)).total,28);
  } finally {await app.close();}
});
