import {html} from './html.js';

/**
 * 决策门渲染 - 纯函数，输入待办投影，输出 HTML 字符串
 *
 * 从 DOM 与网络里拆出来单独放，是为了能直接断言排序、折叠、焦点保活、
 * 错误态与搜索，不用起浏览器（协作页的其它视图也是这个模式）。
 *
 * 注意：html`` 会把每个插值转义，嵌套片段必须用字符串拼接，不能当作插值塞进去。
 */
export interface DecisionGate {
  id: string; kind: string; source: string; title: string; body: Record<string, unknown>;
  options: string[]; recommend: string | null; taskId: string | null; state: string;
  attempts: number; answer: string | null; answeredBy: string | null; givenUp: boolean;
  version: number; createdAt: string; decidedAt: string | null;
}

export interface DecisionGateList {
  attentionCount: number; total: number; visible: DecisionGate[]; hidden: DecisionGate[]; folds: number;
  muted?: boolean; confirmCount?: number; policy: {tell: string; foldCap: number};
}

export interface GateFilter { kind: string; query: string }

export interface ViewOptions {
  now?: number;
  /** 折叠上限，默认取投影里的 policy.foldCap */
  cap?: number;
  /** 当前聚焦的行；折叠时必须保活，不能被挤出可见区 */
  focusedKey?: string | null;
  /** 用户是否展开了折叠区 */
  expanded?: boolean;
  /** 有旧数据但这次刷新失败：列表保留，顶部提示 */
  stale?: { at: string; message: string } | null;
  /** 从未成功读到数据 */
  error?: string | null;
  /** 首次加载中（没有任何旧数据时才显示骨架态） */
  loading?: boolean;
  /** 正在回答的 gate id：该行按钮禁用并显示处理中 */
  responding?: string | null;
  /** 行内失败回显，只影响这一行 */
  answerError?: { id: string; message: string } | null;
  /** 尚未提交的行内输入，重绘时按行回填，避免一提交就被清空 */
  drafts?: Record<string, string>;
  /** 面板级提示（例如跳转失败），不针对某一行 */
  notice?: string | null;
  filter?: GateFilter;
}

export const KIND_LABEL: Record<string, string> = {
  approval: '需要批准', question: '需要回答', blocked: '被阻塞', stalled: '运行失联', failure: '连续失败',
};
const KIND_ORDER = ['approval', 'question', 'blocked', 'stalled', 'failure'];
const DEFAULT_CAP = 5;

/** 审批类恒在最前，同类按创建时间升序（老问题先处理） */
export function sortDecisionGates(gates: DecisionGate[]): DecisionGate[] {
  return [...gates].sort((left, right) => {
    const rank = KIND_ORDER.indexOf(left.kind) - KIND_ORDER.indexOf(right.kind);
    return rank !== 0 ? rank : Date.parse(left.createdAt) - Date.parse(right.createdAt);
  });
}

