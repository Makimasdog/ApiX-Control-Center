export interface IncidentEvidence {
  projectId: string; taskId?: string; runId?: string; teamRunId?: string; stepId?: string;
  errorText?: string; exitCode?: number | null; runStatus?: string; lastProgressAt?: string; now?: string;
  repeatedActionSignature?: string; repeatedActionCount?: number; failedTestCommands?: string[]; testFailure?: boolean;
  budgetUsedRatio?: number; stopPaused?: boolean; costUnknown?: boolean;
}
export interface TeamIncident {
  category: 'rate_limit' | 'quota_exceeded' | 'model_error' | 'stalled' | 'tool_loop' | 'test_failure' | 'budget_pressure' | 'cancelled_or_stopped' | 'unknown';
  retryable: boolean; severity: 'low' | 'medium' | 'high'; summary: string; evidence: string[]; scopeHint?: string[];
}
export interface RecoveryCounters {
  retriesUsed: number; recoveriesUsed: number; relaysUsed: number; narrowUsed: number;
  consecutiveSameFault: number; originalRunSettled?: boolean; costUnknown?: boolean;
}
export interface RecoveryPolicy {
  maxRecoveries: number; maxRetriesPerIncident: number; maxNarrow: number; maxRelays: number;
  baseDelayMs: number; maxDelayMs: number; stallThresholdMs: number; budgetHardLimit: boolean;
  budgetRemainingRatio: number; allowRelay: boolean;
}
export type RecoveryDecision =
  | { kind: 'retry'; delayMs: number; reason: string }
  | { kind: 'narrow'; scope: string[]; reason: string }
  | { kind: 'relay'; reason: string }
  | { kind: 'manual'; reason: string }
  | { kind: 'stop'; reason: string };

export interface RecoveryScope {
  projectId: string; teamRunId?: string; taskId?: string; scopeRevision: number;
  originalRunSettled: boolean; retryAfterMs?: number;
}
export interface Assessment {
  incident: TeamIncident; counters: RecoveryCounters; policy: RecoveryPolicy; decision: RecoveryDecision;
}
export interface Attempt extends Assessment {
  id: number; projectId: string; teamRunId?: string; taskId?: string; runId?: string; stepId?: string;
  scopeRevision: number; stopRevision: number; scheduledAt: string;
  status: 'planned' | 'executed' | 'cancelled' | 'expired';
}
