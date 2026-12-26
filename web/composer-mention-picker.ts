/**
 * composer-mention-picker.ts - 输入框唯一 @ 选择器
 *
 * 统一挂载于主对话输入框，合并原 Agent 交接提及与上下文引用（文件 / 目录 / Git 提交）两个弹层：
 * - 单一监听、单一 listbox 弹层，支持直接在 Agent / 文件 / 目录 / Git 提交标签间切换
 * - 所有异步请求携带 AbortSignal 并绑定请求代次 + 项目/会话快照，切换或关闭即取消过期请求
 * - 键盘 ArrowUp / ArrowDown / Enter / Escape 完整支持，拦截 Enter 防止误发草稿
 * - 选中后同步派发 input 事件更新草稿存储，并保持原有交接预览与固定引用链路
 */
import { html } from './html.js';
import { permissionShortLabels } from './permission-labels.js';

export type MentionTab = 'agent' | 'file' | 'directory' | 'git_commit';

type AuthorizationMode = 'full_access' | 'ask_approval' | 'read_only';

interface HandoffTarget {
  id: string;
  name: string;
  runtime: string;
  mode: AuthorizationMode;
}

interface ContextCandidate {
  kind: 'file' | 'directory' | 'git_commit';
  target: string;
  label: string;
  detail?: string;
}

type MentionOption =
  | { kind: 'agent'; id: string; label: string; detail: string }
  | { kind: 'file' | 'directory' | 'git_commit'; target: string; label: string; detail: string };

export interface ComposerMentionHost {
  api: <T>(path: string, body?: unknown, signal?: AbortSignal) => Promise<T>;
  getProjectId: () => string | null;
  getSessionId: () => string | null;
  onSelectAgent: (agentId: string) => void;
  referenceHint: () => string;
  onReference: (kind: ContextCandidate['kind'], target: string, duplicate: boolean) => Promise<void>;
}

export interface ComposerMentionHandle {
  appendReference: (kind: 'file' | 'directory', target: string) => Promise<void>;
  close: () => void;
  reset: () => void;
  destroy: () => void;
}

const TAB_ORDER: MentionTab[] = ['agent', 'file', 'directory', 'git_commit'];

const TAB_LABELS: Record<MentionTab, string> = {
  agent: 'Agent',
  file: '文件',
  directory: '目录',
  git_commit: 'Git 提交',
};

// ISS-011：授权档位的紧凑中文来自集中映射，不再在这里另写一份。
const MODE_LABELS: Record<AuthorizationMode, string> = permissionShortLabels;

function isAbortError(err: unknown): boolean {
  return err instanceof DOMException
    ? err.name === 'AbortError'
    : err instanceof Error && err.name === 'AbortError';
}

