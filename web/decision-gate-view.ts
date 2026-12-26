import {escapeHtml as esc} from './html.js';
import {gateOptionLabel, gateReasonText} from './task-recovery-model.js';

/**
 * 决策门渲染 - 纯函数，输入待办投影，输出 HTML 字符串
 * 展示约定：自然语言原因 + 可折叠技术详情 + 就地可执行动作 + 筛选本人需处理 / 已结束归档。
 */
export interface DecisionGate {
  id: string; kind: string; source: string; title: string; body: Record<string, unknown>;
  options: string[]; recommend: string | null; taskId: string | null; runId?: string | null; state: string;
  attempts: number; answer: string | null; answeredBy: string | null; answerNote?: string | null; givenUp: boolean;
  version: number; createdAt: string; decidedAt: string | null; updatedAt?: string; readAt?: string | null;
}

export interface DecisionGateList {
  attentionCount: number; total: number; visible: DecisionGate[]; hidden: DecisionGate[]; folds: number;
  muted?: boolean; confirmCount?: number; policy: {tell: string; foldCap: number};
  closed?: DecisionGate[]; unreadCount?: number; archivedCount?: number;
}

export type GateScope = 'mine' | 'all' | 'unread' | 'archive';
export interface GateFilter { kind: string; query: string; scope?: GateScope }

export interface ViewOptions {
  now?: number;
  cap?: number;
  focusedKey?: string | null;
  expanded?: boolean;
  stale?: { at: string; message: string } | null;
  error?: string | null;
  loading?: boolean;
  responding?: string | null;
  answerError?: { id: string; message: string } | null;
  drafts?: Record<string, string>;
  notice?: string | null;
  gateMessages?: Record<string, string>;
  filter?: GateFilter;
}

export const KIND_LABEL: Record<string, string> = {
  approval: '需要批准', question: '需要回答', blocked: '被阻塞', stalled: '运行失联', failure: '连续失败',
};
const KIND_ORDER = ['approval', 'question', 'blocked', 'stalled', 'failure'];
const DEFAULT_CAP = 5;

export function sortDecisionGates(gates: DecisionGate[]): DecisionGate[] {
  return [...gates].sort((left, right) => {
    const rank = KIND_ORDER.indexOf(left.kind) - KIND_ORDER.indexOf(right.kind);
    return rank !== 0 ? rank : Date.parse(left.createdAt) - Date.parse(right.createdAt);
  });
}

export function timeAgo(value: string, now = Date.now()): string {
  const minutes = Math.max(0, Math.round((now - Date.parse(value)) / 60_000));
  if (minutes < 1) return '刚刚';
  if (minutes < 60) return minutes + ' 分钟前';
  const hours = Math.round(minutes / 60);
  if (hours < 24) return hours + ' 小时前';
  return Math.round(hours / 24) + ' 天前';
}

export function foldGates(gates: DecisionGate[], options: { cap?: number; focusedKey?: string | null; expanded?: boolean } = {}) {
  const ordered = sortDecisionGates(gates);
  const approvals = ordered.filter(gate => gate.kind === 'approval').length;
  const cap = Math.max(1, options.cap ?? DEFAULT_CAP);
  const shown = Math.max(cap, approvals);
  if (options.expanded || ordered.length <= shown) return {ordered, visible: ordered, hidden: [] as DecisionGate[], folds: 0};
  let visible = ordered.slice(0, shown);
  const focused = options.focusedKey ? ordered.find(gate => gate.id === options.focusedKey) : null;
  if (focused && !visible.includes(focused)) visible = [...visible, focused];
  let hidden = ordered.filter(gate => !visible.includes(gate));
  if (hidden.length === 1) {
    visible = ordered;
    hidden = [];
  }
  return {ordered, visible, hidden, folds: hidden.length};
}

export function guardHidden(visible: DecisionGate[], hidden: DecisionGate[], focusedKey?: string | null) {
  let nextVisible = [...visible];
  let nextHidden = [...hidden];
  if (focusedKey) {
    const target = nextHidden.find(gate => gate.id === focusedKey);
    if (target) {
      nextVisible = [...nextVisible, target];
      nextHidden = nextHidden.filter(gate => gate.id !== focusedKey);
    }
  }
  if (nextHidden.length === 1) {
    nextVisible = [...nextVisible, ...nextHidden];
    nextHidden = [];
  }
  return {visible: sortDecisionGates(nextVisible), hidden: sortDecisionGates(nextHidden), folds: nextHidden.length};
}

export function searchTerms(query: string): string[] {
  return String(query ?? '').trim().toLowerCase().split(/\s+/).filter(Boolean);
}

