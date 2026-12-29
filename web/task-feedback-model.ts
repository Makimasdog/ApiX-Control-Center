/**
 * task-feedback-model.ts - 长任务提醒与执行信息透明化的纯模型
 *
 * 所属层级：Web 界面 / 展示模型
 * 核心功能：
 *   1. 基于既有 /api/snapshot 的 projects / tasks / runs / approvals 计算跨项目提醒
 *   2. 首次加载只建立基线（不弹历史轰炸），后续新增完成/失败/待审批才产生新提醒
 *   3. 按稳定 dedupeKey 去重，并输出脱敏、有界的持久化状态
 *   4. 把当前会话的工具过程、上下文占用、已报告 Token 与费用格式化为带未知/估算标识的摘要
 * 约束：纯函数，不碰 DOM / localStorage / Notification；绝不虚构 Token 或费用数据。
 */

export type FeedbackKind = 'completed' | 'failed' | 'approval' | 'interaction' | 'attention';

export interface FeedbackProject {
  id: string;
  name: string;
}

export interface FeedbackTask {
  id: string;
  project_id: string;
  project_name?: string;
  conversation_id?: string | null;
  plan_id?: string | null;
  resumes_task_id?: string | null;
  automatic_wait?: boolean;
  team_managed?: boolean;
  employee_name?: string | null;
  prompt?: string;
  status: string;
  updated_at?: string;
}

export interface FeedbackRun {
  id: string;
  task_id: string;
  status: string;
  runtime_phase?: string | null;
  pending_interactions?: number;
  ended_at?: string | null;
}

export interface FeedbackApproval {
  id: string;
  task_id: string;
  action?: string;
  status: string;
  created_at?: string;
}

export interface FeedbackSnapshot {
  projects?: FeedbackProject[];
  tasks?: FeedbackTask[];
  runs?: FeedbackRun[];
  approvals?: FeedbackApproval[];
}

export interface FeedbackItem {
  id: string;
  dedupeKey: string;
  kind: FeedbackKind;
  projectId: string;
  projectName: string;
  taskId: string | null;
  runId: string | null;
  conversationId: string | null;
  planId: string | null;
  title: string;
  summary: string;
  createdAt: string;
  read: boolean;
  resolved?: boolean;
}

export interface FeedbackPersistedState {
  version: 1;
  systemEnabled: boolean;
  seenKeys: string[];
  items: FeedbackItem[];
}

export interface FeedbackUpdateResult {
  next: FeedbackPersistedState;
  added: FeedbackItem[];
  seeded: boolean;
}

export const FEEDBACK_STORAGE_KEY = 'apix.taskFeedback.v1';
export const MAX_FEEDBACK_ITEMS = 80;
export const MAX_SEEN_KEYS = 400;

export const FEEDBACK_KIND_LABELS: Record<FeedbackKind, string> = {
  completed: '已完成',
  failed: '失败',
  approval: '待审批',
  interaction: '待确认',
  attention: '需关注',
};

const FAILED_STATUSES = new Set(['failed']);
const ATTENTION_STATUSES = new Set(['blocked', 'unknown', 'needs_revision']);
const COMPLETED_STATUSES = new Set(['completed', 'accepted']);

/** 把任意文本压成单行短摘要，避免把完整 prompt 或多行日志存进本地存储或通知弹窗。 */
export function truncateSummary(value: unknown, maxLength = 60): string {
  const normalized = String(value ?? '').replace(/\s+/g, ' ').trim();
  if (!normalized) return '';
  if (normalized.length <= maxLength) return normalized;
  return normalized.slice(0, Math.max(0, maxLength - 1)).trimEnd() + '…';
}

export function createEmptyFeedbackState(): FeedbackPersistedState {
  return {version: 1, systemEnabled: false, seenKeys: [], items: []};
}