export function mountComposerMentionPicker(
  textarea: HTMLTextAreaElement,
  host: ComposerMentionHost,
): ComposerMentionHandle {
  const picker = document.createElement('div');
  picker.className = 'ctx-mention-picker composer-mention-picker';
  picker.setAttribute('role', 'listbox');
  picker.setAttribute('aria-label', '提及 Agent 或引用上下文');
  picker.hidden = true;
  document.body.append(picker);

  let isOpen = false;
  let activeTab: MentionTab = 'agent';
  let lastQuery = '';
  let tokenRange: { start: number; end: number } | null = null;
  let activeIndex = 0;
  let currentItems: MentionOption[] = [];
  let reqSeq = 0;
  let activeController: AbortController | null = null;
  let cachedTargetsProjectId = '';
  let cachedTargets: HandoffTarget[] | null = null;
  let suppressNextInput = false;
  let blurTimer: ReturnType<typeof setTimeout> | null = null;

  function abortInFlight() {
    reqSeq++;
    if (activeController) {
      activeController.abort();
      activeController = null;
    }
  }

  function clearBlurTimer() {
    if (blurTimer !== null) {
      clearTimeout(blurTimer);
      blurTimer = null;
    }
  }

  function positionPicker() {
    if (!isOpen || picker.hidden) return;
    const rect = textarea.getBoundingClientRect();
    const margin = 8;
    const gap = 6;
    const width = Math.min(380, Math.max(220, window.innerWidth - margin * 2));
    const left = Math.max(margin, Math.min(rect.left, window.innerWidth - width - margin));
    const spaceAbove = Math.max(0, rect.top - margin - gap);
    const spaceBelow = Math.max(0, window.innerHeight - rect.bottom - margin - gap);
    picker.style.left = `${left}px`;
    picker.style.width = `${width}px`;
    if (spaceAbove >= 180 || spaceAbove >= spaceBelow) {
      picker.style.top = '';
      picker.style.bottom = `${Math.max(margin, window.innerHeight - rect.top + gap)}px`;
      picker.style.maxHeight = `${Math.max(110, Math.min(280, spaceAbove))}px`;
      // 窄屏向上展开时固定标签栏，避免加载或切换候选列表时按钮在手指下移动。
      picker.style.height = window.innerWidth <= 767 ? picker.style.maxHeight : '';
    } else {
      picker.style.height = '';
      picker.style.bottom = '';
      picker.style.top = `${Math.max(margin, rect.bottom + gap)}px`;
      picker.style.maxHeight = `${Math.max(110, Math.min(280, spaceBelow))}px`;
    }
  }

  function close() {
    clearBlurTimer();
    abortInFlight();
    isOpen = false;
    picker.hidden = true;
    picker.replaceChildren();
    tokenRange = null;
    currentItems = [];
    activeIndex = 0;
    lastQuery = '';
    activeTab = 'agent';
    textarea.removeAttribute('aria-activedescendant');
  }

  function reset() {
    cachedTargets = null;
    cachedTargetsProjectId = '';
    close();
  }

  function renderTabs(): string {
    return (
      '<div class="ctx-mention-tabs" role="tablist" aria-label="提及类型">' +
      TAB_ORDER.map(
        tab =>
          html`<button type="button" role="tab" aria-selected="${String(tab === activeTab)}" class="ctx-mention-tab ${tab === activeTab ? 'active' : ''}" data-mention-tab="${tab}">${TAB_LABELS[tab]}</button>`,
      ).join('') +
      '</div>'
    );
  }

  function syncActiveOption() {
    const buttons = picker.querySelectorAll<HTMLButtonElement>('[data-option-index]');
    let activeId = '';
    for (const button of buttons) {
      const idx = Number(button.dataset.optionIndex);
      const selected = idx === activeIndex;
      button.classList.toggle('active', selected);
      button.setAttribute('aria-selected', String(selected));
      if (selected) {
        activeId = button.id;
        button.scrollIntoView({ block: 'nearest' });
      }
    }
    if (activeId) textarea.setAttribute('aria-activedescendant', activeId);
    else textarea.removeAttribute('aria-activedescendant');
  }

  function renderShell(bodyHtml: string) {
    picker.innerHTML = renderTabs() + '<div class="ctx-mention-list">' + bodyHtml + '</div>';
    picker.hidden = false;
    positionPicker();
    syncActiveOption();
  }

  function renderItems(items: MentionOption[], emptyText: string) {
    currentItems = items;
    activeIndex = 0;
    if (!items.length) {
      renderShell(html`<div class="ctx-mention-empty">${emptyText}</div>`);
      return;
    }
    const listHtml = items
      .map((item, idx) => {
        const optionId = `composer-mention-opt-${idx}`;
        if (item.kind === 'agent') {
          return html`<button type="button" id="${optionId}" role="option" aria-selected="${String(idx === 0)}" class="ctx-mention-item handoff-mention-item ${idx === 0 ? 'active' : ''}" data-option-index="${idx}" data-mention-kind="agent" data-mention-agent="${item.id}"><strong>@${item.label}</strong><small>${item.detail}</small></button>`;
        }
        return html`<button type="button" id="${optionId}" role="option" aria-selected="${String(idx === 0)}" class="ctx-mention-item ${idx === 0 ? 'active' : ''}" data-option-index="${idx}" data-mention-kind="${item.kind}" data-mention-target="${item.target}"><strong>${item.label}</strong><small>${item.detail}</small></button>`;
      })
      .join('');
    renderShell(listHtml);
  }

  function isStale(
    seq: number,
    controller: AbortController,
    reqProjectId: string,
    reqSessionId: string | null,
    reqTab: MentionTab,
  ): boolean {
    return (
      !isOpen ||
      seq !== reqSeq ||
      controller.signal.aborted ||
      host.getProjectId() !== reqProjectId ||
      host.getSessionId() !== reqSessionId ||
      activeTab !== reqTab
    );
  }

  async function load(query: string) {
    const reqProjectId = host.getProjectId();
    if (!reqProjectId) {
      close();
      return;
    }
    const reqSessionId = host.getSessionId();
    const reqTab = activeTab;

    abortInFlight();
    const seq = reqSeq;
    const controller = new AbortController();
    activeController = controller;
    currentItems = [];
    activeIndex = 0;

    renderShell(html`<div class="ctx-mention-empty">正在加载…</div>`);

    try {
      if (reqTab === 'agent') {
        let targets = cachedTargetsProjectId === reqProjectId ? cachedTargets : null;
        if (!targets) {
          const res = await host.api<{ targets: HandoffTarget[] }>(
            `/api/projects/${encodeURIComponent(reqProjectId)}/handoffs/targets`,
            undefined,
            controller.signal,
          );
          if (isStale(seq, controller, reqProjectId, reqSessionId, reqTab)) return;
          targets = res.targets ?? [];
          cachedTargetsProjectId = reqProjectId;
          cachedTargets = targets;
        }
        const normalized = query.toLowerCase();
        const filtered: MentionOption[] = targets
          .filter(
            item =>
              !normalized ||
              item.name.toLowerCase().includes(normalized) ||
              item.runtime.toLowerCase().includes(normalized) ||
              item.id.toLowerCase().includes(normalized),
          )
          .slice(0, 8)
          .map(item => ({
            kind: 'agent' as const,
            id: item.id,
            label: item.name,
            detail: `${item.runtime} · ${MODE_LABELS[item.mode]}`,
          }));
        renderItems(filtered, query ? '没有匹配的 Agent。查找项目资料时，请切换到「文件」或「目录」，搜索词会保留。' : '暂无可用的 Agent。可切换到「文件」或「目录」引用项目资料。');
        return;
      }

      const base = reqSessionId
        ? `/api/assistant/sessions/${encodeURIComponent(reqSessionId)}`
        : `/api/projects/${encodeURIComponent(reqProjectId)}`;
      const res = await host.api<{ items?: ContextCandidate[]; error?: string }>(
        `${base}/context/candidates?kind=${encodeURIComponent(reqTab)}&q=${encodeURIComponent(query)}`,
        undefined,
        controller.signal,
      );
      if (isStale(seq, controller, reqProjectId, reqSessionId, reqTab)) return;
      const items: MentionOption[] = (res.items ?? []).map(item => ({
        kind: item.kind,
        target: item.target,
        label: item.label,
        detail: [item.detail, host.referenceHint()].filter(Boolean).join(' · '),
      }));
      renderItems(items, res.error ?? '无匹配候选');
    } catch (err) {
      if (isAbortError(err) || isStale(seq, controller, reqProjectId, reqSessionId, reqTab)) return;
      renderItems([], '加载失败，请重试');
    } finally {
      if (activeController === controller) {
        activeController = null;
      }
    }
  }

  function dispatchDraftUpdate() {
    suppressNextInput = true;
    textarea.dispatchEvent(new Event('input', { bubbles: true }));
  }

  async function selectOption(index: number) {
    const item = currentItems[index];
    if (!item) return;
    const range = tokenRange;
    close();

    if (item.kind === 'agent') {
      if (range) {
        const before = textarea.value.slice(0, range.start);
        const after = textarea.value.slice(range.end);
        const nextValue = before.length === 0 ? after.trimStart() : before + after.replace(/^\s+/, '');
        const nextCursor = before.length === 0 ? 0 : before.length;
        textarea.value = nextValue;
        textarea.setSelectionRange(nextCursor, nextCursor);
      }
      dispatchDraftUpdate();
      host.onSelectAgent(item.id);
      return;
    }

    return insertReference(item, range);
  }

  async function insertReference(item: Pick<ContextCandidate, 'kind' | 'target'>, range: typeof tokenRange, separator = '') {
    if (!range || !host.getProjectId()) return;
    const prefix = item.kind === 'git_commit' ? 'git' : item.kind === 'directory' ? 'dir' : 'file';
    const reference = `@${prefix}:${item.target}`;
    const before = textarea.value.slice(0, range.start);
    const after = textarea.value.slice(range.end);
    // 按完整路径比较，保留空格和用户原文。重复选择时只移除本次输入的 @ 查询。
    const hasReference = (text: string) => {
      for (let at = text.indexOf(reference); at >= 0; at = text.indexOf(reference, at + 1)) {
        if (at && !/\s/.test(text[at - 1]!)) continue;
        const end = at + reference.length;
        if (end === text.length || /\s/.test(text[end]!)) return true;
      }
      return false;
    };
    const duplicate = hasReference(before) || hasReference(after);
    const token = duplicate ? '' : `${separator}${reference} `;
    textarea.value = before + token + after;
    const nextPos = before.length + token.length;
    textarea.setSelectionRange(nextPos, nextPos);
    textarea.focus();
    dispatchDraftUpdate();
    // 即使草稿已有路径也允许重试固定，避免第一次失败后无法恢复。
    await host.onReference(item.kind, item.target, duplicate);
  }

  function onInput() {
    if (suppressNextInput) {
      suppressNextInput = false;
      return;
    }
    if (!host.getProjectId()) {
      close();
      return;
    }
    const cursor = textarea.selectionStart ?? textarea.value.length;
    const before = textarea.value.slice(0, cursor);
    const match = /(?:^|\s)@([^\s@]{0,60})$/.exec(before);
    if (!match) {
      close();
      return;
    }
    tokenRange = { start: cursor - match[1]!.length - 1, end: cursor };
    lastQuery = match[1]!;
    if (!isOpen) {
      activeTab = 'agent';
      isOpen = true;
    }
    void load(lastQuery);
  }

  function onKeydown(event: KeyboardEvent) {
    if (!isOpen) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      close();
      return;
    }
    if (event.key === 'ArrowDown') {
      if (!currentItems.length) return;
      event.preventDefault();
      event.stopPropagation();
      activeIndex = (activeIndex + 1) % currentItems.length;
      syncActiveOption();
      return;
    }
    if (event.key === 'ArrowUp') {
      if (!currentItems.length) return;
      event.preventDefault();
      event.stopPropagation();
      activeIndex = (activeIndex - 1 + currentItems.length) % currentItems.length;
      syncActiveOption();
      return;
    }
    if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
      event.preventDefault();
      event.stopPropagation();
      if (currentItems.length > 0) {
        void selectOption(activeIndex);
      }
    }
  }

  function onBlur() {
    clearBlurTimer();
    blurTimer = setTimeout(close, 160);
  }

  function onFocus() {
    clearBlurTimer();
  }

  function onPickerMouseDown(event: MouseEvent) {
    event.preventDefault();
    clearBlurTimer();
  }

  function onPickerClick(event: MouseEvent) {
    const target = event.target as HTMLElement | null;
    const tabBtn = target?.closest<HTMLButtonElement>('[data-mention-tab]');
    if (tabBtn) {
      const nextTab = tabBtn.dataset.mentionTab as MentionTab;
      if (TAB_ORDER.includes(nextTab)) {
        activeTab = nextTab;
        void load(lastQuery);
      }
      return;
    }
    const itemBtn = target?.closest<HTMLButtonElement>('[data-option-index]');
    if (itemBtn) {
      void selectOption(Number(itemBtn.dataset.optionIndex));
    }
  }

  function onViewportChange() {
    positionPicker();
  }

  textarea.addEventListener('input', onInput);
  textarea.addEventListener('keydown', onKeydown, true);
  textarea.addEventListener('blur', onBlur);
  textarea.addEventListener('focus', onFocus);
  picker.addEventListener('mousedown', onPickerMouseDown);
  picker.addEventListener('click', onPickerClick);
  window.addEventListener('resize', onViewportChange);
  window.addEventListener('scroll', onViewportChange, true);

  return {
    appendReference(kind, target) {
      close();
      const end = textarea.value.length;
      return insertReference({ kind, target }, { start: end, end },
        /\S$/.test(textarea.value) ? ' ' : '');
    },
    close,
    reset,
    destroy() {
      close();
      textarea.removeEventListener('input', onInput);
      textarea.removeEventListener('keydown', onKeydown, true);
      textarea.removeEventListener('blur', onBlur);
      textarea.removeEventListener('focus', onFocus);
      picker.removeEventListener('mousedown', onPickerMouseDown);
      picker.removeEventListener('click', onPickerClick);
      window.removeEventListener('resize', onViewportChange);
      window.removeEventListener('scroll', onViewportChange, true);
      picker.remove();
    },
  };
}
