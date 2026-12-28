import {decisionGatesView, type DecisionGateList, type GateFilter} from './decision-gate-view.js';
import {publishGateCount, readGateCount, subscribeGateCount} from './decision-gate-store.js';
import {confirmAction, toast} from './ui.js';

/**
 * 决策门面板 - 协作进度页的「待你拍板」区块
 *
 * 数据来自 /api/projects/:id/decision-gates（计数 + 折叠 + 策略）。
 * 项目来源优先取协作页自己的项目选择器，其次是上次选择，最后取快照里的第一个项目，
 * 避免复制协作页的内部状态。
 *
 * 交互约定：
 * - 折叠保活焦点行；搜索/筛选不把焦点丢掉
 * - 刷新失败保留上次列表并提示，不把已有内容换成错误
 * - 回答进行中禁用该行按钮，失败只回显在那一行
 * - 计数发布到模块级 store，侧边栏徽标只订阅、不自己拉接口
 */
const EMPTY: DecisionGateList = {attentionCount: 0, total: 0, visible: [], hidden: [], folds: 0, policy: {tell: 'needed', foldCap: 5}};
const publisher = Symbol('decision-gate-panel');

const panel = document.createElement('section');
panel.id = 'decision-gate-panel';
panel.className = 'decision-gates';
panel.setAttribute('aria-label', '待你拍板');
panel.hidden = true;

let mounted = false;
let projectId = '';
let lastPublishedProject = '';
let busy = false;
let lastSignature = '';
let searchTimer: number | null = null;
let lastRefreshAt = 0;
let state = {
  expanded: false,
  focusedKey: null as string | null,
  filter: {kind: 'all', query: '', scope: 'mine'} as GateFilter,
  gateMessages: {} as Record<string, string>,
  responding: null as string | null,
  answerError: null as {id: string; message: string} | null,
  drafts: {} as Record<string, string>,
  notice: null as string | null,
  lastGood: null as DecisionGateList | null,
  stale: null as {at: string; message: string} | null,
  error: null as string | null,
  loading: true,
};

function pageActive() {
  return document.querySelector<HTMLElement>('#page-coordinator')?.classList.contains('active-page') === true;
}

function pickProject(): string {
  const selected = document.querySelector<HTMLSelectElement>('#coord-project')?.value;
  if (selected) return selected;
  return localStorage.getItem('apix.decision-gate.project') ?? '';
}

async function resolveProject(): Promise<string> {
  const direct = pickProject();
  if (direct) return direct;
  // 快照的 projects 按创建时间倒序，取最新的一个作为默认。
  // 读失败要抛出去（进错误态），不能和「确实没有项目」混成同一个空串。
  const response = await fetch('/api/snapshot');
  if (!response.ok) throw new Error(`读取项目列表失败（HTTP ${response.status}）`);
  const data = await response.json() as {projects?: {id: string}[]};
  return data.projects?.[0]?.id ?? '';
}

