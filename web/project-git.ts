import {html} from './html.js';
import {isReaderPreviewPath, mountFileReader, readerKindFromPath} from './file-reader.js';
import {draftStore} from './workspace-continuity.js';
import {renderCommitGraphHtml, type GitCommitEntry} from './project-git-graph.js';
import {
  filterWorktreeAgents,
  renderWorktreesTabHtml,
  type GitAgentCandidate,
  type GitWorktreeListPayload,
} from './project-git-worktrees.js';
import {mountProjectGitSync} from './project-git-sync.js';
import {mountProjectGitHub} from './project-github.js';
import {
  type GitConflictPayload,
  type GitMergeConfirmTarget,
  type GitMergeResult,
  type GitStashEntry,
  renderBranchesWithMerge,
  renderConflictResolver,
  renderMergeInProgressBox,
  renderStashesTab,
} from './project-git-stash-merge.js';

export type GitFileEntry = {
  path: string;
  status: string;
  origPath?: string;
};

export type GitBranchEntry = {
  name: string;
  sha: string;
  oid?: string;
  current: boolean;
};

export type GitStatusPayload = {
  projectId: string;
  isRepo: boolean;
  reason?: 'not_repo' | 'parent_repo';
  error?: string;
  canWrite: boolean;
  unborn?: boolean;
  detached?: boolean;
  branch?: string | null;
  head?: string | null;
  dirty?: boolean;
  truncated?: boolean;
  stateToken?: string;
  conflicts?: GitFileEntry[];
  staged?: GitFileEntry[];
  changes?: GitFileEntry[];
  untracked?: GitFileEntry[];
  branches?: GitBranchEntry[];
  merging?: boolean;
  mergeHead?: string | null;
  mergeMessage?: string | null;
  stashes?: GitStashEntry[];
};

export type GitDiffPayload = {
  projectId: string;
  path: string;
  scope: 'staged' | 'unstaged' | 'untracked' | 'conflict';
  binary: boolean;
  truncated: boolean;
  diff: string;
};

export type ProjectGitController = {
  setProject(projectId: string): void;
  setOpen(open: boolean): void;
  isOpen(): boolean;
  toggle(): void;
  refresh(): Promise<void>;
  fileSaved(id: string, path: string): void;
  openDiff(path: string, scope: 'staged' | 'unstaged' | 'untracked' | 'conflict', restore?: boolean): Promise<void>;
  closeDiff(): void;
};

const WIDE_BREAKPOINT = 1201;

const scopeLabels: Record<'staged' | 'unstaged' | 'untracked' | 'conflict', string> = {
  staged: '已暂存',
  unstaged: '工作区更改',
  untracked: '未跟踪',
  conflict: '冲突',
};

function escapeText(value: string): string {
  return value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
}

function escapeAttr(value: string): string {
  return escapeText(value).replaceAll('"', '&quot;');
}

function splitNameDir(filePath: string): {name: string; dir: string} {
  const idx = filePath.lastIndexOf('/');
  if (idx === -1) return {name: filePath, dir: ''};
  return {name: filePath.slice(idx + 1), dir: filePath.slice(0, idx)};
}

function renderDiffLines(diff: string): string {
  return diff
    .split(/\r?\n/)
    .map(line => {
      let cls = 'is-context';
      if (line.startsWith('@@')) cls = 'is-hunk';
      else if (line.startsWith('+++') || line.startsWith('---') || line.startsWith('diff ') || line.startsWith('index ')) cls = 'is-meta';
      else if (line.startsWith('+')) cls = 'is-add';
      else if (line.startsWith('-')) cls = 'is-del';
      return `<span class="git-diff-line ${cls}">${escapeText(line)}</span>`;
    })
    .join('\n');
}

