import { html } from './html.js';
import { createProjectHistory } from './workspace-continuity.js';
import { mountProjectEditor, type EditorFilePayload } from './project-editor.js';

type FileEntry = {
  name: string;
  path: string;
  kind: 'dir' | 'file';
  ext: string;
  size?: number;
};

type SearchMatch = {
  line: number;
  column: number;
  endColumn: number;
  matchText: string;
  preview: string;
};

type SearchFileResult = {
  path: string;
  version: string;
  matchCount: number;
  matches: SearchMatch[];
};

export type ProjectFilesController = {
  openFile(path: string, restore?: boolean, jump?: { line?: number; column?: number; endColumn?: number }): Promise<void>;
  setProject(projectId: string, discard?: boolean): boolean;
  dirtyPaths(): string[];
  saveDirty(): Promise<boolean>;
  setOpen(open: boolean, persist?: boolean): void;
  setIde(enabled: boolean): void;
  isOpen(): boolean;
  toggle(): void;
  refresh(): void;
  refreshIfVisible(): void;
  setChangeCount(count: number): void;
  hasDirty(path?: string): boolean;
  discardFile(path: string): void;
  confirmDiscard(path: string): boolean;
};

const STORAGE_KEY = 'apix.filesPanel';
const WIDE_BREAKPOINT = 1201;

function fileGlyph(entry: FileEntry): string {
  if (entry.kind === 'dir') {
    return '<svg class="file-node-icon is-folder" viewBox="0 0 24 24" aria-hidden="true"><path d="M3 7a2 2 0 0 1 2-2h5l2 2h7a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7Z"/></svg>';
  }
  const codeExts = new Set(['.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx', '.json', '.css', '.html', '.yml', '.yaml']);
  if (codeExts.has(entry.ext)) {
    return '<span class="file-node-glyph is-code" aria-hidden="true">{}</span>';
  }
  if (entry.ext === '.md' || entry.ext === '.txt') {
    return '<svg class="file-node-icon is-doc" viewBox="0 0 24 24" aria-hidden="true"><path d="M6 2h8l5 5v13a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2Z"/><path d="M14 2v5h5M8 13h8M8 17h5"/></svg>';
  }
  return '<svg class="file-node-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M6 2h8l5 5v13a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2Z"/><path d="M14 2v5h5"/></svg>';
}

function defaultOpen(): boolean {
  try {
    const saved = localStorage.getItem(STORAGE_KEY);
    if (saved === 'open') return window.innerWidth >= WIDE_BREAKPOINT;
    if (saved === 'closed') return false;
  } catch {
    /* ignore storage errors */
  }
  return window.innerWidth >= WIDE_BREAKPOINT;
}

