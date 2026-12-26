import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {execFileSync} from 'node:child_process';
import {existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join, resolve, sep} from 'node:path';
import {createAssistantLoop} from '../dist/src/assistant/assistant-loop.js';
import {createAssistantCoding} from '../dist/src/assistant/assistant-coding.js';
import {createAssistantCommands} from '../dist/src/assistant/assistant-commands.js';
import {createAssistantCheckpoints} from '../dist/src/assistant/assistant-checkpoints.js';
import {projectFingerprint} from '../dist/src/assistant/assistant-tools.js';
import {previewAfterTabSwitch} from '../dist/web/checkpoints.js';

const sha = data => createHash('sha256').update(data).digest('hex');

test('switching checkpoint sub-tab closes the restore preview opened in the previous view', () => {
  const fullPreview = {checkpointId: 'cp-1', scope: 'full_checkpoint', file: null};
  const singleFilePreview = {checkpointId: 'cp-1', scope: 'single_file', file: 'src/a.txt'};
  // 同一子视图内保留预览，切换子视图即关闭，差异页不会残留时间线打开的恢复预览。
  assert.equal(previewAfterTabSwitch('timeline', 'timeline', fullPreview), fullPreview);
  assert.equal(previewAfterTabSwitch('diff', 'diff', singleFilePreview), singleFilePreview);
  assert.equal(previewAfterTabSwitch('timeline', 'diff', fullPreview), null);
  assert.equal(previewAfterTabSwitch('diff', 'timeline', singleFilePreview), null);
  assert.equal(previewAfterTabSwitch('timeline', 'diff', null), null);

  // 面板确实把子页签切换与 runDiff 都接到同一处清理逻辑上。
  const source = readFileSync(new URL('../web/checkpoints.ts', import.meta.url), 'utf8');
  assert.ok(source.includes('previewResult = previewAfterTabSwitch(subTab, next, previewResult);'));
  assert.ok(source.includes('applySubTab(next);'), '子页签点击必须经过 applySubTab 关闭旧预览');
  assert.ok(source.includes("applySubTab('diff');"), 'runDiff 切换到差异页时同样要关闭旧预览');
});
const action = (tool, args = {}) => ({action: 'tool', tool, args, message: tool});
const finish = {action: 'finish', outcome: 'completed', message: 'done'};

function initGitRepo(dir) {
  execFileSync('git', ['init', '-b', 'main'], {cwd: dir, stdio: 'ignore'});
  execFileSync('git', ['config', 'user.name', 'Checkpoint Test'], {cwd: dir, stdio: 'ignore'});
  execFileSync('git', ['config', 'user.email', 'test@example.invalid'], {cwd: dir, stdio: 'ignore'});
  writeFileSync(join(dir, 'app.txt'), 'v0\n');
  execFileSync('git', ['add', 'app.txt'], {cwd: dir, stdio: 'ignore'});
  execFileSync('git', ['commit', '-m', 'init'], {cwd: dir, stdio: 'ignore'});
}

