import assert from 'node:assert/strict';
import {test} from 'node:test';
import {DatabaseSync} from 'node:sqlite';
import {applyAllModuleSchemas} from '../dist/src/infrastructure/schema.js';
import {BotItemError} from '../dist/src/bots/item-store.js';
import {createBotAutomations} from '../dist/src/bots/bot-automations.js';

/**
 * Bot 自动化回归：真实 SQLite，只替换 Bot 校验与根目录。
 * 覆盖 cron 单次触发、run_at 一次性、重启幂等、暂停不唤醒和事件去重。
 */

function fresh() {
  const db = new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys=ON');
  applyAllModuleSchemas(db);
  const store = {db, row: (sql, ...params) => db.prepare(sql).get(...params), rows: (sql, ...params) => db.prepare(sql).all(...params), now: () => new Date().toISOString()};
  for (const [id, name, template] of [['bot-a', 'A', 'developer'], ['bot-b', 'B', 'notes']]) {
    db.prepare("INSERT INTO bots(id,name,purpose,template,home_dir,status,model_binding,created_at,updated_at) VALUES (?,?,'',?,?,'active',NULL,'t','t')")
      .run(id, name, template, `bots/${id}`);
  }
  const assertBot = id => {
    const bot = store.row('SELECT * FROM bots WHERE id=?', id);
    if (!bot) throw new BotItemError('BOT_NOT_FOUND', 'Bot 不存在', 404);
    return bot;
  };
  const wakes = [];
  const options = {store, assertBot, root: () => process.cwd(), wake: input => wakes.push(input)};
  const automations = createBotAutomations(options);
  return {store, automations, wakes, options};
}

const setNext = (store, id, value) => store.db.prepare('UPDATE bot_automations SET next_at=? WHERE id=?').run(value, id);
const woke = (wakes, automationId) => wakes.filter(wake => wake.payload?.automationId === automationId);

test('cron 到点只唤醒一次，同一 occurrence 重复 tick 不重复触发', () => {
  const {store, automations, wakes} = fresh();
  const automation = automations.create('bot-a', {
    name: '每日待办', prompt: '汇总今天的待办', trigger: {kind: 'cron', expression: '* * * * *', timeZone: 'UTC'},
  });
  assert.equal(automation.status, 'active');
  const occurrence = Date.now() - 60000;
  setNext(store, automation.id, occurrence);

  automations.tick();
  assert.equal(woke(wakes, automation.id).length, 1, '到点触发一次');
  assert.equal(woke(wakes, automation.id)[0].reason, 'automation');
  automations.tick();
  assert.equal(woke(wakes, automation.id).length, 1, '同一 tick 之后不再重复');

  // 模拟重启后把时间指回同一个 occurrence：运行记录已存在，不能再次唤醒。
  setNext(store, automation.id, occurrence);
  automations.tick();
  assert.equal(woke(wakes, automation.id).length, 1, '同一 occurrence 幂等');
  const runs = automations.get('bot-a', automation.id).runs;
  assert.equal(runs.length, 1);
  assert.equal(runs[0].state, 'delivered');
});

test('run_at 一次性任务只跑一次，结束后状态为 done', () => {
  const {automations, wakes} = fresh();
  const automation = automations.create('bot-a', {
    name: '一分钟后提醒', prompt: '提醒我看结果', once: true, runAt: new Date(Date.now() - 1000).toISOString(),
  });
  assert.equal(automation.once, true);
  automations.tick();
  assert.equal(woke(wakes, automation.id).length, 1);
  const saved = automations.get('bot-a', automation.id);
  assert.equal(saved.status, 'done');
  assert.equal(saved.last_run_at !== null, true);
  automations.tick();
  assert.equal(woke(wakes, automation.id).length, 1, '一次性任务不会再次触发');
});

test('重启后不重复触发：同一数据库上的新服务实例不再唤醒', () => {
  const {store, automations, wakes, options} = fresh();
  const automation = automations.create('bot-a', {
    name: '重启验证', prompt: '只提醒一次', once: true, runAt: new Date(Date.now() - 1000).toISOString(),
  });
  automations.tick();
  assert.equal(woke(wakes, automation.id).length, 1);

  const restarted = createBotAutomations(options);
  restarted.tick();
  assert.equal(woke(wakes, automation.id).length, 1, '新实例读取同一运行记录，不再触发');
  assert.equal(restarted.get('bot-a', automation.id).status, 'done');
  assert.equal(store.row('SELECT COUNT(*) count FROM bot_automation_runs WHERE automation_id=?', automation.id).count, 1);
});

test('暂停后不再唤醒，恢复后重新计算下一次', () => {
  const {store, automations, wakes} = fresh();
  const automation = automations.create('bot-a', {
    name: '巡检', prompt: '检查状态', trigger: {kind: 'heartbeat', intervalSeconds: 60},
  });
  setNext(store, automation.id, Date.now() - 1000);
  const paused = automations.update('bot-a', automation.id, {status: 'paused'});
  assert.equal(paused.status, 'paused');
  automations.tick();
  assert.equal(woke(wakes, automation.id).length, 0, '暂停期间不投递唤醒');
  assert.equal(automations.get('bot-a', automation.id).runs.length, 0);

  automations.update('bot-a', automation.id, {status: 'active'});
  setNext(store, automation.id, Date.now() - 1000);
  automations.tick();
  assert.equal(woke(wakes, automation.id).length, 1, '恢复后可以继续触发');
});

test('事件触发按事件指纹去重', () => {
  const {automations, wakes} = fresh();
  const automation = automations.create('bot-a', {
    name: '推送后检查', prompt: '检查推送结果', trigger: {kind: 'git.push', source: 'origin/main'},
  });
  const first = automations.ingestEvent({kind: 'git.push', source: 'origin/main', eventId: 'push-1', summary: '提交 abc'});
  assert.equal(first.delivered, 1);
  assert.equal(woke(wakes, automation.id).length, 1);
  const second = automations.ingestEvent({kind: 'git.push', source: 'origin/main', eventId: 'push-1'});
  assert.equal(second.delivered, 0);
  assert.equal(second.duplicate, true);
  assert.equal(woke(wakes, automation.id).length, 1, '同一事件只唤醒一次');
});

test('一次性时间必须带时区，跨 Bot 自动化不可见', () => {
  const {automations} = fresh();
  assert.throws(
    () => automations.create('bot-a', {name: '本地时间', prompt: '不应接受', once: true, runAt: '2026-12-07T09:00:00'}),
    error => error.code === 'AUTOMATION_RUN_AT_INVALID' && error.status === 400,
  );
  const automation = automations.create('bot-a', {name: 'B 看不到', prompt: '仅 A', trigger: {kind: 'heartbeat', intervalSeconds: 60}});
  assert.deepEqual(automations.list('bot-b'), []);
  assert.throws(() => automations.get('bot-b', automation.id), error => error.code === 'AUTOMATION_NOT_FOUND');
  assert.throws(() => automations.update('bot-b', automation.id, {name: '改别人的'}), error => error.code === 'AUTOMATION_NOT_FOUND');
  assert.throws(() => automations.remove('bot-b', automation.id), error => error.code === 'AUTOMATION_NOT_FOUND');
});