/** 从不可信的 JSON 字符串恢复持久化状态；结构不符时回退为空状态。 */
export function parseFeedbackState(raw: string | null | undefined): FeedbackPersistedState {
  if (!raw) return createEmptyFeedbackState();
  try {
    const parsed = JSON.parse(raw) as Partial<FeedbackPersistedState> | null;
    if (!parsed || parsed.version !== 1) return createEmptyFeedbackState();
    const seenKeys = Array.isArray(parsed.seenKeys)
      ? [...new Set(parsed.seenKeys.filter((k): k is string => typeof k === 'string' && k.length > 0))].slice(-MAX_SEEN_KEYS)
      : [];
    const items = Array.isArray(parsed.items)
      ? parsed.items
        .filter((item): item is FeedbackItem => (
          !!item &&
          typeof item === 'object' &&
          typeof item.id === 'string' &&
          typeof item.dedupeKey === 'string' &&
          typeof item.projectId === 'string' &&
          typeof item.title === 'string' &&
          item.kind in FEEDBACK_KIND_LABELS
        ))
        .slice(0, MAX_FEEDBACK_ITEMS)
        .map(item => ({
          id: item.id,
          dedupeKey: item.dedupeKey,
          kind: item.kind,
          projectId: item.projectId,
          projectName: truncateSummary(item.projectName || '未知项目', 40) || '未知项目',
          taskId: typeof item.taskId === 'string' ? item.taskId : null,
          runId: typeof item.runId === 'string' ? item.runId : null,
          conversationId: typeof item.conversationId === 'string' ? item.conversationId : null,
          planId: typeof item.planId === 'string' ? item.planId : null,
          title: truncateSummary(item.title, 60),
          summary: truncateSummary(item.summary, 90),
          createdAt: typeof item.createdAt === 'string' ? item.createdAt : new Date().toISOString(),
          read: Boolean(item.read),
          resolved: Boolean(item.resolved),
        }))
      : [];
    return {version: 1, systemEnabled: Boolean(parsed.systemEnabled), seenKeys, items};
  } catch {
    return createEmptyFeedbackState();
  }
}

export function serializeFeedbackState(state: FeedbackPersistedState): string {
  return JSON.stringify({
    version: 1,
    systemEnabled: Boolean(state.systemEnabled),
    seenKeys: state.seenKeys.slice(-MAX_SEEN_KEYS),
    items: state.items.slice(0, MAX_FEEDBACK_ITEMS),
  });
}

function classifyTaskStatus(status: string): FeedbackKind | null {
  if (status === 'awaiting_approval') return 'approval';
  if (COMPLETED_STATUSES.has(status)) return 'completed';
  if (FAILED_STATUSES.has(status)) return 'failed';
  if (ATTENTION_STATUSES.has(status)) return 'attention';
  return null;
}

