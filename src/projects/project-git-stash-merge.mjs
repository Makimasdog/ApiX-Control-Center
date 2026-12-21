import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

const MAX_CONFLICT_BYTES = 262144;
const MAX_STASH_ENTRIES = 50;

function sha256Hex(buffer) {
  return createHash('sha256').update(buffer).digest('hex');
}

function hasConflictMarkers(text) {
  return /^(<<<<<<< |>>>>>>> )/m.test(text);
}

function isValidGitOid(value) {
  return typeof value === 'string' && /^[a-f0-9]{40,64}$/i.test(value);
}

function parseStashes(output) {
  return output
    .split(/\r?\n/)
    .filter(Boolean)
    .map(line => {
      const [ref, hash, date, ...subjectParts] = line.split('\t');
      return {
        ref,
        hash,
        shortHash: hash ? hash.slice(0, 7) : '',
        date,
        message: subjectParts.join('\t'),
      };
    });
}

async function assertPathInConflict(run, repoRoot, safePath, isConflictPair) {
  const st = await run(repoRoot, ['status', '--porcelain=v1', '-z', '--', safePath]);
  const records = st.split('\0').filter(Boolean);
  const match = records.find(r => r.length >= 4 && r.slice(3) === safePath && isConflictPair(r[0], r[1]));
  if (!match) {
    throw new Error('目标文件当前未处于冲突状态');
  }
  return `${match[0]}${match[1]}`;
}

async function readStageBlob(run, repoRoot, stage, safePath) {
  const spec = `:${stage}:${safePath}`;
  const sizeRaw = await run(repoRoot, ['cat-file', '-s', spec]).then(s => s.trim(), () => null);
  if (sizeRaw === null) {
    return { exists: false, binary: false, truncated: false, content: '' };
  }
  const size = Number(sizeRaw);
  if (!Number.isFinite(size) || size > MAX_CONFLICT_BYTES) {
    return { exists: true, binary: false, truncated: true, content: '' };
  }
  const content = await run(repoRoot, ['show', spec], { maxBuffer: MAX_CONFLICT_BYTES + 4096 }).catch(() => null);
  if (content === null) {
    return { exists: false, binary: false, truncated: false, content: '' };
  }
  if (content.includes('\0')) {
    return { exists: true, binary: true, truncated: false, content: '' };
  }
  return { exists: true, binary: false, truncated: false, content };
}

function readWorkingFile(repoRoot, safePath, outside, real) {
  const fullPath = resolve(repoRoot, safePath);
  if (outside(repoRoot, fullPath) || fullPath === repoRoot) {
    throw new Error('文件路径超出项目目录范围');
  }
  if (!existsSync(fullPath)) {
    return { exists: false, binary: false, truncated: false, hash: 'MISSING', content: '', fullPath };
  }
  const lstat = lstatSync(fullPath);
  if (lstat.isSymbolicLink()) {
    throw new Error('不支持处理符号链接冲突文件');
  }
  if (outside(repoRoot, real(fullPath))) {
    throw new Error('文件路径超出项目目录范围');
  }
  if (!lstat.isFile()) {
    throw new Error('目标路径不是普通文件');
  }
  const bytes = readFileSync(fullPath);
  const hash = sha256Hex(bytes);
  if (bytes.includes(0)) {
    return { exists: true, binary: true, truncated: false, hash, content: '', fullPath };
  }
  if (bytes.length > MAX_CONFLICT_BYTES) {
    return { exists: true, binary: false, truncated: true, hash, content: '', fullPath };
  }
  return { exists: true, binary: false, truncated: false, hash, content: bytes.toString('utf8'), fullPath };
}

