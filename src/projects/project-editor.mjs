/**
 * 项目编辑器后端能力 - 为工作区 Monaco 编辑器提供安全的文件读写、新建、改名、移动、
 * 项目级搜索预览替换以及 Git 行标记计算。
 *
 * 安全边界：
 *   - 所有路径经 realpathSync.native 与 isInsideRoot 校验，拒绝目录穿越与越界符号链接
 *   - 写入、改名、移动拒绝直接操作符号链接和 .git 目录
 *   - 敏感文件（.env*、私钥、凭据文件等）禁止读取内容、编辑和批量替换
 *   - 保存和替换采用 SHA-256 版本号乐观锁，防止静默覆盖外部改动
 */
import {
  closeSync,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { createHash, randomBytes } from 'node:crypto';
import { basename, dirname, extname, isAbsolute, join, relative, sep } from 'node:path';
import { git as runGit } from './git.mjs';

export const MAX_EDITOR_BYTES = 1024 * 1024; // 1 MB editable limit
const MAX_SEARCH_FILES = 5000;
const MAX_SEARCH_MATCHES = 200;
const MAX_SEARCH_QUERY_LEN = 200;
const MAX_LINE_PREVIEW = 240;
const SKIP_DIRS = new Set(['node_modules', '.git']);
const HEX64_RE = /^[a-f0-9]{64}$/i;
const WINDOWS_INVALID_NAME_RE = /[<>:"|?*\x00-\x1f]/;
const WINDOWS_RESERVED_RE = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i;

const SENSITIVE_NAME_PATTERNS = [
  /^\.env$/i,
  /^\.env\.(?!example$|sample$|template$).+$/i,
  /^\.npmrc$/i,
  /^\.pypirc$/i,
  /^\.netrc$/i,
  /^model-credentials\.json(?:\..*)?$/i,
  /^credentials\.json$/i,
  /^secrets?\.(?:json|ya?ml|toml|env)$/i,
  /^id_(?:rsa|dsa|ecdsa|ed25519)(?:\..*)?$/i,
  /\.(?:pem|key|p12|pfx|jks|keystore)$/i,
];

function createEditorError(message, { statusCode = 400, code = 'EDITOR_ERROR', details } = {}) {
  const err = new Error(message);
  err.statusCode = statusCode;
  err.code = code;
  if (details !== undefined) err.details = details;
  return err;
}

export function sha256Hex(bufferOrString) {
  return createHash('sha256').update(bufferOrString).digest('hex');
}

function isInsideRoot(rootReal, targetReal) {
  const a = process.platform === 'win32' ? rootReal.toLowerCase() : rootReal;
  const b = process.platform === 'win32' ? targetReal.toLowerCase() : targetReal;
  return b === a || b.startsWith(a.endsWith(sep) ? a : a + sep);
}

function normalizeRelative(value, { allowEmpty = true } = {}) {
  const raw = String(value ?? '').trim().replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
  if (!raw || raw === '.') {
    if (allowEmpty) return '';
    throw createEditorError('请提供有效的文件或目录路径');
  }
  if (raw.includes('\0') || isAbsolute(raw) || /^[a-zA-Z]:/.test(raw)) {
    throw createEditorError('文件路径无效', { code: 'INVALID_PATH' });
  }
  const segments = raw.split('/');
  if (segments.some(part => !part || part === '.' || part === '..')) {
    throw createEditorError('不允许访问项目目录之外的路径', { statusCode: 403, code: 'OUT_OF_BOUNDS' });
  }
  return segments.join('/');
}

function validateEntryName(name) {
  const trimmed = String(name ?? '').trim();
  if (!trimmed || trimmed === '.' || trimmed === '..') {
    throw createEditorError('名称不能为空', { code: 'INVALID_NAME' });
  }
  if (trimmed.includes('/') || trimmed.includes('\\') || WINDOWS_INVALID_NAME_RE.test(trimmed)) {
    throw createEditorError('名称包含非法字符', { code: 'INVALID_NAME' });
  }
  if (/[. ]$/.test(trimmed) || WINDOWS_RESERVED_RE.test(trimmed)) {
    throw createEditorError('名称不符合文件系统规范', { code: 'INVALID_NAME' });
  }
  if (trimmed === '.git') {
    throw createEditorError('不允许操作 .git 目录', { statusCode: 403, code: 'PROTECTED_PATH' });
  }
  return trimmed;
}

export function isSensitiveProjectPath(relPath) {
  const normalized = String(relPath ?? '').replace(/\\/g, '/');
  if (!normalized) return false;
  const segments = normalized.split('/').filter(Boolean);
  if (segments.some(seg => seg === '.git')) return true;
  const name = segments.at(-1) ?? '';
  return SENSITIVE_NAME_PATTERNS.some(rx => rx.test(name));
}

function assertNotGitSegment(relPath) {
  const segments = relPath.split('/').filter(Boolean);
  if (segments.includes('.git')) {
    throw createEditorError('不允许修改 .git 目录内的文件', { statusCode: 403, code: 'PROTECTED_PATH' });
  }
}

function resolveExistingTarget(rootDir, relativePath) {
  const rootReal = realpathSync.native(rootDir);
  const rel = normalizeRelative(relativePath, { allowEmpty: true });
  const candidate = rel ? join(rootReal, ...rel.split('/')) : rootReal;
  let linkStat;
  try {
    linkStat = lstatSync(candidate);
  } catch {
    throw createEditorError('文件或目录不存在', { statusCode: 404, code: 'NOT_FOUND' });
  }
  let targetReal;
  try {
    targetReal = realpathSync.native(candidate);
  } catch {
    throw createEditorError('目标路径无效或符号链接已损坏', { statusCode: 403, code: 'OUT_OF_BOUNDS' });
  }
  if (!isInsideRoot(rootReal, targetReal)) {
    throw createEditorError('不允许访问项目目录之外的路径', { statusCode: 403, code: 'OUT_OF_BOUNDS' });
  }
  return {
    rootReal,
    candidate,
    targetReal,
    isSymlink: linkStat.isSymbolicLink(),
    rel: relative(rootReal, targetReal).replace(/\\/g, '/'),
  };
}

function resolveNewTarget(rootDir, relativePath) {
  const rootReal = realpathSync.native(rootDir);
  const rel = normalizeRelative(relativePath, { allowEmpty: false });
  assertNotGitSegment(rel);
  const segments = rel.split('/');
  for (const seg of segments) validateEntryName(seg);
  if (isSensitiveProjectPath(rel)) {
    throw createEditorError('敏感文件受保护，禁止创建或修改', { statusCode: 403, code: 'SENSITIVE_FILE' });
  }
  const parentRel = segments.slice(0, -1).join('/');
  const parentDir = parentRel ? join(rootReal, ...parentRel.split('/')) : rootReal;
  let parentReal;
  try {
    parentReal = realpathSync.native(parentDir);
  } catch {
    throw createEditorError('目标父目录不存在', { statusCode: 404, code: 'PARENT_NOT_FOUND' });
  }
  if (!isInsideRoot(rootReal, parentReal)) {
    throw createEditorError('不允许访问项目目录之外的路径', { statusCode: 403, code: 'OUT_OF_BOUNDS' });
  }
  if (!statSync(parentReal).isDirectory()) {
    throw createEditorError('目标父路径不是目录', { code: 'NOT_A_DIRECTORY' });
  }
  const targetPath = join(parentReal, segments.at(-1));
  return { rootReal, parentReal, targetPath, rel };
}

function detectEol(text) {
  if (text.includes('\r\n')) return 'crlf';
  return 'lf';
}

function atomicWriteFile(filePath, contentBuffer, mode) {
  const dir = dirname(filePath);
  const tmpPath = join(dir, `.apix-tmp-${process.pid}-${randomBytes(6).toString('hex')}`);
  try {
    writeFileSync(tmpPath, contentBuffer, mode !== undefined ? { mode } : undefined);
    renameSync(tmpPath, filePath);
  } catch (err) {
    try {
      if (existsSync(tmpPath)) unlinkSync(tmpPath);
    } catch {
      /* ignore cleanup error */
    }
    throw err;
  }
}

export function readProjectFileForEditor(rootDir, relativePath) {
  const { targetReal, isSymlink, rel } = resolveExistingTarget(rootDir, relativePath);
  if (!rel) throw createEditorError('请选择要打开的文件');
  const stats = statSync(targetReal);
  if (!stats.isFile()) throw createEditorError('只能打开普通文件');
  const base = {
    path: rel,
    name: basename(targetReal),
    ext: extname(targetReal).toLowerCase(),
    size: stats.size,
    mtimeMs: stats.mtimeMs,
  };
  if (isSensitiveProjectPath(rel)) {
    return {
      ...base,
      lines: 0,
      binary: false,
      truncated: false,
      sensitive: true,
      readOnly: true,
      readonlyReason: '敏感文件受保护，禁止在编辑器中读取或修改',
      version: '',
      eol: 'lf',
      content: '',
    };
  }
  const readBytes = Math.min(stats.size, MAX_EDITOR_BYTES);
  const buffer = Buffer.alloc(readBytes);
  const fd = openSync(targetReal, 'r');
  try {
    if (readBytes > 0) readSync(fd, buffer, 0, readBytes, 0);
  } finally {
    closeSync(fd);
  }
  const binary = buffer.subarray(0, Math.min(buffer.length, 4096)).includes(0);
  const truncated = stats.size > MAX_EDITOR_BYTES;
  const content = binary ? '' : buffer.toString('utf8');
  const version = truncated ? '' : sha256Hex(buffer);
  let readOnly = false;
  let readonlyReason = '';
  if (binary) {
    readOnly = true;
    readonlyReason = '二进制文件不支持编辑';
  } else if (truncated) {
    readOnly = true;
    readonlyReason = '文件超过 1 MB，仅支持只读预览';
  } else if (isSymlink) {
    readOnly = true;
    readonlyReason = '符号链接文件仅支持只读预览';
  }
  return {
    ...base,
    lines: binary ? 0 : content ? content.split(/\r?\n/).length : 0,
    binary,
    truncated,
    sensitive: false,
    readOnly,
    ...(readonlyReason ? { readonlyReason } : {}),
    version,
    eol: binary ? 'lf' : detectEol(content),
    content,
  };
}

export function saveProjectFile(rootDir, { path: relativePath, content, expectedVersion, force = false } = {}) {
  if (typeof content !== 'string') {
    throw createEditorError('文件内容必须是文本字符串');
  }
  const { targetReal, isSymlink, rel } = resolveExistingTarget(rootDir, relativePath);
  if (!rel) throw createEditorError('请选择要保存的文件');
  assertNotGitSegment(rel);
  if (isSymlink) {
    throw createEditorError('禁止通过编辑器覆盖符号链接文件', { statusCode: 403, code: 'SYMLINK_PROTECTED' });
  }
  if (isSensitiveProjectPath(rel)) {
    throw createEditorError('敏感文件受保护，禁止修改', { statusCode: 403, code: 'SENSITIVE_FILE' });
  }
  const stats = statSync(targetReal);
  if (!stats.isFile()) throw createEditorError('只能保存普通文件');
  if (stats.size > MAX_EDITOR_BYTES) {
    throw createEditorError('文件超过 1 MB，禁止在此编辑保存', { code: 'FILE_TOO_LARGE' });
  }
  const nextBuffer = Buffer.from(content, 'utf8');
  if (nextBuffer.byteLength > MAX_EDITOR_BYTES) {
    throw createEditorError('保存内容超过 1 MB 上限', { code: 'FILE_TOO_LARGE' });
  }
  const currentBuffer = readFileSync(targetReal);
  if (currentBuffer.subarray(0, Math.min(currentBuffer.length, 4096)).includes(0)) {
    throw createEditorError('二进制文件不支持文本保存', { code: 'BINARY_FILE' });
  }
  const currentVersion = sha256Hex(currentBuffer);
  if (!force) {
    if (typeof expectedVersion !== 'string' || !HEX64_RE.test(expectedVersion)) {
      throw createEditorError('缺少有效的文件版本校验，请重新加载文件', { statusCode: 409, code: 'VERSION_CONFLICT' });
    }
    if (currentVersion !== expectedVersion) {
      throw createEditorError('文件已在磁盘上被其他程序修改，请选择重新加载或覆盖保存', {
        statusCode: 409,
        code: 'VERSION_CONFLICT',
        details: {
          path: rel,
          currentVersion,
          currentContent: currentBuffer.toString('utf8'),
          currentSize: stats.size,
          currentMtimeMs: stats.mtimeMs,
        },
      });
    }
  }
  atomicWriteFile(targetReal, nextBuffer, stats.mode);
  const nextStats = statSync(targetReal);
  const version = sha256Hex(nextBuffer);
  return {
    saved: true,
    path: rel,
    version,
    size: nextStats.size,
    mtimeMs: nextStats.mtimeMs,
    lines: content ? content.split(/\r?\n/).length : 0,
    eol: detectEol(content),
  };
}

export function createProjectEntry(rootDir, { path: relativePath, kind = 'file', content = '' } = {}) {
  if (kind !== 'file' && kind !== 'dir') {
    throw createEditorError('条目类型必须是 file 或 dir');
  }
  const { targetPath, rel } = resolveNewTarget(rootDir, relativePath);
  if (existsSync(targetPath)) {
    throw createEditorError('目标文件或目录已存在', { statusCode: 409, code: 'ALREADY_EXISTS' });
  }
  if (kind === 'dir') {
    mkdirSync(targetPath, { recursive: false });
    return { created: true, kind: 'dir', path: rel, name: basename(rel) };
  }
  const buffer = Buffer.from(String(content ?? ''), 'utf8');
  if (buffer.byteLength > MAX_EDITOR_BYTES) {
    throw createEditorError('初始文件内容超过 1 MB 上限');
  }
  writeFileSync(targetPath, buffer, { flag: 'wx' });
  const stats = statSync(targetPath);
  return {
    created: true,
    kind: 'file',
    path: rel,
    name: basename(rel),
    size: stats.size,
    version: sha256Hex(buffer),
  };
}

export function renameProjectEntry(rootDir, { path: relativePath, newName } = {}) {
  const { rootReal, candidate, targetReal, isSymlink, rel } = resolveExistingTarget(rootDir, relativePath);
  if (!rel) throw createEditorError('不能重命名项目根目录', { code: 'INVALID_PATH' });
  assertNotGitSegment(rel);
  if (isSymlink) {
    throw createEditorError('不允许通过编辑器重命名符号链接', { statusCode: 403, code: 'SYMLINK_PROTECTED' });
  }
  if (isSensitiveProjectPath(rel)) {
    throw createEditorError('敏感文件受保护，禁止重命名', { statusCode: 403, code: 'SENSITIVE_FILE' });
  }
  const validName = validateEntryName(newName);
  const parentRel = dirname(rel).replace(/\\/g, '/');
  const nextRel = parentRel && parentRel !== '.' ? `${parentRel}/${validName}` : validName;
  if (isSensitiveProjectPath(nextRel)) {
    throw createEditorError('不允许重命名为受保护的敏感文件名', { statusCode: 403, code: 'SENSITIVE_FILE' });
  }
  const nextPath = join(dirname(targetReal), validName);
  if (!isInsideRoot(rootReal, dirname(nextPath))) {
    throw createEditorError('不允许访问项目目录之外的路径', { statusCode: 403, code: 'OUT_OF_BOUNDS' });
  }
  const samePathCase = process.platform === 'win32'
    ? nextPath.toLowerCase() === candidate.toLowerCase()
    : nextPath === candidate;
  if (!samePathCase && existsSync(nextPath)) {
    throw createEditorError('同名文件或目录已存在', { statusCode: 409, code: 'ALREADY_EXISTS' });
  }
  renameSync(targetReal, nextPath);
  return { renamed: true, oldPath: rel, path: nextRel, name: validName };
}

export function moveProjectEntry(rootDir, { fromPath, toDir = '' } = {}) {
  const source = resolveExistingTarget(rootDir, fromPath);
  if (!source.rel) throw createEditorError('不能移动项目根目录', { code: 'INVALID_PATH' });
  assertNotGitSegment(source.rel);
  if (source.isSymlink) {
    throw createEditorError('不允许通过编辑器移动符号链接', { statusCode: 403, code: 'SYMLINK_PROTECTED' });
  }
  if (isSensitiveProjectPath(source.rel)) {
    throw createEditorError('敏感文件受保护，禁止移动', { statusCode: 403, code: 'SENSITIVE_FILE' });
  }
  const destDir = resolveExistingTarget(rootDir, toDir);
  if (destDir.rel) assertNotGitSegment(destDir.rel);
  if (!statSync(destDir.targetReal).isDirectory()) {
    throw createEditorError('目标路径不是目录', { code: 'NOT_A_DIRECTORY' });
  }
  if (statSync(source.targetReal).isDirectory() && isInsideRoot(source.targetReal, destDir.targetReal)) {
    throw createEditorError('不能将目录移动到自身或其子目录中', { code: 'INVALID_MOVE' });
  }
  const name = basename(source.targetReal);
  const nextRel = destDir.rel ? `${destDir.rel}/${name}` : name;
  if (isSensitiveProjectPath(nextRel)) {
    throw createEditorError('目标路径受敏感文件保护', { statusCode: 403, code: 'SENSITIVE_FILE' });
  }
  const nextPath = join(destDir.targetReal, name);
  const samePath = process.platform === 'win32'
    ? nextPath.toLowerCase() === source.targetReal.toLowerCase()
    : nextPath === source.targetReal;
  if (samePath) {
    return { moved: false, oldPath: source.rel, path: nextRel, name };
  }
  if (existsSync(nextPath)) {
    throw createEditorError('目标目录中已存在同名文件或目录', { statusCode: 409, code: 'ALREADY_EXISTS' });
  }
  renameSync(source.targetReal, nextPath);
  return { moved: true, oldPath: source.rel, path: nextRel, name };
}

function escapeRegExp(literal) {
  return literal.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function compileSearchRegex({ query, isRegex = false, caseSensitive = false, wholeWord = false }) {
  const raw = String(query ?? '');
  if (!raw) throw createEditorError('请输入搜索关键词');
  if (raw.length > MAX_SEARCH_QUERY_LEN) {
    throw createEditorError(`搜索词过长（上限 ${MAX_SEARCH_QUERY_LEN} 字符）`);
  }
  let source = isRegex ? raw : escapeRegExp(raw);
  if (wholeWord) source = `\\b(?:${source})\\b`;
  const flags = caseSensitive ? 'g' : 'gi';
  try {
    return new RegExp(source, flags);
  } catch (err) {
    throw createEditorError(`正则表达式无效：${err.message}`);
  }
}

function globToRegExp(pattern) {
  const trimmed = String(pattern ?? '').trim();
  if (!trimmed) return null;
  const parts = trimmed.split(',').map(p => p.trim()).filter(Boolean);
  if (!parts.length) return null;
  const sources = parts.map(part => {
    const escaped = part.replace(/\\/g, '/').replace(/[.+^${}()|[\]]/g, '\\$&')
      .replace(/\*\*/g, '::DOUBLE_STAR::')
      .replace(/\*/g, '[^/]*')
      .replace(/\?/g, '[^/]')
      .replace(/::DOUBLE_STAR::/g, '.*');
    return `^${escaped}$`;
  });
  return new RegExp(sources.join('|'), process.platform === 'win32' ? 'i' : '');
}

function walkProjectFiles(rootReal, { includeRe, excludeRe, maxFiles = MAX_SEARCH_FILES }) {
  const files = [];
  let skippedSensitive = 0;
  let truncated = false;
  const stack = [''];

  while (stack.length > 0) {
    const relDir = stack.pop();
    const absDir = relDir ? join(rootReal, ...relDir.split('/')) : rootReal;
    let entries;
    try {
      entries = readdirSync(absDir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (SKIP_DIRS.has(entry.name)) continue;
      const entryRel = relDir ? `${relDir}/${entry.name}` : entry.name;
      if (isSensitiveProjectPath(entryRel)) {
        skippedSensitive++;
        continue;
      }
      if (excludeRe && excludeRe.test(entryRel)) continue;
      const childPath = join(absDir, entry.name);
      let linkStat;
      try {
        linkStat = lstatSync(childPath);
      } catch {
        continue;
      }
      if (linkStat.isSymbolicLink()) {
        // Skip symlinks during recursive search to avoid loops or escaping root.
        continue;
      }
      if (linkStat.isDirectory()) {
        stack.push(entryRel);
      } else if (linkStat.isFile()) {
        if (includeRe && !includeRe.test(entryRel) && !includeRe.test(entry.name)) continue;
        files.push({ rel: entryRel, abs: childPath, size: linkStat.size });
        if (files.length >= maxFiles) {
          truncated = true;
          return { files, skippedSensitive, truncated };
        }
      }
    }
  }
  files.sort((a, b) => a.rel.localeCompare(b.rel));
  return { files, skippedSensitive, truncated };
}

export function searchProjectFiles(rootDir, params = {}) {
  const rootReal = realpathSync.native(rootDir);
  const regex = compileSearchRegex(params);
  const includeRe = globToRegExp(params.include);
  const excludeRe = globToRegExp(params.exclude);
  const maxMatches = Math.min(Math.max(1, Number(params.maxResults) || MAX_SEARCH_MATCHES), MAX_SEARCH_MATCHES);
  const { files, skippedSensitive, truncated: filesTruncated } = walkProjectFiles(rootReal, { includeRe, excludeRe });

  const results = [];
  let totalMatches = 0;
  let truncated = filesTruncated;

  for (const file of files) {
    if (file.size > MAX_EDITOR_BYTES) continue;
    let buf;
    try {
      buf = readFileSync(file.abs);
    } catch {
      continue;
    }
    if (buf.subarray(0, Math.min(buf.length, 4096)).includes(0)) continue;
    const text = buf.toString('utf8');
    const lines = text.split(/\r?\n/);
    const fileMatches = [];
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      regex.lastIndex = 0;
      let match;
      while ((match = regex.exec(line)) !== null) {
        if (match[0].length === 0) {
          regex.lastIndex++;
          continue;
        }
        fileMatches.push({
          line: i + 1,
          column: match.index + 1,
          endColumn: match.index + match[0].length + 1,
          matchText: match[0].slice(0, 80),
          preview: line.slice(0, MAX_LINE_PREVIEW),
        });
        totalMatches++;
        if (totalMatches >= maxMatches) {
          truncated = true;
          break;
        }
      }
      if (totalMatches >= maxMatches) break;
    }
    if (fileMatches.length > 0) {
      results.push({
        path: file.rel,
        version: sha256Hex(buf),
        matchCount: fileMatches.length,
        matches: fileMatches,
      });
    }
    if (totalMatches >= maxMatches) break;
  }

  return {
    query: String(params.query ?? ''),
    files: results,
    totalMatches,
    truncated,
    skippedSensitive,
  };
}

export function replaceInProjectFiles(rootDir, params = {}) {
  const { query, replacement = '', isRegex = false, caseSensitive = false, wholeWord = false, files } = params;
  if (typeof replacement !== 'string') {
    throw createEditorError('替换内容必须是字符串');
  }
  if (!Array.isArray(files) || files.length === 0) {
    throw createEditorError('请选择至少一个要替换的文件');
  }
  const regex = compileSearchRegex({ query, isRegex, caseSensitive, wholeWord });
  const replacedFiles = [];
  const conflicts = [];
  let totalReplacements = 0;

  for (const item of files) {
    const relPath = item?.path;
    const expectedVersion = item?.expectedVersion;
    try {
      const { targetReal, isSymlink, rel } = resolveExistingTarget(rootDir, relPath);
      if (isSymlink) {
        conflicts.push({ path: rel, reason: '符号链接文件禁止替换' });
        continue;
      }
      if (isSensitiveProjectPath(rel)) {
        conflicts.push({ path: rel, reason: '敏感文件受保护，禁止替换' });
        continue;
      }
      const stats = statSync(targetReal);
      if (!stats.isFile() || stats.size > MAX_EDITOR_BYTES) {
        conflicts.push({ path: rel, reason: '文件不是可编辑的文本文件或超过 1 MB' });
        continue;
      }
      const currentBuffer = readFileSync(targetReal);
      if (currentBuffer.subarray(0, Math.min(currentBuffer.length, 4096)).includes(0)) {
        conflicts.push({ path: rel, reason: '二进制文件禁止替换' });
        continue;
      }
      const currentVersion = sha256Hex(currentBuffer);
      if (typeof expectedVersion !== 'string' || currentVersion !== expectedVersion) {
        conflicts.push({ path: rel, reason: '文件已在磁盘上发生变化，请重新搜索预览后再替换' });
        continue;
      }
      const text = currentBuffer.toString('utf8');
      let count = 0;
      const nextText = text.replace(regex, (...args) => {
        count++;
        if (isRegex) {
          return replacement.replace(/\$(\d+|&)/g, (_, tok) => {
            if (tok === '&') return args[0];
            const idx = Number(tok);
            return idx >= 1 && idx < args.length - 2 ? (args[idx] ?? '') : '';
          });
        }
        return replacement;
      });
      if (count === 0) continue;
      const nextBuffer = Buffer.from(nextText, 'utf8');
      if (nextBuffer.byteLength > MAX_EDITOR_BYTES) {
        conflicts.push({ path: rel, reason: '替换后文件超过 1 MB 上限' });
        continue;
      }
      atomicWriteFile(targetReal, nextBuffer, stats.mode);
      replacedFiles.push({ path: rel, replacements: count, newVersion: sha256Hex(nextBuffer) });
      totalReplacements += count;
    } catch (err) {
      conflicts.push({ path: String(relPath ?? ''), reason: err.message });
    }
  }

  return { replacedFiles, conflicts, totalReplacements };
}

export async function getProjectFileGitMarkers(rootDir, relativePath) {
  const { rootReal, rel } = resolveExistingTarget(rootDir, relativePath);
  if (!rel) return { inGitRepo: false, fileStatus: 'none', added: [], modified: [], deleted: [] };
  if (isSensitiveProjectPath(rel)) {
    return { inGitRepo: false, fileStatus: 'none', added: [], modified: [], deleted: [] };
  }
  let repoRoot = '';
  try {
    repoRoot = (await runGit(rootReal, ['rev-parse', '--show-toplevel'])).trim();
  } catch {
    return { inGitRepo: false, fileStatus: 'none', added: [], modified: [], deleted: [] };
  }
  const absFile = join(rootReal, ...rel.split('/'));
  const gitRel = relative(repoRoot, absFile).replace(/\\/g, '/');
  if (gitRel.startsWith('..')) {
    return { inGitRepo: false, fileStatus: 'none', added: [], modified: [], deleted: [] };
  }

  let statusOut = '';
  try {
    statusOut = await runGit(repoRoot, ['status', '--porcelain=v1', '--', gitRel]);
  } catch {
    return { inGitRepo: true, fileStatus: 'none', added: [], modified: [], deleted: [] };
  }
  const statusLine = statusOut.trim();
  if (!statusLine) {
    return { inGitRepo: true, fileStatus: 'clean', added: [], modified: [], deleted: [] };
  }
  if (statusLine.startsWith('??')) {
    let lineCount = 0;
    try {
      const content = readFileSync(absFile, 'utf8');
      lineCount = content ? content.split(/\r?\n/).length : 0;
    } catch {
      lineCount = 0;
    }
    return {
      inGitRepo: true,
      fileStatus: 'untracked',
      added: lineCount > 0 ? [{ startLine: 1, endLine: lineCount }] : [],
      modified: [],
      deleted: [],
    };
  }

  let diffOut = '';
  try {
    diffOut = await runGit(repoRoot, ['diff', '--unified=0', '--no-color', '--no-ext-diff', '--no-textconv', 'HEAD', '--', gitRel]);
  } catch {
    try {
      diffOut = await runGit(repoRoot, ['diff', '--unified=0', '--no-color', '--no-ext-diff', '--no-textconv', '--', gitRel]);
    } catch {
      return { inGitRepo: true, fileStatus: 'modified', added: [], modified: [], deleted: [] };
    }
  }

  const added = [];
  const modified = [];
  const deleted = [];
  const hunkRe = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;
  for (const line of diffOut.split(/\r?\n/)) {
    const match = hunkRe.exec(line);
    if (!match) continue;
    const oldCount = match[2] === undefined ? 1 : Number(match[2]);
    const newStart = Number(match[3]);
    const newCount = match[4] === undefined ? 1 : Number(match[4]);
    if (oldCount === 0 && newCount > 0) {
      added.push({ startLine: newStart, endLine: newStart + newCount - 1 });
    } else if (newCount === 0 && oldCount > 0) {
      deleted.push({ line: Math.max(1, newStart) });
    } else if (newCount > 0) {
      modified.push({ startLine: newStart, endLine: newStart + newCount - 1 });
    }
  }
  const fileStatus = statusLine.startsWith('A ') || statusLine.startsWith(' A') ? 'added' : 'modified';
  return { inGitRepo: true, fileStatus, added, modified, deleted };
}

const MAX_HISTORY_LIMIT = 20;
const MAX_HISTORY_PATCH_CHARS = 1500;
const HISTORY_RECORD_SEP = '\x1e';
const HISTORY_FIELD_SEP = '\x1f';

function parseBoundedPositiveInt(value, { fallback = null, min = 1, max = 1000000 } = {}) {
  if (value === undefined || value === null || value === '') return fallback;
  const parsed = Number.parseInt(String(value), 10);
  if (!Number.isFinite(parsed) || parsed < min) return fallback;
  return Math.min(parsed, max);
}

function parseGitHistoryLog(raw, limit) {
  if (!raw || !raw.trim()) return { commits: [], truncated: false };
  const chunks = raw.split(HISTORY_RECORD_SEP).map(item => item.trim()).filter(Boolean);
  const truncated = chunks.length > limit;
  const commits = [];
  for (const chunk of chunks.slice(0, limit)) {
    const firstNewline = chunk.indexOf('\n');
    const header = firstNewline >= 0 ? chunk.slice(0, firstNewline) : chunk;
    const patchRaw = firstNewline >= 0 ? chunk.slice(firstNewline + 1).trim() : '';
    const [hash = '', shortHash = '', author = '', date = '', ...subjectParts] = header.split(HISTORY_FIELD_SEP);
    if (!hash && !shortHash) continue;
    const patchTruncated = patchRaw.length > MAX_HISTORY_PATCH_CHARS;
    const patch = patchTruncated ? patchRaw.slice(0, MAX_HISTORY_PATCH_CHARS) + '\n…（差异已截断）' : patchRaw;
    commits.push({
      hash: hash.trim(),
      shortHash: (shortHash || hash.slice(0, 7)).trim(),
      author: author.trim(),
      date: date.trim(),
      subject: subjectParts.join(HISTORY_FIELD_SEP).trim(),
      patch,
      patchTruncated,
    });
  }
  return { commits, truncated };
}

export async function getProjectFileGitHistory(rootDir, params = {}) {
  const relativePath = params?.path ?? '';
  const limit = parseBoundedPositiveInt(params?.limit, { fallback: 10, min: 1, max: MAX_HISTORY_LIMIT });
  const rawStart = parseBoundedPositiveInt(params?.startLine, { fallback: null, min: 1 });
  const rawEnd = parseBoundedPositiveInt(params?.endLine, { fallback: null, min: 1 });
  const startLine = rawStart;
  const endLine = rawStart !== null ? Math.max(rawStart, rawEnd ?? rawStart) : null;
  const range = startLine !== null && endLine !== null ? { startLine, endLine } : null;

  const { rootReal, rel } = resolveExistingTarget(rootDir, relativePath);
  if (!rel) {
    return { inGitRepo: false, file: '', range, commits: [], truncated: false, emptyReason: '请选择要查看历史的文件' };
  }
  if (isSensitiveProjectPath(rel)) {
    return { inGitRepo: false, sensitive: true, file: rel, range, commits: [], truncated: false, emptyReason: '敏感文件受保护，禁止查看 Git 历史' };
  }

  let repoRoot = '';
  try {
    repoRoot = (await runGit(rootReal, ['rev-parse', '--show-toplevel'])).trim();
  } catch {
    return { inGitRepo: false, file: rel, range, commits: [], truncated: false, emptyReason: '当前项目不是 Git 仓库' };
  }
  const absFile = join(rootReal, ...rel.split('/'));
  const gitRel = relative(repoRoot, absFile).replace(/\\/g, '/');
  if (gitRel.startsWith('..')) {
    return { inGitRepo: false, file: rel, range, commits: [], truncated: false, emptyReason: '文件位于 Git 仓库之外' };
  }

  const format = `%x1e%H%x1f%h%x1f%an%x1f%ad%x1f%s`;
  const baseArgs = ['log', '-n', String(limit + 1), '--no-color', '--no-ext-diff', '--no-textconv', '--date=short', `--pretty=format:${format}`];

  if (range) {
    try {
      const out = await runGit(repoRoot, [...baseArgs, '-L', `${range.startLine},${range.endLine}:${gitRel}`]);
      const parsed = parseGitHistoryLog(out, limit);
      return {
        inGitRepo: true,
        scope: 'selection',
        file: rel,
        range,
        commits: parsed.commits,
        truncated: parsed.truncated,
        emptyReason: parsed.commits.length === 0 ? '所选代码行暂无 Git 提交历史' : '',
      };
    } catch {
      // Untracked file, unborn HEAD, or line range outside HEAD: fall back to file-level history or empty state.
    }
  }

  try {
    const out = await runGit(repoRoot, [...baseArgs, '--follow', '--', gitRel]);
    const parsed = parseGitHistoryLog(out, limit);
    return {
      inGitRepo: true,
      scope: 'file',
      file: rel,
      range,
      commits: parsed.commits,
      truncated: parsed.truncated,
      emptyReason: parsed.commits.length === 0
        ? (range ? '所选代码行与当前文件暂无 Git 提交历史（可能是新建或未提交文件）' : '该文件暂无 Git 提交历史')
        : '',
    };
  } catch {
    return {
      inGitRepo: true,
      scope: range ? 'selection' : 'file',
      file: rel,
      range,
      commits: [],
      truncated: false,
      emptyReason: '当前仓库尚无提交记录或无法读取 Git 历史',
    };
  }
}
