/**
 * session-handoff.ts - 同会话跨 Agent 交接前端模块
 *
 * 挂接于开发助手主会话：
 *   - 工具栏「交接」按钮触发
 *   - 输入框键入 `@` 弹出可用 Agent 快捷选择，选中后直接打开对应交接预览
 *   - 提供可编辑、自动脱敏的交接预览（原始目标、方案、文件清单、Git 变更、测试、未解决问题）
 *   - 必须显式勾选确认才按当前授权派发给真实 Agent（保留独立身份与运行记录）
 *   - 支持查看目标运行、处理待审批启动，以及返回原会话继续下一次交接
 */
import { escapeHtml as esc, html } from './html.js';
import { confirmAction, toast } from './ui.js';

type AuthorizationMode = 'full_access' | 'ask_approval' | 'read_only';

interface HandoffTarget {
  id: string;
  name: string;
  runtime: string;
  role: string;
  mode: AuthorizationMode;
  enabled: boolean;
  reason: string;
}

interface HandoffPacket {
  originalGoal: string;
  plan: string;
  files: string[];
  gitChanges: string;
  tests: string;
  openIssues: string;
  extraNote: string;
}

interface HandoffRecord {
  id: string;
  projectId: string;
  sourceSessionId: string;
  targetAgentId: string;
  targetAgentName: string;
  targetRuntime: string;
  targetConversationId: string | null;
  targetTaskId: string | null;
  targetRunId: string | null;
  targetRunStatus: string | null;
  targetTaskStatus: string | null;
  approvalId: string | null;
  approvalStatus: string | null;
  targetResultPreview: string | null;
  status: string;
  authorizationMode: AuthorizationMode;
  authorizationReason: string;
  packet: HandoffPacket;
  redactionCount: number;
  redactedFields: string[];
  previewDigest: string;
  createdAt: string;
  updatedAt: string;
  confirmedAt: string | null;
  returnedAt: string | null;
  returnSummary: string | null;
}

export interface SessionHandoffMountOptions {
  triggerButton: HTMLButtonElement;
  input: HTMLTextAreaElement;
  badgeEl?: HTMLElement | null;
  getContext: () => { projectId: string; sessionId: string };
  ensureSession: () => Promise<string>;
  onRefreshSession: () => Promise<void>;
  onOpenExternalConversation: (projectId: string, conversationId: string) => void;
}

const MODE_LABELS: Record<AuthorizationMode, string> = {
  full_access: '自动执行',
  ask_approval: '需审批',
  read_only: '只读',
};

const STATUS_LABELS: Record<string, string> = {
  preview: '待确认',
  dispatched: '已派发',
  awaiting_approval: '待审批',
  queued: '排队中',
  running: '运行中',
  completed: '已完成',
  failed: '失败',
  returned: '已返回原会话',
  cancelled: '已取消',
};

const FIELD_LABELS: Record<string, string> = {
  originalGoal: '原始目标',
  plan: '当前方案',
  files: '文件清单',
  gitChanges: 'Git 变更',
  tests: '测试与验证',
  openIssues: '未解决问题',
  extraNote: '补充说明',
};

