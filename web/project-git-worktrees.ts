export type GitWorktreeEntry = {
  key: string;
  path: string;
  branch?: string;
  head?: string;
  locked: boolean;
  unavailable: boolean;
  dirty?: boolean;
  projectId?: string;
};

export type GitWorktreeListPayload = {
  trees: GitWorktreeEntry[];
  canWrite: boolean;
};

export type GitAgentCandidate = {
  id: string;
  name: string;
  runtime: string;
  available: boolean;
  backend: string;
};

function escapeText(value: string): string {
  return value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
}

function escapeAttr(value: string): string {
  return escapeText(value).replaceAll('"', '&quot;');
}

export function filterWorktreeAgents(connections: GitAgentCandidate[]): GitAgentCandidate[] {
  return connections.filter(a => a.id.startsWith('runtime:') && a.available && a.backend !== 'acp');
}

export function renderWorktreesTabHtml(options: {
  currentProjectId: string;
  data: GitWorktreeListPayload | null;
  agents: GitAgentCandidate[];
  selectedAgentId: string;
  newWorktreeBranch: string;
  busy: boolean;
}): string {
  const {currentProjectId, data, agents, selectedAgentId, newWorktreeBranch, busy} = options;
  if (!data) {
    return '<p class="file-tree-empty">正在读取 Git 工作树…</p>';
  }

  const agentOptions = [
    `<option value="assistant"${selectedAgentId === 'assistant' ? ' selected' : ''}>ApiX 主对话</option>`,
    ...agents.map(
      a => `<option value="${escapeAttr(a.id)}"${selectedAgentId === a.id ? ' selected' : ''}>${escapeText(a.name)}</option>`,
    ),
  ].join('');

  const agentBar = `<div class="git-worktree-agent-box">
    <label class="git-worktree-agent-label">
      <span>目标 Agent</span>
      <select class="git-branch-input git-worktree-agent-select" data-git-worktree-agent ${busy ? 'disabled' : ''}>${agentOptions}</select>
    </label>
    <p class="git-note">为指定 Agent 选择独立工作树时仅切换并预填会话，不会自动启动付费任务。</p>
  </div>`;

  const createForm = data.canWrite
    ? `<form class="git-branch-form" data-git-worktree-form>
        <input type="text" class="git-branch-input" data-git-worktree-branch maxlength="96" placeholder="新工作树分支，如 feat/isolated" aria-label="新工作树分支名" value="${escapeAttr(newWorktreeBranch)}" ${busy ? 'disabled' : ''}>
        <button type="submit" class="outline-button" data-git-worktree-create ${busy ? 'disabled' : ''}>创建工作树</button>
      </form>`
    : '<p class="git-note">创建和导入工作树需要项目「自动执行」完全访问权限。</p>';

  const rows = data.trees
    .map(tree => {
      const isCurrent = Boolean(tree.projectId && tree.projectId === currentProjectId);
      const stateLabel = tree.unavailable ? '不可用' : tree.dirty ? '有改动' : '干净';
      const lockedLabel = tree.locked ? ' · 已锁定' : '';
      const headShort = tree.head ? tree.head.slice(0, 8) : '';
      const title = `${tree.branch || '分离 HEAD'}${headShort ? ` · ${headShort}` : ''}`;

      const actions: string[] = [];
      if (!tree.unavailable) {
        if (tree.projectId) {
          if (!isCurrent) {
            actions.push(
              `<button type="button" class="outline-button git-worktree-btn" data-git-worktree-switch="${escapeAttr(tree.projectId)}" ${busy ? 'disabled' : ''}>切换项目</button>`,
            );
          }
          actions.push(
            `<button type="button" class="primary-button git-worktree-btn" data-git-worktree-bind="${escapeAttr(tree.key)}" ${busy ? 'disabled' : ''}>绑定 Agent</button>`,
          );
        } else if (data.canWrite) {
          actions.push(
            `<button type="button" class="outline-button git-worktree-btn" data-git-worktree-import="${escapeAttr(tree.key)}" ${busy ? 'disabled' : ''}>导入</button>`,
          );
          actions.push(
            `<button type="button" class="primary-button git-worktree-btn" data-git-worktree-bind="${escapeAttr(tree.key)}" ${busy ? 'disabled' : ''}>导入并绑定 Agent</button>`,
          );
        } else {
          actions.push('<span class="git-worktree-ro">未导入</span>');
        }
      }

      return `<article class="git-worktree-row${isCurrent ? ' is-current' : ''}${tree.unavailable ? ' is-unavailable' : ''}" data-git-worktree-key="${escapeAttr(tree.key)}">
        <div class="git-worktree-head">
          <strong class="git-worktree-title">${escapeText(title)}</strong>
          ${isCurrent ? '<span class="git-current-tag">当前</span>' : ''}
        </div>
        <p class="git-worktree-path" title="${escapeAttr(tree.path)}">${escapeText(tree.path)}</p>
        <div class="git-worktree-foot">
          <span class="git-worktree-state">${escapeText(stateLabel + lockedLabel)}</span>
          <div class="git-worktree-actions">${actions.join('')}</div>
        </div>
      </article>`;
    })
    .join('');

  return agentBar + createForm + `<div class="git-worktree-list">${rows || '<p class="file-tree-empty">暂无可用工作树</p>'}</div>`;
}