async function checkpointFixture(fn, {git = false} = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'apix-checkpoints-'));
  const rootA = join(dir, 'project-a');
  const rootB = join(dir, 'project-b');
  mkdirSync(join(rootA, 'src'), {recursive: true});
  mkdirSync(rootB, {recursive: true});
  writeFileSync(join(rootA, 'src/a.txt'), 'alpha-0\n');
  writeFileSync(join(rootA, 'src/b.txt'), 'beta-0\n');
  writeFileSync(join(rootB, 'other.txt'), 'project-b-secret\n');
  if (git) initGitRepo(rootA);

  const dbPath = join(dir, 'data.sqlite');
  const storageDir = join(dir, 'checkpoints');
  const db = new DatabaseSync(dbPath);
  db.exec(`PRAGMA foreign_keys=ON;
    CREATE TABLE projects(id TEXT PRIMARY KEY);
    INSERT INTO projects VALUES ('pA');
    INSERT INTO projects VALUES ('pB');`);
  const store = {
    db,
    row: (q, ...p) => db.prepare(q).get(...p),
    rows: (q, ...p) => db.prepare(q).all(...p),
    now: () => new Date().toISOString(),
  };
  const roots = {pA: rootA, pB: rootB};
  const policies = {pA: {mode: 'full_access', version: 1}, pB: {mode: 'full_access', version: 1}};
  const queue = [];
  let service, coding, commands, checkpoints;

  function boot() {
    commands = createAssistantCommands({...store, root: p => roots[p], env: () => process.env, protectedValues: () => [], policy: p => policies[p]});
    coding = createAssistantCoding(store, p => roots[p], join(dir, 'undo'));
    checkpoints = createAssistantCheckpoints({
      ...store,
      storageDir,
      rootFor: p => roots[p],
      policyFor: p => policies[p],
      isBusy: id => service.isBusy(id),
      assertCodingClear: s => coding.assertClear(s),
    });
    service = createAssistantLoop({
      ...store,
      checkpoints,
      policy: p => policies[p],
      projectRoot: p => roots[p],
      fingerprint: p => projectFingerprint(roots[p]),
      describe: () => ({offline: true}),
      commandState: (s, phase) => {
        if (phase === 'resume') { commands.recover(s); return coding.recover(s); }
        commands.assertClear(s, phase === 'message');
        coding.assertClear(s, phase === 'message');
      },
      infer: async () => {
        const next = queue.shift();
        if (!next) throw new Error('offline queue exhausted');
        return JSON.stringify(next);
      },
      execute: (s, tool, args, signal) => coding.execute(s, tool, args, signal),
      child: () => ({complete: false}),
      stopChild: () => {},
    });
  }

  boot();
  const sA = await service.create({projectId: 'pA'});
  const sB = await service.create({projectId: 'pB'});

  const idle = async (id = sA.id) => {
    const deadline = Date.now() + 20000;
    while (Date.now() < deadline) {
      const details = await service.details(id);
      if (!details.busy && details.status !== 'running') return details;
      await new Promise(r => setTimeout(r, 10));
    }
    throw new Error('session did not become idle');
  };

  try {
    await fn({
      dir, rootA, rootB, storageDir, db, policies,
      sessionA: sA.id, sessionB: sB.id,
      queue: (...items) => queue.push(...items),
      restart: boot,
      idle,
      get service() { return service; },
      get checkpoints() { return checkpoints; },
    });
  } finally {
    db.close();
    assert(resolve(dir).startsWith(resolve(tmpdir()) + sep));
    rmSync(dir, {recursive: true, force: true, maxRetries: 10, retryDelay: 100});
  }
}

test('纯阅读不建自动检查点，阅读转写仍可恢复写前内容', () => checkpointFixture(async h => {
  const path = 'src/a.txt';
  const read = action('read_file', {path});
  h.queue(read, finish);
  await h.service.message(h.sessionA, {content: '请阅读项目文件，解释内容'});
  assert.equal((await h.idle()).status, 'completed');
  assert.deepEqual(h.checkpoints.list(h.sessionA, 'pA').checkpoints, []);
  h.queue(read, action('write_file', {path, content: 'changed'}), finish);
  await h.service.message(h.sessionA, {content: '再读一下'});
  assert.equal((await h.idle()).status, 'attention');
  const points = h.checkpoints.list(h.sessionA, 'pA').checkpoints;
  assert.deepEqual(points.map(p => p.phase), ['before', 'after']);
  assert.equal(readFileSync(join(h.rootA, path), 'utf8'), 'changed');
  h.checkpoints.restore(h.sessionA, points[0].id, {confirm: true, projectId: 'pA'});
  assert.equal(readFileSync(join(h.rootA, path), 'utf8'), 'alpha-0\n');
}));

test('主对话修改自动生成轮前/轮后检查点，且不修改原 Git 索引历史', async () => {
  await checkpointFixture(async h => {
    const indexPath = join(h.rootA, '.git/index');
    const headPath = join(h.rootA, '.git/HEAD');
    const indexBefore = sha(readFileSync(indexPath));
    const headBefore = readFileSync(headPath, 'utf8');
    writeFileSync(join(h.rootA, 'untracked.txt'), 'keep-me\n');

    h.queue(
      action('write_file', {path: 'src/a.txt', content: 'alpha-1\n'}),
      finish,
    );
    await h.service.message(h.sessionA, {content: '把 a.txt 改为 alpha-1'});
    await h.idle();

    const timeline = h.checkpoints.list(h.sessionA, 'pA');
    assert.equal(timeline.checkpoints.length, 2);
    const [before, after] = timeline.checkpoints;
    assert.equal(before.phase, 'before');
    assert.equal(after.phase, 'after');
    assert.equal(before.turnId, after.turnId);
    assert.ok(after.gitHead?.startsWith('main@'));

    // 确认未跟踪文件被纳入快照，且 Git 索引与 HEAD 完全未被修改
    const d = h.checkpoints.diff(h.sessionA, {from: before.id, to: after.id, projectId: 'pA'});
    assert.equal(d.summary.modified, 1);
    assert.equal(d.files[0].path, 'src/a.txt');
    assert.match(d.files[0].diff, /-alpha-0/);
    assert.match(d.files[0].diff, /\+alpha-1/);
    assert.equal(sha(readFileSync(indexPath)), indexBefore);
    assert.equal(readFileSync(headPath, 'utf8'), headBefore);
  }, {git: true});
});

