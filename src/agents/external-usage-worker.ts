import { closeSync, constants, fstatSync, lstatSync, openSync, opendirSync, readSync } from 'node:fs';
import { readlinkSync } from 'node:fs';
import { dirname, isAbsolute, join, parse, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parentPort, workerData } from 'node:worker_threads';
import { fields, Usage } from './external-usage-records.js';

const { home, start, now }: { home: string; start: number; now: number } = workerData;
const MiB = 1024 * 1024;
const openCodeRoot = '.local/share/opencode';
const roots = {
  codex: ['.codex/sessions', '.codex/archived_sessions'], claude: ['.claude/projects'],
  pi: ['.pi/agent/sessions'], omp: ['.omp/agent/sessions', '.local/share/omp/sessions'],
  opencode: [`${openCodeRoot}/storage/message`],
};

// Check every ancestor, including junctions above a provider's sessions directory.
function checked(path: string) {
  if (!isAbsolute(path) || /^[/\\]{2}/.test(path)) throw new Error();
  let current = parse(path).root;
  for (const part of path.slice(current.length).split(sep)) {
    current = join(current, part);
    const stat = lstatSync(current, { throwIfNoEntry: false });
    if (!stat) return;
    if (stat.isSymbolicLink() || (stat.isFile() && stat.nlink !== 1)) throw new Error();
  }
  return lstatSync(path, { throwIfNoEntry: false });
}

// Windows 上允许应用的标准数据根目录迁移到本地盘。只解析这一级，
// 不接受请求指定的目录，也不跟随会话目录、日志文件或目标路径里的联接。
function dataPath(location: string) {
  const root = ['.codex', '.claude', openCodeRoot].find(name => location.startsWith(`${name}/`));
  if (process.platform !== 'win32' || !root) return join(home, location);
  const base = join(home, root);
  if (!checked(dirname(base))?.isDirectory() || !lstatSync(base, { throwIfNoEntry: false })?.isSymbolicLink()) {
    return join(home, location);
  }
  const target = readlinkSync(base);
  if (!/^[a-z]:[\\/]/i.test(target) || !checked(target)?.isDirectory()) throw new Error();
  return join(target, location.slice(root.length + 1));
}

function transcripts(usage: Usage, locations: string[]) {
  const files: { path: string; modified: number }[] = [];
  const json = usage.id === 'opencode';
  let entries = 12000, bytes = 64 * MiB, lines = 150000;
  const deadline = Date.now() + 1600;
  function visit(path: string, depth: number) {
    try {
      if (!checked(path)?.isDirectory()) return;
      const dir = opendirSync(path);
      const children: string[] = [];
      try {
        for (let entry; (entry = dir.readSync());) {
          if (--entries < 0 || Date.now() > deadline) {
            usage.partial = true;
            break;
          }
          if (entry.isSymbolicLink()) {
            usage.partial = true;
            continue;
          }
          const child = join(path, entry.name);
          if (entry.isDirectory()) {
            if (depth < 4) children.push(child);
            else usage.partial = true;
          } else if (entry.isFile() && (json ? /^msg_[\w-]+\.json$/.test(entry.name) : entry.name.endsWith('.jsonl'))) {
            const stat = lstatSync(child, { throwIfNoEntry: false });
            if (!stat || stat.nlink !== 1 || !stat.isFile()) {
              usage.partial = true;
              continue;
            }
            if (stat.mtimeMs >= Math.min(start, now - 7 * 86400000)) files.push({ path: child, modified: stat.mtimeMs });
          }
        }
      } finally { dir.closeSync(); }
      // Codex partitions sessions by year/month/day. Visit recent partitions first.
      for (const child of children.sort().reverse()) {
        if (entries <= 0 || Date.now() > deadline) {
          usage.partial = true;
          break;
        }
        visit(child, depth + 1);
      }
    } catch { usage.partial = true; }
  }
  for (const location of locations) {
    try { visit(dataPath(location), 0); } catch { usage.partial = true; }
  }
  files.sort((a, b) => b.modified - a.modified);
  if (files.length > 600) usage.partial = true;
  for (const { path } of files.slice(0, 600)) {
    if (bytes <= 0 || lines <= 0 || Date.now() > deadline) {
      usage.partial = true;
      break;
    }
    try {
      const stat = checked(path);
      if (!stat?.isFile()) {
        usage.partial = true;
        continue;
      }
      const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
      try {
        const opened = fstatSync(fd);
        if (!opened.isFile() || opened.dev !== stat.dev || opened.ino !== stat.ino || opened.nlink !== 1) throw new Error();
        const size = Math.min(opened.size, bytes, 16 * MiB);
        const offset = opened.size - size;
        if (offset) {
          usage.partial = true;
          if (json) continue;
        }
        const buffer = Buffer.allocUnsafe(size);
        bytes -= size;
        const read = readSync(fd, buffer, 0, size, offset);
        if (read !== size) throw new Error();
        const accept = usage.transcript(offset > 0);
        let pos = offset ? buffer.indexOf(10) + 1 : 0;
        if (offset && !pos) continue;
        while (pos < size) {
          if (--lines < 0 || Date.now() > deadline) {
            usage.partial = true;
            return;
          }
          const newline = json ? -1 : buffer.indexOf(10, pos);
          const end = newline < 0 ? size : newline;
          if (end - pos > MiB) usage.partial = true;
          else {
            const line = buffer.toString('utf8', pos, end).trim();
            if (line) {
              try {
                const row = fields(JSON.parse(line));
                if (json) usage.openCode(row);
                else accept(row);
              } catch { usage.partial = true; }
            }
          }
          pos = end + 1;
        }
      } finally { closeSync(fd); }
    } catch { usage.partial = true; }
  }
}

