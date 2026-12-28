import {launchFetch} from './launch-controls.js';
/**
 * arena.ts - Arena 并行多方案比较前端视图
 *
 * 独立挂载于 .main-shell 内，通过 #ws-rail-arena 或命令面板入口切换显示。
 * 复用现有 owner token、项目隔离、13 套语义主题变量与 390px 响应式布局。
 */
import { escapeHtml as esc } from './html.js';
import { confirmAction, toast } from './ui.js';

type Employee = {
  id: string;
  name: string;
  runtime: string;
  enabled?: number;
  deleted_at?: string | null;
};

type Snapshot = {
  projectId: string;
  data: {
    projects?: { id: string; name: string; path: string }[];
    employees?: Employee[];
  };
};

type ArenaSlot = {
  id: string;
  ordinal: number;
  employeeId: string;
  employeeName: string;
  runtime: string;
  available: boolean;
  permissionDecision: string;
  label: string;
  role: 'candidate' | 'synthesizer';
  branchName: string;
  worktreePath: string | null;
  baseSha: string;
  taskId: string | null;
  status: string;
  taskStatus: string | null;
  estimateMinor: number | null;
  currency: string | null;
  costSource: string;
  reportedCostMinor: number | null;
  reportedCurrency: string | null;
  costReported: boolean;
  inputTokens: number | null;
  outputTokens: number | null;
  durationMs: number | null;
  filesAdded: number;
  filesModified: number;
  filesDeleted: number;
  linesAdded: number;
  linesDeleted: number;
  diffFingerprint: string | null;
  results: { command: string; durationMs: number; status: string; exitCode: number | null; output: string }[];
  testedAt: string | null;
  testStatus: string | null;
  testExitCode: number | null;
  testDurationMs: number | null;
  testOutput: string | null;
  headSha: string | null;
  error: string | null;
};

type CostSummary = {
  knownByCurrency: Record<string, number>;
  unknownCount: number;
  totalSlots: number;
  currency: string | null;
  knownTotalMinor: number | null;
  totalLimitMinor: number | null;
  exceedsBudget: boolean;
  mixedCurrency: boolean;
};

type ArenaPayload = {
  arena: {
    id: string;
    projectId: string;
    prompt: string;
    baseSha: string;
    baseBranch: string | null;
    testCommand: string | null;
    checks: string[];
    budgetCurrency: string | null;
    budgetTotalLimitMinor: number | null;
    status: string;
    authorizedAt: string | null;
    selectedSlotId: string | null;
    appliedCommit: string | null;
    snapshotHash: string;
    createdAt: string;
  };
  slots: ArenaSlot[];
  skipped?: { slotId: string; reason: string }[];
  recommendation: { slotIds: string[]; reason: string };
  costSummary: CostSummary;
  permissions: { mode: string; canWrite: boolean };
};

type SlotDiff = {
  fingerprint: string | null;
  slotId: string;
  label: string;
  branchName: string;
  files: { path: string; status: string; added: number; deleted: number }[];
  patch: string;
  truncated: boolean;
};

type ApplyPreview = {
  fingerprint: string | null;
  slotId: string;
  label: string;
  canApply: boolean;
  checkError: string | null;
  conflicts: string[];
  workingTreeDirty: boolean;
  dirtyFiles: string[];
  branchMoved: boolean;
  currentBranch: string | null;
  currentHead: string;
  baseSha: string;
  files: { path: string; status: string; added: number; deleted: number }[];
  patch: string;
  truncated: boolean;
  previewHash: string;
};

const STATUS_LABELS: Record<string, string> = {
  draft: '待授权',
  queued: '排队中',
  running: '运行中',
  synthesizing: '综合中',
  completed: '已完成',
  partial: '部分完成',
  failed: '失败',
  cancelled: '已取消',
  unknown: '状态未知',
  applied: '已应用',
};

const TEST_LABELS: Record<string, string> = {
  stale: '已过期，需重测',
  pending: '待测试',
  passed: '通过',
  failed: '未通过',
  skipped: '未配置',
  error: '执行异常',
};

const state = {
  open: false,
  projectId: '' as string,
  projectName: '未选择项目',
  employees: [] as Employee[],
  arenas: [] as ArenaPayload[],
  leaderboard: [] as { name: string; wins: number; entries: number }[],
  blind: false,
  draftChecks: '',
  selectedArenaId: '' as string,
  showCreateForm: false,
  loading: false,
  busy: '',
  error: '',
  notice: '',
  // 创建草稿表单
  draftPrompt: '',
  draftTestCommand: '',
  draftCurrency: 'USD',
  draftTotalLimit: '',
  draftEmployeeIds: new Set<string>(),
  draftSlotEstimates: new Map<string, string>(),
  authConfirmed: false,
  // Diff 对比
  diffSlotA: '',
  diffSlotB: '',
  diffCache: new Map<string, SlotDiff>(),
  // 预览应用
  preview: null as ApplyPreview | null,
  applyConfirmed: false,
  applyCommit: false,
  // 综合方案
  synthEmployeeId: '',
  synthSourceIds: new Set<string>(),
  synthInstruction: '',
  synthConfirmed: false,
};

let rootEl: HTMLElement | null = null;
let pollTimer: number | undefined;

function formatMinor(amount: number | null | undefined, currency: string | null | undefined): string {
  if (amount === null || amount === undefined || !currency) return '未知';
  return `${(amount / 100).toFixed(2)} ${currency}`;
}

function formatDuration(ms: number | null | undefined): string {
  if (ms === null || ms === undefined) return '—';
  if (ms < 1000) return `${ms} ms`;
  return `${(ms / 1000).toFixed(1)} s`;
}

function formatTokens(slot: ArenaSlot): string {
  if (slot.inputTokens === null && slot.outputTokens === null) return '未知';
  return `${slot.inputTokens ?? '未知'} / ${slot.outputTokens ?? '未知'}`;
}

function statusBadge(status: string | null | undefined, map = STATUS_LABELS): string {
  const key = status ?? 'unknown';
  const label = map[key] ?? key;
  return `<span class="arena-badge arena-badge-${esc(key)}">${esc(label)}</span>`;
}

async function apiJson<T>(url: string, body?: unknown): Promise<T> {
  const response = await launchFetch(url, {
    ...(body === undefined ? {} : {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }),
  });
  let payload: unknown = null;
  try {
    payload = await response.json();
  } catch { /* ignore */ }
  if (!response.ok) {
    const message = (payload as { error?: unknown } | null)?.error;
    throw new Error(typeof message === 'string' && message.trim() ? message : `请求失败（HTTP ${response.status}）`);
  }
  return payload as T;
}

