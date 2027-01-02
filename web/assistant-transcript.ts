import { publicProgress, assistantTimeline, optimisticBubbles, type LiveTurnPreview } from './assistant-view.js';
import type { LocalSend } from './assistant-stream.js';
import type { CollaborationSpeech } from './collaboration-scene.js';
import { html } from './html.js';

type Events = Parameters<typeof assistantTimeline>[0];
type Transcript = { id: string; status: string; busy: boolean; events: Events; previousEventId: number | null };
export type TranscriptExtra = { live?: LiveTurnPreview | null; optimistic?: LocalSend[]; forceBottom?: boolean };

export function shouldShowScrollBottom(box: HTMLElement, button: HTMLElement): boolean {
  if (box.scrollHeight - box.scrollTop - box.clientHeight <= 120) return false;
  // 窄屏气泡与浮层共用右下角：先让按钮参与布局再测重叠，避免隐藏时 rect 为零漏判。
  if (window.innerWidth >= 768) return true;
  const bubble = box.querySelector<HTMLElement>('.assistant-message.from-user .chat-bubble');
  const rect = bubble?.getBoundingClientRect();
  if (!rect) return true;
  const wasHidden = button.hidden;
  if (wasHidden) button.hidden = false;
  const btn = button.getBoundingClientRect();
  if (wasHidden) button.hidden = true;
  return !btn.width || btn.top >= rect.bottom || btn.bottom <= rect.top || btn.left >= rect.right || btn.right <= rect.left;
}