async function database(usage: Usage) {
  const path = dataPath(`${openCodeRoot}/opencode.db`);
  const stat = checked(path);
  if (!stat) return;
  if (!stat.isFile() || stat.size > 2 * 1024 * MiB) {
    usage.partial = true;
    return;
  }
  // Immutable SQLite opens cannot create sidecars. Uncheckpointed WAL rows may be missing.
  if (checked(`${path}-wal`)?.size || checked(`${path}-journal`)?.size) usage.partial = true;
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(`${pathToFileURL(path).href}?immutable=1`, { readOnly: true });
  try {
    db.exec('PRAGMA trusted_schema=OFF; PRAGMA query_only=ON; PRAGMA temp_store=MEMORY');
    const tables = db.prepare("SELECT name FROM pragma_table_list WHERE schema='main' AND type='table'").all();
    let found = false;
    let remaining = 30000, bytes = 32 * MiB;
    for (const table of ['session_message', 'message']) {
      if (!tables.some(row => row.name === table)) continue;
      found = true;
      const typed = table === 'session_message' && db.prepare('PRAGMA table_info(session_message)').all().some(row => row.name === 'type');
      const rows = db.prepare(`SELECT id, time_created, ${typed ? 'type' : 'NULL'} AS role,
        CASE WHEN length(CAST(data AS BLOB)) <= 1048576 THEN data END AS data
        FROM ${table} ORDER BY rowid DESC LIMIT 30001`);
      for (const row of rows.iterate()) {
        if (--remaining < 0) {
          usage.partial = true;
          return;
        }
        if (typeof row.data !== 'string') {
          usage.partial = true;
          continue;
        }
        bytes -= Buffer.byteLength(row.data);
        if (bytes < 0) {
          usage.partial = true;
          return;
        }
        try {
          const data = fields(JSON.parse(row.data));
          usage.openCode({ id: row.id, time_created: row.time_created, time: data.time, tokens: data.tokens,
            role: row.role ?? data.role ?? (table === 'session_message' && data.tokens ? 'assistant' : null) });
        } catch { usage.partial = true; }
      }
    }
    if (!found) usage.partial = true;
  } finally { db.close(); }
}

for (const id of Object.keys(roots) as (keyof typeof roots)[]) {
  const usage = new Usage(id, start, now);
  transcripts(usage, roots[id]);
  if (id === 'opencode') {
    try {
      await database(usage);
    } catch {
      usage.failed = true;
    }
  }
  parentPort?.postMessage(usage.result());
}