export function mountProjectFiles(
  host: HTMLElement,
  options: {
    onToggleChange?: (open: boolean) => void;
    onOpenInspector?: () => void;
    previewHost?: HTMLElement;
    onFile?: (path: string) => void;
    onCloseFile?: (path: string) => void;
    onReturn?: () => void;
    onFileRestoreFailed?: (path: string, message: string) => void;
    onPreviewScroll?: (path: string, scrollTop: number) => void;
    getPreviewScroll?: (path: string) => number;
    onDirtyChange?: (path: string, dirty: boolean) => void;
    prepareReference?: (project: string, kind: 'file' | 'directory', path: string) => () => void;
    onInsertDraft?: (snippet: string, actionLabel: string) => void;
    onSaved?: (projectId: string, path: string) => void;
    onStatus?: (message: string) => void;
    onFileRenamed?: (oldPath: string, newPath: string) => void;
  } = {},
): ProjectFilesController {
  host.innerHTML = html`
    <div class="workspace-files-bar">
      <div class="workspace-files-tabs">
        <button type="button" class="files-bar-btn is-active" data-files-tab="tree" aria-label="搜索文件树" title="搜索文件树">
          <svg class="icon" aria-hidden="true"><use href="#icon-folder"/></svg>
        </button>
        <button type="button" class="files-bar-btn" data-project-search-toggle aria-label="项目搜索与替换" title="项目搜索与替换" aria-expanded="false">
          <svg class="icon" aria-hidden="true"><use href="#icon-search"/></svg>
        </button>
        <button type="button" class="files-bar-btn" data-files-open-inspector aria-label="打开工作详情与会话改动" title="工作详情与会话改动">
          <svg class="icon" aria-hidden="true"><use href="#icon-file"/></svg>
          <span class="files-change-badge" data-files-change-badge hidden>0</span>
        </button>
      </div>
      <div class="workspace-files-window-actions">
        <button type="button" class="files-bar-btn" data-files-toggle-preview aria-label="切换文件与对话" title="切换文件与对话">
          <svg class="icon" aria-hidden="true"><use href="#icon-layers"/></svg>
        </button>
        <button type="button" class="files-bar-btn" data-files-close aria-label="收起文件工作区" title="收起文件工作区">
          <svg class="icon" aria-hidden="true"><use href="#icon-close"/></svg>
        </button>
      </div>
    </div>
    <div class="workspace-files-body">
      <section class="workspace-files-tree" aria-label="项目文件树">
        <header class="file-tree-head">
          <span class="file-tree-title">文件树</span>
          <div class="file-tree-actions">
            <button type="button" class="file-tree-tool" data-tree-new-file aria-label="新建文件" title="新建文件">
              <svg class="icon" aria-hidden="true"><use href="#icon-file"/></svg>新建文件
            </button>
            <button type="button" class="file-tree-tool" data-tree-new-dir aria-label="新建文件夹" title="新建文件夹">
              <svg class="icon" aria-hidden="true"><use href="#icon-folder"/></svg>新建文件夹
            </button>
            <button type="button" class="file-tree-tool" data-tree-filter-toggle aria-label="筛选文件" title="筛选文件" aria-expanded="false">
              <svg class="icon" aria-hidden="true"><use href="#icon-search"/></svg>
            </button>
            <button type="button" class="file-tree-tool" data-tree-collapse aria-label="折叠全部目录" title="折叠全部目录">
              <svg class="icon" aria-hidden="true"><use href="#icon-chevron"/></svg>
            </button>
            <button type="button" class="file-tree-tool" data-tree-hidden aria-label="显示隐藏文件" title="显示或隐藏点文件" aria-pressed="false">
              <svg class="icon" aria-hidden="true"><use href="#icon-dots"/></svg>
            </button>
            <button type="button" class="file-tree-tool" data-tree-refresh aria-label="刷新文件树" title="刷新文件树">
              <svg class="icon" aria-hidden="true"><use href="#icon-clock"/></svg>
            </button>
          </div>
        </header>
        <div class="file-tree-search" data-tree-search-wrap hidden>
          <input type="search" class="file-tree-search-input" data-tree-filter placeholder="过滤文件名…" aria-label="过滤文件树中的文件" autocomplete="off">
        </div>
        <div class="project-search-panel" data-project-search-panel hidden>
          <input type="search" class="project-search-input" data-ps-query placeholder="在项目中搜索…" aria-label="项目搜索关键词" autocomplete="off">
          <input type="text" class="project-search-input" data-ps-replace placeholder="替换为（先预览再确认）" aria-label="替换内容" autocomplete="off">
          <div class="project-search-flags">
            <label><input type="checkbox" data-ps-case>区分大小写</label>
            <label><input type="checkbox" data-ps-word>全词</label>
            <label><input type="checkbox" data-ps-regex>正则</label>
          </div>
          <div class="project-search-buttons">
            <button type="button" class="editor-sel-btn" data-ps-run>搜索预览</button>
            <button type="button" class="editor-sel-btn is-danger" data-ps-apply disabled>确认替换</button>
          </div>
          <p class="project-search-status" data-ps-status role="status"></p>
          <div class="project-search-results" data-ps-results></div>
        </div>
        <div class="file-tree-list" data-tree-list role="tree" aria-label="项目文件列表">
          <p class="file-tree-empty">选择项目后浏览文件</p>
        </div>
      </section>
      <section class="workspace-files-preview" data-files-preview aria-label="文件编辑器">
        <div class="file-preview-empty">选择要打开的文件</div>
      </section>
    </div>
  `;

  const listEl = host.querySelector<HTMLElement>('[data-tree-list]')!;
  const previewEl = host.querySelector<HTMLElement>('[data-files-preview]')!;
  const searchWrap = host.querySelector<HTMLElement>('[data-tree-search-wrap]')!;
  const searchInput = host.querySelector<HTMLInputElement>('[data-tree-filter]')!;
  const filterBtn = host.querySelector<HTMLButtonElement>('[data-tree-filter-toggle]')!;
  const hiddenBtn = host.querySelector<HTMLButtonElement>('[data-tree-hidden]')!;
  const previewToggleBtn = host.querySelector<HTMLButtonElement>('[data-files-toggle-preview]')!;
  const badgeEl = host.querySelector<HTMLElement>('[data-files-change-badge]')!;
  const psToggleBtn = host.querySelector<HTMLButtonElement>('[data-project-search-toggle]')!;
  const psPanel = host.querySelector<HTMLElement>('[data-project-search-panel]')!;
  const psQuery = host.querySelector<HTMLInputElement>('[data-ps-query]')!;
  const psReplace = host.querySelector<HTMLInputElement>('[data-ps-replace]')!;
  const psCase = host.querySelector<HTMLInputElement>('[data-ps-case]')!;
  const psWord = host.querySelector<HTMLInputElement>('[data-ps-word]')!;
  const psRegex = host.querySelector<HTMLInputElement>('[data-ps-regex]')!;
  const psApplyBtn = host.querySelector<HTMLButtonElement>('[data-ps-apply]')!;
  const psStatus = host.querySelector<HTMLElement>('[data-ps-status]')!;
  const psResults = host.querySelector<HTMLElement>('[data-ps-results]')!;

  let projectId = '';
  let open = defaultOpen();
  if (options.previewHost) options.previewHost.after(previewEl);
  let showHidden = false;
  let selectedPath = '';
  let filterText = '';
  let loadGeneration = 0;
  let previewGeneration = 0;
  const switchFolders = createProjectHistory<string>(32);
  let expanded = new Set<string>();
  const dirCache = new Map<string, FileEntry[]>();
  let lastSearchResults: SearchFileResult[] = [];
  let lastSearchParams: { query: string; isRegex: boolean; caseSensitive: boolean; wholeWord: boolean } | null = null;

  const editor = mountProjectEditor(previewEl, {
    onClose: () => {
      if (selectedPath && !confirmDiscard(selectedPath)) return;
      const closedPath = selectedPath;
      if (projectId && closedPath) editor.discardBuffer(projectId, closedPath);
      previewGeneration++;
      selectedPath = '';
      renderTree();
      syncVisibility();
      options.onCloseFile?.(closedPath);
    },
    onDirtyChange: (path, dirty) => {
      options.onDirtyChange?.(path, dirty);
      renderTree();
    },
    onSaved: (path, _version, id) => {
      if (id !== projectId) return;
      refresh();
      options.onSaved?.(id, path);
    },
    onInsertDraft: (snippet, label) => {
      options.onInsertDraft?.(snippet, label);
    },
    onStatus: message => {
      options.onStatus?.(message);
    },
  });

  function notify(message: string) {
    options.onStatus?.(message);
  }

  function confirmDiscard(path: string): boolean {
    if (!editor.hasDirty(path)) return true;
    return window.confirm(`「${path}」有未保存的更改，确定放弃这些更改吗？`);
  }

  let ide = false;
  function syncVisibility() {
    host.hidden = !ide && (!open || !projectId);
    previewToggleBtn.disabled = !selectedPath;
    if (!options.previewHost) host.classList.toggle('preview-hidden', !selectedPath);
    options.onToggleChange?.(open && !!projectId);
  }

  function renderTree() {
    menu.hidePopover();
    if (!projectId) {
      listEl.innerHTML = '<p class="file-tree-empty">选择项目后浏览文件</p>';
      return;
    }
    const rootEntries = dirCache.get('');
    if (!rootEntries) {
      listEl.innerHTML = '<p class="file-tree-empty">正在读取目录…</p>';
      return;
    }
    const query = filterText.trim().toLowerCase();
    const rows: string[] = [];

    const visit = (entries: FileEntry[], depth: number) => {
      for (const entry of entries) {
        const isDir = entry.kind === 'dir';
        const isExpanded = isDir && expanded.has(entry.path);
        const children = isDir ? dirCache.get(entry.path) : undefined;
        const matchesSelf = !query || entry.name.toLowerCase().includes(query) || entry.path.toLowerCase().includes(query);
        const dirtyDot = !isDir && editor.hasDirty(entry.path) ? '<span class="workspace-tab-dirty" title="未保存">●</span>' : '';
        const actionBtns = `<button type="button" class="file-tree-more" aria-haspopup="menu" title="更多操作" aria-label="更多操作 ${escapeAttr(entry.name)}"><svg class="icon" aria-hidden="true"><use href="#icon-dots"/></svg></button>`;

        if (isDir) {
          const childRows: string[] = [];
          if (isExpanded && children) {
            const prevLen = rows.length;
            visit(children, depth + 1);
            childRows.push(...rows.splice(prevLen));
          }
          if (matchesSelf || childRows.length > 0) {
            rows.push(
              `<div class="file-tree-row">` +
                `<button type="button" class="file-tree-item is-dir ${isExpanded ? 'is-expanded' : ''}" role="treeitem" aria-expanded="${isExpanded}" data-tree-dir="${escapeAttr(entry.path)}" style="--depth:${depth}">` +
                `<span class="file-tree-chevron" aria-hidden="true">${isExpanded ? '▾' : '▸'}</span>` +
                fileGlyph(entry) +
                `<span class="file-tree-name">${escapeText(entry.name)}</span></button>` +
                actionBtns +
                `</div>`,
            );
            rows.push(...childRows);
          }
        } else if (matchesSelf) {
          rows.push(
            `<div class="file-tree-row">` +
              `<button type="button" class="file-tree-item is-file ${selectedPath === entry.path ? 'is-selected' : ''}" role="treeitem" aria-selected="${selectedPath === entry.path}" data-tree-file="${escapeAttr(entry.path)}" style="--depth:${depth}">` +
              `<span class="file-tree-chevron is-spacer" aria-hidden="true"></span>` +
              fileGlyph(entry) +
              `<span class="file-tree-name">${escapeText(entry.name)}</span>${dirtyDot}</button>` +
              actionBtns +
              `</div>`,
          );
        }
      }
    };

    visit(rootEntries, 0);
    listEl.innerHTML = rows.length ? rows.join('') : `<p class="file-tree-empty">${query ? '没有匹配的文件' : '当前目录为空'}</p>`;
  }

  async function fetchDir(relPath: string) {
    if (!projectId) return;
    const id = projectId;
    const gen = loadGeneration;
    try {
      const response = await fetch(
        `/api/projects/${encodeURIComponent(id)}/files/tree?path=${encodeURIComponent(relPath)}&showHidden=${showHidden ? '1' : '0'}`,
      );
      const data = await response.json();
      if (!response.ok) throw new Error(data.error ?? '读取目录失败');
      if (id !== projectId || gen !== loadGeneration) return;
      dirCache.set(relPath, Array.isArray(data.entries) ? data.entries : []);
      renderTree();
    } catch (error) {
      if (id !== projectId || gen !== loadGeneration) return;
      if (relPath === '') {
        listEl.innerHTML = html`<p class="file-tree-empty">${error instanceof Error ? error.message : String(error)}</p>`;
      }
    }
  }

  async function openFile(
    relPath: string,
    restore = false,
    jump?: { line?: number; column?: number; endColumn?: number },
  ) {
    if (!projectId) return;
    selectedPath = relPath;
    if (!restore) options.onFile?.(relPath);
    if (!ide && !restore && window.innerWidth < WIDE_BREAKPOINT) open = false;
    syncVisibility();
    renderTree();
    const id = projectId;
    const gen = ++previewGeneration;
    try {
      const response = await fetch(`/api/projects/${encodeURIComponent(id)}/files/content?path=${encodeURIComponent(relPath)}`);
      const data = await response.json();
      if (!response.ok) throw new Error(data.error ?? '读取文件失败');
      if (id !== projectId || gen !== previewGeneration) return;
      if (restore) options.onFile?.(relPath);
      await editor.openFile(id, data as EditorFilePayload, jump);
    } catch (error) {
      if (id !== projectId || gen !== previewGeneration) return;
      const msg = error instanceof Error ? error.message : String(error);
      if (restore) {
        selectedPath = '';
        renderTree();
        syncVisibility();
        options.onFileRestoreFailed?.(relPath, msg);
        return;
      }
      notify(msg);
    }
  }

  function refresh() {
    if (!projectId) return;
    loadGeneration++;
    // 刷新时保留已缓存目录：先清空会让整棵树闪成「正在读取目录…」，
    // 也让助手的每次落盘都变成一次闪烁。已展开目录与选中文件都保留，新结果到达后逐个替换。
    for (const dir of [...dirCache.keys()]) if (dir !== '' && !expanded.has(dir)) dirCache.delete(dir);
    void fetchDir('');
    for (const dir of expanded) void fetchDir(dir);
  }

  async function postJson(endpoint: string, body: unknown) {
    const res = await fetch(`/api/projects/${encodeURIComponent(projectId)}${endpoint}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error ?? '操作失败');
    return data;
  }

  async function createEntry(kind: 'file' | 'dir') {
    if (!projectId) return;
    const label = kind === 'dir' ? '新建文件夹路径（相对于项目根目录）' : '新建文件路径（相对于项目根目录）';
    const relPath = window.prompt(label, kind === 'dir' ? 'src/new-folder' : 'src/new-file.ts')?.trim();
    if (!relPath) return;
    try {
      const result = await postJson('/files/create', { kind, path: relPath });
      refresh();
      notify(`已创建${kind === 'dir' ? '文件夹' : '文件'}：${result.path}`);
      if (kind === 'file') await openFile(result.path);
    } catch (err) {
      notify(err instanceof Error ? err.message : String(err));
    }
  }

  async function renameEntry(relPath: string) {
    if (!projectId) return;
    const currentName = relPath.split('/').pop() ?? relPath;
    const nextName = window.prompt(`重命名「${relPath}」`, currentName)?.trim();
    if (!nextName || nextName === currentName) return;
    try {
      const result = await postJson('/files/rename', { path: relPath, newName: nextName });
      editor.handleRenamed(projectId, relPath, result.path);
      if (selectedPath === relPath) selectedPath = result.path;
      options.onFileRenamed?.(relPath, result.path);
      refresh();
      notify(`已重命名为：${result.path}`);
    } catch (err) {
      notify(err instanceof Error ? err.message : String(err));
    }
  }

  async function moveEntry(relPath: string) {
    if (!projectId) return;
    const toDir = window.prompt(`将「${relPath}」移动到目标目录（留空表示根目录）`, '');
    if (toDir === null) return;
    try {
      const result = await postJson('/files/move', { fromPath: relPath, toDir: toDir.trim() });
      if (result.moved) {
        editor.handleRenamed(projectId, relPath, result.path);
        if (selectedPath === relPath) selectedPath = result.path;
        options.onFileRenamed?.(relPath, result.path);
        refresh();
        notify(`已移动到：${result.path}`);
      }
    } catch (err) {
      notify(err instanceof Error ? err.message : String(err));
    }
  }

  async function runProjectSearch() {
    if (!projectId) return;
    const query = psQuery.value;
    if (!query.trim()) {
      psStatus.textContent = '请输入搜索关键词';
      return;
    }
    const params = {
      query,
      isRegex: psRegex.checked,
      caseSensitive: psCase.checked,
      wholeWord: psWord.checked,
    };
    psStatus.textContent = '正在搜索…';
    psApplyBtn.disabled = true;
    try {
      const data = await postJson('/files/search', params);
      lastSearchParams = params;
      lastSearchResults = Array.isArray(data.files) ? data.files : [];
      const skippedText = data.skippedSensitive > 0 ? `（已跳过 ${data.skippedSensitive} 个敏感文件）` : '';
      const truncText = data.truncated ? '（已达结果上限）' : '';
      psStatus.textContent = `${lastSearchResults.length} 个文件 · ${data.totalMatches} 处匹配${truncText}${skippedText}`;
      psApplyBtn.disabled = lastSearchResults.length === 0;
      psResults.innerHTML = lastSearchResults.length
        ? lastSearchResults
            .map(
              file =>
                `<div class="project-search-file"><span title="${escapeAttr(file.path)}">${escapeText(file.path)}</span><span>${file.matchCount}</span></div>` +
                file.matches
                  .slice(0, 10)
                  .map(
                    hit =>
                      `<button type="button" class="project-search-hit" data-ps-jump-path="${escapeAttr(file.path)}" data-ps-jump-line="${hit.line}" data-ps-jump-col="${hit.column}" data-ps-jump-end="${hit.endColumn}">L${hit.line}: ${escapeText(hit.preview.trim())}</button>`,
                  )
                  .join(''),
            )
            .join('')
        : '<p class="file-tree-empty">未找到匹配内容</p>';
    } catch (err) {
      psStatus.textContent = err instanceof Error ? err.message : String(err);
      lastSearchResults = [];
      lastSearchParams = null;
    }
  }

  async function applyProjectReplace() {
    if (!projectId || !lastSearchParams || lastSearchResults.length === 0) return;
    const replacement = psReplace.value;
    const totalMatches = lastSearchResults.reduce((acc, f) => acc + f.matchCount, 0);
    if (!window.confirm(`确认在 ${lastSearchResults.length} 个文件中将「${lastSearchParams.query}」替换为「${replacement}」（约 ${totalMatches} 处）吗？`)) {
      return;
    }
    try {
      const data = await postJson('/files/replace', {
        ...lastSearchParams,
        replacement,
        files: lastSearchResults.map(f => ({ path: f.path, expectedVersion: f.version })),
      });
      const conflictCount = Array.isArray(data.conflicts) ? data.conflicts.length : 0;
      const summary = `已替换 ${data.replacedFiles?.length ?? 0} 个文件共 ${data.totalReplacements ?? 0} 处` +
        (conflictCount > 0 ? `；${conflictCount} 个文件因冲突跳过` : '');
      psStatus.textContent = summary;
      notify(summary);
      if (selectedPath && data.replacedFiles?.some((f: { path: string }) => f.path === selectedPath)) {
        void openFile(selectedPath, true);
      }
      refresh();
      await runProjectSearch();
    } catch (err) {
      psStatus.textContent = err instanceof Error ? err.message : String(err);
    }
  }

  const menu = document.createElement('div');
  menu.popover = 'auto';
  menu.className = 'file-tree-menu';
  menu.setAttribute('role', 'menu');
  host.append(menu);

  function showMenu(event: MouseEvent | KeyboardEvent) {
    const target = event.target as Element;
    const row = target.closest('.file-tree-row');
    const item = row?.querySelector<HTMLButtonElement>('.file-tree-item');
    if (!item || !row) return;
    event.preventDefault();
    const path = item.dataset.treeFile ?? item.dataset.treeDir!;
    const directory = item.dataset.treeDir !== undefined;
    const reference = options.prepareReference?.(projectId, directory ? 'directory' : 'file', path);
    const trigger = target.closest('button') ?? item;
    const more = row.querySelector<HTMLButtonElement>('.file-tree-more')!;
    menu.hidePopover();
    menu.replaceChildren();
    menu.setAttribute('aria-label', path);
    function action(label: string, run: () => void) {
      const button = document.createElement('button');
      button.type = 'button';
      button.setAttribute('role', 'menuitem');
      button.textContent = label;
      button.onclick = () => {
        menu.hidePopover();
        if (!row?.isConnected) return;
        trigger.focus();
        run();
      };
      menu.append(button);
    }
    if (reference) action('添加到当前对话', reference);
    action(directory ? (expanded.has(path) ? '折叠目录' : '展开目录') : '在编辑器中打开', () => item.click());
    action('复制相对路径', async () => {
      try {
        await navigator.clipboard.writeText(path);
        notify('已复制相对路径');
      } catch { notify('复制失败，请检查剪贴板权限'); }
    });
    action('重命名', () => renameEntry(path));
    action('移动', () => moveEntry(path));
    menu.onbeforetoggle = e => more.setAttribute('aria-expanded', String(e.newState === 'open'));
    menu.onkeydown = e => {
      if (e.key === 'Escape' || e.key === 'Tab') {
        menu.hidePopover();
        trigger.focus();
        e.stopPropagation();
        return;
      }
      const buttons = Array.from(menu.querySelectorAll('button'));
      const i = buttons.indexOf(document.activeElement as HTMLButtonElement);
      const keys: Record<string, number> = { ArrowDown: i + 1, ArrowUp: i - 1, Home: 0, End: buttons.length - 1 };
      const next = keys[e.key];
      if (next === undefined) return;
      e.preventDefault();
      buttons.at(next % buttons.length)?.focus();
    };
    const rect = trigger.getBoundingClientRect();
    const mouse = event instanceof MouseEvent && event.type === 'contextmenu' && (event.clientX || event.clientY);
    menu.showPopover();
    menu.style.left = `${Math.max(4, Math.min(mouse ? event.clientX : rect.left, innerWidth - menu.offsetWidth - 4))}px`;
    menu.style.top = `${Math.max(4, Math.min(mouse ? event.clientY : rect.bottom, innerHeight - menu.offsetHeight - 4))}px`;
    menu.querySelector('button')!.focus();
  }
  listEl.oncontextmenu = showMenu;
  listEl.onkeydown = event => {
    if (event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10')) showMenu(event);
  };
  listEl.onclick = event => {
    if ((event.target as Element).closest('.file-tree-more')) showMenu(event);
  };
  window.addEventListener('resize', () => menu.hidePopover());
  document.addEventListener('apix:workspace-view', () => menu.hidePopover());
  document.addEventListener('apix:thread-selected', () => menu.hidePopover());

  host.addEventListener('click', event => {
    const target = event.target as Element;
    const jumpBtn = target.closest<HTMLButtonElement>('[data-ps-jump-path]');
    if (jumpBtn) {
      void openFile(jumpBtn.dataset.psJumpPath ?? '', false, {
        line: Number(jumpBtn.dataset.psJumpLine) || 1,
        column: Number(jumpBtn.dataset.psJumpCol) || 1,
        endColumn: Number(jumpBtn.dataset.psJumpEnd) || 1,
      });
      return;
    }
    const dirBtn = target.closest<HTMLButtonElement>('[data-tree-dir]');
    if (dirBtn) {
      const dir = dirBtn.dataset.treeDir ?? '';
      if (expanded.has(dir)) {
        expanded.delete(dir);
        renderTree();
      } else {
        expanded.add(dir);
        if (!dirCache.has(dir)) void fetchDir(dir);
        renderTree();
      }
      return;
    }
    const fileBtn = target.closest<HTMLButtonElement>('[data-tree-file]');
    if (fileBtn) {
      void openFile(fileBtn.dataset.treeFile ?? '');
      return;
    }
    if (target.closest('[data-tree-new-file]')) {
      void createEntry('file');
      return;
    }
    if (target.closest('[data-tree-new-dir]')) {
      void createEntry('dir');
      return;
    }
    if (target.closest('[data-project-search-toggle]')) {
      const next = psPanel.hidden;
      psPanel.hidden = !next;
      psToggleBtn.setAttribute('aria-expanded', String(next));
      if (next) psQuery.focus();
      return;
    }
    if (target.closest('[data-ps-run]')) {
      void runProjectSearch();
      return;
    }
    if (target.closest('[data-ps-apply]')) {
      void applyProjectReplace();
      return;
    }
    if (target.closest('[data-tree-filter-toggle]')) {
      const next = searchWrap.hidden;
      searchWrap.hidden = !next;
      filterBtn.setAttribute('aria-expanded', String(next));
      if (next) searchInput.focus();
      else {
        filterText = '';
        searchInput.value = '';
        renderTree();
      }
      return;
    }
    if (target.closest('[data-tree-collapse]')) {
      expanded.clear();
      renderTree();
      return;
    }
    if (target.closest('[data-tree-hidden]')) {
      showHidden = !showHidden;
      hiddenBtn.setAttribute('aria-pressed', String(showHidden));
      refresh();
      return;
    }
    if (target.closest('[data-tree-refresh]')) {
      refresh();
      return;
    }
    if (target.closest('[data-files-tab]')) {
      if (searchWrap.hidden) filterBtn.click();
      searchInput.focus();
      return;
    }
    if (target.closest('[data-files-toggle-preview]')) {
      if (!options.previewHost) host.classList.toggle('preview-hidden');
      else if (previewEl.checkVisibility()) options.onReturn?.();
      else void openFile(selectedPath);
      return;
    }
    if (target.closest('[data-files-close]')) {
      controller.setOpen(false, true);
      return;
    }
    if (target.closest('[data-files-open-inspector]')) {
      options.onOpenInspector?.();
      return;
    }
  });

  psQuery.addEventListener('keydown', event => {
    if (event.key === 'Enter') {
      event.preventDefault();
      void runProjectSearch();
    }
  });

  searchInput.addEventListener('input', () => {
    filterText = searchInput.value;
    renderTree();
  });

  window.addEventListener('resize', () => {
    if (window.innerWidth < WIDE_BREAKPOINT && open) {
      open = false;
      syncVisibility();
    }
  });

  const controller: ProjectFilesController = {
    openFile,
    dirtyPaths: () => editor.getDirtyPaths(projectId),
    saveDirty: () => editor.saveDirty(projectId),
    setProject(nextProjectId: string, discard = false) {
      if (nextProjectId === projectId) return true;
      if (!discard && editor.hasDirty()) return false;
      if (projectId) editor.clearProject(projectId);
      expanded = new Set(switchFolders(projectId, [...expanded], nextProjectId));
      projectId = nextProjectId;
      previewGeneration++;
      loadGeneration++;
      filterText = searchInput.value = '';
      searchWrap.hidden = true;
      filterBtn.setAttribute('aria-expanded', 'false');
      psPanel.hidden = true;
      psToggleBtn.setAttribute('aria-expanded', 'false');
      psResults.innerHTML = '';
      psStatus.textContent = '';
      lastSearchResults = [];
      lastSearchParams = null;
      dirCache.clear();
      selectedPath = '';
      renderTree();
      syncVisibility();
      if ((ide || open) && projectId) refresh();
      return true;
    },
    setOpen(nextOpen: boolean, persist = false) {
      open = nextOpen;
      if (persist) {
        try {
          localStorage.setItem(STORAGE_KEY, open ? 'open' : 'closed');
        } catch {
          /* ignore */
        }
      }
      syncVisibility();
      // 切回「文件」页签时重新校验目录新鲜度：面板收起期间助手的写盘不会通知到缓存。
      if (open && projectId) refresh();
    },
    setIde(enabled) {
      ide = enabled;
      syncVisibility();
      if (ide && projectId && !dirCache.has('')) refresh();
    },
    isOpen() {
      return open;
    },
    toggle() {
      controller.setOpen(!open, true);
    },
    refresh,
    refreshIfVisible() {
      if (projectId && !host.hidden) refresh();
    },
    setChangeCount(count: number) {
      badgeEl.hidden = count <= 0;
      badgeEl.textContent = count > 99 ? '99+' : String(count);
    },
    hasDirty: path => editor.hasDirty(path),
    discardFile: path => {
      if (projectId) editor.discardBuffer(projectId, path);
    },
    confirmDiscard,
  };

  syncVisibility();
  return controller;
}

function escapeText(value: string): string {
  return value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
}

function escapeAttr(value: string): string {
  return escapeText(value).replaceAll('"', '&quot;');
}
