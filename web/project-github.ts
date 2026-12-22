import type {GitAgentCandidate} from './project-git-worktrees.js';

export type GitHubRepoInfo = {
  nameWithOwner: string;
  defaultBranch?: string;
  url?: string;
  viewerPermission?: string;
};

export type GitHubStatusPayload = {
  projectId: string;
  projectName?: string;
  isRepo: boolean;
  canWrite: boolean;
  ghAvailable: boolean;
  ghVersion?: string;
  authenticated: boolean;
  authUser?: string | null;
  error?: string;
  repo: GitHubRepoInfo | null;
  git?: {
    branch?: string | null;
    head?: string | null;
    dirty?: boolean;
    unborn?: boolean;
    detached?: boolean;
    originUrl?: string;
    upstream?: {remote: string; branch: string; ref: string; trackingExists: boolean} | null;
    ahead?: number;
    behind?: number;
    remoteHasBranch?: boolean;
  } | null;
};

type IssueListItem = {
  number: number;
  title: string;
  state: string;
  author: string;
  labels: string[];
  assignees: string[];
  updatedAt: string;
  url: string;
  bodyPreview: string;
};

type IssueDetail = {
  number: number;
  title: string;
  state: string;
  author: string;
  labels: string[];
  assignees: string[];
  updatedAt: string;
  url: string;
  body: string;
  bodyTruncated: boolean;
  comments: Array<{author: string; createdAt: string; body: string}>;
  suggestedBranch: string;
};

type IssuePreview = {
  projectId: string;
  projectName: string;
  repo: GitHubRepoInfo;
  title: string;
  body: string;
  labels: string[];
  targetFingerprint: string;
};

type PrListItem = {
  number: number;
  title: string;
  state: string;
  isDraft: boolean;
  author: string;
  headRefName: string;
  baseRefName: string;
  updatedAt: string;
  url: string;
  reviewDecision: string;
  checksSummary: {total: number; failed: number; pending: number};
};

type PrCheck = {
  name: string;
  status: string;
  conclusion: string;
  failed: boolean;
  detailsUrl: string;
  runId: number | null;
};

type PrDetail = {
  number: number;
  title: string;
  state: string;
  isDraft: boolean;
  author: string;
  headRefName: string;
  baseRefName: string;
  updatedAt: string;
  url: string;
  body: string;
  bodyTruncated: boolean;
  reviewDecision: string;
  reviews: Array<{author: string; state: string; submittedAt: string; body: string}>;
  comments: Array<{author: string; createdAt: string; body: string}>;
  checks: PrCheck[];
};

type PrPreview = {
  projectId: string;
  projectName: string;
  repo: GitHubRepoInfo;
  headBranch: string;
  headSha: string;
  baseBranch: string;
  title: string;
  body: string;
  draft: boolean;
  remoteHasBranch: boolean;
  ahead: number;
  behind: number;
  dirty: boolean;
  diffStat: string;
  commits: string[];
  warnings: string[];
  targetFingerprint: string;
};

type FailedLogResult = {
  runId: number;
  summary: string;
  highlights: string[];
  files: string[];
  log: string;
  truncated: boolean;
};

type PrDiffResult = {
  prNumber: number;
  diff: string;
  truncated: boolean;
  totalChars: number;
  files: string[];
  additions: number;
  deletions: number;
  externalCommentAllowed: boolean;
  note: string;
};

type BriefPreview = {
  title: string;
  agentId: string;
  prompt: string;
  requireAuthConfirm?: boolean;
  localOnly?: boolean;
  autoCommentGitHub?: boolean;
  unauthorizedNoExternalSend?: boolean;
  diffIncluded?: boolean;
  ciSummary?: string;
  targetFingerprint?: string;
};

export type ProjectGitHubController = {
  setProject(projectId: string): void;
  setAgents(agents: GitAgentCandidate[], selectedAgentId?: string): void;
  refresh(): Promise<void>;
  render(): void;
};

function escapeText(value: string): string {
  return value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
}

function escapeAttr(value: string): string {
  return escapeText(value).replaceAll('"', '&quot;').replaceAll("'", '&#39;');
}

