/**
 * 本地轻量文件阅读器（共享前端组件）
 *
 * 参考理念：LithrXPDF 类轻量内置阅读器（按格式直接渲染真实内容，预览与文本差异分离）。
 * 说明：仓库与需求均未给出 LithrXPDF 源码或仓库地址，此处不声称复刻其代码，
 *       仅落地轻量、本地离线、开箱即读的阅读器形态。
 *
 * 能力：PDF 翻页/页码/缩放/文本选择与全文搜索、常见图片缩放与适应、SVG 安全隔离渲染、
 *       Markdown 源码/预览（原始 HTML 转义、远程图片屏蔽、外链不跳转），以及不支持二进制提示。
 * 安全：
 *   - PDF 走 pdf.js canvas + textLayer，不用 object/embed，不执行文档脚本（isEvalSupported:false）
 *   - SVG 仅以 <img> 或 data:image/svg+xml 加载，不内联进 DOM，脚本永不执行
 *   - PDF.js / Worker / CMap / marked 全部同源本地加载，零第三方远程资源
 */

export type ReaderKind = 'pdf' | 'image' | 'svg' | 'markdown';
export type ReaderScope = 'staged' | 'unstaged' | 'untracked' | 'conflict';
export type ReaderMode = 'preview' | 'source' | 'diff';

export type ReaderSource =
  | { type: 'workspace'; projectId: string; path: string; version?: string }
  | { type: 'git'; projectId: string; path: string; scope: ReaderScope };

export type FileReaderTarget = {
  source: ReaderSource;
  showDiff?: boolean;
  defaultMode?: ReaderMode;
  cacheKey?: string;
  inlineText?: string;
  inlineSvg?: string;
  renderDiff?: (container: HTMLElement) => void;
};

export type FileReaderController = {
  setTarget(target: FileReaderTarget | null): void;
  dispose(): void;
};

type PdfViewport = { width: number; height: number; scale: number };
type PdfRenderTask = { promise: Promise<void>; cancel(): void };
type PdfPage = {
  getViewport(opts: { scale: number }): PdfViewport;
  render(opts: Record<string, unknown>): PdfRenderTask;
  streamTextContent(): unknown;
  getTextContent(): Promise<{ items: Array<{ str?: string }> }>;
};
type PdfDocument = { numPages: number; getPage(n: number): Promise<PdfPage>; destroy(): Promise<void> };
type PdfLoadingTask = { promise: Promise<PdfDocument>; destroy(): Promise<void> };
type PdfJsModule = {
  GlobalWorkerOptions: { workerSrc: string };
  getDocument(opts: Record<string, unknown>): PdfLoadingTask;
  TextLayer: new (opts: {
    textContentSource: unknown;
    container: HTMLElement;
    viewport: PdfViewport;
  }) => { render(): Promise<void>; cancel?(): void };
};

type MarkdownToken = { href: string; text: string; tokens?: unknown[] };
type MarkedParserHost = { parser: { parseInline(tokens: unknown[]): string } };
type MarkedLike = {
  use(options: { renderer: Record<string, unknown> }): void;
  parse(markdown: string): string | Promise<string>;
};

const PDF_MODULE_URL = '/vendor/pdfjs/build/pdf.mjs';
const PDF_WORKER_URL = '/vendor/pdfjs/build/pdf.worker.min.mjs';
const PDF_CMAP_URL = '/vendor/pdfjs/cmaps/';
const PDF_FONT_URL = '/vendor/pdfjs/standard_fonts/';
const MARKED_MODULE_URL = '/vendor/marked/marked.esm.js';
const MIN_ZOOM = 0.1;
const MAX_ZOOM = 8;

let pdfJsPromise: Promise<PdfJsModule> | null = null;
let markedModulePromise: Promise<{ Marked: new (options?: Record<string, unknown>) => MarkedLike }> | null = null;

function loadPdfJs(): Promise<PdfJsModule> {
  if (!pdfJsPromise) {
    const specifier = PDF_MODULE_URL;
    pdfJsPromise = import(specifier).then((mod: unknown) => {
      const api = mod as PdfJsModule;
      api.GlobalWorkerOptions.workerSrc = PDF_WORKER_URL;
      return api;
    });
  }
  return pdfJsPromise;
}

function loadMarkedCtor(): Promise<{ Marked: new (options?: Record<string, unknown>) => MarkedLike }> {
  if (!markedModulePromise) {
    const specifier = MARKED_MODULE_URL;
    markedModulePromise = import(specifier) as Promise<{ Marked: new (options?: Record<string, unknown>) => MarkedLike }>;
  }
  return markedModulePromise;
}

export function readerKindFromPath(filePath: string): ReaderKind | null {
  const name = String(filePath ?? '').toLowerCase();
  const dot = name.lastIndexOf('.');
  if (dot < 0) return null;
  const ext = name.slice(dot);
  if (ext === '.pdf') return 'pdf';
  if (['.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp', '.ico', '.avif'].includes(ext)) return 'image';
  if (ext === '.svg') return 'svg';
  if (ext === '.md' || ext === '.markdown') return 'markdown';
  return null;
}

export function isReaderPreviewPath(filePath: string): boolean {
  return readerKindFromPath(filePath) !== null;
}

export function sourceBadgeLabel(source: ReaderSource): { text: string; kind: 'index' | 'worktree'; hint: string } {
  if (source.type === 'workspace') {
    return { text: '工作区文件', kind: 'worktree', hint: '读取项目工作区当前磁盘文件' };
  }
  if (source.scope === 'staged') {
    return { text: '索引暂存版', kind: 'index', hint: '内容来自 Git 索引暂存区（stage 0），不是工作区未暂存改动' };
  }
  const labels: Record<Exclude<ReaderScope, 'staged'>, string> = {
    unstaged: '工作区未暂存版',
    untracked: '未跟踪工作区文件',
    conflict: '冲突工作区文件',
  };
  return { text: labels[source.scope], kind: 'worktree', hint: '读取工作区当前文件内容（非索引暂存版）' };
}

