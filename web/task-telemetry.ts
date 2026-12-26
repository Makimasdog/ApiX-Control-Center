/**
 * task-telemetry.ts - 工作台就近执行信息条
 *
 * 所属层级：Web 界面
 * 核心功能：在对话输入区上方就近展示当前任务的工具过程、上下文占用、已报告 Token 与费用，
 *           明确区分「估算」「已报告」「未知」，不增加额外轮询请求。
 * 约束：仅消费 assistant.ts 已有会话事件和 /context 响应；不平铺工具敏感参数原文。
 */
import {html} from './html.js';
import {toolResultSucceeded} from './assistant-view.js';
import {formatTelemetrySummary, type ContextTelemetryInput, type ToolStepView} from './task-feedback-model.js';

interface SessionEventLike {
  kind: string;
  body: Record<string, unknown>;
}

export interface TaskTelemetryController {
  updateSession(events: SessionEventLike[], steps?: number, maxSteps?: number): void;
  updateContext(value: ContextTelemetryInput | null): void;
  reset(): void;
}

const MAX_RECENT_TOOLS = 12;

function extractToolSteps(events: SessionEventLike[]): ToolStepView[] {
  const rows: ToolStepView[] = [];
  for (const event of events) {
    if (event.kind !== 'tool_started' && event.kind !== 'tool_result') continue;
    const tool = String(event.body.tool ?? '工具');
    if (event.kind === 'tool_started') {
      rows.push({tool, state: 'running'});
      continue;
    }
    const ok = toolResultSucceeded(event.body);
    const pendingIdx = [...rows].reverse().findIndex(item => item.tool === tool && item.state === 'running');
    if (pendingIdx >= 0) {
      rows[rows.length - 1 - pendingIdx]!.state = ok ? 'ok' : 'failed';
    } else {
      rows.push({tool, state: ok ? 'ok' : 'failed'});
    }
  }
  return rows;
}

export function mountTaskTelemetry(container: HTMLElement, onOpenDetails: () => void): TaskTelemetryController {
  const root = document.createElement('details');
  root.id = 'assistant-telemetry';
  root.className = 'task-telemetry';
  root.innerHTML = html`
    <summary class="task-telemetry-summary" aria-label="当前任务执行信息">
      <span class="task-telemetry-chip" data-telemetry-tools>工具 暂无调用</span>
      <span class="task-telemetry-chip" data-telemetry-context>上下文 未知</span>
      <span class="task-telemetry-chip" data-telemetry-tokens>Token 未知</span>
      <span class="task-telemetry-chip" data-telemetry-cost>费用 未知</span>
      <button type="button" class="text-action task-telemetry-details" data-telemetry-open-details>详细用量</button>
    </summary>
    <div class="task-telemetry-body">
      <div class="task-telemetry-tools-list" data-telemetry-tool-list></div>
      <div class="task-telemetry-meta">
        <span data-telemetry-note>尚未读取任务用量；缺失值显示“未知”，估算值不会冒充实际用量。</span>
      </div>
    </div>`;

  const form = container.querySelector('#assistant-form');
  if (form) container.insertBefore(root, form);
  else container.prepend(root);

  const toolsEl = root.querySelector<HTMLElement>('[data-telemetry-tools]')!;
  const contextEl = root.querySelector<HTMLElement>('[data-telemetry-context]')!;
  const tokensEl = root.querySelector<HTMLElement>('[data-telemetry-tokens]')!;
  const costEl = root.querySelector<HTMLElement>('[data-telemetry-cost]')!;
  const toolListEl = root.querySelector<HTMLElement>('[data-telemetry-tool-list]')!;
  const noteEl = root.querySelector<HTMLElement>('[data-telemetry-note]')!;
  root.querySelector<HTMLButtonElement>('[data-telemetry-open-details]')!.addEventListener('click', event => {
    // 按钮与摘要同排：只打开用量明细，不连带展开或收起用量条本身。
    event.preventDefault();
    event.stopPropagation();
    onOpenDetails();
  });

  function renderTools(steps: ToolStepView[], turnSteps?: number, maxSteps?: number): void {
    const stepSuffix = typeof turnSteps === 'number' && typeof maxSteps === 'number' && maxSteps > 0
      ? ` · ${turnSteps}/${maxSteps} 步`
      : '';
    if (!steps.length) {
      toolsEl.textContent = `工具 暂无调用${stepSuffix}`;
      toolsEl.dataset.state = 'idle';
      toolListEl.innerHTML = html`<p class="task-telemetry-empty">本会话尚无工具调用记录。</p>`;
      return;
    }
    const last = steps[steps.length - 1]!;
    const running = steps.filter(item => item.state === 'running').length;
    const failed = steps.filter(item => item.state === 'failed').length;
    const statusText = running > 0 ? `执行中 · ${last.tool}` : failed > 0 ? `${failed} 项失败 · 最近 ${last.tool}` : `最近 ${last.tool} ✓`;
    toolsEl.textContent = `工具 ${steps.length} 次 · ${statusText}${stepSuffix}`;
    toolsEl.dataset.state = running > 0 ? 'running' : failed > 0 ? 'failed' : 'ok';

    const recent = steps.slice(-MAX_RECENT_TOOLS).reverse();
    toolListEl.innerHTML = recent.map(step => {
      const label = step.state === 'running' ? '执行中' : step.state === 'ok' ? '成功' : '失败';
      const icon = step.state === 'running' ? '↗' : step.state === 'ok' ? '✓' : '!';
      return html`<span class="task-telemetry-step" data-state="${step.state}"><span aria-hidden="true">${icon}</span><strong>${step.tool}</strong><small>${label}</small></span>`;
    }).join('');
  }

  function renderContext(value: ContextTelemetryInput | null): void {
    const summary = formatTelemetrySummary(value);
    contextEl.textContent = summary.contextText;
    contextEl.title = '后端按字符/UTF-8 估算的上下文窗口占用，仅供参考';
    tokensEl.textContent = summary.tokensText;
    tokensEl.title = summary.tokensNote;
    costEl.textContent = summary.costText;
    costEl.dataset.estimate = String(summary.costIsEstimate);
    costEl.title = summary.costIsEstimate ? '估算费用，以实际账单为准' : '供应商未提供费用时显示未知';
    noteEl.textContent = `${summary.tokensNote}。缺失值显示“未知”，估算值不会冒充实际用量。`;
  }

  renderTools([]);
  renderContext(null);

  return {
    updateSession(events, turnSteps, maxSteps) {
      renderTools(extractToolSteps(events), turnSteps, maxSteps);
    },
    updateContext(value) {
      renderContext(value);
    },
    reset() {
      renderTools([]);
      renderContext(null);
    },
  };
}
