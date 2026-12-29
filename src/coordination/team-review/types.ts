export type FindingSeverity = 'P0' | 'P1' | 'P2' | 'P3';
export interface Finding {
  severity: FindingSeverity;
  path: string;
  line?: number;
  evidence: string;
  recommendation: string;
  reviewerId?: string;
  category?: string;
  action?: 'keep' | 'remove';
}
export interface FrozenEvidence {
  taskId: string;
  projectId: string;
  deliveryFingerprint: string;
  diffText: string;
  changedFiles: string[];
  testResults: Array<{ command: string; exitCode: number; summary: string; passed: boolean }>;
  authorIdentity: { employeeId: string; runtime?: string; model?: string };
  capturedAt: string;
}
export interface Reviewer {
  id: string;
  label: string;
  lens: string;
  employeeId?: string;
  model?: string;
}
export interface ReviewPolicy {
  reviewers: Reviewer[];
  currentEvidenceFingerprint: string;
  currentContextFingerprint?: string;
  maxRepairs?: number;
  repairRound?: number;
  callBudget?: number;
  minReviews?: number;
  concurrency?: number;
  timeoutMs?: number;
  allowUnknownIndependence?: boolean;
  allowMinorFindingsOnPass?: boolean;
}
export interface ReviewReport {
  reviewerId: string;
  lens: string;
  model?: string;
  verdict: 'approve' | 'changes_requested' | 'inconclusive';
  findings: Finding[];
  summary: string;
  evidenceFingerprint: string;
  independence: 'distinct' | 'same_model' | 'unknown';
  contextFingerprint?: string;
  rawValid: boolean;
  rawExcerpt?: string;
}
export type ReviewDecision = { kind: 'pass' } | { kind: 'repair'; findings: Finding[] } |
  { kind: 'arbitrate'; findings: Finding[]; reason?: string };
export interface ReviewDeps {
  runReviewer(request: { reviewer: Reviewer; prompt: string; tools: readonly []; evidenceFingerprint: string }, signal: AbortSignal): Promise<string>;
}
