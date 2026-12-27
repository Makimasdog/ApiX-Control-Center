// Local Monaco loader for ApiX (zero CDN, zero blob: workers, Electron CSP compliant).

export type MonacoPosition = { lineNumber: number; column: number };
export type MonacoRange = {
  startLineNumber: number;
  startColumn: number;
  endLineNumber: number;
  endColumn: number;
};
export type MonacoSelection = MonacoRange & {
  isEmpty(): boolean;
};
export type MonacoModel = {
  getValue(): string;
  setValue(value: string): void;
  getValueInRange(range: MonacoRange): string;
  getLineCount(): number;
  onDidChangeContent(listener: () => void): { dispose(): void };
  dispose(): void;
  uri: unknown;
};
export type MonacoDecorationsCollection = {
  set(decorations: Array<{ range: unknown; options: Record<string, unknown> }>): void;
  clear(): void;
};
export type MonacoEditorInstance = {
  getModel(): MonacoModel | null;
  setModel(model: MonacoModel | null): void;
  getSelection(): MonacoSelection | null;
  getPosition(): MonacoPosition | null;
  getScrollTop(): number;
  setScrollTop(top: number): void;
  onDidScrollChange(listener: () => void): { dispose(): void };
  setSelection(selection: MonacoRange): void;
  revealLineInCenter(lineNumber: number): void;
  saveViewState(): unknown;
  restoreViewState(state: unknown): void;
  updateOptions(options: Record<string, unknown>): void;
  layout(): void;
  focus(): void;
  addAction(descriptor: {
    id: string;
    label: string;
    contextMenuGroupId?: string;
    contextMenuOrder?: number;
    precondition?: string;
    keybindings?: number[];
    run(editor: MonacoEditorInstance): void;
  }): { dispose(): void };
  onDidChangeCursorSelection(listener: () => void): { dispose(): void };
  createDecorationsCollection(decorations?: Array<{ range: unknown; options: Record<string, unknown> }>): MonacoDecorationsCollection;
  dispose(): void;
};
export type MonacoApi = {
  editor: {
    create(container: HTMLElement, options: Record<string, unknown>): MonacoEditorInstance;
    createModel(value: string, language?: string, uri?: unknown): MonacoModel;
    setModelLanguage(model: MonacoModel, languageId: string): void;
    defineTheme(themeName: string, themeData: Record<string, unknown>): void;
    setTheme(themeName: string): void;
  };
  Uri: {
    parse(value: string): unknown;
  };
  Range: new (startLineNumber: number, startColumn: number, endLineNumber: number, endColumn: number) => unknown;
  KeyMod: { CtrlCmd: number; Shift: number; Alt: number };
  KeyCode: { KeyS: number };
};

type WorkerManifest = {
  editor?: string;
  ts?: string;
  json?: string;
  css?: string;
  html?: string;
};

type AmdRequire = {
  (deps: string[], onLoad: (monaco: MonacoApi) => void, onError?: (err: unknown) => void): void;
  config(cfg: { paths: Record<string, string> }): void;
};

const EXT_LANG_MAP: Record<string, string> = {
  '.ts': 'typescript',
  '.tsx': 'typescript',
  '.mts': 'typescript',
  '.cts': 'typescript',
  '.js': 'javascript',
  '.jsx': 'javascript',
  '.mjs': 'javascript',
  '.cjs': 'javascript',
  '.json': 'json',
  '.jsonc': 'json',
  '.css': 'css',
  '.scss': 'scss',
  '.less': 'less',
  '.html': 'html',
  '.htm': 'html',
  '.xml': 'xml',
  '.svg': 'xml',
  '.md': 'markdown',
  '.markdown': 'markdown',
  '.mdx': 'markdown',
  '.py': 'python',
  '.go': 'go',
  '.rs': 'rust',
  '.java': 'java',
  '.kt': 'kotlin',
  '.c': 'c',
  '.h': 'c',
  '.cpp': 'cpp',
  '.hpp': 'cpp',
  '.cc': 'cpp',
  '.cs': 'csharp',
  '.rb': 'ruby',
  '.php': 'php',
  '.sh': 'shell',
  '.bash': 'shell',
  '.zsh': 'shell',
  '.ps1': 'powershell',
  '.bat': 'bat',
  '.cmd': 'bat',
  '.yml': 'yaml',
  '.yaml': 'yaml',
  '.toml': 'ini',
  '.ini': 'ini',
  '.conf': 'ini',
  '.sql': 'sql',
  '.graphql': 'graphql',
  '.gql': 'graphql',
  '.lua': 'lua',
  '.r': 'r',
  '.swift': 'swift',
  '.dart': 'dart',
  '.dockerfile': 'dockerfile',
  '.txt': 'plaintext',
};