async function requestJson<T>(url: string, body?: unknown): Promise<T> {
  const response = await fetch(url, body === undefined
    ? { cache: 'no-store' }
    : {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
  let payload: unknown = null;
  try {
    payload = await response.json();
  } catch {
    payload = null;
  }
  if (!response.ok || payload === null) {
    const message = (payload as { error?: unknown } | null)?.error;
    throw new Error(typeof message === 'string' && message.trim() ? message : `请求失败（HTTP ${response.status}）`);
  }
  return payload as T;
}

function shortId(value?: string | null): string {
  if (!value) return '—';
  return value.length > 10 ? value.slice(-8) : value;
}

export function mountSessionHandoff(options: SessionHandoffMountOptions) {
  const dialog = document.createElement('dialog');
  dialog.id = 'session-handoff-dialog';
  dialog.className = 'session-handoff-dialog';
  dialog.setAttribute('aria-labelledby', 'handoff-dialog-title');
  dialog.innerHTML = html`
    <div class="handoff-shell">
      <header class="handoff-header">
        <div>
          <h2 id="handoff-dialog-title">同会话跨 Agent 交接</h2>
          <p class="handoff-subtitle">生成脱敏预览并明确确认后，按当前授权交给目标 Agent 执行，保留各自身份与运行记录。</p>
        </div>
        <button type="button" class="text-action" data-handoff-close aria-label="关闭交接面板">关闭</button>
      </header>
      <div class="handoff-tabs" role="tablist" aria-label="交接面板视图">
        <button type="button" role="tab" data-handoff-tab="compose" aria-selected="true">发起交接</button>
        <button type="button" role="tab" data-handoff-tab="history" aria-selected="false">交接记录 <span data-handoff-history-count>0</span></button>
      </div>
      <p class="handoff-status" data-handoff-status role="status" aria-live="polite"></p>
      <p class="handoff-error" data-handoff-error role="alert" hidden></p>

      <section class="handoff-pane" data-handoff-pane="compose">
        <div class="handoff-target-row">
          <label class="handoff-field-inline">
            <span>目标 Agent</span>
            <select data-handoff-target aria-label="目标 Agent"></select>
          </label>
          <button type="button" class="outline-button" data-handoff-generate>生成脱敏预览</button>
        </div>
        <p class="handoff-permission-hint" data-handoff-permission></p>
        <div class="handoff-redaction-bar" data-handoff-redaction hidden></div>

        <form class="handoff-form" data-handoff-form hidden>
          <label>
            <span>原始目标</span>
            <textarea name="originalGoal" rows="2" maxlength="4000"></textarea>
          </label>
          <label>
            <span>当前方案</span>
            <textarea name="plan" rows="3" maxlength="6000"></textarea>
          </label>
          <label>
            <span>文件清单（每行一个路径）</span>
            <textarea name="files" rows="3" placeholder="src/example.ts"></textarea>
          </label>
          <label>
            <span>Git 变更</span>
            <textarea name="gitChanges" rows="3" maxlength="8000"></textarea>
          </label>
          <label>
            <span>测试与验证</span>
            <textarea name="tests" rows="2" maxlength="4000"></textarea>
          </label>
          <label>
            <span>未解决问题</span>
            <textarea name="openIssues" rows="2" maxlength="4000"></textarea>
          </label>
          <label>
            <span>补充说明（可选）</span>
            <textarea name="extraNote" rows="2" maxlength="2000" placeholder="给目标 Agent 的额外注意点"></textarea>
          </label>
          <div class="handoff-preview-actions">
            <button type="button" class="outline-button" data-handoff-save>保存预览修改</button>
            <button type="button" class="text-action" data-handoff-cancel-preview>取消预览</button>
          </div>
          <label class="handoff-confirm-check">
            <input type="checkbox" data-handoff-confirmed />
            <span data-handoff-confirm-label>我已核对以上脱敏内容，并确认按当前授权交给目标 Agent 执行。</span>
          </label>
          <div class="handoff-submit-row">
            <button type="submit" class="primary-button" data-handoff-submit disabled>确认并交接执行</button>
          </div>
        </form>
      </section>

      <section class="handoff-pane" data-handoff-pane="history" hidden>
        <div class="handoff-history-toolbar">
          <button type="button" class="outline-button" data-handoff-refresh>刷新状态</button>
        </div>
        <div class="handoff-history-list" data-handoff-history></div>
      </section>
    </div>
  `;
  document.body.append(dialog);

  // @Agent 自动补全菜单，挂在 body 上并用 fixed 定位，避免被外层裁切或顶栏遮挡
  const mentionMenu = document.createElement('div');
  mentionMenu.className = 'handoff-mention-menu';
  mentionMenu.setAttribute('role', 'listbox');
  mentionMenu.setAttribute('aria-label', '选择要交接的 Agent');
  mentionMenu.hidden = true;
  document.body.append(mentionMenu);

  function positionMentionMenu() {
    const rect = options.input.getBoundingClientRect();
    const margin = 8;
    const width = Math.min(340, window.innerWidth - margin * 2);
    const left = Math.max(margin, Math.min(rect.left, window.innerWidth - width - margin));
    const spaceAbove = rect.top - margin;
    const spaceBelow = window.innerHeight - rect.bottom - margin;
    mentionMenu.style.left = `${left}px`;
    mentionMenu.style.width = `${width}px`;
    if (spaceAbove >= 160 || spaceAbove >= spaceBelow) {
      mentionMenu.style.top = '';
      mentionMenu.style.bottom = `${Math.max(margin, window.innerHeight - rect.top + 6)}px`;
    } else {
      mentionMenu.style.bottom = '';
      mentionMenu.style.top = `${Math.max(margin, rect.bottom + 6)}px`;
    }
  }

  const q = <T extends HTMLElement>(selector: string) => dialog.querySelector<T>(selector)!;
  const targetSelect = q<HTMLSelectElement>('[data-handoff-target]');
  const generateBtn = q<HTMLButtonElement>('[data-handoff-generate]');
  const permissionEl = q<HTMLElement>('[data-handoff-permission]');
  const redactionEl = q<HTMLElement>('[data-handoff-redaction]');
  const form = q<HTMLFormElement>('[data-handoff-form]');
  const saveBtn = q<HTMLButtonElement>('[data-handoff-save]');
  const cancelBtn = q<HTMLButtonElement>('[data-handoff-cancel-preview]');
  const confirmCheck = q<HTMLInputElement>('[data-handoff-confirmed]');
  const confirmLabel = q<HTMLElement>('[data-handoff-confirm-label]');
  const submitBtn = q<HTMLButtonElement>('[data-handoff-submit]');
  const statusEl = q<HTMLElement>('[data-handoff-status]');
  const errorEl = q<HTMLElement>('[data-handoff-error]');
  const historyList = q<HTMLElement>('[data-handoff-history]');
  const historyCount = q<HTMLElement>('[data-handoff-history-count]');
  const refreshBtn = q<HTMLButtonElement>('[data-handoff-refresh]');

  let targets: HandoffTarget[] = [];
  let handoffs: HandoffRecord[] = [];
  let activePreview: HandoffRecord | null = null;
  let activeTab: 'compose' | 'history' = 'compose';
  let busy = false;
  let activeProjectId = '';
  let activeSessionId = '';
  let mentionTargets: HandoffTarget[] = [];
  let mentionTokenRange: { start: number; end: number } | null = null;

  function setError(err: unknown) {
    const message = err instanceof Error ? err.message : (typeof err === 'string' ? err : '');
    errorEl.textContent = message;
    errorEl.hidden = !message;
  }

  function setStatus(text: string) {
    statusEl.textContent = text;
  }

  function setBusy(next: boolean) {
    busy = next;
    generateBtn.disabled = next || !targetSelect.value;
    saveBtn.disabled = next || !activePreview;
    cancelBtn.disabled = next || !activePreview;
    refreshBtn.disabled = next;
    syncSubmitState();
  }

  function selectedTarget(): HandoffTarget | undefined {
    const id = activePreview ? activePreview.targetAgentId : targetSelect.value;
    return targets.find(item => item.id === id);
  }

  function syncSubmitState() {
    const target = selectedTarget();
    const mode = activePreview?.authorizationMode ?? target?.mode ?? 'read_only';
    const allowed = mode !== 'read_only';
    submitBtn.disabled = busy || !activePreview || !allowed || !confirmCheck.checked;
    const name = activePreview?.targetAgentName ?? target?.name ?? '目标 Agent';
    confirmLabel.textContent = `我已核对以上脱敏内容，并确认按「${MODE_LABELS[mode]}」授权交给 ${name} 执行（保留独立身份与运行记录）。`;
    if (target) {
      permissionEl.textContent = `${target.name}（${target.runtime}）· ${MODE_LABELS[mode]} · ${target.reason}`;
      permissionEl.dataset.mode = mode;
    } else if (!targets.length) {
      permissionEl.textContent = '当前项目没有可用的外部或角色 Agent。';
      permissionEl.dataset.mode = 'none';
    } else {
      permissionEl.textContent = '';
      permissionEl.dataset.mode = 'none';
    }
  }

  function switchTab(tab: 'compose' | 'history') {
    activeTab = tab;
    for (const button of dialog.querySelectorAll<HTMLButtonElement>('[data-handoff-tab]')) {
      button.setAttribute('aria-selected', String(button.dataset.handoffTab === tab));
    }
    for (const pane of dialog.querySelectorAll<HTMLElement>('[data-handoff-pane]')) {
      pane.hidden = pane.dataset.handoffPane !== tab;
    }
  }

  function readFormPacket(): HandoffPacket {
    const data = new FormData(form);
    const filesRaw = String(data.get('files') ?? '');
    return {
      originalGoal: String(data.get('originalGoal') ?? ''),
      plan: String(data.get('plan') ?? ''),
      files: filesRaw.split(/[\r\n,]+/).map(item => item.trim()).filter(Boolean),
      gitChanges: String(data.get('gitChanges') ?? ''),
      tests: String(data.get('tests') ?? ''),
      openIssues: String(data.get('openIssues') ?? ''),
      extraNote: String(data.get('extraNote') ?? ''),
    };
  }

  function applyPreview(record: HandoffRecord | null) {
    activePreview = record;
    confirmCheck.checked = false;
    if (!record) {
      form.hidden = true;
      redactionEl.hidden = true;
      redactionEl.textContent = '';
      syncSubmitState();
      return;
    }
    targetSelect.value = record.targetAgentId;
    (form.elements.namedItem('originalGoal') as HTMLTextAreaElement).value = record.packet.originalGoal;
    (form.elements.namedItem('plan') as HTMLTextAreaElement).value = record.packet.plan;
    (form.elements.namedItem('files') as HTMLTextAreaElement).value = record.packet.files.join('\n');
    (form.elements.namedItem('gitChanges') as HTMLTextAreaElement).value = record.packet.gitChanges;
    (form.elements.namedItem('tests') as HTMLTextAreaElement).value = record.packet.tests;
    (form.elements.namedItem('openIssues') as HTMLTextAreaElement).value = record.packet.openIssues;
    (form.elements.namedItem('extraNote') as HTMLTextAreaElement).value = record.packet.extraNote;

    const fieldText = record.redactedFields.map(key => FIELD_LABELS[key] ?? key).join('、');
    redactionEl.textContent = record.redactionCount > 0
      ? `已自动脱敏 ${record.redactionCount} 处敏感信息（涉及：${fieldText}）· 摘要 ${record.previewDigest}`
      : `未检测到常见敏感凭证，仍建议人工核对后再确认 · 摘要 ${record.previewDigest}`;
    redactionEl.dataset.redacted = record.redactionCount > 0 ? 'true' : 'false';
    redactionEl.hidden = false;
    form.hidden = false;
    syncSubmitState();
  }

  function updateBadge() {
    historyCount.textContent = String(handoffs.length);
    if (options.badgeEl) {
      options.badgeEl.hidden = handoffs.length === 0;
      options.badgeEl.textContent = handoffs.length > 99 ? '99+' : String(handoffs.length);
    }
  }

  function renderTargets(preselectId?: string) {
    const previous = preselectId || targetSelect.value;
    if (!targets.length) {
      targetSelect.innerHTML = '<option value="">无可用 Agent</option>';
      targetSelect.disabled = true;
      generateBtn.disabled = true;
      syncSubmitState();
      return;
    }
    targetSelect.disabled = false;
    targetSelect.innerHTML = targets.map(t => html`
      <option value="${t.id}">${t.name}（${t.runtime} · ${MODE_LABELS[t.mode]}）</option>
    `).join('');
    if (previous && targets.some(t => t.id === previous)) {
      targetSelect.value = previous;
    }
    generateBtn.disabled = busy || !targetSelect.value;
    syncSubmitState();
  }

  function renderHistory() {
    updateBadge();
    if (!handoffs.length) {
      historyList.innerHTML = '<p class="handoff-empty">当前会话尚无跨 Agent 交接记录。</p>';
      return;
    }
    historyList.innerHTML = handoffs.map(item => {
      const statusLabel = STATUS_LABELS[item.status] ?? item.status;
      const canEdit = item.status === 'preview';
      const canOpen = Boolean(item.targetConversationId);
      const canApprove = item.status === 'awaiting_approval' && Boolean(item.approvalId);
      const canReturn = !['preview', 'cancelled', 'returned'].includes(item.status);
      return `
        <article class="handoff-card" data-handoff-id="${esc(item.id)}" data-status="${esc(item.status)}">
          <div class="handoff-card-head">
            <strong>${esc(item.targetAgentName)} <small>${esc(item.targetRuntime)}</small></strong>
            <span class="handoff-pill" data-status="${esc(item.status)}">${esc(statusLabel)}</span>
          </div>
          <p class="handoff-meta">
            交接 <code>${esc(shortId(item.id))}</code>
            · 授权 ${esc(MODE_LABELS[item.authorizationMode] ?? item.authorizationMode)}
            · 脱敏 ${item.redactionCount} 处
            ${item.targetConversationId ? ` · 会话 <code>${esc(shortId(item.targetConversationId))}</code>` : ''}
            ${item.targetTaskId ? ` · 任务 <code>${esc(shortId(item.targetTaskId))}</code>` : ''}
            ${item.targetRunId ? ` · 运行 <code>${esc(shortId(item.targetRunId))}</code>` : ''}
          </p>
          ${item.targetResultPreview ? `<pre class="handoff-result">${esc(item.targetResultPreview)}</pre>` : ''}
          ${item.returnSummary ? `<p class="handoff-return-note">已返回原会话：${esc(item.returnSummary)}</p>` : ''}
          <div class="handoff-card-actions">
            ${canEdit ? `<button type="button" class="outline-button" data-action="edit" data-id="${esc(item.id)}">继续编辑预览</button>` : ''}
            ${canApprove ? `<button type="button" class="primary-button" data-action="approve" data-approval="${esc(item.approvalId!)}" data-name="${esc(item.targetAgentName)}">批准启动</button>` : ''}
            ${canOpen ? `<button type="button" class="outline-button" data-action="open" data-conv="${esc(item.targetConversationId!)}">查看目标运行</button>` : ''}
            ${canReturn ? `<button type="button" class="outline-button" data-action="return" data-id="${esc(item.id)}">返回原会话继续交接</button>` : ''}
          </div>
        </article>
      `;
    }).join('');
  }

  async function loadData(preselectAgentId?: string) {
    const ctx = options.getContext();
    if (!ctx.projectId) {
      throw new Error('请先选择项目');
    }
    activeProjectId = ctx.projectId;
    activeSessionId = ctx.sessionId || await options.ensureSession();

    const [targetRes, listRes] = await Promise.all([
      requestJson<{ targets: HandoffTarget[] }>(`/api/projects/${encodeURIComponent(activeProjectId)}/handoffs/targets`),
      requestJson<{ handoffs: HandoffRecord[] }>(`/api/assistant/sessions/${encodeURIComponent(activeSessionId)}/handoffs?projectId=${encodeURIComponent(activeProjectId)}`),
    ]);
    targets = targetRes.targets;
    handoffs = listRes.handoffs;
    renderTargets(preselectAgentId);
    renderHistory();
  }

  async function generatePreview(agentId?: string) {
    const chosenId = agentId || targetSelect.value;
    if (!chosenId) {
      setError('请先选择目标 Agent');
      return;
    }
    setError('');
    setBusy(true);
    setStatus('正在从当前会话与 Git 状态生成脱敏预览…');
    try {
      const record = await requestJson<HandoffRecord>(
        `/api/assistant/sessions/${encodeURIComponent(activeSessionId)}/handoffs/preview`,
        { projectId: activeProjectId, targetAgentId: chosenId },
      );
      applyPreview(record);
      handoffs = [record, ...handoffs.filter(item => item.id !== record.id)];
      renderHistory();
      switchTab('compose');
      setStatus('预览已生成，可继续编辑并核对脱敏结果后确认交接。');
    } catch (err) {
      setError(err);
      setStatus('');
    } finally {
      setBusy(false);
    }
  }

  async function openDialog(preselectAgentId?: string, autoPreview = false) {
    setError('');
    setStatus('正在加载可用 Agent 与交接记录…');
    if (!dialog.open) dialog.showModal();
    setBusy(true);
    try {
      await loadData(preselectAgentId);
      setStatus('');
      if (autoPreview && preselectAgentId) {
        await generatePreview(preselectAgentId);
      } else {
        switchTab('compose');
      }
    } catch (err) {
      setError(err);
      setStatus('');
    } finally {
      setBusy(false);
    }
  }

  async function savePreview() {
    if (!activePreview) return;
    setError('');
    setBusy(true);
    setStatus('正在保存并重新脱敏预览…');
    try {
      const updated = await requestJson<HandoffRecord>(
        `/api/handoffs/${encodeURIComponent(activePreview.id)}/preview`,
        {
          projectId: activeProjectId,
          packet: readFormPacket(),
          expectedDigest: activePreview.previewDigest,
        },
      );
      applyPreview(updated);
      handoffs = handoffs.map(item => item.id === updated.id ? updated : item);
      renderHistory();
      setStatus('预览修改已保存并重新脱敏。');
    } catch (err) {
      setError(err);
      setStatus('');
    } finally {
      setBusy(false);
    }
  }

  async function cancelActivePreview() {
    if (!activePreview) return;
    setError('');
    setBusy(true);
    try {
      const cancelled = await requestJson<HandoffRecord>(
        `/api/handoffs/${encodeURIComponent(activePreview.id)}/cancel`,
        { projectId: activeProjectId },
      );
      handoffs = handoffs.map(item => item.id === cancelled.id ? cancelled : item);
      applyPreview(null);
      renderHistory();
      setStatus('已取消该交接预览。');
    } catch (err) {
      setError(err);
    } finally {
      setBusy(false);
    }
  }

  async function confirmDispatch() {
    if (!activePreview) return;
    if (!confirmCheck.checked) {
      setError('请先勾选确认，再派发给目标 Agent');
      return;
    }
    setError('');
    setBusy(true);
    setStatus(`正在按授权交接给 ${activePreview.targetAgentName}…`);
    try {
      const dispatched = await requestJson<HandoffRecord>(
        `/api/handoffs/${encodeURIComponent(activePreview.id)}/confirm`,
        {
          projectId: activeProjectId,
          confirmed: true,
          packet: readFormPacket(),
          expectedDigest: activePreview.previewDigest,
        },
      );
      handoffs = handoffs.map(item => item.id === dispatched.id ? dispatched : item);
      applyPreview(null);
      renderHistory();
      switchTab('history');
      await options.onRefreshSession();
      setStatus(dispatched.status === 'awaiting_approval'
        ? `已创建 ${dispatched.targetAgentName} 的交接任务，等待启动审批。`
        : `已交接给 ${dispatched.targetAgentName} 执行，原会话已记录。`);
      toast(dispatched.status === 'awaiting_approval' ? '交接任务已创建，待审批启动' : `已交接给 ${dispatched.targetAgentName}`);
    } catch (err) {
      setError(err);
      setStatus('');
    } finally {
      setBusy(false);
    }
  }

  async function refreshHistory() {
    setError('');
    setBusy(true);
    try {
      await loadData();
      setStatus('交接状态已刷新。');
    } catch (err) {
      setError(err);
    } finally {
      setBusy(false);
    }
  }

  // @Agent 自动补全逻辑
  function closeMentionMenu() {
    mentionMenu.hidden = true;
    mentionMenu.replaceChildren();
    mentionTokenRange = null;
  }

  async function handleMentionInput() {
    const ctx = options.getContext();
    if (!ctx.projectId) {
      closeMentionMenu();
      return;
    }
    const cursor = options.input.selectionStart ?? options.input.value.length;
    const before = options.input.value.slice(0, cursor);
    const match = /(^|\s)@([^\s@]{0,30})$/.exec(before);
    if (!match) {
      closeMentionMenu();
      return;
    }
    const query = (match[2] ?? '').toLowerCase();
    mentionTokenRange = { start: cursor - query.length - 1, end: cursor };
    if (!mentionTargets.length || activeProjectId !== ctx.projectId) {
      try {
        activeProjectId = ctx.projectId;
        const res = await requestJson<{ targets: HandoffTarget[] }>(`/api/projects/${encodeURIComponent(ctx.projectId)}/handoffs/targets`);
        mentionTargets = res.targets;
      } catch {
        closeMentionMenu();
        return;
      }
    }
    const filtered = mentionTargets.filter(item =>
      !query ||
      item.name.toLowerCase().includes(query) ||
      item.runtime.toLowerCase().includes(query) ||
      item.id.toLowerCase().includes(query),
    );
    if (!filtered.length) {
      closeMentionMenu();
      return;
    }
    mentionMenu.innerHTML = filtered.slice(0, 8).map(item => html`
      <button type="button" role="option" data-mention-agent="${item.id}" class="handoff-mention-item">
        <strong>@${item.name}</strong>
        <span>${item.runtime} · ${MODE_LABELS[item.mode]}</span>
      </button>
    `).join('');
    mentionMenu.hidden = false;
    positionMentionMenu();
  }

  mentionMenu.addEventListener('mousedown', event => {
    // 防止点击菜单项时先触发 textarea blur 关闭菜单
    event.preventDefault();
  });

  mentionMenu.addEventListener('click', event => {
    const button = (event.target as Element).closest<HTMLButtonElement>('[data-mention-agent]');
    if (!button) return;
    const agentId = button.dataset.mentionAgent!;
    if (mentionTokenRange) {
      const value = options.input.value;
      options.input.value = (value.slice(0, mentionTokenRange.start) + value.slice(mentionTokenRange.end)).trimStart();
    }
    closeMentionMenu();
    void openDialog(agentId, true);
  });

  options.input.addEventListener('input', () => {
    void handleMentionInput();
  });
  options.input.addEventListener('keydown', event => {
    if (event.key === 'Escape' && !mentionMenu.hidden) {
      event.preventDefault();
      closeMentionMenu();
    }
  });
  options.input.addEventListener('blur', () => {
    // 延迟关闭以便点击菜单项生效
    setTimeout(closeMentionMenu, 160);
  });

  // 事件绑定
  options.triggerButton.addEventListener('click', () => {
    void openDialog();
  });
  q('[data-handoff-close]').addEventListener('click', () => dialog.close());
  for (const button of dialog.querySelectorAll<HTMLButtonElement>('[data-handoff-tab]')) {
    button.addEventListener('click', () => {
      switchTab(button.dataset.handoffTab === 'history' ? 'history' : 'compose');
      if (activeTab === 'history') void refreshHistory();
    });
  }
  targetSelect.addEventListener('change', () => {
    if (activePreview && activePreview.targetAgentId !== targetSelect.value) {
      applyPreview(null);
    }
    generateBtn.disabled = busy || !targetSelect.value;
    syncSubmitState();
  });
  generateBtn.addEventListener('click', () => {
    void generatePreview();
  });
  saveBtn.addEventListener('click', () => {
    void savePreview();
  });
  cancelBtn.addEventListener('click', () => {
    void cancelActivePreview();
  });
  confirmCheck.addEventListener('change', syncSubmitState);
  form.addEventListener('submit', event => {
    event.preventDefault();
    void confirmDispatch();
  });
  refreshBtn.addEventListener('click', () => {
    void refreshHistory();
  });

  historyList.addEventListener('click', event => {
    const button = (event.target as Element).closest<HTMLButtonElement>('button[data-action]');
    if (!button) return;
    const action = button.dataset.action;
    if (action === 'edit') {
      const record = handoffs.find(item => item.id === button.dataset.id);
      if (record) {
        applyPreview(record);
        switchTab('compose');
      }
      return;
    }
    if (action === 'open' && button.dataset.conv) {
      dialog.close();
      options.onOpenExternalConversation(activeProjectId, button.dataset.conv);
      return;
    }
    if (action === 'approve' && button.dataset.approval) {
      const approvalId = button.dataset.approval;
      const agentName = button.dataset.name ?? '目标 Agent';
      void (async () => {
        const ok = await confirmAction({
          title: '批准跨 Agent 交接启动',
          message: `确认按当前权限启动 ${agentName} 执行此次已脱敏的交接任务？`,
          confirmLabel: '批准启动',
        });
        if (!ok) return;
        setBusy(true);
        setError('');
        try {
          await requestJson(`/api/approvals/${encodeURIComponent(approvalId)}`, { approved: true });
          toast(`已批准 ${agentName} 启动执行`);
          await loadData();
          await options.onRefreshSession();
        } catch (err) {
          setError(err);
        } finally {
          setBusy(false);
        }
      })();
      return;
    }
    if (action === 'return' && button.dataset.id) {
      const handoffId = button.dataset.id;
      void (async () => {
        setBusy(true);
        setError('');
        try {
          const returned = await requestJson<HandoffRecord>(
            `/api/handoffs/${encodeURIComponent(handoffId)}/return`,
            { projectId: activeProjectId },
          );
          handoffs = handoffs.map(item => item.id === returned.id ? returned : item);
          renderHistory();
          await options.onRefreshSession();
          switchTab('compose');
          setStatus('已将本次交接结果返回原会话，可继续选择下一个 Agent 发起交接。');
          toast('已返回原会话，可继续下一次交接');
        } catch (err) {
          setError(err);
        } finally {
          setBusy(false);
        }
      })();
    }
  });

  return {
    async syncCount() {
      const ctx = options.getContext();
      if (!ctx.projectId || !ctx.sessionId) {
        handoffs = [];
        updateBadge();
        return;
      }
      if (activeProjectId !== ctx.projectId) {
        mentionTargets = [];
        activeProjectId = ctx.projectId;
      }
      try {
        const listRes = await requestJson<{ handoffs: HandoffRecord[] }>(
          `/api/assistant/sessions/${encodeURIComponent(ctx.sessionId)}/handoffs?projectId=${encodeURIComponent(ctx.projectId)}`,
        );
        handoffs = listRes.handoffs;
        updateBadge();
      } catch {
        // 静默忽略未登录或切换中的计数查询
      }
    },
    open: openDialog,
    close: () => dialog.close(),
  };
}
