import {escapeHtml as esc} from './html.js';
import type {GitDiffPayload} from './project-git.js';

export type ReviewHunkAction = 'stage' | 'unstage' | 'revert';

export type GitDiffHunk = {
  index: number;
  header: string;
  oldStart: number;
  oldCount: number;
  newStart: number;
  newCount: number;
  added: number;
  removed: number;
  rangeLabel: string;
  hunkHash: string;
  preview: string;
};

export type GitDiffHunkInfo = {
  diffHash: string;
  actionable: boolean;
  disabledReason?: string;
  hunks: GitDiffHunk[];
};

export type GitDiffWithHunks = GitDiffPayload & {
  hunkInfo?: GitDiffHunkInfo;
};

export type ReviewDiffRow = {
  kind: 'add' | 'del' | 'ctx' | 'meta' | 'hunk';
  oldNo: string;
  newNo: string;
  sign: string;
  text: string;
};

export function renderHunkNotice(diff: GitDiffWithHunks | null): string {
  const info = diff?.hunkInfo;
  if (!diff || !info || info.actionable || !info.disabledReason) return '';
  if (diff.scope !== 'staged' && diff.scope !== 'unstaged') return '';
  return `<div class="wv-hunk-notice" role="status">${esc(info.disabledReason)}</div>`;
}

export function renderHunkDiffRows(
  rows: ReviewDiffRow[],
  options: {
    scope: 'staged' | 'unstaged' | 'untracked' | 'conflict';
    hunkInfo?: GitDiffHunkInfo;
    canWrite: boolean;
    busy: boolean;
  },
): string {
  const {scope, hunkInfo, canWrite, busy} = options;
  const showControls = (scope === 'staged' || scope === 'unstaged') && Boolean(hunkInfo?.actionable && hunkInfo.hunks.length);
  let hunkIndex = 0;

  return rows.map(row => {
    if (row.kind === 'meta') {
      return `<div class="wv-diff-row is-meta"><span class="wv-diff-no"></span><span class="wv-diff-no"></span><span class="wv-diff-sign"></span><span class="wv-diff-text">${esc(row.text)}</span></div>`;
    }
    if (row.kind === 'hunk') {
      const hunk = showControls ? hunkInfo?.hunks[hunkIndex] : undefined;
      hunkIndex++;
      if (!hunk) {
        return `<div class="wv-diff-row is-hunk"><span class="wv-diff-no"></span><span class="wv-diff-no"></span><span class="wv-diff-sign"></span><span class="wv-diff-text">${esc(row.text)}</span></div>`;
      }
      const disabled = !canWrite || busy;
      const disabledTitle = !canWrite
        ? '当前项目只读或 Git 不可写，无法按块操作'
        : busy
          ? '正在处理上一个操作'
          : '';
      const actionsHtml = scope === 'staged'
        ? `<button type="button" class="wv-hunk-btn" data-wv-action="hunk-unstage" data-hunk-hash="${esc(hunk.hunkHash)}" data-wv-focus="hunk-unstage-${hunk.index}" title="${esc(disabledTitle || `仅取消暂存此块（${hunk.rangeLabel}）`)}" ${disabled ? 'disabled' : ''}>取消暂存此块</button>`
        : `<button type="button" class="wv-hunk-btn" data-wv-action="hunk-stage" data-hunk-hash="${esc(hunk.hunkHash)}" data-wv-focus="hunk-stage-${hunk.index}" title="${esc(disabledTitle || `仅暂存此块（${hunk.rangeLabel}）`)}" ${disabled ? 'disabled' : ''}>暂存此块</button>`
          + `<button type="button" class="wv-hunk-btn is-danger" data-wv-action="hunk-revert" data-hunk-hash="${esc(hunk.hunkHash)}" data-wv-focus="hunk-revert-${hunk.index}" title="${esc(disabledTitle || `确认后撤销此未暂存块（${hunk.rangeLabel}），保留其他编辑`)}" ${disabled ? 'disabled' : ''}>撤销此块</button>`;
      return `<div class="wv-diff-row is-hunk wv-hunk-bar" data-hunk-index="${hunk.index}" data-hunk-hash="${esc(hunk.hunkHash)}">
        <div class="wv-hunk-info">
          <span class="wv-hunk-header wv-diff-text">${esc(row.text)}</span>
          <span class="wv-hunk-scope">${esc(hunk.rangeLabel)} · <i class="is-add">+${hunk.added}</i> <i class="is-del">−${hunk.removed}</i></span>
        </div>
        <div class="wv-hunk-actions">${actionsHtml}</div>
      </div>`;
    }
    return `<div class="wv-diff-row is-${row.kind}"><span class="wv-diff-no">${esc(row.oldNo)}</span><span class="wv-diff-no">${esc(row.newNo)}</span><span class="wv-diff-sign">${esc(row.sign)}</span><span class="wv-diff-text">${esc(row.text)}</span></div>`;
  }).join('');
}

export function buildHunkRevertConfirm(
  path: string,
  hunk: GitDiffHunk,
  branch: string,
): {title: string; message: string; confirmLabel: string; danger: boolean} {
  return {
    title: '确认撤销此未暂存代码块',
    message: [
      `分支：${branch || 'HEAD'}`,
      `文件：${path}`,
      `影响范围：${hunk.rangeLabel}（+${hunk.added} −${hunk.removed}）`,
      '说明：仅撤销工作区中的这一处修改，同文件其他代码块及已暂存内容将保留。',
      '',
      '代码块预览：',
      hunk.preview,
    ].join('\n'),
    confirmLabel: '确认撤销此块',
    danger: true,
  };
}