test('跳过敏感文件、超大文件与符号链接，保留 .env.example', () => {
  return checkpointFixture(async h => {
    writeFileSync(join(h.rootA, '.env'), 'SECRET=topsecret\n');
    writeFileSync(join(h.rootA, '.env.example'), 'SECRET=\n');
    writeFileSync(join(h.rootA, 'id_rsa'), 'PRIVATE KEY');
    writeFileSync(join(h.rootA, 'cert.pem'), 'PEM');
    writeFileSync(join(h.rootA, '.npmrc'), '//token=abc');
    writeFileSync(join(h.rootA, 'model-credentials.json'), '{"key":"x"}');
    writeFileSync(join(h.rootA, 'big.bin'), Buffer.alloc(1024 * 1024 + 16, 65));
    try {
      symlinkSync(join(h.rootB, 'other.txt'), join(h.rootA, 'escape-link.txt'));
    } catch {
      // Windows 无符号链接权限时跳过此断言
    }

    const cp = h.checkpoints.createManual(h.sessionA, {projectId: 'pA', label: '边界测试'});
    const skippedPaths = new Map(cp.skipped.map(item => [item.path, item.reason]));
    assert.equal(skippedPaths.get('.env'), 'sensitive_file');
    assert.equal(skippedPaths.get('id_rsa'), 'sensitive_file');
    assert.equal(skippedPaths.get('cert.pem'), 'sensitive_file');
    assert.equal(skippedPaths.get('.npmrc'), 'sensitive_file');
    assert.equal(skippedPaths.get('model-credentials.json'), 'sensitive_file');
    assert.equal(skippedPaths.get('big.bin'), 'oversized_file');
    assert.equal(skippedPaths.has('.env.example'), false);

    // 敏感文件不允许单文件差异读取
    assert.throws(
      () => h.checkpoints.diff(h.sessionA, {from: cp.id, to: 'workspace', file: '.env', projectId: 'pA'}),
      /敏感/,
    );
  });
});

test('任意两点差异、单文件恢复与默认保护人工编辑/新增未跟踪文件', async () => {
  await checkpointFixture(async h => {
    // Turn 1: 改 a.txt
    h.queue(action('write_file', {path: 'src/a.txt', content: 'alpha-1\n'}), finish);
    await h.service.message(h.sessionA, {content: 'turn 1'});
    await h.idle();
    // Turn 2: 改 b.txt
    h.queue(action('write_file', {path: 'src/b.txt', content: 'beta-2\n'}), finish);
    await h.service.message(h.sessionA, {content: 'turn 2'});
    await h.idle();

    const cps = h.checkpoints.list(h.sessionA, 'pA').checkpoints;
    assert.equal(cps.length, 4);
    const firstBefore = cps[0];
    const lastAfter = cps[3];

    // 任意两点比较：第一轮前 vs 第二轮后（甚至可反序）
    const fwd = h.checkpoints.diff(h.sessionA, {from: firstBefore.id, to: lastAfter.id, projectId: 'pA'});
    assert.deepEqual(fwd.files.map(f => f.path), ['src/a.txt', 'src/b.txt']);
    const rev = h.checkpoints.diff(h.sessionA, {from: lastAfter.id, to: firstBefore.id, projectId: 'pA'});
    assert.equal(rev.summary.modified, 2);

    // 人工编辑 b.txt，并新增未跟踪文件 manual.txt
    writeFileSync(join(h.rootA, 'src/b.txt'), 'manual-edit\n');
    writeFileSync(join(h.rootA, 'manual.txt'), 'user-untracked\n');

    // 预览回到第一轮前：a.txt 可安全还原；b.txt 与 manual.txt 均受保护！
    const preview = h.checkpoints.previewRestore(h.sessionA, firstBefore.id, {projectId: 'pA'});
    const byPath = new Map(preview.files.map(f => [f.path, f]));
    assert.equal(byPath.get('src/a.txt').status, 'clean');
    assert.equal(byPath.get('src/b.txt').status, 'conflict');
    assert.equal(byPath.get('src/b.txt').protected, true);
    assert.equal(byPath.get('manual.txt').status, 'untracked_added');
    assert.equal(byPath.get('manual.txt').protected, true);

    // 未确认拒绝执行
    assert.throws(
      () => h.checkpoints.restore(h.sessionA, firstBefore.id, {projectId: 'pA'}),
      /确认/,
    );

    // 确认执行：只还原 a.txt，保留 b.txt 人工编辑与 manual.txt，且生成自动备份
    const res = h.checkpoints.restore(h.sessionA, firstBefore.id, {confirm: true, projectId: 'pA'});
    assert.ok(res.backupCheckpointId);
    assert.deepEqual(res.restored, ['src/a.txt']);
    assert.equal(readFileSync(join(h.rootA, 'src/a.txt'), 'utf8'), 'alpha-0\n');
    assert.equal(readFileSync(join(h.rootA, 'src/b.txt'), 'utf8'), 'manual-edit\n');
    assert.equal(readFileSync(join(h.rootA, 'manual.txt'), 'utf8'), 'user-untracked\n');
  });
});

