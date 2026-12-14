import test from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { readExternalUsage } from '../dist/src/agents/external-usage.js';

function fixture(t) {
  const home = mkdtempSync(join(tmpdir(), 'external-usage-'));
  const env = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
  t.after(() => {
    for (const [key, value] of Object.entries(env)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(home, { recursive: true, force: true });
  });
  process.env.HOME = process.env.USERPROFILE = home;
  assert.equal(homedir(), home);
  function write(relative, ...rows) {
    const path = join(home, relative);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, rows.map(r => JSON.stringify(r)).join('\n') + '\n');
    return path;
  }
  return { home, write };
}
const provider = (report, id) => report.providers.find(p => p.id === id);
function check(row, input, output, cached, requests) {
  assert.equal(row.status, 'ok');
  assert.deepEqual([row.input, row.output, row.cached, row.total, row.requests], [input, output, cached, input + output, requests]);
}
function ago(days) {
  const d = new Date();
  return new Date(d.getFullYear(), d.getMonth(), d.getDate() - days).toISOString();
}
const timestamp = new Date().toISOString();
const reset = Math.floor(Date.now() / 1000) + 3600;
const usage = (input_tokens, output_tokens, cached_input_tokens) => ({ input_tokens, output_tokens, cached_input_tokens });
const event = (timestamp, total, last, primary) => ({ timestamp, type: 'event_msg', payload: {
  type: 'token_count', info: { total_token_usage: total, last_token_usage: last }, rate_limits: { primary },
} });

test('Windows 支持应用数据根联接，拒绝内部日志目录重定向', { skip: process.platform !== 'win32' }, async t => {
  const {home,write}=fixture(t);
  write('moved/sessions/rollout-1.jsonl',event(timestamp,usage(45,8,12),usage(45,8,12)));
  write('other/rollout-2.jsonl',event(timestamp,usage(1000,1000,0),usage(1000,1000,0)));
  const base=join(home,'.codex'), inner=join(home,'moved','sessions','nested');
  symlinkSync(join(home,'moved'),base,'junction');
  try {
    check(provider(await readExternalUsage(1,true),'codex'),45,8,12,1);
    symlinkSync(join(home,'other'),inner,'junction');
    try {
      const row=provider(await readExternalUsage(1,true),'codex');
      assert.equal(row.status,'partial');
      assert.equal(row.total,53);
    } finally {rmSync(inner);}
  } finally {rmSync(base);}
});

test('Codex differences across local midnight, fork replay, duplicate snapshots and independent windows', async t => {
  const { write, home } = fixture(t);
  const rows = [event(ago(30), usage(10, 1, 1)), event(ago(6), usage(30, 5, 3)),
    event(ago(1), usage(40, 6, 4)), event(ago(0), usage(60, 8, 9)),
    event(timestamp, usage(60, 8, 9), usage(20, 2, 5), { used_percent: 37, resets_at: reset, window_minutes: 300 }),
    event(timestamp, usage(100, 20, 15), usage(8, 2, 3))];
  write('.codex/sessions/2026/04/01/rollout-a.jsonl', ...rows);
  write('.codex/archived_sessions/rollout-copy.jsonl', ...rows);
  const report = await readExternalUsage(1, false);
  const row = provider(report, 'codex');
  check(row, 28, 4, 8, 2);
  assert.equal(row.updatedAt, timestamp);
  assert.deepEqual(row.windows, [{ label: '5 小时', usedPercent: 37, observedAt: timestamp, resetAt: new Date(reset * 1000).toISOString() }]);
  check(provider(await readExternalUsage(7, false), 'codex'), 58, 9, 11, 4);
  check(provider(await readExternalUsage(30, false), 'codex'), 58, 9, 11, 4);
  assert.equal(provider(report, 'gemini').status, 'unsupported');
  assert.equal(provider(report, 'pi').total, null);
  assert.ok(!JSON.stringify(report).includes(home));
});

test('Claude maxima, cache creation counted once, allowlisted rate_limit_event only', async t => {
  const { write } = fixture(t);
  const reply = n => ({ type: 'assistant', timestamp, message: { id: 'secret', role: 'assistant', content: 'secret',
    usage: { input_tokens: 5, output_tokens: n, cache_read_input_tokens: 8, cache_creation_input_tokens: 2, cache_creation: { ephemeral_5m_input_tokens: 2 } } } });
  const limit = (rateLimitType, utilization, resetsAt = reset) => ({ type: 'rate_limit_event', timestamp,
    rate_limit_info: { rateLimitType, utilization, resetsAt } });
  write('.claude/projects/project/session.jsonl', reply(1), reply(9), reply(3), limit('five_hour', 0.42),
    limit('secret', 0.1), limit('seven_day', 0.99, reset - 7200), limit('seven_day', 10),
    { ...limit('seven_day', 0.8), timestamp: undefined }, { ...reply(99), type: 'user' });
  const report = await readExternalUsage(1, true);
  const row = provider(report, 'claude');
  check(row, 15, 9, 10, 1);
  assert.deepEqual(row.windows.map(w => [w.usedPercent, w.observedAt]), [[42, timestamp]]);
  assert.ok(!JSON.stringify(report).includes('secret'));
});

