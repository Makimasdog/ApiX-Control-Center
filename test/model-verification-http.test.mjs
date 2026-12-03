import {test} from 'node:test';
import assert from 'node:assert/strict';
import {startDeliveryFixture} from './delivery-fixture.mjs';

async function until(read, timeoutMs = 30000) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    const result = await read();
    if (result) return result;
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  throw new Error('model verification deadline');
}

/**
 * 端到端：模型配置保存后，就绪检查自己把连接验证跑完，
 * 不需要用户再点「配置与测试模型」。
 */
test('保存模型后 readiness 自动完成连接验证', {timeout:90000}, async () => {
  const h = await startDeliveryFixture({name:'模型自动验证项目', startupMs:30000, requestMs:30000});
  try {
    const first = await h.request(`/api/readiness?projectId=${h.projectId}`);
    const initial = first.checks.find(check => check.id === 'model');
    // 第一次读取时刚触发验证：要么在跑，要么已经出结果，但绝不能再要求人手动测
    assert.match(initial.message, /自动验证|自动验证失败/);

    const settled = await until(async () => {
      const result = await h.request(`/api/readiness?projectId=${h.projectId}`);
      const model = result.checks.find(check => check.id === 'model');
      return model.state === 'ready' && result;
    });
    const model = settled.checks.find(check => check.id === 'model');
    assert.equal(model.state, 'ready');
    assert.match(model.message, /已自动验证模型/);
    assert.doesNotMatch(model.message, /请进行连接测试/);
    assert.equal(settled.authenticationVerified, true, '验证通过后认证才算已验证');
    assert.ok(h.calls.some(call => call.phase === 'connection_test'), '确实发起了真实连接测试');
  } finally {
    await h.close();
  }
});
