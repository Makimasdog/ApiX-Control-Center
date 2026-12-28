import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, symlinkSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { createProjectService } from '../src/projects/project-service.mjs';

test('Windows 项目登记与修改在创建目录、写库和 Git 探测前拒绝系统树和盘符根', { skip: process.platform !== 'win32' }, t => {
  const base = mkdtempSync(join(tmpdir(), 'apix-project-guard-'));
  const system = join(base, 'MockOS');
  const alias = join(base, 'alias');
  const ordinary = join(base, 'MockOS-project');
  const oldRoot = process.env.SystemRoot;
  const db = new DatabaseSync(':memory:');
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    if (oldRoot === undefined) delete process.env.SystemRoot;
    else process.env.SystemRoot = oldRoot;
    db.close();
    rmSync(base, { recursive: true, force: true });
  });
  mkdirSync(join(system, 'child'), { recursive: true });
  mkdirSync(ordinary);
  symlinkSync(system, alias, 'junction');
  process.env.SystemRoot = system;
  const probes = ['exec', 'execSync', 'execFile', 'execFileSync', 'spawn', 'spawnSync'].map(method =>
    t.mock.method(childProcess, method, () => assert.fail('禁止启动外部进程')));
  syncBuiltinESMExports();
  db.exec(`CREATE TABLE projects(id TEXT PRIMARY KEY, name TEXT, path TEXT, description TEXT, created_at TEXT);
    CREATE TABLE employees(id TEXT, role TEXT, deleted_at TEXT);
    CREATE TABLE tasks(id TEXT, project_id TEXT, status TEXT);`);
  const rows = (sql, ...args) => db.prepare(sql).all(...args);
  const row = (sql, ...args) => db.prepare(sql).get(...args);
  const mailbox = t.mock.fn();
  const service = createProjectService({ db, rows, row, now: () => '2026-12-28' }, mailbox);
  const id = service.createProject({ name: '普通项目', path: ordinary });
  assert.equal(row('SELECT path FROM projects').path, realpathSync.native(ordinary));
  const before = rows('SELECT * FROM projects');
  const calls = mailbox.mock.callCount();
  const changes = row('SELECT total_changes() AS n').n;
  for (const path of [system, join(system, 'child'), `"${base}/mockos/child/../new"`, alias,
    join(alias, 'child'), join(alias, 'missing', 'nested'), 'Q:/folder/../']) {
    const input = { name: '拒绝', path, createDirectory: true };
    const reason = path.startsWith('Q:') ? /盘符根目录/ : /Windows 系统目录/;
    assert.throws(() => service.createProject(input), reason);
    assert.throws(() => service.updateProject(id, input), reason);
  }
  assert.deepEqual(readdirSync(system), ['child']);
  assert.deepEqual(readdirSync(join(system, 'child')), []);
  assert.deepEqual(rows('SELECT * FROM projects'), before);
  assert.equal(row('SELECT total_changes() AS n').n, changes);
  assert.equal(mailbox.mock.callCount(), calls);
  for (const probe of probes) assert.equal(probe.mock.callCount(), 0);
  const next = join(base, '普通 项目');
  mkdirSync(next);
  service.updateProject(id, { name: '迁移', path: next });
  assert.equal(row('SELECT path FROM projects').path, realpathSync.native(next));
  const created = join(base, 'new', 'nested');
  service.createProject({ name: '新建', path: created, createDirectory: true });
  assert.equal(row('SELECT path FROM projects WHERE name=?', '新建').path, realpathSync.native(created));
});
