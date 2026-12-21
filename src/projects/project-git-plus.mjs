const MAX_LOG_LIMIT = 100;
const MAX_SUGGEST_DIFF_BYTES = 32768;

export function parseDecorateRefs(decorateRaw) {
  if (!decorateRaw || typeof decorateRaw !== 'string') return { refs: [], isHead: false };
  const refs = [];
  let isHead = false;
  for (const part of decorateRaw.split(',')) {
    const token = part.trim();
    if (!token) continue;
    if (token === 'HEAD') {
      isHead = true;
      refs.push({ name: 'HEAD', kind: 'head', current: true });
      continue;
    }
    if (token.startsWith('HEAD -> ')) {
      isHead = true;
      const target = token.slice('HEAD -> '.length).trim();
      const name = target.startsWith('refs/heads/') ? target.slice('refs/heads/'.length) : target;
      refs.push({ name, kind: 'branch', current: true });
      continue;
    }
    if (token.startsWith('tag: ')) {
      const target = token.slice('tag: '.length).trim();
      const name = target.startsWith('refs/tags/') ? target.slice('refs/tags/'.length) : target;
      refs.push({ name, kind: 'tag', current: false });
      continue;
    }
    if (token.startsWith('refs/heads/')) {
      refs.push({ name: token.slice('refs/heads/'.length), kind: 'branch', current: false });
      continue;
    }
    if (token.startsWith('refs/remotes/')) {
      const name = token.slice('refs/remotes/'.length);
      if (name.endsWith('/HEAD')) continue;
      refs.push({ name, kind: 'remote', current: false });
      continue;
    }
    if (token.startsWith('refs/tags/')) {
      refs.push({ name: token.slice('refs/tags/'.length), kind: 'tag', current: false });
    }
  }
  return { refs, isHead };
}

export async function getCommitGraphLog(run, repoRoot, { limit = 40 } = {}) {
  const safeLimit = Math.max(1, Math.min(MAX_LOG_LIMIT, Math.floor(Number(limit) || 40)));
  const head = await run(repoRoot, ['rev-parse', '--verify', 'HEAD']).then(s => s.trim(), () => null);
  if (!head) {
    return { empty: true, commits: [] };
  }
  const output = await run(repoRoot, [
    'log',
    '--branches',
    '--tags',
    '--remotes',
    'HEAD',
    '--topo-order',
    '--decorate=full',
    '-n',
    String(safeLimit),
    '--date=iso-strict',
    '--format=%H%x09%h%x09%P%x09%D%x09%an%x09%ad%x09%s',
  ]);
  const commits = output
    .split(/\r?\n/)
    .filter(Boolean)
    .map(line => {
      const [hash, shortHash, parentsRaw = '', decorateRaw = '', author = '', date = '', ...subjectParts] = line.split('\t');
      const parents = parentsRaw ? parentsRaw.split(' ').filter(Boolean) : [];
      const { refs, isHead } = parseDecorateRefs(decorateRaw);
      return {
        hash,
        shortHash,
        parents,
        refs,
        isHead,
        author,
        date,
        subject: subjectParts.join('\t'),
      };
    });
  return { empty: false, commits };
}

function parseNameStatusZ(raw) {
  const tokens = raw.split('\0');
  const entries = [];
  for (let i = 0; i < tokens.length; i++) {
    const code = tokens[i];
    if (!code) continue;
    const status = code[0];
    if (status === 'R' || status === 'C') {
      const origPath = tokens[++i] ?? '';
      const path = tokens[++i] ?? '';
      if (path) entries.push({ status, path, origPath });
    } else {
      const path = tokens[++i] ?? '';
      if (path) entries.push({ status, path });
    }
  }
  return entries;
}

function parseNumstatZ(raw) {
  const tokens = raw.split('\0');
  let additions = 0;
  let deletions = 0;
  for (let i = 0; i < tokens.length; i++) {
    const record = tokens[i];
    if (!record) continue;
    const [addRaw, delRaw, pathPart] = record.split('\t');
    // For renames in -z mode, pathPart is empty and the next two tokens are old and new path.
    if (pathPart === '') {
      i += 2;
    }
    const add = Number.parseInt(addRaw, 10);
    const del = Number.parseInt(delRaw, 10);
    if (Number.isFinite(add)) additions += add;
    if (Number.isFinite(del)) deletions += del;
  }
  return { additions, deletions };
}

