import {createHash} from 'node:crypto';
import type {Store} from '../coordination/contracts.js';
import {reviewLimits, type Delivery} from './assistant-delivery.js';
import {ToolError} from './tool-governance.js';

type Session = {id:string; project_id:string};
type FrozenFile = {path:string; sha256:string; content?:string};

function versions(store:Store, session:Session, id?:string) {
  return store.rows<{body:string}>(`SELECT body FROM assistant_events WHERE session_id=? AND kind='delivery_record'
    AND json_extract(body,'$.sessionId')=? AND json_extract(body,'$.projectId')=?
    AND (? IS NULL OR json_extract(body,'$.id')=?) ORDER BY id DESC`,
    session.id,session.id,session.project_id,id??null,id??null).map(row=>JSON.parse(row.body) as Delivery);
}

export function taskVersions(store:Store, session:Session) {
  return versions(store,session).filter(d=>d.netChanges.length).map(d=>({
    id:`task-${d.id}`, taskId:d.taskId, description:d.description, version:d.version, createdAt:d.createdAt,
    files:d.netChanges.map(change=>({path:change.path,kind:change.kind,
      executors:change.executors?.length ? change.executors as string[] : ['归属不明'],
      attributed:change.source==='agent_file_operations'})),
  }));
}

const hash=(text:string)=>createHash('sha256').update(text).digest('hex');
function frozen(store:Store, d:Delivery, ref:string|null) {
  const saved=store.row<{body:string;sha256:string;created_at:string}>(
    'SELECT body,sha256,created_at FROM assistant_outputs WHERE id=? AND session_id=?',ref,d.sessionId);
  if(!saved || hash(saved.body)!==saved.sha256 || Date.parse(saved.created_at)<Date.parse(store.now())-reviewLimits.days*86400000)
    throw new ToolError('SNAPSHOT_UNAVAILABLE','交付快照缺失、过期或校验失败，请查看时间线','correct_input',{},409);
  const record=JSON.parse(saved.body);
  if(record.kind!=='review_snapshot_v1'||record.taskId!==d.taskId) throw new ToolError('TASK_SCOPE','交付快照不属于该任务','correct_input',{},409);
  return new Map<string,FrozenFile>(record.snapshot.files.map((f:FrozenFile)=>[f.path,f]));
}

export function taskSelection(store:Store, session:Session, id:string, input:Record<string,unknown>) {
  const d=versions(store,session,id.slice(5))[0];
  if(!d || input.projectId!==session.project_id) throw new ToolError('TASK_SCOPE','交付不属于当前项目或会话','correct_input',{},403);
  const paths=input.paths;
  if(!Array.isArray(paths)||!paths.length||paths.length>30||new Set(paths).size!==paths.length||input.forcePaths||input.compareTo||input.file)
    throw new ToolError('INVALID_SELECTION','请选择 1 至 30 个文件，任务恢复不允许强制覆盖','correct_input',{},400);
  const before=frozen(store,d,d.baselineRef),after=frozen(store,d,d.finalRef);
  const files=paths.map((path:unknown)=>{
    const change=d.netChanges.find(c=>c.path===path);
    if(typeof path!=='string'||change?.source!=='agent_file_operations')
      throw new ToolError('UNKNOWN_CHANGE','文件不在任务内或归属不明，已保护','correct_input',{},409);
    const a=before.get(path),b=after.get(path);
    if((a?.sha256??null)!==change.beforeSha256||(b?.sha256??null)!==change.afterSha256||
       (a && (a.content===undefined||hash(a.content)!==a.sha256)))
      throw new ToolError('INCOMPLETE_CHANGE','文件版本不一致或缺少原文，不能恢复','correct_input',{},409);
    return {path,content:a?.content,original:a?.sha256??null,delivered:b?.sha256??null};
  });
  return {id,label:`${d.description} · v${d.version} → 任务开始前`,taskId:d.taskId,files};
}
