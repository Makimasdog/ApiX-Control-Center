import {externalDraftId, failedDrafts, showOldDrafts, type draftStore} from './workspace-continuity.js';
import {supportsDirectChat} from './session-tools.js';
import {html} from './html.js';

type TurnStatus = 'awaiting_approval' | 'queued' | 'running' | 'stopping' | 'completed' | 'failed' | 'cancelled' | 'unknown';

interface DirectThread {
  id: string;
  projectId: string;
  agentId: string;
  title: string;
  messageCount: number;
  latestTurnStatus: string | null;
  waitingForPermission: boolean;
  createdAt: string;
  updatedAt: string;
}
interface ToolItem { id: string; name: string; status: string; path?: string; output?: string }
interface DirectMessage {
  id: string;
  threadId: string;
  role: 'user' | 'assistant';
  content: string;
  thinking: string;
  tools: ToolItem[];
  status: string;
  error: string | null;
  version: number;
  createdAt: string;
  updatedAt: string;
}
interface DirectTurn {
  id: string;
  threadId: string;
  projectId: string;
  agentId: string;
  runtime: string;
  userMessageId: string | null;
  assistantMessageId: string | null;
  retryOf: string | null;
  status: TurnStatus;
  permission?: {id: string; summary: string} | null;
  queueReason: string | null;
  permissionMode: string;
  exitCode: number | null;
  stopEvidence: string | null;
  error: string | null;
  version: number;
  createdAt: string;
}
interface ThreadState { thread: DirectThread; messages: DirectMessage[]; turns: DirectTurn[] }

interface DirectDeps {
  api: (path: string, body?: unknown) => Promise<any>;
  state: () => { data: any; projectId: string | null; selectedConversationId: string | null; currentPage: string };
  labels: Record<string, string>;
  sessionAccess: (data: any, projectId: string, agentId: string) => { enabled: boolean; label: string };
  canStartSession: (agent: any) => boolean;
  draftStore: typeof draftStore;
  toast: (message: string) => void;
  openTask: (id: string, showDetails?: boolean) => Promise<void>;
  refresh: () => Promise<boolean>;
  goWorkspace: () => void;
  selectLegacy: (id: string | null, projectId?: string) => void;
  legacy: {
    renderConversations: () => void;
    renderWorkspace: () => void;
  };
}

export interface DirectChatController {
  readonly mode: 'direct' | 'legacy';
  newDraft(): void;
  selectThread(id: string): Promise<void>;
  selectLegacyView(id: string | null): void;
  beforeLegacySelect(id: string | null): void;
  saveDraft(): void;
  submit(): Promise<void>;
  renderSidebar(): void;
  renderMain(): void;
  dispose(): void;
}

interface BubbleNodes {
  row: HTMLElement;
  status: HTMLElement;
  retryTag: HTMLElement;
  thinkingDetails: HTMLDetailsElement;
  thinkingText: HTMLElement;
  toolsWrap: HTMLElement;
  body: HTMLElement;
  placeholder: HTMLElement;
  errorBox: HTMLElement;
  footer: HTMLElement;
  signature: string;
  actionSignature: string;
}

const statusText: Record<string, string> = {
  awaiting_approval: '等待批准', queued: '排队中', running: '正在回复', stopping: '正在停止',
  completed: '已完成', done: '已完成', failed: '运行失败', cancelled: '已停止', unknown: '状态未知',
};

const $ = <T extends HTMLElement = HTMLElement>(selector: string): T | null => document.querySelector<T>(selector);
const enc = encodeURIComponent;
const timeLabel = (value: string | null | undefined) => value ? new Date(value).toLocaleString('zh-CN', {hour12: false}) : '';

