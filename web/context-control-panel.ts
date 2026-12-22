/**
 * context-control-panel.ts - 上下文控制面板与 composer @引用补全
 *
 * 独立前端模块，通过最小接口挂载到 web/assistant.ts。
 * 所有配色均使用现有设计系统 CSS 变量，兼容 13 套主题与 390px 窄屏。
 */
import { html } from './html.js';

export interface ContextControlSnapshot {
  schema: number;
  shares: { key: string; label: string; tokens: number; percent: number }[];
  cost: {
    estimated: boolean;
    currency: string;
    inputRatePerMillion: number;
    outputRatePerMillion: number;
    source: string;
    estimatedInputCost: number;
    estimatedTurnCost: number;
    typicalOutputTokens: number;
    note: string;
  };
  injected: {
    systemInstruction: { protected: boolean; notice: string; tokens: number };
    rules: { id: string; title: string; content: string; required: boolean; enabled: boolean; tokens: number; updatedAt: string }[];
    instructionFiles: { path: string; layer: string; bytes: number; lines: number; truncated: boolean; blocked?: string }[];
    memoryIndexPreview: string;
    memories: { title: string; kind: string; version: number; preview: string; tokens: number }[];
    skills: { id: string; name: string; description: string }[];
    references: { id: string; kind: string; target: string; label: string; pinned: boolean; sha256: string | null; bytes: number; tokens: number; truncated: boolean; preview: string; protectedNotice?: string }[];
  };
  historyItems: { id: number; role: string; kind: string; tokens: number; bytes: number; preview: string; protected: boolean; excluded: boolean }[];
  excludedIds: number[];
  truncatedItems: { category: string; id: string; label: string; reason: string; originalTokens: number; keptTokens: number }[];
  compressions: { reason: string; preserve: string; estimatedBeforeTokens: number; estimatedAfterTokens: number; summaryBefore: string; summaryAfter: string; count: number; through: number }[];
}

export interface ContextControlHost {
  api: <T>(path: string, body?: unknown) => Promise<T>;
  getSessionId: () => string | null;
  getProjectId: () => string | null;
  refreshContext: () => Promise<void>;
  notifyError: (error: unknown) => void;
}

const SHARE_COLORS: Record<string, string> = {
  system: 'var(--accent, #2563eb)',
  history: 'var(--info, #0891b2)',
  files: 'var(--success, #16a34a)',
  tools: 'var(--warning, #d97706)',
  memory: '#7c3aed',
  skills: '#db2777',
  rules: '#0d9488',
  other: 'var(--muted, #64748b)',
};

const KIND_LABELS: Record<string, string> = {
  file: '文件',
  directory: '目录',
  git_commit: 'Git 提交',
};

const REASON_LABELS: Record<string, string> = {
  budget_exceeded: '超出预算截断',
  max_item_bytes: '超出单条上限',
  excluded: '已手动排除',
};

function fmtNum(n: unknown): string {
  return typeof n === 'number' && Number.isFinite(n) ? n.toLocaleString() : '0';
}

