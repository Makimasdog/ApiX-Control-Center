import {html} from './html.js';

type FileEntry = {
  name: string;
  path: string;
  kind: 'dir' | 'file';
  ext: string;
  size?: number;
};

type FilePreview = {
  path: string;
  name: string;
  ext: string;
  size: number;
  lines: number;
  binary: boolean;
  truncated: boolean;
  content: string;
};

export type ProjectFilesController = {
  openFile(path:string, restore?:boolean): Promise<void>;
  setProject(projectId: string): void;
  setOpen(open: boolean, persist?: boolean): void;
  isOpen(): boolean;
  toggle(): void;
  refresh(): void;
  setChangeCount(count: number): void;
};

const STORAGE_KEY = 'apix.filesPanel';
const WIDE_BREAKPOINT = 1201;

function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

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
    onFile?: (path:string)=>void;
    onCloseFile?: (path:string)=>void;
    onReturn?: ()=>void;
    onFileRestoreFailed?: (path:string, message:string)=>void;
    onPreviewScroll?: (path:string, scrollTop:number)=>void;
    getPreviewScroll?: (path:string)=>number;
  } = {},
): ProjectFilesController {
  host.innerHTML = html`
    <div class="workspace-files-bar">
      <div class="workspace-files-tabs">
        <button type="button" class="files-bar-btn is-active" data-files-tab="tree" aria-label="搜索文件树" title="搜索文件树">
          <svg class="icon" aria-hidden="true"><use href="#icon-folder"/></svg>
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
        <div class="file-tree-list" data-tree-list role="tree" aria-label="项目文件列表">
          <p class="file-tree-empty">选择项目后浏览文件</p>
        </div>
      </section>
      <section class="workspace-files-preview" data-files-preview aria-label="文件预览">
        <div class="file-preview-empty">选择要预览的文件</div>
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

  let projectId = '';
  let open = defaultOpen();
  if(options.previewHost) options.previewHost.after(previewEl);
  let showHidden = false;
  let selectedPath = '';
  let filterText = '';
  let loadGeneration = 0;
  let previewGeneration = 0;
  const expanded = new Set<string>();
  const dirCache = new Map<string, FileEntry[]>();
  let currentPreview: FilePreview | null = null;

  function syncVisibility() {
    host.hidden = !open || !projectId;
    previewToggleBtn.disabled = !selectedPath;
    if (!options.previewHost) host.classList.toggle('preview-hidden', !selectedPath);
    options.onToggleChange?.(!host.hidden);
  }

  function renderTree() {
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
        if (isDir) {
          const childRows: string[] = [];
          if (isExpanded && children) {
            const prevLen = rows.length;
            visit(children, depth + 1);
            childRows.push(...rows.splice(prevLen));
          }
          if (matchesSelf || childRows.length > 0) {
            rows.push(
              `<button type="button" class="file-tree-item is-dir ${isExpanded ? 'is-expanded' : ''}" role="treeitem" aria-expanded="${isExpanded}" data-tree-dir="${escapeAttr(entry.path)}" style="--depth:${depth}">` +
                `<span class="file-tree-chevron" aria-hidden="true">${isExpanded ? '▾' : '▸'}</span>` +
                fileGlyph(entry) +
                `<span class="file-tree-name">${escapeText(entry.name)}</span></button>`,
            );
            rows.push(...childRows);
          }
        } else if (matchesSelf) {
          rows.push(
            `<button type="button" class="file-tree-item is-file ${selectedPath === entry.path ? 'is-selected' : ''}" role="treeitem" aria-selected="${selectedPath === entry.path}" data-tree-file="${escapeAttr(entry.path)}" style="--depth:${depth}">` +
              `<span class="file-tree-chevron is-spacer" aria-hidden="true"></span>` +
              fileGlyph(entry) +
              `<span class="file-tree-name">${escapeText(entry.name)}</span></button>`,
          );
        }
      }
    };

    visit(rootEntries, 0);
    listEl.innerHTML = rows.length ? rows.join('') : `<p class="file-tree-empty">${query ? '没有匹配的文件' : '当前目录为空'}</p>`;
  }

  function renderPreview() {
    if (!currentPreview) {
      previewEl.innerHTML = '<div class="file-preview-empty">选择要预览的文件</div>';
      return;
    }
    const preview = currentPreview;
    const meta = preview.binary
      ? `${formatSize(preview.size)} · 二进制文件`
      : `${preview.lines} 行 · ${formatSize(preview.size)}${preview.truncated ? ' · 仅预览前 200 KB' : ''}`;
    const body = preview.binary
      ? '<div class="file-preview-empty">二进制文件暂不支持文本预览</div>'
      : `<div class="file-preview-code-wrap"><pre class="file-preview-code">${preview.content
          .split(/\r?\n/)
          .map(
            (line, index) =>
              `<span class="file-preview-line"><span class="file-preview-lineno" aria-hidden="true">${index + 1}</span><span class="file-preview-text">${escapeText(line)}</span></span>`,
          )
          .join('')}</pre></div>`;

    previewEl.innerHTML =
      html`<header class="file-preview-head"><div class="file-preview-meta"><strong class="file-preview-path" title="${preview.path}">${preview.path}</strong><small>${meta}</small></div><div class="file-preview-actions">` +
      (preview.binary ? '' : '<button type="button" class="file-tree-tool" data-preview-copy aria-label="复制文件内容" title="复制文件内容">复制</button>') +
      '<button type="button" class="file-tree-tool" data-preview-close aria-label="关闭文件预览" title="关闭文件预览"><svg class="icon" aria-hidden="true"><use href="#icon-close"/></svg></button></div></header>' +
      body;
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

  async function openFile(relPath: string, restore = false) {
    if (!projectId) return;
    selectedPath = relPath;
    currentPreview = null;
    if (!restore) options.onFile?.(relPath);
    if (!restore && window.innerWidth < WIDE_BREAKPOINT) open = false;
    syncVisibility();
    renderTree();
    const id = projectId;
    const gen = ++previewGeneration;
    previewEl.innerHTML = '<div class="file-preview-empty">正在读取文件…</div>';
    try {
      const response = await fetch(`/api/projects/${encodeURIComponent(id)}/files/content?path=${encodeURIComponent(relPath)}`);
      const data = await response.json();
      if (!response.ok) throw new Error(data.error ?? '读取文件失败');
      if (id !== projectId || gen !== previewGeneration) return;
      currentPreview = data as FilePreview;
      if (restore) options.onFile?.(relPath);
      renderPreview();
      const savedTop = options.getPreviewScroll?.(relPath) ?? 0;
      if (savedTop > 0) {
        const scroller = previewEl.querySelector<HTMLElement>('.file-preview-code-wrap');
        if (scroller) scroller.scrollTop = Math.min(savedTop, Math.max(0, scroller.scrollHeight - scroller.clientHeight));
      }
    } catch (error) {
      if (id !== projectId || gen !== previewGeneration) return;
      currentPreview = null;
      const msg = error instanceof Error ? error.message : String(error);
      if (restore) {
        selectedPath = '';
        renderTree();
        renderPreview();
        syncVisibility();
        options.onFileRestoreFailed?.(relPath, msg);
        return;
      }
      previewEl.innerHTML = html`<div class="file-preview-empty">${msg}</div>`;
    }
  }

  function refresh() {
    if (!projectId) return;
    loadGeneration++;
    dirCache.clear();
    void fetchDir('');
    for (const dir of expanded) void fetchDir(dir);
  }

  host.addEventListener('click', event => {
    const target = event.target as Element;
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
  previewEl.addEventListener('click', event => {
    const target = event.target as Element;
    if (target.closest('[data-preview-close]')) {
      const closedPath = selectedPath;
      previewGeneration++;
      selectedPath = '';
      currentPreview = null;
      renderTree();
      renderPreview();
      syncVisibility();
      options.onCloseFile?.(closedPath);
      return;
    }
    const copyBtn = target.closest<HTMLButtonElement>('[data-preview-copy]');
    if (copyBtn && currentPreview && !currentPreview.binary) {
      void navigator.clipboard?.writeText(currentPreview.content).then(() => {
        copyBtn.textContent = '已复制';
        setTimeout(() => {
          copyBtn.textContent = '复制';
        }, 1200);
      });
    }
  });

  previewEl.addEventListener('scroll', event => {
    const target = event.target;
    if (selectedPath && target instanceof HTMLElement && target.classList.contains('file-preview-code-wrap')) {
      options.onPreviewScroll?.(selectedPath, target.scrollTop);
    }
  }, {capture: true, passive: true});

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
    setProject(nextProjectId: string) {
      if (nextProjectId === projectId) return;
      projectId = nextProjectId;
      previewGeneration++;
      loadGeneration++;
      filterText = searchInput.value = '';
      searchWrap.hidden = true;
      filterBtn.setAttribute('aria-expanded','false');
      expanded.clear();
      dirCache.clear();
      selectedPath = '';
      currentPreview = null;
      renderTree();
      renderPreview();
      syncVisibility();
      if (open && projectId) refresh();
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
      if (open && projectId && !dirCache.has('')) refresh();
    },
    isOpen() {
      return open;
    },
    toggle() {
      controller.setOpen(!open, true);
    },
    refresh,
    setChangeCount(count: number) {
      badgeEl.hidden = count <= 0;
      badgeEl.textContent = count > 99 ? '99+' : String(count);
    },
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
