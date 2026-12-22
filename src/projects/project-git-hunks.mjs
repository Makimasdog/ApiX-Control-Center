import { createHash } from 'node:crypto';

const HUNK_HEADER_RE = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(.*)$/;
const HEX64_RE = /^[a-f0-9]{64}$/i;
const VALID_ACTIONS = new Set(['stage', 'unstage', 'revert']);

function sha256Hex(value) {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

function formatRange(oldStart, oldCount, newStart, newCount) {
  const oldRange = oldCount === 0
    ? `原 L${oldStart}（插入）`
    : oldCount === 1
      ? `原 L${oldStart}`
      : `原 L${oldStart}–L${oldStart + oldCount - 1}`;
  const newRange = newCount === 0
    ? `新 L${newStart}（删除）`
    : newCount === 1
      ? `新 L${newStart}`
      : `新 L${newStart}–L${newStart + newCount - 1}`;
  return `${oldRange} → ${newRange}`;
}

function detectUnsupportedHeaderReason(headerLines) {
  for (const line of headerLines) {
    if (line.startsWith('new file mode ')) return '新增文件暂不支持按块操作，请整文件暂存';
    if (line.startsWith('deleted file mode ')) return '删除文件暂不支持按块操作，请整文件处理';
    if (line.startsWith('rename from ') || line.startsWith('rename to ')) return '重命名文件暂不支持按块操作，请整文件处理';
    if (line.startsWith('copy from ') || line.startsWith('copy to ')) return '复制文件暂不支持按块操作，请整文件处理';
    if (line.startsWith('old mode ') || line.startsWith('new mode ')) return '文件权限变更暂不支持按块操作，请整文件处理';
    if (line.startsWith('Subproject commit ')) return '子模块变更不支持按块操作';
    if (line.startsWith('GIT binary patch') || /^Binary files .* differ$/.test(line)) {
      return '二进制文件不支持按块操作';
    }
  }
  return '';
}

function splitDiffLines(raw) {
  const lines = raw.split('\n');
  if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
  return lines;
}

export function parseUnifiedDiffHunks(raw, { path, scope }) {
  const lines = splitDiffLines(raw);
  const fileHeader = [];
  const hunks = [];
  let current = null;
  let fileSections = 0;

  for (const line of lines) {
    if (line.startsWith('diff --git ')) {
      fileSections++;
      if (fileSections > 1) {
        return { fileHeader: [], hunks: [], unsupportedReason: '检测到多个文件差异，不支持按块操作' };
      }
    }
    const match = HUNK_HEADER_RE.exec(line);
    if (match) {
      if (current) hunks.push(current);
      const oldStart = Number(match[1]);
      const oldCount = match[2] === undefined ? 1 : Number(match[2]);
      const newStart = Number(match[3]);
      const newCount = match[4] === undefined ? 1 : Number(match[4]);
      current = {
        index: hunks.length,
        header: line,
        oldStart,
        oldCount,
        newStart,
        newCount,
        added: 0,
        removed: 0,
        bodyLines: [],
      };
      continue;
    }
    if (current) {
      if (line.startsWith('+') && !line.startsWith('+++')) current.added++;
      else if (line.startsWith('-') && !line.startsWith('---')) current.removed++;
      current.bodyLines.push(line);
    } else {
      fileHeader.push(line);
    }
  }
  if (current) hunks.push(current);

  const unsupportedReason = detectUnsupportedHeaderReason(fileHeader);
  if (unsupportedReason) {
    return { fileHeader, hunks: [], unsupportedReason };
  }

  const enriched = hunks.map(hunk => {
    const hunkHash = sha256Hex(JSON.stringify({
      v: 1,
      scope,
      path,
      header: hunk.header,
      bodyLines: hunk.bodyLines,
    }));
    const previewLines = hunk.bodyLines.slice(0, 12);
    const previewSuffix = hunk.bodyLines.length > 12 ? `\n…（共 ${hunk.bodyLines.length} 行）` : '';
    return {
      index: hunk.index,
      header: hunk.header,
      oldStart: hunk.oldStart,
      oldCount: hunk.oldCount,
      newStart: hunk.newStart,
      newCount: hunk.newCount,
      added: hunk.added,
      removed: hunk.removed,
      rangeLabel: formatRange(hunk.oldStart, hunk.oldCount, hunk.newStart, hunk.newCount),
      hunkHash,
      preview: `${hunk.header}\n${previewLines.join('\n')}${previewSuffix}`,
      patch: `${fileHeader.join('\n')}\n${hunk.header}\n${hunk.bodyLines.join('\n')}\n`,
    };
  });

  return { fileHeader, hunks: enriched, unsupportedReason: '' };
}

export function inspectDiffHunks({ raw, path, scope, binary = false, truncated = false, conflicted = false }) {
  const diffHash = raw ? sha256Hex(raw) : '';
  if (conflicted) {
    return { diffHash, actionable: false, disabledReason: '冲突文件不支持按块操作，请先解决冲突', hunks: [] };
  }
  if (scope !== 'staged' && scope !== 'unstaged') {
    return { diffHash, actionable: false, disabledReason: '仅已跟踪的暂存或工作区更改支持按块操作', hunks: [] };
  }
  if (binary) {
    return { diffHash, actionable: false, disabledReason: '二进制文件不支持按块操作', hunks: [] };
  }
  if (truncated) {
    return { diffHash, actionable: false, disabledReason: '差异过长已截断，不支持按块操作，请整文件处理或在终端操作', hunks: [] };
  }
  if (!raw) {
    return { diffHash, actionable: false, disabledReason: '没有可操作的文本差异', hunks: [] };
  }
  const parsed = parseUnifiedDiffHunks(raw, { path, scope });
  if (parsed.unsupportedReason) {
    return { diffHash, actionable: false, disabledReason: parsed.unsupportedReason, hunks: [] };
  }
  if (parsed.hunks.length === 0) {
    return { diffHash, actionable: false, disabledReason: '没有可识别的代码块', hunks: [] };
  }
  const publicHunks = parsed.hunks.map(({ patch: _patch, ...rest }) => rest);
  return { diffHash, actionable: true, hunks: publicHunks };
}

function validateHunkRequest(id, payload) {
  if (!payload || typeof payload !== 'object') {
    throw new Error('按块操作参数无效');
  }
  if ('patch' in payload || 'diff' in payload) {
    throw new Error('不接收任意补丁，请刷新后按服务端代码块操作');
  }
  if (payload.projectId !== undefined && payload.projectId !== id) {
    throw new Error('项目与当前请求不匹配，请刷新后重试');
  }
  const { action, scope, expectedDiffHash, expectedHunkHash, expectedState, confirm } = payload;
  if (!VALID_ACTIONS.has(action)) {
    throw new Error('代码块操作无效');
  }
  const requiredScope = action === 'unstage' ? 'staged' : 'unstaged';
  if (scope !== requiredScope) {
    throw new Error(action === 'unstage' ? '仅已暂存块支持取消暂存' : '仅未暂存块支持暂存或撤销');
  }
  if (action === 'revert' && confirm !== true) {
    throw new Error('撤销代码块需要明确确认');
  }
  if (typeof expectedDiffHash !== 'string' || !HEX64_RE.test(expectedDiffHash)) {
    throw new Error('缺少有效的差异版本校验');
  }
  if (typeof expectedHunkHash !== 'string' || !HEX64_RE.test(expectedHunkHash)) {
    throw new Error('缺少有效的代码块内容校验');
  }
  if (typeof expectedState !== 'string' || !HEX64_RE.test(expectedState)) {
    throw new Error('缺少有效的仓库状态校验，请刷新后重试');
  }
  return { action, scope, expectedDiffHash, expectedHunkHash, expectedState };
}

export function createProjectGitHunks({
  run,
  authorize,
  requireRepo,
  validateFilePath,
  isConflictPair,
  getStatus,
  maxDiffBytes,
  maxDiffLines,
}) {
  async function assertPathEligibleForHunk(repoRoot, safePath, scope) {
    const st = await run(repoRoot, ['status', '--porcelain=v1', '-z', '-uall', '--', safePath]);
    const records = st.split('\0').filter(Boolean);
    if (records.length === 0) {
      throw new Error('目标文件当前没有变更，请刷新后再操作');
    }
    for (const record of records) {
      if (record.length < 4) continue;
      const x = record[0];
      const y = record[1];
      if (isConflictPair(x, y)) {
        throw new Error('冲突文件不支持按块操作，请先解决冲突');
      }
      if (x === '?' && y === '?') {
        throw new Error('未跟踪文件不支持按块操作，请整文件暂存');
      }
      if (scope === 'staged' && (x === 'R' || x === 'C' || x === 'A' || x === 'D')) {
        throw new Error('新增、删除或重命名文件暂不支持按块操作，请整文件处理');
      }
      if (scope === 'unstaged' && y === 'D') {
        throw new Error('删除文件暂不支持按块操作，请整文件处理');
      }
    }
  }

  async function applyHunk(id, payload = {}) {
    authorize(id);
    const { action, scope, expectedDiffHash, expectedHunkHash, expectedState } = validateHunkRequest(id, payload);
    const { path: projectPath, repo } = await requireRepo(id);
    const safePath = validateFilePath(repo.root, payload.path);

    const status = await getStatus(id);
    if (status.truncated) {
      throw new Error('变更文件数量超过显示上限，暂不支持按块操作');
    }
    if (status.stateToken !== expectedState) {
      throw new Error('仓库状态已变化（分支、提交或暂存区已更新），请刷新后再操作');
    }
    await assertPathEligibleForHunk(repo.root, safePath, scope);

    const diffArgs = scope === 'staged'
      ? ['diff', '--cached', '--no-color', '--no-ext-diff', '--no-textconv', '--', safePath]
      : ['diff', '--no-color', '--no-ext-diff', '--no-textconv', '--', safePath];
    const raw = await run(repo.root, diffArgs);

    const binary = /^Binary files .* differ$/m.test(raw) || /^GIT binary patch$/m.test(raw);
    if (binary) {
      throw new Error('二进制文件不支持按块操作');
    }
    const truncated = Buffer.byteLength(raw, 'utf8') > maxDiffBytes || splitDiffLines(raw).length > maxDiffLines;
    if (truncated) {
      throw new Error('差异过长已截断，不支持按块操作，请整文件处理或在终端操作');
    }
    if (!raw) {
      throw new Error('目标文件当前没有可操作的文本差异，请刷新');
    }
    const currentDiffHash = sha256Hex(raw);
    if (currentDiffHash !== expectedDiffHash) {
      throw new Error('文件差异已过期或被外部修改，请刷新后再操作');
    }

    const parsed = parseUnifiedDiffHunks(raw, { path: safePath, scope });
    if (parsed.unsupportedReason) {
      throw new Error(parsed.unsupportedReason);
    }
    const matches = parsed.hunks.filter(hunk => hunk.hunkHash === expectedHunkHash);
    if (matches.length !== 1) {
      throw new Error('目标代码块已变化或无法唯一匹配，请刷新后再操作');
    }
    const target = matches[0];

    authorize(id, projectPath);
    const applyBase = action === 'stage'
      ? ['apply', '--cached', '--whitespace=nowarn']
      : action === 'unstage'
        ? ['apply', '--cached', '--reverse', '--whitespace=nowarn']
        : ['apply', '--reverse', '--whitespace=nowarn'];

    await run(repo.root, [...applyBase, '--check', '-'], { input: target.patch });
    await run(repo.root, [...applyBase, '-'], { input: target.patch });

    return {
      applied: true,
      action,
      path: safePath,
      scope,
      hunkHash: target.hunkHash,
      rangeLabel: target.rangeLabel,
      status: await getStatus(id),
    };
  }

  return {
    applyHunk,
  };
}