import {launchFetch} from './launch-controls.js';
async function request(path: string, body?: unknown) {
  const response = await launchFetch(path, body === undefined ? undefined : {
    method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify(body),
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error((data as {error?: string}).error ?? `HTTP ${response.status}`);
  return data;
}

/** 重绘时尽量把焦点放回原处，搜索框还要把光标停在末尾 */
function render() {
  const active = document.activeElement as HTMLElement | null;
  const searchValue = state.filter.query;
  const focusSearch = active?.matches?.('[data-gate-search]') === true;
  const focusKind = active?.matches?.('[data-gate-kind]') === true;
  const focusedRow = active?.getAttribute?.('data-gate-focus') ?? null;
  const view = state.lastGood ?? EMPTY;
  panel.innerHTML = decisionGatesView(view, {
    now: Date.now(),
    focusedKey: state.focusedKey,
    expanded: state.expanded,
    stale: state.stale,
    error: state.error,
    loading: state.loading,
    responding: state.responding,
    answerError: state.answerError,
    drafts: state.drafts,
    notice: state.notice,
    gateMessages: state.gateMessages,
    filter: state.filter,
  });
  if (focusSearch) {
    const input = panel.querySelector<HTMLInputElement>('[data-gate-search]');
    if (input) {
      input.focus();
      input.value = searchValue;
      input.setSelectionRange(searchValue.length, searchValue.length);
    }
  } else if (focusKind) {
    panel.querySelector<HTMLSelectElement>('[data-gate-kind]')?.focus();
  } else if (focusedRow) {
    panel.querySelector<HTMLElement>(`[data-gate-focus="${CSS.escape(focusedRow)}"]`)?.focus();
  }
}

function publish(count: number | null) {
  if (!projectId) return;
  lastPublishedProject = projectId;
  publishGateCount(projectId, publisher, count);
  paintBadge();
}

const badge = document.querySelector<HTMLElement>('#decision-gate-badge');
function paintBadge() {
  if (!badge) return;
  const count = lastPublishedProject ? readGateCount(lastPublishedProject) : null;
  badge.hidden = !count;
  badge.textContent = count ? String(count) : '';
  badge.setAttribute('aria-label', count ? `${count} 条待你拍板` : '没有待你拍板');
}
subscribeGateCount(paintBadge);

async function refresh(force = false) {
  // 用户操作触发的刷新（force）要能穿过 busy：answer() 里正持有 busy
  if (busy && !force) return;
  try {
    // 连项目都解析不出时也要走错误态，不能让面板静默消失
    const next = await resolveProject();
    if (!next) { panel.hidden = true; state.loading = false; return; }
    if (!force && next === projectId && !pageActive()) return;
    if (next !== projectId) {
      // 切项目就清掉上一个项目的临时状态，并让旧项目的计数退场，避免徽标显示别人的数
      if (projectId) publishGateCount(projectId, publisher, null);
      state = {...state, expanded: false, focusedKey: null, responding: null, answerError: null, drafts: {}, gateMessages: {}, notice: null, filter: {kind: 'all', query: '', scope: 'mine'}, stale: null, error: null, loading: true, lastGood: null};
    }
    projectId = next;
    localStorage.setItem('apix.decision-gate.project', projectId);
    lastRefreshAt = Date.now();
    const view = await request(`/api/projects/${encodeURIComponent(projectId)}/decision-gates?includeClosed=1`) as DecisionGateList;
    const signature = JSON.stringify([view.attentionCount, view.folds, view.visible.map(gate => [gate.id, gate.state, gate.version, gate.readAt]), (view.closed ?? []).map(gate => gate.id)]);
    state.lastGood = view;
    state.stale = null;
    state.error = null;
    state.loading = false;
    // 已经消失的门不再留着草稿，避免会话内缓慢堆积
    const alive = new Set([...view.visible, ...view.hidden].map(gate => gate.id));
    for (const id of Object.keys(state.drafts)) if (!alive.has(id)) delete state.drafts[id];
    publish(view.attentionCount);
    panel.hidden = false;
    // 用户正在面板里输入时不重绘，避免打断
    if (!force && signature === lastSignature && panel.contains(document.activeElement)) return;
    lastSignature = signature;
    render();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (state.lastGood) state.stale = {at: new Date().toISOString(), message};
    else state.error = message;
    state.loading = false;
    // 刷新失败不改变计数：屏幕上还是上次那份列表
    panel.hidden = false;
    render();
  }
}

/** 后端用 200 + reason 表达"业务上没接受"，这里翻译成人话 */
function reasonText(reason?: string) {
  switch (reason) {
    case 'unrecognized': return '这句没能识别成明确结论，请点选项或写明同意 / 拒绝';
    case 'already-decided': return '这条已经被处理过了，刷新后可见结果';
    case 'stale': return '内容已变化，请刷新后重试';
    case 'empty-answer': return '回答不能为空';
    case 'raced': return '刚好被别人处理了，刷新后可见结果';
    default: return '这次没有提交成功，请重试';
  }
}

async function answer(id: string, decision: string) {
  if (busy) return;
  busy = true;
  state.responding = id;
  state.answerError = null;
  state.notice = null;
  panel.classList.add('is-busy');
  render();
  try {
    const result = await request(`/api/decision-gates/${encodeURIComponent(id)}/answer`, {decision, answeredBy: 'person'}) as {changed?: boolean; reason?: string};
    if (result && result.changed === false) throw new Error(reasonText(result.reason));
    delete state.drafts[id];
    state.responding = null; // 先清，refresh 画新列表时不会闪一帧『处理中』
    lastSignature = '';
    await refresh(true);
  } catch (error) {
    state.answerError = {id, message: error instanceof Error ? error.message : String(error)};
  } finally {
    state.responding = null;
    busy = false;
    panel.classList.remove('is-busy');
    // 无条件重绘：成功路径也要把「处理中」收回
    render();
  }
}

async function resolveGate(id: string) {
  if (busy) return;
  busy = true;
  state.responding = id;
  state.answerError = null;
  state.notice = null;
  panel.classList.add('is-busy');
  render();
  try {
    const result = await request(`/api/decision-gates/${encodeURIComponent(id)}/resolve`, {answeredBy: 'person', note: '已处理'}) as {changed?: boolean; reason?: string};
    if (result && result.changed === false) throw new Error(reasonText(result.reason));
    delete state.drafts[id];
    state.responding = null; // 先清，refresh 画新列表时不会闪一帧『处理中』
    lastSignature = '';
    await refresh(true);
  } catch (error) {
    state.answerError = {id, message: error instanceof Error ? error.message : String(error)};
  } finally {
    state.responding = null;
    busy = false;
    panel.classList.remove('is-busy');
    render();
  }
}

async function markAllRead(): Promise<void> {
  if (busy) return;
  busy = true;
  state.notice = null;
  render();
  try {
    if (!projectId) projectId = await resolveProject();
    const result = await request(`/api/projects/${encodeURIComponent(projectId)}/decision-gates/read`, {all: true}) as {changed?: number};
    state.notice = result.changed
      ? `已将 ${result.changed} 条未读提醒标为已读（仅停止重复提醒，决策仍待你处理）。`
      : '当前没有未读提醒需要标记。';
    lastSignature = '';
    await refresh(true);
  } catch (error) {
    state.notice = error instanceof Error ? error.message : String(error);
  } finally {
    busy = false;
    render();
  }
}

type GateTaskOp = 'verify' | 'stop' | 'retry' | 'abandon';

async function runTaskGateOp(op: GateTaskOp, taskId: string, gateId: string): Promise<void> {
  if (busy || !taskId) return;
  if (op !== 'verify') {
    const copy = op === 'stop'
      ? {title: '确认原进程已停止并结束', message: '系统不会仅凭失联假定停止，也不会按 PID 强杀。\n\n确认后该任务安全结束并退入历史归档、关闭关联决策门并解锁旧直聊。请确认你已人工核实进程已停止。', confirmLabel: '确认已停止并结束'}
      : op === 'retry'
        ? {title: '就地重试任务', message: '将按当前工作区恢复指纹、权限与审批规则重新发起任务；不会重放旧指导消息。\n\n若原进程状态未知，确认即表示你已确认原进程已停止。', confirmLabel: '确认重试'}
        : {title: '放弃任务', message: '放弃后任务标记为已取消并退入历史归档，相关决策提醒同步消退。若原进程状态未知，确认即表示已核实原进程已停止。', confirmLabel: '确认放弃'};
    if (!await confirmAction(copy)) return;
  }
  if (busy) return;
  busy = true;
  state.responding = gateId || taskId;
  state.answerError = null;
  state.notice = null;
  render();
  const action = op === 'stop' ? 'confirm-stopped' : op;
  try {
    const result = await request(`/api/tasks/${encodeURIComponent(taskId)}/recovery-action`, {
      action,
      ...(op !== 'verify' ? {confirmedStopped: true} : {}),
    }) as {message?: string; changed?: boolean};
    const message = result.message || '操作已完成';
    state.gateMessages = {...state.gateMessages, [gateId]: message};
    state.notice = message;
    toast(message.slice(0, 90));
    lastSignature = '';
    document.dispatchEvent(new CustomEvent('apix:decision-gates-changed'));
    await refresh(true);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (gateId) state.answerError = {id: gateId, message};
    else state.notice = message;
    toast(message);
  } finally {
    state.responding = null;
    busy = false;
    panel.classList.remove('is-busy');
    render();
  }
}

panel.addEventListener('click', event => {
  const target = event.target as Element;
  const readAll = target.closest('[data-gate-read-all]');
  if (readAll) { void markAllRead(); return; }
  const verifyBtn = target.closest<HTMLElement>('[data-gate-task-verify]');
  if (verifyBtn?.dataset.gateTaskVerify) { void runTaskGateOp('verify', verifyBtn.dataset.gateTaskVerify, verifyBtn.dataset.gateRow ?? ''); return; }
  const stopBtn = target.closest<HTMLElement>('[data-gate-task-stop]');
  if (stopBtn?.dataset.gateTaskStop) { void runTaskGateOp('stop', stopBtn.dataset.gateTaskStop, stopBtn.closest<HTMLElement>('[data-gate]')?.dataset.gate ?? ''); return; }
  const retryTaskBtn = target.closest<HTMLElement>('[data-gate-task-retry]');
  if (retryTaskBtn?.dataset.gateTaskRetry) { void runTaskGateOp('retry', retryTaskBtn.dataset.gateTaskRetry, retryTaskBtn.closest<HTMLElement>('[data-gate]')?.dataset.gate ?? ''); return; }
  const abandonBtn = target.closest<HTMLElement>('[data-gate-task-abandon]');
  if (abandonBtn?.dataset.gateTaskAbandon) { void runTaskGateOp('abandon', abandonBtn.dataset.gateTaskAbandon, abandonBtn.closest<HTMLElement>('[data-gate]')?.dataset.gate ?? ''); return; }
  const boardBtn = target.closest<HTMLElement>('[data-gate-task-board]');
  if (boardBtn?.dataset.gateTaskBoard) {
    event.stopPropagation();
    document.dispatchEvent(new CustomEvent('apix:board-select-task', {detail: {taskId: boardBtn.dataset.gateTaskBoard, projectId}}));
    return;
  }
  const answerButton = target.closest<HTMLElement>('[data-gate-answer]');
  if (answerButton?.dataset.gateAnswer && answerButton.dataset.gateValue) {
    void answer(answerButton.dataset.gateAnswer, answerButton.dataset.gateValue);
    return;
  }
  const resolveButton = target.closest<HTMLElement>('[data-gate-resolve]');
  if (resolveButton?.dataset.gateResolve) { void resolveGate(resolveButton.dataset.gateResolve); return; }
  const jump = target.closest<HTMLElement>('[data-open-task]');
  if (jump?.dataset.openTask) {
    event.stopPropagation();
    document.dispatchEvent(new CustomEvent('apix:board-select-task', {detail: {taskId: jump.dataset.openTask, projectId}}));
    return;
  }
  if (target.closest('[data-gate-retry]')) { lastSignature = ''; void refresh(true); return; }
  if (target.closest('[data-gate-clear]')) {
    state.filter = {kind: 'all', query: '', scope: state.filter.scope === 'archive' ? 'mine' : 'all'};
    state.expanded = false;
    render();
  }
});
panel.addEventListener('submit', event => {
  const form = event.target as HTMLFormElement;
  if (!form.dataset.gateFree) return;
  event.preventDefault();
  const value = String(new FormData(form).get('answer') ?? '').trim();
  if (!value) return;
  void answer(form.dataset.gateFree, value);
});
panel.addEventListener('focusin', event => {
  const row = (event.target as Element).closest<HTMLElement>('[data-gate-focus]');
  state.focusedKey = row?.dataset.gateFocus ?? null;
});
panel.addEventListener('change', event => {
  const select = event.target as HTMLSelectElement;
  if (select.matches('[data-gate-scope]')) {
    state.filter = {...state.filter, scope: select.value as GateFilter['scope']};
    state.expanded = false;
    render();
    return;
  }
  if (!select.matches('[data-gate-kind]')) return;
  state.filter = {...state.filter, kind: select.value};
  state.expanded = false;
  render();
});
panel.addEventListener('input', event => {
  const input = event.target as HTMLInputElement;
  // 行内自由回答：边打边存草稿，重绘（心跳、回答别的行）时按行回填，不会一提交就丢
  if (input.closest('[data-gate-free]') && input.name === 'answer') {
    const form = input.closest<HTMLFormElement>('[data-gate-free]');
    if (form?.dataset.gateFree) state.drafts[form.dataset.gateFree] = input.value;
    return;
  }
  if (!input.matches('[data-gate-search]')) return;
  const value = input.value;
  if (searchTimer !== null) window.clearTimeout(searchTimer);
  // 输入时不立刻重绘，避免每敲一个字都把焦点挪走
  searchTimer = window.setTimeout(() => {
    searchTimer = null;
    state.filter = {...state.filter, query: value};
    state.expanded = false;
    render();
  }, 150);
});
// 折叠区展开/收起走原生 details，这里只记录状态，方便下次重绘保持
panel.addEventListener('toggle', event => {
  const details = event.target as HTMLDetailsElement;
  if (details.classList.contains('decision-gates-folded')) state.expanded = details.open;
}, true);

function mount() {
  if (mounted) return;
  const root = document.querySelector<HTMLElement>('#page-coordinator');
  if (!root) return;
  const anchor = root.querySelector('#coord-empty');
  if (anchor) anchor.before(panel); else root.prepend(panel);
  mounted = true;
  document.addEventListener('apix:project-selected', event => {
    const selected = String((event as CustomEvent).detail ?? '');
    if (!selected) return;
    projectId = selected;
    localStorage.setItem('apix.decision-gate.project', projectId);
    lastSignature = '';
    void refresh(true);
  });
  document.addEventListener('apix:history-changed', () => { lastSignature = ''; void refresh(true); });
  document.addEventListener('apix:decision-gates-changed', () => { lastSignature = ''; void refresh(true); });
  document.addEventListener('apix:snapshot', () => {
    if (!pageActive()) return;
    if (Date.now() - lastRefreshAt > 3000) void refresh();
  });
  document.querySelector('#coord-project')?.addEventListener('change', () => { lastSignature = ''; void refresh(true); });
  document.addEventListener('click', event => {
    if ((event.target as Element).closest('[data-page-target="coordinator"]')) { lastSignature = ''; void refresh(true); }
  });
  window.setInterval(() => { if (pageActive()) void refresh(); }, 15000);
}

mount();
if (!mounted) document.addEventListener('DOMContentLoaded', mount, {once: true});
void refresh(true);