export function createProjectGitStashMerge({
  run,
  cleanEnv,
  authorize,
  requireRepo,
  validateFilePath,
  validateBranchName,
  assertNoActiveCommitHooks,
  isConflictPair,
  outside,
  real,
  getStatus,
}) {
  async function readMergeAndStashState(repoRoot) {
    const [mergeHead, stashesRaw] = await Promise.all([
      run(repoRoot, ['rev-parse', '--verify', '--quiet', 'MERGE_HEAD']).then(s => s.trim(), () => null),
      run(repoRoot, ['stash', 'list', '-n', String(MAX_STASH_ENTRIES), '--format=%gd%x09%H%x09%aI%x09%gs']).then(parseStashes, () => []),
    ]);
    let mergeMessage = null;
    if (mergeHead) {
      const msgPath = await run(repoRoot, ['rev-parse', '--path-format=absolute', '--git-path', 'MERGE_MSG']).then(s => s.trim(), () => '');
      if (msgPath && existsSync(msgPath)) {
        try {
          mergeMessage = readFileSync(msgPath, 'utf8').slice(0, 2000).trim() || null;
        } catch {
          mergeMessage = null;
        }
      }
    }
    return {
      merging: Boolean(mergeHead),
      mergeHead,
      mergeMessage,
      stashes: stashesRaw,
    };
  }

  async function mergeBranch(id, { branch, confirm, expectedState, expectedTargetHead } = {}) {
    authorize(id);
    if (confirm !== true) {
      throw new Error('合并分支前需要明确确认');
    }
    const { path, repo } = await requireRepo(id);
    await validateBranchName(repo.root, branch);
    const status = await getStatus(id);
    if (status.unborn) {
      throw new Error('空仓库暂无可合并的提交');
    }
    if (status.merging) {
      throw new Error('当前正处于合并状态，请先完成或处理现有冲突');
    }
    if (status.branch === branch) {
      throw new Error('不能将当前分支合并到自身');
    }
    if (!status.branches.some(b => b.name === branch)) {
      throw new Error('目标本地分支不存在');
    }
    if (status.dirty) {
      throw new Error('工作区存在未提交或未跟踪的改动，请先提交或储藏后再合并分支');
    }
    if (typeof expectedState !== 'string' || !expectedState || expectedState !== status.stateToken) {
      throw new Error('仓库状态已发生变化，请刷新确认后再合并');
    }
    if (!isValidGitOid(expectedTargetHead)) {
      throw new Error('缺少目标分支提交校验信息，请刷新分支列表后重试');
    }
    const targetHead = await run(repo.root, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`]).then(s => s.trim(), () => null);
    if (!targetHead) {
      throw new Error('目标本地分支不存在');
    }
    if (targetHead.toLowerCase() !== expectedTargetHead.toLowerCase()) {
      throw new Error('目标分支指向已发生变化，请刷新确认后再合并');
    }
    await assertNoActiveCommitHooks(repo.root);
    authorize(id, path);

    const preHead = status.head;
    const canFastForward = await run(repo.root, ['merge-base', '--is-ancestor', preHead, targetHead]).then(() => true, () => false);

    try {
      await run(repo.root, ['merge', '--no-edit', targetHead]);
      const nextStatus = await getStatus(id);
      const alreadyUpToDate = nextStatus.head === preHead;
      return {
        merged: true,
        conflicted: false,
        fastForward: !alreadyUpToDate && canFastForward,
        alreadyUpToDate,
        status: nextStatus,
      };
    } catch (error) {
      const nextStatus = await getStatus(id);
      if (nextStatus.merging || nextStatus.conflicts.length > 0) {
        return {
          merged: false,
          conflicted: true,
          fastForward: false,
          alreadyUpToDate: false,
          status: nextStatus,
        };
      }
      throw error;
    }
  }

  async function getConflict(id, { path: filePath } = {}) {
    const { repo } = await requireRepo(id);
    const safePath = validateFilePath(repo.root, filePath);
    const conflictStatus = await assertPathInConflict(run, repo.root, safePath, isConflictPair);
    const [base, ours, theirs] = await Promise.all([
      readStageBlob(run, repo.root, 1, safePath),
      readStageBlob(run, repo.root, 2, safePath),
      readStageBlob(run, repo.root, 3, safePath),
    ]);
    const working = readWorkingFile(repo.root, safePath, outside, real);
    const binary = working.binary || base.binary || ours.binary || theirs.binary;
    const truncated = working.truncated || base.truncated || ours.truncated || theirs.truncated;

    return {
      projectId: id,
      path: safePath,
      conflictStatus,
      binary,
      truncated,
      workingExists: working.exists,
      workingHash: working.hash,
      workingContent: working.content,
      base,
      ours,
      theirs,
    };
  }

  async function resolveConflict(id, { path: filePath, content, expectedWorkingHash, markResolved = true } = {}) {
    authorize(id);
    const { path, repo } = await requireRepo(id);
    const safePath = validateFilePath(repo.root, filePath);
    await assertPathInConflict(run, repo.root, safePath, isConflictPair);

    if (typeof content !== 'string') {
      throw new Error('请提供有效的冲突解决文本内容');
    }
    if (Buffer.byteLength(content, 'utf8') > MAX_CONFLICT_BYTES) {
      throw new Error('冲突解决内容过大（超过 256 KB），请在终端处理');
    }
    if (typeof expectedWorkingHash !== 'string' || !expectedWorkingHash) {
      throw new Error('缺少工作区文件版本校验信息，请刷新冲突视图后重试');
    }
    const current = readWorkingFile(repo.root, safePath, outside, real);
    if (current.binary) {
      throw new Error('二进制冲突文件不支持文本编辑解决，请在终端处理');
    }
    if (current.hash !== expectedWorkingHash) {
      throw new Error('文件内容已在外部被修改，请刷新冲突视图后再保存，避免覆盖新编辑');
    }
    if (markResolved && hasConflictMarkers(content)) {
      throw new Error('文件内容仍包含冲突标记（<<<<<<< / ======= / >>>>>>>），请先完成编辑后再标记已解决');
    }

    authorize(id, path);
    mkdirSync(dirname(current.fullPath), { recursive: true });
    const bytes = Buffer.from(content, 'utf8');
    writeFileSync(current.fullPath, bytes);
    const workingHash = sha256Hex(bytes);

    if (markResolved) {
      await run(repo.root, ['add', '--', safePath]);
    }
    return {
      resolved: true,
      markedResolved: Boolean(markResolved),
      workingHash,
      status: await getStatus(id),
    };
  }

  async function completeMerge(id, { message, expectedState } = {}) {
    authorize(id);
    const { path, repo } = await requireRepo(id);
    const status = await getStatus(id);
    if (!status.merging) {
      throw new Error('当前未处于合并状态');
    }
    if (status.conflicts.length > 0) {
      throw new Error('仍有未解决的冲突文件，请先解决全部冲突');
    }
    if (status.truncated) {
      throw new Error('变更文件数量超过显示上限（500 项），请在终端确认并完成合并');
    }
    if (typeof expectedState !== 'string' || !expectedState || expectedState !== status.stateToken) {
      throw new Error('仓库状态已发生变化，请刷新确认后再完成合并');
    }
    await assertNoActiveCommitHooks(repo.root);

    const customMsg = typeof message === 'string' ? message.trim() : '';
    if (customMsg.length > 5000) {
      throw new Error('提交说明过长（最多 5000 字）');
    }
    authorize(id, path);
    if (customMsg) {
      await run(repo.root, ['commit', '-F', '-'], { input: `${customMsg}\n` });
    } else {
      await run(repo.root, ['commit', '--no-edit']);
    }
    return { completed: true, status: await getStatus(id) };
  }

  async function listStashes(id) {
    const { repo } = await requireRepo(id);
    const stashesRaw = await run(repo.root, [
      'stash',
      'list',
      '-n',
      String(MAX_STASH_ENTRIES),
      '--format=%gd%x09%H%x09%aI%x09%gs',
    ]).then(parseStashes, () => []);
    return { projectId: id, stashes: stashesRaw };
  }

  async function saveStash(id, { message, includeUntracked = false, expectedState } = {}) {
    authorize(id);
    const { path, repo } = await requireRepo(id);
    const status = await getStatus(id);
    if (status.unborn) {
      throw new Error('空仓库暂无提交，无法创建储藏');
    }
    if (status.merging || status.conflicts.length > 0) {
      throw new Error('合并或冲突状态暂不支持创建储藏');
    }
    if (typeof expectedState !== 'string' || !expectedState || expectedState !== status.stateToken) {
      throw new Error('仓库状态已发生变化，请刷新确认后再储藏');
    }
    const withUntracked = Boolean(includeUntracked);
    const hasChanges = status.staged.length > 0 || status.changes.length > 0 || (withUntracked && status.untracked.length > 0);
    if (!hasChanges) {
      throw new Error('当前没有可储藏的更改');
    }
    const msg = typeof message === 'string' ? message.trim() : '';
    if (msg.length > 200 || /[\0\r\n]/.test(msg)) {
      throw new Error('储藏说明无效（最多 200 字，不能包含换行）');
    }
    authorize(id, path);
    const args = ['stash', 'push', ...(withUntracked ? ['-u'] : []), ...(msg ? ['-m', msg] : [])];
    await run(repo.root, args, cleanEnv ? { env: cleanEnv } : {});
    return { saved: true, status: await getStatus(id) };
  }

  async function applyStash(id, { ref, expectedHash, expectedState } = {}) {
    authorize(id);
    const { path, repo } = await requireRepo(id);
    if (typeof ref !== 'string' || !/^stash@\{\d+\}$/.test(ref)) {
      throw new Error('储藏记录引用无效');
    }
    if (!isValidGitOid(expectedHash)) {
      throw new Error('缺少储藏记录 OID 校验信息，请刷新储藏列表后重试');
    }
    const status = await getStatus(id);
    if (status.merging) {
      throw new Error('当前正处于合并状态，请先完成合并后再应用储藏');
    }
    if (status.dirty) {
      throw new Error('工作区存在未提交或未跟踪的改动，为保护未提交文件，请先提交或储藏当前改动后再应用储藏');
    }
    const actualHash = await run(repo.root, ['rev-parse', '--verify', '--quiet', ref]).then(s => s.trim(), () => null);
    if (!actualHash) {
      throw new Error('指定的储藏记录不存在');
    }
    if (actualHash.toLowerCase() !== expectedHash.toLowerCase()) {
      throw new Error('储藏记录已发生变化（序号可能已漂移），请刷新储藏列表确认后再应用');
    }
    if (typeof expectedState !== 'string' || !expectedState || expectedState !== status.stateToken) {
      throw new Error('仓库状态已发生变化，请刷新确认后再应用储藏');
    }
    authorize(id, path);
    try {
      await run(repo.root, ['stash', 'apply', actualHash]);
      return { applied: true, conflicted: false, preserved: true, status: await getStatus(id) };
    } catch (error) {
      const nextStatus = await getStatus(id);
      if (nextStatus.conflicts.length > 0) {
        return { applied: false, conflicted: true, preserved: true, status: nextStatus };
      }
      throw error;
    }
  }

  return {
    readMergeAndStashState,
    mergeBranch,
    getConflict,
    resolveConflict,
    completeMerge,
    listStashes,
    saveStash,
    applyStash,
  };
}
