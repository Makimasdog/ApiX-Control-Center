import {html} from './html.js';

export type GitSyncRemote = {
  name: string;
  fetchUrl: string;
  pushUrl: string;
  fetchUrls?: string[];
  pushUrls?: string[];
  pushUrlCount?: number;
  mirror?: boolean;
  targetFingerprint: string;
};

export type GitSyncUpstream = {
  remote: string;
  branch: string;
  ref: string;
  trackingExists: boolean;
};

export type GitSyncStatusPayload = {
  projectId: string;
  projectName?: string;
  isRepo: boolean;
  reason?: 'not_repo' | 'parent_repo';
  error?: string;
  canWrite: boolean;
  unborn?: boolean;
  detached?: boolean;
  branch?: string | null;
  head?: string | null;
  dirty?: boolean;
  remotes: GitSyncRemote[];
  defaultRemote: string | null;
  upstream: GitSyncUpstream | null;
  ahead: number;
  behind: number;
};

export type ProjectGitSyncController = {
  setProject(projectId: string): void;
  refresh(): Promise<void>;
};

type SyncAction = 'fetch' | 'pull' | 'push';

type PendingSyncConfirm = {
  action: SyncAction;
  projectId: string;
  projectName: string;
  branch: string | null;
  head: string | null;
  remote: string;
  fetchUrl: string;
  pushUrl: string;
  targetFingerprint: string;
  upstreamRef: string;
  firstPush: boolean;
  ahead: number;
  behind: number;
};

function escapeText(value: string): string {
  return value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
}

function escapeAttr(value: string): string {
  return escapeText(value).replaceAll('"', '&quot;');
}

