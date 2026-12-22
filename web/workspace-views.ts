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
import {buildHunkRevertConfirm, renderHunkDiffRows, renderHunkNotice, type GitDiffWithHunks, type ReviewHunkAction} from './workspace-review-hunks.js';

export type WorkspaceView = 'A' | 'B' | 'C';

export interface WorkspaceViewsOptions {
  navigate: (view: WorkspaceView) => void;
}

export interface WorkspaceViewsController {
  show(view: WorkspaceView, projectId: string | null): void;
}

type Task = {
  id: string;
  project_id: string;
  prompt: string;
  status: string;
  runtime?: string;
  result?: string;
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
  employees?: {id: string; name: string}[];
};

type TaskDetails = {
  task?: Task;
  coordinationSessionId?: string | null;
  runs?: Run[];
  approvals?: Approval[];
  events?: unknown[];
};

type DeliveryInfo = {fingerprint: string | null; error: string | null};

type BoardFilter = 'all' | 'open' | 'done';
type ReviewScope = 'staged' | 'unstaged' | 'untracked' | 'conflict';

type ReviewEntry = {
  key: string;
  path: string;
  scope: ReviewScope;
  status: string;
  origPath?: string;
};

type DiffRow = {kind: 'add' | 'del' | 'ctx' | 'meta' | 'hunk'; oldNo: string; newNo: string; sign: string; text: string};

const BOARD_COLUMNS: {id: string; name: string; mark: string; statuses: string[]}[] = [
  {id: 'todo', name: '待办', mark: '--text-muted', statuses: ['planned', 'awaiting_approval', 'queued']},
  {id: 'doing', name: '进行中', mark: '--warning', statuses: ['running', 'stopping']},
  {id: 'review', name: '待验收', mark: '--accent', statuses: ['completed']},
  {id: 'attention', name: '需处理', mark: '--danger', statuses: ['failed', 'needs_revision', 'unknown', 'rejected', 'cancelled', 'blocked']},
  {id: 'done', name: '已完成', mark: '--success', statuses: ['accepted']},
];
const FINISHED_STATUSES = new Set(['accepted']);
const TASK_STATUS_LABELS: Record<string, string> = {
  planned: '已生成计划',
  queued: '等待依赖',
  blocked: '已阻塞',
  awaiting_approval: '待审批',
  running: '执行中',
  stopping: '正在停止',
  completed: '待验收',
  accepted: '已验收',
  cancelled: '已取消',
  failed: '执行失败',
  unknown: '状态未知',
  rejected: '已拒绝',
  needs_revision: '需要修改',
};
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

async function postJson<T>(url: string, body: unknown): Promise<T> {
  const response = await fetch(url, {method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify(body)});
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
  return TASK_STATUS_LABELS[status] ?? status;
}

function isFinished(status: string): boolean {
  return FINISHED_STATUSES.has(status);
}

function isActiveRun(run: Run): boolean {
  return ACTIVE_RUN_STATUSES.has(run.status) || ACTIVE_RUN_PHASES.has(run.runtime_phase ?? '');
}

