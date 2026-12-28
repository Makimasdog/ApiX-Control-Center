/**
 * web/checkpoints.ts - 主对话检查点面板（时间线、任意两点差异、单文件/整轮预览与确认恢复、分支开新会话）
 *
 * 所有样式仅消费外观系统令牌（web/styles/checkpoints.css），适配全部 13 套主题与 390px 窄屏。
 */
import {html} from './html.js';

export type CheckpointPhase = 'before' | 'after' | 'manual';

export type CheckpointSubTab = 'timeline' | 'diff' | 'tasks';

type TaskVersion = ReturnType<typeof import('../src/assistant/task-restore.js').taskVersions>[number];

export interface CheckpointSkipped {
  path: string;
  reason: string;
  size?: number;
}

export interface CheckpointSummary {
  id: string;
  sessionId: string;
  projectId: string;
  turnId: string;
  phase: CheckpointPhase;
  label: string;
  createdAt: string;
  messageEventId: number | null;
  throughEventId: number;
  summary: string;
  gitHead: string | null;
  fileCount: number;
  totalBytes: number;
  skippedCount: number;
  skipped: CheckpointSkipped[];
  warnings: string[];
  truncated: boolean;
  restoreFromId?: string;
  forkedFrom?: {sessionId: string; checkpointId: string};
  changedFromPrevious: number;
}

export interface CheckpointListResponse {
  sessionId: string;
  projectId: string;
  currentHead: string | null;
  checkpoints: CheckpointSummary[];
  taskVersions: TaskVersion[];
}

export interface CheckpointDiffFile {
  path: string;
  kind: 'added' | 'modified' | 'deleted';
  beforeSha256: string | null;
  afterSha256: string | null;
  beforeSize: number | null;
  afterSize: number | null;
  addedLines: number;
  removedLines: number;
  diff: string | null;
  diffTruncated: boolean;
  diffUnavailableReason: string | null;
}

export interface CheckpointDiffResponse {
  from: {id: string; label: string; phase: string; createdAt: string};
  to: {id: string; label: string; phase: string; createdAt: string};
  summary: {added: number; modified: number; deleted: number; unchanged: number; skipped: number};
  files: CheckpointDiffFile[];
}

export interface RestorePreviewFile {
  path: string;
  action: 'restore' | 'delete' | 'keep' | 'skip';
  status: string;
  reason: string;
  protected: boolean;
  currentSha256: string | null;
  targetSha256: string | null;
  baselineSha256: string | null;
  diff: string | null;
  diffTruncated: boolean;
}

export interface RestorePreviewResponse {
  sessionId: string;
  projectId: string;
  checkpointId: string;
  label: string;
  phase: CheckpointPhase;
  turnId: string;
  baselineCheckpointId: string | null;
  scope: 'single_file' | 'full_checkpoint' | 'task';
  file: string | null;
  files: RestorePreviewFile[];
  restorableCount: number;
  conflictCount: number;
  unchangedCount: number;
  skippedCount: number;
  canRestore: boolean;
  permissionMode: string;
  permissionWarning: string | null;
}

interface MountOptions {
  onOpenChange(open: boolean): void;
  onForked(sessionId: string): void;
  onRestored(): void;
  onError(error: unknown): void;
}

const SKIP_LABELS: Record<string, string> = {
  sensitive_file: '敏感文件已隔离',
  oversized_file: '超过 1 MiB 上限',
  total_size_limit: '超过 20 MiB 总量上限',
  file_count_limit: '超过 500 文件上限',
  symlink: '符号链接已跳过',
  unreadable: '无法读取',
};

const PHASE_LABELS: Record<string, string> = {
  before: '轮前',
  after: '轮后',
  manual: '手动',
};

const STATUS_LABELS: Record<string, string> = {
  clean: '可还原',
  unchanged: '无变化',
  conflict: '已保护冲突',
  untracked_added: '保留新文件',
  sensitive: '敏感跳过',
  oversized: '超限跳过',
  missing_blob: '缺少快照',
};

const DIFF_REASON_LABELS: Record<string, string> = {
  binary_file: '二进制文件暂不展示文本差异',
  missing_blob: '缺少历史快照内容',
  overview_limit: '列表模式仅展示前 30 个文件差异，请点击查看单文件',
};

function formatTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  return date.toLocaleTimeString('zh-CN', {hour12: false, hour: '2-digit', minute: '2-digit', second: '2-digit'});
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

