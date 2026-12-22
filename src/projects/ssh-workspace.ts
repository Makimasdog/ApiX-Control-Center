/**
 * SSH 远程项目工作区核心服务
 *
 * 覆盖能力：
 *   - 读取本机 OpenSSH 已配置主机与 known_hosts 身份校验（零探测、零密码）
 *   - 显式确认连接、主机身份校验、断线检测与重新连接
 *   - 远程项目目录浏览、文本读取、带乐观锁（SHA256）的编辑保存
 *   - 远程 Git 状态、差异、提交日志、暂存/取消暂存、提交（须确认）
 *   - 远端终端命令执行（工具限制 + 敏感命令须确认 + 输出截断与脱敏）
 *   - 远端 Agent 有界巡检/任务执行（须确认、不安装远端组件）
 *   - CPU / GPU / 内存状态采集与长任务跟踪（启动/停止/查看输出）
 *
 * 隔离与授权：
 *   - 所有接口校验项目存在与 permissions.get(projectId).mode === 'full_access'
 *   - 会话严格绑定 projectId，拒绝跨项目复用
 *   - 所有路径强制归一化并校验 realpath 在 remoteRoot 之内
 */
import {createHash, randomBytes, randomUUID} from 'node:crypto';
import {spawn} from 'node:child_process';
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  readdirSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import {cpus, freemem, loadavg, totalmem, uptime} from 'node:os';
import {basename, dirname, extname, isAbsolute, join, relative, resolve, sep} from 'node:path';
import {ToolError, redact} from '../assistant/tool-governance.js';
import {
  defaultKnownHostsPath,
  defaultSshConfigPath,
  listConfiguredSshHosts,
  parseOpenSshConfig,
  verifyHostAgainstKnownHosts,
  type HostIdentityCheck,
  type SshHostEntry,
} from './ssh-config.js';
import {resolveConfiguredTransport, shQuote, type SshTransport} from './ssh-transport.js';

export interface SshSessionRecord {
  sessionId: string;
  projectId: string;
  host: SshHostEntry;
  remoteRoot: string;
  status: 'connected' | 'disconnected';
  identity: HostIdentityCheck;
  connectedAt: string;
  lastSeenAt: string;
  disconnectedAt?: string;
  lastError?: string;
  reconnectCount: number;
  transportKind: 'openssh' | 'local-test';
  transportDescription: string;
}

export interface SshTerminalEntry {
  id: string;
  command: string;
  cwd: string;
  stdout: string;
  stderr: string;
  exitCode: number;
  sensitive: boolean;
  truncated: boolean;
  ranAt: string;
  durationMs: number;
}

export type SshAgentCliId = 'claude' | 'codex' | 'pi' | 'opencode';

export interface SshAgentCliSpec {
  id: SshAgentCliId;
  label: string;
  binary: string;
  buildArgs: (prompt: string) => string[];
}

export const SSH_AGENT_CLIS: readonly SshAgentCliSpec[] = [
  {id: 'claude', label: 'Claude Code CLI', binary: 'claude', buildArgs: prompt => ['-p', prompt]},
  {id: 'codex', label: 'Codex CLI', binary: 'codex', buildArgs: prompt => ['exec', prompt]},
  {id: 'pi', label: 'Pi Coding Agent CLI', binary: 'pi', buildArgs: prompt => ['-p', prompt]},
  {id: 'opencode', label: 'OpenCode CLI', binary: 'opencode', buildArgs: prompt => ['run', prompt]},
];

export type SshTaskStatus = 'starting' | 'running' | 'completed' | 'failed' | 'stopped' | 'unknown';

export interface SshTrackedTask {
  id: string;
  title: string;
  kind: 'command' | 'agent' | 'inspect';
  cliProfile?: SshAgentCliId;
  command: string;
  status: SshTaskStatus;
  startedAt: string;
  endedAt?: string;
  exitCode?: number;
  pid?: number;
  pgid?: number;
  output: string;
  logTruncated?: boolean;
  error?: string;
  stateNote?: string;
  lastCheckedAt?: string;
  stopRequestedAt?: string;
  stopConfirmed?: boolean;
  stopEvidence?: string;
  remoteRecordBound?: boolean;
  costRiskConfirmed?: boolean;
}

interface InternalTaskRecord {
  task: SshTrackedTask;
  token?: string;
  ownerProjectId: string;
  hostAlias: string;
  hostFingerprint?: string;
  remoteRoot: string;
  localTaskDir?: string;
  childPid?: number;
}

interface RemoteTaskMeta {
  taskId: string;
  kind: 'command' | 'agent';
  ownerProjectId: string;
  hostAlias: string;
  hostFingerprint?: string;
  remoteRoot: string;
  token: string;
  pid: number;
  pgid?: number;
  childPid?: number;
  startedAt: string;
  endedAt?: string;
  exitCode?: number | null;
  status?: SshTaskStatus;
  stopRequestedAt?: string;
  stopConfirmed?: boolean;
  stopEvidence?: string;
}

const TASK_ID_RE = /^(?:task|agent|inspect)-[a-f0-9-]{8,36}$/;

export function validateTaskId(raw: unknown): string {
  const value = String(raw ?? '').trim();
  if (!TASK_ID_RE.test(value)) {
    throw new ToolError('INVALID_ARGUMENTS', '任务 ID 格式无效', 'correct_input');
  }
  return value;
}

function publicTask(record: InternalTaskRecord): SshTrackedTask {
  return {...record.task};
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    // EPERM 意味着进程存在但当前无权限发信号
    return code === 'EPERM';
  }
}

function readBoundedTail(filePath: string, maxBytes: number): {text: string; truncated: boolean} {
  if (!existsSync(filePath)) return {text: '', truncated: false};
  const st = statSync(filePath);
  if (st.size <= 0) return {text: '', truncated: false};
  const readBytes = Math.min(st.size, maxBytes);
  const offset = Math.max(0, st.size - readBytes);
  const buf = Buffer.alloc(readBytes);
  const fd = openSync(filePath, 'r');
  try {
    readSync(fd, buf, 0, readBytes, offset);
  } finally {
    closeSync(fd);
  }
  return {text: buf.toString('utf8'), truncated: st.size > maxBytes};
}

function writeJsonAtomic(filePath: string, data: unknown): void {
  const tmp = `${filePath}.${randomUUID().slice(0, 8)}.tmp`;
  writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8');
  renameSync(tmp, filePath);
}

function sleepMs(ms: number): Promise<void> {
  return new Promise(resolvePromise => setTimeout(resolvePromise, ms));
}

/**
 * 隔离本地测试传输下的轻量监督脚本：
 *   - 仅运行在 temp 目录，不安装任何远端组件，不监听任何端口
 *   - 把真实子进程 stdout/stderr 写入 output.log
 *   - 支持通过 stop.requested（带身份 token）或 SIGTERM/SIGINT 终止子进程树
 *   - 退出时原子写入 exit.code 与 meta.json
 */
const LOCAL_SUPERVISOR_SOURCE = [
  "const fs = require('node:fs');",
  "const path = require('node:path');",
  "const {spawn, spawnSync} = require('node:child_process');",
  "const specPath = process.env.APIX_SSH_TASK_SPEC;",
  "if (!specPath) process.exit(2);",
  "const spec = JSON.parse(fs.readFileSync(specPath, 'utf8'));",
  "const writeJson = (p, obj) => { const t = p + '.' + process.pid + '.tmp'; fs.writeFileSync(t, JSON.stringify(obj, null, 2)); fs.renameSync(t, p); };",
  "const writeExit = code => { const t = spec.exitPath + '.' + process.pid + '.tmp'; fs.writeFileSync(t, String(code) + '\\n'); fs.renameSync(t, spec.exitPath); };",
  "const logStream = fs.createWriteStream(spec.logPath, {flags: 'a'});",
  "const env = Object.assign({}, process.env, {APIX_SSH_TASK_TOKEN: spec.token, GIT_TERMINAL_PROMPT: '0', GIT_ALLOW_PROTOCOL: ''});",
  "let child;",
  "if (spec.mode === 'program') {",
  "  const isJs = /\\.(?:mjs|cjs|js)$/i.test(spec.program);",
  "  const file = isJs ? process.execPath : spec.program;",
  "  const args = isJs ? [spec.program].concat(spec.args || []) : (spec.args || []);",
  "  child = spawn(file, args, {cwd: spec.cwd, env, shell: false, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, detached: process.platform !== 'win32'});",
  "} else {",
  "  const sh = process.platform === 'win32'",
  "    ? {file: path.join(process.env.SystemRoot || 'C:\\\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'), args: ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', spec.command]}",
  "    : {file: '/bin/sh', args: ['-c', spec.command]};",
  "  child = spawn(sh.file, sh.args, {cwd: spec.cwd, env, shell: false, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, detached: process.platform !== 'win32'});",
  "}",
  "const meta = Object.assign({}, spec.initialMeta, {pid: process.pid, pgid: process.pid, childPid: child.pid || 0, status: 'running'});",
  "writeJson(spec.metaPath, meta);",
  "if (child.stdout) child.stdout.pipe(logStream, {end: false});",
  "if (child.stderr) child.stderr.pipe(logStream, {end: false});",
  "let stopping = false;",
  "let stopEvidence = null;",
  "let done = false;",
  "const killTree = (reason) => {",
  "  if (stopping || done) return;",
  "  stopping = true;",
  "  stopEvidence = reason;",
  "  if (child && child.pid) {",
  "    try {",
  "      if (process.platform === 'win32') {",
  "        spawnSync('taskkill', ['/T', '/F', '/PID', String(child.pid)], {windowsHide: true});",
  "      } else {",
  "        try { process.kill(-child.pid, 'SIGTERM'); } catch { child.kill('SIGTERM'); }",
  "        setTimeout(() => { if (!done) { try { process.kill(-child.pid, 'SIGKILL'); } catch { try { child.kill('SIGKILL'); } catch {} } } }, 1200).unref();",
  "      }",
  "    } catch {}",
  "  }",
  "};",
  "const poll = setInterval(() => {",
  "  if (stopping || done) return;",
  "  try {",
  "    if (fs.existsSync(spec.stopPath)) {",
  "      const req = JSON.parse(fs.readFileSync(spec.stopPath, 'utf8'));",
  "      if (req && req.token === spec.token) {",
  "        meta.stopRequestedAt = req.requestedAt || new Date().toISOString();",
  "        killTree('收到带身份校验的停止请求并终止进程树（PID ' + (child.pid || 0) + '）');",
  "      }",
  "    }",
  "  } catch {}",
  "}, 100);",
  "poll.unref();",
  "process.on('SIGTERM', () => killTree('监督进程收到 SIGTERM 并终止子进程树'));",
  "process.on('SIGINT', () => killTree('监督进程收到 SIGINT 并终止子进程树'));",
  "const finalize = (code) => {",
  "  if (done) return;",
  "  done = true;",
  "  clearInterval(poll);",
  "  const exitCode = typeof code === 'number' ? code : (stopping ? 143 : 1);",
  "  meta.endedAt = new Date().toISOString();",
  "  meta.exitCode = exitCode;",
  "  if (stopping) {",
  "    meta.status = 'stopped';",
  "    meta.stopConfirmed = true;",
  "    meta.stopEvidence = stopEvidence || '进程已确认退出';",
  "  } else {",
  "    meta.status = exitCode === 0 ? 'completed' : 'failed';",
  "  }",
  "  writeExit(exitCode);",
  "  writeJson(spec.metaPath, meta);",
  "  logStream.end(() => process.exit(0));",
  "};",
  "child.on('error', err => { logStream.write(String(err) + '\\n'); finalize(127); });",
  "child.on('close', code => finalize(code));",
].join('\n');

