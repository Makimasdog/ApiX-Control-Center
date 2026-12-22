/**
 * SSH 传输抽象层：真实 OpenSSH 执行器 + 隔离本地测试传输
 *
 * 安全约束：
 *   - 真实 OpenSSH 传输强制 BatchMode=yes、StrictHostKeyChecking=yes、ForwardAgent=no、
 *     ClearAllForwardings=yes、ControlMaster=no，禁止密码交互与端口监听/转发。
 *   - 绝不在远端安装任何组件。
 *   - 隔离本地测试传输仅在单元测试或显式 APIX_SSH_TEST_FIXTURE=1 + APIX_SSH_TEST_ROOT 环境下启用，
 *     所有文件与 Git 操作严格限制在指定的临时目录内，零网络请求。
 */
import {spawn} from 'node:child_process';
import {existsSync, mkdirSync, realpathSync, statSync} from 'node:fs';
import {dirname, isAbsolute, join, relative, resolve, sep} from 'node:path';
import type {SshHostEntry} from './ssh-config.js';

export interface SshExecResult {
  stdout: string;
  stderr: string;
  exitCode: number;
  timedOut?: boolean;
  truncated?: boolean;
}

export interface SshExecOptions {
  timeoutMs?: number;
  maxOutputBytes?: number;
  cwd?: string;
  stdin?: string;
  env?: Record<string, string>;
}

export interface SshTransport {
  readonly kind: 'openssh' | 'local-test';
  readonly description: string;
  exec(host: SshHostEntry, command: string, options?: SshExecOptions): Promise<SshExecResult>;
  execArgs?(host: SshHostEntry, program: string, args: string[], options?: SshExecOptions): Promise<SshExecResult>;
  close?(host: SshHostEntry): void;
  /** 仅测试传输实现，用于验证断线重连、远端自有任务记录与隔离 fake CLI 执行。 */
  readonly rootDir?: string;
  readonly stateRootDir?: string;
  resolveLocalCli?(cliId: string, binary: string): string | null;
  simulateDisconnect?(alias: string): void;
  restoreConnection?(alias: string): void;
  isDisconnected?(alias: string): boolean;
}

const DEFAULT_TIMEOUT_MS = 20_000;
const DEFAULT_MAX_OUTPUT_BYTES = 256 * 1024;

export function shQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

function runProcess(
  file: string,
  args: string[],
  options: {
    cwd?: string;
    stdin?: string;
    timeoutMs: number;
    maxOutputBytes: number;
    env?: NodeJS.ProcessEnv;
  },
): Promise<SshExecResult> {
  return new Promise((resolvePromise, rejectPromise) => {
    let settled = false;
    let timedOut = false;
    let truncated = false;
    let outBytes = 0;
    let errBytes = 0;
    const outChunks: Buffer[] = [];
    const errChunks: Buffer[] = [];

    const child = spawn(file, args, {
      cwd: options.cwd,
      env: options.env,
      shell: false,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });

    const timer = setTimeout(() => {
      timedOut = true;
      try {
        child.kill('SIGTERM');
      } catch {
        // ignore
      }
      setTimeout(() => {
        try {
          child.kill('SIGKILL');
        } catch {
          // ignore
        }
      }, 1500).unref();
    }, options.timeoutMs);

    const pushChunk = (chunks: Buffer[], chunk: Buffer, isErr: boolean) => {
      const current = isErr ? errBytes : outBytes;
      const remaining = options.maxOutputBytes - current;
      if (remaining <= 0) {
        truncated = true;
        return;
      }
      const slice = chunk.length > remaining ? chunk.subarray(0, remaining) : chunk;
      if (chunk.length > remaining) truncated = true;
      chunks.push(slice);
      if (isErr) errBytes += slice.length;
      else outBytes += slice.length;
    };

    child.stdout.on('data', (chunk: Buffer) => pushChunk(outChunks, chunk, false));
    child.stderr.on('data', (chunk: Buffer) => pushChunk(errChunks, chunk, true));

    child.on('error', err => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      rejectPromise(err);
    });

    child.on('close', code => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolvePromise({
        stdout: Buffer.concat(outChunks).toString('utf8'),
        stderr: Buffer.concat(errChunks).toString('utf8'),
        exitCode: timedOut ? 124 : (code ?? 1),
        ...(timedOut ? {timedOut: true} : {}),
        ...(truncated ? {truncated: true} : {}),
      });
    });

    if (options.stdin !== undefined) {
      child.stdin.write(options.stdin);
    }
    child.stdin.end();
  });
}

