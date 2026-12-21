import { createHash } from 'node:crypto';
import { existsSync, realpathSync, statSync } from 'node:fs';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { git } from './git.mjs';

const real = realpathSync.native;
const baseEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key)));

const runLocal = (cwd, args, options = {}) => git(
  cwd,
  [
    '--no-optional-locks',
    '-c', 'core.fsmonitor=false',
    '-c', 'core.hooksPath=/dev/null',
    '-c', 'core.quotepath=false',
    '-c', 'credential.helper=',
    ...args,
  ],
  {
    env: {
      ...baseEnv,
      GIT_TERMINAL_PROMPT: '0',
      GIT_ASKPASS: '',
      GCM_INTERACTIVE: 'never',
      GIT_ALLOW_PROTOCOL: '',
      GIT_LITERAL_PATHSPECS: '1',
    },
    timeout: 15000,
    ...options,
  },
);

const runRemote = (cwd, args, options = {}) => git(
  cwd,
  [
    '--no-optional-locks',
    '-c', 'core.fsmonitor=false',
    '-c', 'core.hooksPath=/dev/null',
    '-c', 'core.quotepath=false',
    '-c', 'protocol.ext.allow=never',
    '-c', 'credential.helper=',
    ...args,
  ],
  {
    env: {
      ...baseEnv,
      GIT_TERMINAL_PROMPT: '0',
      GIT_ASKPASS: '',
      GCM_INTERACTIVE: 'never',
      GIT_ALLOW_PROTOCOL: 'file:https:ssh',
      GIT_LITERAL_PATHSPECS: '1',
    },
    timeout: 30000,
    ...options,
  },
);

function outside(parent, target) {
  const rel = relative(parent, target);
  return isAbsolute(rel) || rel === '..' || rel.startsWith('..' + sep);
}

async function resolveRepo(projectPath, storage) {
  if (!isAbsolute(projectPath) || relative(real(projectPath), resolve(projectPath)) || !outside(projectPath, storage)) {
    throw new Error('项目必须是可访问的本地目录');
  }
  if (!outside(storage, projectPath) && !/^project-worktree-[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(relative(storage, projectPath))) {
    throw new Error('项目目录不可访问');
  }
  let output;
  try {
    output = await runLocal(projectPath, ['rev-parse', '--path-format=absolute', '--show-toplevel', '--git-common-dir']);
  } catch {
    return { isRepo: false, reason: 'not_repo', error: '当前项目不是 Git 仓库' };
  }
  const [root, common] = output.trimEnd().split(/\r?\n/);
  if (!root || !common) {
    return { isRepo: false, reason: 'not_repo', error: '当前项目不是 Git 仓库' };
  }
  if (relative(real(root), real(projectPath))) {
    return { isRepo: false, reason: 'parent_repo', error: '当前项目位于上级 Git 仓库子目录，已拒绝访问上级仓库' };
  }
  return { isRepo: true, root: real(root), common: real(common) };
}

function validateRemoteName(name) {
  if (typeof name !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,99}$/.test(name) || name.includes('..')) {
    throw new Error('远端名称无效');
  }
  return name;
}

function sanitizeRemoteUrl(url) {
  if (typeof url !== 'string') return '';
  return url
    .replace(/([a-zA-Z][a-zA-Z0-9+.-]*:\/\/)([^/@\s]+)@/g, '$1***@')
    .replace(/([?&](?:token|access_token|password|secret|key|auth)=)[^&\s]+/gi, '$1***');
}

function parseRemotes(remoteVerboseOutput, mirrorMap = new Map()) {
  const map = new Map();
  for (const line of remoteVerboseOutput.split(/\r?\n/)) {
    if (!line) continue;
    const match = /^([^\t]+)\t(.+?)\s+\((fetch|push)\)$/.exec(line);
    if (!match) continue;
    const [, name, url, kind] = match;
    let entry = map.get(name);
    if (!entry) {
      entry = {
        name,
        rawFetchUrls: [],
        rawPushUrls: [],
        fetchUrls: [],
        pushUrls: [],
        mirror: Boolean(mirrorMap.get(name)),
      };
      map.set(name, entry);
    }
    const safeUrl = sanitizeRemoteUrl(url);
    if (kind === 'fetch') {
      entry.rawFetchUrls.push(url);
      entry.fetchUrls.push(safeUrl);
    } else {
      entry.rawPushUrls.push(url);
      entry.pushUrls.push(safeUrl);
    }
  }
  return [...map.values()];
}

