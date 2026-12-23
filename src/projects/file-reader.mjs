/**
 * 本地轻量文件阅读器后端读取器 - 统一负责二进制/富文本预览的路径隔离、安全校验与格式识别
 *
 * 所属层级：项目层
 * 核心功能：
 *   - classifyReaderFile：按扩展名识别支持的内置预览类型（PDF、常见图片、SVG、Markdown）
 *   - maxReaderBytesForKind：按预览类型给出字节上限
 *   - packageReaderContent：校验魔数/编码并封装返回给 HTTP 原始字节响应的对象
 *   - readWorkspaceReaderFile：从工作区目录读取普通文件，拒绝越界符号链接、敏感路径与超限文件
 * 安全边界：
 *   - 所有文件必须位于项目根目录 realpath 以内，拒绝绝对路径、..、.git 与敏感文件名
 *   - 不执行文件内容、不跟随外部引用；SVG 仅作为受信响应字节交给前端 <img> 隔离渲染
 */
import {closeSync, lstatSync, openSync, readSync, realpathSync, statSync} from 'node:fs';
import {basename, extname, isAbsolute, join, relative, sep} from 'node:path';
import {createHash} from 'node:crypto';
import {isSensitiveProjectPath} from './project-editor.mjs';

export const MAX_READER_BYTES = 20 * 1024 * 1024;
export const MAX_MARKDOWN_BYTES = 4 * 1024 * 1024;

const EXTENSION_KINDS = new Map([
  ['.pdf', {kind: 'pdf', mime: 'application/pdf'}],
  ['.png', {kind: 'image', mime: 'image/png'}],
  ['.jpg', {kind: 'image', mime: 'image/jpeg'}],
  ['.jpeg', {kind: 'image', mime: 'image/jpeg'}],
  ['.gif', {kind: 'image', mime: 'image/gif'}],
  ['.webp', {kind: 'image', mime: 'image/webp'}],
  ['.bmp', {kind: 'image', mime: 'image/bmp'}],
  ['.ico', {kind: 'image', mime: 'image/x-icon'}],
  ['.avif', {kind: 'image', mime: 'image/avif'}],
  ['.svg', {kind: 'svg', mime: 'image/svg+xml'}],
  ['.md', {kind: 'markdown', mime: 'text/markdown; charset=utf-8'}],
  ['.markdown', {kind: 'markdown', mime: 'text/markdown; charset=utf-8'}],
]);

export function classifyReaderFile(filePath) {
  const ext = extname(String(filePath ?? '')).toLowerCase();
  const found = EXTENSION_KINDS.get(ext);
  return found ? {kind: found.kind, mime: found.mime, ext} : null;
}

export function maxReaderBytesForKind(kind) {
  return kind === 'markdown' || kind === 'svg' ? MAX_MARKDOWN_BYTES : MAX_READER_BYTES;
}

export function readerError(message, statusCode = 400, code = 'READER_ERROR') {
  const err = new Error(message);
  err.statusCode = statusCode;
  err.code = code;
  return err;
}

function isInsideRoot(rootReal, targetReal) {
  const a = process.platform === 'win32' ? rootReal.toLowerCase() : rootReal;
  const b = process.platform === 'win32' ? targetReal.toLowerCase() : targetReal;
  return b === a || b.startsWith(a.endsWith(sep) ? a : a + sep);
}

function normalizeReaderPath(value) {
  const raw = String(value ?? '').trim().replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
  if (!raw || raw === '.') throw readerError('请提供要预览的文件路径', 400, 'INVALID_PATH');
  if (raw.includes('\0') || isAbsolute(raw) || /^[a-zA-Z]:/.test(raw)) {
    throw readerError('文件路径无效', 400, 'INVALID_PATH');
  }
  const segments = raw.split('/');
  if (segments.some(part => !part || part === '.' || part === '..')) {
    throw readerError('不允许访问项目目录之外的路径', 403, 'OUT_OF_BOUNDS');
  }
  if (segments.some(part => part.toLowerCase() === '.git')) {
    throw readerError('不允许访问 .git 目录', 403, 'PROTECTED_PATH');
  }
  return segments.join('/');
}

function hasAscii(bytes, offset, text) {
  if (offset + text.length > bytes.length) return false;
  for (let i = 0; i < text.length; i++) {
    if (bytes[offset + i] !== text.charCodeAt(i)) return false;
  }
  return true;
}

function assertImageSignature(rel, ext, bytes) {
  let ok = false;
  if (ext === '.png') ok = hasAscii(bytes, 0, '\x89PNG\r\n\x1a\n');
  else if (ext === '.jpg' || ext === '.jpeg') ok = bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
  else if (ext === '.gif') ok = hasAscii(bytes, 0, 'GIF87a') || hasAscii(bytes, 0, 'GIF89a');
  else if (ext === '.webp') ok = hasAscii(bytes, 0, 'RIFF') && hasAscii(bytes, 8, 'WEBP');
  else if (ext === '.bmp') ok = hasAscii(bytes, 0, 'BM');
  else if (ext === '.ico') ok = bytes[0] === 0 && bytes[1] === 0 && bytes[2] === 1 && bytes[3] === 0;
  else if (ext === '.avif') ok = hasAscii(bytes, 4, 'ftyp') && (hasAscii(bytes, 8, 'avif') || hasAscii(bytes, 8, 'avis'));
  if (!ok) throw readerError('图片内容损坏或真实格式与扩展名不符，无法预览', 415, 'INVALID_IMAGE');
}

