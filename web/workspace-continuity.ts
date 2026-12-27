/**
 * workspace-continuity.ts - 工作台连续性存储（草稿、选中会话、右栏/文件/阅读位置）
 *
 * 设计约束：
 * - 未发队列走 sessionStorage，其余写入走 localStorage 并做异常降级；浏览器禁用或配额满时不阻断业务操作。
 * - 草稿按 scope + projectId + sessionId 隔离；不保存附件内容，不持久化疑似密钥文本。
 * - 仅持久化可安全恢复的标签（chat / file / diff），绝不持久化或自动重启终端。
 */

export type DraftScope = 'assistant' | 'external' | 'git-commit';
export type RightPanelKind = 'none' | 'files' | 'git' | 'process' | 'checkpoints';
export type RestorableTabKind = 'chat' | 'file' | 'diff';

export type RestorableTab = {
  kind: RestorableTabKind;
  id: string;
  title: string;
};

export type WorkspaceProjectState = {
  assistantSessionId: string;
  externalConversationId: string;
  rightPanel: RightPanelKind;
  activeTab: RestorableTab | null;
  openFiles: string[];
  scrollPositions: Record<string, number>;
};

export type DraftPersistResult = {
  persisted: boolean;
  reason?: 'empty' | 'secret' | 'too_large' | 'storage';
};

export type ExternalSnapshotForTarget = {
  conversations?: {id: string; project_id: string; title: string}[];
  tasks?: {id: string; project_id: string; conversation_id: string | null; employee_id: string | null}[];
  agentConnections?: {id: string; backend: string}[];
  taskImports?: {task_id: string}[];
};

export type ExternalTargetCandidate = {
  id: string;
  title: string;
  latestTaskId: string;
};

const DRAFT_PREFIX = 'apix.continuity.draft.v1:';
const STATE_PREFIX = 'apix.continuity.state.v1:';
const MAX_DRAFT_LENGTH = 20_000;
const MAX_OPEN_FILES = 12;
const MAX_SCROLL_ENTRIES = 40;

// 仅在当前页面内保留最近离开的项目，取回后由实时状态接管。
export function createProjectHistory<T>(limit = MAX_OPEN_FILES) {
  const history = new Map<string, T[]>();
  return (from: string, items: T[], to: string) => {
    const restored = history.get(to) ?? [];
    history.delete(to);
    if (from && items.length) history.set(from, items.slice(-limit));
    if (history.size > 20) history.delete(history.keys().next().value!);
    return restored;
  };
}

