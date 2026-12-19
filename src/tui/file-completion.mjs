import fs from 'node:fs';
import {isAbsolute, join, relative, sep} from 'node:path';

const unsafe = /[\p{Cc}"\\:\u202a-\u202e\u2066-\u2069]/u;

function listDirectory(root, parts){
  let path = root;
  for (const part of parts){
    if (!part || part === '.' || part === '..' || /[. ]$/.test(part)) return [];
    path = join(path, part);
    // 逐级拒绝符号链接和 Windows 联接，避免通过中间目录越界。
    if (!fs.lstatSync(path).isDirectory()) return [];
  }
  const target = fs.realpathSync.native(path);
  const rel = relative(root, target);
  if (isAbsolute(rel) || rel === '..' || rel.startsWith('..' + sep)) return [];
  const dir = fs.opendirSync(target);
  const names = [];
  try{
    for (let i = 0; i < 512; i++){
      const item = dir.readSync();
      if (!item) break;
      if (unsafe.test(item.name) || item.isSymbolicLink()) continue;
      if (item.isDirectory()) names.push(item.name + '/');
      else if (item.isFile()) names.push(item.name);
    }
  }finally{
    dir.closeSync();
  }
  return names;
}

function score(name, query){
  const lower = name.toLowerCase();
  if (lower.startsWith(query)) return 0;
  const index = lower.indexOf(query);
  if (index >= 0) return 1 + index;
  let end = 0;
  for (const ch of query){
    const at = lower.indexOf(ch, end);
    if (at < 0) return Infinity;
    end = at + ch.length;
  }
  return 1024 + end;
}

// 每个编辑器仅缓存最近一个目录。输入同目录的文件名、移动选择和重绘都不再访问磁盘。
export function fileCompletion(projectPath){
  let root, cached, names;
  return (text, offset) => {
    if (!projectPath || (offset < text.length && !/\s/.test(text[offset]))) return [];
    const before = text.slice(Math.max(0, offset - 1026), offset);
    const match = /(?:^|\s)@(?:"([^"\r\n]*)|([^"\s]*))$/.exec(before);
    if (!match || (offset > before.length && !match.index)) return [];
    const path = (match[1] ?? match[2]).replaceAll('\\', '/');
    if (unsafe.test(path) || path.startsWith('/') || path.length > 1024) return [];
    const parts = path.replace(/^\.\//, '').split('/');
    const query = parts.pop().toLowerCase();
    if (parts.length > 16 || query === '..') return [];
    const prefix = parts.length ? parts.join('/') + '/' : '';
    if (cached !== prefix){
      try{
        root ??= fs.realpathSync.native(projectPath);
        names = listDirectory(root, parts);
      }catch{
        names = [];
      }
      cached = prefix;
    }
    const start = offset - path.length - (match[1] === undefined ? 1 : 2);
    return names.map(name => ({name, rank: score(name, query)}))
      .filter(item => Number.isFinite(item.rank))
      .sort((a, b) => a.rank - b.rank || a.name.localeCompare(b.name))
      .slice(0, 12).map(({name}) => {
        const full = prefix + name;
        const folder = name.endsWith('/');
        const quoted = /\s/.test(full);
        const token = quoted ? '@"' + full + (folder ? '' : '"') : '@' + full;
        return {name, start, token: token + (folder || offset < text.length ? '' : ' ')};
      });
  };
}
