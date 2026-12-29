import { createHash } from 'node:crypto';
import { existsSync, lstatSync, openSync, readSync, closeSync, realpathSync, statSync } from 'node:fs';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { git } from './git.mjs';
import { generateLocalCommitSuggestion, getCommitGraphLog } from './project-git-plus.mjs';
import { createProjectGitStashMerge } from './project-git-stash-merge.mjs';
import { createProjectGitHunks, inspectDiffHunks } from './project-git-hunks.mjs';
import { isSensitiveProjectPath } from './project-editor.mjs';
import { classifyReaderFile, maxReaderBytesForKind, packageReaderContent, readerError, readWorkspaceReaderFile } from './file-reader.mjs';

const real = realpathSync.native;
const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key)));
const run = (cwd, args, options = {}) => git(
  cwd,
  ['--no-optional-locks', '-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null', '-c', 'core.quotepath=false', ...args],
  { env: { ...env, GIT_TERMINAL_PROMPT: '0', GIT_ALLOW_PROTOCOL: '', GIT_LITERAL_PATHSPECS: '1' }, timeout: 15000, ...options },
);

const MAX_STATUS_ENTRIES = 500;
const MAX_DIFF_BYTES = 131072;
const MAX_DIFF_LINES = 1500;
const MAX_BATCH_PATHS = 200;
const PATH_CHUNK_SIZE = 50;
const COMMIT_HOOK_NAMES = ['pre-commit', 'prepare-commit-msg', 'commit-msg', 'post-commit'];

async function assertNoActiveCommitHooks(repoRoot) {
  const hooksDirRaw = await git(
    repoRoot,
    ['--no-optional-locks', '-c', 'core.fsmonitor=false', 'rev-parse', '--path-format=absolute', '--git-path', 'hooks'],
    { env: { ...env, GIT_TERMINAL_PROMPT: '0', GIT_ALLOW_PROTOCOL: '', GIT_LITERAL_PATHSPECS: '1' }, timeout: 5000 },
  ).then(s => s.trim(), () => '');
  if (!hooksDirRaw || !existsSync(hooksDirRaw)) return;
  let dirStat;
  try {
    dirStat = statSync(hooksDirRaw);
  } catch {
    return;
  }
  if (!dirStat.isDirectory()) return;
  for (const hookName of COMMIT_HOOK_NAMES) {
    const hookPath = resolve(hooksDirRaw, hookName);
    if (!existsSync(hookPath)) continue;
    let st;
    try {
      st = statSync(hookPath);
    } catch {
      continue;
    }
    const active = process.platform === 'win32' ? st.isFile() : (st.isFile() && (st.mode & 0o111) !== 0);
    if (active) {
      throw new Error(`当前仓库存在有效的 Git 提交钩子（${hookName}），为避免绕过或执行不可信钩子，请在终端中完成提交`);
    }
  }
}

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
    output = await run(projectPath, ['rev-parse', '--path-format=absolute', '--show-toplevel', '--git-common-dir']);
  } catch (error) {
    const notRepo = error?.code === 128 && !error.killed && !error.signal &&
      /^fatal: not a git repository(?: \(or any of the parent directories\))?: \.git\s*$/i.test(error.stderr ?? '');
    return { isRepo: false, reason: 'not_repo', error: '当前项目不是 Git 仓库', probeFailed: !notRepo };
  }
  const [root, common] = output.trimEnd().split(/\r?\n/);
  if (!root || !common) {
    return { isRepo: false, reason: 'not_repo', error: '当前项目不是 Git 仓库', probeFailed: true };
  }
  if (relative(real(root), real(projectPath))) {
    return { isRepo: false, reason: 'parent_repo', error: '当前项目位于上级 Git 仓库子目录，已拒绝访问上级仓库' };
  }
  return { isRepo: true, root: real(root), common: real(common) };
}

