import {html} from './html.js';
import {renderCommitGraphHtml, type GitCommitEntry} from './project-git-graph.js';
import {
  filterWorktreeAgents,
  renderWorktreesTabHtml,
  type GitAgentCandidate,
  type GitWorktreeListPayload,
} from './project-git-worktrees.js';

export type GitFileEntry = {
  path: string;
  status: string;
  origPath?: string;
};

export type GitBranchEntry = {
  name: string;
  sha: string;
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
  openDiff(path: string, scope: 'staged' | 'unstaged' | 'untracked' | 'conflict'): Promise<void>;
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
    onCloseDiff?: () => void;
    onCountChange?: (count: number) => void;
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
      <button type="button" class="git-subtab" role="tab" aria-selected="false" data-git-tab="history">历史</button>
      <button type="button" class="git-subtab" role="tab" aria-selected="false" data-git-tab="worktrees">工作树</button>
    </div>
    <div class="git-pane-banner" data-git-banner role="alert" hidden></div>
    <div class="git-pane-body" data-git-body>
      <p class="file-tree-empty">请先选择项目后管理 Git 源代码</p>
    </div>
    <section class="git-diff-preview" data-git-diff-preview aria-label="Git 差异预览">
      <div class="file-preview-empty">选择变更文件查看差异</div>
    </section>
  `;

  const branchPill = host.querySelector<HTMLElement>('[data-git-branch-pill]')!;
  const bannerEl = host.querySelector<HTMLElement>('[data-git-banner]')!;
  const bodyEl = host.querySelector<HTMLElement>('[data-git-body]')!;
  const diffEl = host.querySelector<HTMLElement>('[data-git-diff-preview]')!;
  const subtabButtons = [...host.querySelectorAll<HTMLButtonElement>('[data-git-tab]')];

  if (options.previewHost) options.previewHost.after(diffEl);

  let projectId = '';
  let open = false;
  let reopenAfterDiff = false;
  let activeTab: 'changes' | 'branches' | 'history' | 'worktrees' = 'changes';
  let status: GitStatusPayload | null = null;
  let commits: GitCommitEntry[] | null = null;
  let worktreesData: GitWorktreeListPayload | null = null;
  let worktreeAgents: GitAgentCandidate[] = [];
  let selectedWorktreeAgentId = 'assistant';
  let newWorktreeBranch = '';
  let currentDiff: GitDiffPayload | null = null;
  let selectedKey = '';
  let commitMessage = '';
  let newBranchName = '';
  let bannerText = '';
  let bannerKind: 'error' | 'info' = 'info';
  let busy = false;
  let statusGen = 0;
  let writeGen = 0;
  let logGen = 0;
  let diffGen = 0;
  let worktreeGen = 0;
  let suggestGen = 0;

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
          <button type="button" class="git-file-open" data-git-diff-path="${escapeAttr(item.path)}" data-git-diff-scope="${scope}" title="${escapeAttr(item.origPath ? `${item.origPath} → ${item.path}` : item.path)}">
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
    const branches = status.branches ?? [];

    if (activeTab === 'changes') {
      const canSuggest = status.canWrite && !busy && staged.length > 0;
      const canCommit =
        status.canWrite && !busy && !status.truncated && staged.length > 0 && conflicts.length === 0 && commitMessage.trim().length > 0;
      const groups =
        renderFileGroup('冲突', 'conflict', conflicts, status.canWrite) +
        renderFileGroup('已暂存的更改', 'staged', staged, status.canWrite) +
        renderFileGroup('更改', 'unstaged', changes, status.canWrite) +
        renderFileGroup('未跟踪的文件', 'untracked', untracked, status.canWrite);

      const commitMarkup =
        html`<form class="git-commit-box" data-git-commit-form><textarea class="git-commit-input" data-git-commit-message rows="2" maxlength="5000" placeholder="提交说明（仅提交已暂存更改）" aria-label="提交说明" ` +
        (status.canWrite ? '' : 'disabled') +
        html`>${commitMessage}</textarea><div class="git-commit-actions"><button type="button" class="outline-button git-suggest-btn" data-git-suggest-commit ` +
        (canSuggest ? '' : 'disabled') +
        `>生成提交建议</button><button type="submit" class="primary-button git-commit-btn" data-git-commit ` +
        (canCommit ? '' : 'disabled') +
        `>${staged.length ? `提交已暂存 (${staged.length})` : '仅提交已暂存'}</button></div></form>` +
        (status.truncated
          ? '<p class="git-note is-warn">变更文件超过 500 项，存在未展示文件，为防误提交已禁用工作台提交；请对已展示项分批处理或使用终端。</p>'
          : '') +
        (groups || '<p class="file-tree-empty">工作区干净，暂无未提交变更</p>');
      bodyEl.innerHTML = commitMarkup;
      return;
    }

    if (activeTab === 'branches') {
      const branchRows = branches
        .map(
          b => `<div class="git-branch-row ${b.current ? 'is-current' : ''}">
            <div class="git-branch-meta">
              <strong class="git-branch-name">${escapeText(b.name)}</strong>
              <small>${escapeText(b.sha)}</small>
            </div>
            ${
              b.current
                ? '<span class="git-current-tag">当前</span>'
                : `<button type="button" class="outline-button git-branch-switch" data-git-switch-branch="${escapeAttr(b.name)}" ${status?.canWrite && !busy ? '' : 'disabled'}>切换</button>`
            }
          </div>`,
        )
        .join('');

      const branchMarkup =
        (status.dirty ? '<p class="git-note is-warn">工作区存在未提交或未跟踪的改动，切换或新建切换分支将被拒绝。</p>' : '') +
        '<form class="git-branch-form" data-git-branch-form>' +
        html`<input type="text" class="git-branch-input" data-git-new-branch maxlength="100" placeholder="新分支名，如 feat/demo" aria-label="新分支名" value="${newBranchName}" ` +
        (status.canWrite ? '' : 'disabled') +
        '><button type="submit" class="outline-button" data-git-create-branch ' +
        (status.canWrite && !busy ? '' : 'disabled') +
        '>创建并切换</button></form><div class="git-branch-list">' +
        (branchRows || '<p class="file-tree-empty">空仓库，完成首次提交后将显示本地分支</p>') +
        '</div>';
      bodyEl.innerHTML = branchMarkup;
      return;
    }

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

  function renderDiff() {
    if (!currentDiff) {
      diffEl.innerHTML = '<div class="file-preview-empty">选择变更文件查看差异</div>';
      return;
    }
    const d = currentDiff;
    const meta = `${scopeLabels[d.scope]}${d.binary ? ' · 二进制文件' : ''}${d.truncated ? ' · 差异过长已截断' : ''}`;
    const content = d.binary
      ? '<div class="file-preview-empty">二进制文件暂不支持文本差异预览</div>'
      : !d.diff
        ? '<div class="file-preview-empty">暂无差异内容</div>'
        : `<div class="file-preview-code-wrap git-diff-code-wrap"><pre class="git-diff-code">${renderDiffLines(d.diff)}</pre></div>`;

    diffEl.innerHTML = html`<header class="file-preview-head">
      <div class="file-preview-meta">
        <strong class="file-preview-path" title="${d.path}">${d.path}</strong>
        <small>${meta}</small>
      </div>
      <div class="file-preview-actions">
        <button type="button" class="file-tree-tool" data-git-diff-close aria-label="关闭差异预览" title="关闭差异预览">
          <svg class="icon" aria-hidden="true"><use href="#icon-close"/></svg>
        </button>
      </div>
    </header>` + content;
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
      status = next;
      updateBadge();
      renderBody();
      if (activeTab === 'history' && status.isRepo) {
        void loadHistory();
      } else if (activeTab === 'worktrees' && status.isRepo) {
        void loadWorktrees();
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

  async function openDiff(filePath: string, scope: 'staged' | 'unstaged' | 'untracked' | 'conflict') {
    if (!projectId) return;
    const id = projectId;
    const gen = ++diffGen;
    selectedKey = `${scope}:${filePath}`;
    currentDiff = null;
    options.onDiffOpen?.(scope, filePath);
    if (window.innerWidth < WIDE_BREAKPOINT) {
      if (open) reopenAfterDiff = true;
      open = false;
      syncVisibility();
    }
    renderBody();
    diffEl.innerHTML = '<div class="file-preview-empty">正在读取差异…</div>';
    try {
      const data = await requestJson<GitDiffPayload>(
        `/api/projects/${encodeURIComponent(id)}/git/diff?path=${encodeURIComponent(filePath)}&scope=${encodeURIComponent(scope)}`,
      );
      if (id !== projectId || gen !== diffGen) return;
      currentDiff = data;
      renderDiff();
    } catch (error) {
      if (id !== projectId || gen !== diffGen) return;
      currentDiff = null;
      diffEl.innerHTML = html`<div class="file-preview-empty">${error instanceof Error ? error.message : String(error)}</div>`;
    }
  }

  function closeDiff() {
    diffGen++;
    selectedKey = '';
    currentDiff = null;
    renderDiff();
    if (reopenAfterDiff) {
      reopenAfterDiff = false;
      if (window.innerWidth < WIDE_BREAKPOINT && !open) {
        open = true;
        syncVisibility();
      }
    }
    renderBody();
    options.onCloseDiff?.();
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
      statusGen++;
      status = latest;
      updateBadge();
    }
  }

  host.addEventListener('click', event => {
    const target = event.target as Element;

    const tabBtn = target.closest<HTMLButtonElement>('[data-git-tab]');
    if (tabBtn) {
      const nextTab = tabBtn.dataset.gitTab as 'changes' | 'branches' | 'history' | 'worktrees';
      if (nextTab !== activeTab) {
        activeTab = nextTab;
        setBanner('');
        renderBody();
        if (activeTab === 'history' && status?.isRepo) {
          void loadHistory();
        } else if (activeTab === 'worktrees' && status?.isRepo) {
          void loadWorktrees();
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

    const diffBtn = target.closest<HTMLButtonElement>('[data-git-diff-path]');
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
        statusGen++;
        status = next;
        updateBadge();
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
        statusGen++;
        status = next;
        updateBadge();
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
      });
    }
  });

  host.addEventListener('input', event => {
    const target = event.target as HTMLElement;
    if (target.matches('[data-git-commit-message]')) {
      commitMessage = (target as HTMLTextAreaElement).value;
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
    }
  });

  host.addEventListener('change', event => {
    const target = event.target as HTMLElement;
    if (target.matches('[data-git-worktree-agent]')) {
      selectedWorktreeAgentId = (target as HTMLSelectElement).value || 'assistant';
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
        statusGen++;
        status = result.status;
        commitMessage = '';
        commits = null;
        updateBadge();
        setBanner('已提交已暂存更改', 'info');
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

  diffEl.addEventListener('click', event => {
    const target = event.target as Element;
    if (target.closest('[data-git-diff-close]')) {
      closeDiff();
    }
  });

  document.addEventListener('apix:snapshot', ((event: CustomEvent<{data?: {agentConnections?: GitAgentCandidate[]}}>) => {
    const connections = event.detail?.data?.agentConnections;
    if (!Array.isArray(connections)) return;
    worktreeAgents = filterWorktreeAgents(connections);
    if (selectedWorktreeAgentId !== 'assistant' && !worktreeAgents.some(a => a.id === selectedWorktreeAgentId)) {
      selectedWorktreeAgentId = 'assistant';
    }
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
      selectedKey = '';
      commitMessage = '';
      newBranchName = '';
      newWorktreeBranch = '';
      bannerText = '';
      busy = false;
      options.onCountChange?.(0);
      options.onCloseDiff?.();
      renderDiff();
      renderBody();
      if (projectId) void refresh();
    },
    setOpen(nextOpen: boolean) {
      reopenAfterDiff = false;
      open = nextOpen;
      syncVisibility();
      if (open && projectId) void refresh();
    },
    isOpen() {
      return open;
    },
    toggle() {
      controller.setOpen(!open);
    },
    refresh,
    openDiff,
    closeDiff,
  };

  syncVisibility();
  renderBody();
  return controller;
}
