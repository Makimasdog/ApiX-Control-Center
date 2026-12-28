/**
 * task-feedback.ts - 跨项目长任务提醒收件箱、去重站内提醒与主动开启的系统通知
 *
 * 所属层级：Web 界面
 * 核心功能：
 *   1. 在顶栏挂载「提醒」按钮与未读角标，复用既有 apix:snapshot 事件
 *   2. 首次加载建立基线不弹历史轰炸；新增完成/失败/待审批/待交互产生去重提醒
 *   3. 收件箱支持按全部/未读/当前项目/后台项目筛选，点击可定位真实项目与运行
 *   4. 系统通知默认关闭，仅在用户主动点击开启且浏览器授权后发送，权限拒绝时平滑降级
 * 约束：仅保存最小脱敏元数据到 localStorage，不存 prompt 全文/密钥/payload。
 */
import {html} from './html.js';
import {
  FEEDBACK_KIND_LABELS,
  FEEDBACK_STORAGE_KEY,
  applyFeedbackSnapshot,
  clearReadFeedback,
  itemNeedsMe,
  markAllFeedbackRead,
  markFeedbackRead,
  notificationPermissionLabel,
  parseFeedbackState,
  serializeFeedbackState,
  unreadFeedbackCount,
  type FeedbackItem,
  type FeedbackPersistedState,
  type FeedbackSnapshot,
} from './task-feedback-model.js';

export interface TaskFeedbackOptions {
  getCurrentProjectId: () => string;
  selectProject: (projectId: string) => Promise<boolean> | boolean;
  go: (page: string) => void;
  openTask: (taskId: string, showDetails?: boolean) => Promise<void> | void;
}

type InboxFilter = 'all' | 'unread' | 'mine' | 'archive' | 'current' | 'background';

const MAX_ACTIVE_TOASTS = 3;
const TOAST_TTL_MS = 6500;

function readStorage(): FeedbackPersistedState {
  try {
    return parseFeedbackState(localStorage.getItem(FEEDBACK_STORAGE_KEY));
  } catch {
    return parseFeedbackState(null);
  }
}

function writeStorage(state: FeedbackPersistedState): void {
  try {
    localStorage.setItem(FEEDBACK_STORAGE_KEY, serializeFeedbackState(state));
  } catch {
    // 隐私模式或存储配额满时不影响站内提醒运行。
  }
}

function getPermission(): NotificationPermission | 'unsupported' {
  if (typeof window === 'undefined' || typeof window.Notification === 'undefined') return 'unsupported';
  return window.Notification.permission;
}

function formatTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  return date.toLocaleTimeString('zh-CN', {hour: '2-digit', minute: '2-digit'});
}