export function renderContextControl(control: ContextControlSnapshot): string {
  const shares = control.shares ?? [];
  const totalTokens = Math.max(1, shares.reduce((s, r) => s + r.tokens, 0));
  const bar = shares
    .filter(r => r.tokens > 0)
    .map(r => {
      const width = Math.max(2, (r.tokens / totalTokens) * 100);
      const color = SHARE_COLORS[r.key] ?? 'var(--muted)';
      const title = `${r.label}: ${fmtNum(r.tokens)} Token (${r.percent}%)`;
      return html`<span class="ctx-seg" style="${`width:${width.toFixed(1)}%;background:${color}`}" title="${title}"></span>`;
    })
    .join('');

  const legend = shares
    .map(
      r => html`<div class="ctx-share-item"><span class="ctx-dot" style="${`background:${SHARE_COLORS[r.key] ?? 'var(--muted)'}`}"></span><span class="ctx-share-label">${r.label}</span><span class="ctx-share-val">${fmtNum(r.tokens)} · ${r.percent}%</span></div>`,
    )
    .join('');

  const cost = control.cost;
  const costHtml = cost
    ? html`<div class="ctx-cost-card" data-testid="ctx-cost"><strong>本轮输入费用估计（估算）</strong><span>${cost.currency} ${cost.estimatedInputCost.toFixed(5)}</span><small>单轮参考（含 ${cost.typicalOutputTokens} 输出）${cost.currency} ${cost.estimatedTurnCost.toFixed(5)} · 单价 ${cost.inputRatePerMillion}/${cost.outputRatePerMillion} 每百万 Token · ${cost.note}</small></div>`
    : '';

  const truncatedHtml = control.truncatedItems.length
    ? html`<details class="ctx-section" open><summary>预算截断与排除 (${control.truncatedItems.length})</summary><ul class="ctx-list">` +
      control.truncatedItems
        .map(
          t => html`<li class="ctx-row"><span class="ctx-badge ctx-badge-warn">${REASON_LABELS[t.reason] ?? t.reason}</span><span class="ctx-row-main">${t.label}</span><small>${fmtNum(t.originalTokens)} → ${fmtNum(t.keptTokens)} Token</small></li>`,
        )
        .join('') +
      '</ul></details>'
    : '';

  const refs = control.injected.references ?? [];
  const refsList = refs.length
    ? '<ul class="ctx-list">' +
      refs
        .map(
          r => html`<li class="ctx-row" data-pin-id="${r.id}"><span class="ctx-badge">${KIND_LABELS[r.kind] ?? r.kind}</span><span class="ctx-row-main"><strong>${r.label}</strong><small>${fmtNum(r.tokens)} Token${r.truncated ? ' · 已截断' : ''}${r.protectedNotice ? ' · ' + r.protectedNotice : ''}</small></span><button type="button" class="text-action" data-ctx-pin-toggle="${r.id}" data-kind="${r.kind}" data-target="${r.target}" data-pinned="${r.pinned ? '1' : '0'}">${r.pinned ? '已固定' : '固定'}</button><button type="button" class="text-action" data-ctx-pin-remove="${r.id}" aria-label="移除引用">移除</button></li>`,
        )
        .join('') +
      '</ul>'
    : html`<p class="ctx-empty">暂无 @ 引用。可在下方输入框输入 @ 选择文件、目录或 Git 提交。</p>`;
  const refsHtml =
    html`<details class="ctx-section" open><summary>@ 引用与固定上下文 (${refs.length})</summary>` +
    '<div class="ctx-pin-form" data-ctx-pin-bar><select class="ctx-select" data-ctx-pin-kind aria-label="引用类型"><option value="file">@文件</option><option value="directory">@目录</option><option value="git_commit">@Git提交</option></select><input class="ctx-input" data-ctx-pin-target placeholder="输入相对路径或提交哈希，如 README.md" maxlength="512" aria-label="引用目标"><button type="button" class="outline-button" data-ctx-pin-add>添加并固定</button></div>' +
    refsList +
    '</details>';

  const rules = control.injected.rules ?? [];
  const rulesList = rules.length
    ? '<ul class="ctx-list">' +
      rules
        .map(
          r =>
            html`<li class="ctx-row" data-rule-id="${r.id}"><span class="ctx-badge ${r.required ? 'ctx-badge-req' : ''}">${r.required ? '必要' : r.enabled ? '启用' : '停用'}</span><span class="ctx-row-main"><strong>${r.title}</strong><small>${r.content.slice(0, 120)}${r.content.length > 120 ? '…' : ''} · ${fmtNum(r.tokens)} Token</small></span>` +
            (r.required
              ? html`<span class="ctx-locked" title="必要规则不可排除或删除">不可排除</span>`
              : html`<button type="button" class="text-action" data-ctx-rule-toggle="${r.id}" data-title="${r.title}" data-content="${r.content}" data-enabled="${r.enabled ? '1' : '0'}">${r.enabled ? '停用' : '启用'}</button><button type="button" class="text-action" data-ctx-rule-remove="${r.id}">删除</button>`) +
            '</li>',
        )
        .join('') +
      '</ul>'
    : html`<p class="ctx-empty">暂无自定义项目规则。</p>`;
  const rulesHtml =
    html`<details class="ctx-section" open><summary>自定义项目规则 (${rules.length})</summary>` +
    '<div class="ctx-rule-form"><input class="ctx-input" data-ctx-rule-title placeholder="规则标题（如：禁止修改生产配置）" maxlength="120" aria-label="规则标题"><textarea class="ctx-textarea" data-ctx-rule-content rows="2" placeholder="规则正文，将真实注入下一轮请求" maxlength="4000" aria-label="规则正文"></textarea><div class="ctx-rule-actions"><label class="ctx-check"><input type="checkbox" data-ctx-rule-required>设为必要规则（不可排除或删除）</label><button type="button" class="outline-button" data-ctx-rule-save>保存规则</button></div></div>' +
    rulesList +
    '</details>';

  const historyItems = control.historyItems ?? [];
  const historyHtml =
    html`<details class="ctx-section"><summary>历史消息控制 (${historyItems.length} 条 · 已排除 ${control.excludedIds.length})</summary><ul class="ctx-list">` +
    historyItems
      .map(
        ev =>
          html`<li class="ctx-row" data-history-id="${ev.id}"><span class="ctx-badge ${ev.protected ? 'ctx-badge-req' : ev.excluded ? 'ctx-badge-warn' : ''}">${ev.protected ? '必要' : ev.excluded ? '已排除' : ev.role}</span><span class="ctx-row-main"><strong>#${ev.id} ${ev.kind}</strong><small>${ev.preview} · ${fmtNum(ev.tokens)} Token</small></span>` +
          (ev.protected
            ? html`<span class="ctx-locked">不可排除</span>`
            : html`<button type="button" class="text-action" data-ctx-exclude="${ev.id}" data-excluded="${ev.excluded ? '1' : '0'}">${ev.excluded ? '恢复' : '排除'}</button>`) +
          '</li>',
      )
      .join('') +
    '</ul></details>';

  const injected = control.injected;
  const memList = injected.memories.length
    ? '<ul class="ctx-list">' +
      injected.memories
        .map(m => html`<li class="ctx-row"><span class="ctx-badge">${m.kind}</span><span class="ctx-row-main"><strong>${m.title} v${m.version}</strong><small>${m.preview}</small></span></li>`)
        .join('') +
      '</ul>'
    : html`<p class="ctx-empty">本轮未召回额外记忆。</p>`;
  const skillList = injected.skills.length
    ? '<ul class="ctx-list">' +
      injected.skills
        .map(s => html`<li class="ctx-row"><span class="ctx-row-main"><strong>${s.name}</strong><small>${s.description}</small></span></li>`)
        .join('') +
      '</ul>'
    : html`<p class="ctx-empty">当前项目无额外 Skills。</p>`;
  const fileList = injected.instructionFiles.length
    ? '<ul class="ctx-list">' +
      injected.instructionFiles
        .map(f => html`<li class="ctx-row"><span class="ctx-row-main"><strong>${f.path}</strong><small>${f.layer} · ${fmtNum(f.bytes)} B · ${f.truncated ? '已截断' : '完整'} ${f.blocked ?? ''}</small></span></li>`)
        .join('') +
      '</ul>'
    : html`<p class="ctx-empty">无指令文件。</p>`;
  const inspectorHtml =
    '<details class="ctx-section"><summary>实际注入内容与记忆（已保护私密与系统指令）</summary>' +
    html`<div class="ctx-inspect-block"><strong>系统指令</strong><p class="ctx-notice">${injected.systemInstruction.notice}（约 ${fmtNum(injected.systemInstruction.tokens)} Token）</p></div>` +
    html`<div class="ctx-inspect-block"><strong>记忆索引预览</strong><pre class="ctx-pre">${injected.memoryIndexPreview || '暂无记忆索引'}</pre></div>` +
    html`<div class="ctx-inspect-block"><strong>召回记忆 (${injected.memories.length})</strong>` +
    memList +
    '</div>' +
    html`<div class="ctx-inspect-block"><strong>已加载 Skills (${injected.skills.length})</strong>` +
    skillList +
    '</div>' +
    html`<div class="ctx-inspect-block"><strong>指令文件 (${injected.instructionFiles.length})</strong>` +
    fileList +
    '</div></details>';

  const compressions = control.compressions ?? [];
  const compactDiffBody = compressions.length
    ? compressions
        .map(
          c =>
            html`<div class="ctx-diff-card"><div class="ctx-diff-head"><span>${c.reason === 'manual' ? '手动压缩' : '自动压缩'}</span><small>${fmtNum(c.estimatedBeforeTokens)} → ${fmtNum(c.estimatedAfterTokens)} Token · ${c.count} 条历史</small></div>` +
            (c.preserve ? html`<p class="ctx-notice">保留重点：${c.preserve}</p>` : '') +
            html`<div class="ctx-diff-grid"><div><strong>压缩前摘要</strong><pre class="ctx-pre">${c.summaryBefore || '（此前无摘要）'}</pre></div><div><strong>压缩后摘要</strong><pre class="ctx-pre">${c.summaryAfter || '（空）'}</pre></div></div></div>`,
        )
        .join('')
    : html`<p class="ctx-empty">暂无压缩记录。</p>`;
  const compactDiffHtml =
    html`<details class="ctx-section"><summary>手动/自动压缩前后摘要 (${compressions.length})</summary>` +
    compactDiffBody +
    '</details>';

  return (
    '<div class="ctx-control" data-testid="ctx-control">' +
    '<div class="ctx-bar" role="img" aria-label="上下文分类占比">' +
    bar +
    '</div><div class="ctx-shares">' +
    legend +
    '</div>' +
    costHtml +
    truncatedHtml +
    refsHtml +
    rulesHtml +
    historyHtml +
    inspectorHtml +
    compactDiffHtml +
    '</div>'
  );
}

