import type { EditorGitMarkers, EditorRange, EditorSelection, EditorSurface, SurfaceOptions } from './editor-surface.js';

const HIGHLIGHT_LIMIT = 300_000;
const LINE_HEIGHT_RATIO = 1.6;
const FIND_PLACEHOLDER = '查找 (Enter 下一个)';

const KEYWORDS = new Set([
  'abstract', 'as', 'async', 'await', 'break', 'case', 'catch', 'class', 'const', 'continue', 'def', 'default',
  'delete', 'do', 'elif', 'else', 'enum', 'export', 'extends', 'false', 'finally', 'fn', 'for', 'from', 'func',
  'function', 'if', 'impl', 'import', 'in', 'interface', 'let', 'match', 'mut', 'new', 'nil', 'none', 'null',
  'package', 'private', 'protected', 'public', 'pub', 'raise', 'return', 'self', 'static', 'struct', 'super',
  'switch', 'this', 'throw', 'trait', 'true', 'try', 'type', 'typeof', 'undefined', 'use', 'var', 'void', 'while',
  'with', 'yield', 'SELECT', 'FROM', 'WHERE', 'JOIN', 'INSERT', 'UPDATE', 'DELETE', 'CREATE', 'TABLE', 'ORDER', 'GROUP',
]);

const TYPES = new Set([
  'any', 'boolean', 'bool', 'byte', 'char', 'double', 'f32', 'f64', 'float', 'i32', 'i64', 'int', 'long',
  'number', 'object', 'string', 'str', 'u32', 'u64', 'unknown', 'usize',
]);

function escapeHtml(value: string): string {
  return value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
}

function commentToken(language: string): string {
  if (/python|py|shell|bash|sh|yaml|yml|toml|ruby|makefile|dockerfile/i.test(language)) return '#[^\\n]*';
  if (/sql/i.test(language)) return '--[^\\n]*';
  if (/html|xml|svg|markdown|md/i.test(language)) return '<!--[\\s\\S]*?-->';
  return '//[^\\n]*';
}

function highlight(value: string, language: string): string {
  const comment = commentToken(language);
  const token = new RegExp(
    `(${comment})|("(?:\\\\.|[^"\\\\])*"|'(?:\\\\.|[^'\\\\])*'|\`(?:\\\\.|[^\`\\\\])*\`)|(\\b\\d+(?:\\.\\d+)?\\b)|(\\b[A-Za-z_$][A-Za-z0-9_$]*\\b)`,
    'g',
  );
  let out = '';
  let cursor = 0;
  for (const match of value.matchAll(token)) {
    const index = match.index ?? 0;
    out += escapeHtml(value.slice(cursor, index));
    const text = match[0];
    const cls = match[1] ? 'winc-tok-comment' : match[2] ? 'winc-tok-string' : match[3] ? 'winc-tok-number' :
      KEYWORDS.has(text) ? 'winc-tok-keyword' : TYPES.has(text) ? 'winc-tok-type' : '';
    out += cls ? `<span class="${cls}">${escapeHtml(text)}</span>` : escapeHtml(text);
    cursor = index + text.length;
  }
  return out + escapeHtml(value.slice(cursor)) + '\n';
}

function plain(value: string): string {
  return escapeHtml(value) + '\n';
}

function offsetToPosition(value: string, offset: number): { line: number; column: number } {
  let line = 1;
  let lastBreak = -1;
  for (let i = 0; i < offset && i < value.length; i++) {
    if (value.charCodeAt(i) === 10) {
      line++;
      lastBreak = i;
    }
  }
  return { line, column: offset - lastBreak };
}

function positionToOffset(value: string, line: number, column: number): number {
  let current = 1;
  let index = 0;
  while (current < line && index < value.length) {
    if (value.charCodeAt(index) === 10) current++;
    index++;
  }
  return Math.min(value.length, index + Math.max(0, column - 1));
}