/** 切换检查点子视图时关闭上一个子视图打开的恢复预览，避免旧预览卡片混排进差异页。 */
export function previewAfterTabSwitch<T>(current: CheckpointSubTab, next: CheckpointSubTab, preview: T | null): T | null {
  return current === next ? preview : null;
}

function diffMarkup(diffText: string): string {
  const lines = diffText.split('\n');
  return lines.map(line => {
    const cls = line.startsWith('@@') ? 'cp-diff-hunk'
      : line.startsWith('+') ? 'cp-diff-add'
        : line.startsWith('-') ? 'cp-diff-del'
          : 'cp-diff-ctx';
    return html`<span class="cp-diff-line ${cls}">${line || ' '}</span>`;
  }).join('');
}

async function apiJson<T>(url: string, body?: unknown): Promise<T> {
  const res = await fetch(url, body === undefined ? {method: 'GET'} : {
    method: 'POST',
    headers: {'Content-Type': 'application/json'},
    body: JSON.stringify(body),
  });
  const text = await res.text();
  let data: Record<string, unknown> = {};
  try { data = text ? JSON.parse(text) as Record<string, unknown> : {}; } catch { /* ignore */ }
  if (!res.ok) {
    throw new Error(typeof data.error === 'string' ? data.error : typeof data.message === 'string' ? data.message : `请求失败 (${res.status})`);
  }
  return data as T;
}