export function timeAgo(value: string, now = Date.now()): string {
  const minutes = Math.max(0, Math.round((now - Date.parse(value)) / 60_000));
  if (minutes < 1) return '刚刚';
  if (minutes < 60) return `${minutes} 分钟前`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours} 小时前`;
  return `${Math.round(hours / 24)} 天前`;
}

/**
 * 折叠：审批行永不折叠且容量随审批数上浮，聚焦行强制保活，从不只隐藏一行
 * 对应 orca 的 needs-you-fold + list-overflow(keep) 两条规则
 */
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
  // 只剩一行就别折叠了：多一次点击只为了看一行，不值
  if (hidden.length === 1) {
    visible = ordered;
    hidden = [];
  }
  return {ordered, visible, hidden, folds: hidden.length};
}

/**
 * 后端已经给了 visible/hidden 划分时直接用，只在补两条保护：
 * 焦点行若落在折叠区就提上来；只剩一行可折叠就并入可见区。
 * 前端不再按自己的规则重折一次，避免和后端 budget 规则打架。
 */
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

/** 搜索词按空白切分；每个词都要命中（AND），而不是任一命中 */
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
  return gates.filter(gate => (filter.kind === 'all' || gate.kind === filter.kind) && matchGate(gate, filter.query));
}

function gateRow(gate: DecisionGate, now: number, options: ViewOptions): string {
  const answered = gate.state === 'answered';
  const responding = options.responding === gate.id;
  const failure = options.answerError?.id === gate.id ? options.answerError.message : null;
  const disabled = responding ? 'disabled' : '';
  const options2 = gate.options.map(option => html`<button type="button" class="outline-button" data-gate-answer="${gate.id}" data-gate-value="${option}" ${disabled}>${option}${option === gate.recommend ? ' · 推荐' : ''}</button>`).join('');
  const status = answered ? `已回答：${gate.answer ?? ''} · 等你确认` : `已提醒 ${gate.attempts} 次${gate.givenUp ? ' · 已停止提醒' : ''}`;
  // 已回答的门只留「已处理」，避免重复回答
  const actions = answered
    ? html`<button type="button" class="text-action" data-gate-resolve="${gate.id}" ${disabled}>确认并收起</button>`
    : options2 + html`<form class="decision-gate-free" data-gate-free="${gate.id}">
        <input name="answer" aria-label="自由回答" placeholder="或输入你的决定" maxlength="500" required value="${options.drafts?.[gate.id] ?? ''}" ${disabled}>
        <button type="submit" class="primary-button" ${disabled}>${responding ? '处理中…' : '回答'}</button>
      </form>
      <button type="button" class="text-action" data-gate-resolve="${gate.id}" ${disabled}>已处理</button>`;
  // 有任务才给入口；没有就去掉可点性，并说明去哪看
  const jump = gate.taskId
    ? html`<button type="button" class="text-action" data-open-task="${gate.taskId}">查看任务</button>`
    : html`<span class="decision-gate-hint">在任务页查看</span>`;
  const error = failure ? html`<p class="decision-gate-error" role="alert">${failure}</p>` : '';
  return html`<article class="decision-gate${responding ? ' is-responding' : ''}" data-gate="${gate.id}" data-gate-focus="${gate.id}" tabindex="0" aria-busy="${responding ? 'true' : 'false'}">
    <div class="decision-gate-main">
      <span class="decision-gate-kind kind-${gate.kind}">${KIND_LABEL[gate.kind] ?? gate.kind}</span>
      <strong>${gate.title}</strong>
      <small>${gate.source} · ${timeAgo(gate.createdAt, now)} · ${status}</small>
    </div>` + error + html`<div class="decision-gate-actions">` + actions + jump + html`</div>
  </article>`;
}

function toolbar(filter: GateFilter): string {
  const options = [['all', '全部'], ...KIND_ORDER.map(kind => [kind, KIND_LABEL[kind] ?? kind])]
    .map(([value, label]) => html`<option value="${value}" ${filter.kind === value ? 'selected' : ''}>${label}</option>`).join('');
  return html`<div class="decision-gates-toolbar">
    <label>类型<select data-gate-kind>${'__OPTIONS__'}</select></label>
    <label>搜索<input type="search" data-gate-search value="${filter.query}" placeholder="标题、来源或任务 ID" maxlength="120"></label>
  </div>`.replace('__OPTIONS__', options);
}

/**
 * 面板 HTML
 * 优先级：错误态（无旧数据）> 静默 > 列表（含 stale 提示）> 空态
 */
export function decisionGatesView(view: DecisionGateList, optionsOrNow: ViewOptions | number = {}): string {
  const options: ViewOptions = typeof optionsOrNow === 'number' ? {now: optionsOrNow} : optionsOrNow;
  const now = options.now ?? Date.now();
  const filter: GateFilter = options.filter ?? {kind: 'all', query: ''};
  const filtering = filter.kind !== 'all' || searchTerms(filter.query).length > 0;
  const fold = filtering
    ? foldGates(filterGates([...view.visible, ...view.hidden], filter), {cap: options.cap ?? view.policy?.foldCap, focusedKey: options.focusedKey})
    : guardHidden(view.visible, view.hidden, options.focusedKey);

  const badge = view.attentionCount
    ? html`<span class="decision-gates-count" aria-label="${view.attentionCount} 条待处理">${view.attentionCount}</span>`
    : '';
  const head = html`<div class="decision-gates-head"><h2>待你拍板</h2>` + badge + html`<p>Agent卡在权限、方案或失败重试时，会集中出现在这里；回答后对应任务会重新评估。</p></div>`
    + (options.notice ? html`<p class="decision-gates-notice" role="status">${options.notice}</p>` : '');

  if (options.error && !view.visible.length) {
    return head + html`<div class="decision-gates-error-block" role="alert"><p>读取失败：${options.error}</p><button type="button" class="outline-button" data-gate-retry>重试</button></div>`;
  }
  if (options.loading && !view.visible.length) {
    return head + html`<p class="decision-gates-loading" role="status">正在读取待办…</p>`;
  }
  const stale = options.stale
    ? html`<div class="decision-gates-stale" role="alert"><span>刷新失败（${timeAgo(options.stale.at, now)}）：${options.stale.message}。显示的是上次结果。</span><button type="button" class="outline-button" data-gate-retry>重试</button></div>`
    : '';
  const muted = view.muted
    ? html`<p class="decision-gates-muted">这个项目设置了「不打扰」，决策仍记录在案，可在项目设置里改回。</p>`
    : '';
  const searched = filter.kind !== 'all' || searchTerms(filter.query).length > 0;
  const body = fold.visible.length
    ? fold.visible.map(gate => gateRow(gate, now, options)).join('')
    : (searched
      ? html`<p class="decision-gates-empty">没有匹配当前筛选的决策。<button type="button" class="text-action" data-gate-clear>清除筛选</button></p>`
      : html`<p class="decision-gates-empty">没有需要你处理的决策。</p>`);
  const folded = fold.folds
    ? html`<details class="decision-gates-folded" ${options.expanded ? 'open' : ''}><summary>还有 ${fold.folds} 条已折叠</summary>` + sortDecisionGates(fold.hidden).map(gate => gateRow(gate, now, options)).join('') + '</details>'
    : '';
  return head + stale + muted + toolbar(filter) + body + folded;
}