function validateFilePath(repoRoot, filePath) {
  if (typeof filePath !== 'string' || !filePath || filePath.length > 1024 || /[\0\r\n]/.test(filePath)) {
    throw new Error('文件路径无效');
  }
  if (isAbsolute(filePath) || /^[a-zA-Z]:/.test(filePath) || filePath.startsWith('/') || filePath.startsWith('\\')) {
    throw new Error('文件路径不能为绝对路径');
  }
  const parts = filePath.split(/[/\\]/);
  if (parts.some(part => part === '..' || part.toLowerCase() === '.git')) {
    throw new Error('文件路径越界或包含受保护目录');
  }
  const target = resolve(repoRoot, filePath);
  if (outside(repoRoot, target) || target === repoRoot) {
    throw new Error('文件路径超出项目目录范围');
  }
  if (existsSync(target)) {
    const stat = lstatSync(target);
    if (!stat.isSymbolicLink() && outside(repoRoot, real(target))) {
      throw new Error('文件路径超出项目目录范围');
    }
  }
  return filePath.replaceAll('\\', '/');
}

function validateFilePaths(repoRoot, paths) {
  if (!Array.isArray(paths) || paths.length === 0 || paths.length > MAX_BATCH_PATHS) {
    throw new Error('请提供有效的文件路径列表（1 至 200 个）');
  }
  return [...new Set(paths.map(p => validateFilePath(repoRoot, p)))];
}

async function validateBranchName(cwd, name) {
  if (typeof name !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9._/-]{0,99}$/.test(name) || name.includes('..') || name.includes('@{') || name.endsWith('.lock') || name.endsWith('/')) {
    throw new Error('分支名无效');
  }
  await run(cwd, ['check-ref-format', '--branch', name]).catch(() => {
    throw new Error('分支名无效');
  });
}

function isConflictPair(x, y) {
  return x === 'U' || y === 'U' || (x === 'A' && y === 'A') || (x === 'D' && y === 'D');
}

function parsePorcelainStatus(output) {
  const tokens = output.split('\0');
  const conflicts = [];
  const staged = [];
  const changes = [];
  const untracked = [];
  let total = 0;
  let truncated = false;

  for (let i = 0; i < tokens.length; i++) {
    const record = tokens[i];
    if (!record) continue;
    if (total >= MAX_STATUS_ENTRIES) {
      truncated = true;
      break;
    }
    const x = record[0];
    const y = record[1];
    const filePath = record.slice(3);
    let origPath;
    if (x === 'R' || x === 'C' || y === 'R' || y === 'C') {
      origPath = tokens[++i];
    }
    total++;
    if (isConflictPair(x, y)) {
      conflicts.push({ path: filePath, status: `${x}${y}` });
    } else if (x === '?' && y === '?') {
      untracked.push({ path: filePath, status: '??' });
    } else {
      if (x !== ' ' && x !== '!') {
        staged.push({ path: filePath, status: x, ...(origPath ? { origPath } : {}) });
      }
      if (y !== ' ' && y !== '!') {
        changes.push({ path: filePath, status: y });
      }
    }
  }
  return { conflicts, staged, changes, untracked, truncated };
}

function parseBranches(output) {
  return output
    .split(/\r?\n/)
    .filter(Boolean)
    .map(line => {
      const [name, sha, oid, headMark] = line.split('\t');
      return { name, sha, oid, current: headMark === '*' };
    });
}

function computeStateToken(head, branch, stagedRaw, mergeHead = null, stashTop = '') {
  const h = createHash('sha256');
  h.update(`${head ?? 'UNBORN'}\0${branch ?? 'DETACHED'}\0${mergeHead ?? ''}\0${stashTop}\0`);
  h.update(stagedRaw);
  return h.digest('hex');
}