export function matchGate(gate: DecisionGate, query: string): boolean {
  const terms = searchTerms(query);
  if (!terms.length) return true;
  const text = [gate.title, gate.source, gate.kind, KIND_LABEL[gate.kind] ?? '', gate.id, gate.taskId ?? ''].join(' ').toLowerCase();
  return terms.every(term => text.includes(term));
}

export function filterGates(gates: DecisionGate[], filter: GateFilter = {kind: 'all', query: ''}): DecisionGate[] {
  const scope = filter.scope ?? 'all';
  return gates.filter(gate => {
    if (filter.kind !== 'all' && gate.kind !== filter.kind) return false;
    if (scope === 'mine' && gate.state !== 'open') return false;
    if (scope === 'unread' && (gate.state !== 'open' || Boolean(gate.readAt))) return false;
    return matchGate(gate, filter.query);
  });
}

function safeBodySummary(body: Record<string, unknown>): string {
  try {
    const text = JSON.stringify(body);
    return text.length > 600 ? text.slice(0, 600) + '…' : text;
  } catch { return ''; }
}

/** 工作流审批门卡片要能区分属于哪份计划/目标，不能只看同名标题（ISS-019.3）。 */
function gatePlanSummary(gate: DecisionGate): string {
  const runName = typeof gate.body.runName === 'string' ? gate.body.runName.trim() : '';
  const goal = typeof gate.body.goal === 'string' ? gate.body.goal.trim() : '';
  const planId = typeof gate.body.planId === 'string' ? gate.body.planId : '';
  if (!runName && !goal && !planId) return '';
  const label = runName || (planId ? '计划 ' + planId.slice(0, 8) : '工作流计划');
  return '<p class="decision-gate-plan" data-gate-plan="' + esc(planId || runName) + '">计划：' + esc(label)
    + (goal ? ' · 目标：' + esc(goal) : '') + '</p>';
}

function techDetails(gate: DecisionGate): string {
  return '<details class="decision-gate-tech"><summary>技术详情</summary><dl>'
    + '<div><dt>Gate / 类型</dt><dd><code>' + esc(gate.id) + '</code> · ' + esc(gate.kind) + '</dd></div>'
    + '<div><dt>来源 / 状态</dt><dd>' + esc(gate.source) + ' · ' + esc(gate.state) + '</dd></div>'
    + (gate.taskId ? '<div><dt>Task ID</dt><dd><code>' + esc(gate.taskId) + '</code></dd></div>' : '')
    + (gate.runId ? '<div><dt>Run ID</dt><dd><code>' + esc(gate.runId) + '</code></dd></div>' : '')
    + '<div><dt>投影参数</dt><dd><code>' + esc(safeBodySummary(gate.body)) + '</code></dd></div>'
    + '</dl></details>';
}

