/**
 * assistant-checkpoints.ts - 主对话逐轮检查点、任意两点差异、安全恢复与分支开新会话
 *
 * 设计约束：
 *   1. 纯文件系统内容寻址快照（存放在 dataDir/assistant-checkpoints/），绝不修改项目 .git 索引或历史。
 *   2. 按项目隔离：blob 与 manifest 路径都以项目 ID 的 SHA-256 前缀分目录，跨项目不可互读。
 *   3. 捕获工作区真实文件（含未跟踪和未提交改动），跳过符号链接、构建产物、敏感文件与超限大文件。
 *   4. 恢复前重新核对权限、会话状态、文件哈希与路径边界；默认保护人工编辑与新增未跟踪文件（不覆盖/不删除）。
 *   5. 每次执行恢复前自动创建安全备份检查点，恢复本身也可逆。
 */
import {createHash, randomUUID} from 'node:crypto';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import {dirname, isAbsolute, join, relative, resolve, sep} from 'node:path';
import type {Store} from '../coordination/contracts.js';
import {taskVersions, taskSelection} from './task-restore.js';
import {ToolError} from './tool-governance.js';

export const checkpointLimits = {
  maxFileBytes: 1024 * 1024,          // 1 MiB per file
  maxTotalBytes: 20 * 1024 * 1024,    // 20 MiB per checkpoint
  maxFiles: 500,                      // max files per checkpoint
  maxCheckpointsPerSession: 60,       // retention per session
  maxDiffBytes: 64 * 1024,            // 64 KiB per file diff
  maxOverviewDiffFiles: 30,           // inline diffs returned in overview
  maxPreviewBytes: 32 * 1024 * 1024,  // safety cap per restore
};

const EXCLUDED_DIRS = new Set([
  '.git',
  'node_modules',
  'dist',
  'build',
  'coverage',
  '.next',
  'target',
  'vendor',
  '.tmp',
  '.agents',
]);

const SENSITIVE_EXACT = new Set([
  '.npmrc',
  '.netrc',
  'model-credentials.json',
  'owner-access.json',
]);

export type CheckpointPhase = 'before' | 'after' | 'manual';
export type CheckpointSkipReason =
  | 'sensitive_file'
  | 'oversized_file'
  | 'total_size_limit'
  | 'file_count_limit'
  | 'symlink'
  | 'unreadable';

export interface CheckpointSkipped {
  path: string;
  reason: CheckpointSkipReason;
  size?: number;
}

export interface CheckpointFileEntry {
  sha256: string;
  size: number;
  mode: number;
  mtimeMs: number;
  binary: boolean;
}

export interface CheckpointRecord {
  id: string;
  sessionId: string;
  projectId: string;
  turnId: string;
  phase: CheckpointPhase;
  label: string;
  createdAt: string;
  messageEventId: number | null;
  throughEventId: number;
  summary: string;
  gitHead: string | null;
  fileCount: number;
  totalBytes: number;
  skipped: CheckpointSkipped[];
  warnings: string[];
  truncated: boolean;
  restoreFromId?: string;
  forkedFrom?: {sessionId: string; checkpointId: string};
  files: Record<string, CheckpointFileEntry>;
}

export interface CheckpointSummary extends Omit<CheckpointRecord, 'files'> {
  skippedCount: number;
  changedFromPrevious: number;
}

export interface CheckpointDiffFile {
  path: string;
  kind: 'added' | 'modified' | 'deleted';
  beforeSha256: string | null;
  afterSha256: string | null;
  beforeSize: number | null;
  afterSize: number | null;
  addedLines: number;
  removedLines: number;
  diff: string | null;
  diffTruncated: boolean;
  diffUnavailableReason: string | null;
}

export interface RestorePreviewFile {
  path: string;
  action: 'restore' | 'delete' | 'keep' | 'skip';
  status: 'clean' | 'unchanged' | 'conflict' | 'untracked_added' | 'missing_blob' | 'sensitive' | 'oversized' | 'outside_scope';
  reason: string;
  protected: boolean;
  currentSha256: string | null;
  targetSha256: string | null;
  baselineSha256: string | null;
  diff: string | null;
  diffTruncated: boolean;
}

interface SessionRow {
  id: string;
  project_id: string;
  title: string;
  status: string;
  work_mode: string;
  child_session_id: string | null;
  bot_id: string | null;
  summary: string;
  compacted_through: number;
  message_channel: string | null;
}

interface ManifestData {
  version: 1;
  projectId: string;
  sessionId: string;
  checkpoints: CheckpointRecord[];
}

export interface CheckpointDeps extends Store {
  storageDir: string;
  rootFor(projectId: string): string;
  policyFor(projectId: string): {mode: string; version: number};
  isBusy(sessionId: string): boolean;
  assertCodingClear?(session: {id: string; project_id: string}): void;
  onSessionCreated?(sessionId: string): void;
}

const sha256 = (data: Buffer | string) => createHash('sha256').update(data).digest('hex');
const projectKey = (projectId: string) => sha256('proj:' + projectId).slice(0, 32);
const sessionKey = (sessionId: string) => {
  if (!/^[a-zA-Z0-9._-]{1,128}$/.test(sessionId)) throw new ToolError('INVALID_SESSION', '会话 ID 无效', 'correct_input', {}, 400);
  return sha256('sess:' + sessionId).slice(0, 32);
};

export function isSensitiveRelativePath(relPath: string): boolean {
  const parts = relPath.split('/');
  for (const raw of parts) {
    const name = raw.toLowerCase();
    if (SENSITIVE_EXACT.has(name)) return true;
    if (/^\.env(?:\.(?!example$).+)?$/i.test(raw)) return true;
    if (/^id_(?:rsa|ed25519|ecdsa|dsa)(?:\.pub)?$/i.test(raw)) return true;
    if (/\.(?:pem|key|pfx|p12)$/i.test(raw)) return true;
  }
  return false;
}