test('单文件恢复只回滚指定文件，从检查点开新会话保持工作区不变且隔离事件', async () => {
  await checkpointFixture(async h => {
    h.queue(
      action('write_file', {path: 'src/a.txt', content: 'alpha-1\n'}),
      action('write_file', {path: 'src/b.txt', content: 'beta-1\n'}),
      finish,
    );
    await h.service.message(h.sessionA, {content: '第一轮改两个文件'});
    await h.idle();

    const [before, after] = h.checkpoints.list(h.sessionA, 'pA').checkpoints;
    // 从第一轮后分支开新会话，不改工作区
    const forked = h.checkpoints.forkSession(h.sessionA, after.id, {projectId: 'pA', title: '实验分支'});
    assert.equal(forked.session.title, '实验分支');
    assert.equal(forked.session.project_id, 'pA');
    assert.equal(forked.restoredFiles, false);
    assert.ok(forked.copiedEvents > 0);
    assert.equal(h.checkpoints.list(forked.session.id, 'pA').checkpoints.length, 1);

    // 单文件恢复 a.txt 到轮前，b.txt 维持 beta-1
    const single = h.checkpoints.restore(h.sessionA, before.id, {
      confirm: true,
      projectId: 'pA',
      file: 'src/a.txt',
    });
    assert.deepEqual(single.restored, ['src/a.txt']);
    assert.equal(readFileSync(join(h.rootA, 'src/a.txt'), 'utf8'), 'alpha-0\n');
    assert.equal(readFileSync(join(h.rootA, 'src/b.txt'), 'utf8'), 'beta-1\n');
  });
});

test('权限复核、项目隔离与服务重启持久性', async () => {
  await checkpointFixture(async h => {
    const cpA = h.checkpoints.createManual(h.sessionA, {projectId: 'pA', label: '持久检查点'});
    assert.ok(existsSync(join(h.storageDir, 'sessions')));

    // 跨项目访问拒绝
    assert.throws(() => h.checkpoints.list(h.sessionA, 'pB'), /跨项目/);
    assert.throws(() => h.checkpoints.previewRestore(h.sessionB, cpA.id, {projectId: 'pB'}), /检查点不存在/);

    // 只读模式拒绝恢复
    h.policies.pA = {mode: 'read_only', version: 2};
    writeFileSync(join(h.rootA, 'src/a.txt'), 'changed\n');
    assert.throws(
      () => h.checkpoints.restore(h.sessionA, cpA.id, {confirm: true, projectId: 'pA'}),
      /只读/,
    );

    // 恢复权限后模拟服务重启：检查点记录和恢复能力完整保留
    h.policies.pA = {mode: 'full_access', version: 3};
    h.restart();
    const afterRestart = h.checkpoints.list(h.sessionA, 'pA').checkpoints;
    assert.equal(afterRestart.length, 1);
    assert.equal(afterRestart[0].id, cpA.id);
    assert.equal(afterRestart[0].label, '持久检查点');

    // 默认保护手动检查点之后的人工编辑，跳过不覆盖
    const protectedRes = h.checkpoints.restore(h.sessionA, cpA.id, {confirm: true, projectId: 'pA'});
    assert.deepEqual(protectedRes.restored, []);
    assert.equal(protectedRes.conflicts, 1);
    assert.equal(readFileSync(join(h.rootA, 'src/a.txt'), 'utf8'), 'changed\n');

    // 显式确认覆盖冲突路径后，先自动备份再还原
    const restored = h.checkpoints.restore(h.sessionA, cpA.id, {confirm: true, projectId: 'pA', forcePaths: ['src/a.txt']});
    assert.ok(restored.backupCheckpointId);
    assert.deepEqual(restored.restored, ['src/a.txt']);
    assert.equal(readFileSync(join(h.rootA, 'src/a.txt'), 'utf8'), 'alpha-0\n');
  });
});
