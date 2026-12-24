import {test} from 'node:test';
import assert from 'node:assert/strict';
import {once} from 'node:events';
import {setTimeout as delay} from 'node:timers/promises';
import WebSocket from 'ws';
import {startDeliveryFixture} from './delivery-fixture.mjs';

test('owner-only project PTY validates access, environment, input, revocation and disconnect', {timeout:60000},async t=>{
  const h=await startDeliveryFixture({startupMs:25000,serverEnv:{APIX_OWNER_TOKEN_REQUIRED:'0'}});
  const sockets=[];
  t.after(async()=>{for(const ws of sockets) ws.terminate(); await h.close();});
  const headers={Origin:h.origin,Authorization:'Bearer '+process.env.APIX_OWNER_TOKEN};
  function connect(overrides={},suffix='',id=h.projectId) {
    const ws=new WebSocket(`${h.origin.replace('http:','ws:')}/api/projects/${id}/terminal${suffix}`,{headers:{...headers,...overrides}});
    sockets.push(ws);
    return ws;
  }
  assert.deepEqual(await h.request('/api/app-update-activity'),{tasks:false,terminals:false});
  const rejected=[connect({Authorization:''}),connect({Origin:'null'}),connect({Host:'localhost:1'}),connect({},'?cwd=other&command=echo')];
  await Promise.all(rejected.map(ws=>assert.rejects(once(ws,'open'),/403/)));
  assert.equal((await once(connect({},'','missing'),'close'))[0],4003);
  const malformed=connect();
  await once(malformed,'open');
  malformed.send(JSON.stringify(['resize',-1,100]));
  assert.equal((await once(malformed,'close'))[0],4002);
  const ws=connect();
  let text='';
  ws.on('message',data=>{text+=data.toString().replace(/\x1b\[[0-9;?]*[A-Za-z]/g,'');});
  await once(ws,'open');
  const win=process.platform==='win32';
  for(let n=0;n<100 && !text.includes(win?'>':'$') && !text.includes('#');n++) await delay(50);
  ws.send(JSON.stringify(['input',win?`echo ('CHECK'+$PID+'!'+[bool]$env:APIX_OWNER_TOKEN+'!'+[bool]$env:APIX_DATA_DIR)\r`:`echo CHECK$$'!'\${APIX_OWNER_TOKEN:-False}'!'\${APIX_DATA_DIR:-False}\r`]));
  for(let n=0;n<150 && !/CHECK\d+!False!False/.test(text);n++) await delay(50);
  const pid=Number(text.match(/CHECK(\d+)!False!False/)?.[1]);
  assert.ok(pid,'真实 shell 应返回 PID 且不得继承所有者令牌或数据目录');
  assert.equal((await h.request('/api/app-update-activity')).terminals,true);
  ws.terminate();
  for(let n=0;n<100;n++) {
    try {process.kill(pid,0);} catch {break;}
    await delay(50);
  }
  assert.throws(()=>process.kill(pid,0),{code:'ESRCH'});
  const active=connect();
  await once(active,'open');
  await h.request('/api/permissions',{projectId:h.projectId,subject:'apix',mode:'read_only',version:1});
  active.send(JSON.stringify(['input','echo blocked\r']));
  assert.equal((await once(active,'close'))[0],4003);
  assert.equal((await once(connect(),'close'))[0],4003);
});