export function buildOpenSshArgs(host: SshHostEntry, remoteCommand: string, options: {knownHostsPath?: string; configPath?: string} = {}): string[] {
  const args = [
    '-T',
    '-o', 'BatchMode=yes',
    '-o', 'StrictHostKeyChecking=yes',
    '-o', 'ForwardAgent=no',
    '-o', 'ClearAllForwardings=yes',
    '-o', 'ControlMaster=no',
    '-o', 'ConnectTimeout=10',
    '-o', 'ServerAliveInterval=15',
    '-o', 'ServerAliveCountMax=2',
  ];
  if (options.configPath && existsSync(options.configPath)) {
    args.push('-F', options.configPath);
  }
  if (options.knownHostsPath && existsSync(options.knownHostsPath)) {
    args.push('-o', `UserKnownHostsFile=${options.knownHostsPath}`);
  }
  if (host.port && host.port !== 22) {
    args.push('-p', String(host.port));
  }
  // `--` 防止主机别名以 `-` 开头时被 ssh 解析为选项
  args.push('--', host.alias, remoteCommand);
  return args;
}

export function createOpenSshTransport(options: {knownHostsPath?: string; configPath?: string; sshBinary?: string} = {}): SshTransport {
  const sshBinary = options.sshBinary || 'ssh';
  return {
    kind: 'openssh',
    description: '本机 OpenSSH 客户端（BatchMode=yes, StrictHostKeyChecking=yes, 禁端口转发）',
    async exec(host, command, execOpts = {}) {
      const wrapped = execOpts.cwd ? `cd ${shQuote(execOpts.cwd)} && ${command}` : command;
      const args = buildOpenSshArgs(host, wrapped, {
        configPath: options.configPath,
        knownHostsPath: options.knownHostsPath,
      });
      return runProcess(sshBinary, args, {
        timeoutMs: execOpts.timeoutMs ?? DEFAULT_TIMEOUT_MS,
        maxOutputBytes: execOpts.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES,
        stdin: execOpts.stdin,
      });
    },
  };
}

function isInsideDir(rootReal: string, targetReal: string): boolean {
  const a = process.platform === 'win32' ? rootReal.toLowerCase() : rootReal;
  const b = process.platform === 'win32' ? targetReal.toLowerCase() : targetReal;
  return b === a || b.startsWith(a.endsWith(sep) ? a : a + sep);
}

/**
 * 隔离本地测试传输：把远端 POSIX 根目录映射到本机一个独立的临时目录。
 * 绝不访问网络，绝不触碰真实远端，仅用于自动化单元测试与浏览器端到端验收。
 */
