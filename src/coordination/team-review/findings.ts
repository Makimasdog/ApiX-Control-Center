import type { Finding, ReviewReport } from './types.js';

export function nonempty(value: unknown): value is string {
  return typeof value === 'string' && !!value.trim();
}

export function validFinding(f: Finding): boolean {
  return !!f && ['P0', 'P1', 'P2', 'P3'].includes(f.severity) && nonempty(f.path) &&
    nonempty(f.evidence) && nonempty(f.recommendation) &&
    (f.line === undefined || (Number.isSafeInteger(f.line) && f.line >= 0)) &&
    (f.category === undefined || nonempty(f.category)) &&
    (f.action === undefined || f.action === 'keep' || f.action === 'remove');
}

export function parseFindings(raw: string, files: string[], reviewerId: string): Pick<ReviewReport, 'verdict' | 'summary' | 'findings'> {
  const text = raw.match(/```(?:json)?\s*([\s\S]*?)```/i)?.[1] ?? raw;
  if (text.trimStart().startsWith('[')) throw new Error('需要单份审查对象');
  const { verdict, summary, findings } = JSON.parse(text.slice(text.indexOf('{'), text.lastIndexOf('}') + 1));
  if (!['approve', 'changes_requested', 'inconclusive'].includes(verdict) || !nonempty(summary) ||
      !Array.isArray(findings) || !findings.every(validFinding)) throw new Error('非法审查结果');
  const scoped: Finding[] = findings.filter(f => files.includes(f.path)).map(
    ({ severity, path, line, evidence, recommendation, category, action }) =>
      ({ severity, path, line, evidence, recommendation, category, action, reviewerId }));
  const dropped = findings.length - scoped.length;
  return {
    verdict: verdict === 'changes_requested' && !scoped.length ? 'inconclusive' : verdict,
    summary: dropped ? summary + '（out_of_scope 已忽略 ' + dropped + ' 项）' : summary,
    findings: scoped,
  };
}

export function mergeFindings(reports: ReviewReport[]): Finding[] {
  const merged = new Map<string, Finding>();
  for (const report of reports) {
    for (const f of report.findings) {
      const key = JSON.stringify([f.path, f.line, f.category, f.evidence, f.recommendation, f.action]);
      const previous = merged.get(key);
      if (!previous || f.severity < previous.severity) merged.set(key, { ...f, reviewerId: report.reviewerId });
    }
  }
  return [...merged.values()].sort((a, b) => a.severity.localeCompare(b.severity));
}

export function hasConflict(reports: ReviewReport[]): boolean {
  const positions = new Map<string, Set<string>>();
  for (const report of reports) {
    for (const { path, line, action } of report.findings) {
      if (!action) continue;
      const opposite = JSON.stringify([path, line, action === 'keep' ? 'remove' : 'keep']);
      const other = positions.get(opposite);
      if (other && (other.size > 1 || !other.has(report.reviewerId))) return true;
      const key = JSON.stringify([path, line, action]);
      if (!positions.has(key)) positions.set(key, new Set());
      positions.get(key)!.add(report.reviewerId);
    }
  }
  return false;
}
