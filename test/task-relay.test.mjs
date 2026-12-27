import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {join} from 'node:path';
import {startDeliveryFixture} from './delivery-fixture.mjs';

import {seedRelay} from './task-relay-fixture.mjs';

test('接力必须核实进程、确认授权并复检预览，且只建立一次来源关联', async () => {
  const h = await startDeliveryFixture({startupMs: 60000, requestMs: 30000});
  try {
    const employeeId = await seedRelay(h);
    const action = (input, status) => h.request('/api/tasks/relay-source/recovery-action', {employeeId,...input}, status);
    const preview = await action({action:'relay-preview'});
    assert.doesNotMatch(JSON.stringify(preview), /fixtureValue/);
    for (const field of ['修复加法','已改文件','断言失败','限制','测试与验证','下一步']) assert.ok(preview.draft.includes(field));
    const payload = {action:'relay', fingerprint:preview.fingerprint, draft:preview.draft + '\n补测负数 password=secondFixture'};
    assert.equal((await action(payload,400)).code,'CONFIRMATION_REQUIRED');
    payload.authorized = true;
    assert.equal((await action({...payload,fingerprint:'stale'},409)).code,'RELAY_STALE');
    const db = new DatabaseSync(join(h.dir,'data','apix.sqlite'));
    try {
      db.exec("UPDATE runs SET status='unknown',exit_code=NULL WHERE id='relay-run'");
      assert.equal((await action({...payload,confirmedStopped:true},409)).code,'STOP_UNVERIFIED');
      assert.equal((await action({action:'retry',confirmedStopped:true},409)).code,'STOP_UNVERIFIED');
      db.exec("UPDATE tasks SET status='unknown' WHERE id='relay-source'");
      assert.equal((await action({action:'relay-preview'},409)).code,'STOP_UNVERIFIED');
      await action({action:'confirm-stopped',confirmedStopped:true,runId:'relay-run'});
      assert.equal((await action(payload,409)).code,'RELAY_STALE');
      const renewed = await action({action:'relay-preview'});
      payload.fingerprint = renewed.fingerprint;
      payload.draft = renewed.draft + '\n补测负数 password=secondFixture';
    } finally { db.close(); }
    const created = await action(payload);
    assert.equal(created.status,'awaiting_approval');
    assert.notEqual(created.conversationId,'relay-chat');
    const detail = await h.request('/api/tasks/' + created.taskId + '/details');
    assert.equal(detail.task.resumes_task_id,'relay-source');
    assert.equal(detail.task.employee_id,employeeId);
    assert.match(detail.task.prompt,/补测负数/);
    assert.doesNotMatch(detail.task.prompt,/fixtureValue|secondFixture/);
    assert.equal((await action(payload,409)).code,'RELAY_UNAVAILABLE');
    await h.request('/api/approvals/'+created.approvalId,{approved:true});
    const url = '/api/tasks/'+created.taskId;
    for (let i=0; i<100; i++) {
      if ((await h.request(url+'/details')).task.status==='completed') break;
      await new Promise(resolve=>setTimeout(resolve,100));
    }
    await h.request(url+'/review',{accepted:true});
    assert.equal((await h.request(url+'/details')).task.status,'accepted');
  } finally { await h.close(); }
});