export function mountCheckpointsPanel(container: HTMLElement, options: MountOptions) {
  let open = false;
  let projectId = '';
  let sessionId = '';
  let sessionTitle = '';
  let lastEventKey = '';
  let loading = false;
  let currentHead: string | null = null;
  let checkpoints: CheckpointSummary[] = [];
  let versions: TaskVersion[] = [];
  let filters = {task:'', executor:'', path:''};
  let fromId = '';
  let toId = 'workspace';
  let diffResult: CheckpointDiffResponse | null = null;
  let activeDiffFile = '';
  let previewResult: RestorePreviewResponse | null = null;
  let forceConflicts = false;
  let forkTargetId = '';
  let forkTitle = '';
  let forkRestoreFiles = false;
  let statusMessage = '';
  let statusTone: 'neutral' | 'ok' | 'warn' | 'err' = 'neutral';
  let subTab: CheckpointSubTab = 'timeline';
  let requestSeq = 0;

  container.innerHTML = html`
    <header class="workspace-files-bar cp-header">
      <h2>检查点</h2>
      <div class="cp-header-actions">
        <button type="button" class="files-bar-btn" id="cp-manual" title="立即保存手动检查点" aria-label="手动快照">＋</button>
        <button type="button" class="files-bar-btn" id="cp-refresh" title="刷新检查点" aria-label="刷新检查点">↻</button>
        <button type="button" class="files-bar-btn" id="cp-close" title="收起检查点面板" aria-label="收起检查点面板">×</button>
      </div>
    </header>
    <div class="cp-subtabs" role="tablist" aria-label="检查点视图">
      <button type="button" class="cp-subtab is-active" role="tab" data-cp-tab="timeline" aria-selected="true">时间线</button>
      <button type="button" class="cp-subtab" role="tab" data-cp-tab="diff" aria-selected="false">差异对比</button>
      <button type="button" class="cp-subtab" role="tab" data-cp-tab="tasks" aria-selected="false">任务恢复</button>
      <span class="cp-head-chip mono" id="cp-git-head" hidden></span>
    </div>
    <p class="cp-status" id="cp-status" role="status" hidden></p>
    <div class="cp-body" id="cp-body"></div>
  `;

  const body = container.querySelector<HTMLElement>('#cp-body')!;
  const statusEl = container.querySelector<HTMLElement>('#cp-status')!;
  const headEl = container.querySelector<HTMLElement>('#cp-git-head')!;
  const manualBtn = container.querySelector<HTMLButtonElement>('#cp-manual')!;
  const refreshBtn = container.querySelector<HTMLButtonElement>('#cp-refresh')!;
  const closeBtn = container.querySelector<HTMLButtonElement>('#cp-close')!;
  const tabButtons = [...container.querySelectorAll<HTMLButtonElement>('[data-cp-tab]')];

  function setStatus(message: string, tone: 'neutral' | 'ok' | 'warn' | 'err' = 'neutral') {
    statusMessage = message;
    statusTone = tone;
    statusEl.hidden = !message;
    statusEl.textContent = message;
    statusEl.dataset.tone = tone;
  }

  function syncTabs() {
    for (const btn of tabButtons) {
      const active = btn.dataset.cpTab === subTab;
      btn.classList.toggle('is-active', active);
      btn.setAttribute('aria-selected', String(active));
    }
  }

  /** 切换子视图：上一个子视图打开的恢复预览随之关闭，同一子视图内保持不变。 */
  function applySubTab(next: CheckpointSubTab) {
    previewResult = previewAfterTabSwitch(subTab, next, previewResult);
    if (next !== subTab) forceConflicts = false;
    subTab = next;
  }

  function renderDiffOptions(selected: string, includeWorkspace: boolean): string {
    const items = [...checkpoints].reverse().map(cp => {
      const phase = PHASE_LABELS[cp.phase] ?? cp.phase;
      const text = `${phase} · ${cp.label} (${formatTime(cp.createdAt)})`;
      return `<option value="${html`${cp.id}`}"${selected === cp.id ? ' selected' : ''}>${html`${text}`}</option>`;
    });
    if (includeWorkspace) {
      items.unshift(`<option value="workspace"${selected === 'workspace' ? ' selected' : ''}>当前工作区</option>`);
    }
    return items.join('');
  }

  function renderPreviewSection(): string {
    if (!previewResult) return '';
    const p = previewResult;
    const rowsMarkup = p.files.length
      ? p.files.map(file => {
          const badge = STATUS_LABELS[file.status] ?? file.status;
          const diffBlock = file.diff ? `<pre class="cp-diff-pre">${diffMarkup(file.diff)}</pre>` : '';
          return html`<div class="cp-preview-file" data-status="${file.status}"><div class="cp-preview-file-head"><code class="cp-path">${file.path}</code><span class="cp-badge" data-status="${file.status}">${badge}</span></div><p class="cp-reason">${file.reason}</p>` + diffBlock + `</div>`;
        }).join('')
      : html`<p class="cp-muted">当前工作区与目标检查点一致，没有需要恢复的文件。</p>`;

    const canConfirm = !loading && (p.scope === 'task' ? p.canRestore : !p.permissionWarning && (p.restorableCount > 0 || (forceConflicts && p.conflictCount > 0)));
    const permWarn = p.permissionWarning ? html`<p class="cp-alert" data-tone="err">${p.permissionWarning}</p>` : '';
    const conflictCheck = p.scope !== 'task' && p.conflictCount > 0
      ? `<p id="cp-force-warning" class="cp-alert" data-tone="warn">强制覆盖可能改写已验收任务的工作区文件，导致当前内容与已冻结交付不一致。请先核对上方冲突文件。</p>
        <label class="cp-check"><input type="checkbox" aria-describedby="cp-force-warning" data-cp-force-conflicts${forceConflicts ? ' checked' : ''}>我确认覆盖受保护的冲突文件/人工新增文件（恢复前会自动创建备份）</label>`
      : '';
    return html`<section class="cp-card cp-preview-card" aria-label="恢复预览与确认"><div class="cp-card-head"><strong>${p.scope === 'single_file' ? '单文件恢复预览' : '恢复预览'}</strong><button type="button" class="text-action" data-cp-action="cancel-preview">取消</button></div><p class="cp-meta">目标：${p.scope === 'task' ? '任务基线' : PHASE_LABELS[p.phase] ?? p.phase} · ${p.label}${p.file ? ` · ${p.file}` : ''}</p><p class="cp-meta">可还原 ${p.restorableCount} · 受保护冲突 ${p.conflictCount} · 跳过 ${p.skippedCount}</p>`
      + permWarn
      + `<div class="cp-preview-list">` + rowsMarkup + `</div>`
      + conflictCheck
      + `<div class="cp-card-actions"><button type="button" class="outline-button" data-cp-action="cancel-preview">取消</button><button type="button" class="primary-button" data-cp-action="confirm-restore"${canConfirm ? '' : ' disabled'}>确认恢复</button></div></section>`;
  }

  function renderForkSection(): string {
    if (!forkTargetId) return '';
    const cp = checkpoints.find(c => c.id === forkTargetId);
    if (!cp) return '';
    return html`<section class="cp-card cp-fork-card" aria-label="从检查点开新会话"><div class="cp-card-head"><strong>从检查点开新会话</strong><button type="button" class="text-action" data-cp-action="cancel-fork">取消</button></div><p class="cp-meta">起点：${PHASE_LABELS[cp.phase] ?? cp.phase} · ${cp.label}（${formatTime(cp.createdAt)}）</p><label class="cp-field">新会话标题<input type="text" data-cp-fork-title maxlength="80" value="${forkTitle}" placeholder="输入新会话标题"></label>`
      + `<label class="cp-check"><input type="checkbox" data-cp-fork-restore${forkRestoreFiles ? ' checked' : ''}>同时恢复工作区文件到该检查点（默认不改动当前工作区）</label>`
      + `<div class="cp-card-actions"><button type="button" class="outline-button" data-cp-action="cancel-fork">取消</button><button type="button" class="primary-button" data-cp-action="confirm-fork">创建新会话</button></div></section>`;
  }

  function renderTasks() {
    const warning = html`<p class="cp-alert" data-tone="warn">仅恢复本会话所选文件到任务开始前。已发消息、网络请求、部署、数据库写入和费用等外部副作用无法撤销。多人编辑会一起还原，归属不明的外部改动已保护。</p>`;
    if (previewResult) return warning + renderPreviewSection();
    const controls = html`<div class="cp-card"><label class="cp-field">任务名称或 ID<input id="cp-task" value="${filters.task}"></label><label class="cp-field">执行者（主助手或 Bot ID）<input id="cp-executor" value="${filters.executor}"></label><label class="cp-field">文件路径<input id="cp-path" value="${filters.path}"></label><button type="button" class="cp-btn" data-cp-action="filter-tasks">筛选</button></div>`;
    const matches = (value:string, query:string) => value.toLowerCase().includes(query.toLowerCase());
    const cards = versions.map(v=>{
      if (!matches(v.description+' '+v.taskId,filters.task)) return '';
      const files = v.files.filter(f=>matches(f.path,filters.path) && f.executors.some(e=>matches(e,filters.executor)));
      if (!files.length) return '';
      const rows = files.map(f=>{
        const action = f.kind==='added'?'将删除':f.kind==='deleted'?'将重建':'将还原';
        const checkbox = f.attributed ? html`<input type="checkbox" value="${f.path}">` : '<input type="checkbox" disabled>';
        return '<label class="cp-check">' + checkbox + html`<span>${f.path} · ${f.attributed?action:'仅查看'} · ${f.executors.join('、')}</span></label>`;
      }).join('');
      return html`<section class="cp-card"><strong>${v.description} · v${v.version}</strong><p class="cp-meta">${v.taskId} · ${formatTime(v.createdAt)}</p>` + rows + html`<button type="button" class="cp-btn" data-id="${v.id}" data-cp-action="task-preview">预览所选文件</button></section>`;
    }).join('');
    return warning + controls + (cards || '<p class="cp-muted">没有匹配的交付变更。可在时间线比较快照或开新会话。</p>');
  }

  function renderTimeline(): string {
    if (!sessionId) return html`<p class="cp-muted">选择一个主对话后查看逐轮检查点。</p>`;
    if (loading && !checkpoints.length) return html`<p class="cp-muted">正在读取检查点…</p>`;
    if (!checkpoints.length) {
      return html`
        <div class="cp-empty">
          <p class="cp-muted">当前会话还没有检查点。</p>
          <p class="cp-muted">发送主对话消息后会自动生成轮前/轮后快照，也可点击右上角「＋」立即保存手动快照。</p>
        </div>
      `;
    }

    const items = [...checkpoints].reverse().map(cp => {
      const phase = PHASE_LABELS[cp.phase] ?? cp.phase;
      const isFrom = fromId === cp.id;
      const isTo = toId === cp.id;
      const summaryLine = cp.summary ? html`<p class="cp-item-summary">${cp.summary}</p>` : '';
      const changedChip = cp.changedFromPrevious ? html`<span>变化 ${cp.changedFromPrevious}</span>` : '';
      const headChip = cp.gitHead ? html`<span>HEAD ${cp.gitHead}</span>` : '';
      const warnLine = cp.warnings.length ? html`<p class="cp-alert" data-tone="warn">${cp.warnings.join('；')}</p>` : '';
      const skippedList = cp.skipped.slice(0, 20).map(item => html`<li><code>${item.path}</code> · ${SKIP_LABELS[item.reason] ?? item.reason}${item.size ? ` (${formatBytes(item.size)})` : ''}</li>`).join('');
      const skippedMore = cp.skipped.length > 20 ? html`<li>其余 ${cp.skipped.length - 20} 项已省略</li>` : '';
      const skippedDetail = cp.skipped.length
        ? `<details class="cp-skipped"><summary>` + html`已跳过 ${cp.skipped.length} 项（敏感/超限保护）` + `</summary><ul>` + skippedList + skippedMore + `</ul></details>`
        : '';
      return html`<article class="cp-item" data-phase="${cp.phase}" data-cp-id="${cp.id}"><div class="cp-item-top"><span class="cp-phase" data-phase="${cp.phase}">${phase}</span><strong class="cp-item-title">${cp.label}</strong><time class="cp-time mono">${formatTime(cp.createdAt)}</time></div>`
        + summaryLine
        + html`<div class="cp-item-meta mono"><span>${cp.fileCount} 文件</span><span>${formatBytes(cp.totalBytes)}</span>`
        + changedChip
        + headChip
        + `</div>`
        + warnLine
        + skippedDetail
        + html`<div class="cp-item-actions"><button type="button" class="cp-btn ${isFrom ? 'is-selected' : ''}" data-cp-action="set-from" data-id="${cp.id}">${isFrom ? '起点 A ✓' : '设为 A'}</button><button type="button" class="cp-btn ${isTo ? 'is-selected' : ''}" data-cp-action="set-to" data-id="${cp.id}">${isTo ? '终点 B ✓' : '设为 B'}</button><button type="button" class="cp-btn" data-cp-action="preview" data-id="${cp.id}">预览恢复</button><button type="button" class="cp-btn" data-cp-action="fork" data-id="${cp.id}">开新会话</button></div></article>`;
    });

    return renderPreviewSection() + renderForkSection() + `<div class="cp-list">` + items.join('') + `</div>`;
  }

  function renderDiffView(): string {
    if (!sessionId) return html`<p class="cp-muted">选择一个主对话后比较检查点差异。</p>`;
    if (!checkpoints.length) return html`<p class="cp-muted">当前会话还没有可比较的检查点。</p>`;

    const controls = `<div class="cp-diff-controls"><label class="cp-field">起点 A<select id="cp-diff-from">`
      + renderDiffOptions(fromId, true)
      + `</select></label><label class="cp-field">终点 B<select id="cp-diff-to">`
      + renderDiffOptions(toId, true)
      + `</select></label><div class="cp-diff-btns"><button type="button" class="cp-btn" data-cp-action="swap-diff">交换</button><button type="button" class="primary-button" data-cp-action="run-diff">比较差异</button></div></div>`;

    let resultHtml = html`<p class="cp-muted">选择任意两个检查点（或与当前工作区对比），点击「比较差异」。</p>`;
    if (diffResult) {
      const d = diffResult;
      const fileList = d.files.length
        ? d.files.map(file => {
            const expanded = !activeDiffFile || activeDiffFile === file.path;
            const diffContent = expanded
              ? (file.diff
                  ? `<pre class="cp-diff-pre">` + diffMarkup(file.diff) + `</pre>`
                  : html`<p class="cp-muted">${DIFF_REASON_LABELS[file.diffUnavailableReason ?? ''] ?? '无文本差异'}</p>`)
              : '';
            const restoreTarget = d.from.id !== 'workspace' ? d.from.id : d.to.id !== 'workspace' ? d.to.id : '';
            const restoreBtn = restoreTarget
              ? html`<button type="button" class="cp-btn" data-cp-action="preview-file" data-id="${restoreTarget}" data-file="${file.path}">单文件恢复</button>`
              : '';
            const truncatedNote = file.diffTruncated ? html`<p class="cp-muted">差异已截断。</p>` : '';
            return html`<div class="cp-diff-file" data-kind="${file.kind}"><div class="cp-diff-file-head"><button type="button" class="cp-diff-file-toggle" data-cp-action="toggle-diff-file" data-file="${file.path}"><span class="cp-kind" data-kind="${file.kind}">${file.kind === 'added' ? '+' : file.kind === 'deleted' ? '-' : '~'}</span><code class="cp-path">${file.path}</code><span class="cp-stat mono">+${file.addedLines} / -${file.removedLines}</span></button>`
              + restoreBtn
              + `</div>`
              + truncatedNote
              + diffContent
              + `</div>`;
          }).join('')
        : html`<p class="cp-muted">两点之间没有文件差异。</p>`;

      resultHtml = html`<div class="cp-diff-summary mono"><span>新增 ${d.summary.added}</span><span>修改 ${d.summary.modified}</span><span>删除 ${d.summary.deleted}</span><span>未变 ${d.summary.unchanged}</span></div><div class="cp-diff-files">` + fileList + `</div>`;
    }

    return controls + renderPreviewSection() + resultHtml;
  }

  function render() {
    syncTabs();
    manualBtn.disabled = !sessionId || loading;
    refreshBtn.disabled = !sessionId || loading;
    if (currentHead) {
      headEl.hidden = false;
      headEl.textContent = currentHead;
      headEl.title = `当前 HEAD（只读）：${currentHead}`;
    } else {
      headEl.hidden = true;
    }
    body.innerHTML = subTab === 'tasks' ? renderTasks() : subTab === 'timeline' ? renderTimeline() : renderDiffView();
  }

  async function loadTimeline(force = false) {
    if (!sessionId) {
      checkpoints = [];
      currentHead = null;
      diffResult = null;
      previewResult = null;
      forkTargetId = '';
      render();
      return;
    }
    if (!open && !force) return;
    const seq = ++requestSeq;
    const targetSession = sessionId;
    const targetProject = projectId;
    loading = true;
    render();
    try {
      const qs = targetProject ? `?projectId=${encodeURIComponent(targetProject)}` : '';
      const data = await apiJson<CheckpointListResponse>(`/api/assistant/sessions/${encodeURIComponent(targetSession)}/checkpoints${qs}`);
      if (seq !== requestSeq || sessionId !== targetSession) return;
      versions = data.taskVersions ?? [];
      checkpoints = data.checkpoints ?? [];
      currentHead = data.currentHead ?? null;
      if (!fromId && checkpoints.length >= 2) {
        fromId = checkpoints[checkpoints.length - 2]!.id;
        toId = checkpoints[checkpoints.length - 1]!.id;
      } else if (!fromId && checkpoints.length === 1) {
        fromId = checkpoints[0]!.id;
        toId = 'workspace';
      } else if (fromId !== 'workspace' && !checkpoints.some(c => c.id === fromId)) {
        fromId = checkpoints.at(-1)?.id ?? '';
      }
      if (toId !== 'workspace' && !checkpoints.some(c => c.id === toId)) {
        toId = 'workspace';
      }
      setStatus(statusMessage && statusTone === 'ok' ? statusMessage : '', statusTone === 'ok' ? 'ok' : 'neutral');
    } catch (error) {
      if (seq !== requestSeq || sessionId !== targetSession) return;
      setStatus(error instanceof Error ? error.message : String(error), 'err');
      options.onError(error);
    } finally {
      if (seq === requestSeq) {
        loading = false;
        render();
      }
    }
  }

  async function runDiff(file?: string) {
    if (!sessionId || !fromId || !toId) return;
    const seq = ++requestSeq;
    loading = true;
    render();
    try {
      const params = new URLSearchParams({from: fromId, to: toId});
      if (projectId) params.set('projectId', projectId);
      if (file) params.set('file', file);
      const data = await apiJson<CheckpointDiffResponse>(`/api/assistant/sessions/${encodeURIComponent(sessionId)}/checkpoints/diff?${params}`);
      if (seq !== requestSeq) return;
      diffResult = data;
      activeDiffFile = file ?? '';
      applySubTab('diff');
      setStatus('', 'neutral');
    } catch (error) {
      if (seq !== requestSeq) return;
      setStatus(error instanceof Error ? error.message : String(error), 'err');
      options.onError(error);
    } finally {
      if (seq === requestSeq) {
        loading = false;
        render();
      }
    }
  }

  async function openPreview(checkpointId: string, file?: string, paths?:string[]) {
    if (!sessionId || loading) return;
    const seq = ++requestSeq;
    const tab = subTab;
    loading = true;
    forceConflicts = false;
    forkTargetId = '';
    render();
    try {
      const data = await apiJson<RestorePreviewResponse>(
        `/api/assistant/sessions/${encodeURIComponent(sessionId)}/checkpoints/${encodeURIComponent(checkpointId)}/preview`,
        {projectId, ...(paths ? {paths} : {}), ...(file ? {file} : {})},
      );
      if (seq !== requestSeq || tab !== subTab || data.sessionId !== sessionId || data.projectId !== projectId) return;
      previewResult = data;
      body.scrollTop = 0;
      setStatus('', 'neutral');
    } catch (error) {
      setStatus(error instanceof Error ? error.message : String(error), 'err');
      options.onError(error);
    } finally {
      loading = false;
      render();
    }
  }

  async function confirmRestore() {
    if (!sessionId || !previewResult || loading || previewResult.sessionId !== sessionId || previewResult.projectId !== projectId) return;
    const expectedCurrent: Record<string, string | null> = {};
    for (const f of previewResult.files) expectedCurrent[f.path] = f.currentSha256;
    const forcePaths = forceConflicts
      ? previewResult.files.filter(f => f.status === 'conflict' || f.status === 'untracked_added').map(f => f.path)
      : [];
    loading = true;
    render();
    try {
      const result = await apiJson<{backupCheckpointId: string | null; restored: string[]; deleted: string[]; skipped: {path: string; reason: string}[]}>(
        `/api/assistant/sessions/${encodeURIComponent(sessionId)}/checkpoints/${encodeURIComponent(previewResult.checkpointId)}/restore`,
        {
          confirm: true,
          projectId,
          expectedCurrent,
          ...(previewResult.scope==='task' ? {paths:previewResult.files.map(f=>f.path)} : {}),
          ...(previewResult.file ? {file: previewResult.file} : {}),
          ...(forcePaths.length ? {forcePaths} : {}),
        },
      );
      const count = result.restored.length + result.deleted.length;
      const summary = `已恢复 ${count} 项${result.skipped.length ? `，跳过保护 ${result.skipped.length} 项` : ''}${result.backupCheckpointId ? `（已自动备份：${result.backupCheckpointId}）` : ''}。`;
      previewResult = null;
      forceConflicts = false;
      setStatus(summary, result.skipped.length ? 'warn' : 'ok');
      options.onRestored();
      await loadTimeline(true);
    } catch (error) {
      setStatus(error instanceof Error ? error.message : String(error), 'err');
      options.onError(error);
      loading = false;
      render();
    }
  }

  async function confirmFork() {
    if (!sessionId || !forkTargetId) return;
    loading = true;
    render();
    try {
      const result = await apiJson<{session: {id: string; title: string}; copiedEvents: number; restoredFiles: boolean}>(
        `/api/assistant/sessions/${encodeURIComponent(sessionId)}/checkpoints/${encodeURIComponent(forkTargetId)}/fork`,
        {
          projectId,
          title: forkTitle.trim() || undefined,
          restoreFiles: forkRestoreFiles,
          ...(forkRestoreFiles ? {confirm: true} : {}),
        },
      );
      forkTargetId = '';
      forkRestoreFiles = false;
      setStatus(`已创建分支会话「${result.session.title}」（复制 ${result.copiedEvents} 条记录）。`, 'ok');
      options.onForked(result.session.id);
    } catch (error) {
      setStatus(error instanceof Error ? error.message : String(error), 'err');
      options.onError(error);
    } finally {
      loading = false;
      render();
    }
  }

  manualBtn.addEventListener('click', () => {
    if (!sessionId || loading) return;
    loading = true;
    render();
    void apiJson<CheckpointSummary>(`/api/assistant/sessions/${encodeURIComponent(sessionId)}/checkpoints`, {
      projectId,
      label: '手动检查点',
    }).then(() => {
      setStatus('已保存手动检查点。', 'ok');
      return loadTimeline(true);
    }).catch(error => {
      setStatus(error instanceof Error ? error.message : String(error), 'err');
      options.onError(error);
      loading = false;
      render();
    });
  });

  refreshBtn.addEventListener('click', () => {
    setStatus('', 'neutral');
    void loadTimeline(true);
  });

  closeBtn.addEventListener('click', () => setOpen(false));

  for (const btn of tabButtons) {
    btn.addEventListener('click', () => {
      const next: CheckpointSubTab = btn.dataset.cpTab === 'tasks' ? 'tasks' : btn.dataset.cpTab === 'diff' ? 'diff' : 'timeline';
      applySubTab(next);
      if (next === 'diff' && !diffResult && fromId && toId) {
        void runDiff();
      } else {
        render();
      }
    });
  }

  body.addEventListener('change', event => {
    const target = event.target as HTMLElement;
    if (target.id === 'cp-diff-from') fromId = (target as HTMLSelectElement).value;
    else if (target.id === 'cp-diff-to') toId = (target as HTMLSelectElement).value;
    else if (target.matches('[data-cp-force-conflicts]')) {
      forceConflicts = (target as HTMLInputElement).checked;
      render();
    } else if (target.matches('[data-cp-fork-restore]')) {
      forkRestoreFiles = (target as HTMLInputElement).checked;
    }
  });

  body.addEventListener('input', event => {
    const target = event.target as HTMLElement;
    if (target.matches('[data-cp-fork-title]')) {
      forkTitle = (target as HTMLInputElement).value;
    }
  });

  body.addEventListener('click', event => {
    const btn = (event.target as Element).closest<HTMLButtonElement>('[data-cp-action]');
    if (!btn) return;
    const action = btn.dataset.cpAction;
    const id = btn.dataset.id ?? '';
    const file = btn.dataset.file;

    if (action === 'filter-tasks') {
      const read = (key:string)=>body.querySelector<HTMLInputElement>('#cp-'+key)!.value.trim();
      filters = {task:read('task'),executor:read('executor'),path:read('path')};
      render();
    } else if (action === 'task-preview') {
      const paths = [...btn.closest('section')!.querySelectorAll<HTMLInputElement>('input:checked')].map(el=>el.value);
      if (!paths.length || paths.length>30) return setStatus('请勾选 1 至 30 个文件','warn');
      void openPreview(id,undefined,paths);
    } else if (action === 'set-from' && id) {
      fromId = id;
      render();
    } else if (action === 'set-to' && id) {
      toId = id;
      if (fromId && toId) void runDiff();
      else render();
    } else if (action === 'swap-diff') {
      const prev = fromId;
      fromId = toId;
      toId = prev;
      if (fromId && toId) void runDiff();
      else render();
    } else if (action === 'run-diff') {
      void runDiff();
    } else if (action === 'toggle-diff-file' && file) {
      activeDiffFile = activeDiffFile === file ? '' : file;
      render();
    } else if (action === 'preview' && id) {
      void openPreview(id);
    } else if (action === 'preview-file' && id && file) {
      void openPreview(id, file);
    } else if (action === 'cancel-preview') {
      previewResult = null;
      forceConflicts = false;
      render();
    } else if (action === 'confirm-restore') {
      void confirmRestore();
    } else if (action === 'fork' && id) {
      previewResult = null;
      forkTargetId = id;
      forkTitle = `${sessionTitle || '新对话'} · 检查点分支`.slice(0, 80);
      forkRestoreFiles = false;
      render();
    } else if (action === 'cancel-fork') {
      forkTargetId = '';
      forkRestoreFiles = false;
      render();
    } else if (action === 'confirm-fork') {
      void confirmFork();
    }
  });

  function setOpen(next: boolean) {
    open = next;
    container.hidden = !next;
    options.onOpenChange(next);
    if (next) void loadTimeline(true);
  }

  function setProject(nextProjectId: string) {
    if (nextProjectId === projectId) return;
    versions = [];
    filters = {task:'',executor:'',path:''};
    projectId = nextProjectId;
    sessionId = '';
    sessionTitle = '';
    lastEventKey = '';
    checkpoints = [];
    currentHead = null;
    diffResult = null;
    previewResult = null;
    forkTargetId = '';
    fromId = '';
    toId = 'workspace';
    setStatus('', 'neutral');
    render();
  }

  function setSession(nextSessionId: string, title: string, eventKey: string, busy: boolean) {
    const changedSession = nextSessionId !== sessionId;
    sessionId = nextSessionId;
    sessionTitle = title;
    if (changedSession) {
      versions = [];
      filters = {task:'',executor:'',path:''};
      checkpoints = [];
      diffResult = null;
      previewResult = null;
      forkTargetId = '';
      fromId = '';
      toId = 'workspace';
      lastEventKey = '';
      setStatus('', 'neutral');
      if (open) void loadTimeline(true);
      else render();
      return;
    }
    if (open && !busy && eventKey !== lastEventKey) {
      lastEventKey = eventKey;
      void loadTimeline(true);
    }
  }

  render();
  return {
    setOpen,
    isOpen: () => open,
    setProject,
    setSession,
    refresh: () => loadTimeline(true),
  };
}
