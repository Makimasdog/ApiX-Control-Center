import { html } from './html.js';
import { sceneStore } from './workspace-continuity.js';
import { mountFileReader, readerKindFromPath } from './file-reader.js';
import {
  languageFromPath,
  loadMonaco,
  readEditorFontOptions,
  type MonacoApi,
  type MonacoDecorationsCollection,
  type MonacoEditorInstance,
  type MonacoModel,
} from './monaco-loader.js';

export type EditorFilePayload = {
  path: string;
  name: string;
  ext: string;
  size: number;
  mtimeMs?: number;
  lines: number;
  binary: boolean;
  truncated: boolean;
  sensitive?: boolean;
  readOnly?: boolean;
  readonlyReason?: string;
  version?: string;
  eol?: string;
  content: string;
};

type GitMarkersPayload = {
  inGitRepo: boolean;
  fileStatus: string;
  added: Array<{ startLine: number; endLine: number }>;
  modified: Array<{ startLine: number; endLine: number }>;
  deleted: Array<{ line: number }>;
};

type EditorBuffer = {
  projectId: string;
  path: string;
  language: string;
  savedContent: string;
  version: string;
  dirty: boolean;
  saveState?: 'saving' | 'saved';
  readOnly: boolean;
  readonlyReason: string;
  sensitive: boolean;
  binary: boolean;
  size: number;
  mtimeMs?: number;
  model: MonacoModel | null;
  pendingContent: string;
  viewState: unknown;
  conflict: { message: string; currentVersion: string; currentContent: string } | null;
};

export type SelectionActionKind = 'explain' | 'refactor' | 'fix' | 'issues' | 'test' | 'history' | 'draft';

const SELECTION_ACTIONS: Array<{ id: SelectionActionKind; label: string; promptPrefix: string }> = [
  { id: 'explain', label: '解释', promptPrefix: '请解释以下代码的作用与关键逻辑：' },
  { id: 'refactor', label: '重构', promptPrefix: '请在不改变行为的前提下重构以下代码，说明改进点：' },
  { id: 'fix', label: '修复', promptPrefix: '请检查并修复以下代码中可能存在的问题：' },
  { id: 'issues', label: '查找问题', promptPrefix: '请审查以下代码，查找潜在 Bug、边界条件、安全与并发风险，按严重度列出问题、原因及最小修复建议：' },
  { id: 'test', label: '测试', promptPrefix: '请为以下代码编写单元测试用例：' },
  { id: 'history', label: 'Git 历史', promptPrefix: '' },
  { id: 'draft', label: '加入对话草稿', promptPrefix: '引用代码片段：' },
];

type GitHistoryCommit = {
  hash: string;
  shortHash: string;
  author: string;
  date: string;
  subject: string;
  patch: string;
  patchTruncated: boolean;
};

type GitHistoryPayload = {
  inGitRepo: boolean;
  scope?: 'selection' | 'file';
  file: string;
  range: { startLine: number; endLine: number } | null;
  commits: GitHistoryCommit[];
  truncated: boolean;
  sensitive?: boolean;
  emptyReason?: string;
};

export type ProjectEditorController = {
  openFile(projectId: string, payload: EditorFilePayload, options?: { line?: number; column?: number; endColumn?: number }): Promise<void>;
  openSplit(projectId: string, payload: EditorFilePayload): Promise<void>;
  closeSplit(): void;
  toggleSplit(): boolean;
  isSplitOpen(): boolean;
  saveActive(force?: boolean): Promise<boolean>;
  saveDirty(projectId: string): Promise<boolean>;
  hasDirty(path?: string): boolean;
  getDirtyPaths(projectId?: string): string[];
  discardBuffer(projectId: string, path: string): void;
  handleRenamed(projectId: string, oldPath: string, newPath: string): void;
  clearProject(projectId: string): void;
  getActivePath(): string;
  refreshGitMarkers(): Promise<void>;
  dispose(): void;
};

function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function bufferKey(projectId: string, path: string): string {
  return `${projectId}\0${path}`;
}

