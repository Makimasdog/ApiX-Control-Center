// 主对话流式预览与本地乐观发送的纯状态逻辑（无 DOM 依赖，便于单测）。

export type TurnPreview = { version: number; text: string; note: string; summary: string; phase: string; tool?: string };
export type FrameDecision = { state: TurnPreview | null; done: boolean; resync?: boolean };

const phases = new Set(['preparing', 'generating', 'checking', 'tool', 'retrying']);
const shortText = (value: unknown, max: number) => typeof value === 'string' ? value.slice(0, max) : '';

export function applyTurnFrame(current: TurnPreview | null, version: number, type: string, data: Record<string, unknown>): FrameDecision {
  if (data.version !== version) return { state: current, done: false };
  if (type === 'done') return { state: null, done: true };
  const note = shortText(data.note, 2000), summary = shortText(data.summary, 4000);
  if (type === 'snapshot' || type === 'reset') {
    if (typeof data.text !== 'string' || data.text.length > 10000) return { state: current, done: false, resync: true };
    const phase = typeof data.phase === 'string' && phases.has(data.phase) ? data.phase : 'generating';
    const tool = typeof data.tool === 'string' && /^[\w.-]{1,80}$/.test(data.tool) ? data.tool : undefined;
    return { state: { version, text: data.text, note, summary, phase, ...(tool ? { tool } : {}) }, done: false };
  }
  if (type === 'progress') {
    if (!current) return { state: current, done: false, resync: true };
    const phase = typeof data.phase === 'string' && phases.has(data.phase) ? data.phase : current.phase;
    const tool = typeof data.tool === 'string' && /^[\w.-]{1,80}$/.test(data.tool) ? data.tool : undefined;
    return { state: { ...current, note, summary, phase, ...(tool ? { tool } : {}) }, done: false };
  }
  if (type === 'delta') {
    if (!current || typeof data.offset !== 'number' || data.offset !== current.text.length || typeof data.text !== 'string')
      return { state: current, done: false, resync: true };
    if (current.text.length + data.text.length > 10000) return { state: current, done: false, resync: true };
    return { state: { ...current, text: current.text + data.text, note: typeof data.note === 'string' ? note : current.note, summary: typeof data.summary === 'string' ? summary : current.summary }, done: false };
  }
  return { state: current, done: false };
}

export const phaseLabels: Record<string, string> = {
  preparing: '正在准备上下文',
  generating: '正在生成回复',
  retrying: '模型请求重试中',
  checking: '正在核对结果',
  tool: '正在处理工具调用',
};

export function streamStatusLabel(phase: string | undefined, tool?: string): string {
  if (tool) return '正在调用 ' + tool;
  return (phase && phaseLabels[phase]) || '正在处理';
}

export type LocalSend = {
  clientId: string;
  requestId: string;
  projectId: string;
  sessionId: string;
  content: string;
  rawDraft: string;
  format: string;
  status: 'sending' | 'failed';
  error?: string;
  intentReply?: boolean;
  mode?: string;
  createdAt: number;
};

export type TimelineEventLike = { id?: number; role: string; kind: string; body: Record<string, unknown> };

// 服务端把 requestId 写进正式 message 事件；只要正式事件到达就不再渲染乐观副本，杜绝重复气泡。
export function visibleLocalSends(sends: LocalSend[], projectId: string, sessionId: string, events: TimelineEventLike[]): LocalSend[] {
  const confirmed = new Set(events.filter(e => e.role === 'user' && e.kind === 'message' && typeof e.body.requestId === 'string').map(e => String(e.body.requestId)));
  return sends
    .filter(item => !item.intentReply && item.projectId === projectId && item.sessionId === sessionId && !confirmed.has(item.requestId))
    .sort((a, b) => a.createdAt - b.createdAt);
}

export type DraftRecovery = { inputValue: string; draftValue: string; restoredToInput: boolean };

// 失败恢复绝不覆盖新输入或另一来源已保存的新草稿。
export function recoverDraftWithoutClobber(currentInput: string, storedDraft: string, failedRawDraft: string): DraftRecovery {
  if (currentInput !== '') return { inputValue: currentInput, draftValue: storedDraft, restoredToInput: false };
  const draftValue = storedDraft !== '' && storedDraft !== failedRawDraft ? storedDraft : failedRawDraft;
  return { inputValue: failedRawDraft, draftValue, restoredToInput: true };
}
