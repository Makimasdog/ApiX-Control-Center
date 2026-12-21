import type {GitBranchEntry} from './project-git.js';

export type GitStashEntry = {
  ref: string;
  hash: string;
  shortHash: string;
  date: string;
  message: string;
};

export type GitConflictStage = {
  exists: boolean;
  binary: boolean;
  truncated: boolean;
  content: string;
};

export type GitConflictPayload = {
  projectId: string;
  path: string;
  conflictStatus: string;
  binary: boolean;
  truncated: boolean;
  workingExists: boolean;
  workingHash: string;
  workingContent: string;
  base: GitConflictStage;
  ours: GitConflictStage;
  theirs: GitConflictStage;
};

export type GitMergeResult = {
  merged: boolean;
  conflicted: boolean;
  fastForward: boolean;
  alreadyUpToDate: boolean;
};

export type GitStashMergeStatusView = {
  canWrite: boolean;
  unborn?: boolean;
  detached?: boolean;
  branch?: string | null;
  dirty?: boolean;
  truncated?: boolean;
  merging?: boolean;
  mergeHead?: string | null;
  mergeMessage?: string | null;
  conflicts?: Array<{path: string; status: string}>;
  staged?: Array<{path: string}>;
  changes?: Array<{path: string}>;
  untracked?: Array<{path: string}>;
  branches?: GitBranchEntry[];
  stashes?: GitStashEntry[];
};

function escapeText(value: string): string {
  return value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
}

function escapeAttr(value: string): string {
  return escapeText(value).replaceAll('"', '&quot;');
}