export function mountProjectEditor(
  host: HTMLElement,
  options: {
    onClose?: () => void;
    onDirtyChange?: (path: string, dirty: boolean) => void;
    onSaved?: (path: string, version: string, projectId: string) => void;
    onInsertDraft?: (snippet: string, actionLabel: string) => void;
    onStatus?: (message: string) => void;
  } = {},
): ProjectEditorController {
  host.innerHTML = html`
    <header class="file-preview-head editor-head">
      <div class="file-preview-meta">
        <div class="editor-title-row">
          <strong class="file-preview-path" data-editor-path>未打开文件</strong>
          <span class="editor-dirty-dot" data-editor-dirty hidden title="有未保存更改">●</span>
          <span class="editor-readonly-badge" data-editor-readonly hidden>只读</span>
        </div>
        <small data-editor-meta role="status"></small>
      </div>
      <div class="file-preview-actions editor-actions">
        <button type="button" class="file-tree-tool editor-action-btn" data-editor-md-toggle hidden title="切换 Markdown / SVG 预览与源码">预览</button>
        <button type="button" class="file-tree-tool editor-action-btn" data-editor-save disabled title="保存 (Ctrl+S)">保存</button>
        <button type="button" class="file-tree-tool editor-action-btn" data-editor-reload disabled title="从磁盘重新加载">重载</button>
        <button type="button" class="file-tree-tool editor-action-btn" data-editor-split aria-pressed="false" title="切换分栏编辑器">分栏</button>
        <button type="button" class="file-tree-tool editor-action-btn" data-editor-wrap aria-pressed="false" title="切换自动换行">换行</button>
        <button type="button" class="file-tree-tool editor-action-btn" data-editor-copy disabled title="复制文件内容">复制</button>
        <button type="button" class="file-tree-tool" data-preview-close aria-label="关闭文件编辑器" title="关闭文件编辑器">
          <svg class="icon" aria-hidden="true"><use href="#icon-close"/></svg>
        </button>
      </div>
    </header>
    <div class="editor-banner" data-editor-banner hidden role="status"></div>
    <div class="editor-selection-bar" data-editor-selection-bar hidden role="toolbar" aria-label="代码选区操作">
      <span class="editor-selection-label" data-editor-selection-label>已选代码</span>
      <div class="editor-selection-actions">
        <button type="button" class="editor-sel-btn" data-editor-sel-action="explain">解释</button>
        <button type="button" class="editor-sel-btn" data-editor-sel-action="refactor">重构</button>
        <button type="button" class="editor-sel-btn" data-editor-sel-action="fix">修复</button>
        <button type="button" class="editor-sel-btn" data-editor-sel-action="issues">查找问题</button>
        <button type="button" class="editor-sel-btn" data-editor-sel-action="test">测试</button>
        <button type="button" class="editor-sel-btn" data-editor-sel-action="history">Git 历史</button>
        <button type="button" class="editor-sel-btn" data-editor-sel-action="draft">加入对话草稿</button>
      </div>
    </div>
    <div class="editor-history-panel" data-editor-history-panel hidden role="region" aria-label="选区 Git 历史"></div>
    <div class="editor-panes" data-editor-panes>
      <div class="editor-pane is-primary" data-editor-primary>
        <div class="editor-monaco-host" data-monaco-primary></div>
        <div class="editor-reader-mount" data-editor-reader-mount hidden></div>
        <div class="editor-overlay" data-editor-overlay hidden></div>
      </div>
      <div class="editor-pane is-secondary" data-editor-secondary hidden>
        <div class="editor-split-head">
          <span class="editor-split-path" data-split-path>分栏预览</span>
          <button type="button" class="file-tree-tool" data-split-close aria-label="关闭分栏" title="关闭分栏">
            <svg class="icon" aria-hidden="true"><use href="#icon-close"/></svg>
          </button>
        </div>
        <div class="editor-monaco-host" data-monaco-secondary></div>
      </div>
    </div>
  `;

  const pathEl = host.querySelector<HTMLElement>('[data-editor-path]')!;
  const dirtyEl = host.querySelector<HTMLElement>('[data-editor-dirty]')!;
  const readonlyEl = host.querySelector<HTMLElement>('[data-editor-readonly]')!;
  const metaEl = host.querySelector<HTMLElement>('[data-editor-meta]')!;
  const mdToggleBtn = host.querySelector<HTMLButtonElement>('[data-editor-md-toggle]')!;
  const readerMount = host.querySelector<HTMLElement>('[data-editor-reader-mount]')!;
  const saveBtn = host.querySelector<HTMLButtonElement>('[data-editor-save]')!;
  const reloadBtn = host.querySelector<HTMLButtonElement>('[data-editor-reload]')!;
  const splitBtn = host.querySelector<HTMLButtonElement>('[data-editor-split]')!;
  const wrapBtn = host.querySelector<HTMLButtonElement>('[data-editor-wrap]')!;
  const copyBtn = host.querySelector<HTMLButtonElement>('[data-editor-copy]')!;
  const bannerEl = host.querySelector<HTMLElement>('[data-editor-banner]')!;
  const selBarEl = host.querySelector<HTMLElement>('[data-editor-selection-bar]')!;
  const selLabelEl = host.querySelector<HTMLElement>('[data-editor-selection-label]')!;
  const historyPanelEl = host.querySelector<HTMLElement>('[data-editor-history-panel]')!;
  const panesEl = host.querySelector<HTMLElement>('[data-editor-panes]')!;
  const primaryMount = host.querySelector<HTMLElement>('[data-monaco-primary]')!;
  const overlayEl = host.querySelector<HTMLElement>('[data-editor-overlay]')!;
  const secondaryPane = host.querySelector<HTMLElement>('[data-editor-secondary]')!;
  const splitPathEl = host.querySelector<HTMLElement>('[data-split-path]')!;
  const secondaryMount = host.querySelector<HTMLElement>('[data-monaco-secondary]')!;

  let monaco: MonacoApi | null = null;
  let primaryEditor: MonacoEditorInstance | null = null;
  let secondaryEditor: MonacoEditorInstance | null = null;
  let primaryDecorations: MonacoDecorationsCollection | null = null;
  let wordWrap = false;
  const reader = mountFileReader(readerMount, {
    onStatus: message => options.onStatus?.(message),
  });
  let previewOverride: 'preview' | 'source' | '' = '';
  function isTextPreviewActive(kind: ReturnType<typeof readerKindFromPath>): boolean {
    if (kind === 'markdown') return previewOverride === 'preview';
    if (kind === 'svg') return previewOverride !== 'source';
    return false;
  }
  let splitOpen = false;
  let activeKey = '';
  let secondaryKey = '';
  let disposed = false;
  let markerGen = 0;
  let historyGen = 0;

  const buffers = new Map<string, EditorBuffer>();
  const modelListeners = new Map<string, { dispose(): void }>();

  const beforeUnload = (event: BeforeUnloadEvent) => {
    if (getDirtyPaths().length > 0) {
      event.preventDefault();
      event.returnValue = '';
    }
  };
  window.addEventListener('beforeunload', beforeUnload);

  const resizeObserver = new ResizeObserver(() => {
    primaryEditor?.layout();
    if (splitOpen) secondaryEditor?.layout();
  });
  resizeObserver.observe(panesEl);

  function getActiveBuffer(): EditorBuffer | undefined {
    return activeKey ? buffers.get(activeKey) : undefined;
  }

  function updateHeader(): void {
    const buf = getActiveBuffer();
    if (!buf) {
      pathEl.textContent = '未打开文件';
      pathEl.removeAttribute('title');
      dirtyEl.hidden = true;
      readonlyEl.hidden = true;
      metaEl.textContent = '';
      saveBtn.disabled = true;
      reloadBtn.disabled = true;
      copyBtn.disabled = true;
      mdToggleBtn.hidden = true;
      bannerEl.hidden = true;
      selBarEl.hidden = true;
      historyPanelEl.hidden = true;
      return;
    }
    pathEl.textContent = buf.path;
    pathEl.title = buf.path;
    dirtyEl.hidden = !buf.dirty;
    readonlyEl.hidden = !buf.readOnly;
    const parts = [buf.language, formatSize(buf.size)];
    if (buf.saveState === 'saving') parts.push('保存中…');
    else if (buf.dirty) parts.push('未保存');
    else if (buf.saveState === 'saved') parts.push('已保存');
    if (buf.sensitive) parts.push('敏感文件已保护');
    else if (buf.binary) parts.push('二进制文件');
    const meta = parts.join(' · ');
    if (metaEl.textContent !== meta) metaEl.textContent = meta;
    saveBtn.disabled = buf.readOnly || !buf.dirty || buf.saveState === 'saving';
    reloadBtn.disabled = buf.saveState === 'saving';
    copyBtn.disabled = buf.binary || buf.sensitive;
    const kind = readerKindFromPath(buf.path);
    mdToggleBtn.hidden = Boolean(buf.sensitive || (kind !== 'markdown' && kind !== 'svg'));
    mdToggleBtn.textContent = isTextPreviewActive(kind) ? '源码' : '预览';
    mdToggleBtn.setAttribute('aria-pressed', String(isTextPreviewActive(kind)));
    renderBanner(buf);
  }

  function renderBanner(buf: EditorBuffer): void {
    if (buf.conflict) {
      bannerEl.hidden = false;
      bannerEl.className = 'editor-banner is-conflict';
      bannerEl.innerHTML =
        `<span class="editor-banner-text">${escapeText(buf.conflict.message)}</span>` +
        `<div class="editor-banner-actions">` +
        `<button type="button" class="editor-sel-btn" data-conflict-reload>重新加载磁盘版本</button>` +
        `<button type="button" class="editor-sel-btn is-danger" data-conflict-force>覆盖保存</button>` +
        `</div>`;
      return;
    }
    if (buf.readOnly && buf.readonlyReason) {
      bannerEl.hidden = false;
      bannerEl.className = 'editor-banner is-readonly';
      bannerEl.textContent = buf.readonlyReason;
      return;
    }
    bannerEl.hidden = true;
    bannerEl.textContent = '';
  }

  function formatSelectionSnippet(actionId: SelectionActionKind, editor: MonacoEditorInstance, buf: EditorBuffer): string | null {
    const sel = editor.getSelection();
    const model = editor.getModel();
    if (!sel || !model || sel.isEmpty()) return null;
    const code = model.getValueInRange(sel);
    if (!code.trim()) return null;
    const action = SELECTION_ACTIONS.find(item => item.id === actionId) ?? SELECTION_ACTIONS[4]!;
    const rangeLabel = sel.startLineNumber === sel.endLineNumber
      ? `L${sel.startLineNumber}`
      : `L${sel.startLineNumber}-L${sel.endLineNumber}`;
    return `${action.promptPrefix}\n文件：\`${buf.path}\`（${rangeLabel}）\n\`\`\`${buf.language}\n${code}\n\`\`\``;
  }

  function renderGitHistoryLoading(path: string, startLine: number, endLine: number): void {
    const rangeLabel = startLine === endLine ? `L${startLine}` : `L${startLine}-L${endLine}`;
    historyPanelEl.hidden = false;
    historyPanelEl.innerHTML =
      `<div class="editor-history-head">` +
      `<span class="editor-history-title">Git 历史 · <code>${escapeText(path)}</code>（${escapeText(rangeLabel)}）</span>` +
      `<button type="button" class="editor-sel-btn" data-editor-history-close>收起</button>` +
      `</div>` +
      `<p class="editor-history-empty">正在读取受限 Git 历史…</p>`;
  }

  function renderGitHistoryResult(data: GitHistoryPayload): void {
    const rangeLabel = data.range
      ? (data.range.startLine === data.range.endLine ? `L${data.range.startLine}` : `L${data.range.startLine}-L${data.range.endLine}`)
      : '全文件';
    const scopeText = data.scope === 'file' ? '（回退为文件历史）' : '';
    const countBadge = data.commits.length
      ? `${data.commits.length} 条${data.truncated ? '（已截断）' : ''}`
      : '0 条';
    historyPanelEl.hidden = false;
    const header =
      `<div class="editor-history-head">` +
      `<span class="editor-history-title">Git 历史 · <code>${escapeText(data.file)}</code>（${escapeText(rangeLabel)}）${escapeText(scopeText)} · ${escapeText(countBadge)}</span>` +
      `<button type="button" class="editor-sel-btn" data-editor-history-close>收起</button>` +
      `</div>`;
    if (!data.inGitRepo || data.commits.length === 0) {
      const reason = data.emptyReason || (!data.inGitRepo ? '当前项目不是 Git 仓库' : '暂无 Git 提交历史');
      historyPanelEl.innerHTML = header + `<p class="editor-history-empty" data-editor-history-empty>${escapeText(reason)}</p>`;
      return;
    }
    const items = data.commits.map(c =>
      `<details class="editor-history-item">` +
      `<summary class="editor-history-summary">` +
      `<code class="editor-history-sha">${escapeText(c.shortHash)}</code>` +
      `<span class="editor-history-subject">${escapeText(c.subject || '（无提交说明）')}</span>` +
      `<span class="editor-history-meta">${escapeText(c.author)} · ${escapeText(c.date)}</span>` +
      `</summary>` +
      (c.patch ? `<pre class="editor-history-patch">${escapeText(c.patch)}</pre>` : '') +
      `</details>`,
    ).join('');
    historyPanelEl.innerHTML = header + `<div class="editor-history-list" data-editor-history-list>${items}</div>`;
  }

  async function viewSelectionGitHistory(sourceEditor?: MonacoEditorInstance): Promise<void> {
    const editor = sourceEditor ?? primaryEditor;
    const buf = getActiveBuffer();
    if (!editor || !buf) return;
    if (buf.sensitive) {
      historyPanelEl.hidden = false;
      historyPanelEl.innerHTML =
        `<div class="editor-history-head"><span class="editor-history-title">Git 历史</span><button type="button" class="editor-sel-btn" data-editor-history-close>收起</button></div>` +
        `<p class="editor-history-empty" data-editor-history-empty>敏感文件受保护，禁止查看 Git 历史</p>`;
      return;
    }
    const sel = editor.getSelection();
    const startLine = sel ? sel.startLineNumber : 1;
    const endLine = sel ? sel.endLineNumber : startLine;
    const gen = ++historyGen;
    renderGitHistoryLoading(buf.path, startLine, endLine);
    try {
      const url = `/api/projects/${encodeURIComponent(buf.projectId)}/files/git-history?path=${encodeURIComponent(buf.path)}&startLine=${startLine}&endLine=${endLine}&limit=10`;
      const res = await fetch(url);
      const data = (await res.json()) as GitHistoryPayload & { error?: string };
      if (gen !== historyGen || bufferKey(buf.projectId, buf.path) !== activeKey) return;
      if (!res.ok) throw new Error(data.error ?? '读取 Git 历史失败');
      renderGitHistoryResult(data);
    } catch (err) {
      if (gen !== historyGen) return;
      const msg = err instanceof Error ? err.message : String(err);
      historyPanelEl.innerHTML =
        `<div class="editor-history-head"><span class="editor-history-title">Git 历史</span><button type="button" class="editor-sel-btn" data-editor-history-close>收起</button></div>` +
        `<p class="editor-history-empty" data-editor-history-empty>${escapeText(msg)}</p>`;
    }
  }

  function sendSelectionAction(actionId: SelectionActionKind, sourceEditor?: MonacoEditorInstance): void {
    if (actionId === 'history') {
      void viewSelectionGitHistory(sourceEditor);
      return;
    }
    const editor = sourceEditor ?? primaryEditor;
    const buf = getActiveBuffer();
    if (!editor || !buf || buf.sensitive) return;
    const snippet = formatSelectionSnippet(actionId, editor, buf);
    if (!snippet) return;
    const label = SELECTION_ACTIONS.find(item => item.id === actionId)?.label ?? '加入对话草稿';
    options.onInsertDraft?.(snippet, label);
    options.onStatus?.(`已将「${label}」加入对话草稿，确认后手动发送`);
  }

  function syncSelectionBar(): void {
    const buf = getActiveBuffer();
    const sel = primaryEditor?.getSelection();
    if (!buf || buf.sensitive || !sel || sel.isEmpty()) {
      selBarEl.hidden = true;
      return;
    }
    const lineCount = sel.endLineNumber - sel.startLineNumber + 1;
    selLabelEl.textContent = `已选 ${lineCount} 行`;
    selBarEl.hidden = false;
  }

  function bindEditorActions(editor: MonacoEditorInstance, api: MonacoApi): void {
    SELECTION_ACTIONS.forEach((action, index) => {
      editor.addAction({
        id: `apix.selection.${action.id}`,
        label: `ApiX：${action.label}`,
        contextMenuGroupId: 'apix',
        contextMenuOrder: index + 1,
        precondition: 'editorHasSelection',
        run(ed) {
          sendSelectionAction(action.id, ed);
        },
      });
    });
    editor.addAction({
      id: 'apix.file.save',
      label: 'ApiX：保存文件',
      keybindings: [api.KeyMod.CtrlCmd | api.KeyCode.KeyS],
      run() {
        void saveActive();
      },
    });
  }

  async function ensureMonaco(): Promise<{ api: MonacoApi; editor: MonacoEditorInstance }> {
    if (monaco && primaryEditor) return { api: monaco, editor: primaryEditor };
    const api = await loadMonaco();
    if (disposed) throw new Error('编辑器已销毁');
    monaco = api;
    const font = readEditorFontOptions();
    primaryEditor = api.editor.create(primaryMount, {
      theme: 'apix-dynamic',
      fontFamily: font.fontFamily,
      fontSize: font.fontSize,
      automaticLayout: false,
      folding: true,
      showFoldingControls: 'mouseover',
      lineNumbers: 'on',
      minimap: { enabled: window.innerWidth >= 1024 },
      wordWrap: wordWrap ? 'on' : 'off',
      scrollBeyondLastLine: false,
      renderLineHighlight: 'line',
      bracketPairColorization: { enabled: true },
      tabSize: 2,
    });
    primaryDecorations = primaryEditor.createDecorationsCollection([]);
    const editor = primaryEditor;
    const remember = () => {
      const buf = getActiveBuffer();
      const pos = editor.getPosition();
      if (pos && buf && buf.model === editor.getModel()) {
        sceneStore.saveCursor(buf.projectId, buf.path, pos.lineNumber, pos.column, editor.getScrollTop());
      }
    };
    editor.onDidChangeCursorSelection(() => { syncSelectionBar(); remember(); });
    editor.onDidScrollChange(remember);
    bindEditorActions(primaryEditor, api);
    return { api, editor: primaryEditor };
  }

  function createBufferModel(api: MonacoApi, buf: EditorBuffer): MonacoModel {
    const uri = api.Uri.parse(`apix://${encodeURIComponent(buf.projectId)}/${buf.path.split('/').map(encodeURIComponent).join('/')}`);
    const model = api.editor.createModel(buf.pendingContent, buf.language, uri);
    const key = bufferKey(buf.projectId, buf.path);
    modelListeners.get(key)?.dispose();
    const sub = model.onDidChangeContent(() => {
      const value = model.getValue();
      const nextDirty = !buf.readOnly && value !== buf.savedContent;
      if (buf.dirty !== nextDirty) {
        buf.dirty = nextDirty;
        options.onDirtyChange?.(buf.path, nextDirty);
      }
      if (key === activeKey) updateHeader();
    });
    modelListeners.set(key, sub);
    buf.model = model;
    return model;
  }

  async function refreshGitMarkers(): Promise<void> {
    const buf = getActiveBuffer();
    if (!buf || !primaryEditor || !monaco || !primaryDecorations || buf.sensitive || buf.binary) {
      primaryDecorations?.clear();
      return;
    }
    const gen = ++markerGen;
    try {
      const res = await fetch(
        `/api/projects/${encodeURIComponent(buf.projectId)}/files/git-markers?path=${encodeURIComponent(buf.path)}`,
      );
      if (!res.ok) return;
      const markers = (await res.json()) as GitMarkersPayload;
      if (gen !== markerGen || bufferKey(buf.projectId, buf.path) !== activeKey || !monaco) return;
      const RangeCtor = monaco.Range;
      const decorations: Array<{ range: unknown; options: Record<string, unknown> }> = [];
      for (const item of markers.added ?? []) {
        decorations.push({
          range: new RangeCtor(item.startLine, 1, item.endLine, 1),
          options: { isWholeLine: true, linesDecorationsClassName: 'apix-git-added' },
        });
      }
      for (const item of markers.modified ?? []) {
        decorations.push({
          range: new RangeCtor(item.startLine, 1, item.endLine, 1),
          options: { isWholeLine: true, linesDecorationsClassName: 'apix-git-modified' },
        });
      }
      for (const item of markers.deleted ?? []) {
        decorations.push({
          range: new RangeCtor(item.line, 1, item.line, 1),
          options: { isWholeLine: true, linesDecorationsClassName: 'apix-git-deleted' },
        });
      }
      primaryDecorations.set(decorations);
    } catch {
      /* ignore marker failures in offline/non-git repos */
    }
  }

  function upsertBuffer(projectId: string, payload: EditorFilePayload): EditorBuffer {
    const key = bufferKey(projectId, payload.path);
    const existing = buffers.get(key);
    const readOnly = Boolean(payload.readOnly || payload.binary || payload.sensitive || payload.truncated);
    if (existing) {
      if (!existing.dirty && existing.saveState !== 'saving') {
        if (existing.version !== payload.version) existing.saveState = undefined;
        existing.savedContent = payload.content;
        existing.pendingContent = payload.content;
        existing.version = payload.version ?? '';
        existing.size = payload.size;
        existing.mtimeMs = payload.mtimeMs;
        existing.readOnly = readOnly;
        existing.readonlyReason = payload.readonlyReason ?? '';
        existing.sensitive = Boolean(payload.sensitive);
        existing.binary = payload.binary;
        existing.conflict = null;
        if (existing.model && existing.model.getValue() !== payload.content) {
          existing.model.setValue(payload.content);
        }
      }
      return existing;
    }
    const buf: EditorBuffer = {
      projectId,
      path: payload.path,
      language: languageFromPath(payload.path),
      savedContent: payload.content,
      version: payload.version ?? '',
      dirty: false,
      readOnly,
      readonlyReason: payload.readonlyReason ?? '',
      sensitive: Boolean(payload.sensitive),
      binary: payload.binary,
      size: payload.size,
      mtimeMs: payload.mtimeMs,
      model: null,
      pendingContent: payload.content,
      viewState: null,
      conflict: null,
    };
    buffers.set(key, buf);
    return buf;
  }

  function hideReader() {
    reader.setTarget(null);
    readerMount.hidden = true;
  }

  async function openFile(
    projectId: string,
    payload: EditorFilePayload,
    jump?: { line?: number; column?: number; endColumn?: number },
  ): Promise<void> {
    if (activeKey && primaryEditor) {
      const prev = buffers.get(activeKey);
      if (prev) prev.viewState = primaryEditor.saveViewState();
    }
    const buf = upsertBuffer(projectId, payload);
    const nextKey = bufferKey(projectId, payload.path);
    if (nextKey !== activeKey) previewOverride = '';
    activeKey = nextKey;
    await renderPrimaryPane(jump);
  }

  async function renderPrimaryPane(jump?: { line?: number; column?: number; endColumn?: number }): Promise<void> {
    const buf = getActiveBuffer();
    if (!buf) return;
    updateHeader();

    if (buf.sensitive) {
      hideReader();
      selBarEl.hidden = true;
      primaryMount.hidden = true;
      overlayEl.hidden = false;
      overlayEl.textContent = buf.readonlyReason || '敏感文件受保护，禁止查看或编辑';
      return;
    }

    const kind = readerKindFromPath(buf.path);
    const useReader = kind === 'pdf' || kind === 'image' || isTextPreviewActive(kind);
    if (useReader) {
      primaryMount.hidden = true;
      overlayEl.hidden = true;
      overlayEl.textContent = '';
      readerMount.hidden = false;
      const liveText = buf.model?.getValue() ?? buf.pendingContent;
      reader.setTarget({
        source: { type: 'workspace', projectId: buf.projectId, path: buf.path, version: buf.version },
        cacheKey: `${buf.version}:${buf.size}:${buf.mtimeMs ?? 0}`,
        showDiff: false,
        defaultMode: 'preview',
        inlineText: kind === 'markdown' ? liveText : undefined,
        inlineSvg: kind === 'svg' ? liveText : undefined,
      });
      selBarEl.hidden = true;
      return;
    }

    hideReader();
    if (buf.binary) {
      selBarEl.hidden = true;
      primaryMount.hidden = true;
      overlayEl.hidden = false;
      overlayEl.textContent = '二进制文件不支持文本编辑，该格式暂不支持内置预览（支持 PDF、常见图片、SVG、Markdown）';
      return;
    }

    primaryMount.hidden = false;
    overlayEl.hidden = true;
    overlayEl.textContent = '';

    const { api, editor } = await ensureMonaco();
    if (bufferKey(buf.projectId, buf.path) !== activeKey) return;
    const saved = !buf.model && !jump?.line ? sceneStore.cursor(buf.projectId, buf.path) : undefined;
    const model = buf.model ?? createBufferModel(api, buf);
    editor.setModel(model);
    editor.updateOptions({ readOnly: buf.readOnly });
    if (buf.viewState) editor.restoreViewState(buf.viewState);
    if (jump?.line && jump.line > 0) {
      const col = jump.column ?? 1;
      const endCol = jump.endColumn ?? col;
      editor.setSelection({
        startLineNumber: jump.line,
        startColumn: col,
        endLineNumber: jump.line,
        endColumn: endCol,
      });
      editor.revealLineInCenter(jump.line);
    }
    editor.layout();
    if (saved) {
      const line = Math.min(saved.line, model.getLineCount());
      editor.setSelection({startLineNumber:line, endLineNumber:line, startColumn:saved.column, endColumn:saved.column});
      editor.setScrollTop(saved.top);
    }
    syncSelectionBar();
    void refreshGitMarkers();
  }

  async function ensureSecondaryEditor(): Promise<MonacoEditorInstance> {
    const { api } = await ensureMonaco();
    if (!secondaryEditor) {
      const font = readEditorFontOptions();
      secondaryEditor = api.editor.create(secondaryMount, {
        theme: 'apix-dynamic',
        fontFamily: font.fontFamily,
        fontSize: font.fontSize,
        automaticLayout: false,
        folding: true,
        showFoldingControls: 'mouseover',
        lineNumbers: 'on',
        minimap: { enabled: false },
        wordWrap: wordWrap ? 'on' : 'off',
        scrollBeyondLastLine: false,
        bracketPairColorization: { enabled: true },
        tabSize: 2,
      });
      bindEditorActions(secondaryEditor, api);
    }
    return secondaryEditor;
  }

  async function openSplit(projectId: string, payload: EditorFilePayload): Promise<void> {
    if (payload.sensitive || payload.binary) {
      options.onStatus?.(payload.readonlyReason || '该文件不支持在分栏中打开');
      return;
    }
    const buf = upsertBuffer(projectId, payload);
    secondaryKey = bufferKey(projectId, payload.path);
    splitOpen = true;
    panesEl.classList.add('is-split');
    secondaryPane.hidden = false;
    splitBtn.setAttribute('aria-pressed', 'true');
    splitPathEl.textContent = payload.path;
    splitPathEl.title = payload.path;

    const { api } = await ensureMonaco();
    const editor = await ensureSecondaryEditor();
    const model = buf.model ?? createBufferModel(api, buf);
    editor.setModel(model);
    editor.updateOptions({ readOnly: buf.readOnly });
    primaryEditor?.layout();
    editor.layout();
  }

  function closeSplit(): void {
    splitOpen = false;
    secondaryKey = '';
    panesEl.classList.remove('is-split');
    secondaryPane.hidden = true;
    splitBtn.setAttribute('aria-pressed', 'false');
    primaryEditor?.layout();
  }

  function toggleSplit(): boolean {
    if (splitOpen) {
      closeSplit();
      return false;
    }
    const buf = getActiveBuffer();
    if (!buf || buf.sensitive || buf.binary) return false;
    void openSplit(buf.projectId, {
      path: buf.path,
      name: buf.path.split('/').pop() ?? buf.path,
      ext: '',
      size: buf.size,
      lines: buf.model?.getLineCount() ?? 0,
      binary: buf.binary,
      truncated: false,
      sensitive: buf.sensitive,
      readOnly: buf.readOnly,
      readonlyReason: buf.readonlyReason,
      version: buf.version,
      content: buf.model?.getValue() ?? buf.pendingContent,
    });
    return true;
  }

  function saveActive(force = false): Promise<boolean> {
    return saveBuffer(getActiveBuffer(), force);
  }

  async function saveDirty(projectId: string): Promise<boolean> {
    const pending = [...buffers.values()].filter(buf => buf.projectId === projectId && buf.dirty);
    if (pending.some(buf => buf.readOnly || buf.sensitive || buf.binary || !buf.model || buf.conflict)) return false;
    for (const buf of pending) {
      if (buf.dirty && !await saveBuffer(buf, false)) return false;
    }
    return !hasDirty();
  }

  async function saveBuffer(buf: EditorBuffer | undefined, force: boolean): Promise<boolean> {
    if (!buf || buf.readOnly || buf.sensitive || buf.binary || !buf.model) return false;
    if (buf.saveState === 'saving') return false;
    const key = bufferKey(buf.projectId, buf.path);
    const content = buf.model.getValue();
    buf.saveState = 'saving';
    updateHeader();
    try {
      const res = await fetch(`/api/projects/${encodeURIComponent(buf.projectId)}/files/save`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          path: buf.path,
          content,
          expectedVersion: buf.version,
          force,
        }),
      });
      const data = await res.json();
      if (buffers.get(key) !== buf) return false;
      if (res.status === 409 && data.code === 'VERSION_CONFLICT') {
        buf.conflict = {
          message: data.error ?? '文件已在磁盘上被修改',
          currentVersion: data.details?.currentVersion ?? '',
          currentContent: data.details?.currentContent ?? '',
        };
        updateHeader();
        return false;
      }
      if (!res.ok) throw new Error(data.error ?? '保存失败');
      buf.savedContent = content;
      buf.version = data.version;
      buf.size = data.size ?? content.length;
      buf.dirty = buf.model.getValue() !== content;
      buf.conflict = null;
      options.onDirtyChange?.(buf.path, buf.dirty);
      buf.saveState = 'saved';
      options.onSaved?.(buf.path, data.version, buf.projectId);
      options.onStatus?.(buf.dirty ? `已保存：${buf.path}，后续修改尚未保存` : `已保存：${buf.path}`);
      void refreshGitMarkers();
      return true;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      options.onStatus?.(`保存失败：${message}`);
      return false;
    } finally {
      if (buf.saveState === 'saving') buf.saveState = undefined;
      if (getActiveBuffer() === buf) updateHeader();
    }
  }

  async function reloadActive(): Promise<void> {
    const buf = getActiveBuffer();
    if (!buf || buf.saveState === 'saving') return;
    if (buf.dirty && !window.confirm(`「${buf.path}」有未保存的更改，确定重新加载并放弃本地草稿吗？`)) {
      return;
    }
    const version = buf.version;
    const content = buf.model?.getValue();
    try {
      const res = await fetch(
        `/api/projects/${encodeURIComponent(buf.projectId)}/files/content?path=${encodeURIComponent(buf.path)}`,
      );
      const data = (await res.json()) as EditorFilePayload & { error?: string };
      const active = getActiveBuffer();
      if (active !== buf || active.saveState === 'saving' || buf.version !== version || buf.model?.getValue() !== content) return;
      if (!res.ok) throw new Error(data.error ?? '重新加载失败');
      buf.saveState = undefined;
      buf.savedContent = data.content;
      buf.pendingContent = data.content;
      buf.version = data.version ?? '';
      buf.size = data.size;
      buf.dirty = false;
      buf.conflict = null;
      if (buf.model) buf.model.setValue(data.content);
      options.onDirtyChange?.(buf.path, false);
      if (!buf.sensitive && (buf.binary || isTextPreviewActive(readerKindFromPath(buf.path)))) {
        await openFile(buf.projectId, data);
      } else {
        updateHeader();
      }
      void refreshGitMarkers();
      options.onStatus?.(`已重新加载：${buf.path}`);
    } catch (err) {
      options.onStatus?.(`重新加载失败：${err instanceof Error ? err.message : String(err)}`);
    }
  }

  function hasDirty(path?: string): boolean {
    if (path) {
      for (const buf of buffers.values()) {
        if (buf.path === path && buf.dirty) return true;
      }
      return false;
    }
    for (const buf of buffers.values()) {
      if (buf.dirty) return true;
    }
    return false;
  }

  function getDirtyPaths(projectId?: string): string[] {
    const paths: string[] = [];
    for (const buf of buffers.values()) {
      if (!buf.dirty) continue;
      if (projectId && buf.projectId !== projectId) continue;
      paths.push(buf.path);
    }
    return paths;
  }

  function discardBuffer(projectId: string, path: string): void {
    const key = bufferKey(projectId, path);
    const buf = buffers.get(key);
    if (!buf) return;
    modelListeners.get(key)?.dispose();
    modelListeners.delete(key);
    if (primaryEditor?.getModel() === buf.model) primaryEditor?.setModel(null);
    if (secondaryEditor?.getModel() === buf.model) secondaryEditor?.setModel(null);
    buf.model?.dispose();
    buffers.delete(key);
    options.onDirtyChange?.(path, false);
    if (activeKey === key) {
      activeKey = '';
      previewOverride = '';
      hideReader();
      updateHeader();
    }
    if (secondaryKey === key) closeSplit();
  }

  function handleRenamed(projectId: string, oldPath: string, newPath: string): void {
    const updates: Array<[string, EditorBuffer]> = [];
    for (const [key, buf] of buffers) {
      if (buf.projectId !== projectId) continue;
      if (buf.path === oldPath || buf.path.startsWith(`${oldPath}/`)) {
        updates.push([key, buf]);
      }
    }
    for (const [oldKey, buf] of updates) {
      const nextPath = buf.path === oldPath ? newPath : `${newPath}${buf.path.slice(oldPath.length)}`;
      buffers.delete(oldKey);
      const sub = modelListeners.get(oldKey);
      modelListeners.delete(oldKey);
      buf.path = nextPath;
      buf.language = languageFromPath(nextPath);
      const nextKey = bufferKey(projectId, nextPath);
      buffers.set(nextKey, buf);
      if (sub) modelListeners.set(nextKey, sub);
      if (activeKey === oldKey) activeKey = nextKey;
      if (secondaryKey === oldKey) {
        secondaryKey = nextKey;
        splitPathEl.textContent = nextPath;
      }
    }
    updateHeader();
  }

  function clearProject(projectId: string): void {
    for (const key of [...buffers.keys()]) {
      const buf = buffers.get(key);
      if (buf?.projectId === projectId) discardBuffer(projectId, buf.path);
    }
  }

  host.addEventListener('click', event => {
    const target = event.target as Element;
    if (target.closest('[data-preview-close]')) {
      options.onClose?.();
      return;
    }
    if (target.closest('[data-editor-save]')) {
      void saveActive();
      return;
    }
    if (target.closest('[data-editor-md-toggle]')) {
      const buf = getActiveBuffer();
      if (!buf || buf.sensitive) return;
      const nextPreview = !isTextPreviewActive(readerKindFromPath(buf.path));
      previewOverride = nextPreview ? 'preview' : 'source';
      void renderPrimaryPane();
      return;
    }
    if (target.closest('[data-editor-reload]') || target.closest('[data-conflict-reload]')) {
      void reloadActive();
      return;
    }
    if (target.closest('[data-conflict-force]')) {
      const buf = getActiveBuffer();
      if (buf && window.confirm(`确认用当前编辑器内容覆盖磁盘上的「${buf.path}」吗？`)) {
        void saveActive(true);
      }
      return;
    }
    if (target.closest('[data-editor-split]')) {
      toggleSplit();
      return;
    }
    if (target.closest('[data-split-close]')) {
      closeSplit();
      return;
    }
    if (target.closest('[data-editor-wrap]')) {
      wordWrap = !wordWrap;
      wrapBtn.setAttribute('aria-pressed', String(wordWrap));
      primaryEditor?.updateOptions({ wordWrap: wordWrap ? 'on' : 'off' });
      secondaryEditor?.updateOptions({ wordWrap: wordWrap ? 'on' : 'off' });
      return;
    }
    if (target.closest('[data-editor-copy]')) {
      const buf = getActiveBuffer();
      if (!buf || buf.sensitive || buf.binary) return;
      const text = buf.model?.getValue() ?? buf.pendingContent;
      void navigator.clipboard?.writeText(text).then(() => {
        copyBtn.textContent = '已复制';
        setTimeout(() => { copyBtn.textContent = '复制'; }, 1200);
      });
      return;
    }
    const selBtn = target.closest<HTMLButtonElement>('[data-editor-sel-action]');
    if (selBtn) {
      sendSelectionAction(selBtn.dataset.editorSelAction as SelectionActionKind);
      return;
    }
    if (target.closest('[data-editor-history-close]')) {
      historyPanelEl.hidden = true;
    }
  });

  return {
    openFile,
    openSplit,
    closeSplit,
    toggleSplit,
    isSplitOpen: () => splitOpen,
    saveActive,
    saveDirty,
    hasDirty,
    getDirtyPaths,
    discardBuffer,
    handleRenamed,
    clearProject,
    getActivePath: () => getActiveBuffer()?.path ?? '',
    refreshGitMarkers,
    dispose() {
      disposed = true;
      reader.dispose();
      window.removeEventListener('beforeunload', beforeUnload);
      resizeObserver.disconnect();
      for (const sub of modelListeners.values()) sub.dispose();
      modelListeners.clear();
      for (const buf of buffers.values()) buf.model?.dispose();
      buffers.clear();
      primaryEditor?.dispose();
      secondaryEditor?.dispose();
    },
  };
}

function escapeText(value: string): string {
  return value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
}