export function createWincSurface(mount: HTMLElement, options: SurfaceOptions): EditorSurface {
  mount.innerHTML = `
    <div class="winc-editor" data-winc-editor>
      <div class="winc-editor-body">
        <div class="winc-gutter" data-winc-gutter aria-hidden="true"></div>
        <div class="winc-scroll" data-winc-scroll>
          <pre class="winc-highlight" data-winc-highlight aria-hidden="true"></pre>
          <textarea class="winc-input" data-winc-input spellcheck="false" autocapitalize="off" autocomplete="off" autocorrect="off" aria-label="轻量代码编辑器"></textarea>
        </div>
      </div>
      <div class="winc-find" data-winc-find hidden>
        <input class="winc-find-input" data-winc-query placeholder="查找 (Enter 下一个)" aria-label="查找">
        <button type="button" class="winc-find-btn" data-winc-prev title="上一个">↑</button>
        <button type="button" class="winc-find-btn" data-winc-next title="下一个">↓</button>
        <input class="winc-find-input" data-winc-replace placeholder="替换为" aria-label="替换为">
        <button type="button" class="winc-find-btn" data-winc-replace-one>替换</button>
        <button type="button" class="winc-find-btn" data-winc-replace-all>全部替换</button>
        <span class="winc-find-count" data-winc-count></span>
        <button type="button" class="winc-find-btn" data-winc-find-close title="关闭 (Esc)" aria-label="关闭查找">✕</button>
      </div>
      <div class="winc-statusbar">
        <span data-winc-pos>Ln 1, Col 1</span>
        <span data-winc-lang>纯文本</span>
        <span class="winc-status-hint">Ctrl+F 查找 · Ctrl+G 跳行 · Ctrl+/ 注释 · Ctrl+S 保存</span>
      </div>
    </div>
  `;
  const root = mount.querySelector<HTMLElement>('[data-winc-editor]')!;
  const gutter = mount.querySelector<HTMLElement>('[data-winc-gutter]')!;
  const scroll = mount.querySelector<HTMLElement>('[data-winc-scroll]')!;
  const highlightEl = mount.querySelector<HTMLElement>('[data-winc-highlight]')!;
  const input = mount.querySelector<HTMLTextAreaElement>('[data-winc-input]')!;
  const findBar = mount.querySelector<HTMLElement>('[data-winc-find]')!;
  const queryInput = mount.querySelector<HTMLInputElement>('[data-winc-query]')!;
  const replaceInput = mount.querySelector<HTMLInputElement>('[data-winc-replace]')!;
  const countEl = mount.querySelector<HTMLElement>('[data-winc-count]')!;
  const posEl = mount.querySelector<HTMLElement>('[data-winc-pos]')!;
  const langEl = mount.querySelector<HTMLElement>('[data-winc-lang]')!;
  root.style.setProperty('--winc-font-size', `${options.fontSize}px`);
  root.style.setProperty('--winc-line-height', `${Math.round(options.fontSize * LINE_HEIGHT_RATIO)}px`);
  root.style.setProperty('--winc-font-family', options.fontFamily);

  let language = 'plaintext';
  let readOnly = false;
  let lineCount = 0;
  let gutterMarkers: EditorGitMarkers | null = null;
  let markerVersion = 0;
  let renderedMarkerVersion = -1;
  let applying = false;
  const contentListeners = new Set<() => void>();
  const selectionListeners = new Set<() => void>();
  const scrollListeners = new Set<() => void>();
  const saveListeners = new Set<() => void>();

  function emitContent(): void {
    if (applying) return;
    renderContent();
    for (const listener of contentListeners) listener();
  }

  function emitSelection(): void {
    const value = input.value;
    const start = offsetToPosition(value, input.selectionStart);
    posEl.textContent = `Ln ${start.line}, Col ${start.column}`;
    for (const listener of selectionListeners) listener();
  }

  function renderGutter(): void {
    const count = Math.max(1, input.value.split('\n').length);
    const added = new Set<number>();
    const modified = new Set<number>();
    const deleted = new Set<number>();
    for (const item of gutterMarkers?.added ?? []) for (let i = item.startLine; i <= item.endLine; i++) added.add(i);
    for (const item of gutterMarkers?.modified ?? []) for (let i = item.startLine; i <= item.endLine; i++) modified.add(i);
    for (const item of gutterMarkers?.deleted ?? []) deleted.add(item.line);
    if (count === lineCount && markerVersion === renderedMarkerVersion) return;
    if (count === lineCount) {
      for (const [index, node] of [...gutter.children].entries()) {
        const line = index + 1;
        node.className = `winc-line${added.has(line) ? ' added' : modified.has(line) ? ' modified' : deleted.has(line) ? ' deleted' : ''}`;
      }
      renderedMarkerVersion = markerVersion;
      return;
    }
    const parts: string[] = [];
    for (let line = 1; line <= count; line++) {
      const mark = added.has(line) ? ' added' : modified.has(line) ? ' modified' : deleted.has(line) ? ' deleted' : '';
      parts.push(`<div class="winc-line${mark}">${line}</div>`);
    }
    gutter.innerHTML = parts.join('');
    lineCount = count;
    renderedMarkerVersion = markerVersion;
  }

  function renderContent(): void {
    const value = input.value;
    const plainMode = value.length > HIGHLIGHT_LIMIT;
    root.classList.toggle('is-plain', plainMode);
    highlightEl.innerHTML = plainMode ? plain(value) : highlight(value, language);
    input.style.height = 'auto';
    input.style.height = `${Math.max(scroll.clientHeight, input.scrollHeight)}px`;
    renderGutter();
  }

  function setSelectionText(start: number, end: number): void {
    input.setSelectionRange(start, end);
    input.focus();
    emitSelection();
  }

  function replaceRange(start: number, end: number, text: string): void {
    const value = input.value;
    input.value = value.slice(0, start) + text + value.slice(end);
    setSelectionText(start + text.length, start + text.length);
    emitContent();
  }

  function findMatches(query: string): number[] {
    if (!query) return [];
    const haystack = input.value.toLowerCase();
    const needle = query.toLowerCase();
    const result: number[] = [];
    let index = haystack.indexOf(needle);
    while (index !== -1 && result.length < 5000) {
      result.push(index);
      index = haystack.indexOf(needle, index + needle.length);
    }
    return result;
  }

  function updateFindCount(): void {
    const matches = findMatches(queryInput.value);
    const current = matches.filter(index => index <= input.selectionStart).length;
    countEl.textContent = queryInput.value ? `${current}/${matches.length}` : '';
    countEl.dataset.empty = String(Boolean(queryInput.value) && matches.length === 0);
  }

  function findNext(backward: boolean): void {
    const query = queryInput.value;
    if (!query) return;
    const matches = findMatches(query);
    if (!matches.length) { updateFindCount(); return; }
    const cursor = input.selectionStart;
    const target = backward
      ? [...matches].reverse().find(index => index + query.length <= cursor) ?? matches.at(-1)!
      : matches.find(index => index >= cursor) ?? matches[0]!;
    setSelectionText(target, target + query.length);
    updateFindCount();
  }

  function toggleFind(show = true, focusQuery = true): void {
    findBar.hidden = !show;
    if (show) {
      queryInput.value = input.value.slice(input.selectionStart, input.selectionEnd).slice(0, 200);
      updateFindCount();
      if (focusQuery) queryInput.focus();
    } else {
      queryInput.placeholder = FIND_PLACEHOLDER;
      input.focus();
    }
  }

  function indentSelection(direction: 1 | -1): void {
    const value = input.value;
    const start = value.lastIndexOf('\n', input.selectionStart - 1) + 1;
    const endIndex = input.selectionEnd > input.selectionStart && value[input.selectionEnd - 1] === '\n'
      ? input.selectionEnd - 1 : input.selectionEnd;
    const end = value.indexOf('\n', endIndex) === -1 ? value.length : value.indexOf('\n', endIndex);
    const block = value.slice(start, end);
    const lines = block.split('\n');
    const next = lines.map(line => direction > 0 ? '  ' + line : line.replace(/^ {1,2}|^\t/, '')).join('\n');
    replaceRange(start, end, next);
    setSelectionText(start, start + next.length);
  }

  function toggleComment(): void {
    const value = input.value;
    const prefix = /python|shell|bash|sh|yaml|yml|toml|ruby/i.test(language) ? '# ' : '// ';
    const start = value.lastIndexOf('\n', input.selectionStart - 1) + 1;
    const endFound = value.indexOf('\n', input.selectionEnd);
    const end = endFound === -1 ? value.length : endFound;
    const lines = value.slice(start, end).split('\n');
    const allCommented = lines.every(line => !line.trim() || line.trimStart().startsWith(prefix.trim()));
    const next = lines.map(line => {
      if (!line.trim()) return line;
      return allCommented ? line.replace(new RegExp(`^(\\s*)${prefix.trim()} ?`), '$1') : line.replace(/^(\s*)/, `$1${prefix}`);
    }).join('\n');
    replaceRange(start, end, next);
    setSelectionText(start, start + next.length);
  }

  const onInput = () => emitContent();
  const onSelect = () => { updateFindCount(); emitSelection(); };
  const onScroll = () => {
    gutter.scrollTop = scroll.scrollTop;
    for (const listener of scrollListeners) listener();
  };
  const onKeyDown = (event: KeyboardEvent) => {
    if (event.isComposing || event.key === 'Process') return;
    const mod = event.ctrlKey || event.metaKey;
    if (mod && event.key.toLowerCase() === 's') {
      event.preventDefault();
      for (const listener of saveListeners) listener();
      options.onSave?.();
      return;
    }
    if (mod && event.key.toLowerCase() === 'f') {
      event.preventDefault();
      queryInput.placeholder = FIND_PLACEHOLDER;
      toggleFind();
      return;
    }
    if (mod && event.key.toLowerCase() === 'g') {
      event.preventDefault();
      toggleFind(true, false);
      queryInput.value = '';
      countEl.textContent = '';
      queryInput.placeholder = '输入行号后回车跳转';
      queryInput.focus();
      return;
    }
    if (event.key === 'Escape' && !findBar.hidden) {
      event.preventDefault();
      toggleFind(false);
      return;
    }
    if (readOnly) return;
    if (event.key === 'Tab') {
      event.preventDefault();
      indentSelection(event.shiftKey ? -1 : 1);
      return;
    }
    if (mod && event.key === '/') {
      event.preventDefault();
      toggleComment();
      return;
    }
    if (event.key === 'Enter' && !mod) {
      const before = input.value.slice(0, input.selectionStart);
      const lineStart = before.lastIndexOf('\n') + 1;
      const indent = before.slice(lineStart).match(/^\s*/)?.[0] ?? '';
      if (indent) {
        event.preventDefault();
        const extra = /[{(\[]\s*$/.test(before) ? '  ' : '';
        replaceRange(input.selectionStart, input.selectionEnd, `\n${indent}${extra}`);
      }
      return;
    }
  };
  const onFindClick = (event: MouseEvent) => {
    const target = event.target as Element;
    if (target.closest('[data-winc-find-close]')) { toggleFind(false); return; }
    if (target.closest('[data-winc-prev]')) { findNext(true); return; }
    if (target.closest('[data-winc-next]')) { findNext(false); return; }
    const query = queryInput.value;
    const matches = findMatches(query);
    if (target.closest('[data-winc-replace-one]')) {
      const match = matches.find(index => index >= input.selectionStart) ?? matches[0];
      if (match !== undefined && query) replaceRange(match, match + query.length, replaceInput.value);
      updateFindCount();
      return;
    }
    if (target.closest('[data-winc-replace-all]')) {
      if (!query) return;
      const next = input.value.split(query).join(replaceInput.value);
      input.value = next;
      emitContent();
      updateFindCount();
    }
  };
  const onFindKey = (event: KeyboardEvent) => {
    if (event.key === 'Escape') {
      event.preventDefault();
      toggleFind(false);
      return;
    }
    if (event.key === 'Enter') {
      event.preventDefault();
      if (/^\d+$/.test(queryInput.value.trim())) {
        const offset = positionToOffset(input.value, Number(queryInput.value.trim()), 1);
        setSelectionText(offset, offset);
        toggleFind(false);
        return;
      }
      findNext(event.shiftKey);
    }
  };
  const onQueryInput = () => updateFindCount();
  const observer = new ResizeObserver(() => {
    input.style.height = 'auto';
    input.style.height = `${Math.max(scroll.clientHeight, input.scrollHeight)}px`;
  });
  observer.observe(scroll);

  input.addEventListener('input', onInput);
  input.addEventListener('select', onSelect);
  input.addEventListener('click', onSelect);
  input.addEventListener('keyup', onSelect);
  input.addEventListener('keydown', onKeyDown);
  scroll.addEventListener('scroll', onScroll);
  findBar.addEventListener('click', onFindClick);
  queryInput.addEventListener('keydown', onFindKey);
  queryInput.addEventListener('input', onQueryInput);
  renderContent();
  emitSelection();

  return {
    element: mount,
    getValue: () => input.value,
    setValue(value: string) {
      if (input.value === value) return;
      applying = true;
      input.value = value;
      renderContent();
      applying = false;
      emitSelection();
    },
    clear() {
      applying = true;
      input.value = '';
      renderContent();
      applying = false;
    },
    setReadOnly(next: boolean) {
      readOnly = next;
      input.readOnly = next;
      root.classList.toggle('is-readonly', next);
    },
    setWrap(next: boolean) {
      root.classList.toggle('is-wrap', next);
      renderContent();
    },
    setLanguage(next: string) {
      language = next || 'plaintext';
      langEl.textContent = language;
      renderContent();
    },
    setGitMarkers(markers: EditorGitMarkers | null) {
      gutterMarkers = markers;
      markerVersion++;
      renderGutter();
    },
    getSelection(): EditorSelection | null {
      const start = input.selectionStart;
      const end = input.selectionEnd;
      const a = offsetToPosition(input.value, start);
      const b = offsetToPosition(input.value, end);
      return {
        startLineNumber: a.line,
        startColumn: a.column,
        endLineNumber: b.line,
        endColumn: b.column,
        isEmpty: () => start === end,
        getText: () => input.value.slice(start, end),
      };
    },
    setSelection(range: EditorRange) {
      const start = positionToOffset(input.value, range.startLineNumber, range.startColumn);
      const end = positionToOffset(input.value, range.endLineNumber, range.endColumn);
      setSelectionText(start, end);
    },
    revealLine(line: number) {
      const top = Math.max(0, (line - 3) * Math.round(options.fontSize * LINE_HEIGHT_RATIO));
      scroll.scrollTop = top;
      gutter.scrollTop = top;
    },
    getScrollTop: () => scroll.scrollTop,
    setScrollTop(top: number) {
      scroll.scrollTop = top;
      gutter.scrollTop = top;
    },
    saveViewState: () => ({
      start: input.selectionStart,
      end: input.selectionEnd,
      top: scroll.scrollTop,
      left: scroll.scrollLeft,
    }),
    restoreViewState(state: unknown) {
      const saved = state as { start?: number; end?: number; top?: number; left?: number } | null;
      if (!saved) return;
      const max = input.value.length;
      input.setSelectionRange(Math.min(saved.start ?? 0, max), Math.min(saved.end ?? 0, max));
      scroll.scrollTop = saved.top ?? 0;
      scroll.scrollLeft = saved.left ?? 0;
      gutter.scrollTop = scroll.scrollTop;
      emitSelection();
    },
    layout: () => {
      input.style.height = 'auto';
      input.style.height = `${Math.max(scroll.clientHeight, input.scrollHeight)}px`;
    },
    focus: () => input.focus(),
    onDidChangeContent(listener) {
      contentListeners.add(listener);
      return { dispose: () => contentListeners.delete(listener) };
    },
    onDidChangeCursorSelection(listener) {
      selectionListeners.add(listener);
      return { dispose: () => selectionListeners.delete(listener) };
    },
    onDidScrollChange(listener) {
      scrollListeners.add(listener);
      return { dispose: () => scrollListeners.delete(listener) };
    },
    onSave(listener) {
      saveListeners.add(listener);
      return { dispose: () => saveListeners.delete(listener) };
    },
    dispose() {
      observer.disconnect();
      input.removeEventListener('input', onInput);
      input.removeEventListener('select', onSelect);
      input.removeEventListener('click', onSelect);
      input.removeEventListener('keyup', onSelect);
      input.removeEventListener('keydown', onKeyDown);
      scroll.removeEventListener('scroll', onScroll);
      findBar.removeEventListener('click', onFindClick);
      queryInput.removeEventListener('keydown', onFindKey);
      queryInput.removeEventListener('input', onQueryInput);
      contentListeners.clear();
      selectionListeners.clear();
      scrollListeners.clear();
      saveListeners.clear();
      mount.innerHTML = '';
    },
  };
}
