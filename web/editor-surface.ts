export type EditorRange = {
  startLineNumber: number;
  startColumn: number;
  endLineNumber: number;
  endColumn: number;
};

export type EditorSelection = EditorRange & {
  isEmpty(): boolean;
  getText(): string;
};

export type EditorGitMarkers = {
  added: Array<{ startLine: number; endLine: number }>;
  modified: Array<{ startLine: number; endLine: number }>;
  deleted: Array<{ line: number }>;
};

export type EditorSurface = {
  readonly element: HTMLElement;
  getValue(): string;
  setValue(value: string): void;
  clear(): void;
  setReadOnly(readOnly: boolean): void;
  setWrap(wrap: boolean): void;
  setLanguage(language: string): void;
  setGitMarkers(markers: EditorGitMarkers | null): void;
  getSelection(): EditorSelection | null;
  setSelection(range: EditorRange): void;
  revealLine(line: number): void;
  getScrollTop(): number;
  setScrollTop(top: number): void;
  saveViewState(): unknown;
  restoreViewState(state: unknown): void;
  layout(): void;
  focus(): void;
  onDidChangeContent(listener: () => void): { dispose(): void };
  onDidChangeCursorSelection(listener: () => void): { dispose(): void };
  onDidScrollChange(listener: () => void): { dispose(): void };
  onSave(listener: () => void): { dispose(): void };
  dispose(): void;
};

export type SurfaceKind = 'monaco' | 'winc';

export type SurfaceOptions = {
  fontFamily: string;
  fontSize: number;
  onSave?: () => void;
};

export const EMPTY_GIT_MARKERS: EditorGitMarkers = { added: [], modified: [], deleted: [] };