test('Pi and OMP have independent identities, cache and concurrent refresh', async t => {
  const { write } = fixture(t);
  const msg = { type: 'message', id: 'same', timestamp, message: { role: 'assistant', usage: { input: 3, output: 7, cacheRead: 2, cacheWrite: 4, totalTokens: 16 } } };
  const file = write('.pi/agent/sessions/project/a.jsonl', msg, msg);
  write('.omp/agent/sessions/project/a.jsonl', msg);
  const initial = await readExternalUsage(1, false);
  check(provider(initial, 'pi'), 9, 7, 6, 1);
  check(provider(initial, 'omp'), 9, 7, 6, 1);
  provider(initial, 'pi').total = 0;
  appendFileSync(file, JSON.stringify({ ...msg, id: 'next' }));
  check(provider(await readExternalUsage(1, false), 'pi'), 9, 7, 6, 1);
  const reports = await Promise.all(Array.from({ length: 8 }, () => readExternalUsage(1, true)));
  assert.equal(new Set(reports.map(r => r.asOf)).size, 1);
  check(provider(reports[0], 'pi'), 18, 14, 12, 2);
  appendFileSync(file, '\n' + JSON.stringify({ ...msg, id: 'after-expiry' }));
  const later = Date.now() + 61000;
  t.mock.method(Date, 'now', () => later);
  check(provider(await readExternalUsage(1, false), 'pi'), 27, 21, 18, 3);
});

test('Codex skips replayed and regressing totals and baselines a truncated file', async t => {
  const { write } = fixture(t);
  const a = usage(20, 3, 2);
  write('.codex/sessions/rollout-a.jsonl', event(ago(0), a), event(timestamp, usage(30, 5, 3)),
    event(timestamp, a, a), event(timestamp, usage(25, 4, 2)), event(timestamp, usage(35, 7, 4)));
  const file = write('.codex/sessions/rollout-b.jsonl');
  appendFileSync(file, ' '.repeat(16 * 1024 * 1024) + '\n');
  appendFileSync(file, [event(timestamp, usage(900, 32, 5)), event(timestamp, usage(910, 34, 8))].map(r => JSON.stringify(r)).join('\n'));
  const row = provider(await readExternalUsage(1, true), 'codex');
  assert.equal(row.status, 'partial');
  assert.deepEqual([row.input, row.output, row.cached, row.requests], [45, 9, 7, 4]);
});

test('OpenCode read-only SQLite and legacy JSON share message identities', async t => {
  const { home, write } = fixture(t);
  const root = '.local/share/opencode';
  const msg = { id: 'msg_a', role: 'assistant', time: { created: Date.now() }, tokens: { input: 10, output: 2, reasoning: 3, cache: { read: 4, write: 1 } } };
  write(`${root}/storage/message/ses_test/msg_a.json`, msg);
  const db = new DatabaseSync(join(home, root, 'opencode.db'));
  try {
    for (const table of ['message', 'session_message']) {
      db.exec(`CREATE TABLE ${table} (id TEXT, time_created INTEGER, data TEXT)`);
      const insert = db.prepare(`INSERT INTO ${table} VALUES (?, ?, ?)`);
      insert.run('msg_a', Date.now(), JSON.stringify(msg));
      insert.run('msg_b', Date.now(), JSON.stringify({ role: 'assistant', tokens: msg.tokens }));
      insert.run('msg_c', Date.now(), JSON.stringify({ role: 'user', tokens: msg.tokens }));
    }
  } finally { db.close(); }
  check(provider(await readExternalUsage(1, true), 'opencode'), 30, 10, 10, 2);
});

test('links, malformed and oversized records never leak data or silently claim complete coverage', async t => {
  const { home, write } = fixture(t);
  const msg = { type: 'message', timestamp, message: { role: 'assistant', usage: { input: 12 } } };
  write('outside/agent/sessions/leak.jsonl', msg);
  symlinkSync(join(home, 'outside'), join(home, '.pi'), 'junction');
  const file = write('.omp/agent/sessions/a.jsonl', msg, { content: 'X'.repeat(1100000) });
  appendFileSync(file, 'private-invalid-line');
  write('.codex/auth.json', event(timestamp, usage(100, 100, 0)));
  write('.claude/projects/project/a.jsonl', { type: 'rate_limit_event', timestamp, rate_limit_info: { rateLimitType: 'seven_day', utilization: 0.5, resetsAt: reset } });
  const report = await readExternalUsage(1, true);
  assert.equal(provider(report, 'pi').status, 'partial');
  assert.equal(provider(report, 'pi').total, null);
  assert.equal(provider(report, 'omp').status, 'partial');
  assert.equal(provider(report, 'omp').total, 12);
  assert.equal(provider(report, 'codex').status, 'empty');
  assert.equal(provider(report, 'claude').total, null);
  assert.equal(provider(report, 'claude').windows.length, 1);
  assert.ok(!JSON.stringify(report).includes('private-invalid-line'));
  await assert.rejects(readExternalUsage(3, true), TypeError);
});
