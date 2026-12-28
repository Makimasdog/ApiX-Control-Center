export function createGlobalStop({db,row,rows,now}, {stopRun,chat,assistant,recordTask,pump}) {
  db.exec(`CREATE TABLE IF NOT EXISTS execution_brake(id INTEGER PRIMARY KEY,paused INTEGER NOT NULL,revision INTEGER NOT NULL);
    INSERT OR IGNORE INTO execution_brake VALUES(1,0,0);
    CREATE TABLE IF NOT EXISTS execution_stop_items(kind TEXT,id TEXT,PRIMARY KEY(kind,id))`);
  const state = () => row('SELECT paused,revision FROM execution_brake WHERE id=1');
  const paused = () => !!state().paused;
  function assertOpen() {
    if (paused()) throw new Error('全局紧急停止中，请由所有者恢复调度后重新确认');
  }
  function status() {
    const result = {...state(), sessionsStopped:0, cancelled:0, requested:0, exited:0, unknown:0};
    for (const item of rows(`SELECT i.kind,r.status,COALESCE(r.stop_evidence,r.status_source) evidence FROM execution_stop_items i LEFT JOIN runs r ON r.id=i.id WHERE i.kind='run'
      UNION ALL SELECT i.kind,t.status,t.stop_evidence FROM execution_stop_items i LEFT JOIN external_chat_turns t ON t.id=i.id WHERE i.kind='chat'
      UNION ALL SELECT kind,NULL,NULL FROM execution_stop_items WHERE kind='queue'`)) {
      if (item.kind==='queue' || item.evidence==='preparation-cancelled' && item.status==='cancelled') result.cancelled++;
      else if (item.status==='stopping') result.requested++;
      else if (['completed','failed','cancelled'].includes(item.status) && ['root_exited','quiescent','process-exit'].includes(item.evidence)) result.exited++;
      else result.unknown++;
    }
    for (const session of rows("SELECT s.id,s.status FROM execution_stop_items i LEFT JOIN assistant_sessions s ON s.id=i.id AND s.archived_at IS NULL AND s.deleted_at IS NULL WHERE i.kind='assistant'")) {
      if (!session.id) result.unknown++;
      else if (assistant().isBusy(session.id)) result.requested++;
      else if (session.status==='stopped') result.sessionsStopped++;
      else result.unknown++;
    }
    return result;
  }
  function stop() {
    if (!paused()) db.exec('DELETE FROM execution_stop_items');
    db.exec('UPDATE execution_brake SET paused=1,revision=revision+1 WHERE id=1');
    const track = db.prepare('INSERT OR IGNORE INTO execution_stop_items VALUES(?,?)');
    for (const {id} of rows("SELECT id FROM tasks WHERE status='queued'")) {
      db.exec('SAVEPOINT cancel_waiting');
      try {
        db.prepare("UPDATE tasks SET status='cancelled',queue_reason=NULL,updated_at=? WHERE id=?").run(now(),id);
        db.prepare("UPDATE approvals SET status='revoked',resolved_at=? WHERE task_id=? AND status IN ('approved','pending')").run(now(),id);
        db.prepare('DELETE FROM apix_grants WHERE task_id=?').run(id);
        recordTask(id,'task.status_changed',{status:'cancelled',reason:'全局紧急停止'});
        track.run('queue',id);
        db.exec('RELEASE cancel_waiting');
      } catch { db.exec('ROLLBACK TO cancel_waiting; RELEASE cancel_waiting'); track.run('run',id); }
    }
    for (const {id} of rows("SELECT id FROM runs WHERE status IN ('starting','running','stopping','unknown')")) {
      track.run('run',id);
      try { stopRun(id); } catch { /* 没有服务持有的句柄时保留未知，绝不按 PID 猜测。 */ }
    }
    for (const turn of rows("SELECT id,project_id,status FROM external_chat_turns WHERE status IN ('queued','running','stopping','unknown')")) {
      try {
        const outcome = chat().stopTurn(turn.project_id,turn.id);
        track.run(outcome.status==='cancelled'?'queue':'chat',turn.id);
      } catch { track.run('chat',turn.id); }
    }
    for (const {id} of rows("SELECT id FROM assistant_sessions WHERE status='running'")) {
      track.run('assistant',id);
      void assistant().stop(id).catch(()=>{
        db.prepare("UPDATE execution_stop_items SET kind='run' WHERE kind='assistant' AND id=?").run(id);
      });
    }
    return status();
  }
  function resume(revision) {
    if (!db.prepare('UPDATE execution_brake SET paused=0,revision=revision+1 WHERE id=1 AND paused=1 AND revision=?').run(revision).changes) throw new Error('急停状态已变化，请刷新后再恢复');
    pump();
    return status();
  }
  return {paused,assertOpen,state,status,stop,resume};
}
