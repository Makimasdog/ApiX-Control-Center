/**
 * run-group-view.ts - 过程组渲染
 *
 * 所属层级：Web 界面 / 展示
 * 核心功能：把 groupRunEvents 的结果渲染成可展开过程组；异常与投递常驻可见。
 * 约束：投递与异常不用 <details> 包裹；事件条数写在 data-event-count 上，便于守恒断言。
 */
import {html} from './html.js';
import type {RunGroup, RunGrouping} from './agent-run-model.js';

export interface RunGroupViewOptions {
  openIds?: Set<string>;
}

function groupClasses(group: RunGroup): string {
  return `run-group run-group--${group.kind}${group.error ? ' is-error' : ''}${group.running ? ' is-running' : ''}`;
}

function groupHeader(group: RunGroup): string {
  return html`<span class="run-group-title">${group.title}</span><span class="run-group-summary">${group.summary}</span><span class="run-group-count">${group.count} 条</span>` + (group.status ? html`<span class="run-group-status">${group.status}</span>` : '');
}

export function runGroupsView(result: RunGrouping, options: RunGroupViewOptions = {}): string {
  const open = (group: RunGroup) => group.error || group.running || (options.openIds?.has(group.id) ?? false);
  const body = result.groups.map(group => {
    const header = groupHeader(group);
    if (group.kind === 'delivery' || group.kind === 'error') {
      return html`<article class="${groupClasses(group)}" data-run-group="${group.id}" data-event-count="${group.count}" data-event-ids="${group.eventIds.join(',')}"><header>` + header + html`</header><pre class="run-group-body" tabindex="0" aria-label="${group.title}内容">${group.body}</pre></article>`;
    }
    return html`<details class="${groupClasses(group)}" data-run-group="${group.id}" data-event-count="${group.count}" data-event-ids="${group.eventIds.join(',')}" ${open(group) ? 'open' : ''}><summary>` + header + html`</summary><pre class="run-group-body" tabindex="0" aria-label="${group.title}内容">${group.body}</pre></details>`;
  }).join('');
  const total = html`<p class="run-group-total" role="status">共 ${result.total} 条事件 · ${result.groups.length} 组${result.usageCount ? ` · 用量更新 ${result.usageCount} 条已计入用量条` : ''}</p>`;
  return total + (body || html`<p class="run-group-empty">只有用量更新，暂无可显示的过程事件。</p>`);
}