function safeHref(url: string): string {
  if (/^https?:\/\//i.test(url)) return escapeAttr(url);
  return '';
}

function shortFp(fp: string): string {
  return fp.replace(/^sha256:/, '').slice(0, 12);
}

export function mountProjectGitHub(
  host: HTMLElement,
  options: {
    onBanner?: (text: string, kind: 'error' | 'info') => void;
    onBranchChanged?: () => void;
    onAgentBrief?: (detail: {projectId: string; agentId: string; prompt: string}) => void;
  } = {},
): ProjectGitHubController {
  let projectId = '';
  let section: 'issues' | 'prs' = 'issues';
  let status: GitHubStatusPayload | null = null;
  let agents: GitAgentCandidate[] = [];
  let selectedAgentId = 'assistant';

  let issueState: 'open' | 'closed' | 'all' = 'open';
  let issues: IssueListItem[] | null = null;
  let selectedIssue: IssueDetail | null = null;
  let branchDraft = '';
  let newIssueOpen = false;
  let newIssueTitle = '';
  let newIssueBody = '';
  let newIssueLabels = '';
  let issuePreview: IssuePreview | null = null;

  let prState: 'open' | 'closed' | 'merged' | 'all' = 'open';
  let prs: PrListItem[] | null = null;
  let selectedPr: PrDetail | null = null;
  let failedLog: FailedLogResult | null = null;
  let prDiff: PrDiffResult | null = null;
  let newPrOpen = false;
  let newPrBase = '';
  let newPrTitle = '';
  let newPrBody = '';
  let newPrDraft = false;
  let prPreview: PrPreview | null = null;

  let briefPreview: BriefPreview | null = null;
  let briefAuthConfirmed = false;
  let busy = false;
  let statusGen = 0;
  let listGen = 0;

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
      throw new Error(typeof data?.error === 'string' ? data.error : 'GitHub 协作请求失败');
    }
    return data as T;
  }

  function agentOptionsMarkup(): string {
    return [
      `<option value="assistant"${selectedAgentId === 'assistant' ? ' selected' : ''}>ApiX 主对话</option>`,
      ...agents.map(
        a => `<option value="${escapeAttr(a.id)}"${selectedAgentId === a.id ? ' selected' : ''}>${escapeText(a.name)}</option>`,
      ),
    ].join('');
  }

  function renderStatusHeader(): string {
    if (!status) {
      return '<p class="file-tree-empty">正在检测本机 gh CLI 与仓库状态…</p>';
    }
    const authBadge = !status.ghAvailable
      ? '<span class="git-gh-pill is-error">未安装 gh</span>'
      : status.authenticated
        ? `<span class="git-gh-pill is-ok">已认证${status.authUser ? ` · @${escapeText(status.authUser)}` : ''}</span>`
        : '<span class="git-gh-pill is-error">未认证</span>';
    const repoText = status.repo?.nameWithOwner ? escapeText(status.repo.nameWithOwner) : '未关联 GitHub 仓库';
    const branchText = status.git?.branch ? escapeText(status.git.branch) : '无分支';
    const writeBadge = status.canWrite
      ? '<span class="git-gh-pill is-info">可写入</span>'
      : '<span class="git-gh-pill">只读</span>';
    const errorHtml = status.error
      ? `<div class="git-gh-error" data-gh-status-error>${escapeText(status.error)}</div>`
      : '';
    return `
      <div class="git-gh-status" data-gh-status>
        <div class="git-gh-status-row">
          <span class="git-gh-repo" data-gh-repo>${repoText}</span>
          ${authBadge}
        </div>
        <div class="git-gh-status-meta">
          <span>分支 ${branchText}</span>
          ${writeBadge}
          <button type="button" class="outline-button git-gh-btn-xs" data-gh-refresh ${busy ? 'disabled' : ''}>刷新</button>
        </div>
        ${errorHtml}
      </div>
    `;
  }

  function renderIssuePreviewBox(): string {
    if (!issuePreview) return '';
    return `
      <div class="git-gh-confirm" data-gh-issue-confirm role="region" aria-label="确认创建 Issue">
        <div class="git-gh-confirm-title">确认创建 GitHub Issue</div>
        <dl class="git-gh-confirm-meta">
          <div><dt>仓库</dt><dd>${escapeText(issuePreview.repo.nameWithOwner)}</dd></div>
          <div><dt>标题</dt><dd>${escapeText(issuePreview.title)}</dd></div>
          <div><dt>标签</dt><dd>${issuePreview.labels.length ? escapeText(issuePreview.labels.join(', ')) : '无'}</dd></div>
          <div><dt>目标指纹</dt><dd><code data-gh-issue-fp>${escapeText(shortFp(issuePreview.targetFingerprint))}</code></dd></div>
        </dl>
        <p class="git-gh-note">远端写入前请核对目标仓库与标题；不会自动分配外部用户或触发合并。</p>
        <div class="git-gh-confirm-actions">
          <button type="button" class="primary-button git-gh-btn" data-gh-issue-confirm-submit ${busy ? 'disabled' : ''}>确认创建</button>
          <button type="button" class="outline-button git-gh-btn" data-gh-issue-confirm-cancel ${busy ? 'disabled' : ''}>取消</button>
        </div>
      </div>
    `;
  }

  function renderIssuesView(): string {
    const canWrite = Boolean(status?.canWrite && status.authenticated && status.repo?.nameWithOwner);
    const createToggle = `
      <div class="git-gh-toolbar">
        <select class="git-sync-select" data-gh-issue-state aria-label="筛选 Issue 状态">
          <option value="open"${issueState === 'open' ? ' selected' : ''}>开启中</option>
          <option value="closed"${issueState === 'closed' ? ' selected' : ''}>已关闭</option>
          <option value="all"${issueState === 'all' ? ' selected' : ''}>全部</option>
        </select>
        <button type="button" class="outline-button git-gh-btn" data-gh-new-issue-toggle ${canWrite && !busy ? '' : 'disabled'}>${newIssueOpen ? '收起新建' : '新建 Issue'}</button>
      </div>
    `;

    const createForm = newIssueOpen
      ? `
        <form class="git-gh-form" data-gh-issue-form>
          <input type="text" class="git-branch-input" data-gh-issue-title maxlength="200" placeholder="Issue 标题" aria-label="Issue 标题" value="${escapeAttr(newIssueTitle)}" ${busy ? 'disabled' : ''}>
          <textarea class="git-commit-input git-gh-textarea" data-gh-issue-body rows="3" maxlength="12000" placeholder="描述背景、复现步骤或验收标准" aria-label="Issue 正文" ${busy ? 'disabled' : ''}>${escapeText(newIssueBody)}</textarea>
          <input type="text" class="git-branch-input" data-gh-issue-labels maxlength="200" placeholder="标签（逗号分隔，可选）" aria-label="Issue 标签" value="${escapeAttr(newIssueLabels)}" ${busy ? 'disabled' : ''}>
          <button type="submit" class="outline-button git-gh-btn" data-gh-issue-preview ${busy ? 'disabled' : ''}>预览确认</button>
        </form>
        ${renderIssuePreviewBox()}
      `
      : '';

    const detailHtml = selectedIssue
      ? `
        <div class="git-gh-detail" data-gh-issue-detail>
          <div class="git-gh-detail-head">
            <span class="git-gh-detail-title">#${selectedIssue.number} ${escapeText(selectedIssue.title)}</span>
            <button type="button" class="outline-button git-gh-btn-xs" data-gh-issue-close-detail>关闭</button>
          </div>
          <div class="git-gh-detail-meta">
            <span>@${escapeText(selectedIssue.author || 'unknown')}</span>
            <span>${escapeText(selectedIssue.state)}</span>
            ${safeHref(selectedIssue.url) ? `<a href="${safeHref(selectedIssue.url)}" target="_blank" rel="noopener noreferrer">远端链接</a>` : ''}
          </div>
          ${selectedIssue.labels.length ? `<div class="git-gh-labels">${selectedIssue.labels.map(l => `<span class="git-gh-pill">${escapeText(l)}</span>`).join('')}</div>` : ''}
          <pre class="git-gh-pre" data-gh-issue-body-text>${escapeText(selectedIssue.body || '（无正文）')}</pre>
          <div class="git-gh-action-box">
            <label class="git-gh-label">
              <span>从 Issue 创建本地分支（不自动推送）</span>
              <div class="git-gh-inline-row">
                <input type="text" class="git-branch-input" data-gh-branch-input maxlength="100" value="${escapeAttr(branchDraft || selectedIssue.suggestedBranch)}" aria-label="Issue 分支名" ${busy ? 'disabled' : ''}>
                <button type="button" class="outline-button git-gh-btn" data-gh-create-branch="${selectedIssue.number}" ${canWrite && !busy ? '' : 'disabled'}>创建分支</button>
              </div>
            </label>
            <label class="git-gh-label">
              <span>分配 Agent 生成执行简报（不自动运行）</span>
              <div class="git-gh-inline-row">
                <select class="git-sync-select git-gh-agent-select" data-gh-agent-select aria-label="选择执行 Agent" ${busy ? 'disabled' : ''}>${agentOptionsMarkup()}</select>
                <button type="button" class="primary-button git-gh-btn" data-gh-issue-assign="${selectedIssue.number}" ${busy ? 'disabled' : ''}>生成简报</button>
              </div>
            </label>
          </div>
          ${
            selectedIssue.comments.length
              ? `<div class="git-gh-sublist"><div class="git-gh-subtitle">评论 (${selectedIssue.comments.length})</div>${selectedIssue.comments
                  .map(
                    c => `<div class="git-gh-comment"><div class="git-gh-comment-meta">@${escapeText(c.author || 'unknown')}</div><div class="git-gh-comment-body">${escapeText(c.body)}</div></div>`,
                  )
                  .join('')}</div>`
              : ''
          }
        </div>
      `
      : '';

    const listHtml = !issues
      ? '<p class="file-tree-empty">正在读取 Issue 列表…</p>'
      : issues.length === 0
        ? '<p class="file-tree-empty">当前筛选下没有 Issue</p>'
        : `<div class="git-gh-list" data-gh-issue-list>${issues
            .map(
              item => `<button type="button" class="git-gh-item${selectedIssue?.number === item.number ? ' is-selected' : ''}" data-gh-issue-open="${item.number}">
                <div class="git-gh-item-title">#${item.number} ${escapeText(item.title)}</div>
                <div class="git-gh-item-meta">
                  <span>@${escapeText(item.author || 'unknown')}</span>
                  <span>${escapeText(item.state)}</span>
                  ${item.labels.map(l => `<span class="git-gh-pill">${escapeText(l)}</span>`).join('')}
                </div>
              </button>`,
            )
            .join('')}</div>`;

    return createToggle + createForm + detailHtml + listHtml;
  }

  function renderPrPreviewBox(): string {
    if (!prPreview) return '';
    const warningsHtml = prPreview.warnings.length
      ? `<div class="git-gh-warnings">${prPreview.warnings.map(w => `<div class="git-gh-warning">${escapeText(w)}</div>`).join('')}</div>`
      : '';
    const canSubmit = !busy && prPreview.remoteHasBranch;
    return `
      <div class="git-gh-confirm" data-gh-pr-confirm role="region" aria-label="确认创建 PR">
        <div class="git-gh-confirm-title">预览确认创建 Pull Request</div>
        <dl class="git-gh-confirm-meta">
          <div><dt>仓库</dt><dd>${escapeText(prPreview.repo.nameWithOwner)}</dd></div>
          <div><dt>分支</dt><dd><code>${escapeText(prPreview.headBranch)}</code> → <code>${escapeText(prPreview.baseBranch)}</code></dd></div>
          <div><dt>HEAD</dt><dd><code>${escapeText(prPreview.headSha.slice(0, 7))}</code></dd></div>
          <div><dt>标题</dt><dd>${escapeText(prPreview.title)}</dd></div>
          <div><dt>类型</dt><dd>${prPreview.draft ? '草稿 PR (Draft)' : '正式 PR'}</dd></div>
          <div><dt>目标指纹</dt><dd><code data-gh-pr-fp>${escapeText(shortFp(prPreview.targetFingerprint))}</code></dd></div>
        </dl>
        ${warningsHtml}
        ${prPreview.diffStat ? `<pre class="git-gh-pre is-compact">${escapeText(prPreview.diffStat)}</pre>` : ''}
        ${prPreview.commits.length ? `<div class="git-gh-subtitle">包含提交 (${prPreview.commits.length})</div><pre class="git-gh-pre is-compact">${escapeText(prPreview.commits.join('\n'))}</pre>` : ''}
        <p class="git-gh-note">不会自动 Push 或 Merge；如需推送请先在上方「远程同步」中手动确认。</p>
        <div class="git-gh-confirm-actions">
          <button type="button" class="primary-button git-gh-btn" data-gh-pr-confirm-submit ${canSubmit ? '' : 'disabled'}>确认创建 PR</button>
          <button type="button" class="outline-button git-gh-btn" data-gh-pr-confirm-cancel ${busy ? 'disabled' : ''}>取消</button>
        </div>
      </div>
    `;
  }

  function renderPrsView(): string {
    const canWrite = Boolean(status?.canWrite && status.authenticated && status.repo?.nameWithOwner);
    const defaultBase = status?.repo?.defaultBranch || 'main';
    const toolbar = `
      <div class="git-gh-toolbar">
        <select class="git-sync-select" data-gh-pr-state aria-label="筛选 PR 状态">
          <option value="open"${prState === 'open' ? ' selected' : ''}>开启中</option>
          <option value="closed"${prState === 'closed' ? ' selected' : ''}>已关闭</option>
          <option value="merged"${prState === 'merged' ? ' selected' : ''}>已合并</option>
          <option value="all"${prState === 'all' ? ' selected' : ''}>全部</option>
        </select>
        <button type="button" class="outline-button git-gh-btn" data-gh-new-pr-toggle ${canWrite && !busy ? '' : 'disabled'}>${newPrOpen ? '收起创建' : '创建 PR'}</button>
      </div>
    `;

    const createForm = newPrOpen
      ? `
        <form class="git-gh-form" data-gh-pr-form>
          <input type="text" class="git-branch-input" data-gh-pr-base maxlength="100" placeholder="基线分支，默认 ${escapeAttr(defaultBase)}" aria-label="PR 基线分支" value="${escapeAttr(newPrBase || defaultBase)}" ${busy ? 'disabled' : ''}>
          <input type="text" class="git-branch-input" data-gh-pr-title maxlength="200" placeholder="PR 标题" aria-label="PR 标题" value="${escapeAttr(newPrTitle)}" ${busy ? 'disabled' : ''}>
          <textarea class="git-commit-input git-gh-textarea" data-gh-pr-body rows="3" maxlength="12000" placeholder="PR 说明（修改内容与验证结果）" aria-label="PR 正文" ${busy ? 'disabled' : ''}>${escapeText(newPrBody)}</textarea>
          <label class="git-gh-checkbox"><input type="checkbox" data-gh-pr-draft ${newPrDraft ? 'checked' : ''} ${busy ? 'disabled' : ''}> 创建为草稿 PR (Draft)</label>
          <button type="submit" class="outline-button git-gh-btn" data-gh-pr-preview ${busy ? 'disabled' : ''}>预览 PR</button>
        </form>
        ${renderPrPreviewBox()}
      `
      : '';

    const failedLogHtml = failedLog
      ? `
        <div class="git-gh-log-box" data-gh-failed-log>
          <div class="git-gh-detail-head">
            <span class="git-gh-subtitle">CI Run #${failedLog.runId} 失败日志分析</span>
            <button type="button" class="outline-button git-gh-btn-xs" data-gh-close-log>收起</button>
          </div>
          <div class="git-gh-note">${escapeText(failedLog.summary)}</div>
          ${failedLog.highlights.length ? `<pre class="git-gh-pre is-error">${escapeText(failedLog.highlights.slice(0, 10).join('\n'))}</pre>` : ''}
          <pre class="git-gh-pre is-compact">${escapeText(failedLog.log)}</pre>
        </div>
      `
      : '';

    const prDiffHtml = prDiff
      ? `
        <div class="git-gh-log-box" data-gh-pr-diff>
          <div class="git-gh-detail-head">
            <span class="git-gh-subtitle">PR #${prDiff.prNumber} 脱敏代码差异（+${prDiff.additions} / -${prDiff.deletions}）</span>
            <button type="button" class="outline-button git-gh-btn-xs" data-gh-close-diff>收起</button>
          </div>
          <div class="git-gh-note">${escapeText(prDiff.note)}${prDiff.truncated ? `（已从 ${prDiff.totalChars} 字符截断）` : ''}</div>
          ${prDiff.files.length ? `<div class="git-gh-labels">${prDiff.files.slice(0, 12).map(f => `<span class="git-gh-pill">${escapeText(f)}</span>`).join('')}</div>` : ''}
          <pre class="git-gh-pre is-compact" data-gh-pr-diff-text>${escapeText(prDiff.diff || '（空差异）')}</pre>
        </div>
      `
      : '';

    const detailHtml = selectedPr
      ? `
        <div class="git-gh-detail" data-gh-pr-detail>
          <div class="git-gh-detail-head">
            <span class="git-gh-detail-title">#${selectedPr.number} ${escapeText(selectedPr.title)}</span>
            <button type="button" class="outline-button git-gh-btn-xs" data-gh-pr-close-detail>关闭</button>
          </div>
          <div class="git-gh-detail-meta">
            <span><code>${escapeText(selectedPr.headRefName)}</code> → <code>${escapeText(selectedPr.baseRefName)}</code></span>
            ${selectedPr.reviewDecision ? `<span class="git-gh-pill">${escapeText(selectedPr.reviewDecision)}</span>` : ''}
            ${safeHref(selectedPr.url) ? `<a href="${safeHref(selectedPr.url)}" target="_blank" rel="noopener noreferrer">远端链接</a>` : ''}
          </div>
          <pre class="git-gh-pre">${escapeText(selectedPr.body || '（无正文）')}</pre>
          <div class="git-gh-sublist">
            <div class="git-gh-detail-head">
              <span class="git-gh-subtitle">代码差异（按需读取）</span>
              <button type="button" class="outline-button git-gh-btn-xs" data-gh-fetch-diff="${selectedPr.number}" ${busy ? 'disabled' : ''}>读取脱敏 PR 差异</button>
            </div>
            <div class="git-gh-note">仅在你主动点击后拉取受限脱敏 diff，不会自动外发。</div>
          </div>
          ${prDiffHtml}
          <div class="git-gh-sublist">
            <div class="git-gh-subtitle">CI 检查 (${selectedPr.checks.length})</div>
            ${
              selectedPr.checks.length === 0
                ? '<div class="git-gh-note">暂无 CI 检查结果</div>'
                : selectedPr.checks
                    .map(
                      c => `<div class="git-gh-check-row${c.failed ? ' is-failed' : ''}">
                        <span class="git-gh-check-name">${escapeText(c.name)}</span>
                        <span class="git-gh-pill${c.failed ? ' is-error' : ' is-ok'}">${escapeText(c.conclusion || c.status || 'UNKNOWN')}</span>
                        ${c.failed && c.runId ? `<button type="button" class="outline-button git-gh-btn-xs" data-gh-fetch-log="${c.runId}" ${busy ? 'disabled' : ''}>失败日志</button>` : ''}
                      </div>`,
                    )
                    .join('')
            }
          </div>
          ${failedLogHtml}
          <div class="git-gh-sublist">
            <div class="git-gh-subtitle">Review 意见 (${selectedPr.reviews.length})</div>
            ${
              selectedPr.reviews.length === 0
                ? '<div class="git-gh-note">暂无 Review 意见</div>'
                : selectedPr.reviews
                    .map(
                      r => `<div class="git-gh-comment"><div class="git-gh-comment-meta">[${escapeText(r.state)}] @${escapeText(r.author || 'unknown')}</div><div class="git-gh-comment-body">${escapeText(r.body || '（无文字评论）')}</div></div>`,
                    )
                    .join('')
            }
          </div>
          <div class="git-gh-action-box">
            <label class="git-gh-label">
              <span>本地代码审查（读取脱敏差异，确认后经原授权流程进入本地会话，禁止自动向 GitHub 写评论）</span>
              <div class="git-gh-inline-row">
                <select class="git-sync-select git-gh-agent-select" data-gh-agent-select aria-label="选择审查或修复 Agent" ${busy ? 'disabled' : ''}>${agentOptionsMarkup()}</select>
                <button type="button" class="outline-button git-gh-btn" data-gh-pr-review-brief="${selectedPr.number}" ${busy ? 'disabled' : ''}>发起代码审查</button>
              </div>
            </label>
            <label class="git-gh-label">
              <span>按 Review / CI 意见返工（自动附带相关 CI 失败摘要，不自动运行）</span>
              <div class="git-gh-inline-row">
                <button type="button" class="primary-button git-gh-btn" data-gh-pr-fix-brief="${selectedPr.number}" ${busy ? 'disabled' : ''}>生成修复简报</button>
              </div>
            </label>
          </div>
        </div>
      `
      : '';

    const listHtml = !prs
      ? '<p class="file-tree-empty">正在读取 Pull Request 列表…</p>'
      : prs.length === 0
        ? '<p class="file-tree-empty">当前筛选下没有 Pull Request</p>'
        : `<div class="git-gh-list" data-gh-pr-list>${prs
            .map(
              item => `<button type="button" class="git-gh-item${selectedPr?.number === item.number ? ' is-selected' : ''}" data-gh-pr-open="${item.number}">
                <div class="git-gh-item-title">#${item.number} ${escapeText(item.title)}</div>
                <div class="git-gh-item-meta">
                  <span><code>${escapeText(item.headRefName)}</code> → <code>${escapeText(item.baseRefName)}</code></span>
                  ${item.isDraft ? '<span class="git-gh-pill">Draft</span>' : ''}
                  ${item.checksSummary.failed > 0 ? `<span class="git-gh-pill is-error">CI 失败 ${item.checksSummary.failed}</span>` : ''}
                  ${item.checksSummary.pending > 0 ? `<span class="git-gh-pill is-info">运行中 ${item.checksSummary.pending}</span>` : ''}
                </div>
              </button>`,
            )
            .join('')}</div>`;

    return toolbar + createForm + detailHtml + listHtml;
  }

  function renderBriefBox(): string {
    if (!briefPreview) return '';
    const badges = [
      briefPreview.localOnly ? '<span class="git-gh-pill is-info">仅本地会话输出</span>' : '',
      briefPreview.autoCommentGitHub === false ? '<span class="git-gh-pill is-ok">禁止自动写 GitHub 评论</span>' : '',
      briefPreview.unauthorizedNoExternalSend ? '<span class="git-gh-pill is-error">未授权不外发</span>' : '',
    ].filter(Boolean).join('');
    const confirmHtml = briefPreview.requireAuthConfirm
      ? `<label class="git-gh-checkbox"><input type="checkbox" data-gh-brief-auth-confirm ${briefAuthConfirmed ? 'checked' : ''}> 我确认经本地授权流程将以上脱敏内容填入目标 Agent 会话草稿，不会自动发送到 GitHub 或外发。</label>`
      : '';
    const sendDisabled = briefPreview.requireAuthConfirm && !briefAuthConfirmed;
    return `
      <div class="git-gh-confirm" data-gh-brief-box role="region" aria-label="安全执行简报预览">
        <div class="git-gh-detail-head">
          <span class="git-gh-confirm-title">${escapeText(briefPreview.title)}</span>
          <button type="button" class="outline-button git-gh-btn-xs" data-gh-brief-close>收起</button>
        </div>
        ${badges ? `<div class="git-gh-labels">${badges}</div>` : ''}
        ${briefPreview.ciSummary ? `<div class="git-gh-note">CI 摘要：${escapeText(briefPreview.ciSummary)}</div>` : ''}
        <p class="git-gh-note">远端文本已用不可信数据边界隔离；点击「填入 Agent 对话」仅预填本地会话草稿，不会自动发送、不会向 GitHub 写入评论或消耗额度。</p>
        <pre class="git-gh-pre is-compact" data-gh-brief-prompt>${escapeText(briefPreview.prompt)}</pre>
        ${confirmHtml}
        <div class="git-gh-confirm-actions">
          <button type="button" class="primary-button git-gh-btn" data-gh-brief-send ${sendDisabled ? 'disabled' : ''}>${briefPreview.requireAuthConfirm ? '确认并填入本地会话' : '填入 Agent 对话'}</button>
          <button type="button" class="outline-button git-gh-btn" data-gh-brief-copy>复制简报</button>
        </div>
      </div>
    `;
  }

  function render() {
    if (!projectId) {
      host.innerHTML = '<p class="file-tree-empty">请先选择项目后使用 GitHub 协作</p>';
      return;
    }
    const navHtml = `
      <div class="git-gh-nav" role="tablist" aria-label="GitHub 协作分区">
        <button type="button" class="git-gh-nav-btn${section === 'issues' ? ' is-active' : ''}" role="tab" aria-selected="${section === 'issues'}" data-gh-section="issues">Issues</button>
        <button type="button" class="git-gh-nav-btn${section === 'prs' ? ' is-active' : ''}" role="tab" aria-selected="${section === 'prs'}" data-gh-section="prs">PR 与 CI</button>
      </div>
    `;
    const bodyHtml = !status?.isRepo || !status?.authenticated || !status?.repo?.nameWithOwner
      ? ''
      : section === 'issues'
        ? renderIssuesView()
        : renderPrsView();
    host.innerHTML =
      '<div class="git-gh-wrap" data-gh-wrap>' +
      renderStatusHeader() +
      navHtml +
      renderBriefBox() +
      bodyHtml +
      '</div>';
  }

  async function loadIssues() {
    if (!projectId || !status?.authenticated || !status.repo?.nameWithOwner) return;
    const id = projectId;
    const gen = ++listGen;
    try {
      const data = await requestJson<{issues: IssueListItem[]}>(`/api/projects/${encodeURIComponent(id)}/github/issues?state=${issueState}`);
      if (id !== projectId || gen !== listGen) return;
      issues = data.issues;
      if (section === 'issues') render();
    } catch (error) {
      if (id !== projectId || gen !== listGen) return;
      issues = [];
      options.onBanner?.(error instanceof Error ? error.message : String(error), 'error');
      if (section === 'issues') render();
    }
  }

  async function loadPrs() {
    if (!projectId || !status?.authenticated || !status.repo?.nameWithOwner) return;
    const id = projectId;
    const gen = ++listGen;
    try {
      const data = await requestJson<{prs: PrListItem[]}>(`/api/projects/${encodeURIComponent(id)}/github/prs?state=${prState}`);
      if (id !== projectId || gen !== listGen) return;
      prs = data.prs;
      if (section === 'prs') render();
    } catch (error) {
      if (id !== projectId || gen !== listGen) return;
      prs = [];
      options.onBanner?.(error instanceof Error ? error.message : String(error), 'error');
      if (section === 'prs') render();
    }
  }

  async function refresh() {
    if (!projectId) {
      status = null;
      render();
      return;
    }
    const id = projectId;
    const gen = ++statusGen;
    try {
      const next = await requestJson<GitHubStatusPayload>(`/api/projects/${encodeURIComponent(id)}/github/status`);
      if (id !== projectId || gen !== statusGen) return;
      status = next;
      if (!newPrBase && next.repo?.defaultBranch) {
        newPrBase = next.repo.defaultBranch;
      }
      render();
      if (next.authenticated && next.repo?.nameWithOwner) {
        if (section === 'issues') await loadIssues();
        else await loadPrs();
      }
    } catch (error) {
      if (id !== projectId || gen !== statusGen) return;
      status = null;
      options.onBanner?.(error instanceof Error ? error.message : String(error), 'error');
      render();
    }
  }

  async function withBusy(fn: () => Promise<void>) {
    if (busy) return;
    busy = true;
    render();
    try {
      await fn();
    } catch (error) {
      options.onBanner?.(error instanceof Error ? error.message : String(error), 'error');
    } finally {
      busy = false;
      render();
    }
  }

  host.addEventListener('change', event => {
    const target = event.target as HTMLElement | null;
    if (!target) return;
    if (target.matches('[data-gh-issue-state]')) {
      issueState = (target as HTMLSelectElement).value as 'open' | 'closed' | 'all';
      issues = null;
      render();
      void loadIssues();
      return;
    }
    if (target.matches('[data-gh-pr-state]')) {
      prState = (target as HTMLSelectElement).value as 'open' | 'closed' | 'merged' | 'all';
      prs = null;
      render();
      void loadPrs();
      return;
    }
    if (target.matches('[data-gh-agent-select]')) {
      selectedAgentId = (target as HTMLSelectElement).value;
      return;
    }
    if (target.matches('[data-gh-pr-draft]')) {
      newPrDraft = (target as HTMLInputElement).checked;
      prPreview = null;
      return;
    }
    if (target.matches('[data-gh-brief-auth-confirm]')) {
      briefAuthConfirmed = (target as HTMLInputElement).checked;
      render();
    }
  });

  host.addEventListener('input', event => {
    const target = event.target as HTMLElement | null;
    if (!target) return;
    if (target.matches('[data-gh-branch-input]')) branchDraft = (target as HTMLInputElement).value;
    else if (target.matches('[data-gh-issue-title]')) { newIssueTitle = (target as HTMLInputElement).value; issuePreview = null; }
    else if (target.matches('[data-gh-issue-body]')) { newIssueBody = (target as HTMLTextAreaElement).value; issuePreview = null; }
    else if (target.matches('[data-gh-issue-labels]')) { newIssueLabels = (target as HTMLInputElement).value; issuePreview = null; }
    else if (target.matches('[data-gh-pr-base]')) { newPrBase = (target as HTMLInputElement).value; prPreview = null; }
    else if (target.matches('[data-gh-pr-title]')) { newPrTitle = (target as HTMLInputElement).value; prPreview = null; }
    else if (target.matches('[data-gh-pr-body]')) { newPrBody = (target as HTMLTextAreaElement).value; prPreview = null; }
  });

  host.addEventListener('submit', event => {
    const form = (event.target as HTMLElement | null)?.closest('form');
    if (!form) return;
    if (form.matches('[data-gh-issue-form]')) {
      event.preventDefault();
      void withBusy(async () => {
        issuePreview = await requestJson<IssuePreview>(`/api/projects/${encodeURIComponent(projectId)}/github/issues/preview`, {
          expectedProjectId: projectId,
          title: newIssueTitle,
          body: newIssueBody,
          labels: newIssueLabels,
        });
      });
      return;
    }
    if (form.matches('[data-gh-pr-form]')) {
      event.preventDefault();
      void withBusy(async () => {
        prPreview = await requestJson<PrPreview>(`/api/projects/${encodeURIComponent(projectId)}/github/prs/preview`, {
          expectedProjectId: projectId,
          base: newPrBase || status?.repo?.defaultBranch || 'main',
          title: newPrTitle,
          body: newPrBody,
          draft: newPrDraft,
        });
      });
    }
  });

  host.addEventListener('click', event => {
    const target = event.target as HTMLElement | null;
    if (!target) return;

    if (target.closest('[data-gh-refresh]')) {
      options.onBanner?.('', 'info');
      void refresh();
      return;
    }

    const sectionBtn = target.closest<HTMLButtonElement>('[data-gh-section]');
    if (sectionBtn) {
      const next = sectionBtn.dataset.ghSection as 'issues' | 'prs';
      if (next !== section) {
        section = next;
        briefPreview = null;
        briefAuthConfirmed = false;
        render();
        if (section === 'issues' && !issues) void loadIssues();
        if (section === 'prs' && !prs) void loadPrs();
      }
      return;
    }

    if (target.closest('[data-gh-new-issue-toggle]')) {
      newIssueOpen = !newIssueOpen;
      issuePreview = null;
      render();
      return;
    }
    if (target.closest('[data-gh-issue-confirm-cancel]')) {
      issuePreview = null;
      render();
      return;
    }
    if (target.closest('[data-gh-issue-confirm-submit]') && issuePreview) {
      const snap = issuePreview;
      void withBusy(async () => {
        const res = await requestJson<{number: number | null; url: string}>(`/api/projects/${encodeURIComponent(projectId)}/github/issues`, {
          confirmed: true,
          expectedProjectId: snap.projectId,
          expectedRepo: snap.repo.nameWithOwner,
          expectedTargetFingerprint: snap.targetFingerprint,
          title: snap.title,
          body: snap.body,
          labels: snap.labels,
        });
        issuePreview = null;
        newIssueOpen = false;
        newIssueTitle = '';
        newIssueBody = '';
        newIssueLabels = '';
        options.onBanner?.(`已创建 Issue${res.number ? ` #${res.number}` : ''}`, 'info');
        await loadIssues();
      });
      return;
    }

    const openIssueBtn = target.closest<HTMLButtonElement>('[data-gh-issue-open]');
    if (openIssueBtn) {
      const num = Number(openIssueBtn.dataset.ghIssueOpen);
      void withBusy(async () => {
        const data = await requestJson<{issue: IssueDetail}>(`/api/projects/${encodeURIComponent(projectId)}/github/issues/${num}`);
        selectedIssue = data.issue;
        branchDraft = data.issue.suggestedBranch;
      });
      return;
    }
    if (target.closest('[data-gh-issue-close-detail]')) {
      selectedIssue = null;
      render();
      return;
    }

    const branchBtn = target.closest<HTMLButtonElement>('[data-gh-create-branch]');
    if (branchBtn) {
      const num = Number(branchBtn.dataset.ghCreateBranch);
      void withBusy(async () => {
        const res = await requestJson<{branch: string}>(`/api/projects/${encodeURIComponent(projectId)}/github/issues/${num}/branch`, {
          expectedProjectId: projectId,
          branchName: branchDraft || selectedIssue?.suggestedBranch,
        });
        options.onBanner?.(`已从 Issue #${num} 创建本地分支 ${res.branch}（未推送）`, 'info');
        options.onBranchChanged?.();
        await refresh();
      });
      return;
    }

    const assignBtn = target.closest<HTMLButtonElement>('[data-gh-issue-assign]');
    if (assignBtn) {
      const num = Number(assignBtn.dataset.ghIssueAssign);
      void withBusy(async () => {
        const res = await requestJson<{agentId: string; prompt: string}>(`/api/projects/${encodeURIComponent(projectId)}/github/issues/${num}/agent-brief`, {
          agentId: selectedAgentId,
        });
        briefPreview = {title: `Issue #${num} 执行简报`, agentId: res.agentId, prompt: res.prompt};
        briefAuthConfirmed = false;
      });
      return;
    }

    if (target.closest('[data-gh-new-pr-toggle]')) {
      newPrOpen = !newPrOpen;
      prPreview = null;
      render();
      return;
    }
    if (target.closest('[data-gh-pr-confirm-cancel]')) {
      prPreview = null;
      render();
      return;
    }
    if (target.closest('[data-gh-pr-confirm-submit]') && prPreview) {
      const snap = prPreview;
      void withBusy(async () => {
        const res = await requestJson<{number: number | null; url: string}>(`/api/projects/${encodeURIComponent(projectId)}/github/prs`, {
          confirmed: true,
          expectedProjectId: snap.projectId,
          expectedRepo: snap.repo.nameWithOwner,
          expectedBranch: snap.headBranch,
          expectedHead: snap.headSha,
          expectedBase: snap.baseBranch,
          expectedTargetFingerprint: snap.targetFingerprint,
          base: snap.baseBranch,
          title: snap.title,
          body: snap.body,
          draft: snap.draft,
        });
        prPreview = null;
        newPrOpen = false;
        newPrTitle = '';
        newPrBody = '';
        options.onBanner?.(`已创建 PR${res.number ? ` #${res.number}` : ''}（未自动合并）`, 'info');
        await loadPrs();
      });
      return;
    }

    const openPrBtn = target.closest<HTMLButtonElement>('[data-gh-pr-open]');
    if (openPrBtn) {
      const num = Number(openPrBtn.dataset.ghPrOpen);
      void withBusy(async () => {
        const data = await requestJson<{pr: PrDetail}>(`/api/projects/${encodeURIComponent(projectId)}/github/prs/${num}`);
        selectedPr = data.pr;
        failedLog = null;
        prDiff = null;
      });
      return;
    }
    if (target.closest('[data-gh-pr-close-detail]')) {
      selectedPr = null;
      failedLog = null;
      prDiff = null;
      render();
      return;
    }

    const diffBtn = target.closest<HTMLButtonElement>('[data-gh-fetch-diff]');
    if (diffBtn) {
      const num = Number(diffBtn.dataset.ghFetchDiff);
      void withBusy(async () => {
        prDiff = await requestJson<PrDiffResult>(`/api/projects/${encodeURIComponent(projectId)}/github/prs/${num}/diff`);
      });
      return;
    }
    if (target.closest('[data-gh-close-diff]')) {
      prDiff = null;
      render();
      return;
    }

    const logBtn = target.closest<HTMLButtonElement>('[data-gh-fetch-log]');
    if (logBtn) {
      const runId = Number(logBtn.dataset.ghFetchLog);
      void withBusy(async () => {
        failedLog = await requestJson<FailedLogResult>(`/api/projects/${encodeURIComponent(projectId)}/github/runs/${runId}/failed-log`);
      });
      return;
    }
    if (target.closest('[data-gh-close-log]')) {
      failedLog = null;
      render();
      return;
    }

    const reviewBtn = target.closest<HTMLButtonElement>('[data-gh-pr-review-brief]');
    if (reviewBtn) {
      const num = Number(reviewBtn.dataset.ghPrReviewBrief);
      void withBusy(async () => {
        const res = await requestJson<{
          agentId: string;
          prompt: string;
          localOnly: boolean;
          autoCommentGitHub: boolean;
          unauthorizedNoExternalSend: boolean;
          diffIncluded: boolean;
          ciSummary: string;
          targetFingerprint: string;
        }>(`/api/projects/${encodeURIComponent(projectId)}/github/prs/${num}/review-brief`, {
          agentId: selectedAgentId,
          includeDiff: true,
          includeFailedLog: true,
          runId: failedLog?.runId ?? undefined,
        });
        briefAuthConfirmed = false;
        briefPreview = {
          title: `PR #${num} 本地代码审查简报`,
          agentId: res.agentId,
          prompt: res.prompt,
          requireAuthConfirm: true,
          localOnly: res.localOnly,
          autoCommentGitHub: res.autoCommentGitHub,
          unauthorizedNoExternalSend: res.unauthorizedNoExternalSend,
          diffIncluded: res.diffIncluded,
          ciSummary: res.ciSummary,
          targetFingerprint: res.targetFingerprint,
        };
      });
      return;
    }

    const fixBtn = target.closest<HTMLButtonElement>('[data-gh-pr-fix-brief]');
    if (fixBtn) {
      const num = Number(fixBtn.dataset.ghPrFixBrief);
      void withBusy(async () => {
        const res = await requestJson<{
          agentId: string;
          prompt: string;
          localOnly: boolean;
          autoCommentGitHub: boolean;
          unauthorizedNoExternalSend: boolean;
          diffIncluded: boolean;
          ciSummary: string;
        }>(`/api/projects/${encodeURIComponent(projectId)}/github/prs/${num}/review-fix-brief`, {
          agentId: selectedAgentId,
          runId: failedLog?.runId ?? undefined,
          includeDiff: Boolean(prDiff),
        });
        briefAuthConfirmed = false;
        briefPreview = {
          title: `PR #${num} Review/CI 修复简报`,
          agentId: res.agentId,
          prompt: res.prompt,
          localOnly: res.localOnly,
          autoCommentGitHub: res.autoCommentGitHub,
          unauthorizedNoExternalSend: res.unauthorizedNoExternalSend,
          diffIncluded: res.diffIncluded,
          ciSummary: res.ciSummary,
        };
      });
      return;
    }

    if (target.closest('[data-gh-brief-close]')) {
      briefPreview = null;
      briefAuthConfirmed = false;
      render();
      return;
    }
    if (target.closest('[data-gh-brief-send]') && briefPreview) {
      if (briefPreview.requireAuthConfirm && !briefAuthConfirmed) {
        options.onBanner?.('未授权不外发：请先勾选确认框再填入本地会话草稿', 'error');
        return;
      }
      const detail = {projectId, agentId: briefPreview.agentId, prompt: briefPreview.prompt};
      if (options.onAgentBrief) {
        options.onAgentBrief(detail);
      } else {
        document.dispatchEvent(new CustomEvent('apix:bind-agent-project', {detail}));
      }
      options.onBanner?.('已将安全简报填入本地会话草稿（未自动发送，未向 GitHub 写入评论）', 'info');
      return;
    }
    if (target.closest('[data-gh-brief-copy]') && briefPreview) {
      void navigator.clipboard?.writeText(briefPreview.prompt).then(
        () => options.onBanner?.('已复制简报到剪贴板', 'info'),
        () => options.onBanner?.('剪贴板不可用，请手动选择复制', 'error'),
      );
    }
  });

  return {
    setProject(nextId: string) {
      if (nextId === projectId) return;
      projectId = nextId;
      status = null;
      issues = null;
      selectedIssue = null;
      issuePreview = null;
      prs = null;
      selectedPr = null;
      failedLog = null;
      prDiff = null;
      prPreview = null;
      briefPreview = null;
      briefAuthConfirmed = false;
      newIssueOpen = false;
      newPrOpen = false;
      newPrBase = '';
      render();
    },
    setAgents(nextAgents: GitAgentCandidate[], nextSelectedId?: string) {
      agents = nextAgents;
      if (nextSelectedId) selectedAgentId = nextSelectedId;
    },
    refresh,
    render,
  };
}