function normalizeRelPath(relPath: string): string {
  const cleaned = relPath.replaceAll('\\', '/').replace(/^\.\//, '');
  if (!cleaned || cleaned.includes('\0') || isAbsolute(cleaned) || cleaned.startsWith('/')) {
    throw new ToolError('INVALID_PATH', '检查点文件路径无效', 'correct_input', {}, 400);
  }
  const parts = cleaned.split('/');
  if (parts.some(p => !p || p === '.' || p === '..')) {
    throw new ToolError('INVALID_PATH', '检查点文件路径越界', 'correct_input', {}, 400);
  }
  return parts.join('/');
}

function safeProjectFilePath(root: string, relPath: string): string {
  const normalized = normalizeRelPath(relPath);
  const resolvedRoot = resolve(root);
  const target = resolve(resolvedRoot, normalized);
  if (target !== resolvedRoot && !target.startsWith(resolvedRoot + sep)) {
    throw new ToolError('PATH_OUTSIDE_PROJECT', '目标路径超出项目根目录', 'correct_input', {}, 400);
  }
  let cursor = resolvedRoot;
  for (const part of normalized.split('/')) {
    cursor = join(cursor, part);
    const stat = lstatSync(cursor, {throwIfNoEntry:false});
    if (stat?.isSymbolicLink() || (stat && (cursor === target ? !stat.isFile() : !stat.isDirectory()))) {
      throw new ToolError('INVALID_PATH', '路径含链接或文件类型已变化', 'correct_input', {}, 409);
    }
  }
  return target;
}

function isBinaryBuffer(buf: Buffer): boolean {
  const sample = buf.length > 8192 ? buf.subarray(0, 8192) : buf;
  return sample.includes(0);
}

/** 只读读取 .git/HEAD，用于展示检查点采集时的 HEAD 状态；绝不修改 .git。 */
function readGitHeadReadOnly(root: string): string | null {
  try {
    const dotGit = join(root, '.git');
    if (!existsSync(dotGit)) return null;
    const stat = lstatSync(dotGit);
    let gitDir = dotGit;
    if (stat.isFile()) {
      const pointer = readFileSync(dotGit, 'utf8').trim();
      const match = /^gitdir:\s*(.+)$/.exec(pointer);
      if (!match?.[1]) return null;
      gitDir = resolve(root, match[1].trim());
    }
    const headFile = join(gitDir, 'HEAD');
    if (!existsSync(headFile)) return null;
    const head = readFileSync(headFile, 'utf8').trim();
    const refMatch = /^ref:\s*refs\/heads\/(.+)$/.exec(head);
    if (refMatch?.[1]) {
      const refPath = join(gitDir, 'refs', 'heads', refMatch[1]);
      if (existsSync(refPath)) {
        return `${refMatch[1]}@${readFileSync(refPath, 'utf8').trim().slice(0, 8)}`;
      }
      return refMatch[1];
    }
    return /^[0-9a-f]{7,40}$/i.test(head) ? head.slice(0, 8) : null;
  } catch {
    return null;
  }
}

function atomicWriteJson(filePath: string, value: unknown): void {
  mkdirSync(dirname(filePath), {recursive: true});
  const tmp = `${filePath}.${randomUUID()}.tmp`;
  try {
    writeFileSync(tmp, JSON.stringify(value), {encoding: 'utf8', mode: 0o600, flag: 'wx'});
    renameSync(tmp, filePath);
  } finally {
    if (existsSync(tmp)) {
      try { unlinkSync(tmp); } catch { /* ignore cleanup error */ }
    }
  }
}

function atomicWriteFile(filePath: string, data: Buffer, mode?: number): void {
  mkdirSync(dirname(filePath), {recursive: true});
  const tmp = `${filePath}.apix-cp-${randomUUID()}`;
  try {
    writeFileSync(tmp, data, {flag: 'wx', ...(mode !== undefined ? {mode} : {})});
    renameSync(tmp, filePath);
  } finally {
    if (existsSync(tmp)) {
      try { unlinkSync(tmp); } catch { /* ignore cleanup error */ }
    }
  }
}

/** 轻量统一 diff（LCS + 上下文 3 行），带行数和字节预算上限避免大文件卡顿。 */
export function unifiedTextDiff(beforeText: string, afterText: string, maxBytes = checkpointLimits.maxDiffBytes): {diff: string; truncated: boolean; added: number; removed: number} {
  if (beforeText === afterText) return {diff: '', truncated: false, added: 0, removed: 0};
  const a = beforeText.length ? beforeText.split('\n') : [];
  const b = afterText.length ? afterText.split('\n') : [];
  const maxLines = 1200;
  let truncated = false;
  const aSlice = a.length > maxLines ? (truncated = true, a.slice(0, maxLines)) : a;
  const bSlice = b.length > maxLines ? (truncated = true, b.slice(0, maxLines)) : b;

  // 裁剪公共前后缀，大幅减小 DP 表
  let prefix = 0;
  while (prefix < aSlice.length && prefix < bSlice.length && aSlice[prefix] === bSlice[prefix]) prefix++;
  let suffix = 0;
  while (
    suffix < aSlice.length - prefix &&
    suffix < bSlice.length - prefix &&
    aSlice[aSlice.length - 1 - suffix] === bSlice[bSlice.length - 1 - suffix]
  ) suffix++;

  const aMid = aSlice.slice(prefix, aSlice.length - suffix);
  const bMid = bSlice.slice(prefix, bSlice.length - suffix);

  let added = 0;
  let removed = 0;
  const out: string[] = [];
  const ctx = 3;
  const headerStartA = Math.max(1, prefix - ctx + 1);
  const headerStartB = Math.max(1, prefix - ctx + 1);
  out.push(`@@ -${headerStartA},${aMid.length + Math.min(ctx, prefix) + Math.min(ctx, suffix)} +${headerStartB},${bMid.length + Math.min(ctx, prefix) + Math.min(ctx, suffix)} @@`);

  for (let i = Math.max(0, prefix - ctx); i < prefix; i++) out.push(' ' + (aSlice[i] ?? ''));

  const n = aMid.length;
  const m = bMid.length;
  if (n * m <= 250000) {
    const dp: Int32Array[] = Array.from({length: n + 1}, () => new Int32Array(m + 1));
    for (let i = n - 1; i >= 0; i--) {
      const row = dp[i]!;
      const next = dp[i + 1]!;
      for (let j = m - 1; j >= 0; j--) {
        row[j] = aMid[i] === bMid[j] ? next[j + 1]! + 1 : Math.max(next[j]!, row[j + 1]!);
      }
    }
    let i = 0, j = 0;
    while (i < n && j < m) {
      if (aMid[i] === bMid[j]) {
        out.push(' ' + (aMid[i] ?? ''));
        i++; j++;
      } else if (dp[i + 1]![j]! >= dp[i]![j + 1]!) {
        out.push('-' + (aMid[i] ?? ''));
        removed++; i++;
      } else {
        out.push('+' + (bMid[j] ?? ''));
        added++; j++;
      }
    }
    while (i < n) { out.push('-' + (aMid[i] ?? '')); removed++; i++; }
    while (j < m) { out.push('+' + (bMid[j] ?? '')); added++; j++; }
  } else {
    for (const line of aMid) { out.push('-' + line); removed++; }
    for (const line of bMid) { out.push('+' + line); added++; }
    truncated = true;
  }

  for (let i = aSlice.length - suffix; i < Math.min(aSlice.length, aSlice.length - suffix + ctx); i++) {
    out.push(' ' + (aSlice[i] ?? ''));
  }

  let diff = out.join('\n');
  if (Buffer.byteLength(diff, 'utf8') > maxBytes) {
    diff = diff.slice(0, maxBytes) + '\n…（差异已截断）';
    truncated = true;
  }
  return {diff, truncated, added, removed};
}

function changedFileCount(prev: CheckpointRecord | undefined, curr: CheckpointRecord): number {
  if (!prev) return curr.fileCount;
  const keys = new Set([...Object.keys(prev.files), ...Object.keys(curr.files)]);
  let count = 0;
  for (const key of keys) {
    if (prev.files[key]?.sha256 !== curr.files[key]?.sha256) count++;
  }
  return count;
}

function summarizeRecord(curr: CheckpointRecord, prev: CheckpointRecord | undefined): CheckpointSummary {
  const {files: _files, ...rest} = curr;
  void _files;
  return {
    ...rest,
    skippedCount: curr.skipped.length,
    changedFromPrevious: changedFileCount(prev, curr),
  };
}

export function createAssistantCheckpoints(deps: CheckpointDeps) {
  const {db, row, rows, now, storageDir} = deps;

  function blobPath(projectId: string, hash: string): string {
    if (!/^[0-9a-f]{64}$/.test(hash)) throw new ToolError('INVALID_BLOB', '快照哈希无效', 'correct_input', {}, 400);
    return join(storageDir, 'blobs', projectKey(projectId), hash);
  }

  function manifestPath(projectId: string, sessionId: string): string {
    return join(storageDir, 'sessions', projectKey(projectId), sessionKey(sessionId), 'manifest.json');
  }

  function saveBlob(projectId: string, hash: string, data: Buffer): void {
    const file = blobPath(projectId, hash);
    if (existsSync(file)) return;
    mkdirSync(dirname(file), {recursive: true});
    try {
      writeFileSync(file, data, {mode: 0o600, flag: 'wx'});
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
  }

  function readBlob(projectId: string, hash: string): Buffer | null {
    const file = blobPath(projectId, hash);
    if (!existsSync(file)) return null;
    try {
      const data = readFileSync(file);
      return sha256(data) === hash ? data : null;
    } catch {
      return null;
    }
  }

  function readManifest(projectId: string, sessionId: string): ManifestData {
    const file = manifestPath(projectId, sessionId);
    if (!existsSync(file)) return {version: 1, projectId, sessionId, checkpoints: []};
    try {
      const parsed = JSON.parse(readFileSync(file, 'utf8')) as ManifestData;
      if (parsed.projectId !== projectId || parsed.sessionId !== sessionId || !Array.isArray(parsed.checkpoints)) {
        return {version: 1, projectId, sessionId, checkpoints: []};
      }
      return parsed;
    } catch {
      return {version: 1, projectId, sessionId, checkpoints: []};
    }
  }

  function writeManifest(manifest: ManifestData): void {
    atomicWriteJson(manifestPath(manifest.projectId, manifest.sessionId), manifest);
  }

  function resolveSession(sessionId: string, expectedProjectId?: string | null): SessionRow {
    const s = row<SessionRow>(
      'SELECT id,project_id,title,status,work_mode,child_session_id,bot_id,summary,compacted_through,message_channel FROM assistant_sessions WHERE id=? AND archived_at IS NULL AND deleted_at IS NULL',
      String(sessionId),
    );
    if (!s) throw new ToolError('SESSION_NOT_FOUND', '对话不存在或已归档/删除', 'correct_input', {}, 404);
    if (expectedProjectId !== undefined && expectedProjectId !== null && expectedProjectId !== '' && s.project_id !== expectedProjectId) {
      throw new ToolError('PROJECT_SCOPE', '无权跨项目访问该会话的检查点', 'request_owner', {sessionProjectId: s.project_id}, 403);
    }
    return s;
  }

  function lastEventIdOf(sessionId: string): number {
    return row<{id: number | null}>('SELECT MAX(id) AS id FROM assistant_events WHERE session_id=?', sessionId)?.id ?? 0;
  }

  function scanWorkspace(projectId: string, persistBlobs: boolean): {
    files: Record<string, CheckpointFileEntry>;
    skipped: CheckpointSkipped[];
    warnings: string[];
    totalBytes: number;
    truncated: boolean;
  } {
    const root = resolve(deps.rootFor(projectId));
    const files: Record<string, CheckpointFileEntry> = {};
    const skipped: CheckpointSkipped[] = [];
    const warnings: string[] = [];
    let totalBytes = 0;
    let fileCount = 0;
    let truncated = false;

    function walk(dir: string): void {
      let names: string[];
      try {
        names = readdirSync(dir).sort();
      } catch {
        warnings.push(`无法读取目录：${relative(root, dir).replaceAll('\\', '/') || '.'}`);
        return;
      }
      for (const name of names) {
        const abs = join(dir, name);
        let stat;
        try {
          stat = lstatSync(abs);
        } catch {
          continue;
        }
        const rel = relative(root, abs).replaceAll('\\', '/');
        if (!rel || rel.startsWith('..')) continue;
        if (stat.isSymbolicLink()) {
          skipped.push({path: rel, reason: 'symlink'});
          continue;
        }
        if (stat.isDirectory()) {
          if (EXCLUDED_DIRS.has(name)) continue;
          walk(abs);
          continue;
        }
        if (!stat.isFile()) continue;
        if (isSensitiveRelativePath(rel)) {
          skipped.push({path: rel, reason: 'sensitive_file'});
          continue;
        }
        if (stat.size > checkpointLimits.maxFileBytes) {
          skipped.push({path: rel, reason: 'oversized_file', size: stat.size});
          continue;
        }
        if (fileCount >= checkpointLimits.maxFiles) {
          skipped.push({path: rel, reason: 'file_count_limit', size: stat.size});
          truncated = true;
          continue;
        }
        if (totalBytes + stat.size > checkpointLimits.maxTotalBytes) {
          skipped.push({path: rel, reason: 'total_size_limit', size: stat.size});
          truncated = true;
          continue;
        }
        let data: Buffer;
        try {
          data = readFileSync(abs);
        } catch {
          skipped.push({path: rel, reason: 'unreadable'});
          continue;
        }
        const hash = sha256(data);
        if (persistBlobs) saveBlob(projectId, hash, data);
        files[rel] = {
          sha256: hash,
          size: data.length,
          mode: stat.mode,
          mtimeMs: stat.mtimeMs,
          binary: isBinaryBuffer(data),
        };
        fileCount++;
        totalBytes += data.length;
      }
    }

    if (existsSync(root)) walk(root);
    else warnings.push('项目根目录不存在');

    if (truncated) warnings.push(`检查点已达到文件数或体积上限（最多 ${checkpointLimits.maxFiles} 个文件 / 20 MiB），部分文件未纳入快照。`);
    return {files, skipped, warnings, totalBytes, truncated};
  }

  function appendCheckpoint(manifest: ManifestData, record: CheckpointRecord): CheckpointRecord {
    manifest.checkpoints.push(record);
    if (manifest.checkpoints.length > checkpointLimits.maxCheckpointsPerSession) {
      manifest.checkpoints = manifest.checkpoints.slice(-checkpointLimits.maxCheckpointsPerSession);
    }
    writeManifest(manifest);
    return record;
  }

  function capture(
    session: Pick<SessionRow, 'id' | 'project_id'>,
    options: {
      phase: CheckpointPhase;
      turnId?: string;
      label?: string;
      messageEventId?: number | null;
      throughEventId?: number;
      summary?: string;
      restoreFromId?: string;
      forkedFrom?: {sessionId: string; checkpointId: string};
    },
  ): CheckpointSummary {
    const projectId = session.project_id;
    const scan = scanWorkspace(projectId, true);
    const root = deps.rootFor(projectId);
    const throughEventId = options.throughEventId ?? lastEventIdOf(session.id);
    const manifest = readManifest(projectId, session.id);
    const prev = manifest.checkpoints.at(-1);
    const id = 'cp-' + randomUUID().slice(0, 12);
    const label = (options.label ?? (
      options.phase === 'before' ? '轮前自动快照'
        : options.phase === 'after' ? '轮后自动快照'
          : '手动检查点'
    )).slice(0, 120);
    const record: CheckpointRecord = {
      id,
      sessionId: session.id,
      projectId,
      turnId: options.turnId ?? id,
      phase: options.phase,
      label,
      createdAt: now(),
      messageEventId: options.messageEventId ?? null,
      throughEventId,
      summary: (options.summary ?? '').slice(0, 200),
      gitHead: readGitHeadReadOnly(root),
      fileCount: Object.keys(scan.files).length,
      totalBytes: scan.totalBytes,
      skipped: scan.skipped,
      warnings: scan.warnings,
      truncated: scan.truncated,
      ...(options.restoreFromId ? {restoreFromId: options.restoreFromId} : {}),
      ...(options.forkedFrom ? {forkedFrom: options.forkedFrom} : {}),
      files: scan.files,
    };
    appendCheckpoint(manifest, record);
    return summarizeRecord(record, prev);
  }

  function findCheckpoint(manifest: ManifestData, checkpointId: string): CheckpointRecord {
    const found = manifest.checkpoints.find(c => c.id === checkpointId);
    if (!found) throw new ToolError('CHECKPOINT_NOT_FOUND', '检查点不存在或不属于当前会话', 'correct_input', {}, 404);
    return found;
  }

  function list(sessionId: string, expectedProjectId?: string | null) {
    const s = resolveSession(sessionId, expectedProjectId);
    const manifest = readManifest(s.project_id, s.id);
    const summaries = manifest.checkpoints.map((cp, idx) => summarizeRecord(cp, idx > 0 ? manifest.checkpoints[idx - 1] : undefined));
    return {
      sessionId: s.id,
      projectId: s.project_id,
      currentHead: readGitHeadReadOnly(deps.rootFor(s.project_id)),
      limits: checkpointLimits,
      checkpoints: summaries,
      taskVersions: taskVersions(deps,s),
    };
  }

  function createManual(sessionId: string, input: Record<string, unknown> = {}) {
    const expectedProjectId = typeof input.projectId === 'string' ? input.projectId : undefined;
    const s = resolveSession(sessionId, expectedProjectId);
    const label = typeof input.label === 'string' && input.label.trim() ? input.label.trim() : '手动检查点';
    const summary = typeof input.summary === 'string' ? input.summary.trim() : '';
    return capture(s, {phase: 'manual', label, summary});
  }

  function diff(sessionId: string, query: {from?: string; to?: string; file?: string; projectId?: string}) {
    const s = resolveSession(sessionId, query.projectId);
    const manifest = readManifest(s.project_id, s.id);
    const fromId = String(query.from ?? '').trim();
    const toId = String(query.to ?? 'workspace').trim();
    if (!fromId) throw new ToolError('INVALID_ARGUMENTS', '请选择起点检查点', 'correct_input', {}, 400);

    const workspaceScan = fromId === 'workspace' || toId === 'workspace' ? scanWorkspace(s.project_id, false) : null;
    const root = deps.rootFor(s.project_id);

    const readSide = (ref: string): {meta: {id: string; label: string; phase: string; createdAt: string; skippedCount: number}; files: Record<string, CheckpointFileEntry>; isWorkspace: boolean} => {
      if (ref === 'workspace') {
        const ws = workspaceScan!;
        return {
          meta: {id: 'workspace', label: '当前工作区', phase: 'workspace', createdAt: now(), skippedCount: ws.skipped.length},
          files: ws.files,
          isWorkspace: true,
        };
      }
      const cp = findCheckpoint(manifest, ref);
      return {
        meta: {id: cp.id, label: cp.label, phase: cp.phase, createdAt: cp.createdAt, skippedCount: cp.skipped.length},
        files: cp.files,
        isWorkspace: false,
      };
    };

    const left = readSide(fromId);
    const right = readSide(toId);
    const filterFile = query.file ? normalizeRelPath(query.file) : null;
    if (filterFile && isSensitiveRelativePath(filterFile)) {
      throw new ToolError('SENSITIVE_FILE', '敏感文件不包含在检查点差异中', 'request_owner', {}, 403);
    }

    const readContent = (side: ReturnType<typeof readSide>, path: string, entry: CheckpointFileEntry | undefined): Buffer | null => {
      if (!entry) return null;
      if (side.isWorkspace) {
        try {
          const abs = safeProjectFilePath(root, path);
          if (!existsSync(abs) || lstatSync(abs).isSymbolicLink()) return null;
          return readFileSync(abs);
        } catch {
          return null;
        }
      }
      return readBlob(s.project_id, entry.sha256);
    };

    const allPaths = filterFile ? [filterFile] : [...new Set([...Object.keys(left.files), ...Object.keys(right.files)])].sort();
    const files: CheckpointDiffFile[] = [];
    let added = 0, modified = 0, deleted = 0, unchanged = 0;

    for (const path of allPaths) {
      if (isSensitiveRelativePath(path)) continue;
      const a = left.files[path];
      const b = right.files[path];
      if (!a && !b) continue;
      if (a && b && a.sha256 === b.sha256) { unchanged++; continue; }
      const kind: CheckpointDiffFile['kind'] = !a ? 'added' : !b ? 'deleted' : 'modified';
      if (kind === 'added') added++;
      else if (kind === 'deleted') deleted++;
      else modified++;

      const needInlineDiff = filterFile !== null || files.length < checkpointLimits.maxOverviewDiffFiles;
      let diffText: string | null = null;
      let diffTruncated = false;
      let diffUnavailableReason: string | null = null;
      let addedLines = 0;
      let removedLines = 0;

      if (a?.binary || b?.binary) {
        diffUnavailableReason = 'binary_file';
      } else if (needInlineDiff) {
        const aBuf = readContent(left, path, a);
        const bBuf = readContent(right, path, b);
        if ((a && !aBuf) || (b && !bBuf)) {
          diffUnavailableReason = 'missing_blob';
        } else {
          const aText = aBuf ? aBuf.toString('utf8') : '';
          const bText = bBuf ? bBuf.toString('utf8') : '';
          const computed = unifiedTextDiff(aText, bText);
          diffText = computed.diff;
          diffTruncated = computed.truncated;
          addedLines = computed.added;
          removedLines = computed.removed;
        }
      } else {
        diffUnavailableReason = 'overview_limit';
      }

      files.push({
        path,
        kind,
        beforeSha256: a?.sha256 ?? null,
        afterSha256: b?.sha256 ?? null,
        beforeSize: a?.size ?? null,
        afterSize: b?.size ?? null,
        addedLines,
        removedLines,
        diff: diffText,
        diffTruncated,
        diffUnavailableReason,
      });
    }

    return {
      sessionId: s.id,
      projectId: s.project_id,
      from: left.meta,
      to: right.meta,
      summary: {
        added,
        modified,
        deleted,
        unchanged,
        skipped: Math.max(left.meta.skippedCount, right.meta.skippedCount),
      },
      files,
    };
  }

  function resolveBaseline(manifest: ManifestData, target: CheckpointRecord, explicitCompareTo?: string): CheckpointRecord | null {
    if (explicitCompareTo) {
      return manifest.checkpoints.find(c => c.id === explicitCompareTo) ?? null;
    }
    // 轮前检查点默认以同轮的轮后检查点作为“代理预期结果”基线，用来识别人工后续改动。
    if (target.phase === 'before') {
      const sameTurnAfter = manifest.checkpoints.find(c => c.turnId === target.turnId && c.phase === 'after');
      if (sameTurnAfter) return sameTurnAfter;
    }
    // 否则以会话最新检查点为基线（若它不是目标本身）。
    const latest = manifest.checkpoints.at(-1);
    return latest ?? null;
  }

  function computePreview(
    s: SessionRow,
    targetId: string,
    input: {file?: string; compareTo?: string} = {},
    task?: ReturnType<typeof taskSelection>,
  ) {
    const manifest = readManifest(s.project_id, s.id);
    const checkpoint = task ? null : findCheckpoint(manifest, targetId);
    const baseline = checkpoint ? resolveBaseline(manifest, checkpoint, input.compareTo) : null;
    const selected = new Map(task?.files.map(f=>[f.path,f]));
    const ws = scanWorkspace(s.project_id, false);
    const root = deps.rootFor(s.project_id);
    const policy = deps.policyFor(s.project_id);
    const singleFile = input.file ? normalizeRelPath(input.file) : null;

    const candidateSet = task ? new Set(selected.keys()) : singleFile
      ? new Set([singleFile])
      : new Set([...Object.keys(checkpoint!.files), ...Object.keys(ws.files), ...(baseline ? Object.keys(baseline.files) : [])]);
    const sortedPaths = [...candidateSet].sort();

    const files: RestorePreviewFile[] = [];
    for (const rel of sortedPaths) {
      if (isSensitiveRelativePath(rel)) {
        if (singleFile) {
          files.push({
            path: rel, action: 'skip', status: 'sensitive',
            reason: '敏感文件已隔离，不支持通过检查点恢复', protected: true,
            currentSha256: null, targetSha256: null, baselineSha256: null, diff: null, diffTruncated: false,
          });
        }
        continue;
      }

      const skippedWs = ws.skipped.find(item => item.path === rel);
      const revision = selected.get(rel);
      if (revision) {
        const abs = safeProjectFilePath(root,rel);
        if (normalizeRelPath(rel)!==rel || rel.split('/').some(part=>EXCLUDED_DIRS.has(part.toLowerCase())) ||
            skippedWs || (!ws.files[rel] && existsSync(abs))) {
          throw new ToolError('OUTSIDE_SCOPE','所选文件超出检查点备份范围','correct_input',{},409);
        }
      }
      const tEntry = checkpoint?.files[rel];
      const wEntry = ws.files[rel];
      const bEntry = baseline?.files[rel];

      if (skippedWs && (skippedWs.reason === 'oversized_file' || skippedWs.reason === 'symlink')) {
        files.push({
          path: rel, action: 'skip', status: 'oversized',
          reason: skippedWs.reason === 'symlink' ? '符号链接不受检查点操作' : '当前文件超过 1 MiB 检查点上限，已跳过保护',
          protected: true, currentSha256: null, targetSha256: tEntry?.sha256 ?? null, baselineSha256: bEntry?.sha256 ?? null,
          diff: null, diffTruncated: false,
        });
        continue;
      }

      const currentSha = wEntry?.sha256 ?? null;
      const targetSha = revision ? revision.original : tEntry?.sha256 ?? null;
      const baselineSha = revision ? revision.delivered : bEntry?.sha256 ?? null;

      if (!revision && currentSha === targetSha) {
        if (singleFile) {
          files.push({
            path: rel, action: 'keep', status: 'unchanged',
            reason: '当前文件内容已与目标检查点一致', protected: false,
            currentSha256: currentSha, targetSha256: targetSha, baselineSha256: baselineSha, diff: '', diffTruncated: false,
          });
        }
        continue;
      }

      // 检查目标 blob 是否存在
      if (!revision && targetSha && !readBlob(s.project_id, targetSha)) {
        files.push({
          path: rel, action: 'skip', status: 'missing_blob',
          reason: '目标检查点缺少该文件快照内容，无法还原', protected: true,
          currentSha256: currentSha, targetSha256: targetSha, baselineSha256: baselineSha, diff: null, diffTruncated: false,
        });
        continue;
      }

      // 冲突判定：
      // 1) 目标不存在而当前存在（新增文件）：若基线里也没有，说明是人工新增的未跟踪文件 → 保护不删！
      // 2) 目标与当前不同，且基线存在且当前不等于基线 → 说明检查点后有人工编辑 → 保护不覆盖！
      const isManuallyAdded = !targetSha && !!currentSha && !baselineSha;
      const isModifiedSinceBaseline = (!!baseline || !!revision) && currentSha !== baselineSha;
      const isConflict = isManuallyAdded || isModifiedSinceBaseline;

      let previewDiff: string | null = null;
      let diffTruncated = false;
      const includeDiff = singleFile !== null || files.length < checkpointLimits.maxOverviewDiffFiles;
      if (includeDiff && !wEntry?.binary && !tEntry?.binary) {
        try {
          const curBuf = currentSha ? readFileSync(safeProjectFilePath(root, rel)) : null;
          const tgtBuf = revision ? Buffer.from(revision.content ?? '') : targetSha ? readBlob(s.project_id, targetSha) : null;
          const computed = unifiedTextDiff(curBuf ? curBuf.toString('utf8') : '', tgtBuf ? tgtBuf.toString('utf8') : '');
          previewDiff = computed.diff;
          diffTruncated = computed.truncated;
        } catch {
          previewDiff = null;
        }
      }

      if (isManuallyAdded) {
        files.push({
          path: rel, action: 'keep', status: 'untracked_added',
          reason: '检测到人工新增的未跟踪文件，默认保留不删除', protected: true,
          currentSha256: currentSha, targetSha256: targetSha, baselineSha256: baselineSha, diff: previewDiff, diffTruncated,
        });
      } else if (isConflict) {
        files.push({
          path: rel, action: targetSha ? 'restore' : 'delete', status: 'conflict',
          reason: '该文件在检查点后又被修改（可能是人工编辑），默认跳过保护', protected: true,
          currentSha256: currentSha, targetSha256: targetSha, baselineSha256: baselineSha, diff: previewDiff, diffTruncated,
        });
      } else {
        files.push({
          path: rel, action: targetSha ? 'restore' : 'delete', status: 'clean',
          reason: targetSha ? '可安全还原到目标检查点版本' : '该文件在目标检查点中不存在，恢复时将移除',
          protected: false, currentSha256: currentSha, targetSha256: targetSha, baselineSha256: baselineSha, diff: previewDiff, diffTruncated,
        });
      }
    }

    const restorableCount = files.filter(f => f.status === 'clean').length;
    const conflictCount = files.filter(f => f.status === 'conflict' || f.status === 'untracked_added').length;
    const unchangedCount = singleFile ? files.filter(f => f.status === 'unchanged').length : 0;
    const skippedCount = files.filter(f => f.status === 'sensitive' || f.status === 'oversized' || f.status === 'missing_blob').length;
    const permissionWarning = policy.mode === 'read_only'
      ? '当前项目为只读模式，不能执行恢复写入。'
      : s.work_mode === 'manager' || s.child_session_id
        ? '管理模式或委派期间不能执行检查点恢复。'
        : deps.isBusy(s.id) || ['running', 'waiting_agents', 'waiting_user', 'planning'].includes(s.status)
          ? '本轮仍在执行中，停止后才能执行恢复。'
          : null;

    return {
      sessionId: s.id,
      projectId: s.project_id,
      checkpointId: targetId,
      label: task?.label ?? checkpoint!.label,
      phase: task ? 'manual' : checkpoint!.phase,
      turnId: task?.taskId ?? checkpoint!.turnId,
      baselineCheckpointId: baseline?.id ?? null,
      scope: task ? 'task' as const : singleFile ? 'single_file' as const : 'full_checkpoint' as const,
      file: singleFile,
      files,
      restorableCount,
      conflictCount,
      unchangedCount,
      skippedCount,
      canRestore: !permissionWarning && (task ? restorableCount === selected.size : restorableCount > 0 || conflictCount > 0),
      permissionMode: policy.mode,
      permissionWarning,
    };
  }

  function assertCanRestore(s: SessionRow): void {
    const policy = deps.policyFor(s.project_id);
    if (policy.mode === 'read_only') {
      throw new ToolError('PROJECT_READ_ONLY', '当前项目为只读模式，拒绝恢复文件', 'request_owner', {}, 403);
    }
    if (s.work_mode === 'manager' || s.child_session_id) {
      throw new ToolError('RESTORE_BLOCKED', '管理模式或委派期间不能自行恢复检查点', 'request_owner', {}, 409);
    }
    if (deps.isBusy(s.id) || ['running', 'waiting_agents', 'waiting_user', 'planning'].includes(s.status)) {
      throw new ToolError('SESSION_BUSY', '本轮仍在执行或等待确认，停止后才能恢复', 'correct_input', {}, 409);
    }
    deps.assertCodingClear?.({id: s.id, project_id: s.project_id});
  }

  function previewRestore(sessionId: string, checkpointId: string, input: Record<string, unknown> = {}) {
    const s = resolveSession(sessionId, typeof input.projectId === 'string' ? input.projectId : undefined);
    const file = typeof input.file === 'string' && input.file.trim() ? input.file.trim() : undefined;
    const compareTo = typeof input.compareTo === 'string' && input.compareTo.trim() ? input.compareTo.trim() : undefined;
    if ('paths' in input && !checkpointId.startsWith('task-')) {
      throw new ToolError('INVALID_SELECTION','多文件选择仅限任务交付版本','correct_input',{},400);
    }
    const task = checkpointId.startsWith('task-') ? taskSelection(deps,s,checkpointId,input) : undefined;
    return computePreview(s, checkpointId, {file, compareTo}, task);
  }

  function restore(sessionId: string, checkpointId: string, input: Record<string, unknown> = {}) {
    if (input.confirm !== true) {
      throw new ToolError('CONFIRM_REQUIRED', '恢复检查点需要明确确认', 'correct_input', {}, 400);
    }
    const s = resolveSession(sessionId, typeof input.projectId === 'string' ? input.projectId : undefined);
    assertCanRestore(s);

    const file = typeof input.file === 'string' && input.file.trim() ? input.file.trim() : undefined;
    const compareTo = typeof input.compareTo === 'string' && input.compareTo.trim() ? input.compareTo.trim() : undefined;
    const forceSet = new Set(
      Array.isArray(input.forcePaths)
        ? input.forcePaths.filter((p): p is string => typeof p === 'string').map(p => normalizeRelPath(p))
        : [],
    );
    const expectedCurrent = input.expectedCurrent && typeof input.expectedCurrent === 'object' && !Array.isArray(input.expectedCurrent)
      ? input.expectedCurrent as Record<string, string | null>
      : null;

    if ('paths' in input && !checkpointId.startsWith('task-')) {
      throw new ToolError('INVALID_SELECTION','多文件选择仅限任务交付版本','correct_input',{},400);
    }
    const task = checkpointId.startsWith('task-') ? taskSelection(deps,s,checkpointId,input) : undefined;
    const preview = computePreview(s, checkpointId, {file, compareTo},task);
    if (task && (!preview.canRestore || !expectedCurrent || Object.keys(expectedCurrent).length!==task.files.length ||
        preview.files.some(f=>expectedCurrent[f.path]!==f.currentSha256))) {
      throw new ToolError('RESTORE_CONFLICT','所选文件有冲突或预览已变化，未执行恢复，请重新预览','correct_input',{},409);
    }
    const target = task ?? findCheckpoint(readManifest(s.project_id, s.id), checkpointId);
    const root = deps.rootFor(s.project_id);

    const candidates = preview.files.filter(f => {
      if (f.status === 'clean') return true;
      if ((f.status === 'conflict' || f.status === 'untracked_added') && forceSet.has(f.path)) return true;
      return false;
    });

    if (!candidates.length) {
      const skipped = preview.files.filter(f => f.status !== 'unchanged').map(f => ({path: f.path, reason: f.reason, status: f.status}));
      return {backupCheckpointId: null, restored: [] as string[], deleted: [] as string[], skipped, conflicts: preview.conflictCount, preview};
    }

    // 执行恢复前先创建安全备份检查点，确保恢复本身也可逆
    const backup = capture(s, {
      phase: 'manual',
      label: `恢复前自动备份（→ ${target.label}）`,
      summary: `目标检查点 ${target.id}`,
      restoreFromId: target.id,
    });

    const restored: string[] = [];
    const deleted: string[] = [];
    const skipped: {path: string; reason: string; status: string}[] = preview.files
      .filter(f => !candidates.includes(f) && f.status !== 'unchanged')
      .map(f => ({path: f.path, reason: f.reason, status: f.status}));

    let bytes = 0;
    for (const item of candidates) {
      try {
        const abs = safeProjectFilePath(root, item.path);
        // TOCTOU 检查：确认文件没有在预览与执行之间被再次修改
        const liveSha = existsSync(abs) && !lstatSync(abs).isSymbolicLink() && lstatSync(abs).isFile()
          ? sha256(readFileSync(abs))
          : null;
        if (expectedCurrent && item.path in expectedCurrent && liveSha !== expectedCurrent[item.path]) {
          skipped.push({path: item.path, reason: '文件在确认期间又发生变化，已跳过保护', status: 'conflict'});
          continue;
        }
        if (liveSha !== item.currentSha256) {
          skipped.push({path: item.path, reason: '文件在恢复前发生变化，已跳过保护', status: 'conflict'});
          continue;
        }
        if (item.action === 'restore' && item.targetSha256) {
          const data = task ? Buffer.from(task.files.find(f=>f.path===item.path)!.content!) : readBlob(s.project_id, item.targetSha256);
          if (!data) throw new Error('快照内容缺失或校验失败');
          if (bytes + data.length > checkpointLimits.maxPreviewBytes) throw new Error('单次恢复体积超过 32 MiB 上限');
          const mode = 'taskId' in target ? lstatSync(abs,{throwIfNoEntry:false})?.mode : target.files[item.path]?.mode;
          atomicWriteFile(abs, data, mode);
          bytes += data.length;
          restored.push(item.path);
        } else if (item.action === 'delete') {
          if (existsSync(abs)) {
            if (!lstatSync(abs).isFile()) throw new Error('目标不是普通文件，已跳过');
            unlinkSync(abs);
            deleted.push(item.path);
          }
        }
      } catch (error) {
        skipped.push({path: item.path, reason: error instanceof Error ? error.message : String(error), status: 'error'});
      }
    }

    return {
      backupCheckpointId: backup.id,
      restored,
      deleted,
      skipped,
      conflicts: preview.conflictCount,
      checkpoint: target.id,
    };
  }

  function forkSession(sessionId: string, checkpointId: string, input: Record<string, unknown> = {}) {
    const s = resolveSession(sessionId, typeof input.projectId === 'string' ? input.projectId : undefined);
    const manifest = readManifest(s.project_id, s.id);
    const target = findCheckpoint(manifest, checkpointId);
    const restoreFiles = input.restoreFiles === true;
    let restoreResult: ReturnType<typeof restore> | null = null;

    if (restoreFiles) {
      if (input.confirm !== true) {
        throw new ToolError('CONFIRM_REQUIRED', '同时恢复工作区文件需要明确确认', 'correct_input', {}, 400);
      }
      restoreResult = restore(s.id, checkpointId, {
        confirm: true,
        projectId: s.project_id,
        ...(Array.isArray(input.forcePaths) ? {forcePaths: input.forcePaths} : {}),
      });
    }

    const rawTitle = typeof input.title === 'string' && input.title.trim()
      ? input.title.trim()
      : `${s.title} · 检查点分支`;
    const title = rawTitle.slice(0, 80);
    const newId = randomUUID();
    const stamp = now();

    const eventsToCopy = rows<{role: string; kind: string; body: string; created_at: string}>(
      'SELECT role,kind,body,created_at FROM assistant_events WHERE session_id=? AND id<=? ORDER BY id',
      s.id,
      target.throughEventId,
    );

    db.exec('SAVEPOINT checkpoint_fork');
    try {
      const workMode = s.work_mode === 'solo' || s.work_mode === 'manager' ? s.work_mode : 'hybrid';
      db.prepare(
        'INSERT INTO assistant_sessions(id,project_id,title,status,work_mode,bot_id,summary,compacted_through,started_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?)',
      ).run(newId, s.project_id, title, 'idle', workMode, s.bot_id, s.summary, 0, stamp, stamp);

      const insertEvent = db.prepare(
        'INSERT INTO assistant_events(session_id,role,kind,body,created_at) VALUES (?,?,?,?,?)',
      );
      for (const ev of eventsToCopy) {
        insertEvent.run(newId, ev.role, ev.kind, ev.body, ev.created_at);
      }
      insertEvent.run(
        newId,
        'system',
        'checkpoint_forked',
        JSON.stringify({
          content: `已从会话「${s.title}」的检查点「${target.label}」开出新会话${restoreFiles ? '，并已按确认范围恢复工作区文件。' : '（当前工作区文件保持不变）。'}`,
          sourceSessionId: s.id,
          sourceCheckpointId: target.id,
          restoredFiles: restoreFiles,
        }),
        stamp,
      );
      db.exec('RELEASE checkpoint_fork');
    } catch (error) {
      db.exec('ROLLBACK TO checkpoint_fork;RELEASE checkpoint_fork');
      throw error;
    }

    deps.onSessionCreated?.(newId);

    // 将源检查点的文件清单作为新会话的初始检查点（复用项目级内容寻址 blob，无重复拷贝）
    const newManifest = readManifest(s.project_id, newId);
    const rootCpId = 'cp-' + randomUUID().slice(0, 12);
    const newThroughEventId = lastEventIdOf(newId);
    appendCheckpoint(newManifest, {
      ...target,
      id: rootCpId,
      sessionId: newId,
      turnId: rootCpId,
      phase: 'manual',
      label: `分支起点（${target.label}）`,
      createdAt: stamp,
      throughEventId: newThroughEventId,
      forkedFrom: {sessionId: s.id, checkpointId: target.id},
    });

    return {
      session: {
        id: newId,
        project_id: s.project_id,
        title,
        status: 'idle',
        work_mode: s.work_mode,
        bot_id: s.bot_id,
      },
      forkedFromCheckpointId: target.id,
      rootCheckpointId: rootCpId,
      copiedEvents: eventsToCopy.length,
      restoredFiles: restoreFiles,
      restoreResult,
    };
  }

  /** 主对话轮前/轮后自动钩子（非外部渠道）。失败时记录警告但不阻断主对话本身。 */
  function beforeTurn(session: {id: string; project_id: string; message_channel?: string | null}, info: {turnId: string; messageEventId: number; summary: string}): void {
    if (session.message_channel) return;
    try {
      capture(session, {
        phase: 'before',
        turnId: info.turnId,
        messageEventId: info.messageEventId,
        throughEventId: Math.max(0, info.messageEventId - 1),
        label: '轮前自动快照',
        summary: info.summary,
      });
    } catch {
      // 检查点失败不阻断对话执行
    }
  }

  function afterTurn(session: {id: string; project_id: string; message_channel?: string | null}, info: {turnId: string; status: string; throughEventId: number; summary: string}): void {
    if (session.message_channel) return;
    try {
      const label = info.status === 'completed' ? '轮后自动快照' : `轮后快照（${info.status}）`;
      capture(session, {
        phase: 'after',
        turnId: info.turnId,
        throughEventId: info.throughEventId,
        label,
        summary: info.summary,
      });
    } catch {
      // 检查点失败不阻断对话收尾
    }
  }

  return {
    capture,
    beforeTurn,
    afterTurn,
    list,
    createManual,
    diff,
    previewRestore,
    restore,
    forkSession,
    limits: checkpointLimits,
  };
}