function parseMirrorConfig(mirrorOutput) {
  const map = new Map();
  for (const line of mirrorOutput.split(/\r?\n/)) {
    if (!line) continue;
    const match = /^remote\.(.+)\.mirror\s+(.*)$/.exec(line);
    if (!match) continue;
    const [, name, val] = match;
    map.set(name, /^(true|yes|on|1)$/i.test(val.trim()));
  }
  return map;
}

function computeTargetFingerprint({ name, rawFetchUrls, rawPushUrls, mirror, branch, upstream }) {
  const payload = JSON.stringify({
    name,
    fetchUrls: rawFetchUrls,
    pushUrls: rawPushUrls,
    mirror: Boolean(mirror),
    branch: branch ?? null,
    upstream: upstream ? { remote: upstream.remote, branch: upstream.branch } : null,
  });
  return `sha256:${createHash('sha256').update(payload).digest('hex')}`;
}

async function assertNoActiveHook(repoRoot, hookName, actionLabel) {
  const hooksDirRaw = await git(
    repoRoot,
    ['--no-optional-locks', '-c', 'core.fsmonitor=false', 'rev-parse', '--path-format=absolute', '--git-path', 'hooks'],
    {
      env: {
        ...baseEnv,
        GIT_TERMINAL_PROMPT: '0',
        GIT_ASKPASS: '',
        GCM_INTERACTIVE: 'never',
        GIT_ALLOW_PROTOCOL: '',
        GIT_LITERAL_PATHSPECS: '1',
      },
      timeout: 5000,
    },
  ).then(s => s.trim(), () => '');
  if (!hooksDirRaw || !existsSync(hooksDirRaw)) return;
  let dirStat;
  try {
    dirStat = statSync(hooksDirRaw);
  } catch {
    return;
  }
  if (!dirStat.isDirectory()) return;
  const hookPath = resolve(hooksDirRaw, hookName);
  if (!existsSync(hookPath)) return;
  let st;
  try {
    st = statSync(hookPath);
  } catch {
    return;
  }
  const active = process.platform === 'win32' ? st.isFile() : (st.isFile() && (st.mode & 0o111) !== 0);
  if (active) {
    throw new Error(`当前仓库存在有效的 Git 钩子（${hookName}），为避免绕过或执行不可信钩子，请在终端中完成${actionLabel}`);
  }
}