function renderDiffCode(patch: string): string {
  if (!patch.trim()) return '<span class="arena-muted">无代码差异</span>';
  return patch.split(/\r?\n/).map((line) => {
    const escaped = esc(line);
    if (line.startsWith('+') && !line.startsWith('+++')) return `<span class="arena-diff-line-add">${escaped}</span>`;
    if (line.startsWith('-') && !line.startsWith('---')) return `<span class="arena-diff-line-del">${escaped}</span>`;
    if (line.startsWith('@@')) return `<span class="arena-diff-line-hunk">${escaped}</span>`;
    return `${escaped}\n`;
  }).join('');
}

function currentArena(): ArenaPayload | null {
  return state.arenas.find((a) => a.arena.id === state.selectedArenaId) ?? null;
}

let prevTitle = '';
let prevBreadcrumb = '';
let prevActiveNav: HTMLElement | null = null;

function setArenaOpen(open: boolean, restoreChrome = true): void {
  const wasOpen = state.open;
  state.open = open;
  if (!rootEl) return;
  rootEl.hidden = !open;
  document.body.toggleAttribute('data-arena-view-open', open);
  const btn = document.getElementById('sidebar-arena-open');
  if (btn) btn.classList.toggle('is-active', open);
  const main = document.getElementById('main-content');
  if (main) {
    for (const child of Array.from(main.children)) {
      if (child === rootEl) continue;
      if (open) {
        if (!(child as HTMLElement).hidden) {
          child.setAttribute('data-arena-prev-hidden', '0');
          (child as HTMLElement).hidden = true;
        }
      } else if (child.getAttribute('data-arena-prev-hidden') === '0') {
        child.removeAttribute('data-arena-prev-hidden');
        (child as HTMLElement).hidden = false;
      }
    }
  }
  const breadcrumb = document.getElementById('breadcrumb-page');
  if (open) {
    if (!wasOpen) {
      prevTitle = document.title;
      prevBreadcrumb = breadcrumb?.textContent ?? '';
      prevActiveNav = document.querySelector<HTMLElement>('.nav-item.active');
    }
    if (prevActiveNav) {
      prevActiveNav.classList.remove('active');
      prevActiveNav.removeAttribute('aria-current');
    }
    if (document.body.hasAttribute('data-navigation-open')) {
      document.getElementById('sidebar-close')?.click();
    }
    if (breadcrumb) breadcrumb.textContent = 'Arena 方案比较';
    document.title = 'Arena 方案比较 · ApiX';
    void loadArenas();
  } else {
    stopPolling();
    if (restoreChrome) {
      if (breadcrumb) breadcrumb.textContent = prevBreadcrumb || '对话';
      document.title = prevTitle || '对话 · ApiX';
      if (prevActiveNav) {
        prevActiveNav.classList.add('active');
        prevActiveNav.setAttribute('aria-current', 'page');
      }
    }
    prevTitle = '';
    prevBreadcrumb = '';
    prevActiveNav = null;
  }
  render();
}

function stopPolling(): void {
  if (pollTimer !== undefined) {
    window.clearInterval(pollTimer);
    pollTimer = undefined;
  }
}

function syncPolling(): void {
  const active = currentArena();
  const shouldPoll = state.open && active && ['running', 'synthesizing'].includes(active.arena.status);
  if (shouldPoll && pollTimer === undefined) {
    pollTimer = window.setInterval(() => {
      if (!state.open || !state.projectId || !state.selectedArenaId || state.busy) return;
      void refreshArena(state.selectedArenaId, true);
    }, 2000);
  } else if (!shouldPoll) {
    stopPolling();
  }
}

async function loadArenas(): Promise<void> {
  if (!state.projectId) {
    state.arenas = [];
    render();
    return;
  }
  const projectId = state.projectId;
  state.loading = true;
  state.error = '';
  render();
  try {
    const data = await apiJson<{ arenas: ArenaPayload[]; leaderboard: typeof state.leaderboard }>(`/api/projects/${encodeURIComponent(state.projectId)}/arenas`);
    if (projectId !== state.projectId) return;
    state.leaderboard = data.leaderboard;
    state.diffCache.clear();
    state.preview = null;
    state.applyConfirmed = false;
    state.arenas = data.arenas ?? [];
    if (!state.selectedArenaId || !state.arenas.some((a) => a.arena.id === state.selectedArenaId)) {
      state.selectedArenaId = state.arenas[0]?.arena.id ?? '';
    }
    const active = currentArena();
    if (active) {
      void refreshArena(active.arena.id, true);
      resetDiffPair(active);
      if (!state.synthEmployeeId) state.synthEmployeeId = state.employees[0]?.id ?? '';
    }
    syncPolling();
  } catch (error) {
    state.error = error instanceof Error ? error.message : String(error);
  } finally {
    state.loading = false;
    render();
  }
}

function displaySlots(payload: ArenaPayload): ArenaSlot[] {
  if (!state.blind || payload.arena.status === 'draft') return payload.slots;
  return [...payload.slots].sort((a, b) => a.id.localeCompare(b.id))
    .map((s, i) => ({ ...s, label: '匿名 ' + String.fromCharCode(65 + i) }));
}

function supportsDiff(slot: ArenaSlot): boolean {
  return Boolean(slot.worktreePath && ['completed', 'applied', 'failed'].includes(slot.status));
}

function resetDiffPair(payload: ArenaPayload): void {
  const ordered = displaySlots(payload).filter(supportsDiff);
  state.diffSlotA = ordered[0]?.id ?? '';
  state.diffSlotB = ordered[1]?.id ?? '';
}

function observePatch(patch: SlotDiff | ApplyPreview): void {
  const active = currentArena();
  const slot = active?.slots.find((s) => s.id === patch.slotId);
  if (!active || !slot || (patch.fingerprint && patch.fingerprint === slot.diffFingerprint)) return;
  state.diffCache.delete(`${active.arena.id}:${slot.id}`);
  if (state.preview?.slotId === slot.id) {
    state.preview = null;
    state.applyConfirmed = false;
  }
  // 新补丁尚无对应的服务端统计，不能沿用旧行数或成绩。
  slot.diffFingerprint = null;
  slot.testStatus = 'stale';
  slot.testExitCode = slot.testDurationMs = slot.testOutput = slot.testedAt = null;
  slot.results = [];
  active.recommendation = { slotIds: [], reason: '方案内容已变化，请重新运行统一检查。' };
  state.notice = '';
}

