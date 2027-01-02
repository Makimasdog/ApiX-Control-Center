import {
  languageFromPath,
  loadMonaco,
  readEditorFontOptions,
  type MonacoApi,
  type MonacoDecorationsCollection,
  type MonacoEditorInstance,
  type MonacoModel,
} from './monaco-loader.js';
import { EMPTY_GIT_MARKERS, type EditorGitMarkers, type EditorRange, type EditorSelection, type EditorSurface, type SurfaceOptions } from './editor-surface.js';

export { readEditorFontOptions };

export function monacoLanguage(path: string): string {
  return languageFromPath(path);
}

export async function createMonacoSurface(
  mount: HTMLElement,
  options: SurfaceOptions,
  hooks: {
    selectionActions?: Array<{ id: string; label: string }>;
    onSelectionAction?: (id: string) => void;
    onSave?: () => void;
  } = {},
): Promise<EditorSurface> {
  const api = await loadMonaco();
  const editor = api.editor.create(mount, {
    theme: 'apix-dynamic',
    fontFamily: options.fontFamily,
    fontSize: options.fontSize,
    automaticLayout: false,
    folding: true,
    showFoldingControls: 'mouseover',
    lineNumbers: 'on',
    minimap: { enabled: false },
    wordWrap: 'off',
    scrollBeyondLastLine: false,
    renderLineHighlight: 'line',
    bracketPairColorization: { enabled: true },
    tabSize: 2,
  });
  let model: MonacoModel = api.editor.createModel('', 'plaintext');
  editor.setModel(model);
  const decorations: MonacoDecorationsCollection = editor.createDecorationsCollection([]);
  let language = 'plaintext';
  let attached = true;
  const contentListeners = new Set<() => void>();
  const selectionListeners = new Set<() => void>();
  const scrollListeners = new Set<() => void>();
  const saveListeners = new Set<() => void>();
  const emitSave = () => {
    for (const listener of saveListeners) listener();
    hooks.onSave?.();
  };
  const subContent = model.onDidChangeContent(() => {
    for (const listener of contentListeners) listener();
  });
  let subSelection = editor.onDidChangeCursorSelection(() => {
    for (const listener of selectionListeners) listener();
  });
  const subScroll = editor.onDidScrollChange(() => {
    for (const listener of scrollListeners) listener();
  });

  const actionDisposables = (hooks.selectionActions ?? []).map((action, index) =>
    editor.addAction({
      id: `apix.selection.${action.id}`,
      label: `ApiX：${action.label}`,
      contextMenuGroupId: 'apix',
      contextMenuOrder: index + 1,
      precondition: 'editorHasSelection',
      run(ed: MonacoEditorInstance) {
        const sel = ed.getSelection();
        const current = ed.getModel();
        if (sel && current && !sel.isEmpty()) hooks.onSelectionAction?.(action.id);
      },
    }),
  );
  actionDisposables.push(editor.addAction({
    id: 'apix.file.save',
    label: 'ApiX：保存文件',
    keybindings: [api.KeyMod.CtrlCmd | api.KeyCode.KeyS],
    run() {
      emitSave();
    },
  }));

  function wrapSelection(selection: ReturnType<MonacoEditorInstance['getSelection']>): EditorSelection | null {
    if (!selection) return null;
    return {
      startLineNumber: selection.startLineNumber,
      startColumn: selection.startColumn,
      endLineNumber: selection.endLineNumber,
      endColumn: selection.endColumn,
      isEmpty: () => selection.isEmpty(),
      getText: () => model.getValueInRange(selection),
    };
  }

  return {
    element: mount,
    getValue: () => model.getValue(),
    setValue(value: string) {
      if (!attached) {
        editor.setModel(model);
        attached = true;
      }
      if (model.getValue() === value) return;
      model.setValue(value);
    },
    clear() {
      if (!attached) return;
      attached = false;
      model.setValue('');
      editor.setModel(null);
    },
    setReadOnly(readOnly: boolean) {
      editor.updateOptions({ readOnly });
    },
    setWrap(wrap: boolean) {
      editor.updateOptions({ wordWrap: wrap ? 'on' : 'off' });
    },
    setLanguage(next: string) {
      const target = next || 'plaintext';
      if (language === target) return;
      language = target;
      api.editor.setModelLanguage(model, target);
    },
    setGitMarkers(markers: EditorGitMarkers | null) {
      const items = markers ?? EMPTY_GIT_MARKERS;
      const RangeCtor = api.Range;
      const list: Array<{ range: unknown; options: Record<string, unknown> }> = [];
      for (const item of items.added) {
        list.push({ range: new RangeCtor(item.startLine, 1, item.endLine, 1), options: { isWholeLine: true, linesDecorationsClassName: 'apix-git-added' } });
      }
      for (const item of items.modified) {
        list.push({ range: new RangeCtor(item.startLine, 1, item.endLine, 1), options: { isWholeLine: true, linesDecorationsClassName: 'apix-git-modified' } });
      }
      for (const item of items.deleted) {
        list.push({ range: new RangeCtor(item.line, 1, item.line, 1), options: { isWholeLine: true, linesDecorationsClassName: 'apix-git-deleted' } });
      }
      decorations.set(list);
    },
    getSelection: () => wrapSelection(editor.getSelection()),
    setSelection(range: EditorRange) {
      editor.setSelection(range);
    },
    revealLine(line: number) {
      editor.revealLineInCenter(line);
    },
    getScrollTop: () => editor.getScrollTop(),
    setScrollTop(top: number) {
      editor.setScrollTop(top);
    },
    saveViewState: () => editor.saveViewState(),
    restoreViewState(state: unknown) {
      if (state) editor.restoreViewState(state);
    },
    layout: () => editor.layout(),
    focus: () => editor.focus(),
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
      subContent.dispose();
      subSelection.dispose();
      subScroll.dispose();
      for (const action of actionDisposables) action.dispose();
      contentListeners.clear();
      selectionListeners.clear();
      scrollListeners.clear();
      saveListeners.clear();
      model.dispose();
      editor.dispose();
    },
  };
}