function clipDiffText(raw) {
  let text = raw;
  let truncated = false;
  if (Buffer.byteLength(text, 'utf8') > MAX_DIFF_BYTES) {
    text = Buffer.from(text, 'utf8').subarray(0, MAX_DIFF_BYTES).toString('utf8');
    truncated = true;
  }
  const lines = text.split(/\r?\n/);
  if (lines.length > MAX_DIFF_LINES) {
    text = lines.slice(0, MAX_DIFF_LINES).join('\n');
    truncated = true;
  }
  return { diff: text, truncated };
}

function readUntrackedDiff(repoRoot, safePath) {
  const fullPath = resolve(repoRoot, safePath);
  if (!existsSync(fullPath)) {
    throw new Error('文件不存在');
  }
  const lstat = lstatSync(fullPath);
  if (lstat.isSymbolicLink()) {
    throw new Error('不支持预览符号链接文件');
  }
  if (outside(repoRoot, real(fullPath))) {
    throw new Error('文件路径超出项目目录范围');
  }
  if (lstat.isDirectory()) {
    return { binary: false, truncated: false, diff: '' };
  }
  if (!lstat.isFile()) {
    throw new Error('目标路径不是普通文件');
  }
  const toRead = Math.min(lstat.size, MAX_DIFF_BYTES);
  const buffer = Buffer.alloc(toRead);
  const fd = openSync(fullPath, 'r');
  try {
    readSync(fd, buffer, 0, toRead, 0);
  } finally {
    closeSync(fd);
  }
  if (buffer.includes(0)) {
    return { binary: true, truncated: false, diff: '' };
  }
  const content = buffer.toString('utf8');
  const rawLines = content.split(/\r?\n/);
  if (rawLines.length > 1 && rawLines.at(-1) === '') rawLines.pop();
  let truncated = lstat.size > MAX_DIFF_BYTES;
  let lines = rawLines;
  if (lines.length > MAX_DIFF_LINES) {
    lines = lines.slice(0, MAX_DIFF_LINES);
    truncated = true;
  }
  const header = `@@ -0,0 +1,${lines.length} @@`;
  const body = lines.map(line => `+${line}`).join('\n');
  return { binary: false, truncated, diff: lines.length ? `${header}\n${body}` : header };
}

