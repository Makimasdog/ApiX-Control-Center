/**
 * 项目文件树与内容预览 - 为工作区右侧文件浏览与预览栏提供只读、路径隔离的文件访问
 *
 * 所属层级：项目层
 * 核心功能：
 *   - listProjectFiles：列出项目内指定目录的子目录与文件（目录优先、字母排序、上限保护）
 *   - readProjectFilePreview：读取项目内指定文本文件的预览内容（大小截断、二进制检测）
 * 安全边界：
 *   - 仅允许访问项目根目录（realpath）以内的文件与目录，拒绝目录穿越与越界符号链接
 */
import {openSync, readSync, closeSync, readdirSync, realpathSync, statSync} from 'node:fs';
import {basename, extname, isAbsolute, join, relative, sep} from 'node:path';

const MAX_ENTRIES = 300;
const MAX_PREVIEW_BYTES = 200 * 1024;
const SKIP_DIRS = new Set(['node_modules', '.git']);

function isInsideRoot(rootReal, targetReal) {
  const a = process.platform === 'win32' ? rootReal.toLowerCase() : rootReal;
  const b = process.platform === 'win32' ? targetReal.toLowerCase() : targetReal;
  return b === a || b.startsWith(a.endsWith(sep) ? a : a + sep);
}

function normalizeRelative(value) {
  const raw = String(value ?? '').trim().replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
  if (!raw || raw === '.') return '';
  if (raw.includes('\0') || isAbsolute(raw) || /^[a-zA-Z]:/.test(raw)) {
    throw new Error('文件路径无效');
  }
  const segments = raw.split('/');
  if (segments.some(part => !part || part === '.' || part === '..')) {
    throw new Error('不允许访问项目目录之外的路径');
  }
  return segments.join('/');
}

function resolveProjectTarget(rootDir, relativePath) {
  const rootReal = realpathSync.native(rootDir);
  const rel = normalizeRelative(relativePath);
  const candidate = rel ? join(rootReal, ...rel.split('/')) : rootReal;
  let targetReal;
  try {
    targetReal = realpathSync.native(candidate);
  } catch {
    throw new Error('文件或目录不存在');
  }
  if (!isInsideRoot(rootReal, targetReal)) {
    throw new Error('不允许访问项目目录之外的路径');
  }
  return {rootReal, targetReal, rel: relative(rootReal, targetReal).replace(/\\/g, '/')};
}

export function listProjectFiles(rootDir, relativePath = '', {showHidden = false} = {}) {
  const {rootReal, targetReal, rel} = resolveProjectTarget(rootDir, relativePath);
  if (!statSync(targetReal).isDirectory()) {
    throw new Error('目标路径不是目录');
  }
  const rawEntries = readdirSync(targetReal, {withFileTypes: true});
  const entries = [];
  for (const entry of rawEntries) {
    if (!showHidden && entry.name.startsWith('.')) continue;
    if (!showHidden && SKIP_DIRS.has(entry.name)) continue;
    const childPath = join(targetReal, entry.name);
    let kind = null;
    let size;
    try {
      const childReal = realpathSync.native(childPath);
      if (!isInsideRoot(rootReal, childReal)) continue;
      const stats = statSync(childReal);
      if (stats.isDirectory()) kind = 'dir';
      else if (stats.isFile()) {
        kind = 'file';
        size = stats.size;
      }
    } catch {
      continue;
    }
    if (!kind) continue;
    const entryRel = rel ? `${rel}/${entry.name}` : entry.name;
    entries.push({
      name: entry.name,
      path: entryRel,
      kind,
      ext: kind === 'file' ? extname(entry.name).toLowerCase() : '',
      ...(size !== undefined ? {size} : {}),
    });
  }
  entries.sort((a, b) => {
    if (a.kind !== b.kind) return a.kind === 'dir' ? -1 : 1;
    return a.name.localeCompare(b.name, undefined, {numeric: true, sensitivity: 'base'});
  });
  const truncated = entries.length > MAX_ENTRIES;
  return {
    rootName: basename(rootReal),
    path: rel,
    entries: truncated ? entries.slice(0, MAX_ENTRIES) : entries,
    truncated,
  };
}

export function readProjectFilePreview(rootDir, relativePath) {
  const {targetReal, rel} = resolveProjectTarget(rootDir, relativePath);
  if (!rel) throw new Error('请选择要预览的文件');
  const stats = statSync(targetReal);
  if (!stats.isFile()) throw new Error('只能预览普通文件');
  const readBytes = Math.min(stats.size, MAX_PREVIEW_BYTES);
  const buffer = Buffer.alloc(readBytes);
  const fd = openSync(targetReal, 'r');
  try {
    if (readBytes > 0) readSync(fd, buffer, 0, readBytes, 0);
  } finally {
    closeSync(fd);
  }
  const binary = buffer.subarray(0, Math.min(buffer.length, 4096)).includes(0);
  const content = binary ? '' : buffer.toString('utf8');
  return {
    path: rel,
    name: basename(targetReal),
    ext: extname(targetReal).toLowerCase(),
    size: stats.size,
    lines: binary ? 0 : content ? content.split(/\r?\n/).length : 0,
    binary,
    truncated: stats.size > MAX_PREVIEW_BYTES,
    content,
  };
}