export function mountTaskFeedback(options: TaskFeedbackOptions) {
  let state = readStorage();
  let initialized = false;
  let filter: InboxFilter = 'all';
  let systemNote = '';

  const button = document.createElement('button');
  button.type = 'button';
  button.id = 'task-feedback-open';
  button.className = 'top-model-button task-feedback-trigger';
  button.setAttribute('aria-haspopup', 'dialog');
  button.setAttribute('aria-controls', 'task-feedback-dialog');
  button.setAttribute('aria-label', '长任务提醒收件箱');
  button.innerHTML = html`<span class="task-feedback-label">提醒</span><span class="task-feedback-badge" id="task-feedback-badge" hidden>0</span>`;

  const topbarActions = document.querySelector<HTMLElement>('.topbar-actions');
  if (topbarActions) {
    topbarActions.prepend(button);
  }

  const dialog = document.createElement('dialog');
  dialog.id = 'task-feedback-dialog';
  dialog.className = 'assistant-dialog task-feedback-dialog';
  dialog.setAttribute('aria-labelledby', 'task-feedback-title');
  dialog.innerHTML = html`
    <header class="task-feedback-head">
      <div>
        <h2 id="task-feedback-title">任务提醒收件箱</h2>
        <p class="task-feedback-sub">跨项目跟踪完成、失败、待审批与待确认；首次加载不回放历史弹窗。</p>
      </div>
      <button type="button" class="text-action" data-feedback-close aria-label="关闭提醒收件箱">关闭</button>
    </header>
    <section class="task-feedback-system" aria-label="系统通知设置">
      <div class="task-feedback-system-row">
        <label class="task-feedback-switch">
          <input type="checkbox" id="task-feedback-system-toggle">
          <span>启用系统通知</span>
        </label>
        <span class="task-feedback-permission" id="task-feedback-permission" role="status">未开启</span>
        <button type="button" class="outline-button" id="task-feedback-request-permission">开启权限</button>
      </div>
      <p class="task-feedback-system-note" id="task-feedback-system-note" role="status" aria-live="polite"></p>
    </section>
    <div class="task-feedback-toolbar">
      <div class="task-feedback-filters" role="group" aria-label="筛选提醒">
        <button type="button" class="is-current" data-feedback-filter="all" aria-pressed="true">全部</button>
        <button type="button" data-feedback-filter="mine" aria-pressed="false">本人需处理</button>
        <button type="button" data-feedback-filter="unread" aria-pressed="false">未读</button>
        <button type="button" data-feedback-filter="current" aria-pressed="false">当前项目</button>
        <button type="button" data-feedback-filter="background" aria-pressed="false">后台项目</button>
        <button type="button" data-feedback-filter="archive" aria-pressed="false">已结束归档</button>
      </div>
      <div class="task-feedback-bulk">
        <button type="button" class="text-action" data-feedback-read-all>全部已读</button>
        <button type="button" class="text-action" data-feedback-clear-read>清空已读</button>
      </div>
    </div>
    <div id="task-feedback-list" class="task-feedback-list" aria-live="polite"></div>`;
  document.body.append(dialog);

  const toastRegion = document.createElement('section');
  toastRegion.id = 'task-feedback-toasts';
  toastRegion.className = 'task-feedback-toasts';
  toastRegion.setAttribute('aria-label', '实时任务提醒');
  toastRegion.setAttribute('aria-live', 'polite');
  document.body.append(toastRegion);

  const badge = button.querySelector<HTMLElement>('#task-feedback-badge')!;
  const listEl = dialog.querySelector<HTMLElement>('#task-feedback-list')!;
  const permissionEl = dialog.querySelector<HTMLElement>('#task-feedback-permission')!;
  const noteEl = dialog.querySelector<HTMLElement>('#task-feedback-system-note')!;
  const toggleEl = dialog.querySelector<HTMLInputElement>('#task-feedback-system-toggle')!;
  const requestBtn = dialog.querySelector<HTMLButtonElement>('#task-feedback-request-permission')!;

  function persist(next: FeedbackPersistedState): void {
    state = next;
    writeStorage(state);
  }

  function updateBadge(): void {
    const count = unreadFeedbackCount(state);
    badge.hidden = count === 0;
    badge.textContent = count > 99 ? '99+' : String(count);
    button.setAttribute('aria-label', count ? `长任务提醒收件箱（${count} 条未读）` : '长任务提醒收件箱');
  }

  function syncSystemControls(): void {
    const permission = getPermission();
    permissionEl.textContent = notificationPermissionLabel(permission);
    permissionEl.dataset.permission = permission;
    toggleEl.disabled = permission === 'unsupported' || permission === 'denied';
    toggleEl.checked = permission === 'granted' && state.systemEnabled;
    requestBtn.hidden = permission === 'granted' || permission === 'unsupported';
    requestBtn.disabled = permission === 'denied';
    if (permission === 'denied') {
      noteEl.textContent = systemNote || '浏览器已拒绝系统通知权限；请在浏览器设置中重新允许，站内提醒仍正常可用。';
    } else if (permission === 'unsupported') {
      noteEl.textContent = '当前环境不支持系统通知，仅使用站内提醒。';
    } else if (permission === 'granted') {
      noteEl.textContent = systemNote || (state.systemEnabled ? '新完成、失败或待审批事件会同时发送系统通知。' : '已获授权，勾选开关后才会发送系统通知。');
    } else {
      noteEl.textContent = systemNote || '默认仅使用站内提醒；点击“开启权限”才会向浏览器请求通知权限。';
    }
  }

  function visibleItems(): FeedbackItem[] {
    const currentProjectId = options.getCurrentProjectId();
    return state.items.filter(item => {
      if (filter === 'archive') return Boolean(item.resolved);
      if (item.resolved) return false;
      if (filter === 'mine') return itemNeedsMe(item);
      if (filter === 'unread') return !item.read;
      if (filter === 'current') return item.projectId === currentProjectId;
      if (filter === 'background') return item.projectId !== currentProjectId;
      return true;
    });
  }

  function renderInbox(): void {
    updateBadge();
    syncSystemControls();
    for (const btn of dialog.querySelectorAll<HTMLButtonElement>('[data-feedback-filter]')) {
      const active = btn.dataset.feedbackFilter === filter;
      btn.classList.toggle('is-current', active);
      btn.setAttribute('aria-pressed', String(active));
    }
    const items = visibleItems();
    const currentProjectId = options.getCurrentProjectId();
    if (!items.length) {
      listEl.innerHTML = html`<p class="task-feedback-empty">暂无符合条件的提醒。</p>`;
      return;
    }
    listEl.innerHTML = items.map(item => {
      const isBackground = Boolean(currentProjectId && item.projectId !== currentProjectId);
      const scopeLabel = isBackground ? `后台 · ${item.projectName}` : item.projectName;
      const markButton = item.resolved
        ? '<span class="task-feedback-resolved-tag">已消退</span>'
        : item.read
          ? ''
          : html`<button type="button" class="text-action task-feedback-mark" data-feedback-mark-read="${item.id}" aria-label="标为已读">已读</button>`;
      return html`<article class="task-feedback-item ${item.read ? 'is-read' : 'is-unread'}" data-feedback-kind="${item.kind}" data-feedback-id="${item.id}">
        <button type="button" class="task-feedback-item-main" data-feedback-open="${item.id}">
          <span class="task-feedback-item-meta">
            <span class="task-feedback-kind" data-kind="${item.kind}">${FEEDBACK_KIND_LABELS[item.kind]}</span>
            <span class="task-feedback-project">${scopeLabel}</span>
            <time>${formatTime(item.createdAt)}</time>
          </span>
          <strong>${item.title}</strong>
          <small>${item.summary}</small>
        </button>` + markButton + html`</article>`;
    }).join('');
  }

  async function navigateToItem(item: FeedbackItem): Promise<void> {
    if (item.projectId && item.projectId !== options.getCurrentProjectId()) {
      const ok = await options.selectProject(item.projectId);
      if (!ok) return;
    }
    persist(markFeedbackRead(state, item.id));
    renderInbox();
    if (dialog.open) dialog.close();
    if (item.runId && item.taskId && !item.conversationId) {
      options.go('assistant');
      document.dispatchEvent(new CustomEvent('apix:open-agent-run', {
        detail: {runId: item.runId, taskId: item.taskId, workspace: false},
      }));
      return;
    }
    if (item.taskId) {
      if (item.kind === 'failed' || item.kind === 'attention' || item.kind === 'approval' || item.kind === 'interaction') {
        if (document.getElementById('workspace-views')) {
          document.dispatchEvent(new CustomEvent('apix:board-select-task', {detail: {taskId: item.taskId, projectId: item.projectId}}));
          return;
        }
      }
      await options.openTask(item.taskId, item.kind === 'approval' || item.kind === 'failed');
      return;
    }
    options.go('overview');
  }

  function dismissToast(el: HTMLElement): void {
    el.remove();
  }

  function showToast(item: FeedbackItem): void {
    while (toastRegion.children.length >= MAX_ACTIVE_TOASTS) {
      toastRegion.firstElementChild?.remove();
    }
    const currentProjectId = options.getCurrentProjectId();
    const isBackground = Boolean(currentProjectId && item.projectId !== currentProjectId);
    const toastEl = document.createElement('article');
    toastEl.className = 'task-feedback-toast';
    toastEl.dataset.feedbackKind = item.kind;
    toastEl.dataset.dedupeKey = item.dedupeKey;
    toastEl.innerHTML = html`
      <button type="button" class="task-feedback-toast-main">
        <span class="task-feedback-item-meta">
          <span class="task-feedback-kind" data-kind="${item.kind}">${FEEDBACK_KIND_LABELS[item.kind]}</span>
          <span class="task-feedback-project">${isBackground ? `后台 · ${item.projectName}` : item.projectName}</span>
        </span>
        <strong>${item.title}</strong>
        <small>${item.summary}</small>
      </button>
      <button type="button" class="task-feedback-toast-close" aria-label="关闭此提醒">×</button>`;
    const timer = window.setTimeout(() => dismissToast(toastEl), TOAST_TTL_MS);
    toastEl.querySelector<HTMLButtonElement>('.task-feedback-toast-main')!.addEventListener('click', () => {
      window.clearTimeout(timer);
      dismissToast(toastEl);
      void navigateToItem(item);
    });
    toastEl.querySelector<HTMLButtonElement>('.task-feedback-toast-close')!.addEventListener('click', () => {
      window.clearTimeout(timer);
      dismissToast(toastEl);
    });
    toastRegion.append(toastEl);
  }

  function sendSystemNotification(item: FeedbackItem): void {
    if (!state.systemEnabled || getPermission() !== 'granted') return;
    try {
      const currentProjectId = options.getCurrentProjectId();
      const prefix = currentProjectId && item.projectId !== currentProjectId ? `[后台 · ${item.projectName}] ` : `[${item.projectName}] `;
      const notification = new window.Notification(`${prefix}${FEEDBACK_KIND_LABELS[item.kind]}`, {
        body: item.title + (item.summary ? `\n${item.summary}` : ''),
        tag: item.dedupeKey,
      });
      notification.onclick = () => {
        window.focus();
        notification.close();
        void navigateToItem(item);
      };
    } catch {
      systemNote = '系统通知发送失败，已降级为站内提醒。';
      syncSystemControls();
    }
  }

  async function requestSystemPermission(): Promise<void> {
    if (getPermission() === 'unsupported') {
      syncSystemControls();
      return;
    }
    try {
      const result = await window.Notification.requestPermission();
      if (result === 'granted') {
        systemNote = '系统通知已开启。';
        persist({...state, systemEnabled: true});
      } else if (result === 'denied') {
        systemNote = '浏览器已拒绝系统通知权限；请在浏览器设置中重新允许，站内提醒仍正常可用。';
        persist({...state, systemEnabled: false});
      } else {
        systemNote = '未授予系统通知权限，继续仅使用站内提醒。';
      }
    } catch {
      systemNote = '无法请求系统通知权限，继续仅使用站内提醒。';
    }
    syncSystemControls();
  }

  button.addEventListener('click', () => {
    renderInbox();
    if (!dialog.open) dialog.showModal();
  });
  dialog.querySelector('[data-feedback-close]')!.addEventListener('click', () => dialog.close());
  dialog.querySelector('[data-feedback-read-all]')!.addEventListener('click', () => {
    persist(markAllFeedbackRead(state));
    renderInbox();
  });
  dialog.querySelector('[data-feedback-clear-read]')!.addEventListener('click', () => {
    persist(clearReadFeedback(state));
    renderInbox();
  });
  dialog.querySelector('.task-feedback-filters')!.addEventListener('click', event => {
    const target = (event.target as Element).closest<HTMLButtonElement>('[data-feedback-filter]');
    if (!target?.dataset.feedbackFilter) return;
    filter = target.dataset.feedbackFilter as InboxFilter;
    renderInbox();
  });
  listEl.addEventListener('click', event => {
    const markBtn = (event.target as Element).closest<HTMLButtonElement>('[data-feedback-mark-read]');
    if (markBtn?.dataset.feedbackMarkRead) {
      persist(markFeedbackRead(state, markBtn.dataset.feedbackMarkRead));
      renderInbox();
      return;
    }
    const openBtn = (event.target as Element).closest<HTMLButtonElement>('[data-feedback-open]');
    if (openBtn?.dataset.feedbackOpen) {
      const item = state.items.find(entry => entry.id === openBtn.dataset.feedbackOpen);
      if (item) void navigateToItem(item);
    }
  });
  requestBtn.addEventListener('click', () => void requestSystemPermission());
  toggleEl.addEventListener('change', () => {
    if (toggleEl.checked && getPermission() !== 'granted') {
      toggleEl.checked = false;
      void requestSystemPermission();
      return;
    }
    systemNote = toggleEl.checked ? '系统通知已开启。' : '已关闭系统通知，保留站内提醒。';
    persist({...state, systemEnabled: toggleEl.checked});
    syncSystemControls();
  });

  document.addEventListener('apix:snapshot', ((event: CustomEvent<{data?: FeedbackSnapshot}>) => {
    const snapshot = event.detail?.data;
    if (!snapshot) return;
    const result = applyFeedbackSnapshot(state, snapshot, initialized);
    initialized = true;
    persist(result.next);
    for (const el of toastRegion.querySelectorAll<HTMLElement>('[data-dedupe-key]')) {
      if (state.items.some(item => item.dedupeKey === el.dataset.dedupeKey && item.resolved)) dismissToast(el);
    }
    updateBadge();
    if (dialog.open) renderInbox();
    for (const item of result.added) {
      showToast(item);
      sendSystemNotification(item);
    }
  }) as EventListener);

  document.addEventListener('apix:project-selected', () => {
    if (dialog.open) renderInbox();
  });

  updateBadge();
  syncSystemControls();

  return {
    open: () => { renderInbox(); if (!dialog.open) dialog.showModal(); },
    close: () => dialog.close(),
    getState: () => state,
  };
}