export function createProjectGit({ project, permissions, dataDir }) {
  const storage = real(dataDir);

  function authorize(id, expectedPath) {
    const current = project(id);
    if ((expectedPath && current.path !== expectedPath) || permissions.get(id).mode !== 'full_access') {
      throw new Error('请确认项目目录并授予完全访问权限');
    }
  }

  async function requireRepo(id) {
    const { path } = project(id);
    const repo = await resolveRepo(path, storage);
    if (!repo.isRepo) {
      throw new Error(repo.error);
    }
    return { path, repo };
  }

  async function getStatus(id) {
    const { path } = project(id);
    const canWrite = permissions.get(id).mode === 'full_access';
    const repo = await resolveRepo(path, storage);
    if (!repo.isRepo) {
      const status = { projectId: id, isRepo: false, reason: repo.reason, error: repo.error, canWrite };
      // 控制面直接转发此对象。仅供进程内接力判断，不改变既有 HTTP 响应。
      if (repo.probeFailed) Object.defineProperty(status, 'probeFailed', { value: true });
      return status;
    }

    const [branchRaw, headRaw, statusRaw, stagedRaw, branchesRaw, mergeAndStash] = await Promise.all([
      run(repo.root, ['symbolic-ref', '--quiet', '--short', 'HEAD']).then(s => s.trim(), () => null),
      run(repo.root, ['rev-parse', '--verify', 'HEAD']).then(s => s.trim(), () => null),
      run(repo.root, ['status', '--porcelain=v1', '-z', '-uall', '--ignore-submodules=none']),
      run(repo.root, ['diff', '--cached', '--raw', '--no-abbrev', '-z']),
      run(repo.root, ['for-each-ref', '--format=%(refname:short)%09%(objectname:short)%09%(objectname)%09%(HEAD)', 'refs/heads']),
      stashMerge.readMergeAndStashState(repo.root),
    ]);

    const parsed = parsePorcelainStatus(statusRaw);
    const branches = parseBranches(branchesRaw);
    const dirty = parsed.conflicts.length > 0 || parsed.staged.length > 0 || parsed.changes.length > 0 || parsed.untracked.length > 0 || parsed.truncated;
    const stateToken = computeStateToken(headRaw, branchRaw, stagedRaw, mergeAndStash.mergeHead, mergeAndStash.stashes[0]?.hash ?? '');

    return {
      projectId: id,
      isRepo: true,
      canWrite,
      unborn: !headRaw,
      detached: !branchRaw && Boolean(headRaw),
      branch: branchRaw,
      head: headRaw,
      dirty,
      stateToken,
      ...parsed,
      branches,
      ...mergeAndStash,
    };
  }

  async function getDiff(id, { path: filePath, scope = 'unstaged' } = {}) {
    if (!['staged', 'unstaged', 'untracked', 'conflict'].includes(scope)) {
      throw new Error('差异范围无效');
    }
    const { repo } = await requireRepo(id);
    const safePath = validateFilePath(repo.root, filePath);

    if (scope === 'untracked') {
      const st = await run(repo.root, ['status', '--porcelain=v1', '-z', '-uall', '--', safePath]);
      const records = st.split('\0').filter(Boolean);
      if (records.length !== 1 || records[0] !== `?? ${safePath}`) {
        throw new Error('目标文件不是未跟踪的非忽略文件');
      }
      const result = readUntrackedDiff(repo.root, safePath);
      return { projectId: id, path: safePath, scope, ...result, hunkInfo: inspectDiffHunks({ raw: '', path: safePath, scope, binary: result.binary, truncated: result.truncated }) };
    }

    const args = scope === 'staged'
      ? ['diff', '--cached', '--no-color', '--no-ext-diff', '--no-textconv', '--', safePath]
      : ['diff', '--no-color', '--no-ext-diff', '--no-textconv', '--', safePath];

    let raw = await run(repo.root, args);
    if (!raw && scope === 'conflict') {
      const st = await run(repo.root, ['status', '--porcelain=v1', '-z', '--', safePath]);
      const records = st.split('\0').filter(Boolean);
      const isConflict = records.some(r => r.length >= 4 && r.slice(3) === safePath && isConflictPair(r[0], r[1]));
      if (!isConflict) {
        throw new Error('目标文件当前未处于冲突状态');
      }
      const fallback = readUntrackedDiff(repo.root, safePath);
      return { projectId: id, path: safePath, scope, ...fallback, hunkInfo: inspectDiffHunks({ raw: '', path: safePath, scope, binary: fallback.binary, truncated: fallback.truncated, conflicted: true }) };
    }

    const binary = /^Binary files .* differ$/m.test(raw) || /^GIT binary patch$/m.test(raw);
    if (binary) {
      return { projectId: id, path: safePath, scope, binary: true, truncated: false, diff: '', hunkInfo: inspectDiffHunks({ raw, path: safePath, scope, binary: true, truncated: false, conflicted: scope === 'conflict' }) };
    }
    const clipped = clipDiffText(raw);
    return { projectId: id, path: safePath, scope, binary: false, ...clipped, hunkInfo: inspectDiffHunks({ raw, path: safePath, scope, binary: false, truncated: clipped.truncated, conflicted: scope === 'conflict' }) };
  }

  async function getReaderContent(id, { path: filePath, scope = 'unstaged' } = {}) {
    if (!['staged', 'unstaged', 'untracked', 'conflict'].includes(scope)) {
      throw readerError('预览范围无效', 400, 'INVALID_SCOPE');
    }
    const { repo } = await requireRepo(id);
    const safePath = validateFilePath(repo.root, filePath);
    if (isSensitiveProjectPath(safePath)) {
      throw readerError('敏感文件受保护，禁止预览内容', 403, 'SENSITIVE_FILE');
    }

    // 非暂存范围一律读工作区当前文件；暂存范围严格读索引 stage 0，绝不回退到工作区。
    if (scope !== 'staged') {
      return readWorkspaceReaderFile(repo.root, safePath);
    }

    const classified = classifyReaderFile(safePath);
    if (!classified) {
      packageReaderContent(safePath, Buffer.alloc(0), 'index');
    }

    let listing;
    try {
      listing = await run(repo.root, ['ls-files', '--stage', '-z', '--', safePath], { encoding: 'utf8' });
    } catch {
      throw readerError('读取 Git 暂存区索引失败', 400, 'GIT_INDEX_READ_FAILED');
    }
    const entries = String(listing).split('\0').filter(Boolean).map(record => {
      const tab = record.indexOf('\t');
      if (tab < 0) return null;
      const fields = record.slice(0, tab).split(' ');
      return { oid: fields[1] ?? '', stage: fields[2] ?? '', path: record.slice(tab + 1) };
    }).filter(item => item && item.path === safePath);

    const stageZero = entries.find(item => item.stage === '0');
    if (!stageZero || !/^[0-9a-f]{40,64}$/i.test(stageZero.oid)) {
      if (entries.length) throw readerError('该文件在索引中存在未解决冲突，无法读取暂存版本', 409, 'GIT_CONFLICT_INDEX');
      throw readerError('该文件在暂存区中已删除或不存在，没有可预览的暂存内容', 404, 'INDEX_BLOB_NOT_FOUND');
    }

    const limit = maxReaderBytesForKind(classified.kind);
    let sizeRaw;
    try {
      sizeRaw = await run(repo.root, ['cat-file', '-s', stageZero.oid], { encoding: 'utf8' });
    } catch {
      throw readerError('读取 Git 暂存对象大小失败', 400, 'GIT_BLOB_SIZE_FAILED');
    }
    const byteSize = Number(String(sizeRaw).trim());
    if (!Number.isSafeInteger(byteSize) || byteSize < 0) {
      throw readerError('Git 暂存对象大小无效', 400, 'GIT_BLOB_SIZE_INVALID');
    }
    if (byteSize > limit) {
      throw readerError(`暂存文件超出预览大小上限（${Math.round(limit / (1024 * 1024))} MB）`, 413, 'FILE_TOO_LARGE');
    }

    let raw;
    try {
      raw = await run(repo.root, ['cat-file', 'blob', stageZero.oid], {
        encoding: 'buffer',
        maxBuffer: limit + 4096,
        timeout: 20000,
      });
    } catch {
      throw readerError('读取 Git 暂存文件内容失败', 400, 'GIT_BLOB_READ_FAILED');
    }
    return packageReaderContent(safePath, Buffer.isBuffer(raw) ? raw : Buffer.from(raw), 'index');
  }

  async function getLog(id, { limit = 40 } = {}) {
    const { repo } = await requireRepo(id);
    const result = await getCommitGraphLog(run, repo.root, { limit });
    return { projectId: id, ...result };
  }

  async function getCommitSuggestion(id) {
    const { repo } = await requireRepo(id);
    const result = await generateLocalCommitSuggestion(run, repo.root);
    return { projectId: id, ...result };
  }

  async function stageFiles(id, { paths } = {}) {
    authorize(id);
    const { path, repo } = await requireRepo(id);
    const safePaths = validateFilePaths(repo.root, paths);
    authorize(id, path);
    for (let i = 0; i < safePaths.length; i += PATH_CHUNK_SIZE) {
      await run(repo.root, ['add', '--', ...safePaths.slice(i, i + PATH_CHUNK_SIZE)]);
    }
    return getStatus(id);
  }

  async function unstageFiles(id, { paths } = {}) {
    authorize(id);
    const { path, repo } = await requireRepo(id);
    const safePaths = validateFilePaths(repo.root, paths);
    const head = await run(repo.root, ['rev-parse', '--verify', 'HEAD']).then(s => s.trim(), () => null);
    authorize(id, path);
    for (let i = 0; i < safePaths.length; i += PATH_CHUNK_SIZE) {
      const chunk = safePaths.slice(i, i + PATH_CHUNK_SIZE);
      if (!head) {
        await run(repo.root, ['rm', '--cached', '-r', '--', ...chunk]);
      } else {
        await run(repo.root, ['restore', '--staged', '--', ...chunk]);
      }
    }
    return getStatus(id);
  }

  async function commitStaged(id, { message, expectedState } = {}) {
    authorize(id);
    const { path, repo } = await requireRepo(id);
    const text = typeof message === 'string' ? message.trim() : '';
    if (!text) {
      throw new Error('请输入提交说明');
    }
    if (text.length > 5000) {
      throw new Error('提交说明过长（最多 5000 字）');
    }
    const status = await getStatus(id);
    if (status.conflicts.length > 0) {
      throw new Error('存在未解决的冲突，无法提交');
    }
    if (status.truncated) {
      throw new Error('变更文件数量超过显示上限（500 项），存在未展示的变更，请在终端确认并提交');
    }
    if (status.staged.length === 0) {
      throw new Error('没有已暂存的更改，请先暂存文件后再提交');
    }
    if (typeof expectedState !== 'string' || !expectedState || expectedState !== status.stateToken) {
      throw new Error('暂存区或当前分支已发生变化，请刷新确认后再提交');
    }
    await assertNoActiveCommitHooks(repo.root);
    authorize(id, path);
    await run(repo.root, ['commit', '-F', '-'], { input: `${text}\n` });
    return { committed: true, status: await getStatus(id) };
  }

  async function handleBranch(id, { action, name } = {}) {
    authorize(id);
    if (action !== 'create' && action !== 'switch') {
      throw new Error('分支操作无效');
    }
    const { path, repo } = await requireRepo(id);
    await validateBranchName(repo.root, name);
    const dirty = Boolean(await run(repo.root, ['status', '--porcelain=v1', '-z', '--untracked-files=normal', '--ignore-submodules=none']));
    if (dirty) {
      throw new Error('工作区存在未提交或未跟踪的改动，暂不允许切换分支');
    }
    authorize(id, path);
    if (action === 'create') {
      await run(repo.root, ['switch', '-c', name]);
    } else {
      await run(repo.root, ['switch', '--', name]);
    }
    return getStatus(id);
  }

  const stashMerge = createProjectGitStashMerge({
    run,
    cleanEnv: { ...env, GIT_TERMINAL_PROMPT: '0', GIT_ALLOW_PROTOCOL: '' },
    authorize,
    requireRepo,
    validateFilePath,
    validateBranchName,
    assertNoActiveCommitHooks,
    isConflictPair,
    outside,
    real,
    getStatus,
  });

  const hunks = createProjectGitHunks({
    run,
    authorize,
    requireRepo,
    validateFilePath,
    isConflictPair,
    getStatus,
    maxDiffBytes: MAX_DIFF_BYTES,
    maxDiffLines: MAX_DIFF_LINES,
  });

  return {
    getStatus,
    getDiff,
    getReaderContent,
    getLog,
    getCommitSuggestion,
    stageFiles,
    unstageFiles,
    applyHunk: hunks.applyHunk,
    commitStaged,
    handleBranch,
    mergeBranch: stashMerge.mergeBranch,
    getConflict: stashMerge.getConflict,
    resolveConflict: stashMerge.resolveConflict,
    completeMerge: stashMerge.completeMerge,
    listStashes: stashMerge.listStashes,
    saveStash: stashMerge.saveStash,
    applyStash: stashMerge.applyStash,
  };
}
