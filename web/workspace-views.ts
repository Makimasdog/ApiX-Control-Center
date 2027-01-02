import {renderTeamBoard} from './team-autonomy-hub.js';
import {launchFetch} from './launch-controls.js';
/**
 * workspace-views.ts - 工作台 B 任务看板 / C 代码审查视图
 *
 * 由工作台 A（主工作台）挂载并调用 show(view, projectId) 协作：
 *   - body.dataset.workspaceView 由 A 控制，本模块只隐藏/显示自己的挂载节点
 *   - A 视图时隐藏 B/C；B/C 复用现有侧栏与顶栏导航，不改公共文件
 *   - 数据全部来自真实快照（/api/snapshot）、任务接口与项目 Git 接口
 *   - 不挂载会话：B 只提供任务操作和「回到对话」，C 复用 Git 差异/暂存/提交
 */
import {escapeHtml as esc} from './html.js';
import {draftStore} from './workspace-continuity.js';
import {confirmAction, emptyState, errorState, toast} from './ui.js';
import type {GitFileEntry, GitStatusPayload} from './project-git.js';
import {isReaderPreviewPath, mountFileReader, readerKindFromPath, type FileReaderController} from './file-reader.js';
import {buildHunkRevertConfirm, renderHunkDiffRows, renderHunkNotice, type GitDiffWithHunks, type ReviewHunkAction} from './workspace-review-hunks.js';
import {editRelay, type RelayPreview} from './task-relay.js';
import {taskStatusLabel, BOARD_COLUMNS, classifyBoardColumn, isTaskNeedsMine, boardReasonText, buildSupersededSet, type BoardColumnId} from './task-recovery-model.js';

export type WorkspaceView = 'A' | 'B' | 'C';

export interface WorkspaceViewsOptions {
  navigate: (view: WorkspaceView) => void;
}

export interface WorkspaceViewsController {
  show(view: WorkspaceView, projectId: string | null): void;
  selectBoardFilter(filter: BoardFilter): void;
}

type Task = {
  id: string;
  project_id: string;
  prompt: string;
  status: string;
  runtime?: string;
  result?: string;
  queue_reason?: string | null;
  automatic_wait?: boolean;
  resumes_task_id?: string | null;
  employee_id?: string | null;
  employee_name?: string | null;
  conversation_id?: string | null;
  plan_id?: string | null;
  created_at?: string;
  updated_at?: string;
};

type Run = {
  id: string;
  task_id: string;
  runtime?: string;
  status: string;
  status_source?: string;
  pid?: number | null;
  exit_code?: number | null;
  stop_evidence?: string | null;
  started_at?: string;
  ended_at?: string | null;
  runtime_phase?: string | null;
  pending_interactions?: number;
};

type Approval = {
  id: string;
  task_id: string;
  action?: string;
  status: string;
  created_at?: string;
  resolved_at?: string | null;
};

type ProjectInfo = {id: string; name: string; path?: string};

type Snapshot = {
  projects?: ProjectInfo[];
  tasks?: Task[];
  runs?: Run[];
  approvals?: Approval[];
  sessionPolicies?: {project_id:string;subject:string;mode:string}[];
  employees?: {id: string; name: string; runtime?: string; enabled?: boolean | number}[];
  agentConnections?: Snapshot['employees'];
  runtimes?: {id: string; available?: boolean}[];
};

type PendingInteraction = {
  id: string;
  kind: string;
  permissionVersion: string;
  expiresAt: string;
  request: {
    questions?: {id?: string; question?: string}[];
    answerFormat?: string;
    [key: string]: unknown;
  };
};

type RecoveryState = {
  taskId: string;
  projectId: string;
  status: string;
  managedActive: boolean;
  processMayExist: boolean | null;
  definitelyExited: boolean;
  autoConcludable: boolean;
  stopAssessment: string;
  handoffStatus: string | null;
  conflicts: string[];
  canPlanRecover: boolean;
  canDirectRetry: boolean;
  supersedingTaskId: string | null;
  latestRun: {id: string; status: string; statusSource: string | null; pid: number | null; exitCode: number | null; stopEvidence: string | null; startedAt: string | null; endedAt: string | null} | null;
  pendingApprovals: {id: string; action?: string; status: string; created_at?: string}[];
  pendingInteractions: PendingInteraction[];
};

type TaskDetails = {
  task?: Task;
  coordinationSessionId?: string | null;
  runs?: Run[];
  approvals?: Approval[];
  events?: unknown[];
  team?: {runId: string; stepId: string; phase: string; passed: boolean; managed: boolean} | null;
};

type DeliveryInfo = {fingerprint: string | null; error: string | null};

type BoardFilter = 'all' | 'review' | 'mine' | 'done-archive';
type ReviewScope = 'staged' | 'unstaged' | 'untracked' | 'conflict';

type ReviewEntry = {
  key: string;
  path: string;
  scope: ReviewScope;
  status: string;
  origPath?: string;
};

type DiffRow = {kind: 'add' | 'del' | 'ctx' | 'meta' | 'hunk'; oldNo: string; newNo: string; sign: string; text: string};

const RUN_STATUS_LABELS: Record<string, string> = {
  running: '运行中',
  stopping: '停止中',
  completed: '已结束',
  succeeded: '成功',
  failed: '失败',
  cancelled: '已取消',
  exited: '已退出',
  unknown: '状态未知',
};
const ACTIVE_RUN_STATUSES = new Set(['running', 'stopping']);
const ACTIVE_RUN_PHASES = new Set(['executing', 'waiting_input', 'waiting_approval', 'closing', 'stopping']);
const GIT_SCOPE_LABELS: Record<ReviewScope, string> = {conflict: '冲突', staged: '已暂存', unstaged: '工作区更改', untracked: '未跟踪'};
const GIT_STATUS_TITLES: Record<string, string> = {M: '修改', A: '新增', D: '删除', R: '重命名', C: '复制', U: '冲突', '?': '未跟踪'};

const state = {
  view: 'A' as WorkspaceView,
  projectId: null as string | null,
  generation: 0,
  snapshot: null as Snapshot | null,
  snapshotAt: 0,
  snapshotLoading: false,
  // B 任务看板
  filter: 'all' as BoardFilter,
  selectedTaskId: null as string | null,
  recovery: null as RecoveryState | null,
  recoveryFor: '',
  recoveryLoading: false,
  recoveryNotice: '',
  retryDrafts: new Map<string, {employeeId: string; instruction: string}>(),
  conflictFocusPath: null as string | null,
  boardSig: '',
  details: null as TaskDetails | null,
  detailsFor: '',
  detailsLoading: false,
  detailsError: '',
  delivery: null as DeliveryInfo | null,
  deliveryFor: '',
  deliveryLoading: false,
  busyAction: '',
  actionError: '',
  // C 代码审查
  gitStatus: null as GitStatusPayload | null,
  gitFor: '',
  gitLoading: false,
  gitError: '',
  activeKey: '',
  diff: null as GitDiffWithHunks | null,
  diffKey: '',
  diffLoading: false,
  diffError: '',
  wrap: true,
  commitMessages: new Map<string, string>(),
  gitBusy: '',
  gitBanner: null as {kind: 'info' | 'error'; text: string} | null,
};

let boardEl: HTMLElement | null = null;
let reviewEl: HTMLElement | null = null;
let snapshotAbort: AbortController | null = null;
let detailsAbort: AbortController | null = null;
let gitAbort: AbortController | null = null;
let diffAbort: AbortController | null = null;
let gitToken = 0;
let diffToken = 0;
let fallbackTimer: number | undefined;