export function mountProjectGitSync(
  host: HTMLElement,
  options: {
    onSynced?: () => void;
    onBanner?: (text: string, kind: 'error' | 'info') => void;
  } = {},
): ProjectGitSyncController {
  let projectId = '';
  let sync: GitSyncStatusPayload | null = null;
  let selectedRemote = '';
  let pending: PendingSyncConfirm | null = null;
  let busy = false;
  let syncGen = 0;
  let writeGen = 0;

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
      throw new Error(typeof data?.error === 'string' ? data.error : 'Git 同步请求失败');
    }
    return data as T;
  }

  function resolveSelectedRemote(next: GitSyncStatusPayload): string {
    if (selectedRemote && next.remotes.some(r => r.name === selectedRemote)) {
      return selectedRemote;
    }
    return next.defaultRemote ?? next.remotes[0]?.name ?? '';
  }

  function render() {
    if (!projectId || !sync || !sync.isRepo) {
      host.hidden = true;
      host.innerHTML = '';
      return;
    }
    host.hidden = false;
    const remotes = sync.remotes ?? [];
    const activeRemote = resolveSelectedRemote(sync);
    selectedRemote = activeRemote;

    const remoteControl =
      remotes.length === 0
        ? '<span class="git-sync-muted">未配置远端</span>'
        : remotes.length === 1
          ? `<span class="git-sync-remote-tag" data-git-sync-remote-name>${escapeText(remotes[0]?.name ?? '')}</span>`
          : `<select class="git-sync-select" data-git-sync-remote aria-label="选择远端">${remotes
              .map(
                r =>
                  `<option value="${escapeAttr(r.name)}" ${r.name === activeRemote ? 'selected' : ''}>${escapeText(r.name)}</option>`,
              )
              .join('')}</select>`;

    const upstreamText = sync.upstream
      ? `上游 ${escapeText(sync.upstream.ref)}${sync.upstream.trackingExists ? '' : '（待 Fetch）'}`
      : sync.branch
        ? '未设置上游'
        : '无分支上游';

    const countPills = sync.upstream
      ? `<span class="git-sync-counts" data-git-sync-counts>${
          sync.ahead > 0 || sync.behind > 0
            ? `${sync.ahead > 0 ? `<span class="git-sync-pill is-ahead" title="领先上游 ${sync.ahead} 个提交">↑${sync.ahead}</span>` : ''}${sync.behind > 0 ? `<span class="git-sync-pill is-behind" title="落后上游 ${sync.behind} 个提交">↓${sync.behind}</span>` : ''}`
            : '<span class="git-sync-pill is-even">已对齐</span>'
        }</span>`
      : '';

    const activeRemoteObj = remotes.find(r => r.name === activeRemote) ?? null;
    const hasMultiPush = (activeRemoteObj?.pushUrlCount ?? activeRemoteObj?.pushUrls?.length ?? 1) > 1;
    const isMirror = Boolean(activeRemoteObj?.mirror);
    const pushBlockedReason = isMirror
      ? '远端已配置 mirror 模式，禁止在工作台推送'
      : hasMultiPush
        ? '远端配置了多个推送目标，禁止在工作台推送'
        : '';

    const canRemote = sync.canWrite && !busy && Boolean(activeRemote);
    const canPull = canRemote && !sync.unborn && !sync.detached && Boolean(sync.upstream) && !sync.dirty;
    const canPush = canRemote && !sync.unborn && !sync.detached && (!sync.upstream || sync.upstream.remote === activeRemote) && !pushBlockedReason;
    const isFirstPush = Boolean(sync.branch && !sync.upstream);

    const confirmTargetUrl = pending ? (pending.action === 'push' ? pending.pushUrl || pending.fetchUrl : pending.fetchUrl) : '';
    const confirmShortFp = pending?.targetFingerprint ? pending.targetFingerprint.replace(/^sha256:/, '').slice(0, 12) : '';

    const confirmMarkup = pending
      ? html`<div class="git-sync-confirm" data-git-sync-confirm role="region" aria-label="同步操作确认">
          <div class="git-sync-confirm-title">${
            pending.action === 'fetch'
              ? '确认执行 Fetch'
              : pending.action === 'pull'
                ? '确认仅快进 Pull (--ff-only)'
                : pending.firstPush
                  ? '确认首次推送并关联上游 (-u)'
                  : '确认安全普通 Push'
          }</div>
          <dl class="git-sync-confirm-meta">
            <div><dt>项目</dt><dd>${pending.projectName || pending.projectId}</dd></div>
            <div><dt>分支</dt><dd>${pending.branch ?? '无（分离/空仓库）'}</dd></div>
            <div><dt>HEAD</dt><dd><code>${pending.head ? pending.head.slice(0, 7) : 'UNBORN'}</code></dd></div>
            <div><dt>远端</dt><dd>${pending.remote}</dd></div>
            <div><dt>脱敏地址</dt><dd data-git-sync-confirm-url title="${confirmTargetUrl}">${confirmTargetUrl || '未知'}</dd></div>
            <div><dt>目标</dt><dd>${
              pending.action === 'fetch'
                ? `拉取 ${pending.remote} 远端引用（不改工作区）`
                : pending.action === 'pull'
                  ? `${pending.upstreamRef}（仅快进 --ff-only）`
                  : pending.firstPush
                    ? `${pending.remote}/${pending.branch}（新建上游，仅单分支，禁附标签）`
                    : `${pending.upstreamRef}（仅单分支，禁附标签）`
            }</dd></div>
            <div><dt>目标指纹</dt><dd><code data-git-sync-confirm-fingerprint>${confirmShortFp || '无'}</code></dd></div>
            <div><dt>领先/落后</dt><dd>↑${pending.ahead} / ↓${pending.behind}</dd></div>
          </dl>
          <div class="git-sync-confirm-actions">
            <button type="button" class="primary-button git-sync-confirm-btn" data-git-sync-confirm-submit ${busy ? 'disabled' : ''}>${busy ? '执行中…' : '确认执行'}</button>
            <button type="button" class="outline-button git-sync-confirm-btn" data-git-sync-confirm-cancel ${busy ? 'disabled' : ''}>取消</button>
          </div>
        </div>`
      : '';

    const pushTitle = pushBlockedReason || '仅推送当前单分支，不附带标签';
    const warningMarkup = pushBlockedReason
      ? `<div class="git-sync-warning" data-git-sync-push-blocked>${escapeText(pushBlockedReason)}</div>`
      : '';

    host.innerHTML =
      `<div class="git-sync-head">
        <span class="git-sync-title">远程同步</span>
        <div class="git-sync-remote-wrap">${remoteControl}${countPills}</div>
      </div>
      <div class="git-sync-upstream" data-git-sync-upstream>${upstreamText}</div>
      ${warningMarkup}
      <div class="git-sync-actions">
        <button type="button" class="outline-button git-sync-btn" data-git-sync-action="fetch" ${canRemote ? '' : 'disabled'}>Fetch</button>
        <button type="button" class="outline-button git-sync-btn" data-git-sync-action="pull" ${canPull ? '' : 'disabled'} title="${sync.dirty ? '工作区有未提交更改，禁止 Pull' : '仅快进拉取 (--ff-only)'}">Pull</button>
        <button type="button" class="outline-button git-sync-btn" data-git-sync-action="push" ${canPush ? '' : 'disabled'} title="${escapeAttr(pushTitle)}">${isFirstPush ? '首推 (-u)' : 'Push'}</button>
      </div>` + confirmMarkup;
  }

  async function refresh() {
    if (!projectId) {
      sync = null;
      render();
      return;
    }
    const id = projectId;
    const gen = ++syncGen;
    try {
      const next = await requestJson<GitSyncStatusPayload>(`/api/projects/${encodeURIComponent(id)}/git/sync`);
      if (id !== projectId || gen !== syncGen) return;
      sync = next;
      selectedRemote = resolveSelectedRemote(next);
      render();
    } catch (error) {
      if (id !== projectId || gen !== syncGen) return;
      options.onBanner?.(error instanceof Error ? error.message : String(error), 'error');
    }
  }

  async function executeConfirmed() {
    if (!projectId || !pending || busy) return;
    const id = projectId;
    const snapshot = pending;
    const wGen = ++writeGen;
    busy = true;
    options.onBanner?.('', 'info');
    render();
    try {
      const endpoint = snapshot.action;
      const result = await requestJson<GitSyncStatusPayload & {firstPush?: boolean}>(
        `/api/projects/${encodeURIComponent(id)}/git/${endpoint}`,
        {
          expectedProjectId: snapshot.projectId,
          expectedBranch: snapshot.branch,
          expectedHead: snapshot.head,
          remote: snapshot.remote,
          expectedRemote: snapshot.remote,
          expectedUpstream: snapshot.upstreamRef || null,
          expectedTargetFingerprint: snapshot.targetFingerprint,
          confirmed: true,
        },
      );
      if (id !== projectId || wGen !== writeGen) return;
      syncGen++;
      sync = result;
      pending = null;
      selectedRemote = resolveSelectedRemote(result);
      const label =
        snapshot.action === 'fetch'
          ? `已从 ${snapshot.remote} 完成 Fetch`
          : snapshot.action === 'pull'
            ? `已完成仅快进 Pull (${snapshot.upstreamRef})`
            : result.firstPush
              ? `已完成首次推送并关联上游 ${snapshot.remote}/${snapshot.branch}`
              : `已安全推送至 ${snapshot.remote}/${snapshot.branch}`;
      options.onBanner?.(label, 'info');
      options.onSynced?.();
    } catch (error) {
      if (id !== projectId || wGen !== writeGen) return;
      pending = null;
      options.onBanner?.(error instanceof Error ? error.message : String(error), 'error');
    } finally {
      if (id === projectId && wGen === writeGen) {
        busy = false;
        render();
      }
    }
  }

  host.addEventListener('change', event => {
    const target = event.target as HTMLElement;
    if (target.matches('[data-git-sync-remote]')) {
      selectedRemote = (target as HTMLSelectElement).value;
      pending = null;
      render();
    }
  });

  host.addEventListener('click', event => {
    const target = event.target as Element;

    const actionBtn = target.closest<HTMLButtonElement>('[data-git-sync-action]');
    if (actionBtn && sync && sync.isRepo) {
      const action = actionBtn.dataset.gitSyncAction as SyncAction;
      const remote = resolveSelectedRemote(sync);
      const remoteObj = sync.remotes.find(r => r.name === remote);
      if (!remote || !remoteObj) return;
      pending = {
        action,
        projectId: sync.projectId,
        projectName: sync.projectName ?? '',
        branch: sync.branch ?? null,
        head: sync.head ?? null,
        remote,
        fetchUrl: remoteObj.fetchUrl ?? '',
        pushUrl: remoteObj.pushUrl ?? remoteObj.fetchUrl ?? '',
        targetFingerprint: remoteObj.targetFingerprint ?? '',
        upstreamRef: sync.upstream?.ref ?? '',
        firstPush: action === 'push' && !sync.upstream,
        ahead: sync.ahead ?? 0,
        behind: sync.behind ?? 0,
      };
      options.onBanner?.('', 'info');
      render();
      return;
    }

    if (target.closest('[data-git-sync-confirm-cancel]')) {
      pending = null;
      render();
      return;
    }

    if (target.closest('[data-git-sync-confirm-submit]')) {
      void executeConfirmed();
    }
  });

  return {
    setProject(nextProjectId: string) {
      if (nextProjectId === projectId) return;
      projectId = nextProjectId;
      syncGen++;
      writeGen++;
      sync = null;
      selectedRemote = '';
      pending = null;
      busy = false;
      render();
    },
    refresh,
  };
}