function buildCandidates(snapshot: FeedbackSnapshot, nowIso: string): FeedbackItem[] {
  const projects = new Map((snapshot.projects ?? []).map(project => [project.id, project.name]));
  const tasks = new Map((snapshot.tasks ?? []).map(task => [task.id, task]));
  const latestRunByTask = new Map<string, FeedbackRun>();
  for (const run of snapshot.runs ?? []) {
    if (!latestRunByTask.has(run.task_id)) latestRunByTask.set(run.task_id, run);
  }
  const candidates: FeedbackItem[] = [];

  for (const approval of snapshot.approvals ?? []) {
    if (approval.status !== 'pending') continue;
    const task = tasks.get(approval.task_id);
    if (!task || task.status !== 'awaiting_approval') continue;
    const projectName = projects.get(task.project_id) ?? task.project_name ?? '未知项目';
    const run = latestRunByTask.get(task.id);
    const dedupeKey = `approval:${approval.id}`;
    candidates.push({
      id: dedupeKey,
      dedupeKey,
      kind: 'approval',
      projectId: task.project_id,
      projectName: truncateSummary(projectName, 40) || '未知项目',
      taskId: task.id,
      runId: run?.id ?? null,
      conversationId: task.conversation_id ?? null,
      planId: task.plan_id ?? null,
      title: truncateSummary(task.prompt, 60) || '等待审批的任务',
      summary: '启动请求待审批，批准后按项目权限和依赖调度',
      createdAt: approval.created_at ?? task.updated_at ?? nowIso,
      read: false,
    });
  }

  for (const run of snapshot.runs ?? []) {
    const pendingCount = Number(run.pending_interactions ?? 0);
    if (pendingCount > 0) {
      const task = tasks.get(run.task_id);
      if (task) {
        const projectName = projects.get(task.project_id) ?? task.project_name ?? '未知项目';
        const dedupeKey = `interaction:${run.id}:${pendingCount}`;
        candidates.push({
          id: dedupeKey,
          dedupeKey,
          kind: 'interaction',
          projectId: task.project_id,
          projectName: truncateSummary(projectName, 40) || '未知项目',
          taskId: task.id,
          runId: run.id,
          conversationId: task.conversation_id ?? null,
          planId: task.plan_id ?? null,
          title: truncateSummary(task.prompt, 60) || '角色等待你的决定',
          summary: `Run ${run.id.slice(0, 8)} 有 ${pendingCount} 项待处理`,
          createdAt: run.ended_at ?? task.updated_at ?? nowIso,
          read: false,
        });
      }
    }
  }

  for (const task of snapshot.tasks ?? []) {
    if (task.automatic_wait || (task.status === 'awaiting_approval' && candidates.some(item => item.kind === 'approval' && item.taskId === task.id))) continue;
    const kind = classifyTaskStatus(task.status);
    if (!kind) continue;
    const projectName = projects.get(task.project_id) ?? task.project_name ?? '未知项目';
    const run = latestRunByTask.get(task.id);
    const dedupeKey = `task:${task.id}:${task.status}`;
    const roleLabel = task.employee_name ? `${task.employee_name} · ` : '';
    const summaryMap: Record<FeedbackKind, string> = {
      completed: `${roleLabel}执行已结束${run ? ` · Run ${run.id.slice(0, 8)}` : ''}`,
      failed: task.team_managed ? `${roleLabel}单次执行未成功，团队正在处理或等你决定 · 点击查看详情` : `${roleLabel}执行失败，点击查看详情`,
      approval: `${roleLabel}等待启动审批`,
      interaction: `${roleLabel}等待你的确认`,
      attention: `${roleLabel}状态为 ${task.status}，需要核对`,
    };
    candidates.push({
      id: dedupeKey,
      dedupeKey,
      kind,
      projectId: task.project_id,
      projectName: truncateSummary(projectName, 40) || '未知项目',
      taskId: task.id,
      runId: run?.id ?? null,
      conversationId: task.conversation_id ?? null,
      planId: task.plan_id ?? null,
      title: truncateSummary(task.prompt, 60) || '任务状态更新',
      summary: truncateSummary(summaryMap[kind], 90),
      createdAt: task.updated_at ?? nowIso,
      read: false,
    });
  }

  return candidates;
}

/**
 * 对比快照与当前状态：
 * - initialized === false（首次加载）：把所有历史项记入 seenKeys，不触发 added（防历史轰炸）；
 *   当前仍待审批/待交互的事项会进入收件箱（read: false）但不弹实时提醒。
 * - initialized === true：仅把未见过的 dedupeKey 作为 added 返回并置顶入收件箱。
 */
/** 判断已有提醒在最新快照下是否已被处理或失效；快照里查不到任务时不武断清理。 */
function isReminderResolved(item: FeedbackItem, snapshot: FeedbackSnapshot, candidateKeys: Set<string>): boolean {
  if (!item.taskId) return false;
  const tasks = snapshot.tasks ?? [];
  const task = tasks.find(entry => entry.id === item.taskId);
  if (!task) return false;
  if (task.automatic_wait || tasks.some(entry => entry.resumes_task_id === item.taskId)) return true;
  if (item.kind === 'approval') {
    if (task.status !== 'awaiting_approval') return true;
    return !candidateKeys.has(item.dedupeKey);
  }
  if (item.kind === 'interaction') {
    const runs = snapshot.runs ?? [];
    const own = item.runId ? runs.find(run => run.id === item.runId) : undefined;
    if (own) return Number(own.pending_interactions ?? 0) === 0;
    return !runs.some(run => run.task_id === item.taskId && Number(run.pending_interactions ?? 0) > 0);
  }
  if (item.dedupeKey.startsWith('task:')) return !candidateKeys.has(item.dedupeKey);
  return false;
}