export function languageFromPath(filePath: string): string {
  const name = filePath.split('/').pop()?.toLowerCase() ?? '';
  if (name === 'dockerfile' || name.startsWith('dockerfile.')) return 'dockerfile';
  if (name === 'makefile') return 'shell';
  const dot = name.lastIndexOf('.');
  if (dot < 0) return 'plaintext';
  return EXT_LANG_MAP[name.slice(dot)] ?? 'plaintext';
}

function readCssColor(style: CSSStyleDeclaration, names: string[], fallback: string): string {
  for (const name of names) {
    const raw = style.getPropertyValue(name).trim();
    if (/^#[0-9a-fA-F]{6}$/.test(raw)) return raw;
    if (/^#[0-9a-fA-F]{3}$/.test(raw)) {
      const [, r, g, b] = raw;
      return `#${r}${r}${g}${g}${b}${b}`;
    }
    const rgb = /^rgba?\(\s*(\d+),\s*(\d+),\s*(\d+)/.exec(raw);
    if (rgb) {
      const hex = (n: string) => Math.min(255, Math.max(0, Number(n))).toString(16).padStart(2, '0');
      return `#${hex(rgb[1]!)}${hex(rgb[2]!)}${hex(rgb[3]!)}`;
    }
  }
  return fallback;
}

let themeObserverStarted = false;
let monacoPromise: Promise<MonacoApi> | null = null;
let loadedMonaco: MonacoApi | null = null;

function applyApixTheme(monaco: MonacoApi): void {
  const rootEl = document.documentElement;
  const style = getComputedStyle(rootEl);
  const dark = rootEl.dataset.theme === 'dark';
  const bg = readCssColor(style, ['--surface', '--panel'], dark ? '#16191f' : '#ffffff');
  const gutterBg = readCssColor(style, ['--sidebar-bg', '--panel-2'], dark ? '#12151b' : '#f6f7f9');
  const fg = readCssColor(style, ['--code-fg', '--text-primary', '--text'], dark ? '#e8ecf2' : '#151a21');
  const muted = readCssColor(style, ['--text-muted', '--text-3'], dark ? '#7f8b9b' : '#67707e');
  const border = readCssColor(style, ['--border'], dark ? '#262c35' : '#e4e8ef');
  const accent = readCssColor(style, ['--accent'], dark ? '#655cf0' : '#3b62f0');
  const activeLine = readCssColor(style, ['--surface-hover', '--panel-2'], dark ? '#1c2027' : '#f1f3f7');

  monaco.editor.defineTheme('apix-dynamic', {
    base: dark ? 'vs-dark' : 'vs',
    inherit: true,
    rules: [],
    colors: {
      'editor.background': bg,
      'editor.foreground': fg,
      'editorLineNumber.foreground': muted,
      'editorLineNumber.activeForeground': fg,
      'editorGutter.background': gutterBg,
      'editor.lineHighlightBackground': activeLine,
      'editorCursor.foreground': accent,
      'editor.selectionBackground': `${accent}40`,
      'editor.inactiveSelectionBackground': `${accent}22`,
      'editorIndentGuide.background': border,
      'editorIndentGuide.activeBackground': muted,
      'editorWidget.background': gutterBg,
      'editorWidget.border': border,
    },
  });
  monaco.editor.setTheme('apix-dynamic');
}

function startThemeObserver(monaco: MonacoApi): void {
  if (themeObserverStarted) return;
  themeObserverStarted = true;
  applyApixTheme(monaco);
  new MutationObserver(() => {
    if (loadedMonaco) applyApixTheme(loadedMonaco);
  }).observe(document.documentElement, {
    attributes: true,
    attributeFilter: ['data-theme', 'data-appearance-theme', 'style'],
  });
}

function loadScript(src: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const existing = document.querySelector<HTMLScriptElement>(`script[data-monaco-src="${src}"]`);
    if (existing) {
      if (existing.dataset.loaded === '1') { resolve(); return; }
      existing.addEventListener('load', () => resolve(), { once: true });
      existing.addEventListener('error', () => reject(new Error('加载本地 Monaco 脚本失败')), { once: true });
      return;
    }
    const script = document.createElement('script');
    script.src = src;
    script.async = true;
    script.dataset.monacoSrc = src;
    script.addEventListener('load', () => {
      script.dataset.loaded = '1';
      resolve();
    }, { once: true });
    script.addEventListener('error', () => reject(new Error('加载本地 Monaco 脚本失败')), { once: true });
    document.head.appendChild(script);
  });
}