export function createProjectGitSync({ project, permissions, dataDir }) {
  const storage = real(dataDir);

  function authorize(id, expectedProjectId, expectedPath) {
    if (expectedProjectId !== undefined && expectedProjectId !== id) {
      throw new Error('目标项目不匹配，请刷新后重新确认');
    }
    const current = project(id);
    if ((expectedPath && current.path !== expectedPath) || permissions.get(id).mode !== 'full_access') {
      throw new Error('请确认项目目录并授予完全访问权限');
    }
    return current;
  }

  async function requireRepo(id) {
    const current = project(id);
    const repo = await resolveRepo(current.path, storage);
    if (!repo.isRepo) {
      throw new Error(repo.error);
    }
    return { current, repo };
  }

  async function readSyncState(id, repoRoot, current) {
    const canWrite = permissions.get(id).mode === 'full_access';
    const [branchRaw, headRaw, remoteVerboseRaw, mirrorRaw, statusRaw] = await Promise.all([
      runLocal(repoRoot, ['symbolic-ref', '--quiet', '--short', 'HEAD']).then(s => s.trim(), () => null),
      runLocal(repoRoot, ['rev-parse', '--verify', 'HEAD']).then(s => s.trim(), () => null),
      runLocal(repoRoot, ['remote', '-v']).catch(() => ''),
      runLocal(repoRoot, ['config', '--get-regexp', '^remote\\..*\\.mirror$']).catch(() => ''),
      runLocal(repoRoot, ['status', '--porcelain=v1', '-z', '--untracked-files=normal', '--ignore-submodules=none']),
    ]);

    const mirrorMap = parseMirrorConfig(mirrorRaw);
    const parsedRemotes = parseRemotes(remoteVerboseRaw, mirrorMap);
    const dirty = Boolean(statusRaw);
    let upstream = null;
    let ahead = 0;
    let behind = 0;

    if (branchRaw) {
      const [upRemote, upMerge, upTracking] = await Promise.all([
        runLocal(repoRoot, ['config', '--get', `branch.${branchRaw}.remote`]).then(s => s.trim(), () => ''),
        runLocal(repoRoot, ['config', '--get', `branch.${branchRaw}.merge`]).then(s => s.trim(), () => ''),
        runLocal(repoRoot, ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{upstream}']).then(s => s.trim(), () => ''),
      ]);
      if (upRemote && upMerge) {
        const upBranch = upMerge.replace(/^refs\/heads\//, '');
        upstream = {
          remote: upRemote,
          branch: upBranch,
          ref: `${upRemote}/${upBranch}`,
          trackingExists: Boolean(upTracking),
        };
        if (upTracking && headRaw) {
          const countsRaw = await runLocal(repoRoot, ['rev-list', '--left-right', '--count', '@{upstream}...HEAD']).then(s => s.trim(), () => '');
          const [bStr, aStr] = countsRaw.split(/\s+/);
          behind = Number.parseInt(bStr ?? '0', 10) || 0;
          ahead = Number.parseInt(aStr ?? '0', 10) || 0;
        }
      }
    }

    const remotes = parsedRemotes.map(entry => ({
      name: entry.name,
      fetchUrl: entry.fetchUrls[0] ?? '',
      pushUrl: entry.pushUrls[0] ?? entry.fetchUrls[0] ?? '',
      fetchUrls: entry.fetchUrls,
      pushUrls: entry.pushUrls,
      pushUrlCount: entry.pushUrls.length,
      mirror: entry.mirror,
      targetFingerprint: computeTargetFingerprint({
        name: entry.name,
        rawFetchUrls: entry.rawFetchUrls,
        rawPushUrls: entry.rawPushUrls,
        mirror: entry.mirror,
        branch: branchRaw,
        upstream,
      }),
    }));

    const defaultRemote =
      (upstream?.remote && remotes.some(r => r.name === upstream.remote) ? upstream.remote : null) ??
      (remotes.some(r => r.name === 'origin') ? 'origin' : null) ??
      (remotes[0]?.name ?? null);

    return {
      projectId: id,
      projectName: current.name ?? '',
      isRepo: true,
      canWrite,
      unborn: !headRaw,
      detached: !branchRaw && Boolean(headRaw),
      branch: branchRaw,
      head: headRaw,
      dirty,
      remotes,
      defaultRemote,
      upstream,
      ahead,
      behind,
    };
  }

  async function getSyncStatus(id) {
    const current = project(id);
    const canWrite = permissions.get(id).mode === 'full_access';
    const repo = await resolveRepo(current.path, storage);
    if (!repo.isRepo) {
      return {
        projectId: id,
        projectName: current.name ?? '',
        isRepo: false,
        reason: repo.reason,
        error: repo.error,
        canWrite,
        remotes: [],
        defaultRemote: null,
        upstream: null,
        ahead: 0,
        behind: 0,
      };
    }
    return readSyncState(id, repo.root, current);
  }

  async function verifySyncTarget(id, body) {
    if (!body || typeof body !== 'object') {
      throw new Error('请求参数无效');
    }
    if (body.confirmed !== true) {
      throw new Error('操作前必须确认目标项目、分支、HEAD 与远端');
    }
    if (body.force) {
      throw new Error('禁止强制推送或强行覆盖远端');
    }
    if (body.url || body.refspec || body.command || body.args || body.tags || body.followTags || body.all || body.mirror || body.branches) {
      throw new Error('不允许传入自定义 URL、refspec、标签、多分支或命令参数');
    }
    authorize(id, body.expectedProjectId);
    const { current, repo } = await requireRepo(id);
    const remote = validateRemoteName(body.remote);
    if (body.expectedRemote !== undefined && body.expectedRemote !== remote) {
      throw new Error('目标远端已发生变化，请刷新后重新确认');
    }
    const live = await readSyncState(id, repo.root, current);
    const remoteEntry = live.remotes.find(r => r.name === remote);
    if (!remoteEntry) {
      throw new Error(`远端 "${remote}" 不存在`);
    }
    if (!Object.hasOwn(body, 'expectedBranch') || (body.expectedBranch ?? null) !== (live.branch ?? null)) {
      throw new Error('当前分支已发生变化，请刷新后重新确认');
    }
    if (!Object.hasOwn(body, 'expectedHead') || (body.expectedHead ?? null) !== (live.head ?? null)) {
      throw new Error('当前 HEAD 已发生变化，请刷新后重新确认');
    }
    if (Object.hasOwn(body, 'expectedUpstream')) {
      const liveUpRef = live.upstream ? `${live.upstream.remote}/${live.upstream.branch}` : null;
      const expectedUpRef = typeof body.expectedUpstream === 'string'
        ? (body.expectedUpstream || null)
        : (body.expectedUpstream && typeof body.expectedUpstream === 'object'
            ? `${body.expectedUpstream.remote}/${body.expectedUpstream.branch}`
            : null);
      if (expectedUpRef !== liveUpRef) {
        throw new Error('上游分支已发生变化，请刷新后重新确认');
      }
    }
    if (typeof body.expectedTargetFingerprint !== 'string' || !body.expectedTargetFingerprint) {
      throw new Error('缺少目标指纹确认，请刷新后重新确认');
    }
    if (body.expectedTargetFingerprint !== remoteEntry.targetFingerprint) {
      throw new Error('远端地址、pushurl 或上游分支已发生变化，请刷新后重新确认');
    }
    authorize(id, body.expectedProjectId, current.path);
    return { current, repo, remote, remoteEntry, live };
  }

  async function fetchRemote(id, body = {}) {
    const { current, repo, remote } = await verifySyncTarget(id, body);
    await runRemote(repo.root, ['fetch', '--no-recurse-submodules', '--', remote]);
    return readSyncState(id, repo.root, current);
  }

  async function pullRemote(id, body = {}) {
    const { current, repo, remote, live } = await verifySyncTarget(id, body);
    if (live.unborn) {
      throw new Error('空仓库尚无提交，无法执行 Pull');
    }
    if (live.detached || !live.branch) {
      throw new Error('当前处于分离 HEAD 状态，无法执行 Pull');
    }
    if (!live.upstream) {
      throw new Error('当前分支尚未设置上游分支，无法执行 Pull');
    }
    if (remote !== live.upstream.remote) {
      throw new Error(`当前分支上游为 "${live.upstream.remote}"，与目标远端 "${remote}" 不一致`);
    }
    if (live.dirty) {
      throw new Error('工作区存在未提交更改，请先提交或清理后再执行 Pull');
    }
    await assertNoActiveHook(repo.root, 'post-merge', '拉取');
    try {
      await runRemote(repo.root, ['pull', '--ff-only', '--no-rebase', '--', remote, live.upstream.branch]);
    } catch (error) {
      const msg = `${error?.stderr ?? ''}\n${error?.message ?? ''}`;
      if (/Not possible to fast-forward|diverging branches|non-fast-forward/i.test(msg)) {
        throw new Error('当前分支与上游存在分叉，无法仅快进（fast-forward）拉取，请在终端处理');
      }
      throw new Error(error?.stderr?.trim() || error?.message || 'Pull 失败');
    }
    return readSyncState(id, repo.root, current);
  }

  async function pushRemote(id, body = {}) {
    const { current, repo, remote, remoteEntry, live } = await verifySyncTarget(id, body);
    if (live.unborn) {
      throw new Error('空仓库尚无提交，无法执行 Push');
    }
    if (live.detached || !live.branch) {
      throw new Error('当前处于分离 HEAD 状态，无法执行 Push');
    }
    if (remoteEntry.mirror) {
      throw new Error('远端已配置 mirror 模式，为避免批量覆盖远端引用，已禁止在工作台推送，请在终端处理');
    }
    if (remoteEntry.pushUrlCount > 1) {
      throw new Error('远端配置了多个推送目标（pushurl），已禁止在工作台推送，请在终端处理');
    }
    const firstPush = !live.upstream;
    if (!firstPush && remote !== live.upstream.remote) {
      throw new Error(`当前分支上游为 "${live.upstream.remote}"，与目标远端 "${remote}" 不一致`);
    }
    await assertNoActiveHook(repo.root, 'pre-push', '推送');
    const srcRef = `refs/heads/${live.branch}`;
    const dstRef = firstPush ? `refs/heads/${live.branch}` : `refs/heads/${live.upstream.branch}`;
    const args = firstPush
      ? ['-c', 'push.followTags=false', 'push', '-u', '--no-follow-tags', '--porcelain', '--', remote, `${srcRef}:${dstRef}`]
      : ['-c', 'push.followTags=false', 'push', '--no-follow-tags', '--porcelain', '--', remote, `${srcRef}:${dstRef}`];
    try {
      await runRemote(repo.root, args);
    } catch (error) {
      const msg = `${error?.stderr ?? ''}\n${error?.message ?? ''}`;
      if (/non-fast-forward|fetch first|rejected/i.test(msg)) {
        throw new Error('远端存在本地尚未拉取的提交，普通推送被拒绝；请先 Fetch 并仅快进 Pull，或在终端处理');
      }
      throw new Error(error?.stderr?.trim() || error?.message || 'Push 失败');
    }
    const status = await readSyncState(id, repo.root, current);
    return { ...status, firstPush };
  }

  return {
    getSyncStatus,
    fetchRemote,
    pullRemote,
    pushRemote,
  };
}