function replaceArena(updated: ArenaPayload): void {
  if (updated.arena.projectId !== state.projectId) return;
  const idx = state.arenas.findIndex((a) => a.arena.id === updated.arena.id);
  for (const slot of updated.slots) {
    const key = updated.arena.id + ':' + slot.id;
    if (state.diffCache.get(key)?.fingerprint !== slot.diffFingerprint) state.diffCache.delete(key);
    if (state.preview?.slotId === slot.id && state.preview.fingerprint !== slot.diffFingerprint) {
      state.preview = null;
      state.applyConfirmed = false;
    }
  }
  const before = currentArena();
  const available = (payload: ArenaPayload) => displaySlots(payload).filter(supportsDiff).map((s) => s.id).join(',');
  if (!before || before.arena.id !== updated.arena.id || available(before) !== available(updated)) resetDiffPair(updated);
  if (idx >= 0) state.arenas[idx] = updated;
  else state.arenas.unshift(updated);
  state.selectedArenaId = updated.arena.id;
  if (!state.synthEmployeeId) {
    state.synthEmployeeId = state.employees.find((e) => !e.deleted_at && e.enabled !== 0)?.id ?? '';
  }
  syncPolling();
}

async function refreshArena(arenaId: string, silent = false): Promise<void> {
  if (!state.projectId || !arenaId) return;
  if (!silent) {
    state.busy = 'refresh';
    state.error = '';
    render();
  }
  try {
    const updated = await apiJson<ArenaPayload>(`/api/projects/${encodeURIComponent(state.projectId)}/arenas/${encodeURIComponent(arenaId)}/refresh`, {});
    if (arenaId === state.selectedArenaId) replaceArena(updated);
  } catch (error) {
    if (!silent) state.error = error instanceof Error ? error.message : String(error);
  } finally {
    if (!silent) state.busy = '';
    render();
  }
}

async function loadSlotDiff(slotId: string): Promise<void> {
  const active = currentArena();
  if (!active || !slotId) return;
  const key = `${active.arena.id}:${slotId}`;
  try {
    const diff = await apiJson<SlotDiff>(`/api/projects/${encodeURIComponent(state.projectId)}/arenas/${encodeURIComponent(active.arena.id)}/slots/${encodeURIComponent(slotId)}/diff`);
    if (active.arena.id !== state.selectedArenaId) return;
    observePatch(diff);
    state.diffCache.set(key, diff);
    render();
  } catch (error) {
    toast(error instanceof Error ? error.message : String(error));
  }
}

function renderCreateForm(): string {
  const enabledEmployees = state.employees.filter((e) => !e.deleted_at && e.enabled !== 0);
  return `
    <div class="arena-card">
      <div class="arena-card-title">
        <span>新建 Arena 并行比较草稿</span>
        <button type="button" class="arena-btn" data-arena-action="cancel-create">取消</button>
      </div>
      <div class="arena-field">
        <label for="arena-draft-prompt">统一需求描述</label>
        <textarea id="arena-draft-prompt" class="arena-textarea" placeholder="描述需要多个 Agent 并行实现并比较的同一需求...">${esc(state.draftPrompt)}</textarea>
      </div>
      <div class="arena-field">
        <label>选择参与方案（至少 2 个 Agent）</label>
        <div class="arena-agent-list">
          ${enabledEmployees.length ? enabledEmployees.map((emp) => {
            const checked = state.draftEmployeeIds.has(emp.id);
            const est = state.draftSlotEstimates.get(emp.id) ?? '';
            return `
              <div class="arena-agent-option">
                <input type="checkbox" id="arena-emp-${esc(emp.id)}" data-arena-emp="${esc(emp.id)}" ${checked ? 'checked' : ''} />
                <label for="arena-emp-${esc(emp.id)}" style="flex:1;min-width:0;cursor:pointer;">
                  <div><strong>${esc(emp.name)}</strong></div>
                  <div class="arena-muted arena-mono">${esc(emp.runtime)}</div>
                </label>
                ${checked ? `<input type="number" min="0" step="1" class="arena-input" style="width:86px" placeholder="分/未知" data-arena-est="${esc(emp.id)}" value="${esc(est)}" title="预估费用上限（最小货币单位，留空表示未知）" />` : ''}
              </div>
            `;
          }).join('') : '<div class="arena-muted">当前没有可用员工</div>'}
        </div>
      </div>
      <div class="arena-grid-2">
        <div class="arena-field">
          <label for="arena-draft-test">统一测试命令（可选，安全白名单）</label>
          <input id="arena-draft-test" class="arena-input arena-mono" placeholder="例如：node verify.mjs" value="${esc(state.draftTestCommand)}" />
        </div>
        <div class="arena-grid-2">
          <div class="arena-field">
            <label for="arena-draft-currency">预算币种</label>
            <select id="arena-draft-currency" class="arena-select">
              <option value="USD" ${state.draftCurrency === 'USD' ? 'selected' : ''}>USD</option>
              <option value="CNY" ${state.draftCurrency === 'CNY' ? 'selected' : ''}>CNY</option>
            </select>
          </div>
          <div class="arena-field">
            <label for="arena-draft-limit">总费用上限（最小单位）</label>
            <input id="arena-draft-limit" type="number" min="0" step="1" class="arena-input" placeholder="如 500 表示 5.00" value="${esc(state.draftTotalLimit)}" />
          </div>
        </div>
      </div>
      <div class="arena-field">
        <label for="arena-checks">项目自定义检查（每行一条，最多 4 条，所有方案依次执行）</label>
        <textarea id="arena-checks" class="arena-textarea arena-mono" placeholder="node --check app.js">${esc(state.draftChecks)}</textarea>
      </div>
      <div class="arena-banner arena-banner-warn">
        创建草稿<strong>不会</strong>立即启动任何 Agent。下一步将先展示每个方案的预估费用、未知项数量与总上限，经你明确确认授权后才会创建隔离工作树并并行执行。
      </div>
      <div class="arena-actions" style="margin-top:10px;">
        <button type="button" class="arena-btn arena-btn-primary" data-arena-action="create-draft" ${state.busy ? 'disabled' : ''}>生成预检草稿</button>
      </div>
    </div>
  `;
}

