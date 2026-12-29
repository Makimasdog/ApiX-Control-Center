import type { DatabaseSync } from 'node:sqlite';
import type { Assessment, Attempt, RecoveryScope } from './types.js';
import { createTimeline } from './timeline.js';

function key(scope: RecoveryScope) {
  if (!scope.projectId || !(scope.taskId || scope.teamRunId) || !Number.isSafeInteger(scope.scopeRevision) || scope.scopeRevision < 0)
    throw new Error('恢复范围或版本无效');
  return JSON.stringify([scope.projectId, scope.teamRunId, scope.taskId]);
}

export function createAttemptLedger(db: DatabaseSync) {
  const timeline = createTimeline(db);
  db.exec(`CREATE TABLE IF NOT EXISTS team_recovery_attempts (
    id INTEGER PRIMARY KEY, scope TEXT NOT NULL, scope_revision INTEGER NOT NULL, stop_revision INTEGER NOT NULL,
    status TEXT NOT NULL, scheduled_at TEXT NOT NULL, payload TEXT NOT NULL
  ); CREATE INDEX IF NOT EXISTS team_recovery_scope ON team_recovery_attempts(scope,status,id);
  CREATE UNIQUE INDEX IF NOT EXISTS team_recovery_pending ON team_recovery_attempts(scope) WHERE status='planned';
  CREATE TABLE IF NOT EXISTS team_recovery_scopes(scope TEXT PRIMARY KEY, max_revision INTEGER NOT NULL);
  INSERT INTO team_recovery_scopes(scope,max_revision)
    SELECT scope, MAX(scope_revision) FROM team_recovery_attempts GROUP BY scope
    ON CONFLICT(scope) DO UPDATE SET max_revision=MAX(team_recovery_scopes.max_revision, excluded.max_revision)`);

  function transaction<T>(work: () => T): T {
    const nested = db.isTransaction;
    db.exec(nested ? 'SAVEPOINT team_recovery' : 'BEGIN IMMEDIATE');
    try {
      const result = work();
      db.exec(nested ? 'RELEASE team_recovery' : 'COMMIT');
      return result;
    } catch (error) {
      db.exec(nested ? 'ROLLBACK TO team_recovery; RELEASE team_recovery' : 'ROLLBACK');
      throw error;
    }
  }

  // 空范围的暂停也必须留下版本，避免迟到的评估重新生成计划。
  function acceptRevision(scope: RecoveryScope) {
    const result = db.prepare(`INSERT INTO team_recovery_scopes(scope,max_revision) VALUES(?,?)
      ON CONFLICT(scope) DO UPDATE SET max_revision=excluded.max_revision
      WHERE excluded.max_revision >= team_recovery_scopes.max_revision`).run(key(scope), scope.scopeRevision);
    return result.changes === 1;
  }

  function history(scope: RecoveryScope): Assessment[] {
    return db.prepare(`SELECT payload FROM team_recovery_attempts WHERE scope=? AND status='executed'
      ORDER BY id DESC LIMIT 10`).all(key(scope)).map(row => JSON.parse(String(row.payload)));
  }

  function pending(scope: RecoveryScope): Attempt | null {
    const row = db.prepare("SELECT id,payload FROM team_recovery_attempts WHERE scope=? AND status='planned'").get(key(scope));
    return row ? { ...JSON.parse(String(row.payload)), id: Number(row.id), status: 'planned' } : null;
  }

  function record(scope: RecoveryScope, data: Omit<Attempt, 'id'>, at: string): Attempt {
    const { status, ...payload } = data;
    const row = db.prepare(`INSERT INTO team_recovery_attempts(scope,scope_revision,stop_revision,status,scheduled_at,payload)
      VALUES(?,?,?,?,?,?)`).run(key(scope), data.scopeRevision, data.stopRevision, status, data.scheduledAt, JSON.stringify(payload));
    const attempt = { ...data, id: Number(row.lastInsertRowid) };
    timeline.append(attempt, at, data.decision.reason);
    return attempt;
  }

  function transition(row: Record<string, unknown> | undefined, status: Attempt['status'], at: string, reason: string): Attempt | null {
    if (!row) return null;
    const attempt = { ...JSON.parse(String(row.payload)), id: Number(row.id), status };
    timeline.append(attempt, at, reason);
    return attempt;
  }

  function claim(scope: RecoveryScope, stopRevision: number, at: string) {
    const row = db.prepare(`UPDATE team_recovery_attempts SET status='executed' WHERE scope=? AND scope_revision=?
      AND stop_revision=? AND status='planned' AND scheduled_at<=? RETURNING id,payload`)
      .get(key(scope), scope.scopeRevision, stopRevision, at);
    return transition(row, 'executed', at, '已由编排层领取，待执行');
  }

  function cancelPending(scope: RecoveryScope, at: string, reason: string) {
    const row = db.prepare(`UPDATE team_recovery_attempts SET status='cancelled' WHERE scope=? AND scope_revision<=?
      AND status='planned' RETURNING id,payload`).get(key(scope), scope.scopeRevision);
    return transition(row, 'cancelled', at, reason);
  }

  function markStaleBefore(scope: RecoveryScope, stopRevision: number, at: string) {
    const row = db.prepare(`UPDATE team_recovery_attempts SET status='cancelled' WHERE scope=? AND status='planned'
      AND (scope_revision<? OR stop_revision<?) RETURNING id,payload`).get(key(scope), scope.scopeRevision, stopRevision);
    return transition(row, 'cancelled', at, '版本已变化，旧计划作废');
  }
  return { transaction, acceptRevision, history, pending, record, claim, cancelPending, markStaleBefore, timeline: timeline.list };
}