export function itemNeedsMe(item: FeedbackItem): boolean {
  if (item.resolved) return false;
  return item.kind === 'approval' || item.kind === 'interaction' || item.kind === 'attention' || item.kind === 'failed';
}

export function applyFeedbackSnapshot(
  state: FeedbackPersistedState,
  snapshot: FeedbackSnapshot,
  initialized: boolean,
  nowIso = new Date().toISOString(),
): FeedbackUpdateResult {
  const candidates = buildCandidates(snapshot, nowIso);
  const candidateKeys = new Set(candidates.map(candidate => candidate.dedupeKey));
  const seen = new Set(state.seenKeys);
  const existingKeys = new Set(state.items.map(item => item.dedupeKey));

  let settledAny = false;
  const settledItems = state.items.map(item => {
    if (item.resolved) return item;
    if (isReminderResolved(item, snapshot, candidateKeys)) {
      settledAny = true;
      return {...item, resolved: true, read: true};
    }
    return item;
  });

  if (!initialized) {
    const nextSeen = [...state.seenKeys];
    const seededItems = [...settledItems];
    for (const candidate of candidates) {
      if (!seen.has(candidate.dedupeKey)) {
        seen.add(candidate.dedupeKey);
        nextSeen.push(candidate.dedupeKey);
      }
      if ((candidate.kind === 'approval' || candidate.kind === 'interaction') && !existingKeys.has(candidate.dedupeKey)) {
        existingKeys.add(candidate.dedupeKey);
        seededItems.push(candidate);
      }
    }
    return {
      next: {
        ...state,
        seenKeys: nextSeen.slice(-MAX_SEEN_KEYS),
        items: seededItems.slice(0, MAX_FEEDBACK_ITEMS),
      },
      added: [],
      seeded: true,
    };
  }

  const added: FeedbackItem[] = [];
  const nextSeen = [...state.seenKeys];
  for (const candidate of candidates) {
    if (seen.has(candidate.dedupeKey)) continue;
    seen.add(candidate.dedupeKey);
    nextSeen.push(candidate.dedupeKey);
    added.push(candidate);
  }
  if (!added.length && !settledAny) {
    return {next: state, added: [], seeded: false};
  }
  const mergedItems = [...added, ...settledItems.filter(item => !added.some(a => a.dedupeKey === item.dedupeKey))]
    .slice(0, MAX_FEEDBACK_ITEMS);
  return {
    next: {
      ...state,
      seenKeys: nextSeen.slice(-MAX_SEEN_KEYS),
      items: mergedItems,
    },
    added,
    seeded: false,
  };
}

export function markFeedbackRead(state: FeedbackPersistedState, id: string): FeedbackPersistedState {
  let changed = false;
  const items = state.items.map(item => {
    if (item.id !== id || item.read) return item;
    changed = true;
    return {...item, read: true};
  });
  return changed ? {...state, items} : state;
}

export function markAllFeedbackRead(state: FeedbackPersistedState): FeedbackPersistedState {
  const items = state.items.map(item => (item.read ? item : {...item, read: true}));
  return {...state, items};
}

export function clearReadFeedback(state: FeedbackPersistedState): FeedbackPersistedState {
  return {...state, items: state.items.filter(item => !item.read)};
}

export function unreadFeedbackCount(state: FeedbackPersistedState): number {
  return state.items.filter(item => !item.read).length;
}

export function notificationPermissionLabel(permission: NotificationPermission | 'unsupported'): string {
  if (permission === 'unsupported') return '浏览器不支持';
  if (permission === 'granted') return '已开启';
  if (permission === 'denied') return '已拒绝';
  return '未开启';
}

/* ========== 执行信息透明化（工作台就近展示） ========== */

export interface ToolStepView {
  tool: string;
  state: 'running' | 'ok' | 'failed';
}