function formatDate(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toLocaleString('zh-CN', {month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit'});
}

export function renderMergeInProgressBox(status: GitStashMergeStatusView, mergeMessage: string, busy: boolean): string {
  if (!status.merging) return '';
  const conflictCount = status.conflicts?.length ?? 0;
  const shortHead = status.mergeHead ? status.mergeHead.slice(0, 7) : '';
  if (conflictCount > 0) {
    return `<section class="git-merge-bar is-conflict" data-git-merge-bar>
      <div class="git-merge-bar-head">
        <strong>正在合并${shortHead ? ` (${escapeText(shortHead)})` : ''}</strong>
        <span>还有 ${conflictCount} 个冲突文件待解决</span>
      </div>
      <p class="git-note">点击下方冲突文件可查看三方内容并选择或编辑解决。</p>
    </section>`;
  }
  const canComplete = status.canWrite && !busy && !status.truncated;
  return `<section class="git-merge-bar is-ready" data-git-merge-bar>
    <div class="git-merge-bar-head">
      <strong>所有冲突已解决</strong>
      <span>${shortHead ? `MERGE_HEAD ${escapeText(shortHead)}` : '准备完成合并'}</span>
    </div>
    <input type="text" class="git-branch-input" data-git-merge-message maxlength="5000" placeholder="合并提交说明（留空则使用默认合并说明）" aria-label="合并提交说明" value="${escapeAttr(mergeMessage)}" ${status.canWrite ? '' : 'disabled'}>
    <button type="button" class="primary-button git-commit-btn" data-git-merge-continue ${canComplete ? '' : 'disabled'}>完成合并</button>
  </section>`;
}

export type GitMergeConfirmTarget = {
  branch: string;
  oid: string;
};

export function renderBranchesWithMerge(
  status: GitStashMergeStatusView,
  newBranchName: string,
  confirmMergeTarget: GitMergeConfirmTarget | null,
  busy: boolean,
): string {
  const branches = status.branches ?? [];
  const canMergeAny = status.canWrite && !busy && !status.dirty && !status.merging && !status.unborn && !status.detached;
  const confirmTarget =
    confirmMergeTarget &&
    confirmMergeTarget.oid &&
    branches.some(b => b.name === confirmMergeTarget.branch && !b.current && (b.oid ?? '') === confirmMergeTarget.oid)
      ? confirmMergeTarget
      : null;

  const confirmMarkup = confirmTarget
    ? `<section class="git-merge-confirm" data-git-merge-confirm-box>
        <p class="git-merge-confirm-text">确认将本地分支 <strong>${escapeText(confirmTarget.branch)}</strong> (<code>${escapeText(confirmTarget.oid.slice(0, 7))}</code>) 合并到当前分支 <strong>${escapeText(status.branch ?? '')}</strong>？</p>
        <div class="git-merge-confirm-actions">
          <button type="button" class="primary-button git-branch-switch" data-git-merge-confirm="${escapeAttr(confirmTarget.branch)}" data-git-merge-oid="${escapeAttr(confirmTarget.oid)}" ${canMergeAny ? '' : 'disabled'}>确认合并</button>
          <button type="button" class="outline-button git-branch-switch" data-git-merge-cancel ${busy ? 'disabled' : ''}>取消</button>
        </div>
      </section>`
    : '';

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
            : `<div class="git-branch-actions">
                <button type="button" class="outline-button git-branch-switch" data-git-merge-request="${escapeAttr(b.name)}" data-git-merge-oid="${escapeAttr(b.oid ?? '')}" ${canMergeAny ? '' : 'disabled'}>合并</button>
                <button type="button" class="outline-button git-branch-switch" data-git-switch-branch="${escapeAttr(b.name)}" ${status.canWrite && !busy ? '' : 'disabled'}>切换</button>
              </div>`
        }
      </div>`,
    )
    .join('');

  const dirtyNote = status.dirty
    ? '<p class="git-note is-warn">工作区存在未提交或未跟踪的改动，切换、新建或合并分支将被拒绝。</p>'
    : status.merging
      ? '<p class="git-note is-warn">当前正处于合并状态，请先在「变更」中完成合并。</p>'
      : '';

  return (
    dirtyNote +
    confirmMarkup +
    '<form class="git-branch-form" data-git-branch-form>' +
    `<input type="text" class="git-branch-input" data-git-new-branch maxlength="100" placeholder="新分支名，如 feat/demo" aria-label="新分支名" value="${escapeAttr(newBranchName)}" ${status.canWrite ? '' : 'disabled'}>` +
    `<button type="submit" class="outline-button" data-git-create-branch ${status.canWrite && !busy ? '' : 'disabled'}>创建并切换</button>` +
    '</form><div class="git-branch-list">' +
    (branchRows || '<p class="file-tree-empty">空仓库，完成首次提交后将显示本地分支</p>') +
    '</div>'
  );
}

export function renderStashesTab(
  status: GitStashMergeStatusView,
  stashMessage: string,
  includeUntracked: boolean,
  busy: boolean,
): string {
  const stashes = status.stashes ?? [];
  const hasTrackedDirty = (status.staged?.length ?? 0) > 0 || (status.changes?.length ?? 0) > 0;
  const hasAnyToStash = hasTrackedDirty || (includeUntracked && (status.untracked?.length ?? 0) > 0);
  const canSave = status.canWrite && !busy && !status.unborn && !status.merging && (status.conflicts?.length ?? 0) === 0 && hasAnyToStash;
  const canApply = status.canWrite && !busy && !status.dirty && !status.merging;

  const note = status.merging
    ? '<p class="git-note is-warn">合并状态暂不支持创建或应用储藏。</p>'
    : status.dirty
      ? '<p class="git-note">当前工作区有未提交改动：为保护未提交文件，应用储藏前请先提交或储藏当前改动。</p>'
      : '';

  const formMarkup = `<form class="git-stash-form" data-git-stash-form>
    <input type="text" class="git-branch-input" data-git-stash-message maxlength="200" placeholder="储藏说明（可选）" aria-label="储藏说明" value="${escapeAttr(stashMessage)}" ${status.canWrite ? '' : 'disabled'}>
    <label class="git-stash-check">
      <input type="checkbox" data-git-stash-untracked ${includeUntracked ? 'checked' : ''} ${status.canWrite ? '' : 'disabled'}>
      <span>包含未跟踪文件</span>
    </label>
    <button type="submit" class="primary-button git-commit-btn" data-git-stash-save ${canSave ? '' : 'disabled'}>保存储藏</button>
  </form>`;

  const listMarkup = stashes.length
    ? stashes
        .map(
          s => `<article class="git-stash-row" data-git-stash-row="${escapeAttr(s.ref)}" data-git-stash-oid="${escapeAttr(s.hash)}">
            <div class="git-stash-meta">
              <div class="git-stash-top">
                <code class="git-commit-hash">${escapeText(s.ref)}</code>
                <code class="git-commit-hash">${escapeText(s.shortHash)}</code>
                <span class="git-commit-date">${escapeText(formatDate(s.date))}</span>
              </div>
              <p class="git-stash-msg">${escapeText(s.message)}</p>
            </div>
            <button type="button" class="outline-button git-branch-switch" data-git-stash-apply="${escapeAttr(s.ref)}" data-git-stash-oid="${escapeAttr(s.hash)}" ${canApply ? '' : 'disabled'}>应用(保留记录)</button>
          </article>`,
        )
        .join('')
    : '<p class="file-tree-empty">暂无储藏记录</p>';

  return `${note}${formMarkup}<div class="git-stash-list" data-git-stash-list>${listMarkup}</div>`;
}

function renderStageCard(label: string, side: 'ours' | 'theirs' | 'base', stage: GitConflictStage, canWrite: boolean, busy: boolean): string {
  const body = !stage.exists
    ? '<div class="git-conflict-empty">此版本中不存在该文件</div>'
    : stage.binary
      ? '<div class="git-conflict-empty">二进制内容</div>'
      : stage.truncated
        ? '<div class="git-conflict-empty">内容过大已截断</div>'
        : `<pre class="git-conflict-pre">${escapeText(stage.content)}</pre>`;
  const disabled = !canWrite || busy || !stage.exists || stage.binary || stage.truncated;
  return `<section class="git-conflict-side" data-git-conflict-side="${side}">
    <header class="git-conflict-side-head">
      <strong>${label}</strong>
      <button type="button" class="outline-button git-branch-switch" data-git-conflict-pick="${side}" ${disabled ? 'disabled' : ''}>采用此版本</button>
    </header>
    ${body}
  </section>`;
}

export function renderConflictResolver(
  conflict: GitConflictPayload,
  draftContent: string,
  canWrite: boolean,
  busy: boolean,
): string {
  const header = `<header class="file-preview-head">
    <div class="file-preview-meta">
      <strong class="file-preview-path" title="${escapeAttr(conflict.path)}">${escapeText(conflict.path)}</strong>
      <small>冲突解决 (${escapeText(conflict.conflictStatus)})</small>
    </div>
    <div class="file-preview-actions">
      <button type="button" class="file-tree-tool" data-git-diff-close aria-label="关闭冲突解决" title="关闭冲突解决">
        <svg class="icon" aria-hidden="true"><use href="#icon-close"/></svg>
      </button>
    </div>
  </header>`;

  if (conflict.binary || conflict.truncated) {
    return `${header}<div class="file-preview-empty">${conflict.binary ? '二进制冲突文件暂不支持面板编辑，请在终端处理' : '冲突文件超过 256 KB，请在终端处理'}</div>`;
  }

  const sides = `<div class="git-conflict-sides">
    ${renderStageCard('当前分支 (Ours)', 'ours', conflict.ours, canWrite, busy)}
    ${renderStageCard('待合入分支 (Theirs)', 'theirs', conflict.theirs, canWrite, busy)}
    ${conflict.base.exists ? renderStageCard('共同祖先 (Base)', 'base', conflict.base, canWrite, busy) : ''}
  </div>`;

  const editor = `<section class="git-conflict-editor-wrap">
    <div class="git-conflict-editor-head">
      <strong>解决结果编辑</strong>
      <small>保存并标记已解决后将写入工作区并暂存</small>
    </div>
    <textarea class="git-conflict-editor" data-git-conflict-editor rows="10" aria-label="冲突解决内容" ${canWrite ? '' : 'disabled'}>${escapeText(draftContent)}</textarea>
    <div class="git-conflict-actions">
      <button type="button" class="outline-button" data-git-conflict-save ${canWrite && !busy ? '' : 'disabled'}>仅保存编辑</button>
      <button type="button" class="primary-button" data-git-conflict-resolve ${canWrite && !busy ? '' : 'disabled'}>保存并标记已解决</button>
    </div>
  </section>`;

  return `${header}<div class="git-conflict-body">${sides}${editor}</div>`;
}