function inferCommitType(entries, diffSample) {
  const paths = entries.map(e => e.path.toLowerCase());
  if (paths.every(p => /(^|\/)(test|tests|__tests__|scripts\/verification)\//.test(p) || /\.(test|spec)\.[a-z]+$/.test(p))) {
    return 'test';
  }
  if (paths.every(p => /\.(md|mdx|txt)$/.test(p) || p.startsWith('docs/'))) {
    return 'docs';
  }
  if (paths.every(p => /\.(css|scss|less)$/.test(p))) {
    return 'style';
  }
  if (paths.every(p => /(^|\/)(package\.json|tsconfig.*\.json|eslint.*|\.gitignore)$/.test(p))) {
    return 'chore';
  }
  const hasAdded = entries.some(e => e.status === 'A');
  const hasFixSignal = /\b(fix|bug|error|catch|throw|null|undefined|guard|fallback|prevent)\b|修复|拦截|兜底|防/i.test(diffSample);
  if (!hasAdded && hasFixSignal) return 'fix';
  if (hasAdded || /\bexport\s+(async\s+)?function\b|\bexport\s+const\b/m.test(diffSample)) return 'feat';
  return entries.every(e => e.status === 'D') ? 'chore' : 'feat';
}

function inferCommitScope(entries) {
  const segments = entries.map(e => {
    const parts = e.path.split('/').filter(Boolean);
    if (parts.length <= 1) return parts[0]?.replace(/\.[^.]+$/, '') ?? '';
    if (parts[0] === 'src' || parts[0] === 'web' || parts[0] === 'test') {
      return parts.length >= 3 ? parts[1] : parts[0];
    }
    return parts[0];
  });
  const counts = new Map();
  for (const seg of segments) {
    if (!seg) continue;
    counts.set(seg, (counts.get(seg) ?? 0) + 1);
  }
  let best = '';
  let bestCount = 0;
  for (const [seg, count] of counts) {
    if (count > bestCount) {
      best = seg;
      bestCount = count;
    }
  }
  const clean = best.toLowerCase().replace(/[^a-z0-9_-]/g, '');
  return clean ? clean.slice(0, 24) : '';
}

function extractSymbolHint(diffSample) {
  const matches = diffSample.matchAll(/^@@ [^@]+ @@\s*(.+)$/gm);
  for (const m of matches) {
    const ctx = m[1]?.trim();
    if (!ctx || ctx.length > 60) continue;
    const fnMatch = ctx.match(/(?:function|class|const|export\s+function)\s+([A-Za-z0-9_$]+)/);
    if (fnMatch?.[1]) return fnMatch[1];
  }
  return '';
}

const STATUS_LABELS = { A: '新增', M: '修改', D: '删除', R: '重命名', C: '复制' };

export async function generateLocalCommitSuggestion(run, repoRoot) {
  const [nameStatusRaw, numstatRaw, diffRaw] = await Promise.all([
    run(repoRoot, ['diff', '--cached', '--name-status', '-z']),
    run(repoRoot, ['diff', '--cached', '--numstat', '-z']),
    run(repoRoot, ['diff', '--cached', '--unified=0', '--no-color', '--no-ext-diff', '--no-textconv']),
  ]);

  const entries = parseNameStatusZ(nameStatusRaw);
  if (entries.length === 0) {
    return {
      empty: true,
      suggestion: '',
      summary: { files: 0, additions: 0, deletions: 0, type: 'chore', scope: '' },
    };
  }

  const { additions, deletions } = parseNumstatZ(numstatRaw);
  const diffSample = Buffer.byteLength(diffRaw, 'utf8') > MAX_SUGGEST_DIFF_BYTES
    ? Buffer.from(diffRaw, 'utf8').subarray(0, MAX_SUGGEST_DIFF_BYTES).toString('utf8')
    : diffRaw;
  const type = inferCommitType(entries, diffSample);
  const scope = inferCommitScope(entries);
  const prefix = scope ? `${type}(${scope})` : type;
  const statNote = additions > 0 || deletions > 0 ? `（+${additions}/-${deletions} 行）` : '';

  let suggestion;
  if (entries.length === 1) {
    const item = entries[0];
    const verb = STATUS_LABELS[item.status] ?? '更新';
    const target = item.origPath ? `${item.origPath} → ${item.path}` : item.path;
    const symbol = extractSymbolHint(diffSample);
    const symbolNote = symbol ? `（${symbol}）` : '';
    suggestion = `${prefix}: ${verb} ${target}${symbolNote}${statNote}`;
  } else {
    const groups = new Map();
    for (const entry of entries) {
      const verb = STATUS_LABELS[entry.status] ?? '更新';
      const list = groups.get(verb) ?? [];
      list.push(entry.origPath ? `${entry.origPath} → ${entry.path}` : entry.path);
      groups.set(verb, list);
    }
    const primaryVerb = [...groups.entries()].sort((a, b) => b[1].length - a[1].length)[0]?.[0] ?? '更新';
    const headline = `${prefix}: ${primaryVerb} ${entries.length} 个已暂存文件${statNote}`;
    const bullets = [];
    for (const [verb, paths] of groups) {
      const shown = paths.slice(0, 4).join('、');
      const extra = paths.length > 4 ? ` 等 ${paths.length} 项` : '';
      bullets.push(`- ${verb}：${shown}${extra}`);
    }
    suggestion = `${headline}\n\n${bullets.join('\n')}`;
  }

  return {
    empty: false,
    suggestion,
    summary: { files: entries.length, additions, deletions, type, scope },
  };
}
