/**
 * SSH 远程项目工作区前端面板
 *
 * - 入口：工作台左侧 rail 的「SSH 远程」按钮（#ws-ssh-open）
 * - 安全约束：
 *   1. 绝不自动连接任何主机，连接/重连/保存/提交/敏感命令/远端 Agent/任务启停均需明确确认
 *   2. 展示 known_hosts 主机身份校验结果与 SHA256 指纹；mismatch 拒绝连接
 *   3. 所有数据均走 /api/projects/:id/ssh/...（strictOwner + 项目 full_access）
 *   4. 所有 DOM 插值通过 html`` 自动转义，无原始 innerHTML 拼接
 *   5. 仅使用工作台 CSS 变量，自动适配 13 套主题与 390px 窄屏
 */
import {html} from './html.js';
import {confirmAction, toast} from './ui.js';

type SshTab = 'connect' | 'files' | 'git' | 'terminal' | 'monitor';

interface HostIdentity {
  status: 'trusted' | 'unknown' | 'mismatch';
  keyType?: string;
  fingerprint?: string;
  source: string;
  detail: string;
}

interface SshHostItem {
  alias: string;
  hostName: string;
  user?: string;
  port: number;
  identityFile?: string;
  proxyJump?: string;
  forwardAgent: boolean;
  identity: HostIdentity;
}

interface SshSession {
  sessionId: string;
  projectId: string;
  hostAlias: string;
  hostName: string;
  user: string | null;
  port: number;
  remoteRoot: string;
  status: 'connected' | 'disconnected';
  identity: HostIdentity;
  connectedAt: string;
  lastSeenAt: string;
  disconnectedAt: string | null;
  lastError: string | null;
  reconnectCount: number;
  transportKind: 'openssh' | 'local-test';
  transportDescription: string;
  taskCount: number;
  historyCount: number;
}

interface RemoteFileEntry {
  name: string;
  path: string;
  kind: 'dir' | 'file';
  ext: string;
  size?: number;
}

interface GitEntry {
  path: string;
  origPath?: string;
  code: string;
  scope: 'staged' | 'unstaged' | 'untracked' | 'conflict';
}

interface GitCommit {
  hash: string;
  message: string;
}