function configureWorkers(manifest: WorkerManifest): void {
  const resolveUrl = (label: string): string => {
    if (label === 'json' && manifest.json) return manifest.json;
    if ((label === 'css' || label === 'scss' || label === 'less') && manifest.css) return manifest.css;
    if ((label === 'html' || label === 'handlebars' || label === 'razor') && manifest.html) return manifest.html;
    if ((label === 'typescript' || label === 'javascript') && manifest.ts) return manifest.ts;
    return manifest.editor ?? '';
  };
  (globalThis as unknown as { MonacoEnvironment?: unknown }).MonacoEnvironment = {
    getWorker(_moduleId: string, label: string) {
      const target = resolveUrl(label);
      if (!target) throw new Error(`未找到本地 Monaco Worker：${label}`);
      return new Worker(`/monaco-worker.js?url=${encodeURIComponent(target)}`);
    },
  };
}

export function loadMonaco(): Promise<MonacoApi> {
  if (loadedMonaco) return Promise.resolve(loadedMonaco);
  if (monacoPromise) return monacoPromise;

  monacoPromise = (async () => {
    const [manifest] = await Promise.all([
      fetch('/vendor/monaco/workers.json').then(async res => {
        if (!res.ok) throw new Error('无法读取本地 Monaco Worker 清单');
        return (await res.json()) as WorkerManifest;
      }),
      loadScript('/vendor/monaco/vs/loader.js'),
    ]);

    const amdRequire = (globalThis as unknown as { require?: AmdRequire }).require;
    if (!amdRequire) throw new Error('本地 Monaco 加载器未正确初始化');
    amdRequire.config({ paths: { vs: '/vendor/monaco/vs' } });

    const monaco = await new Promise<MonacoApi>((resolve, reject) => {
      amdRequire(
        ['vs/editor/editor.main'],
        (api: MonacoApi) => resolve(api),
        (err: unknown) => reject(err instanceof Error ? err : new Error(String(err))),
      );
    });

    // Override editor.main.js's default blob: worker wrapper with same-origin shim.
    configureWorkers(manifest);
    loadedMonaco = monaco;
    startThemeObserver(monaco);
    return monaco;
  })().catch(err => {
    monacoPromise = null;
    throw err;
  });

  return monacoPromise;
}

export function readEditorFontOptions(): { fontFamily: string; fontSize: number } {
  const style = getComputedStyle(document.documentElement);
  const rawFamily = style.getPropertyValue('--font-mono').trim();
  const rawSize = Number.parseFloat(style.getPropertyValue('--code-font-size').trim());
  return {
    fontFamily: rawFamily || "'Cascadia Code', Consolas, 'Courier New', monospace",
    fontSize: Number.isFinite(rawSize) && rawSize >= 10 && rawSize <= 24 ? rawSize : 13,
  };
}