function renderArenaDetail(payload: ArenaPayload): string {
  const { arena, costSummary, permissions, recommendation } = payload;
  const blind = state.blind && arena.status !== 'draft';
  const slots = displaySlots(payload);
  const label = (id: string) => slots.find((s) => s.id === id)?.label ?? '';
  const commands = [arena.testCommand, ...arena.checks].filter(Boolean);
  const isDraft = arena.status === 'draft';
  const hasRunning = slots.some((s) => s.status === 'running' || s.status === 'queued');
  const completedSlots = slots.filter(supportsDiff);
  const diffA = state.diffCache.get(`${arena.id}:${state.diffSlotA}`);
  const diffB = state.diffCache.get(`${arena.id}:${state.diffSlotB}`);
  const enabledEmployees = state.employees.filter((e) => !e.deleted_at && e.enabled !== 0);

  return `
    <div class="arena-card">
      <div class="arena-card-title">
        <span style="min-width:0;overflow:hidden;text-overflow:ellipsis;">${statusBadge(arena.status)} <span style="margin-left:6px;">${esc(arena.prompt)}</span></span>
        <div class="arena-actions">
          ${!isDraft ? `<button type="button" class="arena-btn" data-arena-action="blind" aria-pressed="${blind}">${blind ? '揭晓作者' : '隐藏作者盲评'}</button>` : ''}
          ${commands.length && !isDraft ? `<button type="button" class="arena-btn" data-arena-action="run-tests" ${state.busy || hasRunning || !permissions.canWrite ? 'disabled' : ''}>运行统一测试</button>` : ''}
          <button type="button" class="arena-btn" data-arena-action="refresh" ${state.busy ? 'disabled' : ''}>刷新</button>
          ${hasRunning ? `<button type="button" class="arena-btn arena-btn-danger" data-arena-action="cancel" ${state.busy ? 'disabled' : ''}>停止全部</button>` : ''}
        </div>
      </div>
      <div class="arena-list-meta" style="justify-content:flex-start;gap:14px;flex-wrap:wrap;">
        <span>基线：<span class="arena-mono">${esc(arena.baseBranch ?? 'detached')} @ ${esc(arena.baseSha.slice(0, 8))}</span></span>
        <span>统一测试：<span class="arena-mono">${esc(commands.join(' → ') || '未配置')}</span></span>
        <span>权限：${esc(permissions.mode)}</span>
        ${arena.appliedCommit ? `<span>已应用提交：<span class="arena-mono">${esc(arena.appliedCommit.slice(0, 8))}</span></span>` : ''}
      </div>
    </div>

    <div class="arena-card">
      ${blind ? '<div class="arena-muted">盲评中，已隐藏作者、预算明细和日志。补丁内容可能包含署名。</div>' : `
      <div class="arena-card-title"><span>费用预检与预算上限</span></div>
      <div class="arena-cost-box">
        ${slots.map((s) => `
          <div class="arena-cost-line">
            <span><strong>${esc(s.label)}</strong> · ${esc(s.employeeName)} (${esc(s.runtime)})</span>
            <span>预估上限：<strong>${esc(formatMinor(s.estimateMinor, s.currency))}</strong> <span class="arena-muted">(${esc(s.costSource === 'unknown' ? '未知' : '用户预估')})</span></span>
          </div>
        `).join('')}
        <div class="arena-cost-line" style="border-top:1px solid var(--border);padding-top:6px;">
          <span>已知合计 / 总上限</span>
          <span><strong>${esc(costSummary.unknownCount === costSummary.totalSlots ? '暂无已知预估' : formatMinor(costSummary.knownTotalMinor, costSummary.currency))}</strong> / <strong>${esc(formatMinor(costSummary.totalLimitMinor, costSummary.currency))}</strong> · 未知方案：<strong>${costSummary.unknownCount}</strong> / ${costSummary.totalSlots}</span>
        </div>
      </div>
      ${costSummary.unknownCount ? '<p class="arena-banner arena-banner-warn">未知费用未计入已知合计，不代表免费。总上限仅校验已知预估，实际费用可能超出上限。</p>' : ''}
      ${costSummary.exceedsBudget ? '<div class="arena-banner arena-banner-danger" style="margin-top:8px;">已知方案费用总和超过预设总上限，无法启动。</div>' : ''}
      ${isDraft ? `
        <label class="arena-check-row">
          <input type="checkbox" id="arena-auth-confirm" ${state.authConfirmed ? 'checked' : ''} />
          <span>我已查看各方案预估费用、<strong>${costSummary.unknownCount} 个未知项</strong>与总上限，明确授权在隔离 Git 工作树中并行启动这 ${slots.length} 个 Agent。</span>
        </label>
        <div class="arena-actions">
          <button type="button" class="arena-btn arena-btn-primary" data-arena-action="authorize-start" ${(!state.authConfirmed || costSummary.exceedsBudget || !permissions.canWrite || state.busy) ? 'disabled' : ''}>授权并并行启动</button>
          ${!permissions.canWrite ? '<span class="arena-muted" style="font-size:12px;">当前项目为只读权限，需授权后启动。</span>' : ''}
        </div>
      ` : ''}
      `}
    </div>

    <div class="arena-card">
      ${!isDraft ? `<div class="arena-banner" data-arena-recommendation><strong>${recommendation.slotIds.length ? '推荐 ' + esc(recommendation.slotIds.map(label).join('、')) : '暂不推荐'}</strong> · ${esc(recommendation.reason)}</div>` : ''}
      <div class="arena-card-title"><span>方案对比结果（真实数据，未报告项保持未知）</span></div>
      <div class="arena-table-wrap">
        <table class="arena-table">
          <thead>
            <tr>
              <th>方案</th>
              <th>Agent</th>
              <th>状态</th>
              <th>统一测试</th>
              <th>文件增删</th>
              <th>行变更</th>
              <th>耗时</th>
              <th>Tokens (入/出)</th>
              <th>已报告费用</th>
              <th>操作</th>
            </tr>
          </thead>
          <tbody>
            ${slots.map((s) => `
              <tr>
                <td><strong>${esc(s.label)}</strong>${s.id === arena.selectedSlotId ? ' · 已选用' : ''}${!blind && s.role === 'synthesizer' ? ' <span class="arena-badge">综合</span>' : ''}</td>
                <td>${blind ? '已隐藏' : esc(s.employeeName) + ' · ' + esc(s.runtime)}</td>
                <td>${statusBadge(s.status)}</td>
                <td>${statusBadge(s.testStatus ?? 'skipped', TEST_LABELS)}${s.testStatus !== 'stale' && s.testExitCode !== null ? ` <span class="arena-mono">退出码 ${s.testExitCode}</span>` : ''}</td>
                <td class="arena-mono">${s.diffFingerprint ? `+${s.filesAdded} ~${s.filesModified} -${s.filesDeleted}` : '未知'}</td>
                <td class="arena-mono">${s.diffFingerprint ? `<span class="arena-stat-add">+${s.linesAdded}</span> / <span class="arena-stat-del">-${s.linesDeleted}</span>` : '未知'}</td>
                <td class="arena-mono">${esc(formatDuration(s.durationMs))}</td>
                <td class="arena-mono">${esc(formatTokens(s))}</td>
                <td class="arena-mono">${s.costReported ? esc(formatMinor(s.reportedCostMinor, s.reportedCurrency)) : '<span class="arena-muted">未知（未报告）</span>'}</td>
                <td>
                  <div class="arena-actions">
                    ${s.worktreePath ? `<button type="button" class="arena-btn" data-arena-diff-slot="${esc(s.id)}">Diff</button>` : ''}
                    ${s.worktreePath && arena.status !== 'draft' ? `<button type="button" class="arena-btn arena-btn-primary" data-arena-preview-slot="${esc(s.id)}" ${state.busy ? 'disabled' : ''}>预览应用</button>` : ''}
                  </div>
                </td>
              </tr>
              ${s.results.length && s.testStatus !== 'stale' ? `<tr><td colspan="10"><details><summary>${esc(s.label)} · ${s.results.filter((r) => r.status === 'passed').length}/${s.results.length} 项通过 · ${esc(formatDuration(s.testDurationMs))} · ${esc(s.testedAt ?? '')} </summary>
                ${s.results.map((r) => `<div>${statusBadge(r.status, TEST_LABELS)} ${esc(r.command)} · 退出码 ${r.exitCode ?? '未知'} · ${esc(formatDuration(r.durationMs))}</div>${!blind && r.output ? `<pre class="arena-diff-code">${esc(r.output)}</pre>` : ''}`).join('')}</details></td></tr>` : ''}
              ${!blind && s.error ? `<tr><td colspan="10" class="arena-banner-danger">${esc(s.error)}</td></tr>` : ''}
            `).join('')}
          </tbody>
        </table>
      </div>
    </div>

    ${completedSlots.length ? `
      <div class="arena-card">
        <div class="arena-card-title">
          <span>Diff 对比</span>
          <div class="arena-actions">
            <select id="arena-diff-select-a" class="arena-select" style="width:auto;">
              ${completedSlots.map((s) => `<option value="${esc(s.id)}" ${s.id === state.diffSlotA ? 'selected' : ''}>左侧：${esc(s.label)}</option>`).join('')}
            </select>
            <select id="arena-diff-select-b" class="arena-select" style="width:auto;">
              <option value="">（不对比）</option>
              ${completedSlots.map((s) => `<option value="${esc(s.id)}" ${s.id === state.diffSlotB ? 'selected' : ''}>右侧：${esc(s.label)}</option>`).join('')}
            </select>
            <button type="button" class="arena-btn" data-arena-action="load-diffs">加载 Diff</button>
          </div>
        </div>
        <div class="arena-diff-grid">
          <div class="arena-diff-box">
            <div class="arena-diff-head"><span>${esc(diffA ? label(diffA.slotId) : '左侧未加载')}</span><span class="arena-mono">${diffA ? `${diffA.files.length} 个文件` : ''}</span></div>
            <pre class="arena-diff-code">${diffA ? renderDiffCode(diffA.patch) : '<span class="arena-muted">点击“加载 Diff”查看真实差异</span>'}</pre>
          </div>
          <div class="arena-diff-box">
            <div class="arena-diff-head"><span>${esc(diffB ? label(diffB.slotId) : '右侧未选择')}</span><span class="arena-mono">${diffB ? `${diffB.files.length} 个文件` : ''}</span></div>
            <pre class="arena-diff-code">${diffB ? renderDiffCode(diffB.patch) : '<span class="arena-muted">选择第二个方案并加载以并排对比</span>'}</pre>
          </div>
        </div>
      </div>

      ${blind ? '<p>揭晓作者后可指定综合 Agent。</p>' : `<div class="arena-card">
        <div class="arena-card-title"><span>让指定 Agent 综合方案</span></div>
        <div class="arena-grid-2">
          <div class="arena-field">
            <label for="arena-synth-agent">综合 Agent</label>
            <select id="arena-synth-agent" class="arena-select">
              ${enabledEmployees.map((e) => `<option value="${esc(e.id)}" ${e.id === state.synthEmployeeId ? 'selected' : ''}>${esc(e.name)} (${esc(e.runtime)})</option>`).join('')}
            </select>
          </div>
          <div class="arena-field">
            <label>选择要综合的源方案</label>
            <div class="arena-actions">
              ${completedSlots.map((s) => `
                <label style="display:inline-flex;align-items:center;gap:4px;font-size:12px;">
                  <input type="checkbox" data-arena-synth-src="${esc(s.id)}" ${state.synthSourceIds.has(s.id) ? 'checked' : ''} />
                  ${esc(s.label)}
                </label>
              `).join('')}
            </div>
          </div>
        </div>
        <div class="arena-field">
          <label for="arena-synth-instruction">综合要求（可选）</label>
          <input id="arena-synth-instruction" class="arena-input" placeholder="例如：保留方案 A 的接口设计与方案 B 的边界处理" value="${esc(state.synthInstruction)}" />
        </div>
        <label class="arena-check-row">
          <input type="checkbox" id="arena-synth-confirm" ${state.synthConfirmed ? 'checked' : ''} />
          <span>确认在新的隔离工作树中启动综合方案 Agent（实际费用按运行报告为准，未知项不伪造为 0）。</span>
        </label>
        <button type="button" class="arena-btn arena-btn-primary" data-arena-action="synthesize" ${(!state.synthConfirmed || !state.synthSourceIds.size || state.busy) ? 'disabled' : ''}>启动综合方案</button>
      </div>`}
    ` : ''}

    ${state.preview ? renderApplyPreview({ ...state.preview, label: label(state.preview.slotId) }, permissions.canWrite) : ''}
  `;
}