export function readerContentUrl(source: ReaderSource): string {
  const id = encodeURIComponent(source.projectId);
  const path = encodeURIComponent(source.path);
  if (source.type === 'workspace') return `/api/projects/${id}/files/reader-content?path=${path}`;
  return `/api/projects/${id}/git/file-content?path=${path}&scope=${encodeURIComponent(source.scope)}`;
}

function escapeHtml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

class ReaderFetchError extends Error {
  code: string;
  status: number;
  constructor(message: string, code: string, status: number) {
    super(message);
    this.code = code;
    this.status = status;
  }
}

async function fetchPreviewBytes(url: string, signal: AbortSignal): Promise<Uint8Array> {
  const response = await fetch(url, { signal, credentials: 'same-origin' });
  if (!response.ok) {
    let message = `读取文件失败（HTTP ${response.status}）`;
    let code = 'HTTP_ERROR';
    try {
      const data = (await response.json()) as { error?: string; code?: string };
      if (typeof data.error === 'string' && data.error) message = data.error;
      if (typeof data.code === 'string') code = data.code;
    } catch {
      /* non-json error body */
    }
    throw new ReaderFetchError(message, code, response.status);
  }
  return new Uint8Array(await response.arrayBuffer());
}

async function fetchPreviewText(url: string, signal: AbortSignal): Promise<string> {
  const bytes = await fetchPreviewBytes(url, signal);
  return new TextDecoder('utf-8').decode(bytes);
}

function toSvgDataUrl(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let binary = '';
  for (let i = 0; i < bytes.length; i += 8192) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 8192));
  }
  return `data:image/svg+xml;base64,${btoa(binary)}`;
}

function resolveRelativeAsset(fromPath: string, assetHref: string): string | null {
  if (!assetHref || assetHref.startsWith('/') || assetHref.startsWith('\\') || /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(assetHref)) {
    return null;
  }
  const stack = fromPath.split('/').slice(0, -1);
  for (const part of assetHref.split('/')) {
    if (!part || part === '.') continue;
    if (part === '..') {
      if (!stack.length) return null;
      stack.pop();
    } else {
      stack.push(part);
    }
  }
  return stack.length ? stack.join('/') : null;
}