export interface ContextTelemetryInput {
  usedTokens?: unknown;
  windowTokens?: unknown;
  usage?: {
    cost?: unknown;
    task?: {
      calls?: unknown;
      incomplete?: unknown;
      inputTokens?: unknown;
      outputTokens?: unknown;
      cachedInputTokens?: unknown;
      cost?: unknown;
      estimatedPromptTokens?: unknown;
    };
  };
}

export interface TelemetrySummary {
  contextText: string;
  contextPercent: number | null;
  tokensText: string;
  tokensNote: string;
  costText: string;
  costIsEstimate: boolean;
}

const finiteNumber = (value: unknown): number | null => (
  typeof value === 'number' && Number.isFinite(value) ? value : null
);

const formatCount = (value: number | null): string => (
  value === null ? '未知' : Math.round(value).toLocaleString()
);

/**
 * 把后端 /api/assistant/sessions/:id/context 的真实字段整理为紧凑可读的透明化摘要。
 * 严格区分「估算」「已报告」「未知」，绝不把估算当实际，绝不把缺失值当 0。
 */
export function formatTelemetrySummary(input: ContextTelemetryInput | null | undefined): TelemetrySummary {
  if (!input) {
    return {
      contextText: '上下文 未知',
      contextPercent: null,
      tokensText: 'Token 未知',
      tokensNote: '尚未读取任务用量',
      costText: '费用 未知',
      costIsEstimate: false,
    };
  }

  const used = finiteNumber(input.usedTokens);
  const windowSize = finiteNumber(input.windowTokens);
  let contextText = '上下文 未知';
  let contextPercent: number | null = null;
  if (used !== null && windowSize !== null && windowSize > 0) {
    contextPercent = Math.min(100, Math.max(0, Math.round((used / windowSize) * 100)));
    contextText = `上下文 估算 ${Math.round(used).toLocaleString()} / ${Math.round(windowSize).toLocaleString()} (${contextPercent}%)`;
  } else if (used !== null) {
    contextText = `上下文 估算 ${Math.round(used).toLocaleString()} / 未知`;
  }

  const task = input.usage?.task;
  const calls = finiteNumber(task?.calls) ?? 0;
  const incomplete = finiteNumber(task?.incomplete) ?? 0;
  const inputTokens = finiteNumber(task?.inputTokens);
  const outputTokens = finiteNumber(task?.outputTokens);
  const cachedTokens = finiteNumber(task?.cachedInputTokens);

  let tokensText = 'Token 未知';
  let tokensNote = '暂无已报告用量';
  if (calls > 0) {
    if (inputTokens === null && outputTokens === null) {
      tokensText = 'Token 未知';
      tokensNote = `${calls} 次请求未返回 Token 计数`;
    } else {
      const cachePart = cachedTokens !== null ? ` · 缓存 ${formatCount(cachedTokens)}` : '';
      const partialTag = incomplete > 0 ? '（部分缺失）' : '';
      tokensText = `Token 输入 ${formatCount(inputTokens)} / 输出 ${formatCount(outputTokens)}${cachePart}${partialTag}`;
      tokensNote = incomplete > 0 ? `${incomplete}/${calls} 次请求缺少完整用量` : `${calls} 次请求已完整报告`;
    }
  } else if (task) {
    tokensText = 'Token 未知';
    tokensNote = '当前任务尚无模型请求';
  }

  const rawCost = task?.cost ?? input.usage?.cost;
  let costText = '费用 未知';
  let costIsEstimate = false;
  if (typeof rawCost === 'number' && Number.isFinite(rawCost)) {
    costText = `费用 $${rawCost.toFixed(4)}`;
  } else if (rawCost && typeof rawCost === 'object') {
    const costObj = rawCost as {amount?: unknown; currency?: unknown; estimated?: unknown};
    const amount = finiteNumber(costObj.amount);
    if (amount !== null) {
      const currency = typeof costObj.currency === 'string' && costObj.currency ? costObj.currency : 'USD';
      costIsEstimate = Boolean(costObj.estimated);
      costText = `费用 ${costIsEstimate ? '估算 ' : ''}${currency === 'USD' ? '$' : currency + ' '}${amount.toFixed(4)}`;
    }
  }

  return {contextText, contextPercent, tokensText, tokensNote, costText, costIsEstimate};
}
