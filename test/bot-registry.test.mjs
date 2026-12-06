import assert from 'node:assert/strict';
import {existsSync, mkdtempSync, readFileSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';
import {DatabaseSync} from 'node:sqlite';
import {createAssistantLoop} from '../dist/src/assistant/assistant-loop.js';
import {historyColumns} from '../dist/src/assistant/chat-history.js';
import {createPersonalMemory} from '../dist/src/assistant-core/personal-memory.js';
import {createBotRegistry} from '../dist/src/bots/bot-registry.js';
import {initializeBotHome, readBotHomeContext} from '../dist/src/bots/bot-home.js';
import {ensureModuleSchema} from '../dist/src/infrastructure/schema.js';

function database() {
  const db = new DatabaseSync(':memory:');
  db.exec("PRAGMA foreign_keys=ON;CREATE TABLE projects(id TEXT PRIMARY KEY);INSERT INTO projects VALUES ('p');");
  ensureModuleSchema(db, 'assistant-assistant-loop');
  const store = {
    db,
    row: (sql, ...params) => db.prepare(sql).get(...params),
    rows: (sql, ...params) => db.prepare(sql).all(...params),
    now: () => new Date().toISOString(),
  };
  historyColumns(store, 'assistant');
  return store;
}

async function workspace(work) {
  const dir = mkdtempSync(join(tmpdir(), 'apix-bot-registry-'));
  const store = database();
  const registry = createBotRegistry(store, {dataDir: dir});
  try {
    await work({dir, store, registry});
  } finally {
    store.db.close();
    rmSync(dir, {recursive: true, force: true});
  }
}

test('默认 Bot 引导，创建、列出、改名与归档保持主目录', () => workspace(({dir, registry}) => {
  const fallback = registry.ensureDefault();
  assert.equal(fallback.name, 'ApiX');
  assert.equal(fallback.template, 'default');
  assert(fallback.home_dir.startsWith('bots/'));
  for (const name of ['SOUL.md', 'MEMORY.md', 'bot.json']) {
    assert(existsSync(join(dir, fallback.home_dir, name)), `默认 Bot 缺少 ${name}`);
  }
  assert(existsSync(join(dir, fallback.home_dir, 'memory')));
  assert(existsSync(join(dir, fallback.home_dir, 'skills')));

  const created = registry.create({name: '开发伙伴', purpose: '写代码和跑检查', template: 'developer'});
  assert.match(created.id, /^[0-9a-f]{8}-/);
  assert.equal(created.status, 'active');
  assert(created.home_dir.startsWith('bots/'));
  const soul = readFileSync(join(dir, created.home_dir, 'SOUL.md'), 'utf8');
  assert.match(soul, /开发伙伴/);
  assert.match(soul, /写代码和跑检查/);

  assert.deepEqual(registry.list().map(bot => bot.name).sort(), ['ApiX', '开发伙伴']);
  const renamed = registry.update(created.id, {name: '开发助手', purpose: '继续写代码'});
  assert.equal(renamed.name, '开发助手');
  assert.equal(renamed.purpose, '继续写代码');
  assert.match(readFileSync(join(dir, created.home_dir, 'bot.json'), 'utf8'), /开发助手/);
  assert.throws(() => registry.create({name: '开发助手', template: 'study'}), /名称已存在/);
  assert.throws(() => registry.create({name: '默认替身', template: 'default'}), /默认 Bot 已存在/);

  const archived = registry.remove(created.id);
  assert.equal(archived.status, 'archived');
  assert(!registry.list().some(bot => bot.id === created.id));
  assert(registry.list(true).some(bot => bot.id === created.id));
  assert(existsSync(join(dir, created.home_dir, 'SOUL.md')), '归档不应删除用户目录');
  assert.throws(() => registry.remove(fallback.id), /不能删除/);
}));

test('Bot home 初始化幂等，重复执行不覆盖 SOUL 也不重复建目录', () => workspace(({dir, registry}) => {
  const bot = registry.create({name: '学习伙伴', purpose: '讲解概念', template: 'study'});
  const directory = join(dir, bot.home_dir);
  const soulBefore = readFileSync(join(directory, 'SOUL.md'), 'utf8');
  const again = initializeBotHome({dataDir: dir, id: bot.id, name: '改名不应覆盖', purpose: '另一用途', template: 'study'});
  assert.equal(again.directory, directory);
  assert.deepEqual(again.kept.sort(), ['MEMORY.md', 'SOUL.md', 'bot.json']);
  assert.equal(readFileSync(join(directory, 'SOUL.md'), 'utf8'), soulBefore);
  const names = readFileSync(join(directory, 'MEMORY.md'), 'utf8');
  assert.match(names, /^# MEMORY\.md/);

  const context = readBotHomeContext(directory);
  assert.match(context.soul.text, /学习伙伴/);
  assert.match(context.memory.firstLines[0], /MEMORY\.md/);
  assert.deepEqual(context.skills, []);
}));

test('Bot A 的会话与个人记忆对 Bot B 不可见，默认 Bot 仍兼容旧调用', () => workspace(async ({dir, store, registry}) => {
  const fallback = registry.ensureDefault();
  const a = registry.create({name: 'A', purpose: '甲', template: 'developer'});
  const b = registry.create({name: 'B', purpose: '乙', template: 'notes'});
  const memory = createPersonalMemory(store, join(dir, 'personal-memory'), {defaultBotId: fallback.id});

  const sharedTitle = '共同关键词';
  const legacy = memory.save('work', {title: sharedTitle, content: '默认 Bot 的旧记忆'});
  const onlyA = memory.save('long-term', {title: sharedTitle, content: '只属于 A 的长期记忆'}, undefined, a.id);
  const onlyB = memory.save('work', {title: sharedTitle, content: '只属于 B 的工作记忆'}, undefined, b.id);

  assert.deepEqual(memory.list().map(item => item.id), [legacy.id]);
  assert.deepEqual(memory.list(a.id).map(item => item.id), [onlyA.id]);
  assert.deepEqual(memory.list(b.id).map(item => item.id), [onlyB.id]);
  assert.deepEqual(memory.recall({query: sharedTitle}, a.id).map(item => item.id), [onlyA.id]);
  assert.deepEqual(memory.recall({query: sharedTitle}, b.id).map(item => item.id), [onlyB.id]);
  assert.throws(() => memory.get('work', onlyB.id, a.id), /个人记忆不存在/);

  const service = createAssistantLoop({
    ...store,
    policy: () => ({mode: 'read_only', version: 0}),
    describe: () => ({}),
    infer: async () => { throw new Error('不应推理'); },
    execute: async () => ({}),
    fingerprint: () => 'fixture',
    child: () => ({status: 'idle', complete: false, details: {}}),
    stopChild: () => {},
    defaultBot: () => fallback.id,
    assertBot: id => registry.get(id).id,
    botInfo: id => { const bot = id ? registry.get(id) : fallback; return {id: bot.id, name: bot.name}; },
    botContext: session => registry.contextForSession(session),
  });
  const savedA = await service.create({projectId: 'p', botId: a.id});
  const savedB = await service.create({projectId: 'p', botId: b.id});

  assert.equal(savedA.bot_id, a.id);
  assert.equal(savedB.bot_id, b.id);
  assert.equal(savedA.bot.name, 'A');
  assert.deepEqual(service.list('p', false, a.id).map(item => item.id), [savedA.id]);
  assert.deepEqual(service.list('p', false, b.id).map(item => item.id), [savedB.id]);
  assert.deepEqual(registry.listSessions(a.id).map(item => item.id), [savedA.id]);
  assert.deepEqual(registry.listSessions(b.id).map(item => item.id), [savedB.id]);
  assert.equal(service.list('p').length, 2, '不传 Bot 的旧列表仍返回全部会话');
}));

test('旧库会话的 bot_id 空值归入默认 Bot，重复迁移幂等', () => workspace(({store, registry}) => {
  const {db} = store;
  db.prepare("INSERT INTO assistant_sessions(id,project_id,title,status,started_at,updated_at,bot_id) VALUES ('old','p','历史对话','idle','2026-01-01','2026-01-01',NULL)").run();
  const fallback = registry.ensureDefault();
  assert.equal(db.prepare("SELECT bot_id FROM assistant_sessions WHERE id='old'").get().bot_id, fallback.id);
  assert.equal(registry.migrateLegacySessions(fallback.id), 0, '重复迁移不应再改动已归属会话');
  assert.equal(registry.migrateLegacySessions(fallback.id), 0);
  assert.equal(registry.ensureDefault().id, fallback.id);
  assert.deepEqual(registry.listSessions(fallback.id).map(item => item.id), ['old']);
}));