export function mountFileReader(
  host: HTMLElement,
  options: { onStatus?: (message: string) => void } = {},
): FileReaderController {
  const root = document.createElement('div');
  root.className = 'file-reader';
  root.dataset.fileReader = '1';
  root.innerHTML = [
    '<div class="file-reader-bar" data-reader-bar>',
    '<div class="file-reader-modes" data-reader-modes role="group" aria-label="文件阅读模式"></div>',
    '<span class="file-reader-source-badge" data-reader-source-badge></span>',
    '<div class="file-reader-controls" data-reader-controls></div>',
    '<button type="button" class="file-reader-btn file-reader-refresh" data-reader-action="refresh" title="重新读取当前文件">刷新</button>',
    '</div>',
    '<div class="file-reader-body" data-reader-body></div>',
  ].join('');
  host.append(root);

  const modesEl = root.querySelector<HTMLElement>('[data-reader-modes]')!;
  const badgeEl = root.querySelector<HTMLElement>('[data-reader-source-badge]')!;
  const controlsEl = root.querySelector<HTMLElement>('[data-reader-controls]')!;
  const bodyEl = root.querySelector<HTMLElement>('[data-reader-body]')!;

  let disposed = false;
  let target: FileReaderTarget | null = null;
  let currentKey = '';
  let currentRefreshKey = '';
  let mode: ReaderMode = 'preview';
  let generation = 0;
  let abortController: AbortController | null = null;

  let pdfModule: PdfJsModule | null = null;
  let pdfDoc: PdfDocument | null = null;
  let pdfLoadingTask: PdfLoadingTask | null = null;
  let pdfRenderTask: PdfRenderTask | null = null;
  let textLayerInstance: { cancel?(): void } | null = null;
  let pdfScale = 1;
  let pageNum = 1;
  let numPages = 0;
  let zoomMode: 'width' | 'page' | 'custom' = 'width';

  let imgNaturalW = 0;
  let imgNaturalH = 0;
  let imgScale = 1;
  let imgFitMode: 'fit' | 'actual' | 'custom' = 'fit';

  let searchQuery = '';
  let searchMatches: Array<{ page: number; ordinal: number }> = [];
  let matchCursor = -1;
  let searchSeq = 0;
  let lastPageRenderSeq = 0;
  const pageTextCache = new Map<number, string>();

  let lastFitContainerWidth = 0;
  const resizeObserver = new ResizeObserver(() => {
    if (disposed || mode !== 'preview') return;
    if (imgFitMode === 'fit' && imgNaturalW) {
      imgScale = computeImageFitScale();
      applyImageScale();
    }
    if (!pdfDoc || zoomMode === 'custom') return;
    const width = bodyEl.clientWidth;
    if (width > 0 && Math.abs(width - lastFitContainerWidth) > 4) {
      void renderPdfPage().catch(error => renderError(error));
    }
  });
  resizeObserver.observe(bodyEl);

  function destroyPdf(): void {
    try { pdfRenderTask?.cancel(); } catch { /* ignore */ }
    try { textLayerInstance?.cancel?.(); } catch { /* ignore */ }
    pdfRenderTask = null;
    textLayerInstance = null;
    const loading = pdfLoadingTask;
    const doc = pdfDoc;
    pdfLoadingTask = null;
    pdfDoc = null;
    pdfModule = null;
    pageTextCache.clear();
    if (doc) void doc.destroy().catch(() => {});
    else if (loading) void loading.destroy().catch(() => {});
  }

  function resetTransient(): void {
    generation++;
    abortController?.abort();
    abortController = new AbortController();
    destroyPdf();
    pageNum = 1;
    numPages = 0;
    pdfScale = 1;
    zoomMode = 'width';
    imgNaturalW = 0;
    imgNaturalH = 0;
    imgScale = 1;
    imgFitMode = 'fit';
    searchQuery = '';
    searchMatches = [];
    matchCursor = -1;
    searchSeq++;
    lastPageRenderSeq++;
  }

  function setTarget(next: FileReaderTarget | null): void {
    if (disposed) return;
    if (!next) {
      if (!target && !currentKey) return;
      target = null;
      currentKey = '';
      currentRefreshKey = '';
      resetTransient();
      modesEl.innerHTML = '';
      controlsEl.innerHTML = '';
      badgeEl.textContent = '';
      badgeEl.removeAttribute('data-source-kind');
      bodyEl.innerHTML = '';
      root.hidden = true;
      return;
    }
    const identity = JSON.stringify(next.source) + `|${next.showDiff ? 1 : 0}|${next.inlineText !== undefined ? 1 : 0}|${next.inlineSvg !== undefined ? 1 : 0}`;
    const sourceVersion = next.source.type === 'workspace' ? next.source.version ?? '' : '';
    const refreshKey = `${next.cacheKey ?? sourceVersion}|${next.inlineText ?? ''}|${next.inlineSvg ? next.inlineSvg.length : ''}`;
    root.hidden = false;
    if (identity !== currentKey) {
      currentKey = identity;
      target = next;
      mode = next.defaultMode ?? 'preview';
      if (mode === 'diff' && !next.showDiff) mode = 'preview';
      resetTransient();
      renderMode();
      currentRefreshKey = refreshKey;
      return;
    }
    target = next;
    if (refreshKey !== currentRefreshKey) {
      currentRefreshKey = refreshKey;
      if (mode !== 'diff') {
        const keepPage = pageNum;
        resetTransient();
        pageNum = Math.max(1, keepPage);
      } else {
        generation++;
        abortController?.abort();
        abortController = new AbortController();
      }
      renderMode();
    }
  }

  function renderMode(): void {
    const current = target;
    if (!current) return;
    const kind = readerKindFromPath(current.source.path);
    renderToolbar(kind);

    bodyEl.innerHTML = '';
    if (mode === 'diff') {
      destroyPdf();
      const diffHost = document.createElement('div');
      diffHost.className = 'file-reader-diff-host';
      diffHost.dataset.readerDiffHost = '1';
      bodyEl.append(diffHost);
      if (current.renderDiff) {
        current.renderDiff(diffHost);
      } else {
        renderNotice('暂无可显示的文本差异', '当前文件没有可展示的文本差异内容。');
      }
      return;
    }

    if (!kind) {
      destroyPdf();
      if (mode === 'preview') void loadUnknownPreview();
      else renderUnsupportedNotice();
      return;
    }
    if (kind === 'pdf') {
      if (mode !== 'preview') { renderUnsupportedNotice(); return; }
      void loadPdfPreview();
    } else if (kind === 'image' || kind === 'svg') {
      void loadImagePreview(kind);
    } else {
      if (mode === 'source') void renderMarkdownSource();
      else void renderMarkdownPreview();
    }
  }

  function renderToolbar(kind: ReaderKind | null): void {
    const current = target!;
    const badge = sourceBadgeLabel(current.source);
    badgeEl.textContent = badge.text;
    badgeEl.dataset.sourceKind = badge.kind;
    badgeEl.title = badge.hint;

    const modeButtons: Array<{ id: ReaderMode; label: string }> = [];
    if (current.showDiff || kind === 'markdown') {
      modeButtons.push({ id: 'preview', label: '预览' });
      if (kind === 'markdown') modeButtons.push({ id: 'source', label: '源码' });
      if (current.showDiff) modeButtons.push({ id: 'diff', label: '差异' });
    } else if (kind) {
      modeButtons.push({ id: 'preview', label: '文件预览' });
    }

    modesEl.innerHTML = modeButtons
      .map(item => `<button type="button" class="file-reader-btn file-reader-mode-btn${mode === item.id ? ' is-active' : ''}" data-reader-mode="${item.id}" aria-pressed="${mode === item.id}">${item.label}</button>`)
      .join('');
    modesEl.hidden = modeButtons.length <= 1;

    if (mode === 'preview' && kind === 'pdf') {
      controlsEl.hidden = false;
      controlsEl.innerHTML = [
        '<div class="file-reader-search-group">',
        '<input type="search" class="file-reader-input file-reader-search-input" data-reader-search aria-label="搜索 PDF 文本" placeholder="搜索 PDF 文本…" autocomplete="off">',
        '<span class="file-reader-search-status" data-reader-search-status>0/0</span>',
        '<button type="button" class="file-reader-btn" data-reader-action="search-prev" aria-label="上一处匹配" title="上一处匹配">↑</button>',
        '<button type="button" class="file-reader-btn" data-reader-action="search-next" aria-label="下一处匹配" title="下一处匹配">↓</button>',
        '</div>',
        '<div class="file-reader-page-group">',
        '<button type="button" class="file-reader-btn" data-reader-action="prev-page" aria-label="上一页" title="上一页">‹</button>',
        '<input type="number" class="file-reader-input file-reader-page-input" data-reader-page-input min="1" step="1" value="1" aria-label="PDF 页码">',
        '<span class="file-reader-page-total" data-reader-page-total>/ ?</span>',
        '<button type="button" class="file-reader-btn" data-reader-action="next-page" aria-label="下一页" title="下一页">›</button>',
        '</div>',
        '<div class="file-reader-zoom-group">',
        '<button type="button" class="file-reader-btn" data-reader-action="zoom-out" aria-label="缩小" title="缩小">−</button>',
        '<span class="file-reader-zoom-label" data-reader-zoom-label>100%</span>',
        '<button type="button" class="file-reader-btn" data-reader-action="zoom-in" aria-label="放大" title="放大">+</button>',
        '<button type="button" class="file-reader-btn file-reader-wide-btn" data-reader-action="fit-width" title="适应宽度">适宽</button>',
        '<button type="button" class="file-reader-btn file-reader-wide-btn" data-reader-action="fit-page" title="适应整页">适页</button>',
        '</div>',
      ].join('');
    } else if (mode === 'preview' && (kind === 'image' || kind === 'svg')) {
      controlsEl.hidden = false;
      controlsEl.innerHTML = [
        '<button type="button" class="file-reader-btn" data-reader-action="zoom-out" aria-label="缩小图片" title="缩小">−</button>',
        '<span class="file-reader-zoom-label" data-reader-zoom-label>100%</span>',
        '<button type="button" class="file-reader-btn" data-reader-action="zoom-in" aria-label="放大图片" title="放大">+</button>',
        '<button type="button" class="file-reader-btn file-reader-wide-btn" data-reader-action="img-fit" title="适应窗口">适应</button>',
        '<button type="button" class="file-reader-btn file-reader-wide-btn" data-reader-action="img-actual" title="原始尺寸">1:1</button>',
      ].join('');
    } else {
      controlsEl.hidden = true;
      controlsEl.innerHTML = '';
    }
  }

  function renderNotice(title: string, detail: string, extraClass = ''): void {
    bodyEl.innerHTML = '';
    const card = document.createElement('div');
    card.className = `file-reader-notice ${extraClass}`.trim();
    card.dataset.readerNotice = '1';
    card.setAttribute('role', 'status');
    const heading = document.createElement('strong');
    heading.textContent = title;
    const p = document.createElement('p');
    p.textContent = detail;
    card.append(heading, p);
    bodyEl.append(card);
  }

  function renderUnsupportedNotice(detail?: string): void {
    const current = target;
    const path = current?.source.path ?? '';
    renderNotice(
      '二进制或该文件格式暂不支持内置预览',
      detail || `支持 PDF、常见图片、SVG 与 Markdown。${path} 可切换「差异」（若有文本差异）或使用外部工具打开。`,
      'is-unsupported',
    );
  }

  function isPdfCancelError(error: unknown): boolean {
    if (!error || typeof error !== 'object') return false;
    const name = (error as {name?: string}).name ?? '';
    if (name === 'RenderingCancelledException' || name === 'AbortException' || name === 'AbortError') return true;
    const message = (error as {message?: string}).message ?? '';
    return /Rendering cancelled|TextLayer.*cancelled|Worker was destroyed/i.test(message);
  }

  function renderError(error: unknown): void {
    if (isPdfCancelError(error)) return;
    if (error instanceof Error && error.name === 'AbortError') return;
    const code = error instanceof ReaderFetchError ? error.code : '';
    const message = error instanceof Error ? error.message : String(error);
    if (code === 'UNSUPPORTED_FORMAT') {
      renderUnsupportedNotice(message);
      return;
    }
    if (code === 'SENSITIVE_FILE') {
      renderNotice('敏感文件受保护', message || '敏感文件禁止预览。', 'is-sensitive');
      return;
    }
    if (code === 'FILE_TOO_LARGE') {
      renderNotice('文件超出预览大小上限', message, 'is-oversize');
      return;
    }
    if (code === 'INVALID_PDF' || code === 'INVALID_IMAGE' || code === 'INVALID_SVG') {
      renderNotice('文件内容损坏或格式不符', message, 'is-error');
      return;
    }
    if (code === 'INDEX_BLOB_NOT_FOUND' || code === 'NOT_FOUND') {
      renderNotice('当前来源下没有可预览内容', message, 'is-missing');
      return;
    }
    if ((error as { name?: string })?.name === 'PasswordException') {
      renderNotice('PDF 已加密受密码保护', '轻量阅读器暂不支持输入密码解锁，请使用 PDF 工具解密后再预览。', 'is-encrypted');
      return;
    }
    renderNotice('预览加载失败', message, 'is-error');
  }

  function updatePdfToolbar(): void {
    const pageInput = controlsEl.querySelector<HTMLInputElement>('[data-reader-page-input]');
    const totalEl = controlsEl.querySelector<HTMLElement>('[data-reader-page-total]');
    const zoomLabel = controlsEl.querySelector<HTMLElement>('[data-reader-zoom-label]');
    const prevBtn = controlsEl.querySelector<HTMLButtonElement>('[data-reader-action="prev-page"]');
    const nextBtn = controlsEl.querySelector<HTMLButtonElement>('[data-reader-action="next-page"]');
    if (pageInput && document.activeElement !== pageInput) pageInput.value = String(pageNum);
    if (pageInput) pageInput.max = String(Math.max(1, numPages));
    if (totalEl) totalEl.textContent = `/ ${numPages || '?'}`;
    if (zoomLabel) zoomLabel.textContent = `${Math.round(pdfScale * 100)}%`;
    if (prevBtn) prevBtn.disabled = pageNum <= 1;
    if (nextBtn) nextBtn.disabled = !numPages || pageNum >= numPages;
    const status = root.querySelector<HTMLElement>('.file-reader-body');
    if (status) status.dataset.readerPageNum = String(pageNum);
  }

  async function loadUnknownPreview(): Promise<void> {
    const current = target;
    if (!current) return;
    const gen = generation;
    renderNotice('正在检查文件类型…', current.source.path);
    try {
      await fetchPreviewBytes(readerContentUrl(current.source), abortController!.signal);
      if (gen !== generation || disposed) return;
      renderUnsupportedNotice();
    } catch (error) {
      if (gen !== generation || disposed) return;
      renderError(error);
    }
  }

  async function loadPdfPreview(): Promise<void> {
    const current = target;
    if (!current) return;
    const gen = generation;
    const signal = abortController!.signal;
    renderNotice('正在加载 PDF…', '本地解析文件并准备离线渲染。');
    try {
      const url = readerContentUrl(current.source);
      const [bytes, api] = await Promise.all([
        fetchPreviewBytes(url, signal),
        loadPdfJs(),
      ]);
      if (gen !== generation || disposed) return;
      pdfModule = api;
      const loading = api.getDocument({
        data: bytes,
        cMapUrl: PDF_CMAP_URL,
        cMapPacked: true,
        standardFontDataUrl: PDF_FONT_URL,
        isEvalSupported: false,
        isOffscreenCanvasSupported: false,
      });
      pdfLoadingTask = loading;
      const doc = await loading.promise;
      if (gen !== generation || disposed) {
        void doc.destroy().catch(() => {});
        return;
      }
      pdfDoc = doc;
      numPages = doc.numPages;
      pageNum = 1;
      await renderPdfPage();
    } catch (error) {
      if (gen !== generation || disposed) return;
      renderError(error);
    }
  }

  async function renderPdfPage(): Promise<void> {
    const doc = pdfDoc;
    const api = pdfModule;
    if (!doc || !api || disposed || mode !== 'preview') return;
    const gen = generation;
    const targetPage = pageNum;
    const seq = ++lastPageRenderSeq;
    try { pdfRenderTask?.cancel(); } catch { /* ignore */ }
    try { textLayerInstance?.cancel?.(); } catch { /* ignore */ }

    const page = await doc.getPage(targetPage);
    if (gen !== generation || doc !== pdfDoc || disposed) return;

    const base = page.getViewport({ scale: 1 });
    const availWidth = Math.max(160, bodyEl.clientWidth - 36);
    const availHeight = Math.max(180, bodyEl.clientHeight - 36);
    lastFitContainerWidth = bodyEl.clientWidth;
    if (zoomMode === 'width') pdfScale = clamp(availWidth / base.width, MIN_ZOOM, MAX_ZOOM);
    else if (zoomMode === 'page') pdfScale = clamp(Math.min(availWidth / base.width, availHeight / base.height), MIN_ZOOM, MAX_ZOOM);

    const viewport = page.getViewport({ scale: pdfScale });
    const dpr = clamp(window.devicePixelRatio || 1, 1, 2);
    const pageBox = document.createElement('div');
    pageBox.className = 'file-reader-page';
    pageBox.dataset.readerPageBox = '1';
    pageBox.style.width = `${Math.floor(viewport.width)}px`;
    pageBox.style.height = `${Math.floor(viewport.height)}px`;
    pageBox.style.setProperty('--scale-factor', String(pdfScale));

    const canvas = document.createElement('canvas');
    canvas.className = 'file-reader-canvas';
    canvas.dataset.readerCanvas = '1';
    canvas.width = Math.max(1, Math.floor(viewport.width * dpr));
    canvas.height = Math.max(1, Math.floor(viewport.height * dpr));
    canvas.style.width = `${Math.floor(viewport.width)}px`;
    canvas.style.height = `${Math.floor(viewport.height)}px`;

    const textLayerDiv = document.createElement('div');
    textLayerDiv.className = 'textLayer';
    pageBox.append(canvas, textLayerDiv);

    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('浏览器不支持 Canvas 2D，无法渲染 PDF');
    const task = page.render({
      canvasContext: ctx,
      viewport,
      transform: dpr !== 1 ? [dpr, 0, 0, dpr, 0, 0] : undefined,
    });
    pdfRenderTask = task;
    try {
      await task.promise;
    } catch (error) {
      if (isPdfCancelError(error)) return;
      throw error;
    }
    if (gen !== generation || seq !== lastPageRenderSeq || doc !== pdfDoc || disposed) return;

    const textLayer = new api.TextLayer({
      textContentSource: page.streamTextContent(),
      container: textLayerDiv,
      viewport,
    });
    textLayerInstance = textLayer;
    try {
      await textLayer.render();
    } catch (error) {
      if (isPdfCancelError(error)) return;
      throw error;
    }
    if (gen !== generation || seq !== lastPageRenderSeq || doc !== pdfDoc || disposed) return;

    let scroller = bodyEl.querySelector<HTMLElement>('.file-reader-pdf-scroll');
    if (!scroller) {
      bodyEl.innerHTML = '';
      scroller = document.createElement('div');
      scroller.className = 'file-reader-pdf-scroll';
      bodyEl.append(scroller);
    } else {
      scroller.innerHTML = '';
    }
    scroller.dataset.readerPageNum = String(targetPage);
    scroller.dataset.readerScale = String(pdfScale);
    scroller.append(pageBox);
    updatePdfToolbar();
    highlightCurrentPageMatches();
  }

  async function pageText(pageNumber: number): Promise<string> {
    const cached = pageTextCache.get(pageNumber);
    if (cached !== undefined) return cached;
    const doc = pdfDoc;
    if (!doc) return '';
    const page = await doc.getPage(pageNumber);
    const content = await page.getTextContent();
    const text = content.items.map(item => item?.str ?? '').join('');
    pageTextCache.set(pageNumber, text);
    return text;
  }

  async function runPdfSearch(query: string): Promise<void> {
    searchQuery = query.trim();
    searchMatches = [];
    matchCursor = -1;
    const seq = ++searchSeq;
    updateSearchStatus();
    if (!pdfDoc || !searchQuery) {
      highlightCurrentPageMatches();
      return;
    }
    const needle = searchQuery.toLowerCase();
    const total = numPages;
    for (let p = 1; p <= total; p++) {
      if (seq !== searchSeq || !pdfDoc || disposed) return;
      if (p % 20 === 0) {
        const statusEl = controlsEl.querySelector<HTMLElement>('[data-reader-search-status]');
        if (statusEl) statusEl.textContent = `索引 ${p}/${total}`;
        await new Promise(resolve => setTimeout(resolve, 0));
      }
      const text = (await pageText(p)).toLowerCase();
      let from = 0;
      let ordinal = 0;
      while (from <= text.length - needle.length) {
        const idx = text.indexOf(needle, from);
        if (idx === -1) break;
        searchMatches.push({ page: p, ordinal });
        ordinal++;
        from = idx + Math.max(1, needle.length);
      }
      updateSearchStatus();
    }
    if (seq !== searchSeq) return;
    if (searchMatches.length) {
      matchCursor = 0;
      await goToMatch(matchCursor);
    } else {
      highlightCurrentPageMatches();
    }
  }

  function updateSearchStatus(): void {
    const el = controlsEl.querySelector<HTMLElement>('[data-reader-search-status]');
    if (!el) return;
    const count = searchMatches.length;
    el.textContent = count > 0 && matchCursor >= 0 ? `${matchCursor + 1}/${count}` : `0/${count}`;
  }

  async function goToMatch(cursor: number): Promise<void> {
    const count = searchMatches.length;
    if (!count) return;
    matchCursor = ((cursor % count) + count) % count;
    updateSearchStatus();
    const match = searchMatches[matchCursor];
    if (!match) return;
    if (pageNum !== match.page) {
      pageNum = match.page;
      await renderPdfPage();
    } else {
      highlightCurrentPageMatches();
    }
    const currentRect = bodyEl.querySelector<HTMLElement>('.reader-search-rect.is-current');
    currentRect?.scrollIntoView({ block: 'center', inline: 'nearest' });
  }

  function textNodeRanges(rootNode: HTMLElement): { text: string; nodes: Array<{ node: Text; start: number; end: number }> } {
    const walker = document.createTreeWalker(rootNode, NodeFilter.SHOW_TEXT);
    const nodes: Array<{ node: Text; start: number; end: number }> = [];
    let text = '';
    let current = walker.nextNode();
    while (current) {
      const value = current.nodeValue ?? '';
      const start = text.length;
      text += value;
      nodes.push({ node: current as Text, start, end: text.length });
      current = walker.nextNode();
    }
    return { text, nodes };
  }

  function rangeForSpan(
    nodes: Array<{ node: Text; start: number; end: number }>,
    startIdx: number,
    endIdx: number,
  ): Range | null {
    const range = document.createRange();
    let firstSet = false;
    for (const item of nodes) {
      if (item.end <= startIdx || item.start >= endIdx) continue;
      if (!firstSet) {
        range.setStart(item.node, Math.max(0, startIdx - item.start));
        firstSet = true;
      }
      range.setEnd(item.node, Math.min(item.end - item.start, endIdx - item.start));
    }
    return firstSet ? range : null;
  }

  function highlightCurrentPageMatches(): void {
    const pageBox = bodyEl.querySelector<HTMLElement>('.file-reader-page');
    const textLayerDiv = pageBox?.querySelector<HTMLElement>('.textLayer');
    if (!pageBox || !textLayerDiv) return;
    pageBox.querySelectorAll('.reader-search-rect').forEach(el => el.remove());
    if (!searchQuery || mode !== 'preview') return;

    const { text, nodes } = textNodeRanges(textLayerDiv);
    const lower = text.toLowerCase();
    const needle = searchQuery.toLowerCase();
    const pageRect = pageBox.getBoundingClientRect();
    const currentOrdinal = matchCursor >= 0 ? searchMatches[matchCursor]?.ordinal ?? -1 : -1;
    const currentPageInMatch = searchMatches[matchCursor]?.page === pageNum;

    let from = 0;
    let ordinal = 0;
    while (from <= lower.length - needle.length) {
      const idx = lower.indexOf(needle, from);
      if (idx === -1) break;
      const range = rangeForSpan(nodes, idx, idx + needle.length);
      if (range) {
        const isCurrent = currentPageInMatch && ordinal === currentOrdinal;
        for (const rect of Array.from(range.getClientRects())) {
          if (rect.width <= 0 || rect.height <= 0) continue;
          const overlay = document.createElement('div');
          overlay.className = `reader-search-rect${isCurrent ? ' is-current' : ''}`;
          overlay.style.left = `${rect.left - pageRect.left - 1}px`;
          overlay.style.top = `${rect.top - pageRect.top - 1}px`;
          overlay.style.width = `${rect.width + 2}px`;
          overlay.style.height = `${rect.height + 2}px`;
          pageBox.append(overlay);
        }
      }
      ordinal++;
      from = idx + Math.max(1, needle.length);
    }
  }

  function applyImageScale(): void {
    const img = bodyEl.querySelector<HTMLImageElement>('[data-reader-img]');
    if (!img || !imgNaturalW) return;
    const w = Math.max(1, Math.round(imgNaturalW * imgScale));
    const h = Math.max(1, Math.round(imgNaturalH * imgScale));
    img.style.width = `${w}px`;
    img.style.height = `${h}px`;
    img.dataset.renderedWidth = String(w);
    img.dataset.renderedHeight = String(h);
    const label = controlsEl.querySelector<HTMLElement>('[data-reader-zoom-label]');
    if (label) label.textContent = `${Math.round(imgScale * 100)}%`;
  }

  function computeImageFitScale(): number {
    const stage = bodyEl.querySelector<HTMLElement>('.file-reader-image-stage');
    if (!stage || !imgNaturalW || !imgNaturalH) return 1;
    const availW = Math.max(80, stage.clientWidth - 36);
    const availH = Math.max(80, stage.clientHeight - 36);
    return clamp(Math.min(availW / imgNaturalW, availH / imgNaturalH), MIN_ZOOM, MAX_ZOOM);
  }

  async function loadImagePreview(kind: 'image' | 'svg'): Promise<void> {
    const current = target;
    if (!current) return;
    const gen = generation;
    bodyEl.innerHTML = '';
    const stage = document.createElement('div');
    stage.className = 'file-reader-image-stage';
    const pad = document.createElement('div');
    pad.className = 'file-reader-image-pad';
    const img = document.createElement('img');
    img.className = 'file-reader-image';
    img.dataset.readerImg = '1';
    if (kind === 'svg') img.dataset.readerSvg = '1';
    img.alt = current.source.path;
    img.draggable = false;
    pad.append(img);
    stage.append(pad);
    bodyEl.append(stage);

    const loading = document.createElement('p');
    loading.className = 'file-reader-inline-loading';
    loading.setAttribute('role', 'status');
    loading.textContent = kind === 'svg' ? '正在安全渲染 SVG…' : '正在加载图片…';
    bodyEl.append(loading);

    try {
      let src = '';
      if (kind === 'svg' && current.inlineSvg !== undefined) {
        src = toSvgDataUrl(current.inlineSvg);
      } else {
        // 先 fetch 一次以拿到精确的业务错误（敏感/超限/损坏），再交给同源 <img>（符合 img-src 'self' data: CSP）
        const checkUrl = readerContentUrl(current.source);
        await fetchPreviewBytes(checkUrl, abortController!.signal);
        src = checkUrl;
      }
      if (gen !== generation || disposed) return;

      await new Promise<void>((resolve, reject) => {
        img.onload = () => resolve();
        img.onerror = () => reject(new Error('图片解码失败，文件可能已损坏'));
        img.src = src;
      });
      if (gen !== generation || disposed) return;

      imgNaturalW = img.naturalWidth || 1;
      imgNaturalH = img.naturalHeight || 1;
      img.dataset.naturalWidth = String(imgNaturalW);
      img.dataset.naturalHeight = String(imgNaturalH);
      loading.remove();
      imgScale = computeImageFitScale();
      imgFitMode = 'fit';
      applyImageScale();
      stage.dataset.loaded = '1';
      stage.dataset.imageKind = kind;
    } catch (error) {
      if (gen !== generation || disposed) return;
      loading.remove();
      renderError(error);
    }
  }

  async function renderMarkdownSource(): Promise<void> {
    const current = target;
    if (!current) return;
    const gen = generation;
    renderNotice('正在读取 Markdown 源码…', current.source.path);
    try {
      const text = current.inlineText !== undefined
        ? current.inlineText
        : await fetchPreviewText(readerContentUrl(current.source), abortController!.signal);
      if (gen !== generation || disposed || mode !== 'source') return;
      bodyEl.innerHTML = '';
      const pre = document.createElement('pre');
      pre.className = 'file-reader-source';
      pre.dataset.readerMarkdownSource = '1';
      pre.textContent = text;
      bodyEl.append(pre);
    } catch (error) {
      if (gen !== generation || disposed) return;
      renderError(error);
    }
  }

  async function renderMarkdownPreview(): Promise<void> {
    const current = target;
    if (!current) return;
    const gen = generation;
    renderNotice('正在渲染 Markdown 预览…', current.source.path);
    try {
      const text = current.inlineText !== undefined
        ? current.inlineText
        : await fetchPreviewText(readerContentUrl(current.source), abortController!.signal);
      const { Marked } = await loadMarkedCtor();
      if (gen !== generation || disposed || mode !== 'preview') return;

      const instance = new Marked({ gfm: true, breaks: false });
      instance.use({
        renderer: {
          html(token: { text: string }) {
            return `<code class="reader-md-html-blocked">${escapeHtml(token.text)}</code>`;
          },
          link(this: MarkedParserHost, token: MarkdownToken) {
            const inner = token.tokens ? this.parser.parseInline(token.tokens) : escapeHtml(token.text || token.href);
            return `<span class="reader-md-link" title="外部链接已禁用，不加载第三方远程内容：${escapeAttr(token.href)}">${inner}</span>`;
          },
          image(token: MarkdownToken) {
            const alt = escapeHtml(token.text || token.href);
            const href = token.href || '';
            const isRemote = /^(?:https?:)?\/\//i.test(href);
            const isSafeData = /^data:image\/(?:png|jpeg|gif|webp);base64,[a-zA-Z0-9+/=\s]+$/.test(href);
            if (isSafeData) {
              return `<img class="reader-md-image" src="${escapeAttr(href)}" alt="${alt}">`;
            }
            if (!isRemote) {
              const rel = resolveRelativeAsset(current.source.path, href);
              if (rel) {
                const src = readerContentUrlForAsset(current.source, rel);
                return `<img class="reader-md-image" src="${escapeAttr(src)}" alt="${alt}">`;
              }
            }
            const reason = isRemote ? '远程图片已屏蔽' : '外部路径已屏蔽';
            return `<span class="reader-md-img-blocked" title="${escapeAttr(href)}">[图片：${alt}（${reason}）]</span>`;
          },
        },
      });
      const htmlMarkup = await instance.parse(text);
      if (gen !== generation || disposed || mode !== 'preview') return;

      bodyEl.innerHTML = '';
      const article = document.createElement('article');
      article.className = 'file-reader-markdown';
      article.dataset.readerMarkdown = '1';
      article.innerHTML = htmlMarkup;
      article.addEventListener('click', event => {
        const anchor = (event.target as Element | null)?.closest('a');
        if (anchor) event.preventDefault();
      });
      article.addEventListener('error', event => {
        const img = (event.target as Element | null)?.closest('img');
        if (img && !img.dataset.fallbackApplied) {
          img.dataset.fallbackApplied = '1';
          const span = document.createElement('span');
          span.className = 'reader-md-img-blocked';
          span.textContent = `[图片加载失败：${img.alt || '未知'}]`;
          img.replaceWith(span);
        }
      }, true);
      bodyEl.append(article);
    } catch (error) {
      if (gen !== generation || disposed) return;
      renderError(error);
    }
  }

  function escapeAttr(value: string): string {
    return escapeHtml(value).replaceAll('`', '&#96;');
  }

  function readerContentUrlForAsset(source: ReaderSource, relPath: string): string {
    const id = encodeURIComponent(source.projectId);
    const path = encodeURIComponent(relPath);
    if (source.type === 'workspace') return `/api/projects/${id}/files/reader-content?path=${path}`;
    return `/api/projects/${id}/git/file-content?path=${path}&scope=${encodeURIComponent(source.scope)}`;
  }

  function goToPage(targetPage: number): void {
    if (!pdfDoc || !numPages) return;
    const next = clamp(Math.round(targetPage), 1, numPages);
    if (next === pageNum) {
      updatePdfToolbar();
      return;
    }
    pageNum = next;
    void renderPdfPage().catch(error => renderError(error));
  }

  function zoomPdfBy(deltaFactor: number): void {
    if (!pdfDoc) return;
    zoomMode = 'custom';
    pdfScale = clamp(pdfScale * deltaFactor, MIN_ZOOM, MAX_ZOOM);
    void renderPdfPage().catch(error => renderError(error));
  }

  controlsEl.addEventListener('click', event => {
    const btn = (event.target as Element | null)?.closest<HTMLButtonElement>('[data-reader-action]');
    if (!btn || btn.disabled) return;
    const action = btn.dataset.readerAction ?? '';
    if (action === 'prev-page') goToPage(pageNum - 1);
    else if (action === 'next-page') goToPage(pageNum + 1);
    else if (action === 'zoom-in') {
      if (pdfDoc) zoomPdfBy(1.2);
      else if (imgNaturalW) { imgFitMode = 'custom'; imgScale = clamp(imgScale * 1.2, MIN_ZOOM, MAX_ZOOM); applyImageScale(); }
    } else if (action === 'zoom-out') {
      if (pdfDoc) zoomPdfBy(1 / 1.2);
      else if (imgNaturalW) { imgFitMode = 'custom'; imgScale = clamp(imgScale / 1.2, MIN_ZOOM, MAX_ZOOM); applyImageScale(); }
    } else if (action === 'fit-width') {
      if (pdfDoc) { zoomMode = 'width'; void renderPdfPage().catch(error => renderError(error)); }
    } else if (action === 'fit-page') {
      if (pdfDoc) { zoomMode = 'page'; void renderPdfPage().catch(error => renderError(error)); }
    } else if (action === 'img-fit') {
      if (imgNaturalW) { imgFitMode = 'fit'; imgScale = computeImageFitScale(); applyImageScale(); }
    } else if (action === 'img-actual') {
      if (imgNaturalW) { imgFitMode = 'actual'; imgScale = 1; applyImageScale(); }
    } else if (action === 'search-prev') {
      if (searchMatches.length) void goToMatch(matchCursor - 1);
    } else if (action === 'search-next') {
      if (searchMatches.length) void goToMatch(matchCursor + 1);
    }
  });

  root.querySelector<HTMLElement>('.file-reader-refresh')?.addEventListener('click', () => {
    const current = target;
    if (!current) return;
    resetTransient();
    renderMode();
  });

  controlsEl.addEventListener('input', event => {
    const input = event.target as HTMLInputElement | null;
    if (input?.matches('[data-reader-search]')) {
      const value = input.value;
      window.setTimeout(() => {
        if (input.value !== value || mode !== 'preview') return;
        void runPdfSearch(value);
      }, 180);
    }
  });

  controlsEl.addEventListener('keydown', event => {
    const input = event.target as HTMLInputElement | null;
    if (!input) return;
    if (input.matches('[data-reader-search]') && event.key === 'Enter') {
      event.preventDefault();
      if (searchMatches.length && input.value.trim() === searchQuery) void goToMatch(matchCursor + (event.shiftKey ? -1 : 1));
      else void runPdfSearch(input.value);
    } else if (input.matches('[data-reader-page-input]') && event.key === 'Enter') {
      event.preventDefault();
      goToPage(Number(input.value) || 1);
      input.blur();
    }
  });

  controlsEl.addEventListener('change', event => {
    const input = event.target as HTMLInputElement | null;
    if (input?.matches('[data-reader-page-input]')) {
      goToPage(Number(input.value) || 1);
    }
  });

  modesEl.addEventListener('click', event => {
    const btn = (event.target as Element | null)?.closest<HTMLButtonElement>('[data-reader-mode]');
    if (!btn || !target) return;
    const nextMode = btn.dataset.readerMode as ReaderMode;
    if (nextMode === mode) return;
    mode = nextMode;
    resetTransient();
    renderMode();
  });

  return {
    setTarget,
    dispose() {
      if (disposed) return;
      disposed = true;
      generation++;
      abortController?.abort();
      resizeObserver.disconnect();
      destroyPdf();
      root.remove();
    },
  };
}
