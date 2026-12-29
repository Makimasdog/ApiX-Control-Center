import { hasConflict, mergeFindings } from './findings.js';
import { reviewLimits, uniqueReviewers } from './reviewers.js';
import type { ReviewDecision, ReviewPolicy, ReviewReport } from './types.js';

export function evaluateReviews(reports: ReviewReport[], policy: ReviewPolicy) {
  const current = reports.filter(r => policy.currentEvidenceFingerprint && r.evidenceFingerprint === policy.currentEvidenceFingerprint &&
    (policy.currentContextFingerprint === undefined || (!!policy.currentContextFingerprint && r.contextFingerprint === policy.currentContextFingerprint)));
  const valid = current.filter(r => r.rawValid && r.verdict !== 'inconclusive');
  const findings = mergeFindings(valid);
  const arbitrate = (reason: string) => ({ decision: { kind: 'arbitrate', findings, reason } as const, findings });
  const limits = reviewLimits(policy);
  if (!limits) return arbitrate('策略数值无效');
  const { minimum, repairs, calls } = limits;
  const roster = new Map(uniqueReviewers(policy.reviewers).map(r => [r.id, r]));
  if (current.some(r => r.independence === 'same_model')) return arbitrate('审查者与作者同模型');
  if (valid.length < minimum) return arbitrate('有效审查不足或证据已变更');
  if (current.length !== valid.length || valid.some(r => r.verdict === 'changes_requested' && !r.findings.length)) {
    return arbitrate('审查失败或结论缺少依据');
  }
  if (new Set(valid.map(r => r.reviewerId)).size !== valid.length || valid.some(r => {
    const profile = roster.get(r.reviewerId);
    return !profile || profile.lens !== r.lens || profile.model !== r.model;
  })) return arbitrate('审查身份重复或配置不符');
  const lenses = new Set(valid.map(r => r.lens.trim().toLowerCase()));
  const models = new Set(valid.map(r => r.model?.trim().toLowerCase()).filter(Boolean));
  if (lenses.size < 2 && models.size < 2) return arbitrate('缺少不同视角或模型');
  const high = findings.some(f => f.severity === 'P0' || f.severity === 'P1');
  if (valid.some(r => r.independence !== 'distinct' || !r.model?.trim()) && (!policy.allowUnknownIndependence || high)) {
    return arbitrate('独立性未核实');
  }
  if (hasConflict(valid)) return arbitrate('同一位置存在保留与删除的冲突');
  if (current.length > calls) return arbitrate('本轮调用超出预算');
  if (high || (findings.length && policy.allowMinorFindingsOnPass === false)) {
    const round = policy.repairRound ?? 0;
    if (!Number.isInteger(round) || round < 0 || round >= repairs) return arbitrate('返工轮数耗尽或无效');
    if (calls - current.length < 1 + minimum) return arbitrate('剩余预算不足以返工并复审');
    return { decision: { kind: 'repair', findings } as const, findings };
  }
  return { decision: { kind: 'pass' } as const, findings };
}

export function adjudicateReviews(reports: ReviewReport[], policy: ReviewPolicy): ReviewDecision {
  return evaluateReviews(reports, policy).decision;
}