function icon(name: string): string {
  return `<svg class="icon" aria-hidden="true"><use href="#icon-${name}"/></svg>`;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isAbort(error: unknown): boolean {
  return error instanceof DOMException && error.name === 'AbortError';
}

function errorFromPayload(payload: unknown, status: number): string {
  const message = (payload as {error?: unknown} | null)?.error;
  return typeof message === 'string' && message.trim() ? message : `请求失败（HTTP ${status}）`;
}

async function readJson(response: Response): Promise<unknown> {
  try {
    return await response.json();
  } catch {
    return null;
  }
}

async function postJson<T>(url: string, body: unknown, stillCurrent?:()=>boolean): Promise<T> {
  const response = await launchFetch(url, {method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify(body)},stillCurrent);
  const payload = await readJson(response);
  if (!response.ok || !payload) throw new Error(errorFromPayload(payload, response.status));
  return payload as T;
}

function shortId(id: string): string {
  return id.length > 8 ? id.slice(0, 8) : id;
}

function formatTime(value?: string | null): string {
  if (!value) return '—';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function statusLabel(status: string): string {
  return taskStatusLabel(status);
}

function latestRunFor(taskId: string): Run | null {
  return runsForTask(taskId)[0] ?? null;
}

function supersededSet(): Set<string> {
  return buildSupersededSet(projectTasks());
}

function taskNeedsMine(task: Task, superseded = supersededSet()): boolean {
  return isTaskNeedsMine(task, latestRunFor(task.id), superseded);
}

function columnForTask(task: Task, superseded = supersededSet()): BoardColumnId | 'history' {
  return classifyBoardColumn(task, latestRunFor(task.id), superseded);
}

function isActiveRun(run: Run): boolean {
  return ACTIVE_RUN_STATUSES.has(run.status) || ACTIVE_RUN_PHASES.has(run.runtime_phase ?? '');
}

function projectInfo(): ProjectInfo | null {
  if (!state.projectId) return null;
  return state.snapshot?.projects?.find(project => project.id === state.projectId) ?? {id: state.projectId, name: state.projectId};
}

function retryDraftFor(task: Task): {employeeId: string; instruction: string} {
  const existing = state.retryDrafts.get(task.id);
  if (existing) return existing;
  const next = {employeeId: task.employee_id ?? '', instruction: ''};
  state.retryDrafts.set(task.id, next);
  return next;
}

function availableRetryEmployees(currentId: string): {id: string; name: string; runtime?: string}[] {
  const snapshot = state.snapshot;
  const candidates = snapshot?.agentConnections ?? snapshot?.employees ?? [];
  const list = candidates.filter(employee => {
    if (employee.enabled === false || employee.enabled === 0) return false;
    if (!snapshot?.runtimes || !employee.runtime) return true;
    return snapshot.runtimes.some(runtime => runtime.id === employee.runtime && runtime.available !== false);
  });
  if (currentId && !list.some(item => item.id === currentId)) {
    const current = candidates.find(employee => employee.id === currentId);
    list.unshift({id: currentId, name: current?.name ?? currentId, runtime: current?.runtime});
  }
  return list;
}

function canReviewTask(task: Task): boolean {
  const policies = state.snapshot?.sessionPolicies;
  return Boolean(policies && task.project_id === state.projectId && !policies.some(policy =>
    policy.project_id === task.project_id && policy.mode === 'read_only' &&
    (policy.subject === 'apix' || policy.subject === task.employee_id || policy.subject === `runtime:${task.runtime}`)));
}

function projectTasks(): Task[] {
  const project = state.projectId;
  const tasks = state.snapshot?.tasks;
  if (!project || !Array.isArray(tasks)) return [];
  return tasks.filter(task => task.project_id === project);
}

function runsForTask(taskId: string): Run[] {
  const runs = state.snapshot?.runs;
  return Array.isArray(runs) ? runs.filter(run => run.task_id === taskId) : [];
}

function approvalsForTask(taskId: string, details: TaskDetails | null): Approval[] {
  const source = state.snapshot?.approvals ?? details?.approvals ?? [];
  return source.filter(approval => approval.task_id === taskId);
}

function renderPreserving(container: HTMLElement, markup: string): void {
  const active = document.activeElement;
  const focusKey = active instanceof HTMLElement && container.contains(active) ? active.dataset.wvFocus : undefined;
  const scrolls = new Map<string, number>();
  for (const node of container.querySelectorAll<HTMLElement>('[data-wv-scroll]')) {
    if (node.dataset.wvScroll) scrolls.set(node.dataset.wvScroll, node.scrollTop);
  }
  container.innerHTML = markup;
  for (const node of container.querySelectorAll<HTMLElement>('[data-wv-scroll]')) {
    const saved = node.dataset.wvScroll ? scrolls.get(node.dataset.wvScroll) : undefined;
    if (saved !== undefined) node.scrollTop = saved;
  }
  if (focusKey) container.querySelector<HTMLElement>(`[data-wv-focus="${CSS.escape(focusKey)}"]`)?.focus({preventScroll: true});
}

function render(): void {
  if (!boardEl || !reviewEl) return;
  const root = boardEl.parentElement!;
  if (state.view === 'A') {
    root.hidden = true;
    return;
  }
  root.hidden = false;
  boardEl.hidden = state.view !== 'B';
  reviewEl.hidden = state.view !== 'C';
  if (state.view === 'B') renderBoard();
  else renderReview();
}

function abortAll(): void {
  snapshotAbort?.abort();
  detailsAbort?.abort();
  gitAbort?.abort();
  diffAbort?.abort();
  snapshotAbort = detailsAbort = gitAbort = diffAbort = null;
}

function resetProjectState(): void {
  state.snapshot = null;
  state.snapshotAt = 0;
  state.snapshotLoading = false;
  state.selectedTaskId = null;
  state.boardSig = '';
  state.details = null;
  state.detailsFor = '';
  state.detailsLoading = false;
  state.detailsError = '';
  state.delivery = null;
  state.deliveryFor = '';
  state.deliveryLoading = false;
  state.busyAction = '';
  state.actionError = '';
  state.recovery = null;
  state.recoveryFor = '';
  state.recoveryLoading = false;
  state.recoveryNotice = '';
  state.conflictFocusPath = null;
  state.gitStatus = null;
  state.gitFor = '';
  state.gitLoading = false;
  state.gitError = '';
  state.activeKey = '';
  state.diff = null;
  state.diffKey = '';
  state.diffLoading = false;
  state.diffError = '';
  state.gitBusy = '';
  state.gitBanner = null;
  gitToken++;
  diffToken++;
  reviewReader?.setTarget(null);
}

/* ============================== 快照 ============================== */

function projectMode(snapshot: Snapshot | null): string | undefined {
  return snapshot?.sessionPolicies?.find(p => p.project_id === state.projectId && p.subject === 'apix')?.mode;
}

function applySnapshot(data: Snapshot): void {
  const policyChanged = projectMode(state.snapshot) !== projectMode(data);
  const previous = projectTasks().find(t => t.id === state.selectedTaskId);
  state.snapshot = data;
  state.snapshotAt = Date.now();
  state.snapshotLoading = false;
  if (state.view === 'B' && state.projectId) {
    syncBoardSelection();
    if (previous && previous.id === state.selectedTaskId && previous.status !== projectTasks().find(t => t.id === previous.id)?.status) void loadDetails(previous.id);
    const sig = boardSignature();
    if (sig !== state.boardSig) {
      state.boardSig = sig;
      renderBoard();
    }
  } else if (state.view === 'C') {
    if (policyChanged) void loadGitStatus();
    updateReviewFoot();
  }
}

function visibleTasks(): Task[] {
  const superseded = supersededSet();
  const tasks = projectTasks();
  if (state.filter === 'done-archive') return tasks.filter(task => task.status === 'accepted' || columnForTask(task, superseded) === 'history');
  if (state.filter === 'review') return tasks.filter(task => columnForTask(task, superseded) === 'review');
  if (state.filter === 'mine') return tasks.filter(task => taskNeedsMine(task, superseded));
  return tasks.filter(task => columnForTask(task, superseded) !== 'history');
}

function syncBoardSelection(): void {
  const tasks = visibleTasks();
  if (!tasks.length) {
    state.selectedTaskId = null;
    return;
  }
  if (!state.selectedTaskId || !tasks.some(task => task.id === state.selectedTaskId)) {
    state.selectedTaskId = tasks[0]!.id;
    state.details = null;
    state.detailsFor = '';
    state.delivery = null;
    state.deliveryFor = '';
    state.actionError = '';
    void loadDetails(state.selectedTaskId);
  }
}

function boardSignature(): string {
  const projectId = state.projectId;
  const tasks = projectTasks();
  const ids = new Set(tasks.map(task => task.id));
  const snapshot = state.snapshot;
  return JSON.stringify({
    project: projectId,
    projectName: snapshot?.projects?.find(p => p.id === projectId)?.name ?? '',
    tasks: tasks.map(task => [task.id, task.status, task.automatic_wait, task.queue_reason, task.prompt, task.result, task.employee_name, task.runtime, task.updated_at]),
    runs: (snapshot?.runs ?? []).filter(run => ids.has(run.task_id)).map(run => [run.id, run.task_id, run.status, run.ended_at, run.runtime_phase, run.pending_interactions]),
    approvals: (snapshot?.approvals ?? []).filter(a => ids.has(a.task_id)).map(a => [a.id, a.task_id, a.status]),
    policies: snapshot?.sessionPolicies,
    filter: state.filter,
    selected: state.selectedTaskId,
    detailsLoading: state.detailsLoading,
    detailsError: state.detailsError,
    actionError: state.actionError,
    busyAction: state.busyAction,
    recovery: state.recovery ? [state.recovery.taskId, state.recovery.status, state.recovery.managedActive, state.recovery.processMayExist, state.recovery.stopAssessment, state.recovery.conflicts.length, state.recovery.pendingInteractions.map(item => item.id)] : null,
    recoveryLoading: state.recoveryLoading,
    recoveryNotice: state.recoveryNotice,
  });
}

async function fetchSnapshot(gen: number, silent = false): Promise<void> {
  if (gen !== state.generation) return;
  snapshotAbort?.abort();
  const controller = new AbortController();
  snapshotAbort = controller;
  state.snapshotLoading = true;
  if (!silent) renderBoard();
  try {
    const response = await fetch('/api/snapshot', {signal: controller.signal});
    const data = await readJson(response);
    if (!response.ok) throw new Error(errorFromPayload(data, response.status));
    if (controller.signal.aborted || gen !== state.generation || state.view !== 'B') return;
    applySnapshot((data ?? {}) as Snapshot);
    if (!silent) renderBoard();
  } catch (error) {
    if (isAbort(error) || gen !== state.generation || state.view !== 'B') return;
    state.snapshotLoading = false;
    if (!state.snapshot || !silent) {
      state.snapshot = null;
      state.actionError = `任务读取失败：${errorText(error)}`;
      renderBoard();
    }
  }
}

function syncFallbackTimer(): void {
  const need = state.view === 'B' && !!state.projectId;
  if (need && fallbackTimer === undefined) {
    fallbackTimer = window.setInterval(() => {
      if (state.view !== 'B' || !state.projectId) return;
      if (!state.snapshotLoading && Date.now() - state.snapshotAt > 5000) void fetchSnapshot(state.generation, true);
    }, 2000);
  } else if (!need && fallbackTimer !== undefined) {
    window.clearInterval(fallbackTimer);
    fallbackTimer = undefined;
  }
}

/* ============================== B 任务看板 ============================== */

function boardCardHtml(task: Task, selectedId: string | null): string {
  const runs = runsForTask(task.id);
  const activeRun = runs.find(isActiveRun);
  const pending = runs.reduce((sum, run) => sum + (Number(run.pending_interactions) || 0), 0);
  const hasConflict = Boolean(state.recovery?.taskId === task.id && (state.recovery.conflicts.length || state.recovery.handoffStatus === 'conflict'));
  const column = columnForTask(task);
  const reasonShort: Record<string, string> = {
    todo: '待执行',
    doing: task.status === 'stopping' ? '正在确认停止' : '运行执行中',
    waiting: task.automatic_wait ? '等待自动恢复' : task.queue_reason || '排队待调度',
    confirm: task.status === 'running' ? '等待你回答或批准' : task.status === 'unknown' ? '进程状态待核实' : statusLabel(task.status),
    review: '等待验收交付',
    done: '已验收归档',
  };
  const chips = [
    `<span class="wv-chip">${esc(task.employee_name || '未分配角色')}</span>`,
    task.runtime ? `<span class="wv-chip wv-mono">${esc(task.runtime)}</span>` : '',
    activeRun && task.status !== 'running' ? `<span class="wv-chip wv-chip-live">${esc(RUN_STATUS_LABELS[activeRun.status] ?? activeRun.status)}</span>` : '',
    pending > 0 ? `<span class="wv-chip wv-chip-warn">${pending} 项待回答</span>` : '',
    hasConflict ? '<span class="wv-chip wv-chip-warn">代码冲突</span>' : '',
    `<span class="wv-chip wv-chip-dim">${esc(formatTime(task.updated_at ?? task.created_at))}</span>`,
  ].join('');
  return `<button type="button" class="wv-card${task.id === selectedId ? ' is-active' : ''}" data-column="${esc(column)}" data-wv-action="select-task" data-task-id="${esc(task.id)}" data-wv-focus="task-${esc(task.id)}" aria-pressed="${task.id === selectedId}">
    <span class="wv-card-meta"><span>${esc(reasonShort[column as BoardColumnId] ?? statusLabel(task.status))}</span><span class="wv-grow"></span><span class="wv-state-dot" data-status="${esc(task.status)}"></span></span>
    <span class="wv-card-title">${esc(task.prompt || '（无任务描述）')}</span>
    <span class="wv-card-chips">${chips}</span>
  </button>`;
}

function techDetailsHtml(task: Task, run: Run | null, recovery: RecoveryState | null): string {
  const pidText = recovery?.latestRun?.pid ? String(recovery.latestRun.pid) : run?.pid ? String(run.pid) : '无记录';
  const processNote = recovery
    ? recovery.processMayExist === null ? '未记录 PID，无法做存活探测' : recovery.processMayExist ? 'PID 当前有进程响应（可能原进程存活或 PID 复用）' : 'PID 已不存在（ESRCH）'
    : '尚未探测';
  return `<details class="wv-tech-details" data-wv-tech>
    <summary>技术详情（运行标识 / 状态来源 / 进程证据）</summary>
    <dl class="wv-meta-grid wv-meta-compact">
      <div><dt>Task ID</dt><dd class="wv-mono">${esc(task.id)}</dd></div>
      <div><dt>Run ID</dt><dd class="wv-mono">${esc(run?.id ?? '—')}</dd></div>
      <div><dt>Task 状态</dt><dd class="wv-mono">${esc(task.status)}</dd></div>
      <div><dt>Run 状态 / 来源</dt><dd class="wv-mono">${esc(run ? run.status + ' / ' + (run.status_source ?? '—') : '—')}</dd></div>
      <div><dt>Runtime phase</dt><dd class="wv-mono">${esc(run?.runtime_phase ?? '—')}</dd></div>
      <div><dt>PID / 探测</dt><dd>${esc(pidText)} · ${esc(processNote)}</dd></div>
      <div><dt>Exit code</dt><dd class="wv-mono">${run && run.exit_code !== null && run.exit_code !== undefined ? String(run.exit_code) : '未记录'}</dd></div>
      <div><dt>Stop evidence</dt><dd class="wv-mono">${esc(run?.stop_evidence ?? '—')}</dd></div>
      <div><dt>Managed active</dt><dd class="wv-mono">${recovery ? String(recovery.managedActive) : '—'}</dd></div>
      <div><dt>交接 / 冲突</dt><dd class="wv-mono">${esc(recovery?.handoffStatus ?? '—')}${recovery?.conflicts.length ? ' · ' + esc(recovery.conflicts.length + ' 文件冲突') : ''}</dd></div>
      <div><dt>关联 ID</dt><dd class="wv-mono">${esc(task.plan_id ? 'plan:' + task.plan_id : task.conversation_id ? 'conv:' + task.conversation_id : '独立任务')}</dd></div>
    </dl>
  </details>`;
}

function questionTextOf(item: PendingInteraction): string {
  const qs = Array.isArray(item.request.questions) ? item.request.questions : [];
  if (qs.length) return qs.map(q => q.question ?? q.id ?? '').filter(Boolean).join('；');
  const text = item.request.question ?? item.request.text ?? item.request.title;
  return typeof text === 'string' && text.trim() ? text : item.kind === 'approval' ? 'Agent 请求执行一项需要授权的工具操作' : 'Agent 在等待你的回复';
}

function interactionsHtml(task: Task, recovery: RecoveryState | null, busy: string): string {
  const items = recovery?.taskId === task.id ? recovery.pendingInteractions : [];
  if (!items.length) return '';
  const rows = items.map(item => {
    if (item.kind === 'approval') {
      return `<div class="wv-action-card wv-interaction-card" data-interaction-card="${esc(item.id)}">
        <div class="wv-action-title">运行中操作审批</div>
        <p class="wv-note">${esc(questionTextOf(item))}</p>
        <div class="wv-btn-row">
          <button type="button" class="primary-button wv-btn-sm" data-wv-action="answer-interaction" data-run-id="${esc(recovery?.latestRun?.id ?? '')}" data-interaction-id="${esc(item.id)}" data-permission-version="${esc(item.permissionVersion)}" data-decision="approve" ${busy ? 'disabled' : ''}>批准本次操作</button>
          <button type="button" class="outline-button wv-btn-sm" data-wv-action="answer-interaction" data-run-id="${esc(recovery?.latestRun?.id ?? '')}" data-interaction-id="${esc(item.id)}" data-permission-version="${esc(item.permissionVersion)}" data-decision="deny" ${busy ? 'disabled' : ''}>拒绝本次操作</button>
        </div>
      </div>`;
    }
    const qs = Array.isArray(item.request.questions) && item.request.questions.length ? item.request.questions : [{question: questionTextOf(item)}];
    const format = item.request.answerFormat === 'claude' || item.request.answerFormat === 'cli' ? 'text' : 'codex';
    const inputs = qs.map((q, index) => {
      const key = String(q.id ?? q.question ?? ('q' + index));
      return `<label class="wv-q-label"><span>${esc(q.question ?? key)}</span><input type="text" maxlength="4000" data-q-key="${esc(key)}" placeholder="输入你的回答" ${busy ? 'disabled' : ''}></label>`;
    }).join('');
    return `<form class="wv-action-card wv-interaction-card" data-wv-interaction-form="1" data-run-id="${esc(recovery?.latestRun?.id ?? '')}" data-interaction-id="${esc(item.id)}" data-permission-version="${esc(item.permissionVersion)}" data-format="${format}">
      <div class="wv-action-title">Agent 正在等待回答</div>
      ${inputs}
      <div class="wv-btn-row"><button type="submit" class="primary-button wv-btn-sm" ${busy ? 'disabled' : ''}>${busy === 'interaction' ? '正在提交…' : '提交回答'}</button></div>
    </form>`;
  }).join('');
  return `<div class="wv-action-card wv-interaction-wrap"><div class="wv-action-title">就地回答与运行审批 <span class="wv-count">${items.length}</span></div>${rows}</div>`;
}

function conflictBlockHtml(task: Task, recovery: RecoveryState | null, busy: string): string {
  const conflicts = recovery?.taskId === task.id ? recovery.conflicts : [];
  const isConflict = conflicts.length > 0 || recovery?.handoffStatus === 'conflict' || (task.status === 'blocked' && Boolean(task.result && /冲突|conflict/i.test(task.result)));
  if (!isConflict) return '';
  const files = conflicts.length
    ? `<ul class="wv-conflict-list">${conflicts.slice(0, 6).map(path => `<li><code>${esc(path)}</code><button type="button" class="text-action wv-btn-sm" data-wv-action="locate-conflict" data-task-id="${esc(task.id)}" data-path="${esc(path)}">定位</button></li>`).join('')}</ul>`
    : '<p class="wv-note">当前交接记录存在代码合并冲突标记，前往代码审查可核对实际冲突文件。</p>';
  return `<div class="wv-action-card wv-conflict-card">
    <div class="wv-action-title">代码冲突处理</div>
    <p class="wv-note">发生冲突的文件需要先核对解决，之后才能验收或按当前工作区恢复重试。</p>
    ${files}
    <div class="wv-btn-row"><button type="button" class="outline-button wv-btn-sm" data-wv-action="locate-conflict" data-task-id="${esc(task.id)}" ${busy ? 'disabled' : ''}>冲突定位（打开代码审查）</button></div>
  </div>`;
}

function retryPanelHtml(task: Task, busy: string, label = '重试任务'): string {
  if (state.recovery?.taskId === task.id && state.recovery.supersedingTaskId) return '';
  if (task.status === 'unknown' || task.status === 'stopping') return '<p class="wv-note">先核实并结束原进程，再从已结束归档中选择换 Agent 接力。</p>';
  const draft = retryDraftFor(task);
  const employees = availableRetryEmployees(task.employee_id || '');
  const options = employees.map(employee => `<option value="${esc(employee.id)}" ${employee.id === draft.employeeId ? 'selected' : ''}>${employee.id === task.employee_id ? '原执行者 · ' : ''}${esc(employee.name)}${employee.runtime ? ' · ' + esc(employee.runtime) : ''} · ${employee.id.startsWith('runtime:') ? '运行时' : '员工 ' + esc(shortId(employee.id))}</option>`).join('');
  const selected = employees.find(employee => employee.id === draft.employeeId);
  const actionLabel = selected && selected.id !== task.employee_id ? '预览接力给 ' + selected.name : label;
  return `<div class="wv-retry-box">
    <label class="wv-q-label"><span>执行 Agent（保留原 Agent 重试，换人先预览接力）</span><select data-wv-retry-employee data-wv-focus="retry-emp-${esc(task.id)}" ${busy ? 'disabled' : ''}>${selected ? '' : '<option value="" selected disabled>请选择可用 Agent</option>'}${options}</select></label>
    <input type="text" class="wv-retry-input" data-wv-retry-instruction="${esc(task.id)}" maxlength="4000" placeholder="可选：补充重试要求、失败线索或修改意见…" value="${esc(draft.instruction)}" ${busy ? 'disabled' : ''}>
    <div class="wv-btn-row">
      <button type="button" class="primary-button wv-btn-sm" data-wv-action="recovery-retry" data-task-id="${esc(task.id)}" ${busy || !selected || !canReviewTask(task) ? 'disabled' : ''}>${busy === 'recovery-retry' ? '正在发起重试…' : busy === 'relay' ? '正在提交接力…' : esc(actionLabel)}</button>
    </div>
  </div>`;
}

function boardDockHtml(selected: Task | null): string {
  if (!selected) {
    const tasks = projectTasks();
    return `<section class="wv-dock" aria-label="任务详情"><div class="wv-dock-empty">${tasks.length
      ? '选择上方任务卡片，就地查看原因、技术证据并直接执行恢复、审批、验收或回答操作。'
      : '当前项目还没有任务。回到对话发起任务后，任务与运行状态会实时出现在看板上。'}</div></section>`;
  }
  const detailsKey = `${state.projectId}|${selected.id}`;
  const detailLoaded = state.detailsFor === detailsKey && !state.detailsLoading && !state.detailsError;
  const team = detailLoaded ? state.details?.team ?? null : null;
  const teamManaged = team !== null && team.phase !== 'stopped' && !(team.phase === 'awaiting_delivery' && team.passed);
  const teamManagedMessage = teamManaged && team ? (team.passed ? '团队整体尚未进入待交付，请在「自主开发」控制台查看与处理。' : '该团队子任务尚未通过交叉审查，请在「自主开发」控制台处理。') : '';
  const runs = runsForTask(selected.id);
  const approvals = approvalsForTask(selected.id, state.detailsFor === detailsKey ? state.details : null);
  const pendingApproval = approvals.find(approval => approval.status === 'pending') ?? null;
  const activeRun = runs.find(isActiveRun) ?? null;
  const latestRun = latestRunFor(selected.id);
  const recovery = state.recovery?.taskId === selected.id ? state.recovery : null;
  const deliveryReady = state.deliveryFor === detailsKey ? state.delivery : null;
  const busy = state.busyAction;
  const canWrite = canReviewTask(selected);
  const disabledBusy = Boolean(busy);

  const actionBlocks: string[] = [];
  const archived = columnForTask(selected) === 'history';
  if (!archived && pendingApproval && selected.status === 'awaiting_approval') {
    actionBlocks.push(`<div class="wv-action-card">
      <div class="wv-action-title">待审批 · 启动任务</div>
      <p class="wv-note">点击审查后还需确认，批准后按权限和依赖调度。拒绝会直接结束任务并归档。</p>
      <div class="wv-btn-row">
        <button type="button" class="primary-button wv-btn-sm" data-wv-action="approve-approval" data-approval-id="${esc(pendingApproval.id)}" data-wv-focus="approve-${esc(pendingApproval.id)}" ${disabledBusy || !canWrite ? 'disabled' : ''}>${busy === 'approve' ? '正在批准…' : '审查启动请求'}</button>
        <button type="button" class="outline-button wv-btn-sm" data-wv-action="reject-approval" data-approval-id="${esc(pendingApproval.id)}" data-wv-focus="reject-${esc(pendingApproval.id)}" ${disabledBusy ? 'disabled' : ''}>${busy === 'reject' ? '正在拒绝…' : '拒绝（退入历史）'}</button>
      </div>
    </div>`);
  }
  if (activeRun && (selected.status === 'running' || selected.status === 'stopping')) {
    actionBlocks.push(`<div class="wv-action-card">
      <div class="wv-action-title">正在运行 · ${esc(activeRun.runtime || selected.runtime || '运行时')}</div>
      <p class="wv-note">运行状态 ${esc(RUN_STATUS_LABELS[activeRun.status] ?? activeRun.status)}${activeRun.runtime_phase ? ` · ${esc(activeRun.runtime_phase)}` : ''}。停止会中断本服务管理的真实进程句柄，不按 PID 强杀。</p>
      <div class="wv-btn-row">
        <button type="button" class="danger-button wv-btn-sm" data-wv-action="stop-run" data-run-id="${esc(activeRun.id)}" data-wv-focus="stop-${esc(activeRun.id)}" ${disabledBusy || activeRun.status === 'stopping' ? 'disabled' : ''}>${busy === 'stop' ? '正在请求停止…' : '停止本轮运行'}</button>
      </div>
    </div>`);
  }
  actionBlocks.push(interactionsHtml(selected, recovery, busy));
  actionBlocks.push(conflictBlockHtml(selected, recovery, busy));

  if (selected.status === 'completed') {
    const needsFingerprint = Boolean(selected.plan_id);
    const fingerprint = deliveryReady?.fingerprint ?? null;
    const deliveryLoading = state.deliveryLoading || state.deliveryFor !== detailsKey;
    const deliveryError = deliveryReady?.error ?? null;
    const acceptDisabled = busy || !canWrite || !detailLoaded || (needsFingerprint && !fingerprint) || deliveryLoading || Boolean(deliveryError) || teamManaged;
    actionBlocks.push(`<div class="wv-action-card">
      <div class="wv-action-title">待验收</div>
      ${teamManaged
        ? `<p class="wv-note wv-note-danger">${esc(teamManagedMessage)}</p>`
        : detailLoaded
        ? deliveryError
          ? `<p class="wv-note wv-note-danger">交付检查未通过：${esc(deliveryError)}</p>`
          : needsFingerprint
            ? deliveryLoading
              ? `<p class="wv-note" role="status">正在核对交付指纹…</p>`
              : fingerprint
                ? `<p class="wv-note">交付指纹已核对，可通过验收并冻结交付。</p>`
                : `<p class="wv-note wv-note-danger">尚未取得交付指纹，暂时不能通过验收。</p>`
            : `<p class="wv-note">通过验收后任务标记为已验收。</p>`
        : `<p class="wv-note" role="status">正在读取任务详情与交付检查…</p>`}
      ${teamManaged && team ? `<div class="wv-btn-row"><button type="button" class="outline-button wv-btn-sm" data-wv-action="open-team-run" data-run-id="${esc(team.runId)}" data-project-id="${esc(selected.project_id)}">打开团队控制台</button></div>` : ''}
      <div class="wv-btn-row">
        <button type="button" class="primary-button wv-btn-sm" data-wv-action="review-accept" data-task-id="${esc(selected.id)}" data-wv-focus="accept-${esc(selected.id)}" ${acceptDisabled ? 'disabled' : ''}>${busy === 'accept' ? '正在验收…' : '通过验收'}</button>
        <button type="button" class="outline-button wv-btn-sm" data-wv-action="review-reject" data-task-id="${esc(selected.id)}" data-wv-focus="reject-task-${esc(selected.id)}" ${disabledBusy || !canWrite || !detailLoaded ? 'disabled' : ''}>${busy === 'reject-review' ? '正在提交…' : '需要修改'}</button>
        ${deliveryError && needsFingerprint ? `<button type="button" class="text-action wv-btn-sm" data-wv-action="retry-delivery" data-task-id="${esc(selected.id)}" data-wv-focus="retry-delivery">重试交付检查</button>` : ''}
      </div>
    </div>`);
  }

  if (selected.status === 'unknown' || selected.status === 'stopping') {
    const assessment = recovery?.taskId === selected.id ? recovery.stopAssessment : '正在读取原进程与运行句柄状态…';
    actionBlocks.push(`<div class="wv-action-card wv-recovery-card" data-wv-recovery-card="1">
      <div class="wv-action-title">异常恢复 · 核实并安全结束</div>
      <p class="wv-note" data-wv-stop-assessment>${esc(assessment)}</p>
      ${recovery?.autoConcludable ? '<p class="wv-note wv-ok-note">系统已探测到进程退出的硬证据，点「核实状态」可自动安全收尾；也可以直接确认停止。</p>' : ''}
      <div class="wv-btn-row">
        <button type="button" class="primary-button wv-btn-sm" data-wv-action="recovery-verify" data-task-id="${esc(selected.id)}" ${disabledBusy ? 'disabled' : ''}>${busy === 'recovery-verify' ? '正在核实…' : '核实状态'}</button>
        <button type="button" class="outline-button wv-btn-sm" data-wv-action="recovery-confirm-stopped" data-task-id="${esc(selected.id)}" data-run-id="${esc(recovery?.latestRun?.id ?? latestRun?.id ?? '')}" ${disabledBusy || recovery?.managedActive ? 'disabled' : ''}>确认已停止并解锁</button>
        ${recovery?.managedActive && latestRun ? `<button type="button" class="danger-button wv-btn-sm" data-wv-action="stop-run" data-run-id="${esc(latestRun.id)}" ${disabledBusy ? 'disabled' : ''}>先停止本轮进程</button>` : ''}
      </div>
      <div class="wv-subhead">重试或放弃（确认原进程已停止后执行）</div>
      ${retryPanelHtml(selected, busy, '重试原任务')}
      <div class="wv-btn-row">
        <button type="button" class="danger-button wv-btn-sm" data-wv-action="recovery-abandon" data-task-id="${esc(selected.id)}" ${disabledBusy ? 'disabled' : ''}>${busy === 'recovery-abandon' ? '正在处理…' : '放弃任务（退入历史）'}</button>
      </div>
    </div>`);
  } else if (!selected.automatic_wait && ['failed', 'needs_revision', 'blocked'].includes(selected.status)) {
    actionBlocks.push(`<div class="wv-action-card wv-recovery-card" data-wv-recovery-card="1">
      <div class="wv-action-title">就地恢复 · 重试 / 换 Agent / 放弃</div>
      <p class="wv-note">${selected.status === 'failed' ? '失败原因见左侧「最近结果」，重试前会重新检查工作区与恢复指纹。' : selected.status === 'needs_revision' ? '可填写修改意见后重试原任务，或在「执行 Agent」改选其他角色。' : '解除阻塞原因后可重试；不会自动重放旧的未投递指导消息。'}</p>
      ${retryPanelHtml(selected, busy, selected.status === 'needs_revision' ? '按修改意见重试' : '重试任务')}
      <div class="wv-btn-row">
        <button type="button" class="outline-button wv-btn-sm" data-wv-action="recovery-verify" data-task-id="${esc(selected.id)}" ${disabledBusy ? 'disabled' : ''}>核实当前状态</button>
        <button type="button" class="danger-button wv-btn-sm" data-wv-action="recovery-abandon" data-task-id="${esc(selected.id)}" ${disabledBusy ? 'disabled' : ''}>${busy === 'recovery-abandon' ? '正在处理…' : '放弃任务（退入历史）'}</button>
      </div>
    </div>`);
  } else if (['planned', 'queued'].includes(selected.status)) {
    actionBlocks.push(`<div class="wv-action-card">
      <div class="wv-action-title">待执行队列</div>
      <p class="wv-note">尚未真正启动外部进程，可直接取消并退入历史归档，不再进入调度队列。</p>
      <div class="wv-btn-row"><button type="button" class="outline-button wv-btn-sm" data-wv-action="recovery-abandon" data-task-id="${esc(selected.id)}" ${disabledBusy ? 'disabled' : ''}>取消任务（退入历史）</button></div>
    </div>`);
  } else if (selected.status === 'accepted') {
    actionBlocks.push('<p class="wv-note">任务已验收完成，归档在已结束列。需要重做可通过下方重新发起。</p>');
    actionBlocks.push(`<div class="wv-action-card">${retryPanelHtml(selected, busy, '重新发起')}</div>`);
  } else if (selected.status === 'cancelled' || selected.status === 'rejected' || Boolean(state.recovery?.supersedingTaskId)) {
    actionBlocks.push(`<div class="wv-action-card">
      <div class="wv-action-title">${selected.status === 'rejected' ? '已拒绝归档' : '已结束归档'}</div>
      <p class="wv-note">该记录已退入历史，不再出现在活动看板提醒中。会话发送已不再受此任务阻塞。</p>
      ${selected.status === 'cancelled' ? retryPanelHtml(selected, busy, '重新发起该任务') : ''}
    </div>`);
  }
  if (selected.status === 'awaiting_approval' && !pendingApproval) {
    actionBlocks.push('<p class="wv-note">等待批准记录同步；若长时间无变化，可点击右上角刷新。</p>');
  }

  const runRows = runs.length
    ? runs.slice(0, 8).map(run => `<li class="wv-run-row">
        <span class="wv-state-dot" data-status="${esc(run.status)}"></span>
        <span class="wv-run-main"><strong>${esc(RUN_STATUS_LABELS[run.status] ?? run.status)}</strong><small class="wv-mono">${esc(shortId(run.id))}${run.runtime ? ` · ${esc(run.runtime)}` : ''}${run.status_source ? ' · ' + esc(run.status_source) : ''}</small></span>
        <span class="wv-run-side">${esc(formatTime(run.started_at))}${Number(run.pending_interactions) > 0 ? ` · ${run.pending_interactions} 待处理` : ''}</span>
      </li>`).join('')
    : `<li class="wv-empty-line">还没有运行记录。</li>`;
  const approvalRows = approvals.length
    ? approvals.map(approval => `<li class="wv-run-row">
        <span class="wv-state-dot" data-status="${approval.status === 'pending' ? 'awaiting_approval' : approval.status === 'approved' ? 'accepted' : 'rejected'}"></span>
        <span class="wv-run-main"><strong>${esc(approval.action || '审批')}</strong><small class="wv-mono">${esc(shortId(approval.id))}</small></span>
        <span class="wv-run-side">${esc(approval.status === 'pending' ? '待处理' : approval.status === 'approved' ? '已批准' : approval.status === 'rejected' ? '已拒绝' : approval.status)}</span>
      </li>`).join('')
    : '';

  const baseReason = boardReasonText(selected, latestRun, supersededSet());
  const reason = team && baseReason === '运行已结束并产出交付结果，等待你核对交付与代码变更后通过验收或要求修改。' ? '团队子任务由「自主开发」控制台统一推进与验收；请以下方按钮与提示为准。' : baseReason;
  return `<section class="wv-dock" aria-label="当前任务">
    <div class="wv-dock-col">
      <div class="wv-dock-head">
        ${icon('spark')}
        <strong class="wv-ellipsis">${esc(selected.prompt || '任务详情')}</strong>
        <span class="wv-pill" data-status="${esc(selected.status)}">${esc(statusLabel(selected.status))}</span>
        <span class="wv-grow"></span>
        <button type="button" class="outline-button wv-btn-sm" data-wv-action="open-conversation" data-task-id="${esc(selected.id)}" data-wv-focus="open-chat" ${busy === 'open-chat' ? 'disabled' : ''}>${icon('chat')}${busy === 'open-chat' ? '正在定位…' : '回到对话'}</button>
      </div>
      <div class="wv-dock-body" data-wv-scroll="task-detail">
        ${state.actionError ? `<div class="wv-inline-error" role="alert"><span>${esc(state.actionError)}</span></div>` : ''}
        <div class="wv-reason-box" data-wv-reason><strong>为什么在这里</strong><p>${esc(reason)}</p></div>
        ${selected.resumes_task_id ? `<button type="button" class="outline-button wv-btn-sm" data-wv-action="relay-link" data-task-id="${esc(selected.resumes_task_id)}">回看来源任务</button>` : ''}
        ${recovery?.supersedingTaskId ? `<button type="button" class="outline-button wv-btn-sm" data-wv-action="relay-link" data-task-id="${esc(recovery.supersedingTaskId)}">查看接手任务</button>` : ''}
        ${selected.prompt.startsWith('跨 Agent 接力 ·') ? '<p class="wv-note">验收前请对照接力要求，核对下方运行记录、文件差异与测试结果。</p>' : ''}
        <p class="wv-task-prompt">${esc(selected.prompt || '（无任务描述）')}</p>
        ${selected.result?.trim() ? `<div class="wv-result"><div class="wv-subhead">最近结果与错误信息</div><pre>${esc(selected.result)}</pre></div>` : ''}
        <dl class="wv-meta-grid">
          <div><dt>负责角色</dt><dd>${esc(selected.employee_name || '未分配')}</dd></div>
          <div><dt>运行时</dt><dd class="wv-mono">${esc(selected.runtime || '—')}</dd></div>
          <div><dt>创建时间</dt><dd>${esc(formatTime(selected.created_at))}</dd></div>
          <div><dt>更新时间</dt><dd>${esc(formatTime(selected.updated_at))}</dd></div>
          <div><dt>类型</dt><dd>${selected.plan_id ? '协作计划任务' : team ? '团队子任务' : selected.conversation_id ? '外部直聊任务' : '独立任务'}</dd></div>
        </dl>
        ${techDetailsHtml(selected, latestRun, recovery)}
        ${state.detailsLoading ? `<p class="wv-note" role="status">正在读取任务详情…</p>` : ''}
        ${state.detailsError ? `<div class="wv-inline-error" role="alert"><span>任务详情读取失败：${esc(state.detailsError)}</span><button type="button" class="outline-button wv-btn-sm" data-wv-action="retry-details" data-wv-focus="retry-details">重试</button></div>` : ''}
      </div>
    </div>
    <div class="wv-dock-col">
      <div class="wv-dock-head">${icon('shield')}<strong>就地处理与操作</strong><span class="wv-grow"></span><span class="wv-dock-sub">审批 · 恢复 · 验收</span></div>
      <div class="wv-dock-body" data-wv-scroll="task-actions">
        ${!canWrite ? `<p class="wv-note wv-note-danger">当前项目处于只读状态，写操作会被服务端拒绝。</p>` : ''}
        ${state.recoveryNotice ? `<div class="wv-inline-note" role="status" data-wv-recovery-notice>${esc(state.recoveryNotice)}</div>` : ''}
        ${archived ? '已归档，仅供查阅。' : actionBlocks.filter(Boolean).join('') || `<p class="wv-note">当前状态没有需要在这里执行的操作。</p>`}
        <div class="wv-subhead">运行记录 <span class="wv-count">${runs.length}</span></div>
        <ul class="wv-run-list">${runRows}</ul>
        ${approvalRows ? `<div class="wv-subhead">审批记录 <span class="wv-count">${approvals.length}</span></div><ul class="wv-run-list">${approvalRows}</ul>` : ''}
      </div>
    </div>
  </section>`;
}

function selectBoardFilter(filter: BoardFilter): void {
  state.filter = filter;
  syncBoardSelection();
  renderBoard();
  boardEl?.querySelector<HTMLElement>('[data-wv-focus="filter-' + filter + '"]')?.focus();
}

function renderBoard(): void {
  if (!boardEl) return;
  const project = projectInfo();
  const tasks = projectTasks();
  const needsMineCount = tasks.filter(task => taskNeedsMine(task)).length;
  const selected = visibleTasks().find(task => task.id === state.selectedTaskId) ?? null;
  const filtered = visibleTasks();
  let body: string;
  if (!state.projectId) {
    body = `<div class="wv-board-empty">${emptyState('还没有选择项目', '在左侧选择或添加项目后，这里会显示该项目的真实任务、运行记录与可用操作。')}</div>`;
  } else if (state.actionError && !state.snapshot) {
    body = `<div class="wv-board-empty">${errorState('任务读取失败', state.actionError, '<button type="button" class="outline-button" data-wv-action="retry-snapshot" data-wv-focus="retry-snapshot">重试</button>')}</div>`;
  } else if (!state.snapshot) {
    body = `<div class="wv-board-empty" role="status">正在读取任务与运行记录…</div>`;
  } else if (state.filter === 'done-archive') {
    const accepted = filtered.filter(task => task.status === 'accepted');
    const historyItems = filtered.filter(task => task.status !== 'accepted');
    const groupHtml = (title: string, list: Task[], emptyText: string) => `<section class="wv-archive-group"><div class="wv-subhead">${esc(title)} <span class="wv-count">${list.length}</span></div><div class="wv-archive-grid">${list.length ? list.map(task => boardCardHtml(task, state.selectedTaskId)).join('') : `<p class="wv-note">${esc(emptyText)}</p>`}</div></section>`;
    body = `<div class="wv-board-scroll" data-wv-scroll="board"><div class="wv-archive-panel" data-wv-archive="1">
      <p class="wv-note">已结束归档包含已验收任务，以及退到历史的「已取消 / 已拒绝 / 已被重试接续」任务。它们不再出现在活动看板六列和待办提醒里。</p>
      ${groupHtml('已取消与已拒绝历史', historyItems, '暂无取消、拒绝或被接续的历史记录。')}
      ${groupHtml('已验收完成', accepted, '暂无已验收归档的任务。')}
    </div></div>${boardDockHtml(selected)}`;
  } else {
    const superseded = supersededSet();
    const columns = BOARD_COLUMNS.filter(column => state.filter !== 'review' || column.id === 'review').map(column => {
      const items = filtered.filter(task => classifyBoardColumn(task, latestRunFor(task.id), superseded) === column.id);
      const cards = items.length
        ? items.map(task => boardCardHtml(task, state.selectedTaskId)).join('')
        : '<p class="wv-col-empty">暂无任务</p>';
      return `<section class="wv-col" style="--wv-mark:var(${column.mark})" data-board-column="${column.id}" aria-label="${esc(column.name)}" title="${esc(column.hint)}">
        <header class="wv-col-head"><span class="wv-col-name">${esc(column.name)}</span><span class="wv-count">${items.length}</span></header>
        <div class="wv-col-cards">${cards}</div>
      </section>`;
    }).join('');
    body = `<div class="wv-board-scroll" data-wv-scroll="board"><div class="wv-board-grid wv-board-grid-six">${columns}</div></div>${boardDockHtml(selected)}`;
  }

  const filterButton = (id: BoardFilter, label: string) =>
    `<button type="button" class="${state.filter === id ? 'is-active' : ''}" aria-pressed="${state.filter === id}" data-wv-action="filter" data-filter="${id}" data-wv-focus="filter-${id}">${label}</button>`;

  renderPreserving(boardEl, `<div class="wv-board-view">
    <header class="wv-board-head">
      <div class="wv-board-heading"><h2>任务看板</h2><span class="wv-head-sub">${esc(project ? project.name : '未选择项目')}${state.projectId ? ` · ${tasks.length} 个任务` : ''}</span></div>
      <button type="button" class="wv-needs-pill${needsMineCount ? ' has-items' : ''}" data-wv-action="filter" data-filter="mine" data-wv-needs-count="${needsMineCount}" title="查看需要本人处理的任务">需我处理 <strong>${needsMineCount}</strong></button>
      <span class="wv-grow"></span>
      <div class="wv-seg" role="group" aria-label="看板筛选">
        ${filterButton('mine', '本人需处理')}${filterButton('review', '待验收')}${filterButton('all', '全部看板')}${filterButton('done-archive', '已结束归档')}
      </div>
      <button type="button" class="text-action wv-btn-sm" data-team-board="${esc(state.projectId)}">自主开发</button>
      <button type="button" class="outline-button wv-btn-sm" data-wv-action="refresh-board" data-wv-focus="refresh-board" ${state.snapshotLoading ? 'disabled' : ''}>${state.snapshotLoading ? '刷新中…' : '刷新'}</button>
      <button type="button" class="primary-button wv-btn-sm" data-wv-action="back-workbench" data-wv-focus="back-a">${icon('chat')}回到对话</button>
    </header>
    <div class="wv-board-body">${body}</div>
  </div>`);
  renderTeamBoard();
  state.boardSig = boardSignature();
}

async function loadDetails(taskId: string): Promise<void> {
  const project = state.projectId;
  if (!project) return;
  const gen = state.generation;
  const key = `${project}|${taskId}`;
  detailsAbort?.abort();
  const controller = new AbortController();
  detailsAbort = controller;
  if (state.recoveryFor !== taskId) {
    state.recovery = null;
    state.recoveryFor = taskId;
    state.recoveryNotice = '';
    state.recoveryLoading = true;
  }
  state.detailsFor = key;
  state.details = null;
  state.detailsLoading = true;
  state.detailsError = '';
  state.delivery = null;
  state.deliveryFor = '';
  state.deliveryLoading = false;
  state.actionError = '';
  renderBoard();
  try {
    const response = await fetch(`/api/tasks/${encodeURIComponent(taskId)}/details`, {signal: controller.signal});
    const data = await readJson(response);
    if (!response.ok) throw new Error(errorFromPayload(data, response.status));
    if (gen !== state.generation || state.projectId !== project || state.selectedTaskId !== taskId) return;
    state.details = (data ?? {}) as TaskDetails;
    state.detailsLoading = false;
    const task = projectTasks().find(item => item.id === taskId);
    void loadRecoveryState(taskId);
    renderBoard();
    if (task?.status === 'completed') void loadDelivery(taskId);
  } catch (error) {
    if (isAbort(error) || gen !== state.generation || state.projectId !== project || state.selectedTaskId !== taskId) return;
    state.detailsLoading = false;
    state.detailsError = errorText(error);
    renderBoard();
  }
}

async function loadDelivery(taskId: string): Promise<void> {
  const project = state.projectId;
  if (!project) return;
  const gen = state.generation;
  const key = `${project}|${taskId}`;
  state.deliveryFor = key;
  state.delivery = null;
  state.deliveryLoading = true;
  renderBoard();
  try {
    const response = await fetch(`/api/tasks/${encodeURIComponent(taskId)}/delivery`);
    const data = await readJson(response);
    if (!response.ok) throw new Error(errorFromPayload(data, response.status));
    if (gen !== state.generation || state.projectId !== project || state.selectedTaskId !== taskId || state.deliveryFor !== key) return;
    const payload = (data ?? {}) as {inspection?: {fingerprint?: string | null} | null; error?: string | null};
    state.delivery = {fingerprint: payload.inspection?.fingerprint ?? null, error: typeof payload.error === 'string' && payload.error ? payload.error : null};
    state.deliveryLoading = false;
    renderBoard();
  } catch (error) {
    if (isAbort(error) || gen !== state.generation || state.projectId !== project || state.selectedTaskId !== taskId || state.deliveryFor !== key) return;
    state.delivery = {fingerprint: null, error: errorText(error)};
    state.deliveryLoading = false;
    renderBoard();
  }
}

async function loadRecoveryState(taskId: string): Promise<void> {
  const project = state.projectId;
  const gen = state.generation;
  state.recoveryFor = taskId;
  state.recoveryLoading = true;
  try {
    const response = await fetch(`/api/tasks/${encodeURIComponent(taskId)}/recovery-state`, {signal: AbortSignal.timeout(10000)});
    const data = await readJson(response);
    if (gen !== state.generation || state.projectId !== project || state.recoveryFor !== taskId) return;
    state.recovery = response.ok && data ? data as RecoveryState : null;
  } catch {
    if (gen === state.generation && state.recoveryFor === taskId) state.recovery = null;
  } finally {
    if (gen === state.generation && state.recoveryFor === taskId) {
      state.recoveryLoading = false;
      renderBoard();
    }
  }
}

function notifyRecoveryChanged(): void {
  document.dispatchEvent(new CustomEvent('apix:decision-gates-changed'));
}

async function runRecoveryOp(key: string, taskId: string, action: string, payload: Record<string, unknown> = {}): Promise<Record<string, unknown> | null> {
  if (state.busyAction) return null;
  const gen = state.generation;
  state.busyAction = key;
  state.actionError = '';
  renderBoard();
  try {
    const result = await postJson<Record<string, unknown>>(`/api/tasks/${encodeURIComponent(taskId)}/recovery-action`, {action, ...payload});
    if (gen !== state.generation) return result;
    state.recoveryNotice = typeof result.message === 'string' ? result.message : '操作已完成';
    if (result.state) state.recovery = result.state as RecoveryState;
    toast(typeof result.message === 'string' && result.message ? result.message.slice(0, 90) : '操作已完成');
    state.busyAction = '';
    notifyRecoveryChanged();
    const followResult = state.selectedTaskId === taskId;
    const notice = state.recoveryNotice;
    await fetchSnapshot(gen, true);
    if (gen !== state.generation || !followResult) return result;
    if ((action === 'relay' || action === 'retry') && typeof result.taskId === 'string' && result.taskId !== taskId) {
      document.dispatchEvent(new CustomEvent('apix:board-select-task', {detail: {taskId: result.taskId}}));
      state.recoveryNotice = notice;
      renderBoard();
    } else if (state.selectedTaskId === taskId) await loadDetails(taskId);
    else renderBoard();
    return result;
  } catch (error) {
    if (gen !== state.generation) return null;
    state.busyAction = '';
    state.actionError = errorText(error);
    toast(state.actionError);
    renderBoard();
    return null;
  }
}

async function answerRuntimeInteraction(runId: string, interactionId: string, permissionVersion: string, answer: Record<string, unknown>, taskId: string): Promise<void> {
  if (state.busyAction || !runId || !interactionId || !taskId) return;
  const gen = state.generation;
  state.busyAction = 'interaction';
  state.actionError = '';
  renderBoard();
  try {
    await postJson(`/api/runs/${encodeURIComponent(runId)}/interactions/${encodeURIComponent(interactionId)}/answer`, {
      requestId: crypto.randomUUID(),
      answer,
      expectedPermissionVersion: permissionVersion,
    });
    if (gen !== state.generation) return;
    state.busyAction = '';
    state.recoveryNotice = '回答已提交，运行将继续处理。';
    toast('已提交回答');
    notifyRecoveryChanged();
    await fetchSnapshot(gen, true);
    if (gen === state.generation && state.selectedTaskId === taskId) await loadDetails(taskId);
  } catch (error) {
    if (gen !== state.generation) return;
    state.busyAction = '';
    state.actionError = errorText(error);
    toast(state.actionError);
    renderBoard();
  }
}

function submitInteractionAnswer(form: HTMLFormElement): void {
  const runId = form.dataset.runId ?? '';
  const interactionId = form.dataset.interactionId ?? '';
  const permissionVersion = form.dataset.permissionVersion ?? '';
  const answers: Record<string, unknown> = {};
  let missing = false;
  for (const input of form.querySelectorAll<HTMLInputElement>('input[data-q-key]')) {
    const value = input.value.trim();
    if (!value) missing = true;
    answers[input.dataset.qKey ?? ''] = form.dataset.format === 'text' ? value : {answers: [value]};
  }
  if (missing) { toast('请填写每一项问题的回答后再提交'); return; }
  void answerRuntimeInteraction(runId, interactionId, permissionVersion, {answers}, state.selectedTaskId ?? '');
}

function locateConflictFiles(path?: string): void {
  state.conflictFocusPath = path ?? null;
  navigate('C');
  if (!state.gitLoading) void loadGitStatus(state.generation);
}

function openConversation(task: Task): void {
  const goal = state.details?.coordinationSessionId;
  navigate('A');
  if (task.conversation_id) document.dispatchEvent(new CustomEvent('apix:open-task', {detail: task.id}));
  else if (goal) document.dispatchEvent(new CustomEvent('apix:open-goal', {detail: goal}));
}

async function runTaskAction(key: string, work: () => Promise<void>, successMessage: string): Promise<void> {
  if (state.busyAction) return;
  const gen = state.generation;
  const project = state.projectId;
  const taskId = state.selectedTaskId;
  state.busyAction = key;
  state.actionError = '';
  renderBoard();
  try {
    await work();
    if (gen !== state.generation || state.projectId !== project) return;
    toast(successMessage);
    state.busyAction = '';
    await fetchSnapshot(gen, true);
    if (gen === state.generation && state.projectId === project && state.selectedTaskId === taskId && taskId) {
      await loadDetails(taskId);
    } else {
      renderBoard();
    }
  } catch (error) {
    if (gen !== state.generation || state.projectId !== project) return;
    state.busyAction = '';
    state.actionError = errorText(error);
    toast(state.actionError);
    renderBoard();
  }
}

/* ============================== C 代码审查 ============================== */

function reviewEntries(status: GitStatusPayload | null): ReviewEntry[] {
  if (!status || !status.isRepo) return [];
  const entries: ReviewEntry[] = [];
  const add = (list: GitFileEntry[] | undefined, scope: ReviewScope) => {
    for (const file of list ?? []) {
      entries.push({key: `${scope}|${file.path}`, path: file.path, scope, status: file.status, origPath: file.origPath});
    }
  };
  add(status.conflicts, 'conflict');
  add(status.staged, 'staged');
  add(status.changes, 'unstaged');
  add(status.untracked, 'untracked');
  return entries;
}

function currentGitMessage(): string {
  if (!state.projectId) return '';
  const stored = draftStore.get('git-commit', state.projectId, 'default');
  if (stored !== (state.commitMessages.get(state.projectId) ?? '')) {
    state.commitMessages.set(state.projectId, stored);
  }
  return stored;
}

function commitDisabled(status: GitStatusPayload | null): boolean {
  if (!status || !status.isRepo) return true;
  const staged = (status.staged ?? []).length;
  const conflicts = (status.conflicts ?? []).length;
  return state.gitLoading || !status.stateToken || Boolean(status.merging) || Boolean(state.gitBusy) || !status.canWrite || Boolean(status.truncated) || conflicts > 0 || staged === 0 || !currentGitMessage().trim();
}

function updateReviewFoot(): void {
  if (!reviewEl || state.view !== 'C') return;
  const foot = reviewEl.querySelector<HTMLElement>('#wv-c-foot');
  if (foot) foot.textContent = reviewFootText();
}

function reviewFootText(): string {
  const tasks = projectTasks();
  const latest = tasks[0];
  if (!latest) return '当前项目暂无任务';
  const prompt = latest.prompt.length > 42 ? `${latest.prompt.slice(0, 42)}…` : latest.prompt;
  return `最近任务：${prompt} · ${statusLabel(latest.status)}`;
}

function reviewFilteredPaths(): {staged: string[]; unstaged: string[]; unstage: string[]} {
  const status = state.gitStatus;
  const staged = (status?.staged ?? []).map(file => file.path);
  const unstaged = [...(status?.changes ?? []), ...(status?.untracked ?? [])].map(file => file.path);
  const unstage = (status?.staged ?? []).flatMap(file => (file.origPath && file.origPath !== file.path ? [file.path, file.origPath] : [file.path]));
  return {staged, unstaged, unstage};
}

function parseDiffRows(diff: string): DiffRow[] {
  const rows: DiffRow[] = [];
  const lines = diff.split(/\r?\n/);
  if (lines.at(-1) === '') lines.pop();
  let oldNo = 0;
  let newNo = 0;
  let inHunk = false;
  for (const raw of lines) {
    if (raw.startsWith('diff --git ') || (!inHunk && ( raw.startsWith('index ') || raw.startsWith('--- ') || raw.startsWith('+++ ') || raw.startsWith('new file') || raw.startsWith('deleted file') || raw.startsWith('similarity index') || raw.startsWith('rename from') || raw.startsWith('rename to') || raw.startsWith('old mode') || raw.startsWith('new mode')))) {
      inHunk = false;
      rows.push({kind: 'meta', oldNo: '', newNo: '', sign: '', text: raw});
      continue;
    }
    if (raw.startsWith('@@')) {
      const match = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(raw);
      if (match) {
        oldNo = Number(match[1]);
        newNo = Number(match[2]);
      }
      inHunk = Boolean(match);
      rows.push({kind: 'hunk', oldNo: '', newNo: '', sign: '', text: raw});
      continue;
    }
    if (!inHunk) {
      rows.push({kind: 'meta', oldNo: '', newNo: '', sign: '', text: raw});
      continue;
    }
    if (raw.startsWith('+')) {
      rows.push({kind: 'add', oldNo: '', newNo: String(newNo++), sign: '+', text: raw.slice(1)});
      continue;
    }
    if (raw.startsWith('-')) {
      rows.push({kind: 'del', oldNo: String(oldNo++), newNo: '', sign: '−', text: raw.slice(1)});
      continue;
    }
    if (raw.startsWith('\\')) {
      rows.push({kind: 'meta', oldNo: '', newNo: '', sign: '', text: raw});
      continue;
    }
    const text = raw.startsWith(' ') ? raw.slice(1) : raw;
    rows.push({kind: 'ctx', oldNo: String(oldNo++), newNo: String(newNo++), sign: ' ', text});
  }
  return rows;
}

function diffStats(rows: DiffRow[]): {add: number; del: number} {
  let add = 0;
  let del = 0;
  for (const row of rows) {
    if (row.kind === 'add') add++;
    else if (row.kind === 'del') del++;
  }
  return {add, del};
}

function queueItemHtml(entry: ReviewEntry, activeKey: string, busy: boolean, writable: boolean): string {
  const statusChar = entry.status === '?' || entry.status === '??' ? '?' : entry.status.charAt(0).toUpperCase();
  let actionButton = '';
  if (entry.scope === 'staged') {
    actionButton = `<button type="button" class="wv-q-act" data-wv-action="unstage-entry" data-key="${esc(entry.key)}" data-wv-focus="unstage-${esc(entry.key)}" title="取消暂存此文件" ${busy || !writable ? 'disabled' : ''}>取消暂存</button>`;
  } else if (entry.scope === 'unstaged' || entry.scope === 'untracked') {
    actionButton = `<button type="button" class="wv-q-act" data-wv-action="stage-entry" data-key="${esc(entry.key)}" data-wv-focus="stage-${esc(entry.key)}" title="暂存此文件" ${busy || !writable ? 'disabled' : ''}>暂存</button>`;
  }
  return `<div class="wv-q-item${entry.key === activeKey ? ' is-active' : ''}">
    <button type="button" class="wv-q-main" data-wv-action="select-file" data-key="${esc(entry.key)}" data-wv-focus="file-${esc(entry.key)}" aria-pressed="${entry.key === activeKey}">
      <span class="wv-status-badge" data-status="${esc(statusChar)}" title="${esc(GIT_STATUS_TITLES[statusChar] ?? entry.status)}">${esc(statusChar)}</span>
      <span class="wv-q-path" title="${esc(entry.path)}">${esc(entry.path)}</span>
    </button>
    ${actionButton}
  </div>`;
}

function queueHtml(status: GitStatusPayload | null, entries: ReviewEntry[]): string {
  if (!status) return `<p class="wv-note" role="status">正在读取 Git 状态…</p>`;
  if (!status.isRepo) return '';
  if (!entries.length) return `<p class="wv-note">工作区干净，没有待审查变更。</p>`;
  const busy = state.gitLoading || Boolean(state.gitBusy);
  const writable = Boolean(status.canWrite) && !status.truncated;
  const groups: {label: string; scope: ReviewScope; list: GitFileEntry[] | undefined}[] = [
    {label: '冲突', scope: 'conflict', list: status.conflicts},
    {label: '已暂存', scope: 'staged', list: status.staged},
    {label: '工作区更改', scope: 'unstaged', list: status.changes},
    {label: '未跟踪', scope: 'untracked', list: status.untracked},
  ];
  return groups.map(group => {
    const list = (group.list ?? []).filter(file => entries.some(entry => entry.key === `${group.scope}|${file.path}`));
    if (!list.length) return '';
    const items = list.map(file => {
      const entry = entries.find(item => item.key === `${group.scope}|${file.path}`)!;
      return queueItemHtml(entry, state.activeKey, busy, writable);
    }).join('');
    return `<div class="wv-q-group"><div class="wv-q-head"><span>${esc(group.label)}</span><span class="wv-count">${list.length}</span></div>${items}</div>`;
  }).join('');
}

function useReviewReader(entry: ReviewEntry | null): boolean {
  if (!entry) return false;
  if (isReaderPreviewPath(entry.path)) return true;
  const diff = state.diff;
  return Boolean(diff && diff.path === entry.path && diff.scope === entry.scope && diff.binary);
}

function reviewDiffBodyHtml(entry: ReviewEntry, diff: GitDiffWithHunks | null): string {
  if (!diff) return `<div class="wv-c-empty" role="status">${state.diffError ? errorState('差异读取失败', state.diffError, '<button type="button" class="outline-button" data-wv-action="retry-diff" data-wv-focus="retry-diff">重试</button>') : '正在读取差异…'}</div>`;
  if (diff.binary) return `<div class="wv-c-empty">二进制文件没有文本差异，请切换到「预览」查看内容。<br><span class="wv-mono">${esc(entry.path)}</span></div>`;
  const rows = parseDiffRows(diff.diff);
  const busy = state.gitLoading || Boolean(state.gitBusy);
  const canWrite = Boolean(state.gitStatus?.canWrite) && !state.gitStatus?.truncated;
  const renderedRows = renderHunkDiffRows(rows, {scope: entry.scope, hunkInfo: diff.hunkInfo, canWrite, busy});
  return `${renderHunkNotice(diff)}
    <div class="wv-diff-scroll">
      ${rows.length ? `<div class="wv-diff-code${state.wrap ? ' wv-wrap' : ''}">${renderedRows}</div>` : '<p class="wv-note wv-diff-none">没有可显示的文本差异。</p>'}
    </div>`;
}

function reviewDiffHtml(entry: ReviewEntry | null): string {
  if (!entry) {
    if (!state.gitStatus) {
      return `<div class="wv-c-empty">${state.gitError
        ? errorState('Git 状态读取失败', state.gitError, '<button type="button" class="outline-button" data-wv-action="retry-git" data-wv-focus="retry-git">重试</button>')
        : '<p role="status">正在读取 Git 状态…</p>'}</div>`;
    }
    return `<div class="wv-c-empty">${emptyState('没有待审查的变更', '修改文件或暂存变更后，真实 diff 会带着行号出现在这里。')}</div>`;
  }
  if (useReviewReader(entry)) {
    const diff = state.diff && state.diff.path === entry.path && state.diff.scope === entry.scope ? state.diff : null;
    const stats = diff ? diffStats(parseDiffRows(diff.diff)) : {add: 0, del: 0};
    const statusChar = entry.status === '?' || entry.status === '??' ? '?' : entry.status.charAt(0).toUpperCase();
    return `<div class="wv-diff-head">
        <span class="wv-status-badge" data-status="${esc(statusChar)}">${esc(statusChar)}</span>
        <span class="wv-diff-path wv-mono">${esc(entry.path)}</span>
        <span class="wv-tag">${esc(GIT_SCOPE_LABELS[entry.scope])}</span>
        ${entry.origPath && entry.origPath !== entry.path ? `<span class="wv-tag wv-mono">← ${esc(entry.origPath)}</span>` : ''}
        <span class="wv-grow"></span>
        ${diff ? `<span class="wv-diff-stat"><i class="is-add">+${stats.add}</i><i class="is-del">−${stats.del}</i></span>` : ''}
      </div>
      <div class="wv-reader-slot" data-wv-reader-slot></div>`;
  }
  if (state.diffLoading) return `<div class="wv-c-empty" role="status">正在读取差异…</div>`;
  if (state.diffError) return `<div class="wv-c-empty">${errorState('差异读取失败', state.diffError, '<button type="button" class="outline-button" data-wv-action="retry-diff" data-wv-focus="retry-diff">重试</button>')}</div>`;
  const diff = state.diff;
  if (!diff || diff.path !== entry.path || diff.scope !== entry.scope) return `<div class="wv-c-empty" role="status">正在读取差异…</div>`;
  const rows = parseDiffRows(diff.diff);
  const stats = diffStats(rows);
  const statusChar = entry.status === '?' || entry.status === '??' ? '?' : entry.status.charAt(0).toUpperCase();
  return `<div class="wv-diff-head">
      <span class="wv-status-badge" data-status="${esc(statusChar)}">${esc(statusChar)}</span>
      <span class="wv-diff-path wv-mono">${esc(entry.path)}</span>
      <span class="wv-tag">${esc(GIT_SCOPE_LABELS[entry.scope])}</span>
      ${entry.origPath && entry.origPath !== entry.path ? `<span class="wv-tag wv-mono">← ${esc(entry.origPath)}</span>` : ''}
      <span class="wv-grow"></span>
      <span class="wv-diff-stat"><i class="is-add">+${stats.add}</i><i class="is-del">−${stats.del}</i></span>
      ${diff.truncated ? '<span class="wv-tag wv-tag-warn">差异过长，已截断</span>' : ''}
    </div>
    ${reviewDiffBodyHtml(entry, diff)}`;
}

function reviewShellHtml(entry: ReviewEntry | null, entries: ReviewEntry[]): string {
  const project = projectInfo();
  const status = state.gitStatus;
  const branch = status?.isRepo
    ? status.branch
      ? status.branch
      : status.detached
        ? '分离 HEAD'
        : status.unborn
          ? '尚无提交'
          : '—'
    : state.gitLoading ? '正在读取分支…' : '—';
  const stagedCount = (status?.staged ?? []).length;
  const unstagedCount = (status?.changes ?? []).length + (status?.untracked ?? []).length;
  const conflictsCount = (status?.conflicts ?? []).length;
  const busy = state.gitLoading || Boolean(state.gitBusy);
  const canWrite = Boolean(status?.canWrite);
  const writable = canWrite && !status?.truncated && conflictsCount === 0 && !busy;
  const commitBlocked = commitDisabled(status);

  let note: string;
  if (!status) note = '';
  else if (!status.isRepo) note = '当前项目不是 Git 仓库。';
  else if (!canWrite) {
    const mode = projectMode(state.snapshot);
    const reason = mode === 'ask_approval' ? '当前项目为逐次确认模式' : mode === 'read_only' ? '当前项目为只读模式' : '当前 Git 不可写';
    note = `${reason}，无法暂存与提交。`;
  }
  else if (conflictsCount > 0) note = `存在 ${conflictsCount} 个未解决的合并冲突，请先在源代码管理中解决后再提交。`;
  else if (stagedCount + unstagedCount === 0) note = '暂存与提交在变更出现后可用。';
  else note = `已暂存 ${stagedCount} 个文件，${unstagedCount} 个未暂存${status.truncated ? '（变更列表已截断）' : ''}。`;

  const tabs = entries.length
    ? entries.map(item => `<button type="button" class="wv-c-file-tab${item.key === state.activeKey ? ' is-active' : ''}" data-wv-action="select-file" data-key="${esc(item.key)}" data-wv-focus="tab-${esc(item.key)}" role="tab" aria-selected="${item.key === state.activeKey}" title="${esc(item.path)}"><span class="wv-tab-name">${esc(item.path)}</span><span class="wv-tab-scope">${esc(GIT_SCOPE_LABELS[item.scope])}</span></button>`).join('')
    : `<span class="wv-c-tabs-empty">${esc(project ? project.name : '')}</span>`;

  let strip = '';
  if (state.gitBanner) {
    strip = `<div class="wv-c-strip" role="${state.gitBanner.kind === 'error' ? 'alert' : 'status'}"><span class="wv-banner wv-banner-${state.gitBanner.kind}">${esc(state.gitBanner.text)}</span></div>`;
  } else if (status?.isRepo) {
    strip = `<div class="wv-c-strip"><span class="wv-strip-text">${status.conflicts?.length ? `分支 ${esc(branch)} · 冲突 ${status.conflicts.length}` : `分支 ${esc(branch)} · 变更 ${entries.length} 项`}${state.gitBusy ? ' · 正在处理…' : ''}</span></div>`;
  }

  const actions = status?.isRepo
    ? `<div class="wv-c-actions">
        <span class="wv-c-actions-note">${esc(note)}</span>
        <button type="button" class="outline-button wv-btn-sm" data-wv-action="stage-all" data-wv-focus="stage-all" ${!writable || unstagedCount === 0 ? 'disabled' : ''}>全部暂存</button>
        <button type="button" class="outline-button wv-btn-sm" data-wv-action="unstage-all" data-wv-focus="unstage-all" ${!writable || stagedCount === 0 ? 'disabled' : ''}>取消暂存</button>
        <button type="button" class="outline-button wv-btn-sm" data-wv-action="suggest-message" data-wv-focus="suggest-message" ${!canWrite || busy || stagedCount === 0 ? 'disabled' : ''}>${state.gitBusy === 'suggest' ? '正在生成…' : '生成提交建议'}</button>
      </div>`
    : '';

  const commitPanel = status?.isRepo
    ? `<form class="wv-c-commit" id="wv-commit-form">
        <label class="wv-c-commit-label" for="wv-commit-message">提交说明</label>
        <textarea id="wv-commit-message" data-wv-focus="commit-message" rows="2" maxlength="2000" spellcheck="false" placeholder="填写中文提交说明，或先点「生成提交建议」再编辑…" aria-label="提交说明">${esc(currentGitMessage())}</textarea>
        <button type="submit" class="primary-button wv-btn-sm" id="wv-commit-submit" ${commitBlocked ? 'disabled' : ''}>${state.gitBusy === 'commit' ? '正在提交…' : '提交已暂存更改'}</button>
      </form>`
    : '';

  return `<div class="wv-c-shell">
    <aside class="wv-c-side" aria-label="审查队列">
      <div class="wv-c-side-head">
        <div class="wv-c-side-title">${icon('shield')}<span>代码审查</span><span class="wv-grow"></span>
          <button type="button" class="outline-button wv-btn-sm" data-wv-action="back-workbench" data-wv-focus="back-a">返回工作台</button>
        </div>
        <div class="wv-c-side-sub">${esc(project ? project.name : '未选择项目')}</div>
        <div class="wv-c-branch-line">
          <span class="wv-branch-pill">${icon('git-branch')}<span class="wv-ellipsis">${esc(branch)}</span></span>
          <button type="button" class="outline-button wv-btn-sm" data-wv-action="refresh-git" data-wv-focus="refresh-git" ${state.gitLoading || busy ? 'disabled' : ''}>${state.gitLoading ? '刷新中…' : '刷新'}</button>
        </div>
      </div>
      <div class="wv-c-queue" data-wv-scroll="queue">${queueHtml(status, entries)}</div>
      <div class="wv-c-side-foot" id="wv-c-foot">${esc(reviewFootText())}</div>
    </aside>
    <main class="wv-c-main">
      <div class="wv-c-tabs" role="tablist" aria-label="变更文件">
        ${tabs}
        <span class="wv-grow"></span>
        <button type="button" class="outline-button wv-btn-sm" data-wv-action="toggle-wrap" data-wv-focus="toggle-wrap" aria-pressed="${state.wrap}" title="切换 diff 折行">${icon('file')}${state.wrap ? '折行' : '不折行'}</button>
      </div>
      <div class="wv-c-diff${useReviewReader(entry) ? ' has-file-reader' : ''}">${reviewDiffHtml(entry)}</div>
      ${strip}
      ${actions}
      ${commitPanel}
    </main>
  </div>`;
}

function clearReviewReader(): void {
  reviewReader?.setTarget(null);
  reviewReaderWrap?.remove();
  reviewEl?.querySelectorAll('.wv-c-diff.has-file-reader').forEach(el => el.classList.remove('has-file-reader'));
}

function syncReviewReader(entry: ReviewEntry | null): void {
  if (!entry || !reviewReader || !reviewReaderWrap) {
    clearReviewReader();
    return;
  }
  const slot = reviewEl?.querySelector<HTMLElement>('[data-wv-reader-slot]');
  if (!slot) {
    clearReviewReader();
    return;
  }
  if (reviewReaderWrap.parentElement !== slot) slot.append(reviewReaderWrap);
  const projectId = state.projectId ?? '';
  const diff = state.diff && state.diff.path === entry.path && state.diff.scope === entry.scope ? state.diff : null;
  const diffCacheKey = `${entry.key}|${state.diffLoading}|${diff?.diff.length ?? -1}|${diff?.binary ? 1 : 0}|${diff?.truncated ? 1 : 0}|${state.diffError}`;
  reviewReader.setTarget({
    source: {type: 'git', projectId, path: entry.path, scope: entry.scope},
    showDiff: true,
    defaultMode: readerKindFromPath(entry.path) === 'markdown' ? 'diff' : 'preview',
    cacheKey: `${state.gitStatus?.stateToken ?? ''}|${diffCacheKey}`,
    renderDiff(container) {
      if (container.dataset.diffCacheKey === diffCacheKey && container.childElementCount > 0) return;
      container.innerHTML = reviewDiffBodyHtml(entry, diff);
      container.dataset.diffCacheKey = diffCacheKey;
    },
  });
}

function renderReview(): void {
  if (!reviewEl) return;
  if (!state.projectId) {
    clearReviewReader();
    renderPreserving(reviewEl, `<div class="wv-review-empty"><button type="button" class="outline-button" data-wv-action="back-workbench">返回工作台</button>${emptyState('还没有选择项目', '在左侧选择或添加项目后，这里会显示该项目的 Git 差异、暂存与提交。')}</div>`);
    return;
  }
  const status = state.gitStatus;
  const entries = reviewEntries(status);
  if (status && !status.isRepo) {
    clearReviewReader();
    const reason = status.reason === 'parent_repo'
      ? emptyState('项目位于上级 Git 仓库内', `当前目录没有独立的 .git${status.error ? `（${status.error}）` : ''}。请直接选择仓库根目录，或在终端中初始化后再试。`, '<button type="button" class="outline-button" data-wv-action="back-workbench" data-wv-focus="back-a">返回工作台</button>')
      : errorState('当前项目不是 Git 仓库', status.error || '如需审查 Git 变更，请在终端中初始化仓库或切换到仓库根目录；ApiX 不会自动初始化仓库。', '<div class="wv-btn-row"><button type="button" class="outline-button" data-wv-action="back-workbench" data-wv-focus="back-a">返回主对话</button><button type="button" class="outline-button" data-wv-action="switch-project">切换项目</button><button type="button" class="outline-button" data-wv-action="refresh-git" data-wv-focus="retry-git">重试</button></div>');
    renderPreserving(reviewEl, `<div class="wv-review-empty"><div class="wv-review-empty-head"><span class="wv-c-side-title">${icon('shield')}代码审查</span><span class="wv-grow"></span><button type="button" class="outline-button wv-btn-sm" data-wv-action="back-workbench" data-wv-focus="back-a">返回工作台</button></div>${reason}</div>`);
    return;
  }
  const entry = entries.find(item => item.key === state.activeKey) ?? null;
  renderPreserving(reviewEl, reviewShellHtml(entry, entries));
  syncReviewReader(entry);
}

async function loadGitStatus(gen = state.generation, silent = false): Promise<void> {
  const project = state.projectId;
  if (!project) return;
  gitAbort?.abort();
  const controller = new AbortController();
  gitAbort = controller;
  const token = ++gitToken;
  if (!silent) {
    state.gitLoading = true;
    if (state.gitFor !== project) state.gitError = '';
    render();
  }
  try {
    const response = await fetch(`/api/projects/${encodeURIComponent(project)}/git/status`, {signal: controller.signal});
    const data = await readJson(response);
    if (!response.ok) throw new Error(errorFromPayload(data, response.status));
    if (gen !== state.generation || state.projectId !== project || token !== gitToken) return;
    if ((data as GitStatusPayload)?.projectId !== project) throw new Error('Git 状态与当前项目不匹配');
    state.gitFor = project;
    state.gitLoading = false;
    state.gitError = '';
    applyGitStatus((data ?? {}) as GitStatusPayload);
  } catch (error) {
    if (isAbort(error) || gen !== state.generation || state.projectId !== project || token !== gitToken) return;
    state.gitLoading = false;
    state.gitStatus = null;
    state.gitError = errorText(error);
    render();
  }
}

function applyGitStatus(status: GitStatusPayload): void {
  state.gitStatus = status;
  state.gitLoading = false;
  state.gitError = '';
  state.gitFor = state.projectId ?? '';
  const entries = reviewEntries(status);
  if (state.conflictFocusPath !== null) {
    const exact = entries.find(entry => entry.scope === 'conflict' && entry.path === state.conflictFocusPath);
    const first = entries.find(entry => entry.scope === 'conflict');
    const target = exact ?? first;
    if (target) { state.activeKey = target.key; state.diff = null; state.diffKey = ''; state.diffError = ''; state.diffLoading = false; }
    state.conflictFocusPath = null;
  }
  if (!entries.some(entry => entry.key === state.activeKey)) {
    state.activeKey = entries[0]?.key ?? '';
    state.diff = null;
    state.diffKey = '';
    state.diffError = '';
    state.diffLoading = false;
  }
  render();
  if (entries.length && state.activeKey) void loadDiffForActive(true);
}

async function loadDiffForActive(force = false): Promise<void> {
  const project = state.projectId;
  const status = state.gitStatus;
  if (!project || !status?.isRepo) return;
  const entries = reviewEntries(status);
  const entry = entries.find(item => item.key === state.activeKey);
  if (!entry) {
    if (state.diff) {
      state.diff = null;
      state.diffKey = '';
      render();
    }
    return;
  }
  const gen = state.generation;
  const key = entry.key;
  const diffKey = `${project}|${key}`;
  if (!force && state.diffKey === diffKey && state.diff) {
    render();
    return;
  }
  diffAbort?.abort();
  const controller = new AbortController();
  diffAbort = controller;
  const token = ++diffToken;
  state.diffKey = diffKey;
  state.diff = null;
  state.diffLoading = true;
  state.diffError = '';
  render();
  try {
    const response = await fetch(`/api/projects/${encodeURIComponent(project)}/git/diff?path=${encodeURIComponent(entry.path)}&scope=${entry.scope}`, {signal: controller.signal});
    const data = await readJson(response);
    if (!response.ok) throw new Error(errorFromPayload(data, response.status));
    if (gen !== state.generation || state.projectId !== project || token !== diffToken || state.activeKey !== key) return;
    const diff = data as GitDiffWithHunks;
    if (diff?.projectId !== project || diff.path !== entry.path || diff.scope !== entry.scope) throw new Error('差异与当前文件不匹配，请刷新');
    state.diff = diff;
    state.diffLoading = false;
    render();
  } catch (error) {
    if (isAbort(error) || gen !== state.generation || state.projectId !== project || token !== diffToken || state.activeKey !== key) return;
    state.diffLoading = false;
    state.diffError = errorText(error);
    render();
  }
}

async function runGitAction(key: string, work: (project: string, gen: number) => Promise<void>, success?: string): Promise<void> {
  if (state.gitBusy || state.gitLoading || !state.gitStatus?.canWrite) return;
  const project = state.projectId;
  if (!project) return;
  const gen = state.generation;
  state.gitBusy = key;
  state.gitBanner = null;
  render();
  try {
    await work(project, gen);
    if (gen !== state.generation || state.projectId !== project) return;
    if (success) state.gitBanner = {kind: 'info', text: success};
    state.gitBusy = '';
    render();
  } catch (error) {
    if (gen !== state.generation || state.projectId !== project) return;
    state.gitBusy = '';
    state.gitBanner = {kind: 'error', text: errorText(error)};
    render();
  }
}

async function postStagePaths(project: string, gen: number, endpoint: 'stage' | 'unstage', paths: string[]): Promise<GitStatusPayload | null> {
  let latest: GitStatusPayload | null = null;
  for (let index = 0; index < paths.length; index += 200) {
    const chunk = paths.slice(index, index + 200);
    const next = await postJson<GitStatusPayload>(`/api/projects/${encodeURIComponent(project)}/git/${endpoint}`, {paths: chunk});
    if (gen !== state.generation || state.projectId !== project) return null;
    latest = next;
  }
  return latest;
}

/* ============================== 事件 ============================== */

async function handleBoardClick(action: string, target: HTMLElement): Promise<void> {
  switch (action) {
    case 'relay-link':
      document.dispatchEvent(new CustomEvent('apix:board-select-task', {detail: {taskId: target.dataset.taskId}}));
      return;
    case 'select-task': {
      const taskId = target.dataset.taskId ?? '';
      if (!taskId || taskId === state.selectedTaskId) return;
      state.selectedTaskId = taskId;
      state.actionError = '';
      void loadDetails(taskId);
      return;
    }
    case 'filter': {
      const filter = target.dataset.filter as BoardFilter | undefined;
      if (filter !== 'all' && filter !== 'mine' && filter !== 'review' && filter !== 'done-archive') return;
      selectBoardFilter(filter);
      return;
    }
    case 'refresh-board': {
      if (state.snapshotLoading) return;
      void fetchSnapshot(state.generation);
      return;
    }
    case 'retry-snapshot': {
      state.actionError = '';
      void fetchSnapshot(state.generation);
      return;
    }
    case 'retry-details': {
      if (state.selectedTaskId) void loadDetails(state.selectedTaskId);
      return;
    }
    case 'retry-delivery': {
      const taskId = target.dataset.taskId;
      if (taskId) void loadDelivery(taskId);
      return;
    }
    case 'approve-approval':
    case 'reject-approval': {
      const approvalId = target.dataset.approvalId ?? '';
      if (!approvalId) return;
      const approved = action === 'approve-approval';
      let stillCurrent:(()=>boolean)|undefined;
      if (approved) {
        const task = projectTasks().find(item => item.id === state.selectedTaskId);
        const path = projectInfo()?.path;
        const gen = state.generation;
        if (!task || !path || !canReviewTask(task)) return;
        stillCurrent=()=>gen===state.generation && task.id===state.selectedTaskId &&
          path===projectInfo()?.path && canReviewTask(task) &&
          approvalsForTask(task.id,state.details).some(item=>item.id===approvalId && item.status==='pending');
      }
      void runTaskAction(approved ? 'approve' : 'reject', async () => {
        await postJson(`/api/approvals/${encodeURIComponent(approvalId)}`, {approved},stillCurrent);
      }, approved ? '已批准，任务将按现有流程继续' : '已拒绝该审批');
      return;
    }
    case 'stop-run': {
      const runId = target.dataset.runId ?? '';
      if (!runId) return;
      void runTaskAction('stop', async () => {
        await postJson(`/api/runs/${encodeURIComponent(runId)}/stop`, {});
      }, '已请求停止本轮运行');
      return;
    }
    case 'open-team-run': {
      const projectId = target.dataset.projectId ?? state.projectId ?? '';
      const runId = target.dataset.runId ?? '';
      window.dispatchEvent(new CustomEvent('apix:open-team-autonomy', {detail: {projectId, teamRunId: runId, tab: 'run'}}));
      return;
    }
    case 'review-accept':
    case 'review-reject': {
      const taskId = target.dataset.taskId ?? state.selectedTaskId ?? '';
      if (!taskId) return;
      const accepted = action === 'review-accept';
      const task = projectTasks().find(item => item.id === taskId);
      const key = `${state.projectId}|${taskId}`;
      const fingerprint = state.deliveryFor === key ? state.delivery?.fingerprint ?? undefined : undefined;
      if (accepted && task?.plan_id && !fingerprint) {
        state.actionError = state.delivery?.error ? `交付检查未通过：${state.delivery.error}` : '尚未取得交付指纹，不能通过验收';
        renderBoard();
        return;
      }
      void runTaskAction(accepted ? 'accept' : 'reject-review', async () => {
        await postJson(`/api/tasks/${encodeURIComponent(taskId)}/review`, accepted ? {accepted: true, fingerprint} : {accepted: false});
      }, accepted ? '已通过验收' : '已标记为需要修改');
      return;
    }
    case 'recovery-verify': {
      const taskId = target.dataset.taskId ?? state.selectedTaskId;
      if (taskId) await runRecoveryOp('recovery-verify', taskId, 'verify');
      return;
    }
    case 'recovery-confirm-stopped': {
      const taskId = target.dataset.taskId ?? state.selectedTaskId;
      if (!taskId) return;
      const gen = state.generation;
      const confirmed = await confirmAction({
        title: '确认原进程已停止并结束任务',
        message: '请先确认你已经核实原进程不再运行（不会仅凭失联假定停止，也不会向 PID 发送强杀信号）。\\n\\n确认后系统会把该异常任务安全标记为已结束（退入历史归档）、关闭相关决策提醒并解锁旧直聊；未投递的旧指导消息不会重放。后续可重试或通过普通对话继续。',
        confirmLabel: '确认已停止并结束',
      });
      if (!confirmed || gen !== state.generation) return;
      await runRecoveryOp('recovery-confirm-stopped', taskId, 'confirm-stopped', {confirmedStopped: true, runId: target.dataset.runId || undefined});
      return;
    }
    case 'recovery-abandon': {
      const taskId = target.dataset.taskId ?? state.selectedTaskId;
      const task = projectTasks().find(item => item.id === taskId);
      if (!task) return;
      const gen = state.generation;
      const confirmed = await confirmAction({
        title: task.status === 'planned' || task.status === 'queued' ? '取消未启动任务' : '放弃该任务',
        message: task.status === 'unknown'
          ? '确认已核实原进程停止并放弃该任务？任务将标记为已取消并退入历史，相关待办与提醒同步消退，对话恢复可发送状态。'
          : '放弃后该任务标记为已取消并退入历史归档，相关决策门与提醒同步收起。已有文件改动和历史记录保留，不会删除。',
        confirmLabel: task.status === 'planned' || task.status === 'queued' ? '确认取消' : '确认放弃',
      });
      if (!confirmed || gen !== state.generation) return;
      await runRecoveryOp('recovery-abandon', task.id, 'abandon', task.status === 'unknown' ? {confirmedStopped: true} : {});
      return;
    }
    case 'recovery-retry': {
      const taskId = target.dataset.taskId ?? state.selectedTaskId;
      const task = projectTasks().find(item => item.id === taskId);
      if (!task) return;
      const draft = retryDraftFor(task);
      const employeeId = draft.employeeId;
      if (!employeeId) return;
      const gen = state.generation;
      if (employeeId !== task.employee_id) {
        const payload = {employeeId, instruction: draft.instruction};
        try {
          const preview = await postJson<RelayPreview>('/api/tasks/' + encodeURIComponent(task.id) + '/recovery-action', {action: 'relay-preview', ...payload});
          if (gen !== state.generation || state.selectedTaskId !== task.id) return;
          const edited = await editRelay(preview);
          if (!edited || gen !== state.generation || state.selectedTaskId !== task.id) return;
          const result = await runRecoveryOp('relay', task.id, 'relay', {...payload, fingerprint: preview.fingerprint, draft: edited, authorized: true});
          if (result && gen === state.generation) {
            state.retryDrafts.delete(task.id);
          }
        } catch (error) {
          if (gen === state.generation) { state.actionError = errorText(error); renderBoard(); }
        }
        return;
      }
      const confirmed = await confirmAction({
        title: '重试任务',
        message: '执行 Agent：' + (task.employee_name || employeeId) + '\n按当前权限与审批规则执行。',
        confirmLabel: '确认重试',
      });
      if (!confirmed || gen !== state.generation) return;
      const result = await runRecoveryOp('recovery-retry', task.id, 'retry', {employeeId, instruction: draft.instruction});
      if (result && result.conversationId) {
        // 换 Agent 新开会话或直聊新任务创建后，草稿清理
        state.retryDrafts.delete(task.id);
      }
      return;
    }
    case 'locate-conflict': {
      locateConflictFiles(target.dataset.path || undefined);
      return;
    }
    case 'answer-interaction': {
      const decision = target.dataset.decision === 'approve' ? 'approve' : 'deny';
      void answerRuntimeInteraction(target.dataset.runId ?? '', target.dataset.interactionId ?? '', target.dataset.permissionVersion ?? '', {decision}, state.selectedTaskId ?? '');
      return;
    }
    case 'open-conversation': {
      const taskId = target.dataset.taskId ?? state.selectedTaskId;
      const task = projectTasks().find(item => item.id === taskId);
      if (task) void openConversation(task);
      return;
    }
    case 'back-workbench': {
      navigate('A');
      return;
    }
    default:
      return;
  }
}

async function handleReviewClick(action: string, target: HTMLElement): Promise<void> {
  switch (action) {
    case 'back-workbench': {
      navigate('A');
      return;
    }
    case 'switch-project': {
      document.querySelector<HTMLButtonElement>('#ws-side-project-switch')?.click();
      return;
    }
    case 'retry-git':
    case 'refresh-git': {
      if (state.gitLoading) return;
      state.gitBanner = null;
      void loadGitStatus();
      return;
    }
    case 'retry-diff': {
      void loadDiffForActive(true);
      return;
    }
    case 'toggle-wrap': {
      state.wrap = !state.wrap;
      render();
      return;
    }
    case 'select-file': {
      const key = target.dataset.key ?? '';
      if (!key || key === state.activeKey) return;
      state.activeKey = key;
      state.diffError = '';
      state.gitBanner = null;
      render();
      void loadDiffForActive();
      return;
    }
    case 'stage-entry': {
      const key = target.dataset.key ?? '';
      const entry = reviewEntries(state.gitStatus).find(item => item.key === key);
      if (!entry) return;
      const paths = [entry.path];
      void runGitAction('stage', async (project, gen) => {
        const next = await postStagePaths(project, gen, 'stage', paths);
        if (next) applyGitStatus(next);
      }, `已暂存 ${entry.path}`);
      return;
    }
    case 'unstage-entry': {
      const key = target.dataset.key ?? '';
      const entry = reviewEntries(state.gitStatus).find(item => item.key === key);
      if (!entry) return;
      const paths = entry.origPath && entry.origPath !== entry.path ? [entry.path, entry.origPath] : [entry.path];
      void runGitAction('unstage', async (project, gen) => {
        const next = await postStagePaths(project, gen, 'unstage', paths);
        if (next) applyGitStatus(next);
      }, `已取消暂存 ${entry.path}`);
      return;
    }
    case 'stage-all': {
      const {unstaged} = reviewFilteredPaths();
      if (!unstaged.length) return;
      void runGitAction('stage-all', async (project, gen) => {
        const next = await postStagePaths(project, gen, 'stage', [...new Set(unstaged)]);
        if (next) applyGitStatus(next);
      }, '已暂存工作区更改');
      return;
    }
    case 'unstage-all': {
      const {unstage} = reviewFilteredPaths();
      if (!unstage.length) return;
      void runGitAction('unstage-all', async (project, gen) => {
        const next = await postStagePaths(project, gen, 'unstage', [...new Set(unstage)]);
        if (next) applyGitStatus(next);
      }, '已取消全部暂存');
      return;
    }
    case 'hunk-stage':
    case 'hunk-unstage':
    case 'hunk-revert': {
      const hunkAction: ReviewHunkAction = action === 'hunk-stage' ? 'stage' : action === 'hunk-unstage' ? 'unstage' : 'revert';
      const hunkHash = target.dataset.hunkHash ?? '';
      const diff = state.diff;
      const status = state.gitStatus;
      if (!hunkHash || !diff?.hunkInfo?.actionable || !status?.isRepo || !status.canWrite || !status.stateToken) return;
      const hunk = diff.hunkInfo.hunks.find(item => item.hunkHash === hunkHash);
      if (!hunk) return;
      const expectedPath = diff.path;
      const expectedScope = diff.scope;
      const expectedDiffHash = diff.hunkInfo.diffHash;
      const expectedState = status.stateToken;
      if (hunkAction === 'revert') {
        const gen = state.generation;
        const confirmed = await confirmAction(buildHunkRevertConfirm(expectedPath, hunk, status.branch || 'HEAD'));
        if (!confirmed || gen !== state.generation || state.diff !== diff || state.gitStatus !== status) return;
      }
      const successLabel = hunkAction === 'stage'
        ? `已暂存代码块（${hunk.rangeLabel}）`
        : hunkAction === 'unstage'
          ? `已取消暂存代码块（${hunk.rangeLabel}）`
          : `已撤销代码块（${hunk.rangeLabel}），其他编辑已保留`;
      void runGitAction(`hunk-${hunkAction}`, async (project, gen) => {
        const result = await postJson<{applied?: boolean; status?: GitStatusPayload}>(
          `/api/projects/${encodeURIComponent(project)}/git/hunk`,
          {
            projectId: project,
            path: expectedPath,
            scope: expectedScope,
            action: hunkAction,
            expectedState,
            expectedDiffHash,
            expectedHunkHash: hunkHash,
            ...(hunkAction === 'revert' ? {confirm: true} : {}),
          },
        );
        if (gen !== state.generation || state.projectId !== project) return;
        if (!result.applied || !result.status) throw new Error('代码块操作结果缺少最新 Git 状态');
        applyGitStatus(result.status);
      }, successLabel);
      return;
    }
    case 'suggest-message': {
      if (!state.projectId) return;
      void runGitAction('suggest', async (project, gen) => {
        const result = await postJson<{empty?: boolean; suggestion?: string}>(`/api/projects/${encodeURIComponent(project)}/git/commit-suggestion`, {});
        if (gen !== state.generation || state.projectId !== project) return;
        if (result.empty || !result.suggestion) {
          state.gitBanner = {kind: 'error', text: '当前没有已暂存更改，请先暂存后再生成建议'};
          return;
        }
        state.commitMessages.set(project, result.suggestion);
        draftStore.set('git-commit', project, 'default', result.suggestion);
        state.gitBanner = {kind: 'info', text: '已根据暂存内容在本地生成提交建议，可编辑后手动提交'};
      });
      return;
    }
    default:
      return;
  }
}

async function submitCommit(): Promise<void> {
  const project = state.projectId;
  const status = state.gitStatus;
  if (!project || !status?.isRepo || commitDisabled(status)) return;
  const rawMessage = currentGitMessage();
  const message = rawMessage.trim();
  const gen = state.generation;
  const expectedState = status.stateToken;
  if (!await confirmAction({title:'确认提交已暂存更改', message:[status.branch || 'HEAD', message, ...(status.staged ?? []).map(file => file.path)].join('\n'), confirmLabel:'确认提交'})) return;
  if (gen !== state.generation || status !== state.gitStatus || commitDisabled(status) || message !== currentGitMessage().trim()) return;
  state.gitBusy = 'commit';
  state.gitBanner = null;
  render();
  try {
    const result = await postJson<{committed?: boolean; status?: GitStatusPayload}>(`/api/projects/${encodeURIComponent(project)}/git/commit`, {message, expectedState});
    if (gen !== state.generation || state.projectId !== project) return;
    if (!result.committed || !result.status) throw new Error('提交结果缺少最新 Git 状态');
    if (draftStore.clear('git-commit', project, 'default', rawMessage)) state.commitMessages.delete(project);
    else state.commitMessages.set(project, draftStore.get('git-commit', project, 'default'));
    state.gitBusy = '';
    state.gitBanner = {kind: 'info', text: '已提交已暂存更改'};
    toast('已提交已暂存更改');
    applyGitStatus(result.status);
  } catch (error) {
    if (gen !== state.generation || state.projectId !== project) return;
    state.gitBusy = '';
    state.gitBanner = {kind: 'error', text: errorText(error)};
    toast(state.gitBanner.text);
    render();
  }
}

function handleClick(event: MouseEvent): void {
  const target = (event.target as Element | null)?.closest<HTMLElement>('[data-wv-action]');
  if (!target) return;
  const action = target.dataset.wvAction ?? '';
  if (state.view === 'B') void handleBoardClick(action, target);
  else if (state.view === 'C') void handleReviewClick(action, target);
}

function handleInput(event: Event): void {
  const target = event.target as HTMLElement | null;
  if (!target) return;
  if (target instanceof HTMLInputElement && target.dataset.wvRetryInstruction !== undefined) {
    const taskId = target.dataset.wvRetryInstruction;
    const prev = state.retryDrafts.get(taskId) ?? {employeeId: '', instruction: ''};
    state.retryDrafts.set(taskId, {...prev, instruction: target.value});
    return;
  }
  if (target.id === 'wv-commit-message' && state.projectId) {
    const value = (target as HTMLTextAreaElement).value;
    state.commitMessages.set(state.projectId, value);
    draftStore.set('git-commit', state.projectId, 'default', value);
    const button = reviewEl?.querySelector<HTMLButtonElement>('#wv-commit-submit');
    if (button) button.disabled = commitDisabled(state.gitStatus);
  }
}

function handleChange(event: Event): void {
  const target = event.target as HTMLElement | null;
  if (target instanceof HTMLSelectElement && target.hasAttribute('data-wv-retry-employee')) {
    const task = projectTasks().find(item => item.id === state.selectedTaskId);
    if (!task) return;
    state.retryDrafts.set(task.id, {...retryDraftFor(task), employeeId: target.value});
    renderBoard();
  }
}

function handleSubmit(event: SubmitEvent): void {
  const form = event.target as HTMLElement | null;
  if (form instanceof HTMLFormElement && form.hasAttribute('data-wv-interaction-form')) {
    event.preventDefault();
    submitInteractionAnswer(form);
    return;
  }
  if (form?.id === 'wv-commit-form') {
    event.preventDefault();
    void submitCommit();
  }
}

/* ============================== 挂载 ============================== */

let navigate: (view: WorkspaceView) => void = () => {};
let reviewReader: FileReaderController | null = null;
let reviewReaderWrap: HTMLElement | null = null;

export function mountWorkspaceViews(options: WorkspaceViewsOptions): WorkspaceViewsController {
  navigate = options.navigate;
  reviewReader?.dispose();
  reviewReaderWrap = document.createElement('div');
  reviewReaderWrap.className = 'wv-reader-slot';
  reviewReader = mountFileReader(reviewReaderWrap);
  document.getElementById('workspace-views')?.remove();
  const shell = document.querySelector<HTMLElement>('.main-shell') ?? document.body;
  const root = document.createElement('div');
  root.id = 'workspace-views';
  root.className = 'wv-layer';
  root.hidden = true;
  if (shell.classList.contains('main-shell')) {
    const topbar = shell.querySelector<HTMLElement>(':scope > .topbar');
    shell.insertBefore(root, topbar ? topbar.nextSibling : shell.firstChild);
  } else {
    shell.append(root);
  }
  root.innerHTML = '<section class="wv-view wv-board" data-wv-view="B" hidden></section><section class="wv-view wv-review" data-wv-view="C" hidden></section>';
  boardEl = root.querySelector<HTMLElement>(`.wv-board`);
  reviewEl = root.querySelector<HTMLElement>(`.wv-review`);
  root.addEventListener('click', handleClick);
  root.addEventListener('input', handleInput);
  root.addEventListener('change', handleChange);
  root.addEventListener('submit', handleSubmit);

  document.addEventListener('apix:snapshot', ((event: CustomEvent<{projectId?: string; data?: Snapshot}>) => {
    const data = event.detail?.data;
    if (event.detail?.projectId !== state.projectId || !data || typeof data !== 'object') return;
    snapshotAbort?.abort();
    applySnapshot(data);
  }) as EventListener);

  document.addEventListener('apix:board-select-task', ((event: CustomEvent<{taskId?: string; projectId?: string}>) => {
    const taskId = event.detail?.taskId;
    if (!taskId) return;
    const applySelect = () => {
      const target = projectTasks().find(item => item.id === taskId);
      state.filter = target && columnForTask(target) === 'history' ? 'done-archive' : 'all';
      state.selectedTaskId = taskId;
      void loadDetails(taskId);
      renderBoard();
    };
    if (event.detail?.projectId && state.projectId !== event.detail.projectId) {
      const id = event.detail.projectId;
      const resolve = (selected: boolean) => {
        if (!selected) return;
        navigate('B');
        if (state.projectId === id && projectTasks().some(t => t.id === taskId)) applySelect();
      };
      document.dispatchEvent(new CustomEvent('apix:select-project', {detail: {id, resolve}}));
      return;
    }
    navigate('B');
    applySelect();
  }) as EventListener);

  return {
    selectBoardFilter,
    show(view: WorkspaceView, projectId: string | null): void {
      const nextProject = projectId && projectId.trim() ? projectId : null;
      const changed = view !== state.view || nextProject !== state.projectId;
      if (changed) {
        const snapshot = nextProject === state.projectId ? state.snapshot : null;
        state.generation++;
        abortAll();
        resetProjectState();
        state.snapshot = snapshot;
        boardEl?.replaceChildren();
        reviewEl?.replaceChildren();
        state.view = view;
        state.projectId = nextProject;
        if (view !== 'A') render();
      }
      if (root) root.hidden = view === 'A';
      if (state.view === 'A') {
        syncFallbackTimer();
        return;
      }
      if (changed) {
        if (view === 'B' && nextProject) {
          syncBoardSelection();
          render();
          if (!state.snapshot || Date.now() - state.snapshotAt > 4000) void fetchSnapshot(state.generation);
        } else if (view === 'C' && nextProject) {
          render();
          void loadGitStatus(state.generation);
        } else {
          render();
        }
      }
      syncFallbackTimer();
    },
  };
}
