import type {DatabaseSync} from 'node:sqlite';
import type {Action,TeamEvent,TeamSnapshot} from './contracts.js';
import {actionable} from './state-machine.js';
export function conflict(message:string):never {throw Object.assign(new Error(message),{statusCode:409});}
export function createTeamRepository(db:DatabaseSync){
 db.exec(`CREATE TABLE IF NOT EXISTS team_runs(id TEXT PRIMARY KEY,project_id TEXT,phase TEXT,revision INTEGER,body TEXT);
 CREATE TABLE IF NOT EXISTS team_steps(run_id TEXT,step_id TEXT,task_id TEXT UNIQUE,revision INTEGER,employee_id TEXT,kind TEXT);
 CREATE TABLE IF NOT EXISTS team_actions(run_id TEXT,revision INTEGER,stop_revision INTEGER,due_at INTEGER,status TEXT,body TEXT);
 CREATE UNIQUE INDEX IF NOT EXISTS team_pending ON team_actions(run_id) WHERE status IN ('planned','claimed');
 CREATE TABLE IF NOT EXISTS team_events(run_id TEXT,body TEXT);
 CREATE TABLE IF NOT EXISTS team_reviews(run_id TEXT,task_id TEXT,fingerprint TEXT,body TEXT);`);
 function get(id:string):TeamSnapshot {
  const row=db.prepare('SELECT body FROM team_runs WHERE id=?').get(id);
  if(!row)throw Object.assign(new Error('团队运行不存在'),{statusCode:404});
  return JSON.parse(String(row.body));
 }
 function list(project?:string):TeamSnapshot[]{
  const rows=project?db.prepare('SELECT body FROM team_runs WHERE project_id=? ORDER BY rowid DESC').all(project):db.prepare("SELECT body FROM team_runs WHERE phase IN ('running','repairing','recovering','reviewing')").all();
  return rows.map(row=>JSON.parse(String(row.body)));
 }
 function save(run:TeamSnapshot,type:string,note='',action?:Action,review?:{taskId:string;fingerprint:string;summary:unknown}){
  db.exec('SAVEPOINT team_save');
  try{
   run.updatedAt=Date.now();
   if(type==='confirm'){
    const changed=db.prepare("UPDATE team_runs SET phase=?,revision=?,body=? WHERE id=? AND revision=? AND phase='awaiting_confirmation'").run(run.phase,run.revision,JSON.stringify(run),run.id,run.revision-1);
    if(!changed.changes)conflict('确认已失效或已使用');
   }else db.prepare('INSERT INTO team_runs VALUES(?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET phase=excluded.phase,revision=excluded.revision,body=excluded.body').run(run.id,run.projectId,run.phase,run.revision,JSON.stringify(run));
   db.prepare('INSERT INTO team_events VALUES(?,?)').run(run.id,JSON.stringify({type,note,phase:run.phase,at:run.updatedAt}));
   if(['paused','stopped','awaiting_decision','awaiting_confirmation'].includes(run.phase))db.prepare("UPDATE team_actions SET status='cancelled' WHERE run_id=? AND status IN ('planned','claimed')").run(run.id);
   if(action)db.prepare("INSERT INTO team_actions VALUES(?,?,?,?,'planned',?)").run(run.id,run.revision,run.stopRevision,action.dueAt,JSON.stringify(action));
   if(review)db.prepare('INSERT INTO team_reviews VALUES(?,?,?,?)').run(run.id,review.taskId,review.fingerprint,JSON.stringify(review.summary));
   db.exec('RELEASE team_save');
  }catch(error){db.exec('ROLLBACK TO team_save;RELEASE team_save');throw error;}
 }
 function pending(id:string){const row=db.prepare("SELECT body,status FROM team_actions WHERE run_id=? AND status IN ('planned','claimed')").get(id);return row&&{action:JSON.parse(String(row.body)) as Action,status:row.status};}
 function claim(run:TeamSnapshot,a:Action){
  if(!actionable(a,run.revision,run.stopRevision,Date.now()))return false;
  return !!db.prepare(`UPDATE team_actions SET status='claimed' WHERE run_id=? AND status='planned' AND revision=? AND stop_revision=? AND due_at<=? AND body=? AND EXISTS(SELECT 1 FROM team_runs WHERE id=? AND revision=? AND phase=?)`).run(run.id,run.revision,run.stopRevision,Date.now(),JSON.stringify(a),run.id,run.revision,run.phase).changes;
 }
 // Called from taskService's creation transaction, before approval or queue admission.
 function bind(run:TeamSnapshot,a:Action,id:string){
  if(!db.prepare("UPDATE team_actions SET status='done' WHERE run_id=? AND status='claimed' AND revision=?").run(run.id,run.revision).changes)conflict('派工已取消');
  db.prepare('INSERT INTO team_steps VALUES(?,?,?,?,?,?)').run(run.id,a.stepId,id,run.revision,a.employeeId,a.kind);
  save(run,a.kind,a.stepId+' → '+a.employeeId);
 }
 function events(id:string):TeamEvent[]{return db.prepare('SELECT body FROM team_events WHERE run_id=? ORDER BY rowid').all(id).map(r=>JSON.parse(String(r.body)));}
 return {db,get,list,save,claim,pending,bind,events};
}
export type Repository=ReturnType<typeof createTeamRepository>;