const POSIX_SUPERVISOR_PY = [
  'import json, os, signal, subprocess, sys, time',
  'spec_path = sys.argv[1]',
  'with open(spec_path, "r", encoding="utf-8") as f: spec = json.load(f)',
  'def write_json(p, obj):',
  '  tmp = p + "." + str(os.getpid()) + ".tmp"',
  '  with open(tmp, "w", encoding="utf-8") as f: json.dump(obj, f)',
  '  os.replace(tmp, p)',
  'def write_exit(code):',
  '  tmp = spec["exitPath"] + "." + str(os.getpid()) + ".tmp"',
  '  with open(tmp, "w", encoding="utf-8") as f: f.write(str(code) + "\\n")',
  '  os.replace(tmp, spec["exitPath"])',
  'env = dict(os.environ)',
  'env["APIX_SSH_TASK_TOKEN"] = spec["token"]',
  'env["GIT_TERMINAL_PROMPT"] = "0"',
  'cmd = spec["argv"] if spec["mode"] == "program" else ["/bin/sh", "-c", spec["command"]]',
  'log_f = open(spec["logPath"], "ab", buffering=0)',
  'proc = subprocess.Popen(cmd, cwd=spec["cwd"], env=env, stdin=subprocess.DEVNULL, stdout=log_f, stderr=subprocess.STDOUT, start_new_session=True)',
  'meta = dict(spec["initialMeta"])',
  'meta["pid"] = os.getpid()',
  'meta["pgid"] = proc.pid',
  'meta["childPid"] = proc.pid',
  'meta["status"] = "running"',
  'write_json(spec["metaPath"], meta)',
  'stopping = False',
  'def handle_stop(signum, frame):',
  '  global stopping',
  '  stopping = True',
  '  try: os.killpg(proc.pid, signal.SIGTERM)',
  '  except Exception: pass',
  'signal.signal(signal.SIGTERM, handle_stop)',
  'signal.signal(signal.SIGINT, handle_stop)',
  'code = proc.wait()',
  'log_f.close()',
  'write_exit(code)',
  'meta["endedAt"] = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())',
  'meta["exitCode"] = code',
  'if stopping:',
  '  meta["status"] = "stopped"',
  '  meta["stopConfirmed"] = True',
  '  meta["stopEvidence"] = f"进程组 {proc.pid} 已收到停止信号并确认退出（exit={code}）"',
  'else:',
  '  meta["status"] = "completed" if code == 0 else "failed"',
  'write_json(spec["metaPath"], meta)',
].join('\n');

export interface SshRemoteEntry {
  name: string;
  path: string;
  kind: 'dir' | 'file';
  ext: string;
  size?: number;
}

export interface SshGitStatusEntry {
  path: string;
  origPath?: string;
  code: string;
  scope: 'staged' | 'unstaged' | 'untracked' | 'conflict';
}

export interface SshWorkspaceDeps {
  project: (id: string) => {id: string; name: string; path: string};
  permissions: {get: (projectId: string, subject?: string) => {mode: string}};
  transport?: SshTransport;
  configPath?: string;
  knownHostsPath?: string;
}

const MAX_LIST_ENTRIES = 300;
const MAX_FILE_BYTES = 200 * 1024;
const MAX_COMMAND_LENGTH = 4000;
const MAX_HISTORY_ENTRIES = 50;
const MAX_TASKS = 50;
const MAX_TASK_OUTPUT = 64 * 1024;
const MAX_DIFF_BYTES = 128 * 1024;
const SKIP_DIRS = new Set(['node_modules', '.git']);

const SENSITIVE_COMMAND_PATTERNS: RegExp[] = [
  /\bsudo\b/i,
  /\brm\s+-[^\s]*[rf]/i,
  /\brm\s+/i,
  /\bdel\s+/i,
  /\bRemove-Item\b/i,
  /\bchmod\b/i,
  /\bchown\b/i,
  /\bmkfs\b/i,
  /\bdd\s+/i,
  /\bshutdown\b/i,
  /\breboot\b/i,
  /\bkill(?:all)?\b/i,
  /\bpkill\b/i,
  /\bgit\s+(?:push|reset|clean|rebase|checkout\s+--|branch\s+-D)\b/i,
  /\b(?:curl|wget|Invoke-WebRequest)\b/i,
  /\b(?:npm|pip|pip3|apt|apt-get|yum|dnf|brew|pnpm|yarn)\s+install\b/i,
  /\b(?:systemctl|service)\s+(?:start|stop|restart|enable|disable)\b/i,
];

export function isSensitiveCommand(command: string): boolean {
  return SENSITIVE_COMMAND_PATTERNS.some(rx => rx.test(command));
}

export function validateRemoteRoot(raw: unknown): string {
  const value = String(raw ?? '').trim().replace(/\\/g, '/');
  if (!value || value.includes('\0') || /[\r\n]/.test(value)) {
    throw new ToolError('INVALID_ARGUMENTS', '远程项目路径无效', 'correct_input');
  }
  if (!value.startsWith('/')) {
    throw new ToolError('INVALID_ARGUMENTS', '远程项目路径必须是绝对 POSIX 路径（以 / 开头）', 'correct_input');
  }
  const normalized = value.replace(/\/+/g, '/').replace(/\/$/, '');
  if (!normalized || normalized === '/') {
    throw new ToolError('INVALID_ARGUMENTS', '不允许将系统根目录 / 作为远程项目工作区', 'correct_input');
  }
  const segments = normalized.split('/').slice(1);
  if (segments.some(seg => !seg || seg === '.' || seg === '..')) {
    throw new ToolError('INVALID_ARGUMENTS', '远程项目路径不得包含 .. 或 . 片段', 'correct_input');
  }
  return normalized;
}

export function normalizeRemoteRelative(raw: unknown, allowEmpty = true): string {
  const rawStr = String(raw ?? '').trim().replace(/\\/g, '/');
  if (rawStr.startsWith('/') || /^[a-zA-Z]:/.test(rawStr)) {
    throw new ToolError('INVALID_ARGUMENTS', '远程相对路径无效', 'correct_input');
  }
  const value = rawStr.replace(/\/+$/g, '');
  if (!value || value === '.') {
    if (allowEmpty) return '';
    throw new ToolError('INVALID_ARGUMENTS', '请提供有效的远程文件相对路径', 'correct_input');
  }
  if (value.includes('\0') || /[\r\n]/.test(value) || isAbsolute(value)) {
    throw new ToolError('INVALID_ARGUMENTS', '远程相对路径无效', 'correct_input');
  }
  const segments = value.split('/');
  if (segments.some(seg => !seg || seg === '.' || seg === '..')) {
    throw new ToolError('INVALID_ARGUMENTS', '不允许访问远程项目目录之外的路径', 'correct_input');
  }
  return segments.join('/');
}

const redactText = (value: string): string => String(redact(value));

function sha256Text(content: string): string {
  return createHash('sha256').update(content, 'utf8').digest('hex');
}

function isInsideDir(rootReal: string, targetReal: string): boolean {
  const a = process.platform === 'win32' ? rootReal.toLowerCase() : rootReal;
  const b = process.platform === 'win32' ? targetReal.toLowerCase() : targetReal;
  return b === a || b.startsWith(a.endsWith(sep) ? a : a + sep);
}

function publicSession(session: SshSessionRecord, taskCount: number, historyCount: number) {
  return {
    sessionId: session.sessionId,
    projectId: session.projectId,
    hostAlias: session.host.alias,
    hostName: session.host.hostName,
    user: session.host.user ?? null,
    port: session.host.port,
    identityFile: session.host.identityFile ?? null,
    forwardAgent: session.host.forwardAgent,
    remoteRoot: session.remoteRoot,
    status: session.status,
    identity: session.identity,
    connectedAt: session.connectedAt,
    lastSeenAt: session.lastSeenAt,
    disconnectedAt: session.disconnectedAt ?? null,
    lastError: session.lastError ?? null,
    reconnectCount: session.reconnectCount,
    transportKind: session.transportKind,
    transportDescription: session.transportDescription,
    taskCount,
    historyCount,
  };
}

function parsePorcelainStatus(output: string): {branch: string; head: string; ahead: number; behind: number; entries: SshGitStatusEntry[]} {
  let branch = 'HEAD';
  let head = '';
  let ahead = 0;
  let behind = 0;
  const entries: SshGitStatusEntry[] = [];

  for (const rawLine of output.split(/\r?\n/)) {
    if (!rawLine) continue;
    if (rawLine.startsWith('## ')) {
      const header = rawLine.slice(3).trim();
      const aheadMatch = /ahead (\d+)/.exec(header);
      const behindMatch = /behind (\d+)/.exec(header);
      if (aheadMatch) ahead = Number(aheadMatch[1]);
      if (behindMatch) behind = Number(behindMatch[1]);
      const branchPart = header.split('...')[0]?.replace(/\s+\[.*\]$/, '').trim() ?? 'HEAD';
      branch = branchPart.replace(/^No commits yet on\s+/i, '') || 'HEAD';
      continue;
    }
    const x = rawLine[0] ?? ' ';
    const y = rawLine[1] ?? ' ';
    const rest = rawLine.slice(3);
    if (!rest) continue;
    const isRename = x === 'R' || x === 'C';
    const [origOrPath, renamedPath] = isRename ? rest.split(' -> ') : [rest, undefined];
    const filePath = (renamedPath ?? origOrPath ?? '').trim();
    const origPath = renamedPath ? origOrPath?.trim() : undefined;

    if (x === '?' && y === '?') {
      entries.push({path: filePath, code: '??', scope: 'untracked'});
    } else if (x === 'U' || y === 'U' || (x === 'A' && y === 'A') || (x === 'D' && y === 'D')) {
      entries.push({path: filePath, ...(origPath ? {origPath} : {}), code: `${x}${y}`, scope: 'conflict'});
    } else {
      if (x !== ' ' && x !== '?') {
        entries.push({path: filePath, ...(origPath ? {origPath} : {}), code: x, scope: 'staged'});
      }
      if (y !== ' ' && y !== '?') {
        entries.push({path: filePath, code: y, scope: 'unstaged'});
      }
    }
  }
  return {branch, head, ahead, behind, entries};
}

function requireConfirmed(flag: unknown, actionLabel: string): void {
  if (flag !== true) {
    throw new ToolError('CONFIRMATION_REQUIRED', `敏感操作需要明确确认：${actionLabel}`, 'confirm_action', 403);
  }
}

