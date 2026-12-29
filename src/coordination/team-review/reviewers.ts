import type { Reviewer, ReviewPolicy, ReviewReport } from './types.js';

export function uniqueReviewers(reviewers: Reviewer[], authorId?: string) {
  const ids = new Set<string>();
  const employees = new Set<string>();
  if (authorId) employees.add(authorId.trim());
  return reviewers.filter(({ id, employeeId, lens }) => {
    const identity = employeeId?.trim() || id.trim();
    if (!id.trim() || !lens.trim() || ids.has(id.trim()) || employees.has(identity)) return false;
    ids.add(id.trim());
    employees.add(identity);
    return true;
  });
}

export function independence(model?: string, authorModel?: string): ReviewReport['independence'] {
  if (!model?.trim() || !authorModel?.trim()) return 'unknown';
  return model.trim().toLowerCase() === authorModel.trim().toLowerCase() ? 'same_model' : 'distinct';
}

export function reviewLimits(policy: ReviewPolicy) {
  const numbers = [policy.callBudget, policy.maxRepairs, policy.minReviews, policy.repairRound, policy.timeoutMs, policy.concurrency];
  if (numbers.some(n => n !== undefined && (!Number.isSafeInteger(n) || n < 0)) ||
      policy.concurrency === 0 || policy.timeoutMs === 0 || (policy.timeoutMs ?? 0) > 2_147_483_647) return null;
  return {
    calls: Math.min(40, Math.max(0, Math.floor(policy.callBudget ?? 12))),
    repairs: Math.min(3, Math.max(0, Math.floor(policy.maxRepairs ?? 1))),
    minimum: Math.max(2, Math.ceil(policy.minReviews ?? 2)),
  };
}