function renderApplyPreview(preview: ApplyPreview, canWrite: boolean): string {
  return `
    <div class="arena-card" id="arena-apply-preview">
      <div class="arena-card-title">
        <span>应用预览与冲突保护 · ${esc(preview.label)}</span>
        <button type="button" class="arena-btn" data-arena-action="close-preview">关闭预览</button>
      </div>
      <div class="arena-list-meta" style="justify-content:flex-start;gap:14px;flex-wrap:wrap;margin-bottom:8px;">
        <span>当前分支：<span class="arena-mono">${esc(preview.currentBranch ?? 'detached')} @ ${esc(preview.currentHead.slice(0, 8))}</span></span>
        <span>基线：<span class="arena-mono">${esc(preview.baseSha.slice(0, 8))}</span></span>
        <span>涉及文件：<strong>${preview.files.length}</strong></span>
      </div>
      ${preview.branchMoved ? '<div class="arena-banner arena-banner-warn" style="margin-bottom:8px;">当前分支 HEAD 已较基线发生移动，请仔细核对下方补丁。</div>' : ''}
      ${preview.workingTreeDirty ? `<div class="arena-banner arena-banner-danger" style="margin-bottom:8px;">冲突保护：当前工作区存在未提交改动（${esc(preview.dirtyFiles.join(', '))}），已阻止直接覆盖。</div>` : ''}
      ${preview.checkError && !preview.workingTreeDirty ? `<div class="arena-banner arena-banner-danger" style="margin-bottom:8px;">${esc(preview.checkError)} ${preview.conflicts.length ? `<br/><span class="arena-mono">${esc(preview.conflicts.join(' | '))}</span>` : ''}</div>` : ''}
      ${preview.canApply ? '<div class="arena-banner arena-banner-ok" style="margin-bottom:8px;">冲突检查通过，可安全应用到当前分支。</div>' : ''}
      <div class="arena-diff-box" style="margin-bottom:10px;">
        <div class="arena-diff-head"><span>拟应用补丁预览</span><span class="arena-mono">${preview.truncated ? '已截断' : '完整'}</span></div>
        <pre class="arena-diff-code">${renderDiffCode(preview.patch)}</pre>
      </div>
      <label class="arena-check-row">
        <input type="checkbox" id="arena-apply-commit" ${state.applyCommit ? 'checked' : ''} />
        <span>应用后自动创建 Git 提交</span>
      </label>
      <label class="arena-check-row">
        <input type="checkbox" id="arena-apply-confirm" ${state.applyConfirmed ? 'checked' : ''} />
        <span>我已预览上述变更与冲突检查结果，确认应用 <strong>${esc(preview.label)}</strong> 到当前分支。</span>
      </label>
      <div class="arena-actions">
        <button type="button" class="arena-btn arena-btn-primary" data-arena-action="confirm-apply" ${(!preview.canApply || !state.applyConfirmed || !canWrite || state.busy) ? 'disabled' : ''}>确认应用到当前分支</button>
      </div>
    </div>
  `;
}