function projectInfo(): ProjectInfo | null {
  if (!state.projectId) return null;
  return state.snapshot?.projects?.find(project => project.id === state.projectId) ?? {id: state.projectId, name: state.projectId};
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
  return projectTasks().filter(task => state.filter === 'all' || (state.filter === 'done') === isFinished(task.status));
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
    tasks: tasks.map(task => [task.id, task.status, task.prompt, task.result, task.employee_name, task.runtime, task.updated_at]),
    runs: (snapshot?.runs ?? []).filter(run => ids.has(run.task_id)).map(run => [run.id, run.task_id, run.status, run.ended_at, run.runtime_phase, run.pending_interactions]),
    approvals: (snapshot?.approvals ?? []).filter(a => ids.has(a.task_id)).map(a => [a.id, a.task_id, a.status]),
    policies: snapshot?.sessionPolicies,
    filter: state.filter,
    selected: state.selectedTaskId,
    detailsLoading: state.detailsLoading,
    detailsError: state.detailsError,
    actionError: state.actionError,
    busyAction: state.busyAction,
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
  const chips = [
    `<span class="wv-chip">${esc(task.employee_name || '未分配角色')}</span>`,
    task.runtime ? `<span class="wv-chip wv-mono">${esc(task.runtime)}</span>` : '',
    activeRun ? `<span class="wv-chip wv-chip-live">${esc(RUN_STATUS_LABELS[activeRun.status] ?? activeRun.status)}</span>` : '',
    pending > 0 ? `<span class="wv-chip wv-chip-warn">${pending} 项待处理</span>` : '',
    `<span class="wv-chip wv-chip-dim">${esc(formatTime(task.created_at))}</span>`,
  ].join('');
  return `<button type="button" class="wv-card${task.id === selectedId ? ' is-active' : ''}" data-wv-action="select-task" data-task-id="${esc(task.id)}" data-wv-focus="task-${esc(task.id)}" aria-pressed="${task.id === selectedId}">
    <span class="wv-card-meta"><span class="wv-mono">${esc(shortId(task.id))}</span><span class="wv-state-dot" data-status="${esc(task.status)}"></span><span>${esc(statusLabel(task.status))}</span></span>
    <span class="wv-card-title">${esc(task.prompt || '（无任务描述）')}</span>
    <span class="wv-card-chips">${chips}</span>
  </button>`;
}

