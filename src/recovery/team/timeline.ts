import type { DatabaseSync } from 'node:sqlite';
import type { Attempt } from './types.js';

export interface TimelineQuery {
  projectId: string; teamRunId?: string; taskId?: string; before?: number; limit?: number;
}

export function createTimeline(db: DatabaseSync) {
  db.exec(`CREATE TABLE IF NOT EXISTS team_recovery_events (
    id INTEGER PRIMARY KEY, project_id TEXT NOT NULL, team_run_id TEXT, task_id TEXT,
    attempt_id INTEGER NOT NULL, at TEXT NOT NULL, reason TEXT NOT NULL, snapshot TEXT NOT NULL
  ); CREATE INDEX IF NOT EXISTS team_recovery_project ON team_recovery_events(project_id,id)`);

  function append(attempt: Attempt, at: string, reason: string) {
    db.prepare(`INSERT INTO team_recovery_events(project_id,team_run_id,task_id,attempt_id,at,reason,snapshot)
      VALUES(?,?,?,?,?,?,?)`).run(attempt.projectId, attempt.teamRunId ?? null, attempt.taskId ?? null,
        attempt.id, at, reason, JSON.stringify(attempt));
  }

  function list({ projectId, teamRunId, taskId, before, limit = 30 }: TimelineQuery) {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100 || (before !== undefined && (!Number.isSafeInteger(before) || before < 1)))
      throw new Error('分页参数无效');
    const rows = db.prepare(`SELECT id,at,reason,snapshot FROM team_recovery_events WHERE project_id=?
      AND (? IS NULL OR team_run_id=?) AND (? IS NULL OR task_id=?) AND id<? ORDER BY id DESC LIMIT ?`)
      .all(projectId, teamRunId ?? null, teamRunId ?? null, taskId ?? null, taskId ?? null, before ?? Number.MAX_SAFE_INTEGER, limit);
    return rows.map(row => ({ id: Number(row.id), at: String(row.at), reason: String(row.reason), attempt: JSON.parse(String(row.snapshot)) as Attempt }));
  }
  return { append, list };
}