function render(): void {
  if (!rootEl || !state.open) return;
  const active = currentArena();
  const markup = `
    <div class="arena-header">
      <div class="arena-title-group">
        <h2>Arena 并行多方案比较</h2>
        <span class="arena-subtitle">${esc(state.projectName)}</span>
      </div>
      <div class="arena-actions">
        <button type="button" class="arena-btn arena-btn-primary" data-arena-action="open-create">新建比较</button>
        <button type="button" class="arena-btn" data-arena-action="close">返回工作台</button>
      </div>
    </div>
    ${state.error ? `<div class="arena-banner arena-banner-danger">${esc(state.error)}</div>` : ''}
    ${state.notice ? `<div class="arena-banner arena-banner-ok">${esc(state.notice)}</div>` : ''}
    <div class="arena-layout">
      <div class="arena-card">
        ${!state.blind && state.leaderboard.length ? `<details open><summary>本项目应用榜 · 选用 / 参赛方案</summary>${state.leaderboard.map((e) => `<div class="arena-cost-line"><span>${esc(e.name)}</span><strong>${e.wins} / ${e.entries}</strong></div>`).join('')}</details>` : ''}
        <div class="arena-card-title"><span>比较记录</span><span class="arena-muted">${state.arenas.length}</span></div>
        <div class="arena-list">
          ${state.loading ? '<div class="arena-empty">加载中...</div>' : state.arenas.length ? state.arenas.map((item) => `
            <button type="button" class="arena-list-item ${item.arena.id === state.selectedArenaId ? 'is-active' : ''}" data-arena-select="${esc(item.arena.id)}">
              <span class="arena-list-prompt">${esc(item.arena.prompt)}</span>
              <span class="arena-list-meta">
                ${statusBadge(item.arena.status)}
                <span>${item.slots.length} 方案</span>
              </span>
            </button>
          `).join('') : '<div class="arena-empty">暂无 Arena 记录，点击“新建比较”开始。</div>'}
        </div>
      </div>
      <div class="arena-main">
        ${state.showCreateForm ? renderCreateForm() : (active ? renderArenaDetail(active) : '<div class="arena-card arena-empty">选择一个比较记录，或点击“新建比较”在隔离工作树中并行运行多个 Agent。</div>')}
      </div>
    </div>
  `;
  rootEl.innerHTML = markup;
}