export function createSshWorkspaceService(deps: SshWorkspaceDeps) {
  const getConfigPath = () => deps.configPath ?? defaultSshConfigPath();
  const getKnownHostsPath = () => deps.knownHostsPath ?? defaultKnownHostsPath();
  const transport: SshTransport = deps.transport ?? resolveConfiguredTransport({
    configPath: getConfigPath(),
    knownHostsPath: getKnownHostsPath(),
  });

  const sessions = new Map<string, SshSessionRecord>();
  const histories = new Map<string, SshTerminalEntry[]>();
  const tasks = new Map<string, InternalTaskRecord[]>();

  function assertProjectAccess(projectId: string) {
    const project = deps.project(projectId);
    if (deps.permissions.get(projectId, 'apix').mode !== 'full_access') {
      throw new ToolError('FORBIDDEN', 'SSH 远程工作区需要当前项目的完全访问权限（full_access）', 'request_permission', 403);
    }
    return project;
  }

  function requireSession(projectId: string, sessionId: string, allowDisconnected = false): SshSessionRecord {
    assertProjectAccess(projectId);
    const session = sessions.get(String(sessionId ?? ''));
    if (!session || session.projectId !== projectId) {
      throw new ToolError('NOT_FOUND', '未找到当前项目关联的 SSH 会话', 'reconnect', 404);
    }
    if (!allowDisconnected && session.status !== 'connected') {
      throw new ToolError('SSH_DISCONNECTED', `SSH 会话已断开${session.lastError ? `：${session.lastError}` : ''}，请先重新连接`, 'reconnect', 409);
    }
    return session;
  }

  function markDisconnected(session: SshSessionRecord, reason: string): void {
    session.status = 'disconnected';
    session.disconnectedAt = new Date().toISOString();
    session.lastError = redactText(reason);
    markSessionTasksUnknown(session.sessionId, `SSH 连接已断开（${session.lastError}），任务状态未知；请重连后主动刷新查询`);
  }

  async function execChecked(session: SshSessionRecord, command: string, options: {cwd?: string; timeoutMs?: number; maxOutputBytes?: number; stdin?: string} = {}) {
    try {
      const result = await transport.exec(session.host, command, {
        cwd: options.cwd ?? session.remoteRoot,
        timeoutMs: options.timeoutMs ?? 20_000,
        maxOutputBytes: options.maxOutputBytes ?? 256 * 1024,
        stdin: options.stdin,
      });
      session.lastSeenAt = new Date().toISOString();
      return {
        ...result,
        stdout: redactText(result.stdout),
        stderr: redactText(result.stderr),
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      markDisconnected(session, message);
      throw new ToolError('SSH_DISCONNECTED', `远端执行失败，连接已断开：${redactText(message)}`, 'reconnect', 409);
    }
  }

  async function execGit(session: SshSessionRecord, args: string[], timeoutMs = 15_000) {
    const baseArgs = ['--no-optional-locks', '-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null', '-c', 'core.quotepath=false', ...args];
    try {
      const result = transport.execArgs
        ? await transport.execArgs(session.host, 'git', baseArgs, {cwd: session.remoteRoot, timeoutMs, maxOutputBytes: MAX_DIFF_BYTES})
        : await transport.exec(session.host, `git ${baseArgs.map(shQuote).join(' ')}`, {cwd: session.remoteRoot, timeoutMs, maxOutputBytes: MAX_DIFF_BYTES});
      session.lastSeenAt = new Date().toISOString();
      return {
        ...result,
        stdout: redactText(result.stdout),
        stderr: redactText(result.stderr),
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      markDisconnected(session, message);
      throw new ToolError('SSH_DISCONNECTED', `远端 Git 操作失败，连接已断开：${redactText(message)}`, 'reconnect', 409);
    }
  }

  function resolveLocalTestTarget(rel: string, mustExist = true): {rootReal: string; targetReal: string; rel: string} {
    if (!transport.rootDir) {
      throw new ToolError('INTERNAL_ERROR', '本地测试传输未配置根目录', 'retry', 500);
    }
    const rootReal = realpathSync.native(transport.rootDir);
    const candidate = rel ? resolve(rootReal, ...rel.split('/')) : rootReal;
    if (!isInsideDir(rootReal, candidate)) {
      throw new ToolError('FORBIDDEN', '不允许访问远程项目目录之外的路径', 'correct_input', 403);
    }
    if (mustExist) {
      let targetReal: string;
      try {
        targetReal = realpathSync.native(candidate);
      } catch {
        throw new ToolError('NOT_FOUND', '远程文件或目录不存在', 'correct_input', 404);
      }
      if (!isInsideDir(rootReal, targetReal)) {
        throw new ToolError('FORBIDDEN', '不允许通过符号链接访问项目目录之外的路径', 'correct_input', 403);
      }
      return {rootReal, targetReal, rel: relative(rootReal, targetReal).replace(/\\/g, '/')};
    }
    const parentDir = dirname(candidate);
    if (!existsSync(parentDir)) {
      throw new ToolError('NOT_FOUND', '目标父目录不存在', 'correct_input', 404);
    }
    const parentReal = realpathSync.native(parentDir);
    if (!isInsideDir(rootReal, parentReal)) {
      throw new ToolError('FORBIDDEN', '不允许在项目目录之外创建文件', 'correct_input', 403);
    }
    if (existsSync(candidate) && !isInsideDir(rootReal, realpathSync.native(candidate))) {
      throw new ToolError('FORBIDDEN', '不允许覆盖越界符号链接目标', 'correct_input', 403);
    }
    return {rootReal, targetReal: join(parentReal, basename(candidate)), rel};
  }

  function recordHistory(sessionId: string, entry: SshTerminalEntry): void {
    const list = histories.get(sessionId) ?? [];
    list.unshift(entry);
    if (list.length > MAX_HISTORY_ENTRIES) list.length = MAX_HISTORY_ENTRIES;
    histories.set(sessionId, list);
  }

  function recordTask(sessionId: string, record: InternalTaskRecord): void {
    const list = tasks.get(sessionId) ?? [];
    list.unshift(record);
    if (list.length > MAX_TASKS) list.length = MAX_TASKS;
    tasks.set(sessionId, list);
  }

  function getSessionTaskRecords(sessionId: string): InternalTaskRecord[] {
    return tasks.get(sessionId) ?? [];
  }

  function getSessionTasks(sessionId: string): SshTrackedTask[] {
    return getSessionTaskRecords(sessionId).map(publicTask);
  }

  function markSessionTasksUnknown(sessionId: string, reason: string): void {
    const now = new Date().toISOString();
    for (const rec of getSessionTaskRecords(sessionId)) {
      if (rec.task.status === 'starting' || rec.task.status === 'running') {
        rec.task.status = 'unknown';
        rec.task.stateNote = reason;
        rec.task.lastCheckedAt = now;
      }
    }
  }

  function getSessionHistory(sessionId: string): SshTerminalEntry[] {
    return histories.get(sessionId) ?? [];
  }

  function findHost(alias: string): SshHostEntry {
    const parsed = parseOpenSshConfig(getConfigPath());
    const found = parsed.hosts.find(h => h.alias === alias);
    if (!found) {
      throw new ToolError('NOT_FOUND', `本机 OpenSSH 配置中未找到主机别名：${alias}`, 'correct_input', 404);
    }
    return found;
  }

  function assertHostIdentity(host: SshHostEntry, opts: {confirmedHostKey?: unknown; expectedFingerprint?: unknown}): HostIdentityCheck {
    const identity = verifyHostAgainstKnownHosts(
      host,
      getKnownHostsPath(),
      typeof opts.expectedFingerprint === 'string' ? opts.expectedFingerprint : undefined,
    );
    if (identity.status === 'mismatch') {
      throw new ToolError('HOST_KEY_MISMATCH', identity.detail, 'verify_host_key', 403);
    }
    if (identity.status === 'unknown' && opts.confirmedHostKey !== true) {
      throw new ToolError('HOST_KEY_UNVERIFIED', `${identity.detail} 请勾选确认已知悉主机身份风险后再连接。`, 'verify_host_key', 403);
    }
    return identity;
  }

  function listHosts(projectId: string) {
    assertProjectAccess(projectId);
    const listed = listConfiguredSshHosts(getConfigPath(), getKnownHostsPath());
    const projectSessions = [...sessions.values()]
      .filter(s => s.projectId === projectId)
      .map(s => publicSession(s, getSessionTasks(s.sessionId).length, getSessionHistory(s.sessionId).length));
    return {
      transportKind: transport.kind,
      transportDescription: transport.description,
      configPath: listed.configPath,
      knownHostsPath: listed.knownHostsPath,
      configExists: listed.configExists,
      hosts: listed.hosts,
      sessions: projectSessions,
    };
  }

  async function connect(projectId: string, body: Record<string, unknown> = {}) {
    assertProjectAccess(projectId);
    requireConfirmed(body.confirmed, '连接 SSH 远程主机');
    const hostAlias = String(body.hostAlias ?? '').trim();
    if (!hostAlias) throw new ToolError('INVALID_ARGUMENTS', '请选择要连接的 OpenSSH 主机', 'correct_input');
    const remoteRoot = validateRemoteRoot(body.remoteRoot);
    const host = findHost(hostAlias);
    const identity = assertHostIdentity(host, {
      confirmedHostKey: body.confirmedHostKey,
      expectedFingerprint: body.expectedFingerprint,
    });

    if (transport.kind === 'local-test') {
      if (transport.isDisconnected?.(host.alias)) {
        transport.restoreConnection?.(host.alias);
      }
      if (!transport.rootDir || !existsSync(transport.rootDir) || !statSync(transport.rootDir).isDirectory()) {
        throw new ToolError('NOT_FOUND', '隔离测试远端目录不存在', 'correct_input', 404);
      }
    } else {
      const check = await transport.exec(host, `test -d ${shQuote(remoteRoot)} && cd ${shQuote(remoteRoot)} && pwd -P`, {timeoutMs: 12_000});
      if (check.exitCode !== 0) {
        throw new ToolError('SSH_CONNECT_FAILED', `无法连接主机或远程目录不存在：${redactText(check.stderr || check.stdout || 'exit ' + check.exitCode)}`, 'correct_input', 400);
      }
    }

    const now = new Date().toISOString();
    const session: SshSessionRecord = {
      sessionId: `ssh-${randomUUID()}`,
      projectId,
      host,
      remoteRoot,
      status: 'connected',
      identity,
      connectedAt: now,
      lastSeenAt: now,
      reconnectCount: 0,
      transportKind: transport.kind,
      transportDescription: transport.description,
    };
    sessions.set(session.sessionId, session);
    histories.set(session.sessionId, []);
    tasks.set(session.sessionId, []);
    return publicSession(session, 0, 0);
  }

  function getStatus(projectId: string, sessionId: string) {
    const session = requireSession(projectId, sessionId, true);
    return {
      ...publicSession(session, getSessionTasks(session.sessionId).length, getSessionHistory(session.sessionId).length),
      history: getSessionHistory(session.sessionId),
      tasks: getSessionTasks(session.sessionId),
    };
  }

  function disconnect(projectId: string, sessionId: string) {
    const session = requireSession(projectId, sessionId, true);
    transport.close?.(session.host);
    markDisconnected(session, '已主动断开连接');
    return publicSession(session, getSessionTasks(session.sessionId).length, getSessionHistory(session.sessionId).length);
  }

  function simulateDisconnect(projectId: string, sessionId: string) {
    const session = requireSession(projectId, sessionId, true);
    if (transport.kind !== 'local-test') {
      throw new ToolError('FORBIDDEN', '仅隔离测试传输支持模拟断线', 'correct_input', 403);
    }
    transport.simulateDisconnect?.(session.host.alias);
    markDisconnected(session, '网络中断（隔离测试模拟）');
    return publicSession(session, getSessionTasks(session.sessionId).length, getSessionHistory(session.sessionId).length);
  }

  async function reconnect(projectId: string, sessionId: string, body: Record<string, unknown> = {}) {
    const session = requireSession(projectId, sessionId, true);
    requireConfirmed(body.confirmed, '重新连接 SSH 远程主机');
    const identity = assertHostIdentity(session.host, {
      confirmedHostKey: body.confirmedHostKey ?? true,
      expectedFingerprint: body.expectedFingerprint ?? session.identity.fingerprint,
    });
    if (transport.kind === 'local-test') {
      transport.restoreConnection?.(session.host.alias);
      if (!transport.rootDir || !existsSync(transport.rootDir)) {
        throw new ToolError('NOT_FOUND', '隔离测试远端目录不存在', 'correct_input', 404);
      }
    } else {
      const check = await transport.exec(session.host, `test -d ${shQuote(session.remoteRoot)} && cd ${shQuote(session.remoteRoot)} && pwd -P`, {timeoutMs: 12_000});
      if (check.exitCode !== 0) {
        markDisconnected(session, check.stderr || check.stdout || '重连失败');
        throw new ToolError('SSH_RECONNECT_FAILED', `重连失败：${redactText(check.stderr || check.stdout)}`, 'reconnect', 409);
      }
    }
    session.identity = identity;
    session.status = 'connected';
    session.disconnectedAt = undefined;
    session.lastError = undefined;
    session.lastSeenAt = new Date().toISOString();
    session.reconnectCount += 1;
    return publicSession(session, getSessionTasks(session.sessionId).length, getSessionHistory(session.sessionId).length);
  }

  async function listFiles(projectId: string, sessionId: string, relativePath = '', showHidden = false) {
    const session = requireSession(projectId, sessionId);
    const rel = normalizeRemoteRelative(relativePath, true);

    if (transport.kind === 'local-test') {
      if (transport.isDisconnected?.(session.host.alias)) {
        markDisconnected(session, 'SSH 连接已断开');
        throw new ToolError('SSH_DISCONNECTED', 'SSH 会话已断开，请先重新连接', 'reconnect', 409);
      }
      const {rootReal, targetReal, rel: cleanRel} = resolveLocalTestTarget(rel, true);
      if (!statSync(targetReal).isDirectory()) {
        throw new ToolError('INVALID_ARGUMENTS', '目标路径不是目录', 'correct_input');
      }
      const rawEntries = readdirSync(targetReal, {withFileTypes: true});
      const entries: SshRemoteEntry[] = [];
      for (const entry of rawEntries) {
        if (!showHidden && entry.name.startsWith('.')) continue;
        if (!showHidden && SKIP_DIRS.has(entry.name)) continue;
        try {
          const childReal = realpathSync.native(join(targetReal, entry.name));
          if (!isInsideDir(rootReal, childReal)) continue;
          const st = statSync(childReal);
          if (!st.isDirectory() && !st.isFile()) continue;
          entries.push({
            name: entry.name,
            path: cleanRel ? `${cleanRel}/${entry.name}` : entry.name,
            kind: st.isDirectory() ? 'dir' : 'file',
            ext: st.isFile() ? extname(entry.name).toLowerCase() : '',
            ...(st.isFile() ? {size: st.size} : {}),
          });
        } catch {
          continue;
        }
      }
      entries.sort((a, b) => (a.kind !== b.kind ? (a.kind === 'dir' ? -1 : 1) : a.name.localeCompare(b.name)));
      const truncated = entries.length > MAX_LIST_ENTRIES;
      session.lastSeenAt = new Date().toISOString();
      return {
        rootName: basename(session.remoteRoot),
        path: cleanRel,
        entries: truncated ? entries.slice(0, MAX_LIST_ENTRIES) : entries,
        truncated,
      };
    }

    const script = [
      'import json, os, sys',
      `root = os.path.realpath(${JSON.stringify(session.remoteRoot)})`,
      `rel = ${JSON.stringify(rel)}`,
      `show_hidden = ${showHidden ? 'True' : 'False'}`,
      'target = os.path.realpath(os.path.join(root, rel) if rel else root)',
      'if not (target == root or target.startswith(root + os.sep)):',
      '  sys.exit(43)',
      'if not os.path.isdir(target):',
      '  sys.exit(44)',
      'skip = {"node_modules", ".git"}',
      'items = []',
      'for name in os.listdir(target):',
      '  if not show_hidden and (name.startswith(".") or name in skip): continue',
      '  p = os.path.realpath(os.path.join(target, name))',
      '  if not (p == root or p.startswith(root + os.sep)): continue',
      '  if os.path.isdir(p):',
      '    items.append({"name": name, "path": (rel + "/" + name).strip("/"), "kind": "dir", "ext": ""})',
      '  elif os.path.isfile(p):',
      '    items.append({"name": name, "path": (rel + "/" + name).strip("/"), "kind": "file", "ext": os.path.splitext(name)[1].lower(), "size": os.path.getsize(p)})',
      'items.sort(key=lambda x: (0 if x["kind"] == "dir" else 1, x["name"].lower()))',
      `trunc = len(items) > ${MAX_LIST_ENTRIES}`,
      `print(json.dumps({"rootName": os.path.basename(root), "path": rel, "entries": items[:${MAX_LIST_ENTRIES}], "truncated": trunc}))`,
    ].join('\n');
    const result = await execChecked(session, `python3 -c ${shQuote(script)}`);
    if (result.exitCode === 43) throw new ToolError('FORBIDDEN', '不允许访问远程项目目录之外的路径', 'correct_input', 403);
    if (result.exitCode === 44) throw new ToolError('INVALID_ARGUMENTS', '目标路径不是目录', 'correct_input');
    if (result.exitCode !== 0) throw new ToolError('SSH_COMMAND_FAILED', result.stderr || '列举远程目录失败', 'retry', 400);
    return JSON.parse(result.stdout);
  }

  async function readFile(projectId: string, sessionId: string, relativePath: string) {
    const session = requireSession(projectId, sessionId);
    const rel = normalizeRemoteRelative(relativePath, false);

    if (transport.kind === 'local-test') {
      if (transport.isDisconnected?.(session.host.alias)) {
        markDisconnected(session, 'SSH 连接已断开');
        throw new ToolError('SSH_DISCONNECTED', 'SSH 会话已断开，请先重新连接', 'reconnect', 409);
      }
      const {targetReal, rel: cleanRel} = resolveLocalTestTarget(rel, true);
      const st = statSync(targetReal);
      if (!st.isFile()) throw new ToolError('INVALID_ARGUMENTS', '只能读取普通文件', 'correct_input');
      const readBytes = Math.min(st.size, MAX_FILE_BYTES);
      const buf = Buffer.alloc(readBytes);
      const fd = openSync(targetReal, 'r');
      try {
        if (readBytes > 0) readSync(fd, buf, 0, readBytes, 0);
      } finally {
        closeSync(fd);
      }
      const binary = buf.subarray(0, Math.min(buf.length, 4096)).includes(0);
      const content = binary ? '' : buf.toString('utf8');
      session.lastSeenAt = new Date().toISOString();
      return {
        path: cleanRel,
        name: basename(targetReal),
        ext: extname(targetReal).toLowerCase(),
        size: st.size,
        truncated: st.size > MAX_FILE_BYTES,
        binary,
        content,
        sha256: binary ? '' : sha256Text(content),
      };
    }

    const script = [
      'import base64, hashlib, json, os, sys',
      `root = os.path.realpath(${JSON.stringify(session.remoteRoot)})`,
      `rel = ${JSON.stringify(rel)}`,
      'target = os.path.realpath(os.path.join(root, rel))',
      'if not (target == root or target.startswith(root + os.sep)): sys.exit(43)',
      'if not os.path.isfile(target): sys.exit(44)',
      'size = os.path.getsize(target)',
      `max_b = ${MAX_FILE_BYTES}`,
      'with open(target, "rb") as f: data = f.read(max_b)',
      'binary = b"\\x00" in data[:4096]',
      'text = "" if binary else data.decode("utf-8", errors="replace")',
      'sha = "" if binary else hashlib.sha256(text.encode("utf-8")).hexdigest()',
      'print(json.dumps({"path": rel, "name": os.path.basename(target), "ext": os.path.splitext(target)[1].lower(), "size": size, "truncated": size > max_b, "binary": binary, "content": text, "sha256": sha}))',
    ].join('\n');
    const result = await execChecked(session, `python3 -c ${shQuote(script)}`, {maxOutputBytes: MAX_FILE_BYTES * 2});
    if (result.exitCode === 43) throw new ToolError('FORBIDDEN', '不允许访问远程项目目录之外的路径', 'correct_input', 403);
    if (result.exitCode === 44) throw new ToolError('NOT_FOUND', '远程文件不存在或不是普通文件', 'correct_input', 404);
    if (result.exitCode !== 0) throw new ToolError('SSH_COMMAND_FAILED', result.stderr || '读取远程文件失败', 'retry', 400);
    return JSON.parse(result.stdout);
  }

  async function saveFile(projectId: string, sessionId: string, body: Record<string, unknown> = {}) {
    const session = requireSession(projectId, sessionId);
    requireConfirmed(body.confirmed, '保存远程文件修改');
    const rel = normalizeRemoteRelative(body.path, false);
    if (typeof body.content !== 'string') {
      throw new ToolError('INVALID_ARGUMENTS', '文件内容必须是字符串', 'correct_input');
    }
    const content = body.content;
    if (Buffer.byteLength(content, 'utf8') > MAX_FILE_BYTES) {
      throw new ToolError('INVALID_ARGUMENTS', `文件大小超过上限（${MAX_FILE_BYTES} 字节）`, 'correct_input');
    }
    const expectedSha = typeof body.expectedSha256 === 'string' && body.expectedSha256 ? body.expectedSha256 : null;

    if (transport.kind === 'local-test') {
      if (transport.isDisconnected?.(session.host.alias)) {
        markDisconnected(session, 'SSH 连接已断开');
        throw new ToolError('SSH_DISCONNECTED', 'SSH 会话已断开，请先重新连接', 'reconnect', 409);
      }
      const {targetReal, rel: cleanRel} = resolveLocalTestTarget(rel, false);
      if (expectedSha && existsSync(targetReal)) {
        const current = openSync(targetReal, 'r');
        try {
          const st = statSync(targetReal);
          const buf = Buffer.alloc(st.size);
          if (st.size > 0) readSync(current, buf, 0, st.size, 0);
          if (sha256Text(buf.toString('utf8')) !== expectedSha) {
            throw new ToolError('CONFLICT', '远程文件已被他人修改，请重新读取后再保存', 'reload', 409);
          }
        } finally {
          closeSync(current);
        }
      }
      const tmpPath = join(dirname(targetReal), `.apix-ssh-${randomUUID()}.tmp`);
      try {
        writeFileSync(tmpPath, content, 'utf8');
        renameSync(tmpPath, targetReal);
      } catch (err) {
        try {
          unlinkSync(tmpPath);
        } catch {
          // ignore
        }
        throw err;
      }
      const st = statSync(targetReal);
      session.lastSeenAt = new Date().toISOString();
      return {
        path: cleanRel,
        size: st.size,
        sha256: sha256Text(content),
        savedAt: session.lastSeenAt,
      };
    }

    const payload = JSON.stringify({content, expectedSha256: expectedSha});
    const script = [
      'import hashlib, json, os, sys, tempfile',
      `root = os.path.realpath(${JSON.stringify(session.remoteRoot)})`,
      `rel = ${JSON.stringify(rel)}`,
      'target = os.path.join(root, rel)',
      'parent = os.path.realpath(os.path.dirname(target))',
      'if not (parent == root or parent.startswith(root + os.sep)): sys.exit(43)',
      'if os.path.exists(target):',
      '  real_t = os.path.realpath(target)',
      '  if not (real_t == root or real_t.startswith(root + os.sep)): sys.exit(43)',
      'payload = json.loads(sys.stdin.read())',
      'exp = payload.get("expectedSha256")',
      'if exp and os.path.isfile(target):',
      '  with open(target, "r", encoding="utf-8", errors="replace") as f: cur = f.read()',
      '  if hashlib.sha256(cur.encode("utf-8")).hexdigest() != exp: sys.exit(45)',
      'data = payload["content"].encode("utf-8")',
      'fd, tmp = tempfile.mkstemp(dir=parent, prefix=".apix-ssh-")',
      'try:',
      '  with os.fdopen(fd, "wb") as f: f.write(data)',
      '  os.replace(tmp, target)',
      'except:',
      '  if os.path.exists(tmp): os.unlink(tmp)',
      '  raise',
      'print(json.dumps({"path": rel, "size": len(data), "sha256": hashlib.sha256(data).hexdigest()}))',
    ].join('\n');
    const result = await execChecked(session, `python3 -c ${shQuote(script)}`, {stdin: payload});
    if (result.exitCode === 43) throw new ToolError('FORBIDDEN', '不允许写入远程项目目录之外的路径', 'correct_input', 403);
    if (result.exitCode === 45) throw new ToolError('CONFLICT', '远程文件已被他人修改，请重新读取后再保存', 'reload', 409);
    if (result.exitCode !== 0) throw new ToolError('SSH_COMMAND_FAILED', result.stderr || '保存远程文件失败', 'retry', 400);
    const parsed = JSON.parse(result.stdout);
    return {...parsed, savedAt: new Date().toISOString()};
  }

  async function gitStatus(projectId: string, sessionId: string) {
    const session = requireSession(projectId, sessionId);
    const res = await execGit(session, ['status', '--porcelain=v1', '-b', '-uall']);
    if (res.exitCode !== 0) {
      return {isRepo: false, branch: '', head: '', ahead: 0, behind: 0, entries: [], error: res.stderr || '当前远程目录不是 Git 仓库'};
    }
    const status = parsePorcelainStatus(res.stdout);
    const headRes = await execGit(session, ['rev-parse', '--short', 'HEAD']);
    if (headRes.exitCode === 0) status.head = headRes.stdout.trim();
    return {isRepo: true, ...status};
  }

  async function gitDiff(projectId: string, sessionId: string, filePath: string, scope = 'unstaged') {
    const session = requireSession(projectId, sessionId);
    const rel = filePath ? normalizeRemoteRelative(filePath, true) : '';
    const args = scope === 'staged' ? ['diff', '--cached', '--no-color'] : ['diff', '--no-color'];
    if (rel) args.push('--', rel);
    const res = await execGit(session, args);
    return {
      path: rel,
      scope: scope === 'staged' ? 'staged' : 'unstaged',
      diff: res.stdout,
      truncated: Boolean(res.truncated),
      exitCode: res.exitCode,
      error: res.exitCode === 0 ? '' : res.stderr,
    };
  }

  async function gitLog(projectId: string, sessionId: string, limit = 20) {
    const session = requireSession(projectId, sessionId);
    const bounded = Math.max(1, Math.min(100, Number.isFinite(Number(limit)) ? Math.floor(Number(limit)) : 20));
    const res = await execGit(session, ['log', '--oneline', '--decorate=short', `-n`, String(bounded)]);
    if (res.exitCode !== 0) return {commits: [], error: res.stderr};
    const commits = res.stdout.split(/\r?\n/).filter(Boolean).map(line => {
      const idx = line.indexOf(' ');
      return idx > 0 ? {hash: line.slice(0, idx), message: line.slice(idx + 1)} : {hash: line, message: ''};
    });
    return {commits};
  }

  async function gitAction(projectId: string, sessionId: string, body: Record<string, unknown> = {}) {
    const session = requireSession(projectId, sessionId);
    const action = String(body.action ?? '').trim();
    if (action === 'stage' || action === 'unstage') {
      const rawPaths = Array.isArray(body.paths) ? body.paths : [];
      if (rawPaths.length === 0 || rawPaths.length > 200) {
        throw new ToolError('INVALID_ARGUMENTS', '请提供 1-200 个有效文件路径', 'correct_input');
      }
      const cleanPaths = rawPaths.map(p => normalizeRemoteRelative(p, false));
      const args = action === 'stage' ? ['add', '--', ...cleanPaths] : ['reset', 'HEAD', '--', ...cleanPaths];
      const res = await execGit(session, args);
      if (res.exitCode !== 0) throw new ToolError('GIT_FAILED', res.stderr || 'Git 操作失败', 'correct_input', 400);
      return {ok: true, action, paths: cleanPaths, status: await gitStatus(projectId, sessionId)};
    }
    if (action === 'commit') {
      requireConfirmed(body.confirmed, '在远端仓库提交 Git 变更');
      const message = String(body.message ?? '').trim();
      if (!message || message.length > 2000) {
        throw new ToolError('INVALID_ARGUMENTS', '提交说明不能为空且不超过 2000 字符', 'correct_input');
      }
      const res = await execGit(session, ['commit', '-m', message]);
      if (res.exitCode !== 0) throw new ToolError('GIT_FAILED', res.stderr || res.stdout || 'Git 提交失败', 'correct_input', 400);
      return {ok: true, action, output: res.stdout, status: await gitStatus(projectId, sessionId)};
    }
    throw new ToolError('INVALID_ARGUMENTS', `不支持的 Git 操作：${action}`, 'correct_input');
  }

  async function execTerminal(projectId: string, sessionId: string, body: Record<string, unknown> = {}) {
    const session = requireSession(projectId, sessionId);
    const command = String(body.command ?? '').trim();
    if (!command || command.includes('\0') || command.length > MAX_COMMAND_LENGTH) {
      throw new ToolError('INVALID_ARGUMENTS', '终端命令为空或超过长度上限', 'correct_input');
    }
    const cwdRel = normalizeRemoteRelative(body.cwd ?? '', true);
    const sensitive = isSensitiveCommand(command);
    if (sensitive) {
      requireConfirmed(body.confirmed, `执行敏感远端命令：${command.slice(0, 80)}`);
    }
    const targetCwd = cwdRel ? `${session.remoteRoot}/${cwdRel}` : session.remoteRoot;
    const started = Date.now();
    const res = await execChecked(session, command, {cwd: targetCwd, timeoutMs: 20_000, maxOutputBytes: 128 * 1024});
    const entry: SshTerminalEntry = {
      id: `cmd-${randomUUID().slice(0, 8)}`,
      command,
      cwd: cwdRel || '.',
      stdout: res.stdout,
      stderr: res.stderr,
      exitCode: res.exitCode,
      sensitive,
      truncated: Boolean(res.truncated),
      ranAt: new Date().toISOString(),
      durationMs: Date.now() - started,
    };
    recordHistory(session.sessionId, entry);
    return entry;
  }

  async function getTelemetry(projectId: string, sessionId: string) {
    const session = requireSession(projectId, sessionId);
    if (transport.kind === 'local-test') {
      if (transport.isDisconnected?.(session.host.alias)) {
        markDisconnected(session, 'SSH 连接已断开');
        throw new ToolError('SSH_DISCONNECTED', 'SSH 会话已断开，请先重新连接', 'reconnect', 409);
      }
      const total = totalmem();
      const free = freemem();
      const used = total - free;
      const load = loadavg();
      session.lastSeenAt = new Date().toISOString();
      return {
        sampledAt: session.lastSeenAt,
        source: 'local-test',
        cpu: {cores: cpus().length, load1: Number(load[0]!.toFixed(2)), load5: Number(load[1]!.toFixed(2)), load15: Number(load[2]!.toFixed(2))},
        memory: {totalBytes: total, usedBytes: used, freeBytes: free, percent: Number(((used / total) * 100).toFixed(1))},
        gpu: {available: false, note: '隔离测试传输未连接真实远端 GPU（不安装远端组件）', devices: []},
        uptimeSeconds: Math.floor(uptime()),
      };
    }

    const script = [
      'import json, os, shutil, subprocess',
      'load = os.getloadavg() if hasattr(os, "getloadavg") else (0.0, 0.0, 0.0)',
      'mem = {"totalBytes": 0, "usedBytes": 0, "freeBytes": 0, "percent": 0.0}',
      'try:',
      '  info = {}',
      '  with open("/proc/meminfo") as f:',
      '    for line in f:',
      '      k, v = line.split(":", 1)',
      '      info[k] = int(v.strip().split()[0]) * 1024',
      '  tot = info.get("MemTotal", 0)',
      '  avail = info.get("MemAvailable", info.get("MemFree", 0))',
      '  used = max(0, tot - avail)',
      '  mem = {"totalBytes": tot, "usedBytes": used, "freeBytes": avail, "percent": round((used / tot) * 100, 1) if tot else 0.0}',
      'except Exception: pass',
      'gpu = {"available": False, "note": "远端未检测到 nvidia-smi", "devices": []}',
      'if shutil.which("nvidia-smi"):',
      '  try:',
      '    out = subprocess.check_output(["nvidia-smi", "--query-gpu=name,utilization.gpu,memory.used,memory.total", "--format=csv,noheader,nounits"], timeout=5, text=True)',
      '    devs = []',
      '    for line in out.strip().splitlines():',
      '      parts = [p.strip() for p in line.split(",")]',
      '      if len(parts) == 4: devs.append({"name": parts[0], "utilPercent": float(parts[1]), "memUsedMB": float(parts[2]), "memTotalMB": float(parts[3])})',
      '    gpu = {"available": bool(devs), "note": "", "devices": devs}',
      '  except Exception as e: gpu["note"] = str(e)',
      'up = 0',
      'try:',
      '  with open("/proc/uptime") as f: up = int(float(f.read().split()[0]))',
      'except Exception: pass',
      'print(json.dumps({"source": "openssh", "cpu": {"cores": os.cpu_count() or 1, "load1": round(load[0], 2), "load5": round(load[1], 2), "load15": round(load[2], 2)}, "memory": mem, "gpu": gpu, "uptimeSeconds": up}))',
    ].join('\n');
    const result = await execChecked(session, `python3 -c ${shQuote(script)}`, {timeoutMs: 12_000});
    if (result.exitCode !== 0) {
      throw new ToolError('SSH_COMMAND_FAILED', result.stderr || '采集远端资源状态失败', 'retry', 400);
    }
    return {...JSON.parse(result.stdout), sampledAt: new Date().toISOString()};
  }

  function resolveLocalTaskDir(taskId: string): string {
    const cleanId = validateTaskId(taskId);
    if (!transport.stateRootDir) {
      throw new ToolError('INTERNAL_ERROR', '隔离测试传输未配置状态目录', 'retry', 500);
    }
    const base = join(transport.stateRootDir, 'tasks');
    mkdirSync(base, {recursive: true});
    const baseReal = realpathSync.native(base);
    const taskDir = resolve(baseReal, cleanId);
    if (!isInsideDir(baseReal, taskDir)) {
      throw new ToolError('FORBIDDEN', '任务记录路径越界', 'correct_input', 403);
    }
    return taskDir;
  }

  function findCliSpec(cliId: string): SshAgentCliSpec {
    const found = SSH_AGENT_CLIS.find(c => c.id === cliId);
    if (!found) {
      throw new ToolError('INVALID_ARGUMENTS', `不支持的远端 Agent CLI：${cliId}（仅允许 ${SSH_AGENT_CLIS.map(c => c.id).join(', ')}）`, 'correct_input');
    }
    return found;
  }

  function verifyMetaIdentity(meta: RemoteTaskMeta | null, record: InternalTaskRecord, session: SshSessionRecord): {ok: boolean; reason?: string} {
    if (!meta) return {ok: false, reason: '未读取到远端任务记录（meta.json）'};
    if (meta.taskId !== record.task.id) return {ok: false, reason: '远端任务记录 taskId 不匹配'};
    if (meta.ownerProjectId !== session.projectId) return {ok: false, reason: '远端任务记录所属项目不匹配'};
    if (meta.hostAlias !== session.host.alias) return {ok: false, reason: '远端任务记录主机别名不匹配'};
    if (meta.remoteRoot !== session.remoteRoot) return {ok: false, reason: '远端任务记录项目路径不匹配'};
    if (!record.token || meta.token !== record.token) return {ok: false, reason: '远端任务记录身份令牌不匹配，已拒绝控制'};
    return {ok: true};
  }

  async function launchDetachedTask(
    session: SshSessionRecord,
    params: {
      prefix: 'task' | 'agent';
      kind: 'command' | 'agent';
      title: string;
      commandSummary: string;
      mode: 'shell' | 'program';
      command?: string;
      program?: string;
      args?: string[];
      cliProfile?: SshAgentCliId;
      costRiskConfirmed?: boolean;
    },
  ): Promise<SshTrackedTask> {
    const taskId = `${params.prefix}-${randomUUID().slice(0, 12)}`;
    const token = randomBytes(16).toString('hex');
    const startedAt = new Date().toISOString();
    const record: InternalTaskRecord = {
      task: {
        id: taskId,
        title: params.title,
        kind: params.kind,
        ...(params.cliProfile ? {cliProfile: params.cliProfile} : {}),
        command: params.commandSummary,
        status: 'starting',
        startedAt,
        output: '',
        remoteRecordBound: false,
        ...(params.costRiskConfirmed ? {costRiskConfirmed: true} : {}),
      },
      token,
      ownerProjectId: session.projectId,
      hostAlias: session.host.alias,
      hostFingerprint: session.identity.fingerprint,
      remoteRoot: session.remoteRoot,
    };
    recordTask(session.sessionId, record);

    const initialMeta: RemoteTaskMeta = {
      taskId,
      kind: params.kind,
      ownerProjectId: session.projectId,
      hostAlias: session.host.alias,
      hostFingerprint: session.identity.fingerprint,
      remoteRoot: session.remoteRoot,
      token,
      pid: 0,
      startedAt,
      status: 'starting',
    };

    if (transport.kind === 'local-test') {
      if (transport.isDisconnected?.(session.host.alias)) {
        markDisconnected(session, 'SSH 连接已断开');
        record.task.status = 'unknown';
        record.task.stateNote = 'SSH 连接已断开，任务未确认启动';
        throw new ToolError('SSH_DISCONNECTED', 'SSH 会话已断开，请先重新连接', 'reconnect', 409);
      }
      const taskDir = resolveLocalTaskDir(taskId);
      mkdirSync(taskDir, {recursive: true});
      const metaPath = join(taskDir, 'meta.json');
      const logPath = join(taskDir, 'output.log');
      const exitPath = join(taskDir, 'exit.code');
      const stopPath = join(taskDir, 'stop.requested');
      const specPath = join(taskDir, 'spec.json');
      const localCwd = transport.rootDir!;

      writeFileSync(logPath, '', 'utf8');
      writeJsonAtomic(metaPath, initialMeta);
      writeJsonAtomic(specPath, {
        taskId,
        token,
        cwd: localCwd,
        mode: params.mode,
        command: params.command,
        program: params.program,
        args: params.args ?? [],
        metaPath,
        logPath,
        exitPath,
        stopPath,
        initialMeta,
      });

      const supervisor = spawn(process.execPath, ['-e', LOCAL_SUPERVISOR_SOURCE], {
        cwd: localCwd,
        env: {...process.env, APIX_SSH_TASK_SPEC: specPath},
        detached: true,
        stdio: 'ignore',
        windowsHide: true,
      });
      supervisor.unref();
      record.localTaskDir = taskDir;

      // 仅短暂等待子进程写回 PID（通常 < 150ms），绝不同步等待任务完成
      const deadline = Date.now() + 5000;
      let bound = false;
      while (Date.now() < deadline) {
        try {
          const meta = JSON.parse(readFileSync(metaPath, 'utf8')) as RemoteTaskMeta;
          if (meta.pid > 0) {
            record.task.pid = meta.pid;
            record.task.pgid = meta.pgid ?? meta.pid;
            record.childPid = meta.childPid;
            record.task.status = meta.status === 'completed' || meta.status === 'failed' || meta.status === 'stopped' ? meta.status : 'running';
            record.task.remoteRecordBound = true;
            record.task.lastCheckedAt = new Date().toISOString();
            bound = true;
            break;
          }
        } catch {
          // 等待原子写入完成
        }
        await sleepMs(40);
      }
      if (!bound) {
        record.task.pid = supervisor.pid;
        record.task.status = 'unknown';
        record.task.stateNote = '已提交异步启动，但尚未在确认窗口内读取到远端任务 PID，请主动刷新查询';
      }
      return publicTask(record);
    }

    // 真实 OpenSSH：无远端安装、无监听端口，仅使用标准 POSIX python3 脱离当前 SSH 会话
    const launchScript = [
      'import json, os, subprocess, sys',
      `task_id = ${JSON.stringify(taskId)}`,
      'base = os.path.realpath(os.path.join(os.path.expanduser("~"), ".local", "state", "apix-ssh", "tasks"))',
      'os.makedirs(base, exist_ok=True)',
      'task_dir = os.path.realpath(os.path.join(base, task_id))',
      'if not task_dir.startswith(base + os.sep): sys.exit(43)',
      'os.makedirs(task_dir, mode=0o700, exist_ok=True)',
      'meta_path = os.path.join(task_dir, "meta.json")',
      'log_path = os.path.join(task_dir, "output.log")',
      'exit_path = os.path.join(task_dir, "exit.code")',
      'spec_path = os.path.join(task_dir, "spec.json")',
      'spec = json.loads(sys.stdin.read())',
      'spec.update({"metaPath": meta_path, "logPath": log_path, "exitPath": exit_path})',
      'with open(spec_path, "w", encoding="utf-8") as f: json.dump(spec, f)',
      'with open(meta_path, "w", encoding="utf-8") as f: json.dump(spec["initialMeta"], f)',
      'open(log_path, "a").close()',
      `sup_src = ${JSON.stringify(POSIX_SUPERVISOR_PY)}`,
      'proc = subprocess.Popen([sys.executable, "-c", sup_src, spec_path], stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, start_new_session=True, close_fds=True)',
      'print(json.dumps({"pid": proc.pid, "taskDir": task_dir}))',
    ].join('\n');

    const payload = JSON.stringify({
      taskId,
      token,
      cwd: session.remoteRoot,
      mode: params.mode,
      command: params.command,
      argv: params.program ? [params.program, ...(params.args ?? [])] : [],
      initialMeta,
    });
    const res = await execChecked(session, `python3 -c ${shQuote(launchScript)}`, {stdin: payload, timeoutMs: 12_000});
    if (res.exitCode !== 0) {
      record.task.status = 'failed';
      record.task.endedAt = new Date().toISOString();
      record.task.error = res.stderr || '远端异步任务启动失败';
      return publicTask(record);
    }
    const launched = JSON.parse(res.stdout) as {pid: number};
    record.task.pid = launched.pid;
    record.task.status = 'running';
    record.task.remoteRecordBound = true;
    record.task.lastCheckedAt = new Date().toISOString();
    return publicTask(record);
  }

  async function refreshSingleRecord(session: SshSessionRecord, record: InternalTaskRecord): Promise<SshTrackedTask> {
    if (record.task.kind === 'inspect') {
      return publicTask(record);
    }
    const now = new Date().toISOString();
    if (session.status !== 'connected') {
      if (record.task.status === 'starting' || record.task.status === 'running') {
        record.task.status = 'unknown';
        record.task.stateNote = 'SSH 连接已断开，任务状态未知；请重连后主动刷新查询';
        record.task.lastCheckedAt = now;
      }
      return publicTask(record);
    }

    if (transport.kind === 'local-test') {
      if (transport.isDisconnected?.(session.host.alias)) {
        markDisconnected(session, 'SSH 连接已断开');
        return publicTask(record);
      }
      const taskDir = record.localTaskDir ?? resolveLocalTaskDir(record.task.id);
      const metaPath = join(taskDir, 'meta.json');
      const logPath = join(taskDir, 'output.log');
      const exitPath = join(taskDir, 'exit.code');
      let meta: RemoteTaskMeta | null = null;
      try {
        meta = JSON.parse(readFileSync(metaPath, 'utf8')) as RemoteTaskMeta;
      } catch {
        meta = null;
      }
      const identityCheck = verifyMetaIdentity(meta, record, session);
      if (!identityCheck.ok) {
        record.task.status = 'unknown';
        record.task.remoteRecordBound = false;
        record.task.error = identityCheck.reason;
        record.task.stateNote = '远端任务记录身份校验失败，无法信任其状态';
        record.task.lastCheckedAt = now;
        return publicTask(record);
      }
      const validMeta = meta!;
      record.task.remoteRecordBound = true;
      record.task.pid = validMeta.pid || record.task.pid;
      record.task.pgid = validMeta.pgid ?? validMeta.pid ?? record.task.pgid;
      record.childPid = validMeta.childPid ?? record.childPid;
      record.task.lastCheckedAt = now;

      const log = readBoundedTail(logPath, MAX_TASK_OUTPUT);
      record.task.output = redactText(log.text);
      record.task.logTruncated = log.truncated;

      let exitCode: number | null = null;
      if (existsSync(exitPath)) {
        const raw = readFileSync(exitPath, 'utf8').trim();
        const parsed = Number.parseInt(raw, 10);
        if (Number.isFinite(parsed)) exitCode = parsed;
      }

      if (validMeta.stopConfirmed && validMeta.status === 'stopped') {
        record.task.status = 'stopped';
        record.task.exitCode = exitCode ?? validMeta.exitCode ?? undefined;
        record.task.endedAt = validMeta.endedAt ?? record.task.endedAt ?? now;
        record.task.stopConfirmed = true;
        record.task.stopEvidence = validMeta.stopEvidence ?? '远端任务记录确认已停止';
        record.task.stateNote = undefined;
        record.task.error = undefined;
      } else if (exitCode !== null) {
        record.task.exitCode = exitCode;
        record.task.status = exitCode === 0 ? 'completed' : 'failed';
        record.task.endedAt = validMeta.endedAt ?? record.task.endedAt ?? now;
        record.task.stateNote = undefined;
        if (exitCode !== 0 && !record.task.output) {
          record.task.error = `退出码 ${exitCode}`;
        }
      } else if ((validMeta.pid > 0 && isPidAlive(validMeta.pid)) || (validMeta.childPid && isPidAlive(validMeta.childPid))) {
        record.task.status = 'running';
        record.task.stateNote = undefined;
        record.task.error = undefined;
      } else {
        record.task.status = 'unknown';
        record.task.stateNote = '未找到退出码且进程已不在运行，状态未知';
      }
      return publicTask(record);
    }

    // 真实 OpenSSH：读取自有任务记录 + 校验 APIX_SSH_TASK_TOKEN
    const cleanId = validateTaskId(record.task.id);
    const readScript = [
      'import json, os, sys',
      `task_id = ${JSON.stringify(cleanId)}`,
      `expected_token = ${JSON.stringify(record.token ?? '')}`,
      'base = os.path.realpath(os.path.join(os.path.expanduser("~"), ".local", "state", "apix-ssh", "tasks"))',
      'task_dir = os.path.realpath(os.path.join(base, task_id))',
      'if not task_dir.startswith(base + os.sep): sys.exit(43)',
      'meta_path = os.path.join(task_dir, "meta.json")',
      'log_path = os.path.join(task_dir, "output.log")',
      'exit_path = os.path.join(task_dir, "exit.code")',
      'if not os.path.isfile(meta_path): sys.exit(44)',
      'with open(meta_path, "r", encoding="utf-8") as f: meta = json.load(f)',
      'exit_code = None',
      'if os.path.isfile(exit_path):',
      '  try: exit_code = int(open(exit_path, "r").read().strip())',
      '  except Exception: pass',
      'pid = int(meta.get("pid") or 0)',
      'alive = False',
      'identity_ok = False',
      'if pid > 0:',
      '  try:',
      '    os.kill(pid, 0)',
      '    alive = True',
      '    env_path = f"/proc/{pid}/environ"',
      '    if os.path.isfile(env_path):',
      '      raw_env = open(env_path, "rb").read()',
      '      identity_ok = (f"APIX_SSH_TASK_TOKEN={expected_token}".encode("utf-8") in raw_env.split(b"\\x00"))',
      '    else:',
      '      identity_ok = True',
      '  except ProcessLookupError: alive = False',
      '  except PermissionError: alive = True',
      'log_text = ""',
      'truncated = False',
      `max_b = ${MAX_TASK_OUTPUT}`,
      'if os.path.isfile(log_path):',
      '  sz = os.path.getsize(log_path)',
      '  truncated = sz > max_b',
      '  with open(log_path, "rb") as f:',
      '    if sz > max_b: f.seek(sz - max_b)',
      '    log_text = f.read(max_b).decode("utf-8", errors="replace")',
      'print(json.dumps({"meta": meta, "exitCode": exit_code, "alive": alive, "pidIdentityOk": identity_ok, "log": log_text, "logTruncated": truncated}))',
    ].join('\n');

    try {
      const res = await execChecked(session, `python3 -c ${shQuote(readScript)}`, {timeoutMs: 12_000, maxOutputBytes: MAX_TASK_OUTPUT * 2});
      if (res.timedOut) {
        record.task.status = 'unknown';
        record.task.stateNote = '查询远端任务状态超时，状态未知';
        record.task.lastCheckedAt = now;
        return publicTask(record);
      }
      if (res.exitCode !== 0) {
        record.task.status = 'unknown';
        record.task.stateNote = res.stderr || `查询远端任务记录失败（exit ${res.exitCode}），状态未知`;
        record.task.lastCheckedAt = now;
        return publicTask(record);
      }
      const data = JSON.parse(res.stdout) as {
        meta: RemoteTaskMeta;
        exitCode: number | null;
        alive: boolean;
        pidIdentityOk: boolean;
        log: string;
        logTruncated: boolean;
      };
      const identityCheck = verifyMetaIdentity(data.meta, record, session);
      if (!identityCheck.ok) {
        record.task.status = 'unknown';
        record.task.remoteRecordBound = false;
        record.task.error = identityCheck.reason;
        record.task.lastCheckedAt = now;
        return publicTask(record);
      }
      record.task.remoteRecordBound = true;
      record.task.pid = data.meta.pid || record.task.pid;
      record.task.pgid = data.meta.pgid ?? record.task.pgid;
      record.task.output = redactText(data.log);
      record.task.logTruncated = Boolean(data.logTruncated);
      record.task.lastCheckedAt = now;

      if (data.meta.stopConfirmed && data.meta.status === 'stopped') {
        record.task.status = 'stopped';
        record.task.exitCode = data.exitCode ?? data.meta.exitCode ?? undefined;
        record.task.endedAt = data.meta.endedAt ?? now;
        record.task.stopConfirmed = true;
        record.task.stopEvidence = data.meta.stopEvidence;
        record.task.stateNote = undefined;
      } else if (data.exitCode !== null) {
        record.task.exitCode = data.exitCode;
        record.task.status = data.exitCode === 0 ? 'completed' : 'failed';
        record.task.endedAt = data.meta.endedAt ?? now;
        record.task.stateNote = undefined;
      } else if (data.alive && data.pidIdentityOk) {
        record.task.status = 'running';
        record.task.stateNote = undefined;
      } else if (data.alive && !data.pidIdentityOk) {
        record.task.status = 'unknown';
        record.task.stateNote = '远端 PID 仍在运行但身份令牌不匹配（可能发生 PID 复用），已标记未知';
      } else {
        record.task.status = 'unknown';
        record.task.stateNote = '未找到退出码且远端进程不在运行，状态未知';
      }
    } catch (err) {
      record.task.status = 'unknown';
      record.task.stateNote = `查询远端状态失败：${err instanceof Error ? err.message : String(err)}`;
      record.task.lastCheckedAt = now;
    }
    return publicTask(record);
  }

  async function listAgentClis(projectId: string, sessionId: string) {
    const session = requireSession(projectId, sessionId);
    if (transport.kind === 'local-test') {
      if (transport.isDisconnected?.(session.host.alias)) {
        markDisconnected(session, 'SSH 连接已断开');
        throw new ToolError('SSH_DISCONNECTED', 'SSH 会话已断开，请先重新连接', 'reconnect', 409);
      }
      const clis = SSH_AGENT_CLIS.map(spec => {
        const resolved = transport.resolveLocalCli?.(spec.id, spec.binary) ?? null;
        return {
          id: spec.id,
          label: spec.label,
          binary: spec.binary,
          installed: Boolean(resolved),
          source: resolved ? 'local-test-isolated' : 'not-found',
        };
      });
      return {clis, costRiskNotice: '调用已安装的正式 CLI 可能消耗远端账户 API 额度或产生费用，并可能修改远端项目文件。'};
    }

    const script = [
      'import json, shutil',
      `specs = ${JSON.stringify(SSH_AGENT_CLIS.map(s => ({id: s.id, label: s.label, binary: s.binary})))}`,
      'out = []',
      'for s in specs:',
      '  path = shutil.which(s["binary"])',
      '  out.append({"id": s["id"], "label": s["label"], "binary": s["binary"], "installed": bool(path), "source": path or "not-found"})',
      'print(json.dumps(out))',
    ].join('\n');
    const res = await execChecked(session, `python3 -c ${shQuote(script)}`, {timeoutMs: 10_000});
    if (res.exitCode !== 0) {
      throw new ToolError('SSH_COMMAND_FAILED', res.stderr || '检测远端已安装 CLI 失败', 'retry', 400);
    }
    return {
      clis: JSON.parse(res.stdout),
      costRiskNotice: '调用已安装的正式 CLI 可能消耗远端账户 API 额度或产生费用，并可能修改远端项目文件。',
    };
  }

  function listTasks(projectId: string, sessionId: string) {
    const session = requireSession(projectId, sessionId, true);
    return {tasks: getSessionTasks(session.sessionId)};
  }

  async function refreshTasks(projectId: string, sessionId: string, body: Record<string, unknown> = {}) {
    const session = requireSession(projectId, sessionId, true);
    const records = getSessionTaskRecords(session.sessionId);
    const filterId = typeof body.taskId === 'string' && body.taskId.trim() ? validateTaskId(body.taskId) : null;
    if (filterId) {
      const target = records.find(r => r.task.id === filterId);
      if (!target) throw new ToolError('NOT_FOUND', '未找到当前会话启动的指定任务', 'correct_input', 404);
      const updated = await refreshSingleRecord(session, target);
      return {task: updated, tasks: getSessionTasks(session.sessionId)};
    }
    for (const rec of records) {
      if (rec.task.kind === 'inspect') continue;
      if (rec.task.status === 'completed' || rec.task.status === 'failed' || rec.task.status === 'stopped') continue;
      await refreshSingleRecord(session, rec);
    }
    return {tasks: getSessionTasks(session.sessionId)};
  }

  async function startTask(projectId: string, sessionId: string, body: Record<string, unknown> = {}) {
    const session = requireSession(projectId, sessionId);
    requireConfirmed(body.confirmed, '在远端异步启动长任务');
    const title = String(body.title ?? '').trim().slice(0, 120) || '远端异步任务';
    const command = String(body.command ?? '').trim();
    if (!command || command.includes('\0') || command.length > MAX_COMMAND_LENGTH) {
      throw new ToolError('INVALID_ARGUMENTS', '任务命令无效或超过长度上限', 'correct_input');
    }
    return launchDetachedTask(session, {
      prefix: 'task',
      kind: 'command',
      title,
      commandSummary: command,
      mode: 'shell',
      command,
    });
  }

  async function startRemoteAgent(projectId: string, sessionId: string, body: Record<string, unknown> = {}) {
    const session = requireSession(projectId, sessionId);
    requireConfirmed(body.confirmed, '通过远端已安装正式 CLI 异步执行 Agent 任务');
    if (body.confirmedCostRisk !== true) {
      throw new ToolError('COST_RISK_CONFIRMATION_REQUIRED', '请明确确认远端正式 CLI 的费用与项目变更风险', 'confirm_action', 403);
    }
    if (transport.kind === 'openssh' && session.identity.status !== 'trusted') {
      throw new ToolError('HOST_KEY_UNVERIFIED', '真实远端 Agent 执行仅允许在 known_hosts 已信任主机上运行', 'verify_host_key', 403);
    }
    const cliId = String(body.cli ?? '').trim();
    const spec = findCliSpec(cliId);
    const prompt = String(body.task ?? '').trim();
    if (!prompt || prompt.includes('\0') || prompt.length > 2000) {
      throw new ToolError('INVALID_ARGUMENTS', 'Agent 任务描述不能为空且不超过 2000 字符', 'correct_input');
    }

    let resolvedProgram = spec.binary;
    if (transport.kind === 'local-test') {
      const localBin = transport.resolveLocalCli?.(spec.id, spec.binary) ?? null;
      if (!localBin) {
        throw new ToolError('CLI_NOT_FOUND', `隔离测试环境未配置 fake CLI：${spec.binary}（不会自动安装）`, 'correct_input', 404);
      }
      resolvedProgram = localBin;
    } else {
      const check = await execChecked(session, `command -v ${shQuote(spec.binary)}`, {timeoutMs: 10_000});
      if (check.exitCode !== 0 || !check.stdout.trim()) {
        throw new ToolError('CLI_NOT_FOUND', `远端未检测到已安装的正式 CLI：${spec.binary}（不会自动安装）`, 'correct_input', 404);
      }
      resolvedProgram = check.stdout.trim().split(/\r?\n/)[0]!;
    }

    return launchDetachedTask(session, {
      prefix: 'agent',
      kind: 'agent',
      title: `远端 Agent (${spec.id}): ${prompt.slice(0, 40)}`,
      commandSummary: `${spec.binary} ${spec.buildArgs(prompt.slice(0, 60)).join(' ')}`,
      mode: 'program',
      program: resolvedProgram,
      args: spec.buildArgs(prompt),
      cliProfile: spec.id,
      costRiskConfirmed: true,
    });
  }

  async function runRemoteInspect(projectId: string, sessionId: string, body: Record<string, unknown> = {}) {
    const session = requireSession(projectId, sessionId);
    requireConfirmed(body.confirmed, '运行远端只读巡检');
    const prompt = String(body.task ?? '').trim();
    if (!prompt || prompt.length > 2000) {
      throw new ToolError('INVALID_ARGUMENTS', '巡检描述不能为空且不超过 2000 字符', 'correct_input');
    }
    const record: InternalTaskRecord = {
      task: {
        id: `inspect-${randomUUID().slice(0, 12)}`,
        title: `远端只读巡检: ${prompt.slice(0, 48)}`,
        kind: 'inspect',
        command: '[read-only-inspect]',
        status: 'running',
        startedAt: new Date().toISOString(),
        output: '',
        remoteRecordBound: false,
      },
      ownerProjectId: session.projectId,
      hostAlias: session.host.alias,
      hostFingerprint: session.identity.fingerprint,
      remoteRoot: session.remoteRoot,
    };
    recordTask(session.sessionId, record);
    try {
      const [listing, git, telemetry] = await Promise.all([
        listFiles(projectId, sessionId, '', false),
        gitStatus(projectId, sessionId),
        getTelemetry(projectId, sessionId),
      ]);
      const lines = [
        `巡检目标：${prompt}`,
        `主机：${session.host.alias} (${session.host.hostName}:${session.host.port})`,
        `远端目录：${session.remoteRoot}（共 ${listing.entries.length}${listing.truncated ? '+' : ''} 项）`,
        `顶层文件：${listing.entries.slice(0, 12).map((e: SshRemoteEntry) => e.name).join(', ') || '（空）'}`,
        git.isRepo
          ? `Git：分支 ${git.branch}，变更 ${git.entries.length} 项（暂存 ${git.entries.filter((e: SshGitStatusEntry) => e.scope === 'staged').length}，未暂存 ${git.entries.filter((e: SshGitStatusEntry) => e.scope === 'unstaged').length}，未跟踪 ${git.entries.filter((e: SshGitStatusEntry) => e.scope === 'untracked').length}）`
          : 'Git：非 Git 仓库',
        `资源：CPU ${telemetry.cpu.cores} 核 / load ${telemetry.cpu.load1}，内存 ${telemetry.memory.percent}%，GPU ${telemetry.gpu.available ? `${telemetry.gpu.devices.length} 张可用` : '不可用'}`,
        '说明：本项为只读巡检快照（文件/Git/资源），未调用远端 CLI Agent，零费用风险，未安装任何远端组件。',
      ];
      record.task.status = 'completed';
      record.task.exitCode = 0;
      record.task.output = lines.join('\n');
    } catch (err) {
      record.task.status = 'failed';
      record.task.error = err instanceof Error ? err.message : String(err);
    } finally {
      record.task.endedAt = new Date().toISOString();
      record.task.lastCheckedAt = record.task.endedAt;
    }
    return publicTask(record);
  }

  async function runRemoteAgent(projectId: string, sessionId: string, body: Record<string, unknown> = {}) {
    if (typeof body.cli === 'string' && body.cli.trim()) {
      return startRemoteAgent(projectId, sessionId, body);
    }
    return runRemoteInspect(projectId, sessionId, body);
  }

  async function stopTask(projectId: string, sessionId: string, body: Record<string, unknown> = {}) {
    const session = requireSession(projectId, sessionId, true);
    requireConfirmed(body.confirmed, '停止远端跟踪任务');
    const taskId = validateTaskId(body.taskId);
    const record = getSessionTaskRecords(session.sessionId).find(r => r.task.id === taskId);
    if (!record) throw new ToolError('NOT_FOUND', '未找到当前会话启动的指定任务', 'correct_input', 404);
    if (record.task.kind === 'inspect') {
      throw new ToolError('INVALID_ARGUMENTS', '只读巡检为瞬时快照，不支持停止远端进程', 'correct_input');
    }
    if (record.task.status === 'completed' || record.task.status === 'failed' || record.task.status === 'stopped') {
      return publicTask(record);
    }

    const now = new Date().toISOString();
    record.task.stopRequestedAt = now;
    record.task.lastCheckedAt = now;

    // 断线时绝不能伪造已停止
    if (session.status !== 'connected' || (transport.kind === 'local-test' && transport.isDisconnected?.(session.host.alias))) {
      record.task.status = 'unknown';
      record.task.stopConfirmed = false;
      record.task.error = 'SSH 连接已断开，无法发送停止信号或确认进程终止';
      record.task.stateNote = '未确认停止：请重连后刷新状态或再次停止';
      return publicTask(record);
    }

    if (transport.kind === 'local-test') {
      const taskDir = record.localTaskDir ?? resolveLocalTaskDir(record.task.id);
      const metaPath = join(taskDir, 'meta.json');
      const stopPath = join(taskDir, 'stop.requested');
      const exitPath = join(taskDir, 'exit.code');
      let meta: RemoteTaskMeta | null = null;
      try {
        meta = JSON.parse(readFileSync(metaPath, 'utf8')) as RemoteTaskMeta;
      } catch {
        meta = null;
      }
      const identityCheck = verifyMetaIdentity(meta, record, session);
      if (!identityCheck.ok) {
        record.task.status = 'unknown';
        record.task.stopConfirmed = false;
        record.task.error = identityCheck.reason;
        record.task.stateNote = '身份绑定校验失败，已拒绝发送停止信号';
        return publicTask(record);
      }

      const validMeta = meta!;
      writeJsonAtomic(stopPath, {token: record.token, requestedAt: now});

      const deadline = Date.now() + 3500;
      let confirmedExit = false;
      while (Date.now() < deadline) {
        const supAlive = validMeta.pid > 0 && isPidAlive(validMeta.pid);
        const childAlive = Boolean(validMeta.childPid && isPidAlive(validMeta.childPid));
        if (existsSync(exitPath) && !supAlive && !childAlive) {
          confirmedExit = true;
          break;
        }
        await sleepMs(100);
      }

      if (!confirmedExit && validMeta.pid > 0 && isPidAlive(validMeta.pid)) {
        // 再次核对身份令牌后尝试发信号
        try {
          const checkMeta = JSON.parse(readFileSync(metaPath, 'utf8')) as RemoteTaskMeta;
          if (verifyMetaIdentity(checkMeta, record, session).ok) {
            try {
              process.kill(validMeta.pid, 'SIGTERM');
            } catch {
              // ignore
            }
          }
        } catch {
          // ignore
        }
        const deadline2 = Date.now() + 2000;
        while (Date.now() < deadline2) {
          const supAlive = validMeta.pid > 0 && isPidAlive(validMeta.pid);
          const childAlive = Boolean(validMeta.childPid && isPidAlive(validMeta.childPid));
          if (!supAlive && !childAlive) {
            confirmedExit = true;
            break;
          }
          await sleepMs(100);
        }
      }

      const refreshed = await refreshSingleRecord(session, record);
      const stillAlive = (validMeta.pid > 0 && isPidAlive(validMeta.pid)) || Boolean(validMeta.childPid && isPidAlive(validMeta.childPid));
      if (!stillAlive && (confirmedExit || existsSync(exitPath))) {
        record.task.status = 'stopped';
        record.task.stopConfirmed = true;
        record.task.endedAt = record.task.endedAt ?? new Date().toISOString();
        record.task.stopEvidence = record.task.stopEvidence || `监督进程 PID ${validMeta.pid}${validMeta.childPid ? ` 及子进程 PID ${validMeta.childPid}` : ''} 已确认退出（ESRCH）`;
        record.task.stateNote = undefined;
        record.task.error = undefined;
        return publicTask(record);
      }
      if (refreshed.status === 'completed' || refreshed.status === 'failed') {
        return refreshed;
      }
      record.task.status = 'unknown';
      record.task.stopConfirmed = false;
      record.task.error = '已发送停止请求，但未能在确认窗口内取得进程终止证据';
      record.task.stateNote = '未确认停止：进程可能仍在运行，请刷新状态核验';
      return publicTask(record);
    }

    // 真实 OpenSSH：先校验 APIX_SSH_TASK_TOKEN，再对进程组发 SIGTERM -> SIGKILL 并确认退出
    const stopScript = [
      'import json, os, signal, sys, time',
      `task_id = ${JSON.stringify(cleanIdForStop(taskId))}`,
      `expected_token = ${JSON.stringify(record.token ?? '')}`,
      'base = os.path.realpath(os.path.join(os.path.expanduser("~"), ".local", "state", "apix-ssh", "tasks"))',
      'task_dir = os.path.realpath(os.path.join(base, task_id))',
      'if not task_dir.startswith(base + os.sep): sys.exit(43)',
      'meta_path = os.path.join(task_dir, "meta.json")',
      'if not os.path.isfile(meta_path):',
      '  print(json.dumps({"confirmed": False, "reason": "未找到远端任务记录"})); sys.exit(0)',
      'meta = json.load(open(meta_path, "r", encoding="utf-8"))',
      'if meta.get("token") != expected_token:',
      '  print(json.dumps({"confirmed": False, "reason": "远端任务记录身份令牌不匹配"})); sys.exit(0)',
      'pid = int(meta.get("pid") or 0)',
      'pgid = int(meta.get("pgid") or pid)',
      'def alive(p):',
      '  try: os.kill(p, 0); return True',
      '  except ProcessLookupError: return False',
      '  except PermissionError: return True',
      'if pid <= 0 or not alive(pid):',
      '  print(json.dumps({"confirmed": True, "evidence": f"远端进程 PID {pid} 已不在运行（ESRCH）"})); sys.exit(0)',
      'env_path = f"/proc/{pid}/environ"',
      'if os.path.isfile(env_path):',
      '  raw_env = open(env_path, "rb").read()',
      '  if f"APIX_SSH_TASK_TOKEN={expected_token}".encode("utf-8") not in raw_env.split(b"\\x00"):',
      '    print(json.dumps({"confirmed": False, "reason": "远端 PID 身份令牌不匹配（可能已复用），已拒绝终止"})); sys.exit(0)',
      'try: os.kill(pid, signal.SIGTERM)',
      'except Exception as e:',
      '  print(json.dumps({"confirmed": False, "reason": str(e)})); sys.exit(0)',
      'deadline = time.time() + 3.0',
      'while time.time() < deadline and alive(pid): time.sleep(0.1)',
      'if alive(pid):',
      '  try: os.killpg(pgid, signal.SIGKILL)',
      '  except Exception: pass',
      '  try: os.kill(pid, signal.SIGKILL)',
      '  except Exception: pass',
      '  deadline2 = time.time() + 1.5',
      '  while time.time() < deadline2 and alive(pid): time.sleep(0.1)',
      'if alive(pid):',
      '  print(json.dumps({"confirmed": False, "reason": f"PID {pid} 在 SIGTERM/SIGKILL 后仍存活"}))',
      'else:',
      '  print(json.dumps({"confirmed": True, "evidence": f"远端进程 PID {pid} 已收到终止信号并确认退出（ESRCH）"}))',
    ].join('\n');

    try {
      const res = await execChecked(session, `python3 -c ${shQuote(stopScript)}`, {timeoutMs: 12_000});
      if (res.timedOut || res.exitCode !== 0) {
        record.task.status = 'unknown';
        record.task.stopConfirmed = false;
        record.task.error = res.timedOut ? '停止远端任务超时，未确认终止' : (res.stderr || `停止请求失败（exit ${res.exitCode}）`);
        return publicTask(record);
      }
      const outcome = JSON.parse(res.stdout) as {confirmed: boolean; evidence?: string; reason?: string};
      await refreshSingleRecord(session, record);
      if (outcome.confirmed) {
        record.task.status = 'stopped';
        record.task.stopConfirmed = true;
        record.task.stopEvidence = outcome.evidence || '远端进程已确认终止';
        record.task.endedAt = record.task.endedAt ?? new Date().toISOString();
        record.task.stateNote = undefined;
        record.task.error = undefined;
      } else {
        record.task.status = 'unknown';
        record.task.stopConfirmed = false;
        record.task.error = outcome.reason || '未取得远端进程终止证据';
      }
    } catch (err) {
      record.task.status = 'unknown';
      record.task.stopConfirmed = false;
      record.task.error = `停止远端任务失败：${err instanceof Error ? err.message : String(err)}`;
    }
    return publicTask(record);
  }

  function cleanIdForStop(id: string): string {
    return validateTaskId(id);
  }

  return {
    listHosts,
    connect,
    getStatus,
    disconnect,
    simulateDisconnect,
    reconnect,
    listFiles,
    readFile,
    saveFile,
    gitStatus,
    gitDiff,
    gitLog,
    gitAction,
    execTerminal,
    getTelemetry,
    listAgentClis,
    listTasks,
    refreshTasks,
    startTask,
    startRemoteAgent,
    runRemoteInspect,
    runRemoteAgent,
    stopTask,
  };
}
