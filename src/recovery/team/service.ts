import type { DatabaseSync } from 'node:sqlite';
import { createAttemptLedger } from './attempts.js';
import { assess } from './policy.js';
import type { Attempt, IncidentEvidence, RecoveryPolicy, RecoveryScope } from './types.js';

export interface RecoveryDeps {
  db: DatabaseSync;
  state: () => { paused: boolean | number; revision: number };
  now?: () => string;
}

export function createTeamRecoveryService({ db, state, now = () => new Date().toISOString() }: RecoveryDeps) {
  const ledger = createAttemptLedger(db);

  function evaluate(scope: RecoveryScope, evidence: IncidentEvidence, policy: Partial<RecoveryPolicy> = {}): Attempt {
    if (scope.projectId !== evidence.projectId || (evidence.taskId && evidence.taskId !== scope.taskId) ||
        (evidence.teamRunId && evidence.teamRunId !== scope.teamRunId)) throw new Error('异常与恢复范围不匹配');
    return ledger.transaction(() => {
      if (!ledger.acceptRevision(scope)) throw new Error('恢复版本已过期');
      const brake = state();
      const at = new Date(evidence.now ?? now()).toISOString();
      ledger.markStaleBefore(scope, brake.revision, at);
      const pending = ledger.pending(scope);
      const assessment = assess({ ...evidence, now: at, stopPaused: !!brake.paused || evidence.stopPaused },
        policy, ledger.history(scope), scope.originalRunSettled, scope.retryAfterMs);
      const { decision, incident } = assessment;
      const terminal = decision.kind === 'manual' || decision.kind === 'stop';
      if (pending) {
        if (!terminal && pending.runId === evidence.runId && pending.stepId === evidence.stepId &&
            pending.incident.category === incident.category && pending.decision.kind === decision.kind &&
            (decision.kind !== 'retry' || (pending.decision.kind === 'retry' && pending.decision.delayMs >= decision.delayMs))) return pending;
        ledger.cancelPending(scope, at, '新评估取代原计划');
      }
      const scheduledAt = new Date(Date.parse(at) + (decision.kind === 'retry' ? decision.delayMs : 0)).toISOString();
      return ledger.record(scope, {
        ...assessment, projectId: scope.projectId, teamRunId: scope.teamRunId, taskId: scope.taskId,
        runId: evidence.runId, stepId: evidence.stepId, scopeRevision: scope.scopeRevision,
        stopRevision: brake.revision, scheduledAt, status: terminal ? 'cancelled' : 'planned',
      }, at);
    });
  }

  function claimDue(now: string, scope: RecoveryScope): Attempt | null {
    if (db.isTransaction) throw new Error('claimDue 必须在外层事务之外调用');
    return ledger.transaction(() => {
      if (!ledger.acceptRevision(scope)) return null;
      const at = new Date(now).toISOString();
      const brake = state();
      ledger.markStaleBefore(scope, brake.revision, at);
      if (brake.paused || scope.originalRunSettled !== true) {
        ledger.cancelPending(scope, at, brake.paused ? '急停撤销待执行计划' : '原运行未确认退出，撤销待执行计划');
        return null;
      }
      return ledger.claim(scope, brake.revision, at);
    });
  }

  function cancelScope(scope: RecoveryScope, reason = '暂停或人工介入，撤销待执行计划') {
    return ledger.transaction(() => {
      if (!ledger.acceptRevision(scope)) return null;
      return ledger.cancelPending(scope, now(), reason);
    });
  }
  return { evaluate, claimDue, cancelScope, timeline: ledger.timeline };
}