function boardDockHtml(selected: Task | null): string {
  if (!selected) {
    const tasks = projectTasks();
    return `<section class="wv-dock" aria-label="任务详情"><div class="wv-dock-empty">${tasks.length
      ? '选择上方任务卡片，查看真实任务状态、运行记录与可执行操作。'
      : '当前项目还没有任务。回到对话发起任务后，任务与运行状态会实时出现在看板上。'}</div></section>`;
  }
  const detailsKey = `${state.projectId}|${selected.id}`;
  const details = state.detailsFor === detailsKey ? state.details : null;
  const snapshotRuns = runsForTask(selected.id);
  const runs = snapshotRuns;
  const approvals = approvalsForTask(selected.id, details);
  const pendingApproval = approvals.find(approval => approval.status === 'pending') ?? null;
  const activeRun = runs.find(isActiveRun) ?? null;
  const detailLoaded = state.detailsFor === detailsKey && !state.detailsLoading && !state.detailsError;
  const deliveryReady = state.deliveryFor === detailsKey ? state.delivery : null;
  const busy = state.busyAction;
  const canWrite = canReviewTask(selected);

  const actionBlocks: string[] = [];
  if (pendingApproval && selected.status === 'awaiting_approval') {
    actionBlocks.push(`<div class="wv-action-card">
      <div class="wv-action-title">等待批准${pendingApproval.action ? ` · ${esc(pendingApproval.action)}` : ''}</div>
      <p class="wv-note">批准后任务会按既有权限与执行流程继续。</p>
      <div class="wv-btn-row">
        <button type="button" class="primary-button wv-btn-sm" data-wv-action="approve-approval" data-approval-id="${esc(pendingApproval.id)}" data-wv-focus="approve-${esc(pendingApproval.id)}" ${busy || !canWrite ? 'disabled' : ''}>${busy === 'approve' ? '正在批准…' : '批准'}</button>
        <button type="button" class="outline-button wv-btn-sm" data-wv-action="reject-approval" data-approval-id="${esc(pendingApproval.id)}" data-wv-focus="reject-${esc(pendingApproval.id)}" ${busy ? 'disabled' : ''}>${busy === 'reject' ? '正在拒绝…' : '拒绝'}</button>
      </div>
    </div>`);
  }
  if (activeRun && selected.status === 'running') {
    actionBlocks.push(`<div class="wv-action-card">
      <div class="wv-action-title">正在运行 · ${esc(activeRun.runtime || selected.runtime || '运行时')}</div>
      <p class="wv-note">Run <span class="wv-mono">${esc(shortId(activeRun.id))}</span> · ${esc(RUN_STATUS_LABELS[activeRun.status] ?? activeRun.status)}${activeRun.runtime_phase ? ` · ${esc(activeRun.runtime_phase)}` : ''}</p>
      <div class="wv-btn-row">
        <button type="button" class="danger-button wv-btn-sm" data-wv-action="stop-run" data-run-id="${esc(activeRun.id)}" data-wv-focus="stop-${esc(activeRun.id)}" ${busy ? 'disabled' : ''}>${busy === 'stop' ? '正在请求停止…' : '停止本轮'}</button>
      </div>
    </div>`);
  }
  if (selected.status === 'completed') {
    const needsFingerprint = Boolean(selected.plan_id);
    const fingerprint = deliveryReady?.fingerprint ?? null;
    const deliveryLoading = state.deliveryLoading || state.deliveryFor !== detailsKey;
    const deliveryError = deliveryReady?.error ?? null;
    const acceptDisabled = busy || !canWrite || !detailLoaded || (needsFingerprint && !fingerprint) || deliveryLoading || Boolean(deliveryError);
    actionBlocks.push(`<div class="wv-action-card">
      <div class="wv-action-title">待验收</div>
      ${detailLoaded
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
      <div class="wv-btn-row">
        <button type="button" class="primary-button wv-btn-sm" data-wv-action="review-accept" data-task-id="${esc(selected.id)}" data-wv-focus="accept-${esc(selected.id)}" ${acceptDisabled ? 'disabled' : ''}>${busy === 'accept' ? '正在验收…' : '通过验收'}</button>
        <button type="button" class="outline-button wv-btn-sm" data-wv-action="review-reject" data-task-id="${esc(selected.id)}" data-wv-focus="reject-task-${esc(selected.id)}" ${busy || !canWrite || !detailLoaded ? 'disabled' : ''}>${busy === 'reject-review' ? '正在提交…' : '需要修改'}</button>
        ${deliveryError && needsFingerprint ? `<button type="button" class="text-action wv-btn-sm" data-wv-action="retry-delivery" data-task-id="${esc(selected.id)}" data-wv-focus="retry-delivery">重试交付检查</button>` : ''}
      </div>
    </div>`);
  }
  if (['failed', 'needs_revision', 'cancelled', 'rejected', 'unknown', 'blocked'].includes(selected.status)) {
    actionBlocks.push(`<div class="wv-action-card">
      <div class="wv-action-title">需要回到对话处理</div>
      <p class="wv-note">该任务当前为「${esc(statusLabel(selected.status))}」。请回到对话查看上下文并继续处理。</p>
      <div class="wv-btn-row">
        <button type="button" class="outline-button wv-btn-sm" data-wv-action="open-conversation" data-task-id="${esc(selected.id)}" data-wv-focus="open-chat-2" ${busy ? 'disabled' : ''}>${icon('chat')}回到对话</button>
      </div>
    </div>`);
  }
  if (selected.status === 'accepted') {
    actionBlocks.push(`<p class="wv-note">任务已验收完成。</p>`);
  }
  if (selected.status === 'awaiting_approval' && !pendingApproval) {
    actionBlocks.push(`<p class="wv-note">等待批准记录同步；若长时间无变化，可刷新后再试。</p>`);
  }

  const runRows = runs.length
    ? runs.map(run => `<li class="wv-run-row">
        <span class="wv-state-dot" data-status="${esc(run.status)}"></span>
        <span class="wv-run-main"><strong>${esc(RUN_STATUS_LABELS[run.status] ?? run.status)}</strong><small class="wv-mono">${esc(shortId(run.id))}${run.runtime ? ` · ${esc(run.runtime)}` : ''}</small></span>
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
        <p class="wv-task-prompt">${esc(selected.prompt || '（无任务描述）')}</p>
        ${selected.result?.trim() ? `<div class="wv-result"><div class="wv-subhead">最近结果</div><pre>${esc(selected.result)}</pre></div>` : ''}
        <dl class="wv-meta-grid">
          <div><dt>任务 ID</dt><dd class="wv-mono">${esc(selected.id)}</dd></div>
          <div><dt>负责角色</dt><dd>${esc(selected.employee_name || (selected.employee_id ? shortId(selected.employee_id) : '未分配'))}</dd></div>
          <div><dt>运行时</dt><dd class="wv-mono">${esc(selected.runtime || '—')}</dd></div>
          <div><dt>创建时间</dt><dd>${esc(formatTime(selected.created_at))}</dd></div>
          <div><dt>更新时间</dt><dd>${esc(formatTime(selected.updated_at))}</dd></div>
          <div><dt>关联</dt><dd>${selected.plan_id ? `协作计划 ${esc(shortId(selected.plan_id))}` : selected.conversation_id ? `对话 ${esc(shortId(selected.conversation_id))}` : '独立任务'}</dd></div>
        </dl>
        ${state.detailsLoading ? `<p class="wv-note" role="status">正在读取任务详情…</p>` : ''}
        ${state.detailsError ? `<div class="wv-inline-error" role="alert"><span>任务详情读取失败：${esc(state.detailsError)}</span><button type="button" class="outline-button wv-btn-sm" data-wv-action="retry-details" data-wv-focus="retry-details">重试</button></div>` : ''}
      </div>
    </div>
    <div class="wv-dock-col">
      <div class="wv-dock-head">${icon('shield')}<strong>任务操作</strong><span class="wv-grow"></span><span class="wv-dock-sub">运行与审批</span></div>
      <div class="wv-dock-body" data-wv-scroll="task-actions">
        ${!canWrite ? `<p class="wv-note wv-note-danger">当前项目处于只读状态，任务操作可能被服务端拒绝。</p>` : ''}
        ${actionBlocks.join('') || `<p class="wv-note">当前状态没有需要在这里执行的操作。</p>`}
        <div class="wv-subhead">运行记录 <span class="wv-count">${runs.length}</span></div>
        <ul class="wv-run-list">${runRows}</ul>
        ${approvalRows ? `<div class="wv-subhead">审批记录 <span class="wv-count">${approvals.length}</span></div><ul class="wv-run-list">${approvalRows}</ul>` : ''}
      </div>
    </div>
  </section>`;
}

function renderBoard(): void {
  if (!boardEl) return;
  const project = projectInfo();
  const tasks = projectTasks();
  const selected = tasks.find(task => task.id === state.selectedTaskId) ?? null;
  const filtered = visibleTasks();
  let body: string;
  if (!state.projectId) {
    body = `<div class="wv-board-empty">${emptyState('还没有选择项目', '在左侧选择或添加项目后，这里会显示该项目的真实任务、运行记录与可用操作。')}</div>`;
  } else if (state.actionError && !state.snapshot) {
    body = `<div class="wv-board-empty">${errorState('任务读取失败', state.actionError, '<button type="button" class="outline-button" data-wv-action="retry-snapshot" data-wv-focus="retry-snapshot">重试</button>')}</div>`;
  } else if (!state.snapshot) {
    body = `<div class="wv-board-empty" role="status">正在读取任务与运行记录…</div>`;
  } else {
    const columns = BOARD_COLUMNS.map(column => {
      const items = filtered.filter(task => column.statuses.includes(task.status));
      const cards = items.length
        ? items.map(task => boardCardHtml(task, state.selectedTaskId)).join('')
        : '<p class="wv-col-empty">暂无任务</p>';
      return `<section class="wv-col" style="--wv-mark:var(${column.mark})" aria-label="${esc(column.name)}">
        <header class="wv-col-head"><span class="wv-col-name">${esc(column.name)}</span><span class="wv-count">${items.length}</span></header>
        <div class="wv-col-cards">${cards}</div>
      </section>`;
    }).join('');
    body = `<div class="wv-board-scroll" data-wv-scroll="board"><div class="wv-board-grid">${columns}</div></div>${boardDockHtml(selected)}`;
  }

  const filterButton = (id: BoardFilter, label: string) =>
    `<button type="button" class="${state.filter === id ? 'is-active' : ''}" aria-pressed="${state.filter === id}" data-wv-action="filter" data-filter="${id}" data-wv-focus="filter-${id}">${label}</button>`;

  renderPreserving(boardEl, `<div class="wv-board-view">
    <header class="wv-board-head">
      <div class="wv-board-heading"><h2>任务看板</h2><span class="wv-head-sub">${esc(project ? project.name : '未选择项目')}${state.projectId ? ` · ${tasks.length} 个任务` : ''}</span></div>
      <span class="wv-grow"></span>
      <div class="wv-seg" role="group" aria-label="看板筛选">
        ${filterButton('all', '全部')}${filterButton('open', '未完成')}${filterButton('done', '已完成')}
      </div>
      <button type="button" class="outline-button wv-btn-sm" data-wv-action="refresh-board" data-wv-focus="refresh-board" ${state.snapshotLoading ? 'disabled' : ''}>${state.snapshotLoading ? '刷新中…' : '刷新'}</button>
      <button type="button" class="primary-button wv-btn-sm" data-wv-action="back-workbench" data-wv-focus="back-a">${icon('chat')}回到对话</button>
    </header>
    <div class="wv-board-body">${body}</div>
  </div>`);
  state.boardSig = boardSignature();
}

/* -------- B：详情 / 交付 / 会话定位 -------- */

async function loadDetails(taskId: string): Promise<void> {
  const project = state.projectId;
  if (!project) return;
  const gen = state.generation;
  const key = `${project}|${taskId}`;
  detailsAbort?.abort();
  const controller = new AbortController();
  detailsAbort = controller;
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

function reviewDiffHtml(entry: ReviewEntry | null): string {
  if (!entry) {
    if (!state.gitStatus) {
      return `<div class="wv-c-empty">${state.gitError
        ? errorState('Git 状态读取失败', state.gitError, '<button type="button" class="outline-button" data-wv-action="retry-git" data-wv-focus="retry-git">重试</button>')
        : '<p role="status">正在读取 Git 状态…</p>'}</div>`;
    }
    return `<div class="wv-c-empty">${emptyState('没有待审查的变更', '修改文件或暂存变更后，真实 diff 会带着行号出现在这里。')}</div>`;
  }
  if (state.diffLoading) return `<div class="wv-c-empty" role="status">正在读取差异…</div>`;
  if (state.diffError) return `<div class="wv-c-empty">${errorState('差异读取失败', state.diffError, '<button type="button" class="outline-button" data-wv-action="retry-diff" data-wv-focus="retry-diff">重试</button>')}</div>`;
  const diff = state.diff;
  if (!diff || diff.path !== entry.path || diff.scope !== entry.scope) return `<div class="wv-c-empty" role="status">正在读取差异…</div>`;
  if (diff.binary) return `<div class="wv-c-empty"><div>二进制文件，无法显示文本差异。<br><span class="wv-mono">${esc(entry.path)}</span></div></div>`;
  const rows = parseDiffRows(diff.diff);
  const stats = diffStats(rows);
  const statusChar = entry.status === '?' || entry.status === '??' ? '?' : entry.status.charAt(0).toUpperCase();
  const busy = state.gitLoading || Boolean(state.gitBusy);
  const canWrite = Boolean(state.gitStatus?.canWrite) && !state.gitStatus?.truncated;
  const renderedRows = renderHunkDiffRows(rows, {scope: entry.scope, hunkInfo: diff.hunkInfo, canWrite, busy});
  return `<div class="wv-diff-head">
      <span class="wv-status-badge" data-status="${esc(statusChar)}">${esc(statusChar)}</span>
      <span class="wv-diff-path wv-mono">${esc(entry.path)}</span>
      <span class="wv-tag">${esc(GIT_SCOPE_LABELS[entry.scope])}</span>
      ${entry.origPath && entry.origPath !== entry.path ? `<span class="wv-tag wv-mono">← ${esc(entry.origPath)}</span>` : ''}
      <span class="wv-grow"></span>
      <span class="wv-diff-stat"><i class="is-add">+${stats.add}</i><i class="is-del">−${stats.del}</i></span>
      ${diff.truncated ? '<span class="wv-tag wv-tag-warn">差异过长，已截断</span>' : ''}
    </div>
    ${renderHunkNotice(diff)}
    <div class="wv-diff-scroll" data-wv-scroll="diff">
      ${rows.length ? `<div class="wv-diff-code${state.wrap ? ' wv-wrap' : ''}">${renderedRows}</div>` : '<p class="wv-note wv-diff-none">没有可显示的文本差异。</p>'}
    </div>`;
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
    : status?.reason === 'parent_repo'
      ? '位于上级仓库内'
      : '非 Git 仓库';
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
  else if (!canWrite) note = '当前项目只读或 Git 不可写，无法暂存与提交。';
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
      <div class="wv-c-diff">${reviewDiffHtml(entry)}</div>
      ${strip}
      ${actions}
      ${commitPanel}
    </main>
  </div>`;
}

function renderReview(): void {
  if (!reviewEl) return;
  if (!state.projectId) {
    renderPreserving(reviewEl, `<div class="wv-review-empty"><button type="button" class="outline-button" data-wv-action="back-workbench">返回工作台</button>${emptyState('还没有选择项目', '在左侧选择或添加项目后，这里会显示该项目的 Git 差异、暂存与提交。')}</div>`);
    return;
  }
  const status = state.gitStatus;
  const entries = reviewEntries(status);
  if (status && !status.isRepo) {
    const reason = status.reason === 'parent_repo'
      ? emptyState('项目位于上级 Git 仓库内', `当前目录没有独立的 .git${status.error ? `（${status.error}）` : ''}。请直接选择仓库根目录，或在终端中初始化后再试。`, '<button type="button" class="outline-button" data-wv-action="back-workbench" data-wv-focus="back-a">返回工作台</button>')
      : errorState('当前项目不是 Git 仓库', status.error || '初始化 Git 仓库后，变更、差异与提交会显示在这里。', '<button type="button" class="outline-button" data-wv-action="refresh-git" data-wv-focus="retry-git">重试</button>');
    renderPreserving(reviewEl, `<div class="wv-review-empty"><div class="wv-review-empty-head"><span class="wv-c-side-title">${icon('shield')}代码审查</span><span class="wv-grow"></span><button type="button" class="outline-button wv-btn-sm" data-wv-action="back-workbench" data-wv-focus="back-a">返回工作台</button></div>${reason}</div>`);
    return;
  }
  const entry = entries.find(item => item.key === state.activeKey) ?? null;
  renderPreserving(reviewEl, reviewShellHtml(entry, entries));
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
      if (filter !== 'all' && filter !== 'open' && filter !== 'done') return;
      state.filter = filter;
      syncBoardSelection();
      renderBoard();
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
      if (approved) {
        const task = projectTasks().find(item => item.id === state.selectedTaskId);
        const path = projectInfo()?.path;
        const gen = state.generation;
        if (!task || !path || !canReviewTask(task)) return;
        const confirmed = await confirmAction({
          title: '审批启动外部 Agent',
          message: `外部 Agent：${task.employee_name ?? task.runtime}\n项目目录：${path}\n任务：${task.prompt.slice(0, 180)}\n\nAgent 将按项目和运行时的授权读取或修改文件。`,
          confirmLabel: '批准启动',
        });
        if (!confirmed || gen !== state.generation || task.id !== state.selectedTaskId ||
            path !== projectInfo()?.path || !canReviewTask(task) ||
            !approvalsForTask(task.id, state.details).some(item => item.id === approvalId && item.status === 'pending')) return;
      }
      void runTaskAction(approved ? 'approve' : 'reject', async () => {
        await postJson(`/api/approvals/${encodeURIComponent(approvalId)}`, {approved});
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
  if (target.id === 'wv-commit-message' && state.projectId) {
    const value = (target as HTMLTextAreaElement).value;
    state.commitMessages.set(state.projectId, value);
    draftStore.set('git-commit', state.projectId, 'default', value);
    const button = reviewEl?.querySelector<HTMLButtonElement>('#wv-commit-submit');
    if (button) button.disabled = commitDisabled(state.gitStatus);
  }
}

function handleSubmit(event: SubmitEvent): void {
  const form = event.target as HTMLElement | null;
  if (form?.id === 'wv-commit-form') {
    event.preventDefault();
    void submitCommit();
  }
}

/* ============================== 挂载 ============================== */

let navigate: (view: WorkspaceView) => void = () => {};

export function mountWorkspaceViews(options: WorkspaceViewsOptions): WorkspaceViewsController {
  navigate = options.navigate;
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
  root.addEventListener('submit', handleSubmit);

  document.addEventListener('apix:snapshot', ((event: CustomEvent<{projectId?: string; data?: Snapshot}>) => {
    const data = event.detail?.data;
    if (event.detail?.projectId !== state.projectId || !data || typeof data !== 'object') return;
    snapshotAbort?.abort();
    applySnapshot(data);
  }) as EventListener);

  return {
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