export function bindContextControlEvents(container: HTMLElement, host: ContextControlHost) {
  container.addEventListener('click', async event => {
    const target = event.target as HTMLElement | null;
    if (!target) return;
    const sessionId = host.getSessionId();
    const projectId = host.getProjectId();

    const addPinBtn = target.closest<HTMLButtonElement>('[data-ctx-pin-add]');
    if (addPinBtn) {
      if (!sessionId) return;
      const kind = (container.querySelector<HTMLSelectElement>('[data-ctx-pin-kind]')?.value ?? 'file') as 'file' | 'directory' | 'git_commit';
      const val = container.querySelector<HTMLInputElement>('[data-ctx-pin-target]')?.value.trim() ?? '';
      if (!val) {
        host.notifyError(new Error('请输入文件路径、目录或 Git 提交哈希'));
        return;
      }
      addPinBtn.disabled = true;
      try {
        await host.api(`/api/assistant/sessions/${sessionId}/context/pins`, { kind, target: val, pinned: true });
        await host.refreshContext();
      } catch (e) {
        host.notifyError(e);
      } finally {
        addPinBtn.disabled = false;
      }
      return;
    }

    const togglePinBtn = target.closest<HTMLButtonElement>('[data-ctx-pin-toggle]');
    if (togglePinBtn && sessionId) {
      const nextPinned = togglePinBtn.dataset.pinned !== '1';
      togglePinBtn.disabled = true;
      try {
        await host.api(`/api/assistant/sessions/${sessionId}/context/pins`, {
          kind: togglePinBtn.dataset.kind,
          target: togglePinBtn.dataset.target,
          pinned: nextPinned,
        });
        await host.refreshContext();
      } catch (e) {
        host.notifyError(e);
      } finally {
        togglePinBtn.disabled = false;
      }
      return;
    }

    const removePinBtn = target.closest<HTMLButtonElement>('[data-ctx-pin-remove]');
    if (removePinBtn && sessionId) {
      removePinBtn.disabled = true;
      try {
        await host.api(`/api/assistant/sessions/${sessionId}/context/pins/${removePinBtn.dataset.ctxPinRemove}/remove`, {});
        await host.refreshContext();
      } catch (e) {
        host.notifyError(e);
      } finally {
        removePinBtn.disabled = false;
      }
      return;
    }

    const excludeBtn = target.closest<HTMLButtonElement>('[data-ctx-exclude]');
    if (excludeBtn && sessionId) {
      const eventId = Number(excludeBtn.dataset.ctxExclude);
      const nextExcluded = excludeBtn.dataset.excluded !== '1';
      excludeBtn.disabled = true;
      try {
        await host.api(`/api/assistant/sessions/${sessionId}/context/exclusions`, { eventId, excluded: nextExcluded });
        await host.refreshContext();
      } catch (e) {
        host.notifyError(e);
      } finally {
        excludeBtn.disabled = false;
      }
      return;
    }

    const saveRuleBtn = target.closest<HTMLButtonElement>('[data-ctx-rule-save]');
    if (saveRuleBtn && projectId) {
      const title = container.querySelector<HTMLInputElement>('[data-ctx-rule-title]')?.value.trim() ?? '';
      const content = container.querySelector<HTMLTextAreaElement>('[data-ctx-rule-content]')?.value.trim() ?? '';
      const required = container.querySelector<HTMLInputElement>('[data-ctx-rule-required]')?.checked ?? false;
      if (!title || !content) {
        host.notifyError(new Error('请填写规则标题和正文'));
        return;
      }
      saveRuleBtn.disabled = true;
      try {
        await host.api(`/api/projects/${projectId}/context-rules`, { title, content, required, enabled: true });
        await host.refreshContext();
      } catch (e) {
        host.notifyError(e);
      } finally {
        saveRuleBtn.disabled = false;
      }
      return;
    }

    const toggleRuleBtn = target.closest<HTMLButtonElement>('[data-ctx-rule-toggle]');
    if (toggleRuleBtn && projectId) {
      toggleRuleBtn.disabled = true;
      try {
        await host.api(`/api/projects/${projectId}/context-rules`, {
          id: toggleRuleBtn.dataset.ctxRuleToggle,
          title: toggleRuleBtn.dataset.title,
          content: toggleRuleBtn.dataset.content,
          enabled: toggleRuleBtn.dataset.enabled !== '1',
        });
        await host.refreshContext();
      } catch (e) {
        host.notifyError(e);
      } finally {
        toggleRuleBtn.disabled = false;
      }
      return;
    }

    const removeRuleBtn = target.closest<HTMLButtonElement>('[data-ctx-rule-remove]');
    if (removeRuleBtn && projectId) {
      removeRuleBtn.disabled = true;
      try {
        await host.api(`/api/projects/${projectId}/context-rules/${removeRuleBtn.dataset.ctxRuleRemove}/remove`, {});
        await host.refreshContext();
      } catch (e) {
        host.notifyError(e);
      } finally {
        removeRuleBtn.disabled = false;
      }
    }
  });
}

