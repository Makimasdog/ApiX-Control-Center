export type GitRefBadge = {
  name: string;
  kind: 'head' | 'branch' | 'remote' | 'tag';
  current?: boolean;
};

export type GitCommitEntry = {
  hash: string;
  shortHash: string;
  parents?: string[];
  refs?: GitRefBadge[];
  isHead?: boolean;
  author: string;
  date: string;
  subject: string;
};

type Edge = {
  fromLane: number;
  toLane: number;
  color: number;
  half: 'top' | 'bottom';
};

export type GraphRow = {
  commit: GitCommitEntry;
  lane: number;
  color: number;
  hasTop: boolean;
  hasBottom: boolean;
  passLanes: {lane: number; color: number}[];
  edges: Edge[];
  widthLanes: number;
};

const PALETTE = [
  'var(--accent, #2563eb)',
  '#16a34a',
  '#d97706',
  '#9333ea',
  '#db2777',
  '#0891b2',
];

function escapeText(value: string): string {
  return value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
}

function escapeAttr(value: string): string {
  return escapeText(value).replaceAll('"', '&quot;');
}

function formatCommitDate(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toLocaleString('zh-CN', {month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit'});
}

function allocateLane(activeLanes: (string | null)[], laneColors: number[], colorIdx: number, hash: string): number {
  const free = activeLanes.indexOf(null);
  if (free !== -1) {
    activeLanes[free] = hash;
    laneColors[free] = colorIdx;
    return free;
  }
  activeLanes.push(hash);
  laneColors.push(colorIdx);
  return activeLanes.length - 1;
}

export function buildCommitGraph(commits: GitCommitEntry[]): {rows: GraphRow[]; totalLanes: number} {
  const activeLanes: (string | null)[] = [];
  const laneColors: number[] = [];
  let nextColor = 0;
  const rows: GraphRow[] = [];

  for (const commit of commits) {
    const matching: number[] = [];
    for (let i = 0; i < activeLanes.length; i++) {
      if (activeLanes[i] === commit.hash) matching.push(i);
    }

    let lane: number;
    let color: number;
    const edges: Edge[] = [];
    const hasTop = matching.length > 0;

    if (matching.length > 0) {
      lane = matching[0]!;
      color = laneColors[lane] ?? 0;
      for (const extra of matching.slice(1)) {
        edges.push({fromLane: extra, toLane: lane, color: laneColors[extra] ?? color, half: 'top'});
        activeLanes[extra] = null;
      }
    } else {
      color = nextColor++ % PALETTE.length;
      lane = allocateLane(activeLanes, laneColors, color, commit.hash);
    }

    const passLanes: {lane: number; color: number}[] = [];
    for (let i = 0; i < activeLanes.length; i++) {
      if (i !== lane && activeLanes[i] !== null) {
        passLanes.push({lane: i, color: laneColors[i] ?? 0});
      }
    }

    const parents = commit.parents ?? [];
    let hasBottom = false;

    if (parents.length === 0) {
      activeLanes[lane] = null;
    } else {
      const firstParent = parents[0]!;
      const existingFirst = activeLanes.findIndex((h, idx) => idx !== lane && h === firstParent);
      if (existingFirst !== -1) {
        edges.push({fromLane: lane, toLane: existingFirst, color, half: 'bottom'});
        activeLanes[lane] = null;
      } else {
        activeLanes[lane] = firstParent;
        hasBottom = true;
      }

      for (const parent of parents.slice(1)) {
        const existing = activeLanes.indexOf(parent);
        if (existing !== -1) {
          edges.push({fromLane: lane, toLane: existing, color: laneColors[existing] ?? color, half: 'bottom'});
        } else {
          const branchColor = nextColor++ % PALETTE.length;
          const newLane = allocateLane(activeLanes, laneColors, branchColor, parent);
          edges.push({fromLane: lane, toLane: newLane, color: branchColor, half: 'bottom'});
        }
      }
    }

    while (activeLanes.length > 0 && activeLanes[activeLanes.length - 1] === null) {
      activeLanes.pop();
      laneColors.pop();
    }

    let maxUsed = lane;
    for (const p of passLanes) maxUsed = Math.max(maxUsed, p.lane);
    for (const e of edges) maxUsed = Math.max(maxUsed, e.fromLane, e.toLane);

    rows.push({
      commit,
      lane,
      color,
      hasTop,
      hasBottom,
      passLanes,
      edges,
      widthLanes: maxUsed + 1,
    });
  }

  const totalLanes = Math.max(1, ...rows.map(r => r.widthLanes));
  return {rows, totalLanes};
}

function laneX(lane: number): number {
  return lane * 14 + 8;
}

function colorStroke(index: number): string {
  return PALETTE[index % PALETTE.length] ?? PALETTE[0]!;
}

function renderRowSvg(row: GraphRow, totalLanes: number): string {
  const width = Math.min(totalLanes, 8) * 14 + 4;
  const viewWidth = totalLanes * 14 + 4;
  const cx = laneX(row.lane);
  const dotColor = colorStroke(row.color);

  const lines: string[] = [];
  for (const p of row.passLanes) {
    const x = laneX(p.lane);
    lines.push(`<line x1="${x}" y1="0" x2="${x}" y2="44" stroke="${colorStroke(p.color)}" stroke-width="2" stroke-linecap="round"/>`);
  }
  if (row.hasTop) {
    lines.push(`<line x1="${cx}" y1="0" x2="${cx}" y2="22" stroke="${dotColor}" stroke-width="2"/>`);
  }
  if (row.hasBottom) {
    lines.push(`<line x1="${cx}" y1="22" x2="${cx}" y2="44" stroke="${dotColor}" stroke-width="2"/>`);
  }
  for (const e of row.edges) {
    const x1 = laneX(e.fromLane);
    const x2 = laneX(e.toLane);
    const stroke = colorStroke(e.color);
    if (e.half === 'top') {
      lines.push(`<path d="M ${x1} 0 C ${x1} 12, ${x2} 10, ${x2} 22" fill="none" stroke="${stroke}" stroke-width="2"/>`);
    } else {
      lines.push(`<path d="M ${x1} 22 C ${x1} 34, ${x2} 32, ${x2} 44" fill="none" stroke="${stroke}" stroke-width="2"/>`);
    }
  }

  const isMerge = (row.commit.parents?.length ?? 0) > 1;
  const dotRadius = isMerge ? 4.5 : 3.5;

  return `<div class="git-graph-rails" style="width:${width}px" aria-hidden="true">
    <svg class="git-graph-lines" viewBox="0 0 ${viewWidth} 44" preserveAspectRatio="none">${lines.join('')}</svg>
    <svg class="git-graph-dot" viewBox="0 0 ${viewWidth} 14"><circle cx="${cx}" cy="7" r="${dotRadius}" fill="${isMerge ? 'var(--surface, #fff)' : dotColor}" stroke="${dotColor}" stroke-width="2"/></svg>
  </div>`;
}

function renderRefBadges(refs: GitRefBadge[] | undefined): string {
  if (!refs?.length) return '';
  return `<div class="git-ref-list">${refs
    .map(r => {
      const label = r.kind === 'tag' ? `tag: ${r.name}` : r.name;
      const cls = `git-ref-badge is-${r.kind}${r.current ? ' is-current' : ''}`;
      return `<span class="${cls}" title="${escapeAttr(label)}">${escapeText(label)}</span>`;
    })
    .join('')}</div>`;
}

export function renderCommitGraphHtml(commits: GitCommitEntry[]): string {
  const {rows, totalLanes} = buildCommitGraph(commits);
  const items = rows
    .map(row => {
      const c = row.commit;
      const isMerge = (c.parents?.length ?? 0) > 1;
      return `<article class="git-graph-row${c.isHead ? ' is-head' : ''}${isMerge ? ' is-merge' : ''}" data-git-commit-hash="${escapeAttr(c.hash)}">
        ${renderRowSvg(row, totalLanes)}
        <div class="git-graph-content">
          <div class="git-commit-top">
            <code class="git-commit-hash" title="${escapeAttr(c.hash)}">${escapeText(c.shortHash)}</code>
            ${isMerge ? '<span class="git-merge-tag">合并</span>' : ''}
            <span class="git-commit-date">${escapeText(formatCommitDate(c.date))}</span>
          </div>
          ${renderRefBadges(c.refs)}
          <p class="git-commit-subject">${escapeText(c.subject)}</p>
          <small class="git-commit-author">${escapeText(c.author)}</small>
        </div>
      </article>`;
    })
    .join('');
  return `<div class="git-history-list git-graph-list" data-git-graph-lanes="${totalLanes}">${items}</div>`;
}