function gateRow(gate: DecisionGate, now: number, options: ViewOptions): string {
  const answered = gate.state === 'answered';
  const responding = options.responding === gate.id;
  const failure = options.answerError?.id === gate.id ? options.answerError.message : null;
  const optionButtons = gate.options.map(option =>
    '<button type="button" class="outline-button" data-gate-answer="' + esc(gate.id) + '" data-gate-value="' + esc(option) + '"' + (responding ? ' disabled' : '') + '>'
    + (gateOptionLabel(option) === option ? esc(option) : esc(gateOptionLabel(option)) + '（' + esc(option) + '）') + (option === gate.recommend ? ' · 推荐' : '') + '</button>').join('');
  const status = answered
    ? '已回答：' + (gate.answer ?? '') + ' · 等你确认收起'
    : (gate.readAt ? '已读提醒 · ' : '已提醒 ' + gate.attempts + ' 次 · ') + (gate.givenUp ? '已停止提醒' : '提醒进行中');
  const actions = answered
    ? '<button type="button" class="text-action" data-gate-resolve="' + esc(gate.id) + '"' + (responding ? ' disabled' : '') + '>确认并收起</button>'
    : optionButtons
      + '<form class="decision-gate-free" data-gate-free="' + esc(gate.id) + '">'
      + '<input name="answer" aria-label="自由回答" placeholder="或输入你的决定（同意 / 拒绝 / 具体答复）" maxlength="500" required value="' + esc(options.drafts?.[gate.id] ?? '') + '"' + (responding ? ' disabled' : '') + '>'
      + '<button type="submit" class="primary-button"' + (responding ? ' disabled' : '') + '>' + (responding ? '处理中…' : '回答') + '</button>'
      + '</form>'
      + '<button type="button" class="text-action" data-gate-resolve="' + esc(gate.id) + '"' + (responding ? ' disabled' : '') + '>已处理</button>';
  const recoveryKinds = ['failure', 'stalled', 'blocked'].includes(gate.kind);
  const taskActions = !answered && gate.taskId
    ? '<div class="decision-gate-task-actions" role="group" aria-label="就地处理任务">'
      + '<button type="button" class="outline-button" data-gate-task-verify="' + esc(gate.taskId) + '" data-gate-row="' + esc(gate.id) + '"' + (responding ? ' disabled' : '') + '>核实状态</button>'
      + (recoveryKinds ? '<button type="button" class="outline-button" data-gate-task-stop="' + esc(gate.taskId) + '"' + (responding ? ' disabled' : '') + '>确认已停止并结束</button>'
        + '<button type="button" class="primary-button" data-gate-task-retry="' + esc(gate.taskId) + '"' + (responding ? ' disabled' : '') + '>就地重试</button>'
        + '<button type="button" class="outline-button" data-gate-task-abandon="' + esc(gate.taskId) + '"' + (responding ? ' disabled' : '') + '>放弃</button>' : '')
      + '<button type="button" class="text-action" data-gate-task-board="' + esc(gate.taskId) + '">' + (gate.kind === 'blocked' ? '冲突定位' : '打开看板') + '</button>'
      // 说明与按钮分开：旧文案「打开看板换 Agent / 更多操作」把三个动作粘成一串（ISS-019.3）。
      + '<span class="decision-gate-hint" data-gate-board-hint>' + (gate.kind === 'blocked' ? '在看板查看冲突文件与依赖' : '在看板里换 Agent 或做更多操作') + '</span>'
      + '</div>'
    : '';
  const jump = gate.taskId
    ? '<button type="button" class="text-action" data-open-task="' + esc(gate.taskId) + '">查看任务</button>'
    : '<span class="decision-gate-hint">在任务页查看</span>';
  const error = failure ? '<p class="decision-gate-error" role="alert">' + esc(failure) + '</p>' : '';
  const rowMessage = options.gateMessages?.[gate.id] ? '<p class="decision-gate-row-note" role="status">' + esc(options.gateMessages[gate.id]) + '</p>' : '';
  return '<article class="decision-gate' + (responding ? ' is-responding' : '') + '" data-gate="' + esc(gate.id) + '" data-gate-focus="' + esc(gate.id) + '" tabindex="0" aria-busy="' + (responding ? 'true' : 'false') + '">'
    + '<div class="decision-gate-main">'
      + '<span class="decision-gate-kind kind-' + esc(gate.kind) + '">' + esc(KIND_LABEL[gate.kind] ?? gate.kind) + '</span>'
      + '<strong>' + esc(gate.title) + '</strong>'
      + '<small>' + esc(gate.source) + ' · ' + esc(timeAgo(gate.createdAt, now)) + ' · ' + esc(status) + '</small>'
    + '</div>'
    + '<p class="decision-gate-reason">' + esc(gateReasonText(gate)) + '</p>'
    + gatePlanSummary(gate)
    + techDetails(gate)
    + error + rowMessage
    + '<div class="decision-gate-actions">' + actions + jump + '</div>'
    + taskActions
    + '</article>';
}

function archiveGateRow(gate: DecisionGate, now: number): string {
  const stateLabel = gate.state === 'expired' ? '已过期' : '已关闭';
  return '<article class="decision-gate is-archived" data-gate="' + esc(gate.id) + '">'
    + '<div class="decision-gate-main">'
      + '<span class="decision-gate-kind">' + stateLabel + '</span>'
      + '<strong>' + esc(gate.title) + '</strong>'
      + '<small>' + esc(KIND_LABEL[gate.kind] ?? gate.kind) + ' · ' + esc(timeAgo(gate.decidedAt ?? gate.updatedAt ?? gate.createdAt, now)) + '结束</small>'
    + '</div>'
    + (gate.answerNote ? '<p class="decision-gate-reason">处理备注：' + esc(gate.answerNote) + '</p>' : '<p class="decision-gate-reason">' + esc(gateReasonText(gate)) + '</p>')
    + techDetails(gate)
    + '</article>';
}