/**
 * 挂载 Composer 的 @引用补全弹层（支持 @文件 / @目录 / @Git提交），选择后插入文本并可选固定引用。
 */
export function mountContextMentionPicker(textarea: HTMLTextAreaElement, host: ContextControlHost) {
  const picker = document.createElement('div');
  picker.className = 'ctx-mention-picker';
  picker.setAttribute('role', 'listbox');
  picker.hidden = true;
  textarea.parentElement?.appendChild(picker);

  let activeKind: 'file' | 'directory' | 'git_commit' = 'file';
  let lastQuery = '';
  let mentionStart = -1;
  let reqSeq = 0;

  const close = () => {
    picker.hidden = true;
    mentionStart = -1;
  };

  async function load(q: string) {
    const sessionId = host.getSessionId();
    if (!sessionId) {
      picker.innerHTML = html`<div class="ctx-mention-empty">请先选择或创建对话</div>`;
      picker.hidden = false;
      return;
    }
    const seq = ++reqSeq;
    try {
      const res = await host.api<{ items: { kind: string; target: string; label: string; detail?: string }[]; error?: string }>(
        `/api/assistant/sessions/${sessionId}/context/candidates?kind=${encodeURIComponent(activeKind)}&q=${encodeURIComponent(q)}`,
      );
      if (seq !== reqSeq) return;
      const tabs = (['file', 'directory', 'git_commit'] as const)
        .map(
          k => html`<button type="button" class="ctx-mention-tab ${k === activeKind ? 'active' : ''}" data-mention-kind="${k}">${KIND_LABELS[k]}</button>`,
        )
        .join('');
      const body = res.items?.length
        ? res.items
            .map(
              item => html`<button type="button" class="ctx-mention-item" data-mention-target="${item.target}" data-mention-kind="${item.kind}"><strong>${item.label}</strong><small>${item.detail ?? ''}</small></button>`,
            )
            .join('')
        : html`<div class="ctx-mention-empty">${res.error ?? '无匹配候选'}</div>`;
      picker.innerHTML = '<div class="ctx-mention-tabs">' + tabs + '</div><div class="ctx-mention-list">' + body + '</div>';
      picker.hidden = false;
    } catch {
      if (seq === reqSeq) close();
    }
  }

  textarea.addEventListener('input', () => {
    const pos = textarea.selectionStart ?? textarea.value.length;
    const before = textarea.value.slice(0, pos);
    const m = before.match(/(?:^|\s)@([^\s@]*)$/);
    if (!m) {
      close();
      return;
    }
    mentionStart = pos - m[1]!.length - 1;
    lastQuery = m[1]!;
    void load(lastQuery);
  });

  textarea.addEventListener('keydown', e => {
    if (e.key === 'Escape' && !picker.hidden) {
      e.preventDefault();
      close();
    }
  });

  picker.addEventListener('click', async e => {
    const target = e.target as HTMLElement | null;
    const tab = target?.closest<HTMLButtonElement>('[data-mention-kind].ctx-mention-tab');
    if (tab) {
      activeKind = tab.dataset.mentionKind as 'file' | 'directory' | 'git_commit';
      void load(lastQuery);
      return;
    }
    const item = target?.closest<HTMLButtonElement>('[data-mention-target]');
    if (!item) return;
    const kind = item.dataset.mentionKind as 'file' | 'directory' | 'git_commit';
    const refTarget = item.dataset.mentionTarget ?? '';
    const token = `@${kind === 'git_commit' ? 'git' : kind === 'directory' ? 'dir' : 'file'}:${refTarget} `;
    if (mentionStart >= 0) {
      const end = textarea.selectionStart ?? textarea.value.length;
      textarea.value = textarea.value.slice(0, mentionStart) + token + textarea.value.slice(end);
      const nextPos = mentionStart + token.length;
      textarea.setSelectionRange(nextPos, nextPos);
      textarea.focus();
    }
    close();
    const sessionId = host.getSessionId();
    if (sessionId) {
      try {
        await host.api(`/api/assistant/sessions/${sessionId}/context/pins`, { kind, target: refTarget, pinned: true });
        await host.refreshContext();
      } catch (err) {
        host.notifyError(err);
      }
    }
  });
}