const SECRET_PATTERNS: RegExp[] = [
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/,
  /\bsk-[A-Za-z0-9_-]{20,}/,
  /\bsk-ant-[A-Za-z0-9_-]{16,}/,
  /\bgh[pousr]_[A-Za-z0-9]{20,}/,
  /\bgithub_pat_[A-Za-z0-9_]{22,}/,
  /\bAIza[0-9A-Za-z_-]{20,}/,
  /\bxox[baprs]-[0-9A-Za-z-]{16,}/,
  /\bAKIA[0-9A-Z]{16}\b/,
  /\bBearer\s+\S+/i,
  /(?:\b|_)(?:api[_-]?key|secret(?:[_-]?key)?|(?:access[_-]?|auth[_-]?|refresh[_-]?)?token|password|passwd)['"]?\s*[:=]\s*\S/i,
];

export function looksLikeSecret(text: string): boolean {
  if (!text) return false;
  return SECRET_PATTERNS.some(pattern => pattern.test(text));
}

export function sanitizeRelativePath(value: string): string {
  const trimmed = value.trim();
  if (!trimmed || trimmed.includes('\0') || trimmed.includes('\\')) return '';
  if (trimmed.startsWith('/') || /^[A-Za-z]:/.test(trimmed)) return '';
  const parts = trimmed.split('/');
  if (parts.some(part => !part || part === '.' || part === '..')) return '';
  return parts.join('/');
}

function defaultStorage(): Storage | null {
  try {
    return typeof localStorage === 'undefined' ? null : localStorage;
  } catch {
    return null;
  }
}

function safeRead(storage: Storage | null, key: string): string | null {
  if (!storage) return null;
  try {
    return storage.getItem(key);
  } catch {
    return null;
  }
}

function safeWrite(storage: Storage | null, key: string, value: string): boolean {
  if (!storage) return false;
  try {
    storage.setItem(key, value);
    return true;
  } catch {
    return false;
  }
}

function safeRemove(storage: Storage | null, key: string): void {
  if (!storage) return;
  try {
    storage.removeItem(key);
  } catch {
    // 忽略浏览器存储不可用错误
  }
}

function normalizeSegment(value: string | undefined, fallback: string): string {
  const trimmed = (value ?? '').trim();
  return trimmed || fallback;
}

export function draftStorageKey(scope: DraftScope, projectId: string, sessionId = ''): string {
  const project = encodeURIComponent(normalizeSegment(projectId, '__global__'));
  const sessionFallback = scope === 'assistant' ? '__blank__' : scope === 'external' ? '__new__' : 'default';
  const session = encodeURIComponent(normalizeSegment(sessionId, sessionFallback));
  return `${DRAFT_PREFIX}${scope}:${project}:${session}`;
}

export function externalDraftId(agentId: string, target: string): string {
  return JSON.stringify([agentId, target]);
}

type FailedDraft = { requestId: string; agentId: string; target: string; text: string };

export function createFailedDraftStore(storage: Storage | null) {
  const memory = new Map<string, FailedDraft[]>();
  const key = (project: string) => 'apix.failedExternal.v1:' + encodeURIComponent(project);
  function safe(item: FailedDraft) {
    return typeof item?.text === 'string' && item.text.length > 0 && item.text.length <= MAX_DRAFT_LENGTH && !looksLikeSecret(item.text)
      && typeof item.requestId === 'string' && typeof item.agentId === 'string' && typeof item.target === 'string';
  }
  function list(project: string): readonly FailedDraft[] {
    if (!memory.has(project)) {
      const raw = safeRead(storage, key(project));
      let items: FailedDraft[] = [];
      if (raw) {
        try {
          const parsed = JSON.parse(raw);
          if (Array.isArray(parsed) && parsed.every(safe)) items = parsed;
          else safeRemove(storage, key(project));
        } catch { safeRemove(storage, key(project)); }
      }
      memory.set(project, items);
    }
    return memory.get(project)!;
  }
  function update(project: string, items: FailedDraft[]) {
    memory.set(project, items);
    const saved = items.filter(safe);
    if (saved.length) return safeWrite(storage, key(project), JSON.stringify(saved));
    safeRemove(storage, key(project));
    return false;
  }
  function add(project: string, item: FailedDraft) {
    return update(project, [...list(project), item]) && safe(item);
  }
  function take(project: string, draftId: string, requestId: string) {
    const items = list(project);
    const item = items.find(i => i.requestId === requestId && externalDraftId(i.agentId, i.target) === draftId);
    if (item) update(project, items.filter(i => i !== item));
    return item?.text;
  }
  return {list, add, take};
}

export const failedDrafts = createFailedDraftStore((() => {
  try { return window.sessionStorage; } catch { return null; }
})());

export function createDraftStore(storage: Storage | null = defaultStorage()) {
  const listeners = new Set<(project: string, id: string, value: string) => void>();
  function onExternalChange(listener: (project: string, id: string, value: string) => void) {
    listeners.add(listener);
    return () => listeners.delete(listener);
  }
  const memory = new Map<string, string>();

  function get(scope: DraftScope, projectId: string, sessionId = ''): string {
    const key = draftStorageKey(scope, projectId, sessionId);
    if (memory.has(key)) return memory.get(key)!;
    const saved = safeRead(storage, key);
    if (typeof saved === 'string' && saved.length > 0 && saved.length <= MAX_DRAFT_LENGTH && !looksLikeSecret(saved)) {
      memory.set(key, saved);
      return saved;
    }
    if (saved !== null) {
      safeRemove(storage, key);
      // 旧版未识别的敏感外部草稿仍允许在本页核对恢复。
      if (scope === 'external' && (sessionId === '' || sessionId === 'dc:new') && saved) {
        memory.set(key, saved);
        return saved;
      }
    }
    return '';
  }

  function set(scope: DraftScope, projectId: string, sessionId: string, value: string): DraftPersistResult {
    const key = draftStorageKey(scope, projectId, sessionId);
    if (scope === 'external') for (const notify of listeners) notify(projectId, sessionId, value);
    if (!value) {
      memory.delete(key);
      safeRemove(storage, key);
      return {persisted: false, reason: 'empty'};
    }
    memory.set(key, value);
    if (value.length > MAX_DRAFT_LENGTH) {
      safeRemove(storage, key);
      return {persisted: false, reason: 'too_large'};
    }
    if (looksLikeSecret(value)) {
      // 曾写入过非敏感文本时，一旦检测到疑似密钥立刻清除本地持久化副本。
      safeRemove(storage, key);
      return {persisted: false, reason: 'secret'};
    }
    const ok = safeWrite(storage, key, value);
    return ok ? {persisted: true} : {persisted: false, reason: 'storage'};
  }

  function clear(scope: DraftScope, projectId: string, sessionId = '', expectedValue?: string): boolean {
    const key = draftStorageKey(scope, projectId, sessionId);
    if (expectedValue !== undefined) {
      const current = memory.has(key) ? memory.get(key)! : safeRead(storage, key) ?? '';
      if (current !== expectedValue) return false;
    }
    set(scope, projectId, sessionId, '');
    return true;
  }

  return {keyFor: draftStorageKey, get, set, clear, onExternalChange};
}

// 旧版两个入口各自保存，且新建草稿没有接收方。只在用户核对后追加到当前输入框。
export function showOldDrafts(container: HTMLElement, input: HTMLTextAreaElement, project: string, agentId: string, target: string, recipient: string) {
  const keys = target.startsWith('thread:') ? [target, 'dc:' + target.slice(7)]
    : target.startsWith('legacy:') ? [target, target.slice(7)] : ['', 'dc:new'];
  keys.forEach((key, index) => {
    const text = draftStore.get('external', project, key);
    if (!text) return;
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'text-action';
    button.dataset.oldDraft = key;
    button.textContent = '找回' + (index ? '直聊页' : '主入口') + '旧草稿';
    button.onclick = () => {
      if (!button.isConnected || !window.confirm('旧草稿的接收方未确认。追加到给 ' + recipient + ' 的输入框？不会自动发送。\n\n' + text)) return;
      const value = input.value ? input.value + '\n' + text : text;
      const saved = draftStore.set('external', project, externalDraftId(agentId, target), value);
      if (saved.persisted) draftStore.clear('external', project, key, text);
      button.remove();
      input.focus();
    };
    container.append(button);
  });
}

function emptyProjectState(): WorkspaceProjectState {
  return {
    assistantSessionId: '',
    externalConversationId: '',
    rightPanel: 'none',
    activeTab: null,
    openFiles: [],
    scrollPositions: {},
  };
}

function normalizeTab(raw: unknown): RestorableTab | null {
  if (!raw || typeof raw !== 'object') return null;
  const item = raw as {kind?: unknown; id?: unknown; title?: unknown};
  // 绝不恢复终端标签，避免刷新后自动重连或重启终端。
  if (item.kind !== 'chat' && item.kind !== 'file' && item.kind !== 'diff') return null;
  const id = typeof item.id === 'string' ? item.id : '';
  const title = typeof item.title === 'string' ? item.title.slice(0, 200) : '';
  if (item.kind === 'file') {
    const safePath = sanitizeRelativePath(id);
    if (!safePath) return null;
    return {kind: 'file', id: safePath, title: title || safePath};
  }
  if (item.kind === 'diff') {
    const sep = id.indexOf(':');
    if (sep <= 0) return null;
    const scope = id.slice(0, sep);
    const safePath = sanitizeRelativePath(id.slice(sep + 1));
    if (!['staged', 'unstaged', 'untracked', 'conflict'].includes(scope) || !safePath) return null;
    return {kind: 'diff', id: `${scope}:${safePath}`, title: title || safePath};
  }
  return {kind: 'chat', id, title: title || '主对话'};
}

function normalizeRightPanel(value: unknown): RightPanelKind {
  return value === 'files' || value === 'git' || value === 'process' || value === 'checkpoints' ? value : 'none';
}

function normalizeProjectState(raw: unknown): WorkspaceProjectState {
  if (!raw || typeof raw !== 'object') return emptyProjectState();
  const item = raw as Record<string, unknown>;
  const openFiles: string[] = [];
  if (Array.isArray(item.openFiles)) {
    for (const candidate of item.openFiles) {
      if (typeof candidate !== 'string') continue;
      const safePath = sanitizeRelativePath(candidate);
      if (safePath && !openFiles.includes(safePath)) openFiles.push(safePath);
      if (openFiles.length >= MAX_OPEN_FILES) break;
    }
  }
  const scrollPositions: Record<string, number> = {};
  if (item.scrollPositions && typeof item.scrollPositions === 'object') {
    for (const [k, v] of Object.entries(item.scrollPositions as Record<string, unknown>)) {
      if (!k || k.length > 300) continue;
      if (typeof v === 'number' && Number.isFinite(v) && v >= 0) {
        scrollPositions[k] = Math.round(v);
      }
    }
  }
  return {
    assistantSessionId: typeof item.assistantSessionId === 'string' ? item.assistantSessionId : '',
    externalConversationId: typeof item.externalConversationId === 'string' ? item.externalConversationId : '',
    rightPanel: normalizeRightPanel(item.rightPanel),
    activeTab: normalizeTab(item.activeTab),
    openFiles,
    scrollPositions,
  };
}

export function createWorkspaceStateStore(storage: Storage | null = defaultStorage()) {
  function keyFor(projectId: string): string {
    return `${STATE_PREFIX}${encodeURIComponent(normalizeSegment(projectId, '__global__'))}`;
  }

  function get(projectId: string): WorkspaceProjectState {
    if (!projectId) return emptyProjectState();
    const raw = safeRead(storage, keyFor(projectId));
    if (!raw) return emptyProjectState();
    try {
      return normalizeProjectState(JSON.parse(raw));
    } catch {
      safeRemove(storage, keyFor(projectId));
      return emptyProjectState();
    }
  }

  function save(projectId: string, state: WorkspaceProjectState): void {
    if (!projectId) return;
    safeWrite(storage, keyFor(projectId), JSON.stringify(normalizeProjectState(state)));
  }

  function patch(projectId: string, partial: Partial<WorkspaceProjectState>): WorkspaceProjectState {
    const next = normalizeProjectState({...get(projectId), ...partial});
    save(projectId, next);
    return next;
  }

  function setRightPanel(projectId: string, panel: RightPanelKind): void {
    if (!projectId) return;
    const current = get(projectId);
    if (current.rightPanel === panel) return;
    current.rightPanel = panel;
    save(projectId, current);
  }

  function setActiveTab(projectId: string, tab: RestorableTab | {kind: string; id: string; title: string} | null): void {
    if (!projectId) return;
    const normalized = tab ? normalizeTab(tab) : null;
    if (tab && !normalized) return; // 忽略终端等不可恢复标签，不覆盖此前可恢复状态。
    const current = get(projectId);
    current.activeTab = normalized;
    if (normalized?.kind === 'file') {
      current.openFiles = [normalized.id, ...current.openFiles.filter(item => item !== normalized.id)].slice(0, MAX_OPEN_FILES);
    }
    save(projectId, current);
  }

  function removeOpenFile(projectId: string, path: string): void {
    if (!projectId) return;
    const safePath = sanitizeRelativePath(path);
    const current = get(projectId);
    current.openFiles = current.openFiles.filter(item => item !== safePath);
    if (current.activeTab?.kind === 'file' && current.activeTab.id === safePath) {
      current.activeTab = null;
    }
    delete current.scrollPositions[`file:${safePath}`];
    save(projectId, current);
  }

  function saveScroll(projectId: string, scrollKey: string, scrollTop: number): void {
    if (!projectId || !scrollKey || !Number.isFinite(scrollTop)) return;
    const rounded = Math.max(0, Math.round(scrollTop));
    const current = get(projectId);
    const entries = Object.entries(current.scrollPositions).filter(([k]) => k !== scrollKey);
    if (rounded > 0) entries.push([scrollKey, rounded]);
    const trimmed = entries.slice(-MAX_SCROLL_ENTRIES);
    current.scrollPositions = Object.fromEntries(trimmed);
    save(projectId, current);
  }

  function getScroll(projectId: string, scrollKey: string): number {
    if (!projectId || !scrollKey) return 0;
    return get(projectId).scrollPositions[scrollKey] ?? 0;
  }

  return {get, patch, setRightPanel, setActiveTab, removeOpenFile, saveScroll, getScroll};
}

/**
 * 仅返回属于同一 projectId 且最新任务由同一 agentId 处理的外部直聊会话，
 * 避免跨项目或跨 Agent 隐式续接。
 */
export function externalTargetCandidates(
  data: ExternalSnapshotForTarget | undefined,
  projectId: string,
  agentId: string,
): ExternalTargetCandidate[] {
  if (!data || !projectId || !agentId) return [];
  const agent = data.agentConnections?.find(a => a.id === agentId);
  if (!agent) return [];
  const imports = new Set((data.taskImports ?? []).map(item => item.task_id));
  const result: ExternalTargetCandidate[] = [];
  for (const conv of data.conversations ?? []) {
    if (conv.project_id !== projectId) continue;
    const tasks = (data.tasks ?? []).filter(t => t.project_id === projectId && t.conversation_id === conv.id);
    const latest = tasks[0];
    if (!latest || latest.employee_id !== agentId) continue;
    if (agent.backend === 'acp' && !imports.has(latest.id)) continue;
    result.push({id: conv.id, title: conv.title || '外部直聊', latestTaskId: latest.id});
  }
  return result;
}

type TabRef = {kind:string; id:string};
export function createSceneStore(storage = defaultStorage()) {
  function read(key:string) {
    try { return JSON.parse(safeRead(storage,key) ?? 'null'); }
    catch { return null; }
  }
  const layoutKey = (project:string) => `apix.workspace.layout.v1:${project}`;
  const cursorKey = (project:string,path:string) => `apix.workspace.cursor.v1:${JSON.stringify([project,path])}`;
  return {
    saveLayout(project:string, tabs:TabRef[], selected:string) {
      if (!project) return;
      const documents = tabs.filter(t=>t.kind!=='terminal').map(({kind,id})=>({kind,id}));
      safeWrite(storage,layoutKey(project),JSON.stringify({tabs:documents,selected:documents.some(t=>`${t.kind}:${t.id}`===selected)?selected:'',terminals:tabs.length-documents.length}));
    },
    layout(project:string) {
      const raw = read(layoutKey(project));
      if (!Array.isArray(raw?.tabs)) return;
      const tabs = new Map<string,RestorableTab>();
      for (const item of raw.tabs) {
        const tab = normalizeTab({kind:item?.kind,id:item?.id});
        if (tab) tabs.set(`${tab.kind}:${tab.id}`,tab);
      }
      return {tabs,selected:tabs.get(raw.selected),terminals:Number.isSafeInteger(raw.terminals)&&raw.terminals>0?Number(raw.terminals):0};
    },
    saveCursor(project:string,path:string,line:number,column:number,top:number) {
      safeWrite(storage,cursorKey(project,path),JSON.stringify({line,column,top}));
    },
    cursor(project:string,path:string) {
      const pos = read(cursorKey(project,path));
      if (Number.isSafeInteger(pos?.line) && pos.line>0 && Number.isSafeInteger(pos.column) && pos.column>0 && Number.isFinite(pos.top) && pos.top>=0) {
        return {line:Number(pos.line),column:Number(pos.column),top:Number(pos.top)};
      }
      return undefined;
    },
    taskBaseline(project:string, entries:[string,string][]) {
      const key = 'apix.workspace.tasks.v1:'+project;
      const previous = read(key);
      safeWrite(storage,key,JSON.stringify(entries));
      if (Array.isArray(previous)) return new Map<string,string>(previous.filter(entry=>Array.isArray(entry)&&entry.length===2));
      return undefined;
    },
  };
}

export const sceneStore = createSceneStore();
export const draftStore = createDraftStore();
export const workspaceStateStore = createWorkspaceStateStore();