interface TerminalEntry {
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

type TaskStatus = 'starting' | 'running' | 'completed' | 'failed' | 'stopped' | 'unknown';

interface TrackedTask {
  id: string;
  title: string;
  kind: 'command' | 'agent' | 'inspect';
  cliProfile?: string;
  command: string;
  status: TaskStatus;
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

interface AgentCliItem {
  id: 'claude' | 'codex' | 'pi' | 'opencode';
  label: string;
  binary: string;
  installed: boolean;
  source: string;
}

interface TelemetryData {
  sampledAt: string;
  source: string;
  cpu: {cores: number; load1: number; load5: number; load15: number};
  memory: {totalBytes: number; usedBytes: number; freeBytes: number; percent: number};
  gpu: {available: boolean; note: string; devices: {name: string; utilPercent: number; memUsedMB: number; memTotalMB: number}[]};
  uptimeSeconds: number;
}

interface ApiErrorBody {
  error?: string;
  code?: string;
}

const SENSITIVE_HINT_RX = /\b(?:sudo|rm|del|Remove-Item|chmod|chown|mkfs|dd|shutdown|reboot|kill|pkill|curl|wget|systemctl|service)\b|\bgit\s+(?:push|reset|clean|rebase|checkout\s+--|branch\s+-D)\b|\b(?:npm|pip|pip3|apt|apt-get|yum|dnf|brew|pnpm|yarn)\s+install\b/i;

const confirmSsh = (title: string, message: string, confirmLabel = '确认', danger = false) =>
  confirmAction({title, message, confirmLabel, danger});

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

function identityLabel(status: HostIdentity['status']): string {
  if (status === 'trusted') return '已信任';
  if (status === 'mismatch') return '指纹不匹配';
  return '未记录';
}

function taskStatusLabel(status: TrackedTask['status']): string {
  if (status === 'starting') return '启动中';
  if (status === 'running') return '运行中';
  if (status === 'completed') return '已完成';
  if (status === 'stopped') return '已停止（已确认）';
  if (status === 'unknown') return '未知';
  return '失败';
}

function taskBadgeClass(status: TrackedTask['status']): string {
  if (status === 'completed') return 'trusted';
  if (status === 'running' || status === 'starting' || status === 'unknown') return 'unknown';
  return 'mismatch';
}

async function sshApi<T>(url: string, body?: Record<string, unknown>): Promise<T> {
  const response = await fetch(url, body === undefined ? {} : {
    method: 'POST',
    headers: {'Content-Type': 'application/json'},
    body: JSON.stringify(body),
  });
  const data = (await response.json().catch(() => ({}))) as T & ApiErrorBody;
  if (!response.ok) {
    const err = new Error(data.error || `HTTP ${response.status}`);
    (err as Error & {code?: string}).code = data.code;
    throw err;
  }
  return data;
}

export interface SshWorkspaceController {
  open(): void;
  close(): void;
  setProjectId(id: string | null): void;
}

export function mountSshWorkspace(getProjectId: () => string | null): SshWorkspaceController {
  let projectId: string | null = getProjectId();
  let activeTab: SshTab = 'connect';
  let hosts: SshHostItem[] = [];
  let configPath = '';
  let configExists = false;
  let transportKind: 'openssh' | 'local-test' = 'openssh';
  let transportDescription = '';
  let selectedAlias = '';
  let remoteRoot = '/workspace/project';
  let confirmUnknownHost = false;
  let session: SshSession | null = null;
  let notice = '';
  let noticeKind: 'info' | 'warn' | 'danger' | 'ok' = 'info';
  let busy = false;

  // 文件状态
  let currentDir = '';
  let showHidden = false;
  let fileEntries: RemoteFileEntry[] = [];
  let filePath = '';
  let fileContent = '';
  let fileSha = '';
  let fileDirty = false;
  let fileBinary = false;
  let fileTruncated = false;

  // Git 状态
  let gitIsRepo = false;
  let gitBranch = '';
  let gitHead = '';
  let gitEntries: GitEntry[] = [];
  let gitDiffText = '';
  let gitDiffPath = '';
  let gitCommits: GitCommit[] = [];
  let gitCommitMsg = '';

  // 终端状态
  let terminalCmd = '';
  let terminalCwd = '';
  let terminalHistory: TerminalEntry[] = [];

  // 监控与长任务
  let telemetry: TelemetryData | null = null;
  let trackedTasks: TrackedTask[] = [];
  let agentClis: AgentCliItem[] = [];
  let selectedCliId = '';
  let agentCostRiskAck = false;
  let agentCliTaskText = '';
  let agentCostNotice = '调用已安装的正式 CLI 可能消耗远端账户 API 额度或产生费用，并可能修改远端项目文件。';
  let inspectTaskText = '';
  let customTaskTitle = '';
  let customTaskCmd = '';

  const dialog = document.createElement('dialog');
  dialog.id = 'ssh-workspace-dialog';
  dialog.className = 'editor-dialog ssh-ws-dialog';
  dialog.setAttribute('aria-label', 'SSH 远程项目工作区');
  document.body.append(dialog);

  const base = (pid: string) => `/api/projects/${encodeURIComponent(pid)}/ssh`;
  const sessionBase = (pid: string, sid: string) => `${base(pid)}/sessions/${encodeURIComponent(sid)}`;

  function setNotice(text: string, kind: 'info' | 'warn' | 'danger' | 'ok' = 'info') {
    notice = text;
    noticeKind = kind;
  }

  function clearSessionViews() {
    currentDir = '';
    fileEntries = [];
    filePath = '';
    fileContent = '';
    fileSha = '';
    fileDirty = false;
    gitIsRepo = false;
    gitBranch = '';
    gitHead = '';
    gitEntries = [];
    gitDiffText = '';
    gitDiffPath = '';
    gitCommits = [];
    terminalHistory = [];
    telemetry = null;
    trackedTasks = [];
    agentClis = [];
    selectedCliId = '';
    agentCostRiskAck = false;
  }

  async function runAction(fn: () => Promise<void>) {
    if (busy) return;
    busy = true;
    render();
    try {
      await fn();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const code = (error as Error & {code?: string}).code;
      setNotice(message, code === 'HOST_KEY_MISMATCH' || code === 'FORBIDDEN' ? 'danger' : 'warn');
      if (code === 'SSH_DISCONNECTED' && session) {
        session = {...session, status: 'disconnected', lastError: message};
      }
      toast(message);
    } finally {
      busy = false;
      render();
    }
  }

  async function loadHosts() {
    if (!projectId) {
      hosts = [];
      setNotice('请先在工作台选择一个本地项目（用于权限与隔离绑定）。', 'warn');
      return;
    }
    const res = await sshApi<{
      transportKind: 'openssh' | 'local-test';
      transportDescription: string;
      configPath: string;
      configExists: boolean;
      hosts: SshHostItem[];
      sessions: SshSession[];
    }>(`${base(projectId)}/hosts`);
    transportKind = res.transportKind;
    transportDescription = res.transportDescription;
    configPath = res.configPath;
    configExists = res.configExists;
    hosts = res.hosts;
    if (!selectedAlias && hosts.length > 0) {
      selectedAlias = hosts[0]!.alias;
    }
    if (selectedAlias && !hosts.some(h => h.alias === selectedAlias)) {
      selectedAlias = hosts[0]?.alias ?? '';
    }
    const current = res.sessions.find(s => s.sessionId === session?.sessionId) ?? res.sessions[0] ?? null;
    session = current;
  }

  async function connectSelected() {
    if (!projectId || !selectedAlias) return;
    const host = hosts.find(h => h.alias === selectedAlias);
    if (!host) return;
    if (host.identity.status === 'mismatch') {
      setNotice(host.identity.detail, 'danger');
      return;
    }
    if (host.identity.status === 'unknown' && !confirmUnknownHost) {
      setNotice('主机未在 known_hosts 中记录，请先勾选确认主机身份风险。', 'warn');
      return;
    }
    const accepted = await confirmSsh(
      '确认连接 SSH 主机',
      `即将连接「${host.alias}」(${host.user ? `${host.user}@` : ''}${host.hostName}:${host.port})\n远程目录：${remoteRoot}\n主机身份：${identityLabel(host.identity.status)}${host.identity.fingerprint ? ` (${host.identity.fingerprint})` : ''}\n不会存储密码或安装远端组件。`,
      '确认连接',
    );
    if (!accepted) return;
    const created = await sshApi<SshSession>(`${base(projectId)}/connect`, {
      hostAlias: host.alias,
      remoteRoot,
      confirmed: true,
      confirmedHostKey: confirmUnknownHost,
    });
    session = created;
    clearSessionViews();
    setNotice(`已连接 ${created.hostAlias}（${created.remoteRoot}）`, 'ok');
    activeTab = 'files';
    await loadFiles('');
  }

  async function disconnectCurrent() {
    if (!projectId || !session) return;
    const updated = await sshApi<SshSession>(`${sessionBase(projectId, session.sessionId)}/disconnect`, {});
    session = updated;
    const taskRes = await sshApi<{tasks: TrackedTask[]}>(`${sessionBase(projectId, session.sessionId)}/tasks`).catch(() => null);
    if (taskRes) trackedTasks = taskRes.tasks ?? [];
    setNotice('已断开 SSH 连接，运行中任务已标为未知；重新连接后可主动刷新真实状态。', 'info');
  }

  async function simulateDisconnectCurrent() {
    if (!projectId || !session) return;
    const updated = await sshApi<SshSession>(`${sessionBase(projectId, session.sessionId)}/simulate-disconnect`, {});
    session = updated;
    const taskRes = await sshApi<{tasks: TrackedTask[]}>(`${sessionBase(projectId, session.sessionId)}/tasks`).catch(() => null);
    if (taskRes) trackedTasks = taskRes.tasks ?? [];
    setNotice('已模拟网络断线，运行中任务已标为未知；请点击「重新连接」后刷新状态。', 'warn');
  }

  async function reconnectCurrent() {
    if (!projectId || !session) return;
    const accepted = await confirmSsh(
      '确认重新连接',
      `将重新校验「${session.hostAlias}」的主机身份并恢复连接至 ${session.remoteRoot}。`,
      '重新连接',
    );
    if (!accepted) return;
    const updated = await sshApi<SshSession>(`${sessionBase(projectId, session.sessionId)}/reconnect`, {
      confirmed: true,
      confirmedHostKey: true,
    });
    session = updated;
    const refreshed = await sshApi<{tasks: TrackedTask[]}>(`${sessionBase(projectId, session.sessionId)}/tasks/refresh`, {}).catch(() => null);
    if (refreshed) trackedTasks = refreshed.tasks ?? [];
    setNotice(`已重新连接（第 ${updated.reconnectCount} 次重连）。`, 'ok');
  }

  async function loadFiles(dir = currentDir) {
    if (!projectId || !session) return;
    const qs = new URLSearchParams({path: dir, showHidden: showHidden ? '1' : '0'});
    const res = await sshApi<{path: string; entries: RemoteFileEntry[]}>(`${sessionBase(projectId, session.sessionId)}/files/tree?${qs}`);
    currentDir = res.path;
    fileEntries = res.entries;
  }

  async function openFile(path: string) {
    if (!projectId || !session) return;
    const qs = new URLSearchParams({path});
    const res = await sshApi<{path: string; content: string; sha256: string; binary: boolean; truncated: boolean}>(`${sessionBase(projectId, session.sessionId)}/files/content?${qs}`);
    filePath = res.path;
    fileContent = res.content;
    fileSha = res.sha256;
    fileBinary = res.binary;
    fileTruncated = res.truncated;
    fileDirty = false;
  }

  async function saveCurrentFile() {
    if (!projectId || !session || !filePath || fileBinary) return;
    const accepted = await confirmSsh('确认保存远程文件', `将把修改写入远端文件：${filePath}`, '确认保存');
    if (!accepted) return;
    const res = await sshApi<{path: string; sha256: string; size: number}>(`${sessionBase(projectId, session.sessionId)}/files/save`, {
      path: filePath,
      content: fileContent,
      expectedSha256: fileSha || undefined,
      confirmed: true,
    });
    fileSha = res.sha256;
    fileDirty = false;
    setNotice(`已保存 ${res.path}（${formatBytes(res.size)}）`, 'ok');
    toast(`已保存远程文件 ${res.path}`);
  }

  async function loadGit() {
    if (!projectId || !session) return;
    const [status, log] = await Promise.all([
      sshApi<{isRepo: boolean; branch: string; head: string; entries: GitEntry[]; error?: string}>(`${sessionBase(projectId, session.sessionId)}/git/status`),
      sshApi<{commits: GitCommit[]}>(`${sessionBase(projectId, session.sessionId)}/git/log?limit=20`),
    ]);
    gitIsRepo = status.isRepo;
    gitBranch = status.branch;
    gitHead = status.head;
    gitEntries = status.entries ?? [];
    gitCommits = log.commits ?? [];
    if (!status.isRepo && status.error) setNotice(status.error, 'warn');
  }

  async function loadGitDiff(path: string, scope: string) {
    if (!projectId || !session) return;
    const qs = new URLSearchParams({path, scope});
    const res = await sshApi<{path: string; diff: string}>(`${sessionBase(projectId, session.sessionId)}/git/diff?${qs}`);
    gitDiffPath = res.path;
    gitDiffText = res.diff || '（无文本差异）';
  }

  async function runGitAction(action: 'stage' | 'unstage' | 'commit', paths?: string[]) {
    if (!projectId || !session) return;
    let confirmed = false;
    if (action === 'commit') {
      if (!gitCommitMsg.trim()) {
        setNotice('请输入提交说明', 'warn');
        return;
      }
      confirmed = await confirmSsh('确认远端 Git 提交', `将在远端仓库（${gitBranch || 'HEAD'}）执行 commit：\n${gitCommitMsg.trim()}`, '确认提交');
      if (!confirmed) return;
    }
    const res = await sshApi<{status: {isRepo: boolean; branch: string; head: string; entries: GitEntry[]}}>(`${sessionBase(projectId, session.sessionId)}/git/action`, {
      action,
      paths,
      message: action === 'commit' ? gitCommitMsg.trim() : undefined,
      confirmed,
    });
    gitIsRepo = res.status.isRepo;
    gitBranch = res.status.branch;
    gitHead = res.status.head;
    gitEntries = res.status.entries ?? [];
    if (action === 'commit') {
      gitCommitMsg = '';
      setNotice('远端 Git 提交已完成', 'ok');
      const log = await sshApi<{commits: GitCommit[]}>(`${sessionBase(projectId, session.sessionId)}/git/log?limit=20`);
      gitCommits = log.commits ?? [];
    }
  }

  async function runTerminalCommand() {
    if (!projectId || !session) return;
    const cmd = terminalCmd.trim();
    if (!cmd) return;
    const sensitive = SENSITIVE_HINT_RX.test(cmd);
    let confirmed = false;
    if (sensitive) {
      confirmed = await confirmSsh('确认执行敏感远端命令', `命令可能修改远端状态或存在风险：\n${cmd}`, '确认执行', true);
      if (!confirmed) return;
    }
    const entry = await sshApi<TerminalEntry>(`${sessionBase(projectId, session.sessionId)}/terminal`, {
      command: cmd,
      cwd: terminalCwd,
      confirmed,
    });
    terminalHistory = [entry, ...terminalHistory].slice(0, 50);
    terminalCmd = '';
  }

  async function loadAgentClis() {
    if (!projectId || !session || session.status !== 'connected') return;
    const res = await sshApi<{clis: AgentCliItem[]; costRiskNotice?: string}>(`${sessionBase(projectId, session.sessionId)}/agent/clis`);
    agentClis = res.clis ?? [];
    if (res.costRiskNotice) agentCostNotice = res.costRiskNotice;
    if (!selectedCliId || !agentClis.some(c => c.id === selectedCliId && c.installed)) {
      selectedCliId = agentClis.find(c => c.installed)?.id ?? '';
    }
  }

  async function loadMonitor() {
    if (!projectId || !session) return;
    const taskRes = await sshApi<{tasks: TrackedTask[]}>(`${sessionBase(projectId, session.sessionId)}/tasks${session.status === 'connected' ? '?refresh=1' : ''}`);
    trackedTasks = taskRes.tasks ?? [];
    if (session.status === 'connected') {
      const [tel, cliRes] = await Promise.all([
        sshApi<TelemetryData>(`${sessionBase(projectId, session.sessionId)}/telemetry`),
        sshApi<{clis: AgentCliItem[]; costRiskNotice?: string}>(`${sessionBase(projectId, session.sessionId)}/agent/clis`).catch(() => null),
      ]);
      telemetry = tel;
      if (cliRes) {
        agentClis = cliRes.clis ?? [];
        if (cliRes.costRiskNotice) agentCostNotice = cliRes.costRiskNotice;
        if (!selectedCliId || !agentClis.some(c => c.id === selectedCliId && c.installed)) {
          selectedCliId = agentClis.find(c => c.installed)?.id ?? '';
        }
      }
    }
  }

  async function refreshTrackedTasks() {
    if (!projectId || !session) return;
    const res = await sshApi<{tasks: TrackedTask[]}>(`${sessionBase(projectId, session.sessionId)}/tasks/refresh`, {});
    trackedTasks = res.tasks ?? [];
    setNotice('已刷新远端任务状态与日志', 'ok');
  }

  async function startInspectTask() {
    if (!projectId || !session) return;
    const prompt = inspectTaskText.trim();
    if (!prompt) return;
    const accepted = await confirmSsh('确认执行远端只读巡检', `将在远端采集文件/Git/资源只读快照（不调用远端 CLI Agent，零费用风险）：\n${prompt}`, '执行巡检');
    if (!accepted) return;
    const task = await sshApi<TrackedTask>(`${sessionBase(projectId, session.sessionId)}/agent/inspect`, {task: prompt, confirmed: true});
    trackedTasks = [task, ...trackedTasks.filter(t => t.id !== task.id)];
    inspectTaskText = '';
    setNotice('远端只读巡检已完成', 'ok');
  }

  async function startRemoteAgentCli() {
    if (!projectId || !session) return;
    const prompt = agentCliTaskText.trim();
    if (!prompt) {
      setNotice('请输入要交给远端 CLI 执行的任务说明', 'warn');
      return;
    }
    const cli = agentClis.find(c => c.id === selectedCliId && c.installed);
    if (!cli) {
      setNotice('请先选择一个已在远端安装的正式 CLI', 'warn');
      return;
    }
    if (!agentCostRiskAck) {
      setNotice('请先勾选确认费用风险与项目变更风险', 'warn');
      return;
    }
    const accepted = await confirmSsh(
      '确认启动远端正式 CLI Agent（存在费用风险）',
      `主机：${session.hostAlias}（${identityLabel(session.identity.status)}）\nCLI：${cli.label} (${cli.binary})\n费用风险：${agentCostNotice}\n任务：${prompt}\n\n将以异步脱离方式启动并通过远端自有任务记录跟踪状态与日志，不会在远端安装任何组件。`,
      '确认承担风险并启动',
      true,
    );
    if (!accepted) return;
    const task = await sshApi<TrackedTask>(`${sessionBase(projectId, session.sessionId)}/agent/run`, {
      cli: cli.id,
      task: prompt,
      confirmed: true,
      confirmedCostRisk: true,
    });
    trackedTasks = [task, ...trackedTasks.filter(t => t.id !== task.id)];
    agentCliTaskText = '';
    setNotice(`远端 Agent「${cli.id}」已异步启动（状态：${taskStatusLabel(task.status)}）`, task.status === 'running' ? 'ok' : 'warn');
  }

  async function startCustomTask() {
    if (!projectId || !session) return;
    const cmd = customTaskCmd.trim();
    if (!cmd) return;
    const title = customTaskTitle.trim() || '远端异步任务';
    const accepted = await confirmSsh('确认异步启动远端长任务', `任务名称：${title}\n执行命令：${cmd}\n将以脱离 SSH 会话的方式异步启动，退出或断线后重连可查询真实状态与日志。`, '启动任务');
    if (!accepted) return;
    const task = await sshApi<TrackedTask>(`${sessionBase(projectId, session.sessionId)}/tasks/start`, {title, command: cmd, confirmed: true});
    trackedTasks = [task, ...trackedTasks.filter(t => t.id !== task.id)];
    customTaskTitle = '';
    customTaskCmd = '';
    setNotice(`任务「${task.title}」状态：${taskStatusLabel(task.status)}`, task.status === 'running' || task.status === 'completed' ? 'ok' : 'warn');
  }

  async function stopTrackedTask(taskId: string) {
    if (!projectId || !session) return;
    const accepted = await confirmSsh('确认停止远端任务', `将校验远端任务身份令牌后发送终止信号，并仅在取得进程退出证据后标记为「已停止」：\n${taskId}`, '停止任务', true);
    if (!accepted) return;
    const updated = await sshApi<TrackedTask>(`${sessionBase(projectId, session.sessionId)}/tasks/stop`, {taskId, confirmed: true});
    trackedTasks = trackedTasks.map(t => (t.id === updated.id ? updated : t));
    setNotice(
      updated.status === 'stopped' && updated.stopConfirmed
        ? `任务 ${updated.id} 已确认停止`
        : `任务 ${updated.id} 未确认停止（状态：${taskStatusLabel(updated.status)}）${updated.error ? `：${updated.error}` : ''}`,
      updated.status === 'stopped' && updated.stopConfirmed ? 'ok' : 'warn',
    );
  }

  function renderConnectTab(): string {
    const selectedHost = hosts.find(h => h.alias === selectedAlias);
    const hostOptions = hosts.length === 0
      ? html`<div class="ssh-ws-empty">未在 <code>${configPath || '~/.ssh/config'}</code> 中发现具体主机别名。仅读取本地配置，不会自动探测主机。</div>`
      : '<div class="ssh-ws-host-list">' + hosts.map(h =>
        html`<button type="button" class="ssh-ws-host-item ${h.alias === selectedAlias ? 'is-selected' : ''}" data-ssh-select-host="${h.alias}">` +
          html`<div class="ssh-ws-host-top"><strong>${h.alias}</strong><span class="ssh-ws-badge is-${h.identity.status}">${identityLabel(h.identity.status)}</span></div>` +
          html`<div class="ssh-ws-host-meta mono">${h.user ? `${h.user}@` : ''}${h.hostName}:${h.port}${h.identityFile ? ' · 密钥路径已配置' : ''}</div>` +
          (h.forwardAgent ? '<div class="ssh-ws-warn-inline">提示：配置启用了 ForwardAgent，连接时将强制禁用转发。</div>' : '') +
        '</button>',
      ).join('') + '</div>';

    const identityBox = selectedHost
      ? '<div class="ssh-ws-card"><div class="ssh-ws-card-title">主机身份校验</div>' +
          html`<div class="ssh-ws-kv"><span>状态</span><strong class="ssh-ws-text-${selectedHost.identity.status}">${identityLabel(selectedHost.identity.status)}</strong></div>` +
          html`<div class="ssh-ws-kv"><span>指纹</span><code class="mono">${selectedHost.identity.fingerprint || '—'}</code></div>` +
          html`<div class="ssh-ws-kv"><span>说明</span><span>${selectedHost.identity.detail}</span></div>` +
          (selectedHost.identity.status === 'unknown'
            ? `<label class="ssh-ws-check"><input type="checkbox" data-ssh-confirm-host ${confirmUnknownHost ? 'checked' : ''} /> 我已确认该主机身份风险（仍使用 StrictHostKeyChecking=yes）</label>`
            : '') +
        '</div>'
      : '';

    const disabledAttr = busy ? 'disabled' : '';
    const connectDisabled = (busy || !selectedAlias || selectedHost?.identity.status === 'mismatch') ? 'disabled' : '';
    return '<div class="ssh-ws-section">' +
      '<div class="ssh-ws-toolbar">' +
        html`<span class="ssh-ws-muted">来源：${configExists ? configPath : '未找到本地 SSH config'}</span>` +
        `<button type="button" class="outline-button" data-ssh-refresh-hosts ${disabledAttr}>刷新本地主机</button>` +
      '</div>' +
      hostOptions +
      identityBox +
      '<label class="ssh-ws-field"><span>远程项目绝对路径（POSIX）</span>' +
        html`<input type="text" class="mono" data-ssh-remote-root value="${remoteRoot}" placeholder="/home/user/project" />` +
      '</label>' +
      '<div class="ssh-ws-actions">' +
        `<button type="button" class="primary-button" data-ssh-connect ${connectDisabled}>确认连接</button>` +
        (session && session.status === 'connected' ? `<button type="button" class="outline-button" data-ssh-disconnect ${disabledAttr}>断开当前会话</button>` : '') +
        (session && session.status === 'connected' && transportKind === 'local-test' ? `<button type="button" class="outline-button" data-ssh-sim-disconnect ${disabledAttr}>模拟断线</button>` : '') +
        (session && session.status === 'disconnected' ? `<button type="button" class="primary-button" data-ssh-reconnect ${disabledAttr}>重新连接</button>` : '') +
      '</div></div>';
  }

  function renderFilesTab(): string {
    if (!session) return '<div class="ssh-ws-empty">请先在「连接与主机」中确认并连接远程主机。</div>';
    const parent = currentDir.includes('/') ? currentDir.slice(0, currentDir.lastIndexOf('/')) : '';
    const entriesHtml = fileEntries.length === 0
      ? '<div class="ssh-ws-empty">目录为空</div>'
      : fileEntries.map(entry =>
        html`<button type="button" class="ssh-ws-entry ${entry.path === filePath ? 'is-active' : ''}" data-ssh-open-kind="${entry.kind}" data-ssh-open-path="${entry.path}">` +
          html`<span class="ssh-ws-entry-kind">${entry.kind === 'dir' ? '目录' : '文件'}</span>` +
          html`<span class="ssh-ws-entry-name mono">${entry.name}</span>` +
          (entry.size !== undefined ? html`<span class="ssh-ws-entry-size">${formatBytes(entry.size)}</span>` : '') +
        '</button>',
      ).join('');
    const saveBtn = (filePath && !fileBinary)
      ? `<button type="button" class="primary-button tiny" data-ssh-save-file ${(busy || !fileDirty) ? 'disabled' : ''}>确认保存</button>`
      : '';
    const editorBody = fileBinary
      ? '<div class="ssh-ws-empty">检测到二进制文件，暂不支持文本编辑。</div>'
      : (fileTruncated ? '<div class="ssh-ws-warn-inline">文件超过 200KB，已截断预览。</div>' : '') +
        `<textarea class="ssh-ws-textarea mono" data-ssh-editor placeholder="点击左侧文件加载远程文本内容…" ${!filePath ? 'disabled' : ''}>` +
        html`${fileContent}` +
        '</textarea>';
    return '<div class="ssh-ws-files-grid">' +
      '<div class="ssh-ws-file-sidebar">' +
        '<div class="ssh-ws-toolbar">' +
          html`<span class="mono ssh-ws-path" title="${currentDir || '/'}">${currentDir || '/'}</span>` +
          '<div class="ssh-ws-inline-btns">' +
            (currentDir ? html`<button type="button" class="outline-button tiny" data-ssh-dir="${parent}">上级</button>` : '') +
            html`<button type="button" class="outline-button tiny" data-ssh-toggle-hidden>${showHidden ? '隐藏点文件' : '显示隐藏'}</button>` +
            '<button type="button" class="outline-button tiny" data-ssh-refresh-files>刷新</button>' +
          '</div>' +
        '</div>' +
        '<div class="ssh-ws-entry-list">' + entriesHtml + '</div>' +
      '</div>' +
      '<div class="ssh-ws-file-editor">' +
        '<div class="ssh-ws-toolbar">' +
          html`<span class="mono ssh-ws-path">${filePath || '选择左侧文本文件进行编辑'}${fileDirty ? ' *' : ''}</span>` +
          saveBtn +
        '</div>' +
        editorBody +
      '</div></div>';
  }

  function renderGitTab(): string {
    if (!session) return '<div class="ssh-ws-empty">请先在「连接与主机」中确认并连接远程主机。</div>';
    const disabledAttr = busy ? 'disabled' : '';
    const entriesHtml = gitEntries.length === 0
      ? '<div class="ssh-ws-empty">工作区干净，无变更。</div>'
      : gitEntries.map(item =>
        '<div class="ssh-ws-git-row">' +
          html`<span class="ssh-ws-badge is-${item.scope}">${item.scope === 'staged' ? '已暂存' : item.scope === 'unstaged' ? '未暂存' : item.scope === 'untracked' ? '未跟踪' : '冲突'}</span>` +
          html`<button type="button" class="ssh-ws-link mono" data-ssh-git-diff="${item.path}" data-ssh-git-scope="${item.scope}">${item.origPath ? `${item.origPath} → ${item.path}` : item.path}</button>` +
          (item.scope === 'staged'
            ? html`<button type="button" class="outline-button tiny" data-ssh-git-unstage="${item.path}">取消暂存</button>`
            : html`<button type="button" class="outline-button tiny" data-ssh-git-stage="${item.path}">暂存</button>`) +
        '</div>',
      ).join('');
    const diffCard = gitDiffText
      ? '<div class="ssh-ws-card">' +
          html`<div class="ssh-ws-card-title mono">差异：${gitDiffPath || '全部'}</div>` +
          html`<pre class="ssh-ws-pre mono">${gitDiffText}</pre>` +
        '</div>'
      : '';
    const commitsHtml = gitCommits.length === 0
      ? '<div class="ssh-ws-muted">暂无提交记录</div>'
      : '<ul class="ssh-ws-log-list">' + gitCommits.map(c => html`<li class="mono"><span class="ssh-ws-hash">${c.hash}</span> ${c.message}</li>`).join('') + '</ul>';
    return '<div class="ssh-ws-section">' +
      '<div class="ssh-ws-toolbar">' +
        '<div>' +
          html`<strong>${gitIsRepo ? `分支：${gitBranch || 'HEAD'}${gitHead ? ` (${gitHead})` : ''}` : '未加载或非 Git 仓库'}</strong>` +
          html`<span class="ssh-ws-muted"> · 变更 ${gitEntries.length} 项</span>` +
        '</div>' +
        `<button type="button" class="outline-button tiny" data-ssh-refresh-git ${disabledAttr}>刷新 Git</button>` +
      '</div>' +
      '<div class="ssh-ws-git-list">' + entriesHtml + '</div>' +
      '<div class="ssh-ws-commit-box">' +
        html`<input type="text" data-ssh-commit-msg value="${gitCommitMsg}" placeholder="输入远端 Git 提交说明…" />` +
        `<button type="button" class="primary-button tiny" data-ssh-git-commit ${disabledAttr}>确认提交</button>` +
      '</div>' +
      diffCard +
      '<div class="ssh-ws-card"><div class="ssh-ws-card-title">最近提交</div>' + commitsHtml + '</div>' +
    '</div>';
  }

  function renderTerminalTab(): string {
    if (!session) return '<div class="ssh-ws-empty">请先在「连接与主机」中确认并连接远程主机。</div>';
    const disabledAttr = busy ? 'disabled' : '';
    const historyHtml = terminalHistory.length === 0
      ? '<div class="ssh-ws-empty">暂无命令输出记录。</div>'
      : terminalHistory.map(item =>
        '<div class="ssh-ws-term-entry">' +
          '<div class="ssh-ws-term-head mono">' +
            html`<span>$ ${item.command}</span>` +
            html`<span class="ssh-ws-badge is-${item.exitCode === 0 ? 'trusted' : 'mismatch'}">exit ${item.exitCode} · ${item.durationMs}ms</span>` +
          '</div>' +
          (item.stdout ? html`<pre class="ssh-ws-pre mono">${item.stdout}</pre>` : '') +
          (item.stderr ? html`<pre class="ssh-ws-pre ssh-ws-stderr mono">${item.stderr}</pre>` : '') +
        '</div>',
      ).join('');
    return '<div class="ssh-ws-section">' +
      '<div class="ssh-ws-warn-inline">安全限制：不开放监听端口，敏感命令（rm / sudo / git push / install 等）将弹出二次确认。</div>' +
      '<form class="ssh-ws-term-form" data-ssh-term-form>' +
        html`<input type="text" class="mono ssh-ws-term-cwd" data-ssh-term-cwd value="${terminalCwd}" placeholder="子目录(可选)" />` +
        html`<input type="text" class="mono ssh-ws-term-input" data-ssh-term-cmd value="${terminalCmd}" placeholder="输入要在远端执行的命令，例如 ls -la" />` +
        `<button type="submit" class="primary-button tiny" ${disabledAttr}>执行</button>` +
      '</form>' +
      '<div class="ssh-ws-term-history">' + historyHtml + '</div>' +
    '</div>';
  }

  function renderMonitorTab(): string {
    if (!session) return '<div class="ssh-ws-empty">请先在「连接与主机」中确认并连接远程主机。</div>';
    const disabledAttr = busy ? 'disabled' : '';
    const installedClis = agentClis.filter(c => c.installed);
    const cliSelectHtml = installedClis.length === 0
      ? '<span class="ssh-ws-muted">未检测到已安装的正式 CLI（不会自动安装）</span>'
      : '<select class="ssh-ws-select" data-ssh-agent-cli aria-label="选择远端正式 CLI">' +
          installedClis.map(c => html`<option value="${c.id}" ${c.id === selectedCliId ? 'selected' : ''}>${c.label} (${c.binary})</option>`).join('') +
        '</select>';
    const agentRunDisabled = (busy || session.status !== 'connected' || installedClis.length === 0 || !agentCostRiskAck) ? 'disabled' : '';
    const tasksHtml = trackedTasks.length === 0
      ? '<div class="ssh-ws-empty">暂无任务记录。</div>'
      : '<div class="ssh-ws-task-list">' + trackedTasks.map(t =>
        '<div class="ssh-ws-task-item">' +
          '<div class="ssh-ws-host-top">' +
            html`<strong>${t.title}</strong>` +
            html`<span class="ssh-ws-badge is-${taskBadgeClass(t.status)}">${taskStatusLabel(t.status)}</span>` +
          '</div>' +
          html`<div class="ssh-ws-muted mono">${t.id} · ${t.kind}${t.cliProfile ? ` (${t.cliProfile})` : ''}${t.pid ? ` · PID ${t.pid}` : ''}${t.exitCode !== undefined ? ` · exit ${t.exitCode}` : ''}${t.remoteRecordBound ? ' · 已绑定远端记录' : ''}</div>` +
          (t.stateNote ? html`<div class="ssh-ws-warn-inline">${t.stateNote}</div>` : '') +
          (t.stopEvidence ? html`<div class="ssh-ws-muted">终止证据：${t.stopEvidence}</div>` : '') +
          (t.output ? html`<pre class="ssh-ws-pre mono">${t.output}</pre>` : '') +
          (t.error ? html`<div class="ssh-ws-warn-inline">${t.error}</div>` : '') +
          ((t.kind !== 'inspect' && (t.status === 'running' || t.status === 'starting' || t.status === 'unknown'))
            ? html`<button type="button" class="outline-button tiny" data-ssh-stop-task="${t.id}" ${disabledAttr}>停止任务</button>`
            : '') +
        '</div>',
      ).join('') + '</div>';
    return '<div class="ssh-ws-section">' +
      '<div class="ssh-ws-toolbar">' +
        '<strong>资源状态、远端 CLI Agent 与异步长任务</strong>' +
        '<div class="ssh-ws-inline-btns">' +
          `<button type="button" class="outline-button tiny" data-ssh-refresh-tasks ${disabledAttr}>刷新任务状态与日志</button>` +
          `<button type="button" class="outline-button tiny" data-ssh-refresh-monitor ${disabledAttr}>刷新监控</button>` +
        '</div>' +
      '</div>' +
      '<div class="ssh-ws-metrics">' +
        html`<div class="ssh-ws-metric-card"><span>CPU</span><strong>${telemetry ? `${telemetry.cpu.cores} 核` : '—'}</strong><small>${telemetry ? `load ${telemetry.cpu.load1} / ${telemetry.cpu.load5}` : '点击刷新采集'}</small></div>` +
        html`<div class="ssh-ws-metric-card"><span>内存</span><strong>${telemetry ? `${telemetry.memory.percent}%` : '—'}</strong><small>${telemetry ? `${formatBytes(telemetry.memory.usedBytes)} / ${formatBytes(telemetry.memory.totalBytes)}` : '—'}</small></div>` +
        html`<div class="ssh-ws-metric-card"><span>GPU</span><strong>${telemetry ? (telemetry.gpu.available ? `${telemetry.gpu.devices.length} 张可用` : '不可用') : '—'}</strong><small>${telemetry ? (telemetry.gpu.available ? telemetry.gpu.devices.map(d => `${d.name} ${d.utilPercent}%`).join('；') : telemetry.gpu.note) : '—'}</small></div>` +
      '</div>' +
      '<div class="ssh-ws-card"><div class="ssh-ws-card-title">远端只读巡检（零费用快照）</div>' +
        '<div class="ssh-ws-muted">仅采集文件列表、Git 状态与资源负载快照，不调用任何远端 CLI Agent。</div>' +
        '<div class="ssh-ws-inline-form">' +
          html`<input type="text" data-ssh-inspect-input value="${inspectTaskText}" placeholder="例如：巡检仓库变更与资源负载" />` +
          `<button type="button" class="outline-button tiny" data-ssh-run-inspect ${disabledAttr}>执行只读巡检</button>` +
        '</div>' +
      '</div>' +
      '<div class="ssh-ws-card"><div class="ssh-ws-card-title">远端 Agent（已安装正式 CLI · 异步执行）</div>' +
        html`<div class="ssh-ws-warn-inline">费用风险提示：${agentCostNotice} 仅调用远端已安装 CLI，绝不自动安装。</div>` +
        '<div class="ssh-ws-toolbar">' +
          cliSelectHtml +
          `<button type="button" class="outline-button tiny" data-ssh-refresh-clis ${disabledAttr}>检测已安装 CLI</button>` +
        '</div>' +
        `<label class="ssh-ws-check"><input type="checkbox" data-ssh-agent-cost-ack ${agentCostRiskAck ? 'checked' : ''} /> 我已知悉费用与项目变更风险，同意在可信主机上启动所选正式 CLI</label>` +
        '<div class="ssh-ws-inline-form">' +
          html`<input type="text" data-ssh-agent-cli-input value="${agentCliTaskText}" placeholder="输入交给远端正式 CLI 执行的任务" />` +
          `<button type="button" class="primary-button tiny" data-ssh-run-agent-cli ${agentRunDisabled}>异步启动 Agent</button>` +
        '</div>' +
      '</div>' +
      '<div class="ssh-ws-card"><div class="ssh-ws-card-title">异步长任务（脱离 SSH 会话跟踪）</div>' +
        '<div class="ssh-ws-task-form">' +
          html`<input type="text" data-ssh-task-title value="${customTaskTitle}" placeholder="任务名称" />` +
          html`<input type="text" class="mono" data-ssh-task-cmd value="${customTaskCmd}" placeholder="执行命令" />` +
          `<button type="button" class="outline-button tiny" data-ssh-start-task ${disabledAttr}>异步启动</button>` +
        '</div>' +
      '</div>' +
      html`<div class="ssh-ws-card"><div class="ssh-ws-card-title">任务记录（${trackedTasks.length}）</div>` + tasksHtml + '</div>' +
    '</div>';
  }

  function render() {
    const body = activeTab === 'connect'
      ? renderConnectTab()
      : activeTab === 'files'
        ? renderFilesTab()
        : activeTab === 'git'
          ? renderGitTab()
          : activeTab === 'terminal'
            ? renderTerminalTab()
            : renderMonitorTab();

    const transportBanner = transportKind === 'local-test'
      ? '<div class="ssh-ws-banner is-warn">当前为隔离本地测试传输模式：所有操作在临时目录内真实执行，<strong>未实测真实远端 SSH 主机</strong>。</div>'
      : '<div class="ssh-ws-banner">使用本机 OpenSSH 客户端（强制 BatchMode=yes、StrictHostKeyChecking=yes、禁端口转发、不存密码、不自动连接）。</div>';

    const disabledAttr = busy ? 'disabled' : '';
    const sessionBar = session
      ? '<div class="ssh-ws-session-bar">' +
          html`<span class="ssh-ws-badge is-${session.status === 'connected' ? 'trusted' : 'mismatch'}">${session.status === 'connected' ? '已连接' : '已断开'}</span>` +
          html`<span class="mono">${session.hostAlias} → ${session.remoteRoot}</span>` +
          (session.reconnectCount > 0 ? html`<span class="ssh-ws-muted">重连 ${session.reconnectCount} 次</span>` : '') +
          '<div class="ssh-ws-inline-btns">' +
            (session.status === 'disconnected'
              ? `<button type="button" class="primary-button tiny" data-ssh-reconnect ${disabledAttr}>重新连接</button>`
              : `<button type="button" class="outline-button tiny" data-ssh-disconnect ${disabledAttr}>断开</button>`) +
          '</div>' +
        '</div>'
      : '';

    const noticeBar = notice ? html`<div class="ssh-ws-notice is-${noticeKind}" role="status">${notice}</div>` : '';

    dialog.innerHTML =
      '<div class="ssh-ws-shell">' +
        '<div class="dialog-top">' +
          '<div><span class="card-kicker">SSH 远程工作区</span><h2>远程项目与监控</h2></div>' +
          '<button type="button" class="icon-button" data-ssh-close aria-label="关闭 SSH 工作区"><svg class="icon" aria-hidden="true"><use href="#icon-close"/></svg></button>' +
        '</div>' +
        transportBanner +
        sessionBar +
        noticeBar +
        '<div class="ssh-ws-tabs" role="tablist" aria-label="SSH 工作区标签">' +
          `<button type="button" role="tab" aria-selected="${activeTab === 'connect'}" data-ssh-tab="connect">连接与主机</button>` +
          `<button type="button" role="tab" aria-selected="${activeTab === 'files'}" data-ssh-tab="files">文件与编辑</button>` +
          `<button type="button" role="tab" aria-selected="${activeTab === 'git'}" data-ssh-tab="git">Git</button>` +
          `<button type="button" role="tab" aria-selected="${activeTab === 'terminal'}" data-ssh-tab="terminal">终端</button>` +
          `<button type="button" role="tab" aria-selected="${activeTab === 'monitor'}" data-ssh-tab="monitor">Agent 与监控</button>` +
        '</div>' +
        '<div class="ssh-ws-body">' + body + '</div>' +
      '</div>';
  }

  dialog.addEventListener('input', event => {
    const target = event.target as HTMLInputElement | HTMLTextAreaElement;
    if (target.matches('[data-ssh-remote-root]')) remoteRoot = target.value;
    else if (target.matches('[data-ssh-editor]')) {
      fileContent = target.value;
      if (!fileDirty) {
        fileDirty = true;
        const saveBtn = dialog.querySelector<HTMLButtonElement>('[data-ssh-save-file]');
        if (saveBtn) saveBtn.disabled = false;
      }
    } else if (target.matches('[data-ssh-commit-msg]')) gitCommitMsg = target.value;
    else if (target.matches('[data-ssh-term-cmd]')) terminalCmd = target.value;
    else if (target.matches('[data-ssh-term-cwd]')) terminalCwd = target.value;
    else if (target.matches('[data-ssh-inspect-input]')) inspectTaskText = target.value;
    else if (target.matches('[data-ssh-agent-cli-input]')) agentCliTaskText = target.value;
    else if (target.matches('[data-ssh-task-title]')) customTaskTitle = target.value;
    else if (target.matches('[data-ssh-task-cmd]')) customTaskCmd = target.value;
  });

  dialog.addEventListener('change', event => {
    const target = event.target as HTMLInputElement | HTMLSelectElement;
    if (target.matches('[data-ssh-confirm-host]')) {
      confirmUnknownHost = (target as HTMLInputElement).checked;
    } else if (target.matches('[data-ssh-agent-cli]')) {
      selectedCliId = target.value;
      render();
    } else if (target.matches('[data-ssh-agent-cost-ack]')) {
      agentCostRiskAck = (target as HTMLInputElement).checked;
      const runBtn = dialog.querySelector<HTMLButtonElement>('[data-ssh-run-agent-cli]');
      if (runBtn) runBtn.disabled = busy || !session || session.status !== 'connected' || !selectedCliId || !agentCostRiskAck;
    }
  });

  dialog.addEventListener('submit', event => {
    const form = event.target as HTMLFormElement;
    if (form.matches('[data-ssh-term-form]')) {
      event.preventDefault();
      void runAction(runTerminalCommand);
    }
  });

  dialog.addEventListener('click', event => {
    const btn = (event.target as Element).closest('button');
    if (!btn) return;
    if (btn.hasAttribute('data-ssh-close')) {
      dialog.close();
      return;
    }
    const tab = btn.dataset.sshTab as SshTab | undefined;
    if (tab) {
      activeTab = tab;
      render();
      if (session) {
        if (tab === 'files' && session.status === 'connected' && fileEntries.length === 0) void runAction(() => loadFiles(currentDir));
        if (tab === 'git' && session.status === 'connected') void runAction(loadGit);
        if (tab === 'monitor') void runAction(loadMonitor);
      }
      return;
    }
    if (btn.dataset.sshSelectHost) {
      selectedAlias = btn.dataset.sshSelectHost;
      confirmUnknownHost = false;
      render();
      return;
    }
    if (btn.hasAttribute('data-ssh-refresh-hosts')) void runAction(loadHosts);
    else if (btn.hasAttribute('data-ssh-connect')) void runAction(connectSelected);
    else if (btn.hasAttribute('data-ssh-disconnect')) void runAction(disconnectCurrent);
    else if (btn.hasAttribute('data-ssh-sim-disconnect')) void runAction(simulateDisconnectCurrent);
    else if (btn.hasAttribute('data-ssh-reconnect')) void runAction(reconnectCurrent);
    else if (btn.hasAttribute('data-ssh-refresh-files')) void runAction(() => loadFiles(currentDir));
    else if (btn.hasAttribute('data-ssh-toggle-hidden')) {
      showHidden = !showHidden;
      void runAction(() => loadFiles(currentDir));
    } else if (btn.dataset.sshDir !== undefined) void runAction(() => loadFiles(btn.dataset.sshDir!));
    else if (btn.dataset.sshOpenPath) {
      const kind = btn.dataset.sshOpenKind;
      const path = btn.dataset.sshOpenPath;
      if (kind === 'dir') void runAction(() => loadFiles(path));
      else void runAction(() => openFile(path));
    } else if (btn.hasAttribute('data-ssh-save-file')) void runAction(saveCurrentFile);
    else if (btn.hasAttribute('data-ssh-refresh-git')) void runAction(loadGit);
    else if (btn.dataset.sshGitDiff) void runAction(() => loadGitDiff(btn.dataset.sshGitDiff!, btn.dataset.sshGitScope || 'unstaged'));
    else if (btn.dataset.sshGitStage) void runAction(() => runGitAction('stage', [btn.dataset.sshGitStage!]));
    else if (btn.dataset.sshGitUnstage) void runAction(() => runGitAction('unstage', [btn.dataset.sshGitUnstage!]));
    else if (btn.hasAttribute('data-ssh-git-commit')) void runAction(() => runGitAction('commit'));
    else if (btn.hasAttribute('data-ssh-refresh-monitor')) void runAction(loadMonitor);
    else if (btn.hasAttribute('data-ssh-refresh-tasks')) void runAction(refreshTrackedTasks);
    else if (btn.hasAttribute('data-ssh-refresh-clis')) void runAction(loadAgentClis);
    else if (btn.hasAttribute('data-ssh-run-inspect')) void runAction(startInspectTask);
    else if (btn.hasAttribute('data-ssh-run-agent-cli')) void runAction(startRemoteAgentCli);
    else if (btn.hasAttribute('data-ssh-start-task')) void runAction(startCustomTask);
    else if (btn.dataset.sshStopTask) void runAction(() => stopTrackedTask(btn.dataset.sshStopTask!));
  });

  function open() {
    projectId = getProjectId();
    if (!dialog.open) dialog.showModal();
    void runAction(loadHosts);
  }

  return {
    open,
    close: () => dialog.close(),
    setProjectId(id: string | null) {
      if (id !== projectId) {
        projectId = id;
        session = null;
        clearSessionViews();
      }
    },
  };
}
