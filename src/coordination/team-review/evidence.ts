import { createHash } from 'node:crypto';
import type { FrozenEvidence } from './types.js';

export function computeEvidenceFingerprint({ diffText, changedFiles }: Pick<FrozenEvidence, 'diffText' | 'changedFiles'>): string {
  return createHash('sha256').update(JSON.stringify([diffText, [...new Set(changedFiles.map(path => path.replaceAll('\\', '/')))].sort()])).digest('hex');
}

export function computeContextFingerprint(evidence: FrozenEvidence): string {
  const { projectId, taskId, authorIdentity, testResults } = evidence;
  const checks = testResults.map(t => [t.command, t.exitCode, t.passed, t.summary]);
  return createHash('sha256').update(JSON.stringify([computeEvidenceFingerprint(evidence), projectId, taskId,
    checks, authorIdentity.employeeId, authorIdentity.model, authorIdentity.runtime])).digest('hex');
}

export function isEvidenceFresh(evidence: FrozenEvidence, currentFingerprint: string): boolean {
  return evidence.deliveryFingerprint === currentFingerprint && computeEvidenceFingerprint(evidence) === currentFingerprint;
}

export function assertFreshForRepair(previous: FrozenEvidence, next: FrozenEvidence) {
  if (previous.taskId !== next.taskId || previous.projectId !== next.projectId ||
      !isEvidenceFresh(previous, previous.deliveryFingerprint) || !isEvidenceFresh(next, next.deliveryFingerprint)) {
    return { changed: false, reason: 'invalid_evidence' } as const;
  }
  return previous.deliveryFingerprint === next.deliveryFingerprint
    ? { changed: false, reason: 'unchanged' } as const : { changed: true } as const;
}
