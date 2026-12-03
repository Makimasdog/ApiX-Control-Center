import {test} from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {createModelVerification} from '../src/models/model-verification.mjs';

const flush = async () => { for (let i = 0; i < 3; i++) await new Promise(resolve => setImmediate(resolve)); };

function fixture(work) {
  const db = new DatabaseSync(':memory:');
  let clock = Date.parse('2026-12-03T00:00:00Z');
  const records = [];
  // runTest 走可变槽：模块闭包绑定的是这个包装，用例里用 setTest 换实现才生效
  let currentTest = () => new Promise(() => {});
  const deps = {
    db,
    row: (sql, ...params) => db.prepare(sql).get(...params),
    now: () => new Date(clock).toISOString(),
    runTest: (...args) => currentTest(...args),
    record: (projectId, kind, payload) => records.push([projectId, kind, payload]),
  };
  const settings = {model: 'test-model', baseUrl: 'http://localhost:9', apiKeyEnv: 'APIX_TEST_KEY'};
  const verification = createModelVerification(deps);
  try {
    work({verification, deps, settings, records, setTest: implementation => { currentTest = implementation; }, advance: minutes => { clock += minutes * 60_000; }});
  } finally {
    // 故意不 close：node:sqlite 的 statement 在 GC 时若库已关会以 unhandledRejection 报
    // 「database is not open」，与被测逻辑无关；内存库随进程退出释放。
  }
}

test('保存配置后自动验证：立即进入 running 并保持到结果回来', async () => {
  fixture(async ({verification, deps, settings, setTest}) => {
    let release;
    setTest(() => new Promise(resolve => { release = resolve; }));
    assert.equal(verification.statusFor(settings).state, 'pending');
    const during = await verification.verify(settings, 'p');
    assert.equal(during.state, 'running');
    await flush();
    // 测试还在跑（gate 未释放）：仍是 running，不误报成功
    assert.equal(verification.statusFor(settings).state, 'running');
    // 收尾释放，保证后台 promise 干净结束
    release({durationMs: 5});
    await flush();
    await verification.settled();
    assert.equal(verification.statusFor(settings).state, 'verified');
  });
});

test('真实结果回来后写 verified，同配置不重测', async () => {
  fixture(async ({verification, deps, settings, records, setTest}) => {
    let calls = 0;
    setTest(() => { calls += 1; return Promise.resolve({durationMs: 1500}); });
    await verification.verify(settings, 'p');
    await flush(); await verification.settled();
    const saved = verification.statusFor(settings);
    assert.equal(saved.state, 'verified');
    assert.equal(saved.duration_ms, 1500);
    assert.equal(calls, 1);
    assert.ok(records.some(([, kind]) => kind === 'model.verification_succeeded'));
    // 同配置再次触发：跳过
    await verification.verify(settings, 'p');
    await flush(); await verification.settled();
    assert.equal(calls, 1, '幂等：不重复花钱');
    assert.equal(verification.statusFor(settings).state, 'verified');
  });
});

test('失败写入原因，配置变化后重新验证', async () => {
  fixture(async ({verification, deps, settings, setTest}) => {
    setTest(() => Promise.reject(new Error('401 unauthorized')));
    await verification.verify(settings, 'p');
    await flush(); await verification.settled();
    const failed = verification.statusFor(settings);
    assert.equal(failed.state, 'failed');
    assert.match(failed.reason, /401/);
    // 换模型 → pending → 重新验证成功
    const next = {...settings, model: 'better-model'};
    assert.equal(verification.statusFor(next).state, 'pending');
    setTest(() => Promise.resolve({durationMs: 900}));
    await verification.verify(next, 'p');
    await flush(); await verification.settled();
    assert.equal(verification.statusFor(next).state, 'verified');
    // 旧配置也已不再匹配
    assert.equal(verification.statusFor(settings).state, 'pending');
  });
});

test('进行中不重复触发（防并发花钱）', async () => {
  fixture(async ({verification, deps, settings, setTest}) => {
    let calls = 0;
    let release;
    setTest(() => new Promise(resolve => { calls += 1; release = resolve; }));
    await verification.verify(settings, 'p');
    await verification.verify(settings, 'p');
    await verification.verify(settings, 'p');
    await flush();
    assert.equal(calls, 1, 'running 期间重复调用被吞掉');
    release({durationMs: 1});
    await flush();
    await verification.settled();
  });
});
