import assert from 'node:assert/strict';
import {mkdtemp, mkdir, readFile, rm, symlink, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {git} from '../src/projects/git.mjs';
import {
  computeKeyFingerprint,
  listConfiguredSshHosts,
  parseOpenSshConfig,
  verifyHostAgainstKnownHosts,
} from '../dist/src/projects/ssh-config.js';
import {
  buildOpenSshArgs,
  createLocalTestSshTransport,
} from '../dist/src/projects/ssh-transport.js';
import {
  createSshWorkspaceService,
  isSensitiveCommand,
  normalizeRemoteRelative,
  validateRemoteRoot,
  validateTaskId,
} from '../dist/src/projects/ssh-workspace.js';

const FAKE_KEY_BLOB = Buffer.from('ssh-ed25519-isolated-test-public-key-blob-01').toString('base64');
const FAKE_FINGERPRINT = computeKeyFingerprint(FAKE_KEY_BLOB);
const WRONG_FINGERPRINT = computeKeyFingerprint(Buffer.from('wrong-host-key').toString('base64'));

async function createSshFixture() {
  const dir = await mkdtemp(join(tmpdir(), 'apix-ssh-unit-'));
  const sshDir = join(dir, 'ssh');
  const remoteDir = join(dir, 'remote-repo');
  const outsideFile = join(dir, 'outside-secret.txt');
  await mkdir(sshDir, {recursive: true});
  await mkdir(join(remoteDir, 'src'), {recursive: true});
  await writeFile(outsideFile, 'do-not-read', 'utf8');
  await writeFile(join(remoteDir, 'README.md'), '# Remote Demo\nhello world\n', 'utf8');
  await writeFile(join(remoteDir, 'src', 'app.js'), 'export const value = 1;\n', 'utf8');
  await git(remoteDir, ['init', '-b', 'main']);
  await git(remoteDir, ['config', 'user.name', 'SSH Tester']);
  await git(remoteDir, ['config', 'user.email', 'ssh@example.invalid']);
  await git(remoteDir, ['add', '--', 'README.md', 'src/app.js']);
  await git(remoteDir, ['commit', '-m', 'init remote repo']);

  const extraConfig = join(sshDir, 'extra.conf');
  await writeFile(extraConfig, `
Host included-box
  HostName 192.0.2.20
  User ci
  Port 2222
`, 'utf8');

  const configPath = join(sshDir, 'config');
  await writeFile(configPath, `
Include ${extraConfig}

Host *
  ServerAliveInterval 30

Match host prod-*
  User forbidden

Host dev-box
  HostName 192.0.2.10
  User wyy
  Port 22
  IdentityFile ~/.ssh/id_ed25519
  ForwardAgent yes

Host unknown-box
  HostName 192.0.2.99
  User guest
  Port 2200

Host !excluded
  HostName 192.0.2.50
`, 'utf8');

  const knownHostsPath = join(sshDir, 'known_hosts');
  await writeFile(knownHostsPath, `192.0.2.10 ssh-ed25519 ${FAKE_KEY_BLOB}\n`, 'utf8');

  const perms = new Map([
    ['proj-a', 'full_access'],
    ['proj-b', 'read_only'],
    ['proj-c', 'full_access'],
  ]);
  const stateDir = join(dir, 'ssh-state');
  const cliBinDir = join(dir, 'fake-cli-bin');
  await mkdir(stateDir, {recursive: true});
  await mkdir(cliBinDir, {recursive: true});

  const fakeCodexPath = join(cliBinDir, 'codex.mjs');
  await writeFile(fakeCodexPath, `
const args = process.argv.slice(2);
const mode = args.join(' ');
console.log('FAKE_CODEX_START args=' + JSON.stringify(args));
console.log('FAKE_CODEX_TOKEN_BOUND=' + Boolean(process.env.APIX_SSH_TASK_TOKEN));
if (mode.includes('LONG_RUN')) {
  console.log('FAKE_CODEX_TICK_1');
  const timer = setInterval(() => {
    console.log('FAKE_CODEX_HEARTBEAT');
  }, 400);
  setTimeout(() => {
    clearInterval(timer);
    console.log('FAKE_CODEX_LONG_DONE');
    process.exit(0);
  }, 30000);
  process.on('SIGTERM', () => {
    clearInterval(timer);
    console.log('FAKE_CODEX_SIGTERM');
    process.exit(143);
  });
} else {
  setTimeout(() => {
    console.log('FAKE_CODEX_FINISHED_OK');
    process.exit(0);
  }, 250);
}
`, 'utf8');

  const transport = createLocalTestSshTransport(remoteDir, {
    remoteRoot: '/workspace/project',
    stateRoot: stateDir,
    cliBinDir,
  });
  const service = createSshWorkspaceService({
    project: id => {
      if (!perms.has(id)) throw new Error('项目不存在');
      return {id, name: id, path: remoteDir};
    },
    permissions: {get: id => ({mode: perms.get(id) ?? 'read_only'})},
    transport,
    configPath,
    knownHostsPath,
  });

  return {
    dir,
    sshDir,
    remoteDir,
    stateDir,
    cliBinDir,
    outsideFile,
    configPath,
    knownHostsPath,
    service,
    transport,
    cleanup: () => rm(dir, {recursive: true, force: true}),
  };
}

test('OpenSSH config 解析：仅提取具体别名，跳过通配符/Match/取反，不读取私钥内容', async () => {
  const f = await createSshFixture();
  try {
    const parsed = parseOpenSshConfig(f.configPath);
    assert.equal(parsed.exists, true);
    assert.deepEqual(parsed.hosts.map(h => h.alias), ['dev-box', 'included-box', 'unknown-box']);
    const dev = parsed.hosts.find(h => h.alias === 'dev-box');
    assert.equal(dev.hostName, '192.0.2.10');
    assert.equal(dev.user, 'wyy');
    assert.equal(dev.port, 22);
    assert.equal(dev.forwardAgent, true);
    assert.equal(dev.identityFile, '~/.ssh/id_ed25519');
    const inc = parsed.hosts.find(h => h.alias === 'included-box');
    assert.equal(inc.port, 2222);
  } finally {
    await f.cleanup();
  }
});

test('known_hosts 校验与 OpenSSH 安全参数强制约束', async () => {
  const f = await createSshFixture();
  try {
    const listed = listConfiguredSshHosts(f.configPath, f.knownHostsPath);
    const dev = listed.hosts.find(h => h.alias === 'dev-box');
    const unknown = listed.hosts.find(h => h.alias === 'unknown-box');
    assert.equal(dev.identity.status, 'trusted');
    assert.equal(dev.identity.fingerprint, FAKE_FINGERPRINT);
    assert.equal(unknown.identity.status, 'unknown');

    const mismatch = verifyHostAgainstKnownHosts(dev, f.knownHostsPath, WRONG_FINGERPRINT);
    assert.equal(mismatch.status, 'mismatch');

    const args = buildOpenSshArgs({...dev, alias: '-bad-alias'}, 'pwd', {
      configPath: f.configPath,
      knownHostsPath: f.knownHostsPath,
    });
    assert(args.includes('BatchMode=yes'));
    assert(args.includes('StrictHostKeyChecking=yes'));
    assert(args.includes('ForwardAgent=no'));
    assert(args.includes('ClearAllForwardings=yes'));
    assert(args.includes('ControlMaster=no'));
    const sepIdx = args.indexOf('--');
    assert(sepIdx >= 0 && args[sepIdx + 1] === '-bad-alias');
  } finally {
    await f.cleanup();
  }
});

test('路径与敏感命令校验：拒绝穿越、根目录与未确认敏感命令', () => {
  assert.equal(validateRemoteRoot('/home/user/repo/'), '/home/user/repo');
  assert.throws(() => validateRemoteRoot('/'));
  assert.throws(() => validateRemoteRoot('relative/path'));
  assert.throws(() => validateRemoteRoot('/home/../etc'));
  assert.throws(() => validateRemoteRoot('/home/user\0repo'));
  assert.equal(normalizeRemoteRelative('src/app.js'), 'src/app.js');
  assert.throws(() => normalizeRemoteRelative('../secret.txt'));
  assert.throws(() => normalizeRemoteRelative('/etc/passwd'));
  assert.throws(() => normalizeRemoteRelative('C:\\Windows\\win.ini'));
  assert.equal(isSensitiveCommand('ls -la'), false);
  assert.equal(isSensitiveCommand('rm -rf dist'), true);
  assert.equal(isSensitiveCommand('git push origin main'), true);
  assert.equal(isSensitiveCommand('sudo systemctl restart app'), true);
});

test('权限、确认门禁、跨项目隔离与主机身份拒绝', async () => {
  const f = await createSshFixture();
  try {
    assert.throws(() => f.service.listHosts('proj-b'), /full_access/);
    await assert.rejects(
      () => f.service.connect('proj-a', {hostAlias: 'dev-box', remoteRoot: '/workspace/project'}),
      /CONFIRMATION_REQUIRED|确认/,
    );
    await assert.rejects(
      () => f.service.connect('proj-a', {
        hostAlias: 'dev-box',
        remoteRoot: '/workspace/project',
        confirmed: true,
        expectedFingerprint: WRONG_FINGERPRINT,
      }),
      /指纹不匹配/,
    );
    await assert.rejects(
      () => f.service.connect('proj-a', {
        hostAlias: 'unknown-box',
        remoteRoot: '/workspace/project',
        confirmed: true,
        confirmedHostKey: false,
      }),
      /主机身份/,
    );

    const session = await f.service.connect('proj-a', {
      hostAlias: 'dev-box',
      remoteRoot: '/workspace/project',
      confirmed: true,
    });
    assert.equal(session.status, 'connected');
    assert.throws(() => f.service.getStatus('proj-c', session.sessionId), /未找到当前项目/);
  } finally {
    await f.cleanup();
  }
});

test('隔离本地传输端到端：浏览/编辑乐观锁/Git/终端/Agent/资源监控/断线重连', async () => {
  const f = await createSshFixture();
  try {
    const session = await f.service.connect('proj-a', {
      hostAlias: 'dev-box',
      remoteRoot: '/workspace/project',
      confirmed: true,
    });

    // 目录浏览与符号链接越界拦截
    const tree = await f.service.listFiles('proj-a', session.sessionId, '', false);
    assert(tree.entries.some(e => e.name === 'README.md'));
    assert(tree.entries.some(e => e.name === 'src' && e.kind === 'dir'));
    await assert.rejects(() => f.service.readFile('proj-a', session.sessionId, '../outside-secret.txt'), /项目目录之外/);
    try {
      await symlink(f.outsideFile, join(f.remoteDir, 'escape-link.txt'));
      await assert.rejects(() => f.service.readFile('proj-a', session.sessionId, 'escape-link.txt'), /符号链接|项目目录之外/);
    } catch {
      // Windows 非管理员环境下创建符号链接可能被系统策略拒绝，跳过此可选断言
    }

    // 读取、未确认拒写、乐观锁冲突、确认保存
    const readme = await f.service.readFile('proj-a', session.sessionId, 'README.md');
    assert.match(readme.content, /Remote Demo/);
    await assert.rejects(
      () => f.service.saveFile('proj-a', session.sessionId, {path: 'README.md', content: 'x', expectedSha256: readme.sha256}),
      /确认/,
    );
    await assert.rejects(
      () => f.service.saveFile('proj-a', session.sessionId, {path: 'README.md', content: 'x', expectedSha256: 'stale', confirmed: true}),
      /修改/,
    );
    const saved = await f.service.saveFile('proj-a', session.sessionId, {
      path: 'README.md',
      content: '# Remote Demo\nupdated via ssh workspace\n',
      expectedSha256: readme.sha256,
      confirmed: true,
    });
    assert.match(await readFile(join(f.remoteDir, 'README.md'), 'utf8'), /updated via ssh workspace/);
    assert.ok(saved.sha256);

    // Git 状态、diff、stage、未确认 commit 拒绝、确认 commit、log
    const st1 = await f.service.gitStatus('proj-a', session.sessionId);
    assert.equal(st1.isRepo, true);
    assert(st1.entries.some(e => e.path === 'README.md' && e.scope === 'unstaged'));
    const diff = await f.service.gitDiff('proj-a', session.sessionId, 'README.md', 'unstaged');
    assert.match(diff.diff, /updated via ssh workspace/);
    await f.service.gitAction('proj-a', session.sessionId, {action: 'stage', paths: ['README.md']});
    await assert.rejects(
      () => f.service.gitAction('proj-a', session.sessionId, {action: 'commit', message: 'unconfirmed'}),
      /确认/,
    );
    await f.service.gitAction('proj-a', session.sessionId, {action: 'commit', message: 'update readme via ssh', confirmed: true});
    const log = await f.service.gitLog('proj-a', session.sessionId, 5);
    assert.match(log.commits[0].message, /update readme via ssh/);

    // 终端：安全命令执行、敏感命令未确认拒绝
    const safeCmd = await f.service.execTerminal('proj-a', session.sessionId, {command: 'echo apix-ssh-ok'});
    assert.equal(safeCmd.exitCode, 0);
    assert.match(safeCmd.stdout, /apix-ssh-ok/);
    await assert.rejects(
      () => f.service.execTerminal('proj-a', session.sessionId, {command: 'rm -rf tmp-dir'}),
      /确认/,
    );

    // 资源状态（CPU/内存/GPU）与远端 Agent 只读巡检
    const tel = await f.service.getTelemetry('proj-a', session.sessionId);
    assert(tel.cpu.cores >= 1);
    assert(tel.memory.totalBytes > 0);
    assert.equal(tel.gpu.available, false);

    const agentTask = await f.service.runRemoteAgent('proj-a', session.sessionId, {task: '检查项目概览', confirmed: true});
    assert.equal(agentTask.status, 'completed');
    assert.match(agentTask.output, /README\.md|顶层文件/);

    const customTask = await f.service.startTask('proj-a', session.sessionId, {title: '输出标记', command: 'echo tracked-task-done', confirmed: true});
    assert.ok(customTask.pid > 0);
    assert.equal(customTask.remoteRecordBound, true);
    assert.equal('token' in customTask, false);
    let refreshedCustom = customTask;
    for (let i = 0; i < 40 && (refreshedCustom.status === 'running' || refreshedCustom.status === 'starting'); i++) {
      await new Promise(r => setTimeout(r, 150));
      const rr = await f.service.refreshTasks('proj-a', session.sessionId, {taskId: customTask.id});
      refreshedCustom = rr.task;
    }
    assert.equal(refreshedCustom.status, 'completed');
    assert.match(refreshedCustom.output, /tracked-task-done/);
    assert(f.service.listTasks('proj-a', session.sessionId).tasks.length >= 2);

    // 断线检测与重连
    f.service.simulateDisconnect('proj-a', session.sessionId);
    await assert.rejects(() => f.service.listFiles('proj-a', session.sessionId, ''), /已断开/);
    const reconnected = await f.service.reconnect('proj-a', session.sessionId, {confirmed: true});
    assert.equal(reconnected.status, 'connected');
    assert.equal(reconnected.reconnectCount, 1);
    const treeAfter = await f.service.listFiles('proj-a', session.sessionId, '');
    assert(treeAfter.entries.length > 0);
  } finally {
    await f.cleanup();
  }
});

test('真实隔离 fake CLI 异步执行、断线未知、重连查询真实日志与确切停止证据', async () => {
  const f = await createSshFixture();
  const pidAlive = pid => {
    try {
      process.kill(pid, 0);
      return true;
    } catch (err) {
      return err?.code === 'EPERM';
    }
  };
  try {
    const session = await f.service.connect('proj-a', {
      hostAlias: 'dev-box',
      remoteRoot: '/workspace/project',
      confirmed: true,
    });

    // 1. CLI 检测、未安装 CLI 拒绝、缺少费用风险确认拒绝
    const cliList = await f.service.listAgentClis('proj-a', session.sessionId);
    assert.equal(cliList.clis.find(c => c.id === 'codex')?.installed, true);
    assert.equal(cliList.clis.find(c => c.id === 'claude')?.installed, false);
    await assert.rejects(
      () => f.service.startRemoteAgent('proj-a', session.sessionId, {
        cli: 'codex',
        task: 'short check',
        confirmed: true,
      }),
      /费用/,
    );
    await assert.rejects(
      () => f.service.startRemoteAgent('proj-a', session.sessionId, {
        cli: 'claude',
        task: 'short check',
        confirmed: true,
        confirmedCostRisk: true,
      }),
      /未配置 fake CLI|未检测到/,
    );

    // 2. 异步启动长任务 fake CLI：必须立即返回 running 且绑定 PID，不泄露内部 token
    const t0 = Date.now();
    const longAgent = await f.service.startRemoteAgent('proj-a', session.sessionId, {
      cli: 'codex',
      task: 'LONG_RUN verify async',
      confirmed: true,
      confirmedCostRisk: true,
    });
    const elapsedMs = Date.now() - t0;
    assert.ok(elapsedMs < 5000, `startRemoteAgent should return asynchronously, took ${elapsedMs}ms`);
    assert.equal(longAgent.status, 'running');
    assert.equal(longAgent.kind, 'agent');
    assert.equal(longAgent.cliProfile, 'codex');
    assert.equal(longAgent.remoteRecordBound, true);
    assert.equal(longAgent.costRiskConfirmed, true);
    assert.ok(longAgent.pid > 0);
    assert.equal('token' in longAgent, false);
    assert.equal(pidAlive(longAgent.pid), true);

    // 等待 fake CLI 输出首条日志
    await new Promise(r => setTimeout(r, 700));

    // 3. 断线后状态必须标为 unknown，且断线时停止不能伪造 stopped
    f.service.simulateDisconnect('proj-a', session.sessionId);
    const duringDisconnect = f.service.listTasks('proj-a', session.sessionId).tasks.find(t => t.id === longAgent.id);
    assert.equal(duringDisconnect.status, 'unknown');
    assert.match(duringDisconnect.stateNote || '', /断开/);

    const stopWhileDown = await f.service.stopTask('proj-a', session.sessionId, {taskId: longAgent.id, confirmed: true});
    assert.equal(stopWhileDown.status, 'unknown');
    assert.equal(stopWhileDown.stopConfirmed, false);

    // 4. 重连后主动刷新可查到真实状态与日志
    await f.service.reconnect('proj-a', session.sessionId, {confirmed: true});
    const afterReconnect = await f.service.refreshTasks('proj-a', session.sessionId, {taskId: longAgent.id});
    assert.equal(afterReconnect.task.status, 'running');
    assert.match(afterReconnect.task.output, /FAKE_CODEX_START/);
    assert.match(afterReconnect.task.output, /FAKE_CODEX_TOKEN_BOUND=true/);
    assert.match(afterReconnect.task.output, /LONG_RUN verify async/);

    // 5. 停止须有确切终止证据且 OS PID 确实退出
    const stopped = await f.service.stopTask('proj-a', session.sessionId, {taskId: longAgent.id, confirmed: true});
    assert.equal(stopped.status, 'stopped');
    assert.equal(stopped.stopConfirmed, true);
    assert.ok(stopped.stopEvidence && stopped.stopEvidence.length > 0);
    assert.equal(pidAlive(longAgent.pid), false);

    // 6. 短任务 fake CLI 自然完成并可读取 exitCode=0 与输出
    const shortAgent = await f.service.startRemoteAgent('proj-a', session.sessionId, {
      cli: 'codex',
      task: 'SHORT_RUN done check',
      confirmed: true,
      confirmedCostRisk: true,
    });
    let shortCur = shortAgent;
    for (let i = 0; i < 30 && (shortCur.status === 'running' || shortCur.status === 'starting'); i++) {
      await new Promise(r => setTimeout(r, 150));
      const rr = await f.service.refreshTasks('proj-a', session.sessionId, {taskId: shortAgent.id});
      shortCur = rr.task;
    }
    assert.equal(shortCur.status, 'completed');
    assert.equal(shortCur.exitCode, 0);
    assert.match(shortCur.output, /FAKE_CODEX_FINISHED_OK/);

    // 7. 安全路径校验与身份绑定篡改拒绝
    assert.throws(() => validateTaskId('../escape-task'));
    assert.throws(() => validateTaskId('task-../../etc'));
    const metaPath = join(f.stateDir, 'tasks', shortAgent.id, 'meta.json');
    const tampered = JSON.parse(await readFile(metaPath, 'utf8'));
    tampered.token = 'tampered-invalid-token';
    await writeFile(metaPath, JSON.stringify(tampered), 'utf8');
    const tamperedRes = await f.service.refreshTasks('proj-a', session.sessionId, {taskId: shortAgent.id});
    assert.equal(tamperedRes.task.status, 'unknown');
    assert.equal(tamperedRes.task.remoteRecordBound, false);
    assert.match(tamperedRes.task.error || '', /令牌/);
    await assert.rejects(() => f.service.refreshTasks('proj-c', session.sessionId, {taskId: shortAgent.id}), /未找到当前项目/);
  } finally {
    await f.cleanup();
  }
});
