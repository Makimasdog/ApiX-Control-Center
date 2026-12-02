import {html} from './html.js';

/**
 * 决策门渲染 - 纯函数，输入待办投影，输出 HTML 字符串
 *
 * 从 DOM 与网络里拆出来单独放，是为了能直接断言排序、折叠与转义，
 * 不用起浏览器（协作页的其它视图也是这个模式）。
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

export const KIND_LABEL: Record<string, string> = {
  approval: '需要批准', question: '需要回答', blocked: '被阻塞', stalled: '运行失联', failure: '连续失败',
};
const KIND_ORDER = ['approval', 'question', 'blocked', 'stalled', 'failure'];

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

function gateRow(gate: DecisionGate, now: number): string {
  const answered = gate.state === 'answered';
  const options = gate.options.map(option => html`<button type="button" class="outline-button" data-gate-answer="${gate.id}" data-gate-value="${option}">${option}${option === gate.recommend ? ' · 推荐' : ''}</button>`).join('');
  const status = answered ? `已回答：${gate.answer ?? ''} · 等你确认` : `已提醒 ${gate.attempts} 次${gate.givenUp ? ' · 已停止提醒' : ''}`;
  // 已回答的门只留「已处理」，避免重复回答
  const actions = answered
    ? html`<button type="button" class="text-action" data-gate-resolve="${gate.id}">确认并收起</button>`
    : options + html`<form class="decision-gate-free" data-gate-free="${gate.id}">
        <input name="answer" aria-label="自由回答" placeholder="或输入你的决定" maxlength="500" required>
        <button type="submit" class="primary-button">回答</button>
      </form>
      <button type="button" class="text-action" data-gate-resolve="${gate.id}">已处理</button>`;
  return html`<article class="decision-gate" data-gate="${gate.id}">
    <div class="decision-gate-main">
      <span class="decision-gate-kind kind-${gate.kind}">${KIND_LABEL[gate.kind] ?? gate.kind}</span>
      <strong>${gate.title}</strong>
      <small>${gate.source} · ${timeAgo(gate.createdAt, now)} · ${status}</small>
    </div>
    <div class="decision-gate-actions">` + actions + html`</div>
  </article>`;
}

/** 面板 HTML：标题 + 计数徽标 + 可见行 + 折叠区 */
export function decisionGatesView(view: DecisionGateList, now = Date.now()): string {
  const rows = sortDecisionGates(view.visible);
  const badge = view.attentionCount
    ? html`<span class="decision-gates-count" aria-label="${view.attentionCount} 条待处理">${view.attentionCount}</span>`
    : '';
  const muted = view.muted
    ? html`<p class="decision-gates-muted">这个项目设置了「不打扰」，决策仍记录在案，可在项目设置里改回。</p>`
    : '';
  const body = rows.length ? rows.map(gate => gateRow(gate, now)).join('') : html`<p class="decision-gates-empty">没有需要你处理的决策。</p>`;
  const folded = view.folds
    ? html`<details class="decision-gates-folded"><summary>还有 ${view.folds} 条已折叠</summary>` + sortDecisionGates(view.hidden).map(gate => gateRow(gate, now)).join('') + '</details>'
    : '';
  const head = html`<div class="decision-gates-head"><h2>待你拍板</h2>` + badge + html`<p>员工卡在权限、方案或失败重试时，会集中出现在这里；回答后对应任务会重新评估。</p></div>`;
  return head + muted + body + folded;
}