export function mountDirectChat(deps: DirectDeps): DirectChatController {
  const listEl = $<HTMLElement>('#conversation-list')!;
  const chatList = $<HTMLElement>('#chat-list')!;
  const scrollEl = $<HTMLElement>('#chat-scroll')!;
  const inputEl = $<HTMLTextAreaElement>('#chat-input')!;
  const agentSelect = $<HTMLSelectElement>('#session-agent')!;
  const statusEl = $<HTMLElement>('#session-agent-status')!;
  const formEl = $<HTMLFormElement>('#chat-form')!;
  const sendButton = $<HTMLButtonElement>('#chat-form .send-button')!;

  let mode: 'direct' | 'legacy' = deps.state().selectedConversationId ? 'legacy' : 'direct';
  let lastProjectId: string | null = deps.state().projectId;
  let selectedThreadId: string | null = null;
  let threads: DirectThread[] = [];
  let currentState: ThreadState | null = null;
  let stream: EventSource | null = null;
  let streamKey = '';
  let streamConnected = false;
  let posting = 0;
  let loadGeneration = 0;
  let renderFrame = 0;
  let lastSidebarMarkup = '';
  let disposed = false;
  const bubbles = new Map<string, BubbleNodes>();
  let draftId = '';
  const unsubscribe = deps.draftStore.onExternalChange((project, id, value) => {
    if (project === lastProjectId && id === draftId && inputEl.value !== value) inputEl.value = value;
  });

  if (lastProjectId && mode === 'direct') {
    selectedThreadId = localStorage.getItem(`apix.directChatThread:${lastProjectId}`) || null;
  }

  const persistThreadSelection = (projectId: string | null) => {
    if (!projectId) return;
    if (selectedThreadId) localStorage.setItem(`apix.directChatThread:${projectId}`, selectedThreadId);
    else localStorage.removeItem(`apix.directChatThread:${projectId}`);
  };

  function bindDraft(agentId: string, target: string) {
    const next = lastProjectId && agentId ? externalDraftId(agentId, target) : '';
    inputEl.disabled = !next;
    if (next !== draftId) {
      draftId = next;
      inputEl.value = next ? deps.draftStore.get('external', lastProjectId!, next) : '';
    }
    if (next) showOldDrafts(statusEl, inputEl, lastProjectId!, agentId, target, agentName(agentId));
  }

  function saveDraft() {
    if (!lastProjectId || !draftId) return;
    const saved = deps.draftStore.set('external', lastProjectId, draftId, inputEl.value);
    if (saved.reason === 'secret') deps.toast('检测到疑似密钥，草稿仅在当前页保留，不写入本地存储');
  }

  function closeStream() {
    stream?.close();
    stream = null;
    streamKey = '';
    streamConnected = false;
  }

  function scheduleRender() {
    if (renderFrame || disposed) return;
    renderFrame = requestAnimationFrame(() => {
      renderFrame = 0;
      renderMain();
      renderThreadPillsOnly();
    });
  }

  function applySnapshot(snapshot: ThreadState) {
    if (!snapshot?.thread || snapshot.thread.id !== selectedThreadId) return;
    if (snapshot.thread.projectId !== deps.state().projectId) return;
    currentState = snapshot;
    syncComposerControls();
    upsertThreadSummary(snapshot);
    scheduleRender();
  }

  function upsertThreadSummary(snapshot: ThreadState) {
    const index = threads.findIndex(t => t.id === snapshot.thread.id);
    const latest = snapshot.turns.length ? snapshot.turns[snapshot.turns.length - 1] : undefined;
    const next: DirectThread = {
      ...snapshot.thread,
      messageCount: snapshot.messages.filter(m => m.role === 'user').length,
      latestTurnStatus: latest?.status ?? null,
      waitingForPermission: snapshot.turns.some(turn => turn.permission),
    };
    if (index >= 0) threads[index] = {...threads[index]!, ...next};
    else threads = [next, ...threads];
    threads = [...threads].sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
  }

  function upsertStreamItem(kind: 'messages' | 'turns', item: DirectMessage | DirectTurn) {
    if (!currentState) return;
    const list = currentState[kind] as Array<DirectMessage | DirectTurn>;
    const index = list.findIndex(entry => entry.id === item.id);
    if (index < 0) list.push(item);
    else if (item.version >= list[index]!.version) list[index] = item;
  }

  function openStream() {
    const projectId = deps.state().projectId;
    if (!projectId || !selectedThreadId || mode !== 'direct') { closeStream(); return; }
    const key = `${projectId}:${selectedThreadId}`;
    if (stream && streamKey === key) return;
    closeStream();
    streamKey = key;
    const es = new EventSource(`/api/projects/${enc(projectId)}/direct-chat/threads/${enc(selectedThreadId)}/stream`);
    stream = es;
    es.addEventListener('state', event => {
      if (stream !== es || streamKey !== key) return;
      streamConnected = true;
      applySnapshot(JSON.parse((event as MessageEvent).data));
      renderThreadPillsOnly();
    });
    es.addEventListener('message', event => {
      if (stream !== es || streamKey !== key || !currentState) return;
      streamConnected = true;
      const message = JSON.parse((event as MessageEvent).data) as DirectMessage;
      if (message.threadId !== selectedThreadId) return;
      upsertStreamItem('messages', message);
      scheduleRender();
    });
    es.addEventListener('turn', event => {
      if (stream !== es || streamKey !== key || !currentState) return;
      streamConnected = true;
      const turn = JSON.parse((event as MessageEvent).data) as DirectTurn;
      if (turn.threadId !== selectedThreadId) return;
      upsertStreamItem('turns', turn);
      upsertThreadSummary(currentState);
      scheduleRender();
    });
    es.onerror = () => {
      if (stream !== es) return;
      streamConnected = false;
      renderThreadPillsOnly();
    };
  }

  async function loadThreads(projectId: string) {
    try {
      const result = await deps.api(`/api/projects/${enc(projectId)}/direct-chat/threads`);
      if (deps.state().projectId !== projectId) return;
      threads = Array.isArray(result.threads) ? result.threads : [];
      renderThreadPillsOnly();
    } catch { /* 临时网络失败由下一轮或快照恢复 */ }
  }

  async function loadThread(projectId: string, threadId: string, quiet = false) {
    const generation = ++loadGeneration;
    try {
      const snapshot = await deps.api(`/api/projects/${enc(projectId)}/direct-chat/threads/${enc(threadId)}`) as ThreadState;
      if (generation !== loadGeneration || deps.state().projectId !== projectId) return;
      if (mode !== 'direct' || selectedThreadId !== threadId) return;
      applySnapshot(snapshot);
    } catch (error) {
      if (!quiet) deps.toast((error as Error).message);
    }
  }

  function handleProjectContext() {
    const projectId = deps.state().projectId;
    if (projectId === lastProjectId) return;
    draftId = '';
    inputEl.value = '';
    lastProjectId = projectId;
    loadGeneration++;
    closeStream();
    threads = [];
    currentState = null;
    bubbles.clear();
    const state = deps.state();
    mode = state.selectedConversationId ? 'legacy' : 'direct';
    selectedThreadId = projectId && mode === 'direct' ? (localStorage.getItem(`apix.directChatThread:${projectId}`) || null) : null;
    if (projectId && mode === 'direct') {
      void (async () => {
        await loadThreads(projectId);
        if (deps.state().projectId !== projectId || mode !== 'direct') return;
        if (selectedThreadId) {
          await loadThread(projectId, selectedThreadId, true);
          openStream();
        }
        renderSidebar();
        renderMain();
      })();
    }
  }

  function candidates() {
    return deps.state().data.agentConnections.filter((a: any) => deps.canStartSession(a));
  }

  function currentBoundAgentId(): string | null {
    if (selectedThreadId && currentState?.thread.id === selectedThreadId) return currentState.thread.agentId;
    if (selectedThreadId) {
      const cached = threads.find(t => t.id === selectedThreadId);
      if (cached) return cached.agentId;
    }
    return null;
  }

  function permissionLabel(agentId: string) {
    const projectId = deps.state().projectId;
    if (!projectId || !agentId) return {enabled: false, label: agentId ? '请先选择项目' : '请选择外部 Agent', chatLabel: agentId ? '请先选择项目' : '请选择外部 Agent'};
    const agent = deps.state().data.agentConnections.find((item: any) => item.id === agentId);
    if (!agent || !supportsDirectChat(agent)) return {enabled: false, label: '无法直聊', chatLabel: '当前连接不支持直聊，请检查外部 Agent 设置'};
    const access = deps.sessionAccess(deps.state().data, projectId, agentId);
    const chatLabel = !access.enabled ? access.label
      : access.label.includes('需审批') ? '需审批启动 · 批准前不会执行'
      : access.label.includes('自动批准') ? '自动批准后排队执行' : access.label;
    return {...access, chatLabel};
  }

  function syncComposerControls() {
    const projectId = deps.state().projectId;
    const boundAgentId = mode === 'direct' ? currentBoundAgentId() : null;
    if (mode === 'direct') {
      const list = deps.state().data.agentConnections.filter(supportsDirectChat);
      agentSelect.disabled = !!selectedThreadId || !projectId || !list.length;
      if (selectedThreadId && !boundAgentId) {
        delete agentSelect.dataset.dcBound;
        agentSelect.replaceChildren(new Option('正在确认接收方', ''));
      } else if (boundAgentId) {
        const optionMarkup = `<option value="${esc(boundAgentId)}">${esc(agentName(boundAgentId))}</option>`;
        if (agentSelect.dataset.dcBound !== optionMarkup) {
          agentSelect.innerHTML = optionMarkup;
          agentSelect.dataset.dcBound = optionMarkup;
        }
        agentSelect.value = boundAgentId;
      } else {
        delete agentSelect.dataset.dcBound;
        const markup = list.length ? list.map((a: any) => `<option value="${esc(a.id)}">${esc(a.name)}</option>`).join('') : '<option value="">暂无可用外部 Agent</option>';
        const sameProject = agentSelect.dataset.dcDraftProject === projectId;
        if (agentSelect.innerHTML !== markup) {
          const previous = agentSelect.value;
          agentSelect.innerHTML = markup;
          if (sameProject && list.some((a: any) => a.id === previous)) agentSelect.value = previous;
          else agentSelect.value = list[0]?.id ?? '';
          agentSelect.dataset.dcDraftProject = projectId ?? '';
        }
      }
      const agentId = selectedThreadId ? boundAgentId ?? '' : agentSelect.value;
      const access = permissionLabel(agentId);
      statusEl.textContent = selectedThreadId ? '已绑定 ' + agentName(agentId) + '，切换请新建直聊 · ' + access.chatLabel : '新建直聊 · ' + access.chatLabel;
      bindDraft(agentId, selectedThreadId ? 'thread:' + selectedThreadId : '');
      if (!agentId || !access.enabled || candidates().some((agent: any) => !supportsDirectChat(agent))) {
        const settings = document.createElement('button');
        settings.type = 'button';
        settings.className = 'text-action';
        settings.textContent = '管理外部连接';
        settings.onclick = () => $('#external-agents-open')?.click();
        statusEl.append(settings);
      }
      sendButton.disabled = !projectId || !agentId || !access.enabled || posting > 0;
      const recipient = agentId ? agentName(agentId) : '待确认的接收方';
      sendButton.setAttribute('aria-label', '发送给 ' + recipient);
      sendButton.title = '发送给 ' + recipient + '（Enter 发送，Shift+Enter 换行）';
      inputEl.setAttribute('aria-label', '给 ' + recipient + ' 的消息');
      inputEl.placeholder = '给 ' + recipient + ' 发消息，Enter 发送，Shift+Enter 换行…';
    } else {
      delete agentSelect.dataset.dcDraftProject;
      delete agentSelect.dataset.dcBound;
      const conversation = deps.state().selectedConversationId;
      const latest = deps.state().data.tasks.find((task: any) => task.project_id === projectId && task.conversation_id === conversation);
      const agentId = conversation && latest?.employee_id === agentSelect.value ? agentSelect.value : '';
      const recipient = agentId ? agentName(agentId) : '待确认的接收方';
      statusEl.querySelectorAll('[data-old-draft]').forEach(node => node.remove());
      bindDraft(agentId, 'legacy:' + conversation);
      inputEl.setAttribute('aria-label', '给 ' + recipient + ' 的任务');
      inputEl.placeholder = '旧会话绑定 ' + recipient + '，切换请新建直聊';
      sendButton.title = '提交给 ' + recipient;
      sendButton.setAttribute('aria-label', sendButton.title);
    }
  }

  function agentName(agentId: string) {
    const agent = deps.state().data.agentConnections.find((a: any) => a.id === agentId);
    return agent?.name ?? agentId;
  }

  function esc(value: string) {
    return String(value).replace(/[&<>"']/g, ch => ({'&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'}[ch]!));
  }

  function threadStatusLabel(thread: DirectThread) {
    if (thread.waitingForPermission) return '等待工具授权 · 去处理';
    const status = thread.latestTurnStatus;
    return status ? (statusText[status] ?? status) : '新对话';
  }

  function threadMeta(t: DirectThread) {
    return `${agentName(t.agentId)} · ${threadStatusLabel(t)} · ${t.messageCount} 轮`;
  }

  function directGroupHtml(pressed: boolean) {
    const list = threads.map(t => html`<div class="conversation-pill ${pressed && t.id === selectedThreadId ? 'selected' : ''}" data-dc-thread-pill="${t.id}"><button type="button" data-select-thread="${t.id}" aria-pressed="${pressed && t.id === selectedThreadId}"><strong>${t.title}</strong><span data-dc-thread-meta="${t.id}">${threadMeta(t)}</span></button></div>`);
    const bodyMarkup = list.length ? list.join('') : '<div class="dc-group-empty">暂无消息直聊，直接输入第一句即可开始。</div>';
    return '<div class="dc-side-group" data-dc-side="direct"><div class="dc-group-label">消息直聊</div>' + bodyMarkup + '</div>';
  }

  function renderThreadPillsOnly() {
    const projectId = deps.state().projectId;
    if (!projectId) return;
    for (const wrapper of listEl.querySelectorAll<HTMLElement>('[data-dc-thread-pill]')) {
      const id = wrapper.dataset.dcThreadPill!;
      const t = threads.find(item => item.id === id);
      if (!t) continue;
      const selected = mode === 'direct' && selectedThreadId === id;
      wrapper.classList.toggle('selected', selected);
      const btn = wrapper.querySelector('button');
      btn?.setAttribute('aria-pressed', String(selected));
      const meta = wrapper.querySelector(`[data-dc-thread-meta="${id}"]`);
      if (meta && meta.textContent !== threadMeta(t)) meta.textContent = threadMeta(t);
    }
    if (mode === 'direct') {
      const nameEl = $('#conversation-name');
      const currentTitle = selectedThreadId ? (currentState?.thread.id === selectedThreadId ? currentState.thread.title : threads.find(t => t.id === selectedThreadId)?.title) : null;
      if (nameEl && currentTitle) nameEl.textContent = currentTitle;
      const sub = $('.conversation-switcher-heading span');
      if (sub) sub.textContent = currentState?.turns.some(turn => turn.permission) ? '等待工具授权' : selectedThreadId ? (streamConnected ? '独立会话 · 实时连接' : '独立会话 · 重连恢复中') : '独立会话 · 尚未创建';
    }
  }

  function renderSidebar() {
    handleProjectContext();
    if (mode === 'legacy') {
      closeStream();
      deps.legacy.renderConversations();
      // 旧任务会话视图也保留可点的消息直聊列表，随时可切回普通聊天。
      listEl.querySelector('[data-dc-side="direct"]')?.remove();
      listEl.insertAdjacentHTML('afterbegin', directGroupHtml(false));
      lastSidebarMarkup = '';
      syncComposerControls();
      return;
    }
    syncComposerControls();
    const nameEl = $('#conversation-name');
    const currentTitle = selectedThreadId ? (currentState?.thread.id === selectedThreadId ? currentState.thread.title : threads.find(t => t.id === selectedThreadId)?.title) : null;
    if (nameEl) nameEl.textContent = currentTitle || '新对话';
    renderThreadPillsOnly();

    const legacyConversations = deps.state().data.conversations.filter((item: any) => item.project_id === deps.state().projectId);
    const latest = new Map<string, any>();
    for (const task of deps.state().data.tasks) if (task.conversation_id && !latest.has(task.conversation_id)) latest.set(task.conversation_id, task);
    const legacyItems = legacyConversations.map((item: any) => {
      const recent = latest.get(item.id);
      const selected = item.id === deps.state().selectedConversationId;
      return html`<div class="conversation-pill ${selected ? 'selected' : ''}"><button type="button" data-select-conversation="${item.id}" aria-pressed="${selected}"><strong>${item.title}</strong><span>${recent ? `${recent.employee_name ?? recent.runtime} · ${deps.labels[recent.status] ?? recent.status}` : '尚未提交'} · ${item.task_count} 轮</span></button><button type="button" class="text-action" data-rename-conversation="${item.id}" aria-label="重命名 ${item.title}">编辑</button></div>`;
    }).join('');
    const legacyHtml = legacyConversations.length
      ? '<div class="dc-side-group" data-dc-side="legacy"><div class="dc-group-label">任务会话（显式开发任务 / 旧会话）</div>' + legacyItems + '</div>'
      : '';
    const markup = directGroupHtml(true) + legacyHtml;
    if (markup !== lastSidebarMarkup) {
      lastSidebarMarkup = markup;
      listEl.innerHTML = markup;
    }
  }

  function buildBubble(message: DirectMessage): BubbleNodes {
    const row = document.createElement('article');
    const isUser = message.role === 'user';
    row.className = isUser ? 'chat-row user dc-msg' : 'chat-row assistant dc-msg';
    row.dataset.messageId = message.id;

    if (isUser) {
      const bodyWrap = document.createElement('div');
      bodyWrap.className = 'message-body';
      const head = document.createElement('div');
      head.className = 'message-head';
      const strong = document.createElement('strong');
      strong.textContent = '你';
      const time = document.createElement('span');
      time.textContent = timeLabel(message.createdAt);
      head.append(strong, time);
      const bubble = document.createElement('div');
      bubble.className = 'message-bubble dc-bubble dc-user-text';
      bubble.textContent = message.content;
      bodyWrap.append(head, bubble);
      const avatar = document.createElement('span');
      avatar.className = 'message-avatar user-avatar';
      avatar.textContent = '你';
      row.append(bodyWrap, avatar);
      return {row, status: time, retryTag: time, thinkingDetails: document.createElement('details'), thinkingText: bodyWrap, toolsWrap: bodyWrap, body: bubble, placeholder: bodyWrap, errorBox: bodyWrap, footer: bodyWrap, signature: message.content, actionSignature: ''};
    }

    const avatar = document.createElement('span');
    avatar.className = 'message-avatar';
    avatar.textContent = 'AI';
    const bodyWrap = document.createElement('div');
    bodyWrap.className = 'message-body dc-message-body';
    const head = document.createElement('div');
    head.className = 'message-head';
    const strong = document.createElement('strong');
    strong.textContent = agentName(currentState?.thread.agentId ?? '');
    const status = document.createElement('span');
    status.className = 'dc-turn-status';
    head.append(strong, status);
    const retryTag = document.createElement('span');
    retryTag.className = 'dc-retry-tag';

    const bubble = document.createElement('div');
    bubble.className = 'message-bubble dc-bubble';
    const thinkingDetails = document.createElement('details');
    thinkingDetails.className = 'dc-thinking';
    thinkingDetails.open = true;
    const summary = document.createElement('summary');
    summary.textContent = '处理进度';
    const thinkingText = document.createElement('div');
    thinkingText.className = 'dc-thinking-text';
    thinkingDetails.append(summary, thinkingText);

    const toolsWrap = document.createElement('div');
    toolsWrap.className = 'dc-tools';
    const body = document.createElement('div');
    body.className = 'dc-assistant-text';
    const placeholder = document.createElement('div');
    placeholder.className = 'dc-placeholder';
    const errorBox = document.createElement('div');
    errorBox.className = 'dc-error';
    errorBox.setAttribute('role', 'alert');
    thinkingDetails.append(toolsWrap);
    bubble.append(thinkingDetails, body, placeholder, errorBox);

    const footer = document.createElement('div');
    footer.className = 'message-footer dc-actions';
    bodyWrap.append(head, retryTag, bubble, footer);
    row.append(avatar, bodyWrap);
    return {row, status, retryTag, thinkingDetails, thinkingText, toolsWrap, body, placeholder, errorBox, footer, signature: '', actionSignature: ''};
  }

  function updateAssistantBubble(nodes: BubbleNodes, message: DirectMessage, turn: DirectTurn | undefined, superseded: boolean) {
    const statusLabel = turn ? statusText[turn.status] ?? turn.status : statusText[message.status] ?? message.status;
    const toolFailed = message.tools.some(tool => tool.status === 'error');
    nodes.status.textContent = turn?.permission ? '等待工具授权' : toolFailed ? statusLabel + ' · 有工具未成功' : statusLabel;
    nodes.status.dataset.status = turn?.status ?? message.status;
    nodes.retryTag.textContent = superseded ? '已被重试取代' : turn?.retryOf ? '重试上一轮的回复' : '';
    nodes.retryTag.hidden = !superseded && !turn?.retryOf;

    const live = turn?.status === 'running' || turn?.status === 'stopping';
    const progress = nodes.thinkingDetails;
    progress.hidden = !live && !message.thinking && !message.tools.length;
    if (progress.dataset.live !== String(live)) {
      progress.open = live;
      progress.dataset.live = String(live);
    }
    const label = message.tools.length ? '工具调用 ' + message.tools.length + ' 次' : message.thinking || '正在等待回复';
    nodes.thinkingText.textContent = label;
    const signature = JSON.stringify([message.version, turn?.status, turn?.version, turn?.queueReason, turn?.error, turn?.retryOf, superseded]);
    if (nodes.signature !== signature) {
      const openTools = new Map([...nodes.toolsWrap.querySelectorAll<HTMLDetailsElement>('details')].map(d => [d.dataset.toolId, d.open]));
      if (message.tools.length) {
        nodes.toolsWrap.replaceChildren(...message.tools.map(tool => {
          const details = document.createElement('details');
          details.className = `dc-tool dc-tool-${tool.status}`;
          details.dataset.toolId = tool.id;
          details.open = openTools.get(tool.id) ?? (tool.status === 'running');
          const summary = document.createElement('summary');
          summary.textContent = `工具 · ${tool.name} · ${tool.status === 'running' ? '运行中' : tool.status === 'error' ? '出错' : '已完成'}${tool.path ? ' · ' + tool.path : ''}`;
          const pre = document.createElement('pre');
          pre.textContent = tool.output || (tool.status === 'running' ? '正在执行工具' : tool.status === 'error' ? '工具执行失败' : '工具执行结束');
          details.append(summary, pre);
          return details;
        }));
      } else if (nodes.toolsWrap.childNodes.length) nodes.toolsWrap.replaceChildren();

      nodes.body.textContent = message.content;
      nodes.body.hidden = !message.content;
      const active = turn && ['running', 'stopping', 'queued', 'awaiting_approval'].includes(turn.status);
      nodes.placeholder.hidden = !active && !(turn?.status === 'completed' && !message.content && !message.tools.length && !message.thinking);
      if (turn?.status === 'awaiting_approval') nodes.placeholder.textContent = '本轮尚未启动。批准后才会调用外部 Agent，可在下方直接批准或拒绝。';
      else if (turn?.status === 'queued') nodes.placeholder.textContent = turn.queueReason ? `等待运行：${turn.queueReason}` : '已排队，即将开始…';
      else if (turn?.status === 'stopping') nodes.placeholder.textContent = '正在请求停止并等待进程退出确认…';
      else if (turn?.status === 'running') nodes.placeholder.textContent = message.tools.length || message.thinking ? '' : '正在回复…';
      else nodes.placeholder.textContent = turn?.status === 'completed' ? '本轮已结束（模型未返回文字），可以直接发送下一句。' : '';

      nodes.errorBox.hidden = !turn || !['failed', 'unknown'].includes(turn.status);
      if (turn?.status === 'failed') nodes.errorBox.textContent = `运行失败：${turn.error || message.error || '未收到完整结果'}。${superseded ? '' : '可直接重试本轮，或在下方继续发送新消息。'}`;
      else if (turn?.status === 'unknown') nodes.errorBox.textContent = `状态未知：${turn.error || '尚未确认进程最终状态'}。${superseded ? '' : '不会自动重放；可开启新对话继续聊，或在原进程退出后重试。'}`;
      nodes.signature = signature;
    }

    const actionSignature = turn ? `${turn.id}:${turn.status}:${turn.version}:${posting}:${superseded}` : message.status;
    if (nodes.actionSignature === actionSignature) return;
    nodes.actionSignature = actionSignature;
    if (!turn || (superseded && ['failed', 'cancelled', 'unknown'].includes(turn.status))) { nodes.footer.replaceChildren(); return; }
    if (turn.status === 'awaiting_approval') {
      nodes.footer.innerHTML = html`<button type="button" class="primary-button dc-btn" data-dc-approve="${turn.id}">批准并运行</button><button type="button" class="outline-button dc-btn" data-dc-reject="${turn.id}">拒绝</button><span class="dc-foot-note">未启动进程 · 批准前不会执行任何工具</span>`;
    } else if (turn.permission && turn.status === 'running') {
      nodes.footer.innerHTML = html`<span class="dc-foot-note" tabindex="-1">请求执行：${turn.permission.summary}</span><button type="button" class="primary-button dc-btn" data-dc-permission="${turn.id}" data-request="${turn.permission.id}" data-allow="yes">仅允许这次</button><button type="button" class="outline-button dc-btn" data-dc-permission="${turn.id}" data-request="${turn.permission.id}">拒绝这次</button><button type="button" class="outline-button dc-btn" data-dc-stop="${turn.id}">停止本轮</button>`;
    } else if (turn.status === 'running' || turn.status === 'stopping') {
      nodes.footer.innerHTML = html`<button type="button" class="outline-button dc-btn" data-dc-stop="${turn.id}" ${turn.status === 'stopping' ? 'disabled' : ''}>${turn.status === 'stopping' ? '等待退出确认…' : '停止本轮'}</button>`;
    } else if (turn.status === 'queued') {
      nodes.footer.innerHTML = html`<button type="button" class="outline-button dc-btn" data-dc-stop="${turn.id}">取消排队</button>` + (turn.queueReason ? html`<span class="dc-foot-note">${turn.queueReason}</span>` : '');
    } else if (turn.status === 'failed' || turn.status === 'cancelled' || turn.status === 'unknown') {
      nodes.footer.innerHTML = html`<button type="button" class="outline-button dc-btn" data-dc-retry="${turn.id}">重试本轮</button><button type="button" class="text-action" data-dc-new-chat="1">开启新对话</button>` + (turn.status === 'cancelled' ? html`<span class="dc-foot-note">不影响继续发送新消息</span>` : '');
    } else nodes.footer.replaceChildren();
  }

  function renderRecoveryItems(desired: HTMLElement[]) {
    const projectId = deps.state().projectId;
    if (!projectId) return;
    for (const item of failedDrafts.list(projectId)) {
      if (externalDraftId(item.agentId, item.target) !== draftId) continue;
      const node = document.createElement('div');
      node.className = 'dc-recovery';
      node.dataset.recoveryId = item.requestId;
      node.innerHTML = html`<div><strong>上一条消息未能发出</strong><p>${agentName(item.agentId)} · ${item.target ? '已绑定直聊' : '新建直聊'}，恢复后原文排在新草稿前，不会自动发送</p></div><div class="dc-recovery-actions"><button type="button" class="outline-button dc-btn" data-dc-recover="${item.requestId}">恢复未发消息</button><button type="button" class="text-action" data-dc-dismiss-recovery="${item.requestId}">忽略</button></div>`;
      desired.push(node);
    }
  }

  function renderMain() {
    handleProjectContext();
    if (mode === 'legacy') {
      deps.legacy.renderWorkspace();
      closeStream();
      syncComposerControls();
      const projectId = deps.state().projectId;
      const convId = deps.state().selectedConversationId;
      const legacyTasks = deps.state().data.tasks.filter((t: any) => t.project_id === projectId && t.conversation_id === convId);
      const latestTask = legacyTasks[0];
      chatList.querySelector('[data-dc-legacy-banner]')?.remove();
      if (latestTask?.status === 'unknown') {
        const banner = document.createElement('div');
        banner.className = 'dc-unknown-banner';
        banner.dataset.dcLegacyBanner = '1';
        banner.innerHTML = html`<div><strong>旧任务上次运行状态未知</strong><p>旧任务不会自动重放。你可以先核对或处理旧运行，也可以直接开启新的外部直聊，不会被它锁住。</p></div><div class="dc-recovery-actions"><button type="button" class="primary-button dc-btn" data-dc-new-chat="1">开启新外部直聊</button><button type="button" class="outline-button dc-btn" data-dc-view-legacy="${latestTask.id}">核对旧运行</button></div>`;
        chatList.prepend(banner);
        sendButton.disabled = true;
        statusEl.textContent = '上次任务状态未知 · 推荐开启新外部直聊';
      } else sendButton.disabled = sendButton.disabled || posting > 0;
      return;
    }

    const projectId = deps.state().projectId;
    const state = currentState && selectedThreadId && currentState.thread.id === selectedThreadId ? currentState : null;
    const messages = state?.messages ?? [];
    const turnsByAssistant = new Map<string, DirectTurn>();
    const latestByUser = new Map<string, string>();
    for (const turn of state?.turns ?? []) {
      if (turn.assistantMessageId) turnsByAssistant.set(turn.assistantMessageId, turn);
      if (turn.userMessageId) latestByUser.set(turn.userMessageId, turn.id);
    }

    const desired: HTMLElement[] = [];
    if (!projectId || !selectedThreadId || !messages.length) {
      bubbles.clear();
      const empty = document.createElement('div');
      empty.className = 'chat-empty dc-empty';
      empty.dataset.dcEmpty = '1';
      empty.innerHTML = html`<h3>${projectId ? '直接开始聊天' : '请先选择项目'}</h3><p>${projectId ? '直接聊天即可，对话记录会自动保留。' : '在侧栏或上方选择一个项目后再发送消息。'}</p>`;
      desired.push(empty);
    } else {
      chatList.querySelector('[data-dc-empty]')?.remove();
      for (const message of messages) {
        let nodes = bubbles.get(message.id);
        const wantedClass = message.role === 'user' ? 'user' : 'assistant';
        if (!nodes || !nodes.row.classList.contains(wantedClass)) {
          nodes = buildBubble(message);
          bubbles.set(message.id, nodes);
        }
        if (message.role === 'assistant') {
          const turn = turnsByAssistant.get(message.id);
          const superseded = !!turn?.userMessageId && latestByUser.get(turn.userMessageId) !== turn.id;
          updateAssistantBubble(nodes, message, turn, superseded);
        }
        desired.push(nodes.row);
      }
      const alive = new Set(messages.map(m => m.id));
      for (const [id, nodes] of bubbles) if (!alive.has(id)) { nodes.row.remove(); bubbles.delete(id); }
    }

    renderRecoveryItems(desired);
    for (const child of [...chatList.children]) {
      if (!desired.includes(child as HTMLElement)) chatList.removeChild(child);
    }
    let anchor: Node | null = null;
    for (const node of desired) {
      const expected: ChildNode | null = anchor ? anchor.nextSibling : chatList.firstChild;
      if (expected !== node) chatList.insertBefore(node, expected);
      anchor = node;
    }

    const userCount = messages.filter(m => m.role === 'user').length;
    const countEl = $('#message-count');
    if (countEl) countEl.textContent = String(userCount);
    const tools = messages.flatMap(m => m.tools.map(tool => ({tool, message: m})));
    const activityCount = $('#activity-count');
    if (activityCount) activityCount.textContent = String(tools.length).padStart(2, '0');
    const activityList = $('#activity-list');
    if (activityList) {
      const recentTools = tools.slice(-30).reverse();
      const toolSig = recentTools.map(({tool}) => `${tool.id}:${tool.status}:${tool.output?.length ?? 0}`).join('|');
      if (activityList.dataset.dcToolSig !== toolSig) {
        activityList.dataset.dcToolSig = toolSig;
        activityList.replaceChildren(...recentTools.map(({tool}) => {
          const item = document.createElement('div');
          item.className = 'activity-item';
          const main = document.createElement('div');
          main.className = 'activity-main';
          const line = document.createElement('div');
          line.className = 'activity-title-line';
          const strong = document.createElement('strong');
          strong.textContent = `工具 · ${tool.name}`;
          line.append(strong);
          const p = document.createElement('p');
          p.textContent = tool.status === 'running' ? '正在运行' : tool.status === 'error' ? '运行出错' : '已完成';
          main.append(line, p);
          item.append(main);
          return item;
        }));
      }
    }

    const lastMessage = messages.length ? messages[messages.length - 1] : undefined;
    const nearBottom = scrollEl.scrollHeight - scrollEl.scrollTop - scrollEl.clientHeight < 140;
    if (scrollEl.dataset.dcLastMessage !== lastMessage?.id || nearBottom || scrollEl.dataset.dcLastCount !== String(messages.length)) {
      scrollEl.scrollTop = scrollEl.scrollHeight;
      scrollEl.dataset.dcLastMessage = lastMessage?.id ?? '';
      scrollEl.dataset.dcLastCount = String(messages.length);
    }
    renderThreadPillsOnly();
  }

  async function selectThread(id: string): Promise<void> {
    if (deps.state().selectedConversationId) deps.selectLegacy(null);
    mode = 'direct';
    selectedThreadId = id;
    bubbles.clear();
    currentState = null;
    lastSidebarMarkup = '';
    const projectId = deps.state().projectId;
    persistThreadSelection(projectId);
    renderSidebar();
    renderMain();
    if (projectId) {
      await loadThread(projectId, id);
      openStream();
      renderMain();
    }
  }

  function newDraft() {
    if (deps.state().selectedConversationId) deps.selectLegacy(null);
    mode = 'direct';
    selectedThreadId = null;
    currentState = null;
    bubbles.clear();
    lastSidebarMarkup = '';
    closeStream();
    persistThreadSelection(deps.state().projectId);
    renderSidebar();
    renderMain();
    inputEl.focus();
  }

  function beforeLegacySelect(id: string | null) {
    if (id != null) {
      mode = 'legacy';
      closeStream();
      bubbles.clear();
      currentState = null;
      lastSidebarMarkup = '';
    }
  }

  async function submit() {
    const projectId = deps.state().projectId;
    if (!projectId) { deps.toast('请先选择项目'); return; }
    const text = inputEl.value, content = text.trim();
    if (!content) return;
    const threadIdAtSend = selectedThreadId;
    const agentId = selectedThreadId ? currentBoundAgentId() : agentSelect.value;
    const sentId = draftId;
    if (!agentId || posting || sentId !== externalDraftId(agentId, threadIdAtSend ? 'thread:' + threadIdAtSend : '')) return;
    const access = permissionLabel(agentId);
    if (!access.enabled) { deps.toast(access.chatLabel); return; }

    const requestId = crypto.randomUUID();
    // 乐观发送：点击/回车瞬间立即清空输入框与草稿，不等任何后端确认。
    inputEl.value = '';
    deps.draftStore.clear('external', projectId, sentId, text);
    posting++;
    syncComposerControls();

    try {
      const created = await deps.api(`/api/projects/${enc(projectId)}/direct-chat/messages`, {
        threadId: threadIdAtSend, agentId, content, requestId,
      });
      await loadThreads(projectId);
      if (deps.state().projectId === projectId && mode === 'direct' && selectedThreadId === threadIdAtSend && draftId === sentId) {
        if (threadIdAtSend === null) {
          const next = externalDraftId(agentId, 'thread:' + created.threadId);
          if (inputEl.value) deps.draftStore.set('external', projectId, next, inputEl.value);
          deps.draftStore.clear('external', projectId, sentId);
          draftId = next;
          inputEl.value = deps.draftStore.get('external', projectId, next);
        }
        selectedThreadId = created.threadId;
        syncComposerControls();
        persistThreadSelection(projectId);
        bubbles.clear();
        lastSidebarMarkup = '';
        await loadThread(projectId, created.threadId, true);
        openStream();
        renderSidebar();
        renderMain();
        if (deps.state().projectId === projectId && selectedThreadId === created.threadId && mode === 'direct' && deps.state().currentPage === 'workspace') inputEl.focus();
      }
    } catch (error) {
      const message = (error as Error).message || '网络请求失败';
      // 即便已切换接收方，也只回填发送时的空草稿。
      if (!deps.draftStore.get('external', projectId, sentId)) {
        deps.draftStore.set('external', projectId, sentId, text);
        deps.toast(`发送失败，草稿已回填：${message}`);
      } else {
        const saved = failedDrafts.add(projectId, {requestId, agentId, target: threadIdAtSend ? 'thread:' + threadIdAtSend : '', text});
        renderMain();
        deps.toast(saved ? '发送失败，原草稿已保留在恢复条中，未覆盖你的新草稿' : '未发消息仅在当前页保留，请在刷新前恢复');
      }
    } finally {
      posting = Math.max(0, posting - 1);
      syncComposerControls();
    }
  }

  function mountDevTaskDialog() {
    const dialog = document.createElement('dialog');
    dialog.className = 'editor-dialog dc-dev-task-dialog';
    dialog.setAttribute('aria-label', '发起显式开发任务');
    document.body.append(dialog);
    return {
      open() {
        const projectId = deps.state().projectId;
        if (!projectId) { deps.toast('请先选择项目'); return; }
        const list = candidates();
        dialog.innerHTML = html`<form method="dialog" class="stacked-form dc-dev-task-form"><div class="dialog-top"><div><span class="card-kicker">显式开发任务</span><h2>创建任务式开发会话</h2></div><button type="button" class="icon-button" data-dc-close-task-dialog aria-label="关闭">×</button></div><p class="form-note">开发任务会进入审批与运行记录，可能出现在任务看板；普通聊天请直接用下方输入框。</p><label>执行 Agent<select name="agent" required></select></label><label>开发任务内容<textarea name="prompt" rows="5" maxlength="20000" required placeholder="描述要实现或修复的开发目标…"></textarea></label><p role="status" class="dc-task-dialog-status"></p><div class="dialog-actions"><button type="button" class="outline-button" data-dc-close-task-dialog>取消</button><button type="submit" class="primary-button">创建开发任务</button></div></form>`;
        const select = dialog.querySelector('select[name="agent"]')!;
        for (const agent of list) {
          const option = document.createElement('option');
          option.value = agent.id;
          option.textContent = agent.name;
          select.append(option);
        }
        if (!list.length) {
          dialog.querySelector<HTMLElement>('.dc-task-dialog-status')!.textContent = '当前没有可用的 CLI 外部 Agent';
          dialog.querySelector<HTMLButtonElement>('button[type="submit"]')!.disabled = true;
        }
        dialog.showModal();
      },
      dialog,
    };
  }

  const devTask = mountDevTaskDialog();
  $('#new-dev-task')?.addEventListener('click', () => devTask.open());
  devTask.dialog.addEventListener('click', event => {
    const target = (event.target as HTMLElement).closest('[data-dc-close-task-dialog]');
    if (target) devTask.dialog.close();
  });
  devTask.dialog.addEventListener('submit', async event => {
    event.preventDefault();
    const form = devTask.dialog.querySelector('form')!;
    const data = new FormData(form);
    const projectId = deps.state().projectId;
    const status = devTask.dialog.querySelector<HTMLElement>('.dc-task-dialog-status')!;
    if (!projectId) { status.textContent = '请先选择项目'; return; }
    const button = form.querySelector<HTMLButtonElement>('button[type="submit"]')!;
    button.disabled = true;
    try {
      const created = await deps.api('/api/agent-sessions/turns', {
        projectId, conversationId: null, agentId: String(data.get('agent') ?? ''), prompt: String(data.get('prompt') ?? ''),
      });
      devTask.dialog.close();
      if (projectId !== deps.state().projectId) return;
      mode = 'legacy';
      deps.selectLegacy(created.conversationId, projectId);
      await deps.refresh();
      deps.toast(created.status === 'awaiting_approval' ? '开发任务已创建，请在任务卡片批准启动' : '开发任务已进入执行队列');
    } catch (error) {
      status.textContent = (error as Error).message;
    } finally {
      button.disabled = false;
    }
  });

  // 会话列表点击（新直聊线程）
  listEl.addEventListener('click', event => {
    const target = (event.target as HTMLElement).closest<HTMLElement>('[data-select-thread]');
    if (!target || event.defaultPrevented) return;
    event.preventDefault();
    event.stopPropagation();
    const id = target.dataset.selectThread!;
    void selectThread(id).then(() => {
      if (selectedThreadId !== id || mode !== 'direct') return;
      deps.goWorkspace();
      const request = chatList.querySelector<HTMLElement>('.dc-foot-note[tabindex]');
      request?.focus();
      request?.scrollIntoView({block: 'center'});
    });
  });

  // 统一处理所有消息流内动作按钮
  const actionHandler = async (event: MouseEvent) => {
      const target = (event.target as HTMLElement).closest<HTMLButtonElement>('button');
      if (!target || !target.isConnected) return;
      const d = target.dataset;
      const projectId = deps.state().projectId;
      try {
        if (d.dcPermission && projectId) {
          target.disabled = true;
          await deps.api(`/api/projects/${enc(projectId)}/direct-chat/turns/${enc(d.dcPermission)}/permission`, {id: d.request, approved: d.allow === 'yes'});
          if (selectedThreadId) await loadThread(projectId, selectedThreadId, true);
        } else if (d.dcApprove && projectId) {
          target.disabled = true;
          await deps.api(`/api/projects/${enc(projectId)}/direct-chat/turns/${enc(d.dcApprove)}/approval`, {approved: true});
          if (selectedThreadId) await loadThread(projectId, selectedThreadId, true);
        } else if (d.dcReject && projectId) {
          target.disabled = true;
          await deps.api(`/api/projects/${enc(projectId)}/direct-chat/turns/${enc(d.dcReject)}/approval`, {approved: false});
          if (selectedThreadId) await loadThread(projectId, selectedThreadId, true);
        } else if (d.dcStop && projectId) {
          target.disabled = true;
          await deps.api(`/api/projects/${enc(projectId)}/direct-chat/turns/${enc(d.dcStop)}/stop`, {});
          if (selectedThreadId) await loadThread(projectId, selectedThreadId, true);
        } else if (d.dcRetry && projectId) {
          target.disabled = true;
          try {
            await deps.api(`/api/projects/${enc(projectId)}/direct-chat/turns/${enc(d.dcRetry)}/retry`, {});
          } finally {
            if (selectedThreadId && deps.state().projectId === projectId) await loadThread(projectId, selectedThreadId, true);
          }
        } else if (d.dcNewChat) {
          newDraft();
        } else if (d.dcViewLegacy) {
          await deps.openTask(d.dcViewLegacy, true);
        } else if (d.dcRecover || d.dcDismissRecovery) {
          const project = deps.state().projectId;
          if (!project || project !== lastProjectId) return;
          const text = failedDrafts.take(project, draftId, d.dcRecover || d.dcDismissRecovery!);
          if (text && d.dcRecover) {
            inputEl.value = text + (inputEl.value ? '\n' + inputEl.value : '');
            saveDraft();
            inputEl.focus();
          }
          renderMain();
        } else return;
      } catch (error) {
        deps.toast((error as Error).message);
      } finally {
        if (target.isConnected) target.disabled = false;
      }
  };
  const delegated = (event: MouseEvent) => { void actionHandler(event); };
  document.addEventListener('click', delegated);

  agentSelect.addEventListener('change', () => { if (mode === 'direct') { syncComposerControls(); renderMain(); } });
  inputEl.addEventListener('input', saveDraft);

  document.addEventListener('apix:snapshot', () => {
    if (disposed) return;
    renderSidebar();
    renderMain();
  });

  window.addEventListener('online', () => { if (mode === 'direct') { openStream(); if (selectedThreadId && deps.state().projectId) void loadThread(deps.state().projectId!, selectedThreadId, true); } });
  document.addEventListener('visibilitychange', () => {
    const projectId = deps.state().projectId, threadId = selectedThreadId;
    if (document.visibilityState === 'visible' && mode === 'direct' && threadId && projectId) {
      openStream();
      void loadThread(projectId, threadId, true);
    }
  });

  const maintenance = setInterval(() => {
    if (disposed) return;
    const state = deps.state();
    if (!state.projectId) return;
    void loadThreads(state.projectId);
    if (mode === 'direct' && selectedThreadId && state.currentPage === 'workspace') {
      if (!stream || stream.readyState !== EventSource.OPEN) {
        void loadThread(state.projectId, selectedThreadId, true);
        openStream();
      }
    }
  }, 3500);

  void (async () => {
    const projectId = deps.state().projectId;
    if (projectId) {
      await loadThreads(projectId);
      if (mode === 'direct') {
        if (selectedThreadId) await loadThread(projectId, selectedThreadId, true);
        openStream();
      }
      renderSidebar();
      renderMain();
    }
  })();

  return {
    get mode() { return mode; },
    newDraft, selectThread,
    selectLegacyView(id: string | null) { beforeLegacySelect(id); },
    beforeLegacySelect, saveDraft, submit, renderSidebar, renderMain,
    dispose() {
      disposed = true;
      unsubscribe();
      inputEl.removeEventListener('input', saveDraft);
      clearInterval(maintenance);
      closeStream();
      document.removeEventListener('click', delegated);
    },
  };
}