export function mountProjectGit(
  host: HTMLElement,
  options: {
    previewHost?: HTMLElement;
    onToggleChange?: (open: boolean) => void;
    onDiffOpen?: (scope: string, path: string) => void;
    onCloseDiff?: (key?: string) => void;
    onCountChange?: (count: number) => void;
    onDiffRestoreFailed?: (scope: string, path: string, message: string) => void;
    onDiffScroll?: (scope: string, path: string, scrollTop: number) => void;
    getDiffScroll?: (scope: string, path: string) => number;
    onAgentBrief?: (detail: {projectId: string; agentId: string; prompt: string}) => void;
  } = {},
): ProjectGitController {
  host.innerHTML = html`
    <div class="workspace-files-bar git-pane-bar">
      <div class="git-pane-head-left">
        <svg class="icon" aria-hidden="true"><use href="#icon-git-branch"/></svg>
        <span class="git-pane-title">源代码管理</span>
        <span class="git-branch-pill" data-git-branch-pill hidden></span>
      </div>
      <div class="workspace-files-window-actions">
        <button type="button" class="files-bar-btn" data-git-refresh aria-label="刷新 Git 状态" title="刷新 Git 状态">
          <svg class="icon" aria-hidden="true"><use href="#icon-clock"/></svg>
        </button>
        <button type="button" class="files-bar-btn" data-git-close aria-label="收起源代码管理" title="收起源代码管理">
          <svg class="icon" aria-hidden="true"><use href="#icon-close"/></svg>
        </button>
      </div>
    </div>
    <div class="git-subtabs" role="tablist" aria-label="源代码管理视图">
      <button type="button" class="git-subtab is-active" role="tab" aria-selected="true" data-git-tab="changes">变更</button>
      <button type="button" class="git-subtab" role="tab" aria-selected="false" data-git-tab="branches">分支</button>
      <button type="button" class="git-subtab" role="tab" aria-selected="false" data-git-tab="stashes">储藏</button>
      <button type="button" class="git-subtab" role="tab" aria-selected="false" data-git-tab="history">历史</button>
      <button type="button" class="git-subtab" role="tab" aria-selected="false" data-git-tab="worktrees">工作树</button>
      <button type="button" class="git-subtab" role="tab" aria-selected="false" data-git-tab="github">GitHub</button>
    </div>
    <div class="git-pane-banner" data-git-banner role="alert" hidden></div>
    <section class="git-sync-section" data-git-sync-section hidden aria-label="Git 远程同步"></section>
    <div class="git-pane-body" data-git-body>
      <p class="file-tree-empty">请先选择项目后管理 Git 源代码</p>
    </div>
    <div class="git-pane-body git-gh-pane" data-git-github-body hidden aria-label="GitHub 协作"></div>
    <section class="git-diff-preview" data-git-diff-preview aria-label="Git 差异预览">
      <div class="file-preview-empty">选择变更文件查看差异</div>
    </section>
  `;

  const branchPill = host.querySelector<HTMLElement>('[data-git-branch-pill]')!;
  const bannerEl = host.querySelector<HTMLElement>('[data-git-banner]')!;
  const syncEl = host.querySelector<HTMLElement>('[data-git-sync-section]')!;
  const bodyEl = host.querySelector<HTMLElement>('[data-git-body]')!;
  const githubEl = host.querySelector<HTMLElement>('[data-git-github-body]')!;
  const diffEl = host.querySelector<HTMLElement>('[data-git-diff-preview]')!;
  const gitReaderWrap = document.createElement('div');
  gitReaderWrap.className = 'git-reader-slot';
  const gitReader = mountFileReader(gitReaderWrap);
  const subtabButtons = [...host.querySelectorAll<HTMLButtonElement>('[data-git-tab]')];

  if (options.previewHost) options.previewHost.after(diffEl);

  let projectId = '';
  let open = false;
  let reopenAfterDiff = false;
  let activeTab: 'changes' | 'branches' | 'stashes' | 'history' | 'worktrees' | 'github' = 'changes';
  let status: GitStatusPayload | null = null;
  let commits: GitCommitEntry[] | null = null;
  let worktreesData: GitWorktreeListPayload | null = null;
  let worktreeAgents: GitAgentCandidate[] = [];
  let selectedWorktreeAgentId = 'assistant';
  let newWorktreeBranch = '';
  let currentDiff: GitDiffPayload | null = null;
  let currentConflict: GitConflictPayload | null = null;
  let conflictDraft = '';
  let selectedKey = '';
  let commitMessage = '';
  let newBranchName = '';
  let confirmMergeTarget: GitMergeConfirmTarget | null = null;
  let mergeMessage = '';
  let stashMessage = '';
  let stashIncludeUntracked = false;
  let bannerText = '';
  let bannerKind: 'error' | 'info' = 'info';
  let busy = false;
  let statusGen = 0;
  let writeGen = 0;
  let logGen = 0;
  let diffGen = 0;
  let worktreeGen = 0;
  let suggestGen = 0;

  const syncController = mountProjectGitSync(syncEl, {
    onSynced: () => {
      commits = null;
      void refresh();
    },
    onBanner: (text, kind) => {
      setBanner(text, kind);
    },
  });

  const githubController = mountProjectGitHub(githubEl, {
    onBanner: (text, kind) => {
      setBanner(text, kind);
    },
    onBranchChanged: () => {
      commits = null;
      void refresh();
    },
    onAgentBrief: options.onAgentBrief,
  });

  function syncVisibility() {
    host.hidden = !open;
    options.onToggleChange?.(open);
  }

  function updateBadge() {
    if (!status?.isRepo) {
      options.onCountChange?.(0);
      return;
    }
    const total =
      (status.conflicts?.length ?? 0) +
      (status.staged?.length ?? 0) +
      (status.changes?.length ?? 0) +
      (status.untracked?.length ?? 0);
    options.onCountChange?.(total);
  }

  function setBanner(text: string, kind: 'error' | 'info' = 'error') {
    bannerText = text;
    bannerKind = kind;
    renderBanner();
  }

  function renderBanner() {
    if (bannerText) {
      bannerEl.hidden = false;
      bannerEl.dataset.kind = bannerKind;
      bannerEl.textContent = bannerText;
      return;
    }
    if (status?.isRepo && !status.canWrite) {
      bannerEl.hidden = false;
      bannerEl.dataset.kind = 'info';
      bannerEl.textContent = '当前项目为只读或逐次确认模式，仅支持查看；写入需「自动执行」权限';
      return;
    }
    bannerEl.hidden = true;
    bannerEl.textContent = '';
  }

  function renderHeader() {
    branchPill.dataset.head = status?.isRepo && !status.detached ? status.head?.slice(0, 7) ?? '' : '';
    if (!projectId || !status) {
      branchPill.hidden = true;
      branchPill.textContent = '';
      return;
    }
    branchPill.hidden = false;
    if (!status.isRepo) {
      branchPill.textContent = status.reason === 'parent_repo' ? '受限目录' : '非仓库';
      return;
    }
    branchPill.textContent = status.branch || (status.detached ? `分离 HEAD (${status.head?.slice(0, 7) ?? ''})` : '空仓库');
  }

  function renderFileGroup(
    title: string,
    scope: 'staged' | 'unstaged' | 'untracked' | 'conflict',
    items: GitFileEntry[],
    canWrite: boolean,
  ): string {
    if (!items.length) return '';
    const batchBtn =
      scope === 'staged'
        ? `<button type="button" class="git-group-btn" data-git-unstage-all ${canWrite && !busy ? '' : 'disabled'}>全部取消</button>`
        : scope === 'unstaged' || scope === 'untracked'
          ? `<button type="button" class="git-group-btn" data-git-stage-all="${scope}" ${canWrite && !busy ? '' : 'disabled'}>全部暂存</button>`
          : '';
    const rows = items
      .map(item => {
        const key = `${scope}:${item.path}`;
        const {name, dir} = splitNameDir(item.path);
        const actionBtn =
          scope === 'staged'
            ? `<button type="button" class="git-row-action" data-git-unstage="${escapeAttr(item.path)}" data-git-unstage-orig="${escapeAttr(item.origPath ?? '')}" title="取消暂存" aria-label="取消暂存 ${escapeAttr(item.path)}" ${canWrite && !busy ? '' : 'disabled'}>−</button>`
            : `<button type="button" class="git-row-action" data-git-stage="${escapeAttr(item.path)}" title="暂存" aria-label="暂存 ${escapeAttr(item.path)}" ${canWrite && !busy ? '' : 'disabled'}>+</button>`;
        return `<div class="git-file-row ${selectedKey === key ? 'is-selected' : ''}" data-git-row="${escapeAttr(key)}">
          <button type="button" class="git-file-open" aria-label="查看差异 ${escapeAttr(item.path)}" data-git-diff-path="${escapeAttr(item.path)}" data-git-diff-scope="${scope}" title="查看差异 · ${escapeAttr(item.origPath ? `${item.origPath} → ${item.path}` : item.path)}">
            <span class="git-file-name">${escapeText(name)}</span>
            ${dir ? `<span class="git-file-dir">${escapeText(dir)}</span>` : ''}
          </button>
          <span class="git-status-badge" data-status="${escapeAttr(item.status)}">${escapeText(item.status)}</span>
          ${actionBtn}
        </div>`;
      })
      .join('');
    return `<section class="git-group" data-git-group="${scope}">
      <header class="git-group-head">
        <span class="git-group-title">${title} <em>${items.length}</em></span>
        ${batchBtn}
      </header>
      <div class="git-group-list">${rows}</div>
    </section>`;
  }

  function renderBody() {
    renderHeader();
    renderBanner();
    for (const btn of subtabButtons) {
      const active = btn.dataset.gitTab === activeTab;
      btn.classList.toggle('is-active', active);
      btn.setAttribute('aria-selected', String(active));
    }

    if (!projectId) {
      bodyEl.innerHTML = '<p class="file-tree-empty">请先选择项目后管理 Git 源代码</p>';
      return;
    }
    if (!status) {
      bodyEl.innerHTML = '<p class="file-tree-empty">正在读取 Git 状态…</p>';
      return;
    }
    if (!status.isRepo) {
      bodyEl.innerHTML = html`<div class="git-empty-state">
        <p>${status.error ?? '当前项目不是 Git 仓库'}</p>
        <button type="button" class="outline-button" data-git-refresh>重新检查</button>
      </div>`;
      return;
    }

    const conflicts = status.conflicts ?? [];
    const staged = status.staged ?? [];
    const changes = status.changes ?? [];
    const untracked = status.untracked ?? [];

    if (activeTab === 'changes') {
      commitMessage = draftStore.get('git-commit', projectId, 'default');
      const canSuggest = status.canWrite && !busy && staged.length > 0;
      const canCommit =
        status.canWrite && !busy && !status.truncated && staged.length > 0 && conflicts.length === 0 && commitMessage.trim().length > 0;
      const groups =
        renderFileGroup('冲突', 'conflict', conflicts, status.canWrite) +
        renderFileGroup('已暂存的更改', 'staged', staged, status.canWrite) +
        renderFileGroup('更改', 'unstaged', changes, status.canWrite) +
        renderFileGroup('未跟踪的文件', 'untracked', untracked, status.canWrite);

      const mergeBox = renderMergeInProgressBox(status, mergeMessage, busy);
      const commitMarkup = status.merging
        ? mergeBox
        : html`<form class="git-commit-box" data-git-commit-form><textarea class="git-commit-input" data-git-commit-message rows="2" maxlength="5000" placeholder="提交说明（仅提交已暂存更改）" aria-label="提交说明" ` +
          (status.canWrite ? '' : 'disabled') +
          html`>${commitMessage}</textarea><div class="git-commit-actions"><button type="button" class="outline-button git-suggest-btn" data-git-suggest-commit ` +
          (canSuggest ? '' : 'disabled') +
          `>生成提交建议</button><button type="submit" class="primary-button git-commit-btn" data-git-commit ` +
          (canCommit ? '' : 'disabled') +
          `>${staged.length ? `提交已暂存 (${staged.length})` : '仅提交已暂存'}</button></div></form>`;
      bodyEl.innerHTML =
        commitMarkup +
        (status.truncated
          ? '<p class="git-note is-warn">变更文件超过 500 项，存在未展示文件，为防误提交已禁用工作台提交；请对已展示项分批处理或使用终端。</p>'
          : '') +
        (groups || '<p class="file-tree-empty">工作区干净，暂无未提交变更</p>');
      return;
    }

    if (activeTab === 'branches') {
      const branchMarkup = renderBranchesWithMerge(status, newBranchName, confirmMergeTarget, busy);
      bodyEl.innerHTML = branchMarkup;
      return;
    }

    if (activeTab === 'stashes') {
      const stashMarkup = renderStashesTab(status, stashMessage, stashIncludeUntracked, busy);
      bodyEl.innerHTML = stashMarkup;
      return;
    }

    if (activeTab === 'github') {
      bodyEl.hidden = true;
      githubEl.hidden = false;
      githubController.render();
      return;
    }
    bodyEl.hidden = false;
    githubEl.hidden = true;

    if (activeTab === 'worktrees') {
      bodyEl.innerHTML = renderWorktreesTabHtml({
        currentProjectId: projectId,
        data: worktreesData,
        agents: worktreeAgents,
        selectedAgentId: selectedWorktreeAgentId,
        newWorktreeBranch,
        busy,
      });
      return;
    }

    if (commits === null) {
      bodyEl.innerHTML = '<p class="file-tree-empty">正在读取提交历史…</p>';
      return;
    }
    if (!commits.length) {
      bodyEl.innerHTML = '<p class="file-tree-empty">空仓库，暂无提交历史</p>';
      return;
    }
    bodyEl.innerHTML = renderCommitGraphHtml(commits);
  }

  function detachGitReader() {
    gitReader.setTarget(null);
    gitReaderWrap.remove();
    diffEl.classList.remove('has-file-reader');
  }

  function diffMarkupFor(d: GitDiffPayload): string {
    if (d.binary) return '<div class="file-preview-empty">该文件为二进制文件，没有文本差异；请切换到「预览」查看内容。</div>';
    if (!d.diff) return '<div class="file-preview-empty">暂无差异内容</div>';
    return `<div class="file-preview-code-wrap git-diff-code-wrap"><pre class="git-diff-code">${renderDiffLines(d.diff)}</pre></div>`;
  }

  function renderDiff() {
    if (currentConflict) {
      detachGitReader();
      const conflictMarkup = renderConflictResolver(currentConflict, conflictDraft, Boolean(status?.canWrite), busy);
      diffEl.innerHTML = conflictMarkup;
      return;
    }
    if (!currentDiff) {
      detachGitReader();
      diffEl.innerHTML = '<div class="file-preview-empty">选择变更文件查看差异</div>';
      return;
    }
    const d = currentDiff;
    const meta = `${scopeLabels[d.scope]}${d.binary ? ' · 二进制文件' : ''}${d.truncated ? ' · 差异过长已截断' : ''}`;
    const headerMarkup = html`<header class="file-preview-head">
      <div class="file-preview-meta">
        <strong class="file-preview-path" title="${d.path}">${d.path}</strong>
        <small>${meta}</small>
      </div>
      <div class="file-preview-actions">
        <button type="button" class="file-tree-tool" data-git-diff-close aria-label="关闭差异预览" title="关闭差异预览">
          <svg class="icon" aria-hidden="true"><use href="#icon-close"/></svg>
        </button>
      </div>
    </header>`;

    // 预览型文件与二进制文件默认进入内置阅读器，并显式区分「预览 / 差异」；普通文本保持原纯 diff。
    if (d.binary || isReaderPreviewPath(d.path)) {
      diffEl.classList.add('has-file-reader');
      diffEl.innerHTML = headerMarkup;
      diffEl.append(gitReaderWrap);
      // 同路径等长改写时 Git 状态可能不变，每次接受的新差异都要刷新阅读器。
      gitReader.setTarget({
        source: { type: 'git', projectId, path: d.path, scope: d.scope },
        showDiff: true,
        defaultMode: readerKindFromPath(d.path) === 'markdown' ? 'diff' : 'preview',
        cacheKey: String(diffGen),
        renderDiff(container) {
          container.innerHTML = diffMarkupFor(d);
        },
      });
      return;
    }

    detachGitReader();
    diffEl.innerHTML = headerMarkup + diffMarkupFor(d);
  }

  async function requestJson<T>(url: string, body?: unknown): Promise<T> {
    const response = await fetch(
      url,
      body === undefined
        ? {}
        : {
            method: 'POST',
            headers: {'Content-Type': 'application/json'},
            body: JSON.stringify(body),
          },
    );
    const data = await response.json();
    if (!response.ok) {
      throw new Error(typeof data?.error === 'string' ? data.error : 'Git 请求失败');
    }
    return data as T;
  }

  function scopeEntries(s: GitStatusPayload, scope: GitDiffPayload['scope']): GitFileEntry[] {
    if (scope === 'staged') return s.staged ?? [];
    if (scope === 'unstaged') return s.changes ?? [];
    if (scope === 'untracked') return s.untracked ?? [];
    return s.conflicts ?? [];
  }

  function syncOpenDiff(prevToken?: string) {
    if (!currentDiff || !status?.isRepo) return;
    const {path, scope} = currentDiff;
    if (scope === 'conflict') return;
    if (scopeEntries(status, scope).some(item => item.path === path)) {
      if (prevToken && prevToken !== status.stateToken) void loadDiff(path, scope);
      return;
    }
    if (scope !== 'staged' && (status.staged ?? []).some(item => item.path === path)) {
      const prevKey = selectedKey;
      selectedKey = `staged:${path}`;
      if (prevKey) options.onCloseDiff?.(prevKey);
      options.onDiffOpen?.('staged', path);
      void loadDiff(path, 'staged');
      return;
    }
    if (scope === 'staged') {
      const fallback = (status.changes ?? []).some(item => item.path === path)
        ? 'unstaged'
        : (status.untracked ?? []).some(item => item.path === path)
          ? 'untracked'
          : null;
      if (fallback) {
        const prevKey = selectedKey;
        selectedKey = `${fallback}:${path}`;
        if (prevKey) options.onCloseDiff?.(prevKey);
        options.onDiffOpen?.(fallback, path);
        void loadDiff(path, fallback);
        return;
      }
    }
    closeDiff();
  }

  async function refresh() {
    if (!projectId) {
      status = null;
      renderBody();
      updateBadge();
      return;
    }
    const id = projectId;
    const gen = ++statusGen;
    try {
      const next = await requestJson<GitStatusPayload>(`/api/projects/${encodeURIComponent(id)}/git/status`);
      if (id !== projectId || gen !== statusGen) return;
      const prevToken = status?.stateToken;
      status = next;
      commitMessage = draftStore.get('git-commit', id, 'default');
      updateBadge();
      renderBody();
      syncOpenDiff(prevToken);
      void syncController.refresh();
      if (activeTab === 'history' && status.isRepo) {
        void loadHistory();
      } else if (activeTab === 'worktrees' && status.isRepo) {
        void loadWorktrees();
      } else if (activeTab === 'github') {
        void githubController.refresh();
      }
    } catch (error) {
      if (id !== projectId || gen !== statusGen) return;
      setBanner(error instanceof Error ? error.message : String(error), 'error');
      renderBody();
    }
  }

  async function loadHistory() {
    if (!projectId || !status?.isRepo) return;
    const id = projectId;
    const gen = ++logGen;
    commits = null;
    if (activeTab === 'history') renderBody();
    try {
      const data = await requestJson<{projectId: string; commits: GitCommitEntry[]}>(`/api/projects/${encodeURIComponent(id)}/git/log?limit=40`);
      if (id !== projectId || gen !== logGen) return;
      commits = Array.isArray(data.commits) ? data.commits : [];
      if (activeTab === 'history') renderBody();
    } catch (error) {
      if (id !== projectId || gen !== logGen) return;
      commits = [];
      setBanner(error instanceof Error ? error.message : String(error), 'error');
      if (activeTab === 'history') renderBody();
    }
  }

  async function loadWorktrees() {
    if (!projectId || !status?.isRepo) return;
    const id = projectId;
    const gen = ++worktreeGen;
    worktreesData = null;
    if (activeTab === 'worktrees') renderBody();
    try {
      const data = await requestJson<GitWorktreeListPayload>(`/api/projects/${encodeURIComponent(id)}/worktrees`, {action: 'list'});
      if (id !== projectId || gen !== worktreeGen) return;
      worktreesData = data;
      if (activeTab === 'worktrees') renderBody();
    } catch (error) {
      if (id !== projectId || gen !== worktreeGen) return;
      worktreesData = {trees: [], canWrite: false};
      setBanner(error instanceof Error ? error.message : String(error), 'error');
      if (activeTab === 'worktrees') renderBody();
    }
  }

  async function openConflict(filePath: string, restore = false) {
    if (!projectId) return;
    const id = projectId;
    const gen = ++diffGen;
    selectedKey = `conflict:${filePath}`;
    currentDiff = null;
    currentConflict = null;
    options.onDiffOpen?.('conflict', filePath);
    if (window.innerWidth < WIDE_BREAKPOINT) {
      if (open) reopenAfterDiff = true;
      open = false;
      syncVisibility();
    }
    renderBody();
    diffEl.innerHTML = '<div class="file-preview-empty">正在读取冲突三方内容…</div>';
    try {
      const data = await requestJson<GitConflictPayload>(
        `/api/projects/${encodeURIComponent(id)}/git/conflict?path=${encodeURIComponent(filePath)}`,
      );
      if (id !== projectId || gen !== diffGen) return;
      currentConflict = data;
      conflictDraft = data.workingContent;
      renderDiff();
    } catch (error) {
      if (id !== projectId || gen !== diffGen) return;
      currentConflict = null;
      const message = error instanceof Error ? error.message : String(error);
      if (restore) {
        selectedKey = '';
        options.onDiffRestoreFailed?.('conflict', filePath, message);
        return;
      }
      diffEl.innerHTML = html`<div class="file-preview-empty">${message}</div>`;
    }
  }

  async function openDiff(filePath: string, scope: 'staged' | 'unstaged' | 'untracked' | 'conflict', restore = false) {
    if (scope === 'conflict') {
      await openConflict(filePath, restore);
      return;
    }
    if (!projectId) return;
    selectedKey = `${scope}:${filePath}`;
    currentDiff = null;
    currentConflict = null;
    options.onDiffOpen?.(scope, filePath);
    if (!restore && window.innerWidth < WIDE_BREAKPOINT) {
      if (open) reopenAfterDiff = true;
      open = false;
      syncVisibility();
    }
    renderBody();
    diffEl.innerHTML = '<div class="file-preview-empty">正在读取差异…</div>';
    await loadDiff(filePath, scope, restore);
  }

  async function loadDiff(filePath: string, scope: 'staged' | 'unstaged' | 'untracked', restore = false) {
    const id = projectId;
    const gen = ++diffGen;
    try {
      const data = await requestJson<GitDiffPayload>(
        `/api/projects/${encodeURIComponent(id)}/git/diff?path=${encodeURIComponent(filePath)}&scope=${encodeURIComponent(scope)}`,
      );
      if (id !== projectId || gen !== diffGen) return;
      if (restore && !data.diff && !data.binary) {
        selectedKey = '';
        renderBody();
        renderDiff();
        options.onDiffRestoreFailed?.(scope, filePath, '差异已不存在');
        return;
      }
      currentDiff = data;
      renderDiff();
      const savedTop = options.getDiffScroll?.(scope, filePath) ?? 0;
      if (savedTop > 0) {
        const scroller = diffEl.querySelector<HTMLElement>('.git-diff-code-wrap');
        if (scroller) scroller.scrollTop = Math.min(savedTop, Math.max(0, scroller.scrollHeight - scroller.clientHeight));
      }
    } catch (error) {
      if (id !== projectId || gen !== diffGen) return;
      currentDiff = null;
      const msg = error instanceof Error ? error.message : String(error);
      if (restore) {
        selectedKey = '';
        renderBody();
        renderDiff();
        options.onDiffRestoreFailed?.(scope, filePath, msg);
        return;
      }
      diffEl.innerHTML = html`<div class="file-preview-empty">${msg}</div>`;
    }
  }

  function closeDiff() {
    const closedKey = selectedKey;
    diffGen++;
    selectedKey = '';
    currentDiff = null;
    currentConflict = null;
    conflictDraft = '';
    renderDiff();
    if (reopenAfterDiff) {
      reopenAfterDiff = false;
      if (window.innerWidth < WIDE_BREAKPOINT && !open) {
        open = true;
        syncVisibility();
      }
    }
    renderBody();
    options.onCloseDiff?.(closedKey || undefined);
  }

  async function runWriteAction(fn: (ctx: {id: string; wGen: number}) => Promise<void>) {
    if (!projectId || busy) return;
    const id = projectId;
    const wGen = ++writeGen;
    busy = true;
    setBanner('');
    renderBody();
    try {
      await fn({id, wGen});
    } catch (error) {
      if (id !== projectId || wGen !== writeGen) return;
      setBanner(error instanceof Error ? error.message : String(error), 'error');
    } finally {
      if (id === projectId && wGen === writeGen) {
        busy = false;
        renderBody();
      }
    }
  }

  async function runBatchedPaths(id: string, wGen: number, endpoint: 'stage' | 'unstage', paths: string[]) {
    let latest: GitStatusPayload | null = null;
    for (let i = 0; i < paths.length; i += 200) {
      const chunk = paths.slice(i, i + 200);
      const next = await requestJson<GitStatusPayload>(`/api/projects/${encodeURIComponent(id)}/git/${endpoint}`, {paths: chunk});
      if (id !== projectId || wGen !== writeGen) return;
      latest = next;
    }
    if (latest) {
      const prevToken = status?.stateToken;
      statusGen++;
      status = latest;
      updateBadge();
      syncOpenDiff(prevToken);
    }
  }

  host.addEventListener('click', event => {
    const target = event.target as Element;

    const tabBtn = target.closest<HTMLButtonElement>('[data-git-tab]');
    if (tabBtn) {
      const nextTab = tabBtn.dataset.gitTab as 'changes' | 'branches' | 'stashes' | 'history' | 'worktrees' | 'github';
      if (nextTab !== activeTab) {
        activeTab = nextTab;
        setBanner('');
        renderBody();
        if (activeTab === 'history' && status?.isRepo) {
          void loadHistory();
        } else if (activeTab === 'worktrees' && status?.isRepo) {
          void loadWorktrees();
        } else if (activeTab === 'github' && projectId) {
          void githubController.refresh();
        }
      }
      return;
    }

    if (target.closest('[data-git-suggest-commit]')) {
      const sGen = ++suggestGen;
      void runWriteAction(async ({id, wGen}) => {
        const result = await requestJson<{empty: boolean; suggestion: string}>(
          `/api/projects/${encodeURIComponent(id)}/git/commit-suggestion`,
          {},
        );
        if (id !== projectId || wGen !== writeGen || sGen !== suggestGen) return;
        if (result.empty || !result.suggestion) {
          setBanner('当前没有已暂存更改，请先暂存后再生成建议', 'error');
          return;
        }
        commitMessage = result.suggestion;
        if (id) draftStore.set('git-commit', id, 'default', commitMessage);
        setBanner('已根据暂存内容在本地生成提交建议，可编辑后手动提交', 'info');
      });
      return;
    }

    const switchProjectBtn = target.closest<HTMLButtonElement>('[data-git-worktree-switch]');
    if (switchProjectBtn) {
      const targetId = switchProjectBtn.dataset.gitWorktreeSwitch ?? '';
      if (targetId) {
        document.dispatchEvent(new CustomEvent('apix:select-project', {detail: targetId}));
      }
      return;
    }

    const importTreeBtn = target.closest<HTMLButtonElement>('[data-git-worktree-import]');
    if (importTreeBtn) {
      const key = importTreeBtn.dataset.gitWorktreeImport ?? '';
      if (!key) return;
      void runWriteAction(async ({id, wGen}) => {
        await requestJson<{id: string}>(`/api/projects/${encodeURIComponent(id)}/worktrees`, {action: 'import', key});
        if (id !== projectId || wGen !== writeGen) return;
        await loadWorktrees();
        setBanner('已导入独立工作树为项目', 'info');
      });
      return;
    }

    const bindTreeBtn = target.closest<HTMLButtonElement>('[data-git-worktree-bind]');
    if (bindTreeBtn) {
      const key = bindTreeBtn.dataset.gitWorktreeBind ?? '';
      const tree = worktreesData?.trees.find(t => t.key === key);
      if (!tree) return;
      const agentId = selectedWorktreeAgentId;
      void runWriteAction(async ({id, wGen}) => {
        const targetId = tree.projectId
          ? tree.projectId
          : (await requestJson<{id: string}>(`/api/projects/${encodeURIComponent(id)}/worktrees`, {action: 'import', key})).id;
        if (id !== projectId || wGen !== writeGen) return;
        document.dispatchEvent(new CustomEvent('apix:bind-agent-project', {detail: {projectId: targetId, agentId}}));
        setBanner('已为所选 Agent 绑定工作树项目（未自动启动付费任务）', 'info');
      });
      return;
    }

    if (target.closest('[data-git-close]')) {
      controller.setOpen(false);
      return;
    }

    if (target.closest('[data-git-refresh]')) {
      setBanner('');
      void refresh();
      return;
    }

    const diffBtn = target.closest<HTMLButtonElement>('[data-git-diff-path]') ??
      (!target.closest('button') ? target.closest('[data-git-row]')?.querySelector<HTMLButtonElement>('[data-git-diff-path]') : null);
    if (diffBtn) {
      const path = diffBtn.dataset.gitDiffPath ?? '';
      const scope = (diffBtn.dataset.gitDiffScope ?? 'unstaged') as 'staged' | 'unstaged' | 'untracked' | 'conflict';
      void openDiff(path, scope);
      return;
    }

    const stageBtn = target.closest<HTMLButtonElement>('[data-git-stage]');
    if (stageBtn) {
      const filePath = stageBtn.dataset.gitStage ?? '';
      void runWriteAction(async ({id, wGen}) => {
        const next = await requestJson<GitStatusPayload>(`/api/projects/${encodeURIComponent(id)}/git/stage`, {paths: [filePath]});
        if (id !== projectId || wGen !== writeGen) return;
        const prevToken = status?.stateToken;
        statusGen++;
        status = next;
        updateBadge();
        syncOpenDiff(prevToken);
      });
      return;
    }

    const unstageBtn = target.closest<HTMLButtonElement>('[data-git-unstage]');
    if (unstageBtn) {
      const filePath = unstageBtn.dataset.gitUnstage ?? '';
      const origPath = unstageBtn.dataset.gitUnstageOrig ?? '';
      const paths = origPath && origPath !== filePath ? [filePath, origPath] : [filePath];
      void runWriteAction(async ({id, wGen}) => {
        const next = await requestJson<GitStatusPayload>(`/api/projects/${encodeURIComponent(id)}/git/unstage`, {paths});
        if (id !== projectId || wGen !== writeGen) return;
        const prevToken = status?.stateToken;
        statusGen++;
        status = next;
        updateBadge();
        syncOpenDiff(prevToken);
      });
      return;
    }

    const stageAllBtn = target.closest<HTMLButtonElement>('[data-git-stage-all]');
    if (stageAllBtn && status) {
      const scope = stageAllBtn.dataset.gitStageAll;
      const list = scope === 'untracked' ? (status.untracked ?? []) : (status.changes ?? []);
      const paths = [...new Set(list.map(item => item.path))];
      if (!paths.length) return;
      void runWriteAction(async ({id, wGen}) => {
        await runBatchedPaths(id, wGen, 'stage', paths);
      });
      return;
    }

    if (target.closest('[data-git-unstage-all]') && status) {
      const paths = [...new Set((status.staged ?? []).flatMap(item => (item.origPath ? [item.path, item.origPath] : [item.path])))];
      if (!paths.length) return;
      void runWriteAction(async ({id, wGen}) => {
        await runBatchedPaths(id, wGen, 'unstage', paths);
      });
      return;
    }

    const switchBtn = target.closest<HTMLButtonElement>('[data-git-switch-branch]');
    if (switchBtn) {
      const name = switchBtn.dataset.gitSwitchBranch ?? '';
      void runWriteAction(async ({id, wGen}) => {
        const next = await requestJson<GitStatusPayload>(`/api/projects/${encodeURIComponent(id)}/git/branches`, {action: 'switch', name});
        if (id !== projectId || wGen !== writeGen) return;
        statusGen++;
        status = next;
        commits = null;
        updateBadge();
        void syncController.refresh();
      });
      return;
    }

    const mergeReqBtn = target.closest<HTMLButtonElement>('[data-git-merge-request]');
    if (mergeReqBtn) {
      confirmMergeTarget = {
        branch: mergeReqBtn.dataset.gitMergeRequest ?? '',
        oid: mergeReqBtn.dataset.gitMergeOid ?? '',
      };
      setBanner('');
      renderBody();
      return;
    }

    if (target.closest('[data-git-merge-cancel]')) {
      confirmMergeTarget = null;
      renderBody();
      return;
    }

    const mergeConfirmBtn = target.closest<HTMLButtonElement>('[data-git-merge-confirm]');
    if (mergeConfirmBtn && status) {
      const branch = mergeConfirmBtn.dataset.gitMergeConfirm ?? '';
      const expectedTargetHead = mergeConfirmBtn.dataset.gitMergeOid ?? '';
      const expectedState = status.stateToken;
      void runWriteAction(async ({id, wGen}) => {
        const result = await requestJson<GitMergeResult & {status: GitStatusPayload}>(
          `/api/projects/${encodeURIComponent(id)}/git/merge`,
          {branch, confirm: true, expectedState, expectedTargetHead},
        );
        if (id !== projectId || wGen !== writeGen) return;
        statusGen++;
        status = result.status;
        confirmMergeTarget = null;
        commits = null;
        updateBadge();
        if (result.conflicted) {
          activeTab = 'changes';
          setBanner('合并产生冲突，请在「变更」中打开冲突文件解决后完成合并', 'error');
        } else if (result.alreadyUpToDate) {
          setBanner(`当前分支已包含 ${branch} 的全部更改`, 'info');
        } else {
          setBanner(result.fastForward ? `已完成快进合并：${branch}` : `已完成分支合并：${branch}`, 'info');
        }
        void syncController.refresh();
      });
      return;
    }

    if (target.closest('[data-git-merge-continue]') && status) {
      const expectedState = status.stateToken;
      const msg = mergeMessage;
      void runWriteAction(async ({id, wGen}) => {
        const result = await requestJson<{completed: boolean; status: GitStatusPayload}>(
          `/api/projects/${encodeURIComponent(id)}/git/merge/continue`,
          {message: msg, expectedState},
        );
        if (id !== projectId || wGen !== writeGen) return;
        statusGen++;
        status = result.status;
        mergeMessage = '';
        commits = null;
        updateBadge();
        setBanner('已完成合并提交', 'info');
        void syncController.refresh();
      });
      return;
    }

    const applyStashBtn = target.closest<HTMLButtonElement>('[data-git-stash-apply]');
    if (applyStashBtn && status) {
      const ref = applyStashBtn.dataset.gitStashApply ?? '';
      const expectedHash = applyStashBtn.dataset.gitStashOid ?? '';
      const expectedState = status.stateToken;
      void runWriteAction(async ({id, wGen}) => {
        const result = await requestJson<{applied: boolean; conflicted: boolean; status: GitStatusPayload}>(
          `/api/projects/${encodeURIComponent(id)}/git/stash/apply`,
          {ref, expectedHash, expectedState},
        );
        if (id !== projectId || wGen !== writeGen) return;
        statusGen++;
        status = result.status;
        updateBadge();
        if (result.conflicted) {
          activeTab = 'changes';
          setBanner(`应用储藏 ${ref} 时产生冲突（记录已保留），请在「变更」中解决冲突`, 'error');
        } else {
          setBanner(`已应用储藏 ${ref}（记录已保留）`, 'info');
        }
      });
    }
  });

  host.addEventListener('input', event => {
    const target = event.target as HTMLElement;
    if (target.matches('[data-git-commit-message]')) {
      commitMessage = (target as HTMLTextAreaElement).value;
      if (projectId) draftStore.set('git-commit', projectId, 'default', commitMessage);
      const btn = host.querySelector<HTMLButtonElement>('[data-git-commit]');
      if (btn && status) {
        const stagedCount = status.staged?.length ?? 0;
        const conflictsCount = status.conflicts?.length ?? 0;
        btn.disabled = !(status.canWrite && !busy && !status.truncated && stagedCount > 0 && conflictsCount === 0 && commitMessage.trim().length > 0);
      }
      return;
    }
    if (target.matches('[data-git-new-branch]')) {
      newBranchName = (target as HTMLInputElement).value;
      return;
    }
    if (target.matches('[data-git-worktree-branch]')) {
      newWorktreeBranch = (target as HTMLInputElement).value;
      return;
    }
    if (target.matches('[data-git-merge-message]')) {
      mergeMessage = (target as HTMLInputElement).value;
      return;
    }
    if (target.matches('[data-git-stash-message]')) {
      stashMessage = (target as HTMLInputElement).value;
    }
  });

  host.addEventListener('change', event => {
    const target = event.target as HTMLElement;
    if (target.matches('[data-git-worktree-agent]')) {
      selectedWorktreeAgentId = (target as HTMLSelectElement).value || 'assistant';
      return;
    }
    if (target.matches('[data-git-stash-untracked]')) {
      stashIncludeUntracked = (target as HTMLInputElement).checked;
      renderBody();
    }
  });

  host.addEventListener('submit', event => {
    event.preventDefault();
    const form = event.target as HTMLFormElement;
    if (form.matches('[data-git-commit-form]') && status) {
      const msg = commitMessage;
      const expectedState = status.stateToken;
      void runWriteAction(async ({id, wGen}) => {
        const result = await requestJson<{committed: boolean; status: GitStatusPayload}>(
          `/api/projects/${encodeURIComponent(id)}/git/commit`,
          {message: msg, expectedState},
        );
        if (id !== projectId || wGen !== writeGen) return;
        const prevToken = status?.stateToken;
        statusGen++;
        status = result.status;
        if (draftStore.clear('git-commit', id, 'default', msg)) commitMessage = '';
        else commitMessage = draftStore.get('git-commit', id, 'default');
        commits = null;
        updateBadge();
        syncOpenDiff(prevToken);
        setBanner('已提交已暂存更改', 'info');
        void syncController.refresh();
      });
      return;
    }
    if (form.matches('[data-git-branch-form]')) {
      const name = newBranchName.trim();
      if (!name) {
        setBanner('请输入新分支名称', 'error');
        return;
      }
      void runWriteAction(async ({id, wGen}) => {
        const next = await requestJson<GitStatusPayload>(
          `/api/projects/${encodeURIComponent(id)}/git/branches`,
          {action: 'create', name},
        );
        if (id !== projectId || wGen !== writeGen) return;
        statusGen++;
        status = next;
        newBranchName = '';
        commits = null;
        updateBadge();
        void syncController.refresh();
      });
      return;
    }
    if (form.matches('[data-git-stash-form]') && status) {
      const msg = stashMessage;
      const expectedState = status.stateToken;
      void runWriteAction(async ({id, wGen}) => {
        const result = await requestJson<{saved: boolean; status: GitStatusPayload}>(
          `/api/projects/${encodeURIComponent(id)}/git/stash/save`,
          {message: msg, includeUntracked: stashIncludeUntracked, expectedState},
        );
        if (id !== projectId || wGen !== writeGen) return;
        const prevToken = status?.stateToken;
        statusGen++;
        status = result.status;
        stashMessage = '';
        updateBadge();
        syncOpenDiff(prevToken);
        setBanner('已保存当前更改到储藏区', 'info');
      });
      return;
    }
    if (form.matches('[data-git-worktree-form]')) {
      const branch = newWorktreeBranch.trim();
      if (!branch) {
        setBanner('请输入新工作树分支名称', 'error');
        return;
      }
      void runWriteAction(async ({id, wGen}) => {
        await requestJson<{path: string}>(`/api/projects/${encodeURIComponent(id)}/worktrees`, {action: 'create', branch});
        if (id !== projectId || wGen !== writeGen) return;
        newWorktreeBranch = '';
        await loadWorktrees();
        setBanner(`已创建独立工作树（分支 ${branch}）`, 'info');
      });
    }
  });

  diffEl.addEventListener('input', event => {
    const target = event.target as HTMLElement;
    if (target.matches('[data-git-conflict-editor]')) {
      conflictDraft = (target as HTMLTextAreaElement).value;
    }
  });
  diffEl.addEventListener('scroll', event => {
    const target = event.target;
    if (currentDiff && target instanceof HTMLElement && target.classList.contains('git-diff-code-wrap')) {
      options.onDiffScroll?.(currentDiff.scope, currentDiff.path, target.scrollTop);
    }
  }, {capture: true, passive: true});

  diffEl.addEventListener('click', event => {
    const target = event.target as Element;
    if (target.closest('[data-git-diff-close]')) {
      closeDiff();
      return;
    }
    const pickBtn = target.closest<HTMLButtonElement>('[data-git-conflict-pick]');
    if (pickBtn && currentConflict) {
      const side = pickBtn.dataset.gitConflictPick as 'ours' | 'theirs' | 'base';
      const stage = currentConflict[side];
      if (stage?.exists && !stage.binary && !stage.truncated) {
        conflictDraft = stage.content;
        const editor = diffEl.querySelector<HTMLTextAreaElement>('[data-git-conflict-editor]');
        if (editor) editor.value = conflictDraft;
      }
      return;
    }
    const saveOnly = Boolean(target.closest('[data-git-conflict-save]'));
    const resolveBtn = target.closest('[data-git-conflict-resolve]');
    if ((saveOnly || resolveBtn) && currentConflict) {
      const conflictPath = currentConflict.path;
      const expectedWorkingHash = currentConflict.workingHash;
      const content = conflictDraft;
      const markResolved = Boolean(resolveBtn);
      void runWriteAction(async ({id, wGen}) => {
        const result = await requestJson<{resolved: boolean; markedResolved: boolean; workingHash: string; status: GitStatusPayload}>(
          `/api/projects/${encodeURIComponent(id)}/git/conflict/resolve`,
          {path: conflictPath, content, expectedWorkingHash, markResolved},
        );
        if (id !== projectId || wGen !== writeGen) return;
        statusGen++;
        status = result.status;
        updateBadge();
        if (markResolved) {
          setBanner(`已解决并标记冲突文件：${conflictPath}`, 'info');
          closeDiff();
        } else if (currentConflict) {
          currentConflict = {...currentConflict, workingHash: result.workingHash, workingContent: content};
          setBanner(`已保存冲突文件编辑：${conflictPath}`, 'info');
        }
      });
    }
  });

  document.addEventListener('apix:snapshot', ((event: CustomEvent<{data?: {agentConnections?: GitAgentCandidate[]}}>) => {
    const connections = event.detail?.data?.agentConnections;
    if (!Array.isArray(connections)) return;
    worktreeAgents = filterWorktreeAgents(connections);
    if (selectedWorktreeAgentId !== 'assistant' && !worktreeAgents.some(a => a.id === selectedWorktreeAgentId)) {
      selectedWorktreeAgentId = 'assistant';
    }
    githubController.setAgents(worktreeAgents, selectedWorktreeAgentId);
    if (activeTab === 'worktrees' && open) {
      const select = host.querySelector<HTMLSelectElement>('[data-git-worktree-agent]');
      if (!select) renderBody();
    }
  }) as EventListener);

  const controller: ProjectGitController = {
    setProject(nextProjectId: string) {
      if (nextProjectId === projectId) return;
      projectId = nextProjectId;
      reopenAfterDiff = false;
      statusGen++;
      writeGen++;
      logGen++;
      diffGen++;
      worktreeGen++;
      suggestGen++;
      status = null;
      commits = null;
      worktreesData = null;
      currentDiff = null;
      currentConflict = null;
      conflictDraft = '';
      selectedKey = '';
      commitMessage = projectId ? draftStore.get('git-commit', projectId, 'default') : '';
      newBranchName = '';
      newWorktreeBranch = '';
      confirmMergeTarget = null;
      mergeMessage = '';
      stashMessage = '';
      stashIncludeUntracked = false;
      bannerText = '';
      busy = false;
      options.onCountChange?.(0);
      options.onCloseDiff?.();
      renderDiff();
      renderBody();
      syncController.setProject(projectId);
      githubController.setProject(projectId);
      if (projectId) void refresh();
    },
    setOpen(nextOpen: boolean) {
      reopenAfterDiff = false;
      open = nextOpen;
      syncVisibility();
      if (open && projectId) {
        renderBody();
        void refresh();
      }
    },
    isOpen() {
      return open;
    },
    toggle() {
      controller.setOpen(!open);
    },
    refresh,
    fileSaved(id, path) {
      if (id !== projectId) return;
      void refresh();
      for (const scope of ['unstaged', 'untracked'] as const) {
        if (selectedKey === `${scope}:${path}`) void loadDiff(path, scope);
      }
    },
    openDiff,
    closeDiff,
  };

  syncVisibility();
  renderBody();
  return controller;
}