function decodeUtf8Strict(bytes, label) {
  try {
    return new TextDecoder('utf-8', {fatal: true}).decode(bytes);
  } catch {
    throw readerError(`${label}不是有效的 UTF-8 文本，无法作为文本预览`, 415, 'INVALID_TEXT_ENCODING');
  }
}

export function packageReaderContent(relativePath, rawBytes, source = 'worktree') {
  const rel = normalizeReaderPath(relativePath);
  if (isSensitiveProjectPath(rel)) {
    throw readerError('敏感文件受保护，禁止预览内容', 403, 'SENSITIVE_FILE');
  }
  const classified = classifyReaderFile(rel);
  if (!classified) {
    throw readerError('该二进制或文件格式暂不支持内置预览（支持 PDF、常见图片、SVG 与 Markdown）', 415, 'UNSUPPORTED_FORMAT');
  }
  const {kind, mime, ext} = classified;
  const bytes = Buffer.isBuffer(rawBytes) ? rawBytes : Buffer.from(rawBytes);
  const limit = maxReaderBytesForKind(kind);
  if (bytes.length > limit) {
    const mb = Math.round(limit / (1024 * 1024));
    throw readerError(`文件超出预览大小上限（${kind === 'pdf' ? 'PDF' : kind === 'image' ? '图片' : kind} 上限 ${mb} MB）`, 413, 'FILE_TOO_LARGE');
  }

  if (kind === 'pdf') {
    if (bytes.subarray(0, 1024).indexOf('%PDF-') === -1) {
      throw readerError('文件内容不是有效的 PDF 文档', 415, 'INVALID_PDF');
    }
  } else if (kind === 'image') {
    assertImageSignature(rel, ext, bytes);
  } else if (kind === 'svg') {
    if (bytes.includes(0)) throw readerError('SVG 文件包含非法空字节', 415, 'INVALID_SVG');
    const text = decodeUtf8Strict(bytes, 'SVG 文件');
    const head = text.replace(/^\uFEFF/, '').slice(0, 16384);
    if (!/<(?:[a-zA-Z0-9_-]+:)?svg(?:\s|>)/i.test(head)) {
      throw readerError('文件内容不是有效的 SVG 图像', 415, 'INVALID_SVG');
    }
  } else if (kind === 'markdown') {
    if (bytes.includes(0)) throw readerError('Markdown 文件包含二进制内容，暂不支持预览', 415, 'INVALID_MARKDOWN');
    decodeUtf8Strict(bytes, 'Markdown 文件');
  }

  return {
    path: rel,
    name: basename(rel),
    kind,
    mime,
    size: bytes.length,
    sha256: createHash('sha256').update(bytes).digest('hex'),
    source,
    bytes,
  };
}

export function readWorkspaceReaderFile(rootDir, relativePath) {
  const rel = normalizeReaderPath(relativePath);
  if (isSensitiveProjectPath(rel)) {
    throw readerError('敏感文件受保护，禁止预览内容', 403, 'SENSITIVE_FILE');
  }
  const rootReal = realpathSync.native(rootDir);
  const candidate = join(rootReal, ...rel.split('/'));
  let lstat;
  try {
    lstat = lstatSync(candidate);
  } catch {
    throw readerError('工作区中该文件不存在或已被移动', 404, 'NOT_FOUND');
  }
  let targetReal;
  try {
    targetReal = realpathSync.native(candidate);
  } catch {
    throw readerError('文件符号链接无效或不可访问', 403, 'OUT_OF_BOUNDS');
  }
  if (!isInsideRoot(rootReal, targetReal)) {
    throw readerError('不允许访问项目目录之外的路径', 403, 'OUT_OF_BOUNDS');
  }
  const stats = statSync(targetReal);
  if (!stats.isFile() || lstat.isDirectory()) {
    throw readerError('目标路径不是普通文件，无法预览', 400, 'NOT_A_FILE');
  }
  const classified = classifyReaderFile(rel);
  const limit = classified ? maxReaderBytesForKind(classified.kind) : MAX_READER_BYTES;
  if (stats.size > limit) {
    const mb = Math.round(limit / (1024 * 1024));
    throw readerError(`文件大小超出预览上限（${mb} MB），请改用外部工具打开`, 413, 'FILE_TOO_LARGE');
  }

  const buffer = Buffer.alloc(stats.size);
  const fd = openSync(targetReal, 'r');
  try {
    let offset = 0;
    while (offset < stats.size) {
      const read = readSync(fd, buffer, offset, stats.size - offset, offset);
      if (read === 0) break;
      offset += read;
    }
    return packageReaderContent(rel, buffer.subarray(0, offset), 'worktree');
  } finally {
    closeSync(fd);
  }
}