export function mountTranscript(root: HTMLElement) {
  const $ = (selector: string) => root.querySelector<HTMLElement>(selector)!;
  const renderedEventIds = new Set<number>();
  let renderedSession = '', lastRender = '', lastText = '', lastNote = '';
  const userOpen = new Map<string, boolean>();
  const appliedOpen = new Map<string, boolean>();

  const keyOf = (node: HTMLDetailsElement) => node.dataset.liveProcess ? 'live' : node.dataset.executionRecord ? 'exec:' + node.dataset.executionRecord : '';

  function bindToggle() {
    const box = $('#assistant-transcript');
    box.addEventListener('toggle', event => {
      const node = event.target as HTMLDetailsElement;
      if (!node || node.tagName !== 'DETAILS') return;
      const key = keyOf(node);
      if (!key) return;
      if (appliedOpen.get(key) === node.open) return;
      appliedOpen.set(key, node.open);
      userOpen.set(key, node.open);
    }, true);
  }
  bindToggle();

  function applyOpenStates(box: HTMLElement, settled: boolean, fallbackOpen: Set<string>) {
    const activeTurn = !settled ? box.lastElementChild?.closest('.assistant-turn') : null;
    for (const node of box.querySelectorAll<HTMLDetailsElement>('details[data-execution-record],details[data-live-process]')) {
      const key = keyOf(node);
      const chosen = userOpen.get(key);
      const open = chosen !== undefined ? chosen : node.dataset.liveProcess ? !settled : fallbackOpen.has(node.dataset.executionRecord!) || Boolean(activeTurn?.contains(node));
      node.open = open;
      appliedOpen.set(key, open);
    }
  }

  function reset() {
    renderedEventIds.clear();
    renderedSession = '';
    lastRender = '';
    lastText = '';
    lastNote = '';
    userOpen.clear();
    appliedOpen.clear();
  }

  function renderLocalOptimistic(items: LocalSend[]) {
    const box = $('#assistant-transcript');
    const stick = box.scrollHeight - box.scrollTop - box.clientHeight < 100;
    const prevTop = box.scrollTop;
    box.innerHTML = items.length ? optimisticBubbles(items) : '';
    lastRender = '';
    lastText = '';
    lastNote = '';
    if (stick) box.scrollTop = box.scrollHeight; else box.scrollTop = prevTop;
  }

  function render(s: Transcript, olderEvents: Events, olderCursor: number | null | undefined, collaborationSpeech: CollaborationSpeech[], extra: TranscriptExtra = {}) {
    const events = [...new Map([...olderEvents, ...s.events].map(event => [event.id, event])).values()].sort((first, second) => first.id - second.id);
    const cursor = olderCursor === undefined ? s.previousEventId : olderCursor;
    const settled = !Boolean(s.busy || ['running', 'waiting_agents', 'waiting_user'].includes(s.status));
    const blocked = ['attention', 'stopped'].includes(s.status);
    const live = extra.live && (!settled || extra.live.text || extra.live.note || extra.live.summary) ? { ...extra.live, note: publicProgress(extra.live.note), summary: publicProgress(extra.live.summary), busy: !settled } : null;
    const optimistic = extra.optimistic ?? [];
    const box = $('#assistant-transcript'), selection = window.getSelection();
    if (selection && !selection.isCollapsed && box.contains(selection.anchorNode)) return;
    const stick = extra.forceBottom === true || box.scrollHeight - box.scrollTop - box.clientHeight < 100;
    const prevTop = box.scrollTop;

    const showNote = Boolean(live?.note && live.note !== live.text);
    const structureSignature = JSON.stringify([s.id, events, collaborationSpeech, cursor, settled, blocked, live ? { ...live, text: '', note: '', summary: '', hasNote: showNote, hasSummary: Boolean(live.summary) } : null, optimistic]);
    if (structureSignature === lastRender) {
      const textNode = box.querySelector<HTMLElement>('.assistant-live-text');
      if (live?.text && !textNode) { /* 首次出现正文时走一次全量渲染 */ }
      else {
        if (textNode) { if (live?.text !== lastText) textNode.textContent = live?.text || ''; lastText = live?.text || ''; }
        const noteNode = box.querySelector<HTMLElement>('.assistant-public-note');
        if (noteNode && showNote) noteNode.textContent = live?.note || '';
        lastNote = live?.note || '';
        const summaryNode = box.querySelector<HTMLElement>('.assistant-public-summary p');
        if (summaryNode && live?.summary) summaryNode.textContent = live.summary;
        if (stick) box.scrollTop = box.scrollHeight; else box.scrollTop = prevTop;
        syncScrollButton(box);
        return;
      }
    }

    const openRecords = new Set(renderedSession === s.id ? [...box.querySelectorAll<HTMLDetailsElement>('details[data-execution-record][open]')].map(node => node.dataset.executionRecord!) : []);
    if (renderedSession !== s.id) { renderedSession = s.id; renderedEventIds.clear(); userOpen.clear(); appliedOpen.clear(); }
    box.innerHTML = (cursor ? '<button class="text-action" id="assistant-load-older">加载更早记录</button>' : '') + assistantTimeline(events, collaborationSpeech, s.id, { settled, blocked, live, optimistic });
    applyOpenStates(box, settled, openRecords);
    for (const node of box.querySelectorAll<HTMLElement>('[data-event-id]')) {
      const id = Number(node.dataset.eventId);
      if (!renderedEventIds.has(id)) node.classList.add('is-new');
      renderedEventIds.add(id);
    }
    lastRender = structureSignature;
    lastText = live?.text ?? '';
    lastNote = live?.note ?? '';
    if (stick) box.scrollTop = box.scrollHeight; else box.scrollTop = prevTop;
    syncChrome(events, box);
  }

  function syncScrollButton(box: HTMLElement) {
    const scrollBtn = root.querySelector<HTMLButtonElement>('#assistant-scroll-bottom');
    if (scrollBtn) scrollBtn.hidden = !shouldShowScrollBottom(box, scrollBtn);
  }

  function syncChrome(_events: Events, box: HTMLElement) {
    const jumps = [...box.querySelectorAll<HTMLElement>('.assistant-message.from-user, .assistant-turn')];
    const msgCount = jumps.length;
    const msgBadge = $('#assistant-msg-count');
    msgBadge.hidden = msgCount === 0;
    msgBadge.textContent = msgCount ? msgCount + ' 条消息' : '';
    const minimap = $('#assistant-minimap');
    if (jumps.length >= 2) {
      minimap.hidden = false;
      minimap.innerHTML = jumps.map((node, idx) => html`<button type="button" class="minimap-tick ${node.classList.contains('from-user') ? 'is-user' : 'is-agent'}" data-minimap-jump="${idx}" aria-label="跳到第 ${idx + 1} 条消息" title="第 ${idx + 1} 条"></button>`).join('');
    } else { minimap.hidden = true; minimap.replaceChildren(); }
    syncScrollButton(box);
  }

  function scrollToBottom() {
    const box = $('#assistant-transcript');
    box.scrollTop = box.scrollHeight;
    syncScrollButton(box);
  }

  return { render, reset, renderLocalOptimistic, scrollToBottom, invalidate() { lastRender = ''; } };
}