function bindEvents(container: HTMLElement): void {
  container.addEventListener('change', (event) => {
    const target = event.target as HTMLElement;
    if (target instanceof HTMLInputElement && target.dataset.arenaEmp) {
      const id = target.dataset.arenaEmp;
      if (target.checked) state.draftEmployeeIds.add(id);
      else state.draftEmployeeIds.delete(id);
      render();
      return;
    }
    if (target instanceof HTMLInputElement && target.dataset.arenaSynthSrc) {
      const id = target.dataset.arenaSynthSrc;
      if (target.checked) state.synthSourceIds.add(id);
      else state.synthSourceIds.delete(id);
      render();
      return;
    }
    if (target.id === 'arena-draft-currency' && target instanceof HTMLSelectElement) state.draftCurrency = target.value;
    if (target.id === 'arena-diff-select-a' && target instanceof HTMLSelectElement) state.diffSlotA = target.value;
    if (target.id === 'arena-diff-select-b' && target instanceof HTMLSelectElement) state.diffSlotB = target.value;
    if (target.id === 'arena-synth-agent' && target instanceof HTMLSelectElement) state.synthEmployeeId = target.value;
    if (target.id === 'arena-auth-confirm' && target instanceof HTMLInputElement) {
      state.authConfirmed = target.checked;
      const active = currentArena();
      const btn = container.querySelector<HTMLButtonElement>('[data-arena-action="authorize-start"]');
      if (btn && active) btn.disabled = !state.authConfirmed || active.costSummary.exceedsBudget || !active.permissions.canWrite || Boolean(state.busy);
      return;
    }
    if (target.id === 'arena-synth-confirm' && target instanceof HTMLInputElement) {
      state.synthConfirmed = target.checked;
      const btn = container.querySelector<HTMLButtonElement>('[data-arena-action="synthesize"]');
      if (btn) btn.disabled = !state.synthConfirmed || !state.synthSourceIds.size || Boolean(state.busy);
      return;
    }
    if (target.id === 'arena-apply-confirm' && target instanceof HTMLInputElement) {
      state.applyConfirmed = target.checked;
      const active = currentArena();
      const btn = container.querySelector<HTMLButtonElement>('[data-arena-action="confirm-apply"]');
      if (btn && state.preview && active) btn.disabled = !state.preview.canApply || !state.applyConfirmed || !active.permissions.canWrite || Boolean(state.busy);
      return;
    }
    if (target.id === 'arena-apply-commit' && target instanceof HTMLInputElement) { state.applyCommit = target.checked; }
  });

  container.addEventListener('input', (event) => {
    const target = event.target as HTMLElement;
    if (target.id === 'arena-draft-prompt' && target instanceof HTMLTextAreaElement) state.draftPrompt = target.value;
    if (target.id === 'arena-checks' && target instanceof HTMLTextAreaElement) state.draftChecks = target.value;
    if (target.id === 'arena-draft-test' && target instanceof HTMLInputElement) state.draftTestCommand = target.value;
    if (target.id === 'arena-draft-limit' && target instanceof HTMLInputElement) state.draftTotalLimit = target.value;
    if (target.id === 'arena-synth-instruction' && target instanceof HTMLInputElement) state.synthInstruction = target.value;
    if (target instanceof HTMLInputElement && target.dataset.arenaEst) {
      state.draftSlotEstimates.set(target.dataset.arenaEst, target.value);
    }
  });

  container.addEventListener('click', async (event) => {
    const el = (event.target as Element).closest<HTMLElement>('[data-arena-action],[data-arena-select],[data-arena-diff-slot],[data-arena-preview-slot]');
    if (!el) return;

    if (el.dataset.arenaSelect) {
      state.selectedArenaId = el.dataset.arenaSelect;
      state.synthSourceIds.clear();
      state.synthConfirmed = false;
      void refreshArena(state.selectedArenaId, true);
      state.showCreateForm = false;
      state.preview = null;
      state.authConfirmed = false;
      state.applyConfirmed = false;
      state.error = '';
      state.notice = '';
      const active = currentArena();
      if (active) resetDiffPair(active);
      syncPolling();
      render();
      return;
    }

    if (el.dataset.arenaDiffSlot) {
      state.diffSlotA = el.dataset.arenaDiffSlot;
      void loadSlotDiff(el.dataset.arenaDiffSlot);
      return;
    }

    if (el.dataset.arenaPreviewSlot) {
      const active = currentArena();
      if (!active) return;
      state.busy = 'preview';
      state.error = '';
      state.applyConfirmed = false;
      render();
      void apiJson<ApplyPreview>(`/api/projects/${encodeURIComponent(state.projectId)}/arenas/${encodeURIComponent(active.arena.id)}/slots/${encodeURIComponent(el.dataset.arenaPreviewSlot)}/preview-apply`, {})
        .then((preview) => {
          if (active.arena.id !== state.selectedArenaId) return;
          observePatch(preview);
          state.preview = preview;
        })
        .catch((error) => {
          state.error = error instanceof Error ? error.message : String(error);
        })
        .finally(() => {
          state.busy = '';
          render();
          document.getElementById('arena-apply-preview')?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
        });
      return;
    }

    const action = el.dataset.arenaAction;
    if (action === 'blind') {
      state.blind = !state.blind;
      state.error = state.notice = '';
      state.preview = null;
      state.applyConfirmed = state.synthConfirmed = false;
      const selected = currentArena();
      if (selected) resetDiffPair(selected);
      render();
      return;
    }
    if (action === 'close') { setArenaOpen(false); return; }
    if (action === 'open-create') {
      state.showCreateForm = true;
      state.preview = null;
      state.error = '';
      state.notice = '';
      const enabled = state.employees.filter((e) => !e.deleted_at && e.enabled !== 0);
      if (!state.draftEmployeeIds.size) enabled.slice(0, 2).forEach((e) => state.draftEmployeeIds.add(e.id));
      render();
      return;
    }
    if (action === 'cancel-create') { state.showCreateForm = false; render(); return; }
    if (action === 'close-preview') { state.preview = null; state.applyConfirmed = false; render(); return; }
    if (action === 'refresh' && state.selectedArenaId) { void refreshArena(state.selectedArenaId); return; }
    if (action === 'load-diffs') {
      if (state.diffSlotA) void loadSlotDiff(state.diffSlotA);
      if (state.diffSlotB) void loadSlotDiff(state.diffSlotB);
      return;
    }

    if (action === 'create-draft') {
      if (!state.projectId) { state.error = '请先选择一个项目'; render(); return; }
      const slotEstimates: Record<string, { estimateMinor: number; currency: string }> = {};
      for (const empId of state.draftEmployeeIds) {
        const raw = (state.draftSlotEstimates.get(empId) ?? '').trim();
        if (raw !== '') slotEstimates[empId] = { estimateMinor: Number(raw), currency: state.draftCurrency };
      }
      state.busy = 'create';
      state.error = '';
      render();
      void apiJson<ArenaPayload>(`/api/projects/${encodeURIComponent(state.projectId)}/arenas`, {
        prompt: state.draftPrompt,
        employeeIds: [...state.draftEmployeeIds],
        testCommand: state.draftTestCommand || null,
        checks: state.draftChecks.split(/\r?\n/).map((s) => s.trim()).filter(Boolean),
        currency: state.draftTotalLimit.trim() ? state.draftCurrency : null,
        totalLimitMinor: state.draftTotalLimit.trim() ? Number(state.draftTotalLimit) : null,
        slotEstimates,
      })
        .then((created) => {
          state.showCreateForm = false;
          state.authConfirmed = false;
          state.draftPrompt = '';
          state.notice = '已生成预检草稿，请核对费用与未知项后明确授权启动。';
          replaceArena(created);
        })
        .catch((error) => { state.error = error instanceof Error ? error.message : String(error); })
        .finally(() => { state.busy = ''; render(); });
      return;
    }

    const active = currentArena();
    if (!active) return;

    if (action === 'authorize-start') {
      state.busy = 'authorize';
      state.error = '';
      render();
      void apiJson<ArenaPayload>(`/api/projects/${encodeURIComponent(state.projectId)}/arenas/${encodeURIComponent(active.arena.id)}/authorize`, {
        confirmed: state.authConfirmed,
        snapshotHash: active.arena.snapshotHash,
      })
        .then((updated) => {
          state.authConfirmed = false;
          state.notice = '已授权并在隔离工作树中启动并行方案。';
          replaceArena(updated);
        })
        .catch((error) => { state.error = error instanceof Error ? error.message : String(error); })
        .finally(() => { state.busy = ''; render(); });
      return;
    }

    if (action === 'run-tests') {
      const commands = [active.arena.testCommand, ...active.arena.checks].filter(Boolean);
      const confirmed = await confirmAction({
        title: '确认运行统一测试',
        message: '将在各方案工作树运行本机命令，项目代码可访问本机资源。仅对可信代码确认。\n' + commands.join('\n'),
        confirmLabel: '确认运行',
      });
      if (!confirmed || currentArena() !== active) return;
      state.busy = 'test';
      state.error = '';
      render();
      void apiJson<ArenaPayload>(`/api/projects/${encodeURIComponent(state.projectId)}/arenas/${encodeURIComponent(active.arena.id)}/test`, { confirmed: true, snapshotHash: active.arena.snapshotHash })
        .then((updated) => {
          const labels = displaySlots(updated);
          const skipped = updated.skipped?.map(({ slotId, reason }) => {
            const label = labels.find((s) => s.id === slotId)?.label;
            return label + '（' + (reason === 'missing_worktree' ? '工作树不可用' : STATUS_LABELS[reason] ?? reason) + '）';
          });
          state.notice = '统一测试执行完成。' + (skipped?.length ? '已跳过 ' + skipped.join('、') : '');
          replaceArena(updated);
        })
        .catch((error) => { state.error = error instanceof Error ? error.message : String(error); })
        .finally(() => { state.busy = ''; render(); });
      return;
    }

    if (action === 'cancel') {
      state.busy = 'cancel';
      state.error = '';
      render();
      void apiJson<ArenaPayload>(`/api/projects/${encodeURIComponent(state.projectId)}/arenas/${encodeURIComponent(active.arena.id)}/cancel`, {})
        .then((updated) => { replaceArena(updated); })
        .catch((error) => { state.error = error instanceof Error ? error.message : String(error); })
        .finally(() => { state.busy = ''; render(); });
      return;
    }

    if (action === 'confirm-apply' && state.preview) {
      state.busy = 'apply';
      state.error = '';
      render();
      void apiJson<ArenaPayload>(`/api/projects/${encodeURIComponent(state.projectId)}/arenas/${encodeURIComponent(active.arena.id)}/slots/${encodeURIComponent(state.preview.slotId)}/apply`, {
        confirmed: state.applyConfirmed,
        previewHash: state.preview.previewHash,
        commit: state.applyCommit,
      })
        .then((updated) => {
          state.notice = state.blind ? '已应用所选匿名方案。' : `已将 ${state.preview?.label ?? '选定方案'} 应用到当前分支。`;
          state.preview = null;
          state.applyConfirmed = false;
          replaceArena(updated);
          void loadArenas();
        })
        .catch((error) => { state.error = error instanceof Error ? error.message : String(error); })
        .finally(() => { state.busy = ''; render(); });
      return;
    }

    if (action === 'synthesize') {
      state.busy = 'synth';
      state.error = '';
      render();
      void apiJson<ArenaPayload>(`/api/projects/${encodeURIComponent(state.projectId)}/arenas/${encodeURIComponent(active.arena.id)}/synthesize`, {
        slotId: crypto.randomUUID(),
        employeeId: state.synthEmployeeId,
        sourceSlotIds: [...state.synthSourceIds],
        instruction: state.synthInstruction,
        confirmed: state.synthConfirmed,
      })
        .then((updated) => {
          state.synthConfirmed = false;
          state.synthInstruction = '';
          state.notice = '已启动综合方案 Agent（隔离工作树）。';
          replaceArena(updated);
        })
        .catch((error) => { state.error = error instanceof Error ? error.message : String(error); })
        .finally(() => { state.busy = ''; render(); });
    }
  });
}