export function createLocalTestSshTransport(
  rootDir: string,
  options: {
    remoteRoot?: string;
    stateRoot?: string;
    cliBinDir?: string;
    cliBins?: Record<string, string>;
  } = {},
): SshTransport {
  const resolvedRoot = realpathSync.native(rootDir);
  if (!statSync(resolvedRoot).isDirectory()) {
    throw new Error('隔离测试传输根目录必须是已存在的目录');
  }
  const virtualRemoteRoot = (options.remoteRoot || '/workspace/project').replace(/\/+$/, '') || '/workspace/project';
  const defaultStateRoot = join(dirname(resolvedRoot), '.apix-ssh-test-state');
  const rawStateRoot = options.stateRoot?.trim() || defaultStateRoot;
  mkdirSync(rawStateRoot, {recursive: true});
  const resolvedStateRoot = realpathSync.native(rawStateRoot);
  const cliBinDir = options.cliBinDir?.trim() ? resolve(options.cliBinDir.trim()) : null;
  const cliBins = options.cliBins ?? {};
  const disconnected = new Set<string>();

  function resolveLocalCli(cliId: string, binary: string): string | null {
    const explicit = cliBins[cliId] ?? cliBins[binary];
    if (explicit && isAbsolute(explicit) && existsSync(explicit) && statSync(explicit).isFile()) {
      return realpathSync.native(explicit);
    }
    if (!cliBinDir || !existsSync(cliBinDir) || !statSync(cliBinDir).isDirectory()) {
      return null;
    }
    const candidates = process.platform === 'win32'
      ? [`${binary}.mjs`, `${binary}.js`, `${binary}.cmd`, `${binary}.exe`, binary]
      : [binary, `${binary}.mjs`, `${binary}.js`];
    for (const name of candidates) {
      const candidate = join(cliBinDir, name);
      if (existsSync(candidate) && statSync(candidate).isFile()) {
        return realpathSync.native(candidate);
      }
    }
    return null;
  }

  function mapRemoteCwd(cwd?: string): string {
    if (!cwd || cwd === virtualRemoteRoot) return resolvedRoot;
    if (!cwd.startsWith(virtualRemoteRoot + '/')) {
      throw new Error(`测试传输拒绝越界目录：${cwd}`);
    }
    const rel = cwd.slice(virtualRemoteRoot.length + 1);
    const candidate = resolve(resolvedRoot, ...rel.split('/'));
    if (!isInsideDir(resolvedRoot, candidate)) {
      throw new Error(`测试传输拒绝越界目录：${cwd}`);
    }
    if (existsSync(candidate) && !isInsideDir(resolvedRoot, realpathSync.native(candidate))) {
      throw new Error(`测试传输拒绝符号链接越界：${cwd}`);
    }
    return candidate;
  }

  function assertConnected(host: SshHostEntry): void {
    if (disconnected.has(host.alias.toLowerCase())) {
      const err = new Error('SSH 连接已断开（隔离测试模拟）');
      (err as NodeJS.ErrnoException).code = 'ECONNRESET';
      throw err;
    }
  }

  return {
    kind: 'local-test',
    description: `隔离本地测试传输（映射至临时目录，未实测真实远端）`,
    rootDir: resolvedRoot,
    stateRootDir: resolvedStateRoot,
    resolveLocalCli,
    simulateDisconnect(alias: string) {
      disconnected.add(alias.toLowerCase());
    },
    restoreConnection(alias: string) {
      disconnected.delete(alias.toLowerCase());
    },
    isDisconnected(alias: string) {
      return disconnected.has(alias.toLowerCase());
    },
    async execArgs(host, program, args, execOpts = {}) {
      assertConnected(host);
      const cwd = mapRemoteCwd(execOpts.cwd);
      const cleanEnv: NodeJS.ProcessEnv = {
        ...process.env,
        GIT_TERMINAL_PROMPT: '0',
        GIT_ALLOW_PROTOCOL: '',
        ...(execOpts.env ?? {}),
      };
      return runProcess(program, args, {
        cwd,
        env: cleanEnv,
        stdin: execOpts.stdin,
        timeoutMs: execOpts.timeoutMs ?? DEFAULT_TIMEOUT_MS,
        maxOutputBytes: execOpts.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES,
      });
    },
    async exec(host, command, execOpts = {}) {
      assertConnected(host);
      const cwd = mapRemoteCwd(execOpts.cwd);
      const shell = process.platform === 'win32'
        ? {file: join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'), args: ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', command]}
        : {file: '/bin/sh', args: ['-c', command]};
      return runProcess(shell.file, shell.args, {
        cwd,
        env: {...process.env, GIT_TERMINAL_PROMPT: '0', GIT_ALLOW_PROTOCOL: ''},
        stdin: execOpts.stdin,
        timeoutMs: execOpts.timeoutMs ?? DEFAULT_TIMEOUT_MS,
        maxOutputBytes: execOpts.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES,
      });
    },
    close(host) {
      disconnected.add(host.alias.toLowerCase());
    },
  };
}

export function resolveConfiguredTransport(options: {configPath?: string; knownHostsPath?: string} = {}): SshTransport {
  if (process.env.APIX_SSH_TEST_FIXTURE === '1' && process.env.APIX_SSH_TEST_ROOT?.trim()) {
    const testRoot = process.env.APIX_SSH_TEST_ROOT.trim();
    if (isAbsolute(testRoot) && existsSync(testRoot) && statSync(testRoot).isDirectory()) {
      const virtualRoot = process.env.APIX_SSH_TEST_REMOTE_ROOT?.trim() || '/workspace/project';
      const stateRoot = process.env.APIX_SSH_TEST_STATE_ROOT?.trim() || undefined;
      const cliBinDir = process.env.APIX_SSH_TEST_CLI_BIN_DIR?.trim() || undefined;
      const relCheck = relative(process.cwd(), testRoot);
      if (relCheck !== '' || process.env.APIX_SSH_TEST_FIXTURE === '1') {
        return createLocalTestSshTransport(testRoot, {remoteRoot: virtualRoot, stateRoot, cliBinDir});
      }
    }
  }
  return createOpenSshTransport(options);
}