function toolbar(filter: GateFilter, openUnread: number): string {
  const scope = filter.scope ?? 'all';
  const scopes: [GateScope, string][] = [['mine', '本人需处理'], ['all', '全部待处理'], ['unread', '未读提醒'], ['archive', '已结束归档']];
  const scopeOptions = scopes.map(([value, label]) => '<option value="' + value + '"' + (scope === value ? ' selected' : '') + '>' + label + '</option>').join('');
  const options = [['all', '全部类型'], ...KIND_ORDER.map(kind => [kind, KIND_LABEL[kind] ?? kind])]
    .map(([value, label]) => '<option value="' + value + '"' + (filter.kind === value ? ' selected' : '') + '>' + label + '</option>').join('');
  return '<div class="decision-gates-toolbar">'
    + '<label>范围<select data-gate-scope>' + scopeOptions + '</select></label>'
    + '<label>类型<select data-gate-kind>' + options + '</select></label>'
    + '<label>搜索<input type="search" data-gate-search value="' + esc(filter.query) + '" placeholder="标题、来源或任务 ID" maxlength="120"></label>'
    + (scope !== 'archive' ? '<button type="button" class="outline-button" data-gate-read-all' + (openUnread === 0 ? ' data-empty-read="1"' : '') + '>批量标已读</button>' : '')
    + '</div>'
    + '<p class="decision-gates-read-hint">「标已读」只停止重复提醒并收起未读提示，不会替你关闭决策或改变任务状态；处理完的任务会自动从此队列消退并进入已结束归档。</p>';
}

export function decisionGatesView(view: DecisionGateList, optionsOrNow: ViewOptions | number = {}): string {
  const options: ViewOptions = typeof optionsOrNow === 'number' ? {now: optionsOrNow} : optionsOrNow;
  const now = options.now ?? Date.now();
  const filter: GateFilter = options.filter ?? {kind: 'all', query: ''};
  const scope = filter.scope ?? 'all';
  const searching = filter.kind !== 'all' || searchTerms(filter.query).length > 0;

  const badge = view.attentionCount
    ? '<span class="decision-gates-count" aria-label="' + view.attentionCount + ' 条待处理">' + view.attentionCount + '</span>'
    : '';
  const head = '<div class="decision-gates-head"><h2>待你拍板</h2>' + badge + '<p>角色卡在权限、方案或失败重试时集中在这里；已处理事项会自动消退，支持就地恢复、筛选本人需处理与已结束归档。</p></div>'
    + (options.notice ? '<p class="decision-gates-notice" role="status">' + esc(options.notice) + '</p>' : '');

  if (options.error && !view.visible.length) {
    return head + '<div class="decision-gates-error-block" role="alert"><p>读取失败：' + esc(options.error) + '</p><button type="button" class="outline-button" data-gate-retry>重试</button></div>';
  }
  if (options.loading && !view.visible.length) {
    return head + '<p class="decision-gates-loading" role="status">正在读取待办…</p>';
  }
  const stale = options.stale
    ? '<div class="decision-gates-stale" role="alert"><span>刷新失败（' + esc(timeAgo(options.stale.at, now)) + '）：' + esc(options.stale.message) + '。显示的是上次结果。</span><button type="button" class="outline-button" data-gate-retry>重试</button></div>'
    : '';
  const muted = view.muted
    ? '<p class="decision-gates-muted">这个项目设置了「不打扰」，决策仍记录在案，可在项目设置里改回。</p>'
    : '';

  if (scope === 'archive') {
    const archived = filterGates(view.closed ?? [], {kind: filter.kind, query: filter.query, scope: 'all'});
    const body = archived.length
      ? archived.map(gate => archiveGateRow(gate, now)).join('')
      : '<p class="decision-gates-empty">' + (searching ? '没有匹配当前筛选的归档决策。<button type="button" class="text-action" data-gate-clear>清除筛选</button>' : '归档区暂无已结束的决策。') + '</p>';
    return head + stale + toolbar(filter, view.unreadCount ?? 0) + body;
  }

  const filtering = searching || scope !== 'all';
  const fold = filtering
    ? foldGates(filterGates([...view.visible, ...view.hidden], filter), {cap: options.cap ?? view.policy?.foldCap, focusedKey: options.focusedKey, expanded: options.expanded})
    : guardHidden(view.visible, view.hidden, options.focusedKey);
  const body = fold.visible.length
    ? fold.visible.map(gate => gateRow(gate, now, options)).join('')
    : (filtering
      ? '<p class="decision-gates-empty">没有匹配当前筛选的决策。<button type="button" class="text-action" data-gate-clear>清除筛选</button></p>'
      : '<p class="decision-gates-empty">没有需要你处理的决策。</p>');
  const folded = !filtering && fold.folds
    ? '<details class="decision-gates-folded"' + (options.expanded ? ' open' : '') + '><summary>还有 ' + fold.folds + ' 条已折叠</summary>' + sortDecisionGates(fold.hidden).map(gate => gateRow(gate, now, options)).join('') + '</details>'
    : '';
  return head + stale + muted + toolbar(filter, view.unreadCount ?? 0) + body + folded;
}