function mountArena(): void {
  const main = document.getElementById('main-content');
  if (!main || document.getElementById('arena-root')) return;
  rootEl = document.createElement('section');
  rootEl.id = 'arena-root';
  rootEl.className = 'arena-layer';
  rootEl.hidden = true;
  rootEl.setAttribute('aria-label', 'Arena 并行多方案比较');
  main.appendChild(rootEl);
  bindEvents(rootEl);

  document.addEventListener('click', (event) => {
    const trigger = (event.target as Element).closest('[data-arena-open]');
    if (!trigger) return;
    event.preventDefault();
    setArenaOpen(!state.open);
  });

  document.addEventListener('apix:page', () => {
    if (state.open) setArenaOpen(false, false);
  });
  document.addEventListener('apix:workspace-view', () => {
    if (state.open) setArenaOpen(false, false);
  });
  document.addEventListener('apix:snapshot', ((event: CustomEvent<Snapshot>) => {
    const { projectId, data } = event.detail ?? {};
    state.employees = data?.employees ?? [];
    const project = data?.projects?.find((p) => p.id === projectId);
    state.projectName = project?.name ?? '未选择项目';
    if (projectId !== state.projectId) {
      state.arenas = [];
      state.leaderboard = [];
      state.showCreateForm = state.authConfirmed = state.synthConfirmed = state.applyConfirmed = false;
      state.draftEmployeeIds.clear();
      state.draftSlotEstimates.clear();
      state.draftTotalLimit = state.diffSlotA = state.diffSlotB = state.synthEmployeeId = '';
      state.draftChecks = state.draftTestCommand = state.draftPrompt = state.synthInstruction = '';
      state.error = state.notice = '';
      state.synthSourceIds.clear();
      state.projectId = projectId;
      state.selectedArenaId = '';
      state.preview = null;
      state.diffCache.clear();
      if (state.open) void loadArenas();
    } else if (state.open) {
      const sub = rootEl?.querySelector('.arena-subtitle');
      if (sub && sub.textContent !== state.projectName) sub.textContent = state.projectName;
    }
  }) as EventListener);
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', mountArena, { once: true });
} else {
  mountArena();
}
