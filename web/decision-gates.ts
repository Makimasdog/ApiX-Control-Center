import {decisionGatesView, type DecisionGateList, type GateFilter} from './decision-gate-view.js';
import {publishGateCount, readGateCount, subscribeGateCount} from './decision-gate-store.js';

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
let state = {
  expanded: false,
  focusedKey: null as string | null,
  filter: {kind: 'all', query: ''} as GateFilter,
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

async function request(path: string, body?: unknown) {
  const response = await fetch(path, body === undefined ? undefined : {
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
      state = {...state, expanded: false, focusedKey: null, responding: null, answerError: null, drafts: {}, notice: null, filter: {kind: 'all', query: ''}, stale: null, error: null, loading: true, lastGood: null};
    }
    projectId = next;
    localStorage.setItem('apix.decision-gate.project', projectId);
    const view = await request(`/api/projects/${encodeURIComponent(projectId)}/decision-gates`) as DecisionGateList;
    const signature = JSON.stringify([view.attentionCount, view.folds, view.visible.map(gate => [gate.id, gate.state, gate.version])]);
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

/** 跳到任务详情：切到「子代理与任务」页，等列表渲染出来再派发打开事件 */
let jumping = false;
function jumpToTask(taskId: string) {
  if (jumping) return;
  jumping = true;
  state.notice = null;
  document.querySelector<HTMLButtonElement>('[data-page-target="missions"]')?.click();
  let tries = 0;
  const fire = () => {
    // 只在任务页里找按钮：决策门面板自己也有 data-open-task，全局查会点回自己形成循环
    const scope = document.querySelector('#page-missions') ?? document;
    const target = scope.querySelector(`[data-open-task="${CSS.escape(taskId)}"],[data-view-task="${CSS.escape(taskId)}"]`);
    if (target) {
      document.dispatchEvent(new CustomEvent('apix:open-task', {detail: taskId}));
      jumping = false;
      return;
    }
    if (++tries < 8) { window.setTimeout(fire, 250); return; }
    jumping = false;
    state.notice = `任务 ${taskId.slice(0, 8)} 的页面还没准备好，稍后可在「子代理与任务」里查看`;
    render();
  };
  window.setTimeout(fire, 120);
}

panel.addEventListener('click', event => {
  const target = event.target as Element;
  const answerButton = target.closest<HTMLElement>('[data-gate-answer]');
  if (answerButton?.dataset.gateAnswer && answerButton.dataset.gateValue) {
    void answer(answerButton.dataset.gateAnswer, answerButton.dataset.gateValue);
    return;
  }
  const resolveButton = target.closest<HTMLElement>('[data-gate-resolve]');
  if (resolveButton?.dataset.gateResolve) { void resolveGate(resolveButton.dataset.gateResolve); return; }
  const jump = target.closest<HTMLElement>('[data-open-task]');
  if (jump?.dataset.openTask) { jumpToTask(jump.dataset.openTask); return; }
  if (target.closest('[data-gate-retry]')) { lastSignature = ''; void refresh(true); return; }
  if (target.closest('[data-gate-clear]')) {
    state.filter = {kind: 'all', query: ''};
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
  document.addEventListener('apix:select-project', event => {
    const selected = String((event as CustomEvent).detail ?? '');
    if (!selected) return;
    projectId = selected;
    localStorage.setItem('apix.decision-gate.project', projectId);
    lastSignature = '';
    void refresh(true);
  });
  document.addEventListener('apix:history-changed', () => { lastSignature = ''; void refresh(true); });
  document.querySelector('#coord-project')?.addEventListener('change', () => { lastSignature = ''; void refresh(true); });
  document.addEventListener('click', event => {
    if ((event.target as Element).closest('[data-page-target="coordinator"]')) { lastSignature = ''; void refresh(true); }
  });
  window.setInterval(() => { if (pageActive()) void refresh(); }, 15000);
}

mount();
if (!mounted) document.addEventListener('DOMContentLoaded', mount, {once: true});
void refresh(true);
