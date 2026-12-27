/**
 * 代码修改能力 (Coding) — 文件读写、代码生成与修改，包含意图记录和冲突检测
 *
 * 所属层级：助手层 - 代码编辑
 * 核心功能：
 *   1. execute — 统一分发文件工具调用（get_diff/edit_file/write_file/只读工具）
 *   2. diff — 分页查询会话内的文件编辑历史，对比当前工作区哈希
 *   3. assertClear — 检查项目是否有未核对的文件操作副作用
 *   4. recover — 恢复未完成的文件操作（核对实际文件状态）
 *   5. preview / undo — 会话级撤销：列出本会话改过的文件并还原到本轮之前的版本
 * 依赖关系：
 *   - 被 [→ 见 src/assistant/assistant-loop.ts] 的工具执行流程调用
 *   - 调用 [→ 见 src/assistant/assistant-tools.ts] 的 fileTool/projectPath
 *   - 调用 [→ 见 src/assistant/coding-files.ts] 的 prepareEdit/commitEdit 等底层操作
 *   - 调用 [→ 见 src/projects/project-io.ts] 的 projectIo 隔离执行
 */
import {PreflightError} from '../recovery/fault-policy.js';
import {existsSync,lstatSync,mkdirSync,readFileSync,renameSync,unlinkSync,writeFileSync} from 'node:fs';
import {dirname,join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {type Store} from '../coordination/contracts.js';
import {fileTool,projectPath} from './assistant-tools.js';
import {prepareEdit,commitEdit,sourceBuffer,fileSha,codingLimits,type PreparedEdit} from './coding-files.js';
import {CommandSafetyError} from './assistant-commands.js';
import {projectIo} from '../projects/project-io.js';

/** 会话接口子集——编码模块只需 id 和 project_id */
interface Session {id:string;project_id:string;bot_id?:string|null}
/** 会话级撤销的资源上限：一次最多还原 50 个文件、32 MiB 原文 */
const undoLimits={files:50,bytes:32*1024*1024};
/** 本会话内一个文件的改动轨迹：最早的原始哈希 + 最近一次写入后的哈希 */
interface FileChange {path:string;beforeSha256:string|null;afterSha256:string|null;edits:number}
/**
 * 撤销预览中的单个文件
 * status：clean=仍是本会话最后写成的样子，可还原；already=已经回到本轮之前的版本；conflict=改动后又被修改
 */
export interface UndoFile {path:string;beforeSha256:string|null;afterSha256:string|null;currentSha256:string|null;edits:number;status:'clean'|'already'|'conflict';snapshotAvailable:boolean|undefined}
export interface UndoPreview {scope:'session_file_tools_only';excludes:string;files:UndoFile[];undoable:boolean;restorable:number;truncated:boolean}
/**
 * createAssistantCoding - 创建编码能力模块，封装文件编辑的意图记录、冲突检测和恢复
 * @param store - 数据库存储接口
 * @param rootFor - 根据项目 ID 获取项目根目录的函数
 * @returns 包含 execute/diff/assertClear/recover 方法的对象
 * 设计意图：每次文件编辑前先记录意图（file_edit_intent），编辑后记录结果（file_edit_result），
 * 形成完整的审计链。如果编辑失败，项目会被标记为 blocked，必须手动核对后恢复。
 */
export function createAssistantCoding(store:Store,rootFor:(project:string)=>string,snapshotDir?:string){
 const {db,rows,now}=store,blocked=new Set<string>();
 const event=(s:Session,kind:string,body:unknown)=>db.prepare("INSERT INTO assistant_events(session_id,role,kind,body,created_at) VALUES (?,'system',?,?,?)").run(s.id,kind,JSON.stringify(body),now());
 /**
  * 原始内容快照——撤销的唯一依据
  *
  * 只保存每个文件在会话内第一次被改之前的版本（按 SHA256 内容寻址），
  * 因此目录大小受“本会话动过的文件数 × 单文件上限”约束，不会随编辑次数增长。
  * snapshotDir 未注入时（例如单独构造本模块）撤销不可用，绝不伪造还原能力。
  */
 function snapshotFile(s:Session,sha:string){return snapshotDir?join(snapshotDir,s.id,sha):null;}
 function saveSnapshot(s:Session,sha:string,data:Buffer){
  const file=snapshotFile(s,sha);if(!file)return false;
  if(existsSync(file))return true;
  mkdirSync(dirname(file),{recursive:true});
  try{writeFileSync(file,data,{mode:0o600,flag:'wx'});}catch(error){if((error as NodeJS.ErrnoException).code!=='EEXIST')throw error;}
  return true;
 }
 function readSnapshot(s:Session,sha:string){const file=snapshotFile(s,sha);if(!file||!existsSync(file))return null;const data=readFileSync(file);return fileSha(data)===sha?data:null;}
 /** 本会话文件工具的改动轨迹：按出现顺序合并每个文件的最早 before 与最近 after（含撤销自身的记录）。 */
 function changesOf(s:Session){
  const changes=new Map<string,FileChange>();
  for(const saved of rows<{body:string}>("SELECT body FROM assistant_events WHERE session_id=? AND kind='file_edit_result' ORDER BY id",s.id)){
   const record=JSON.parse(saved.body) as {path?:unknown;beforeSha256?:unknown;afterSha256?:unknown};if(typeof record.path!=='string')continue;
   const current=changes.get(record.path);
   if(current){current.afterSha256=typeof record.afterSha256==='string'?record.afterSha256:null;current.edits++;}
   else changes.set(record.path,{path:record.path,beforeSha256:typeof record.beforeSha256==='string'?record.beforeSha256:null,afterSha256:typeof record.afterSha256==='string'?record.afterSha256:null,edits:1});
  }
  return [...changes.values()];
 }
 /**
  * preview - 撤销预览：列出本会话改过的文件、当前是否还能安全还原
  * @returns 每个文件的原始哈希、当前哈希与 state；只统计文件工具，不含命令与用户改动
  */
 async function preview(s:Session):Promise<UndoPreview>{
  const all=changesOf(s),head=all.slice(0,undoLimits.files),root=rootFor(s.project_id);
  const hashes:(string|null)[]=await projectIo('codingHashes',[root,head.map(c=>c.path)]);
  if(rootFor(s.project_id)!==root)throw new Error('检查期间项目路径已变化');
  const files:UndoFile[]=head.map((change,index)=>{const currentSha256=hashes[index]??null;return {...change,currentSha256,status:currentSha256!==change.afterSha256?'conflict':currentSha256===change.beforeSha256?'already':'clean',snapshotAvailable:change.beforeSha256?!!readSnapshot(s,change.beforeSha256):undefined};});
  const restorable=files.filter(file=>file.status==='clean'&&(!file.beforeSha256||file.snapshotAvailable));
  return {scope:'session_file_tools_only',excludes:'pre_existing_changes_and_command_edits',files,undoable:restorable.length>0,restorable:restorable.length,truncated:all.length>head.length};
 }
 /** restoreBytes - 原子还原：先核对当前内容仍是本会话写入的版本，再写临时文件并重命名 */
 function restoreBytes(path:string,data:Buffer,expected:string){
  if(!lstatSync(path).isFile())throw new Error('目标不是普通文件');
  if(fileSha(sourceBuffer(path))!==expected)throw new Error('文件在还原前发生变化');
  const temp=path+'.apix-undo-'+randomUUID();
  try{writeFileSync(temp,data,{flag:'wx'});if(fileSha(sourceBuffer(path))!==expected)throw new Error('文件在还原前发生变化');renameSync(temp,path);}finally{if(existsSync(temp))unlinkSync(temp);}
 }
 /**
  * undo - 把本会话改过的文件还原成本轮之前的版本
  *
  * 只还原“仍是本会话最后写成的样子”的文件；被用户或命令改过的文件跳过并说明原因。
  * 本次会话新建的文件直接删除。每次还原都写一条 file_edit_result（tool=undo），
  * 因此 get_diff 与后续预览读到的是还原后的真实状态。
  */
 async function undo(s:Session,input:Record<string,unknown>){
  if(input.confirm!==true)throw new Error('撤销需要明确确认');
  const view=await preview(s),root=rootFor(s.project_id),restored:string[]=[],skipped:{path:string;reason:string}[]=[];let bytes=0;
  for(const file of view.files){
   if(file.status==='already')continue;
   if(file.status!=='clean'){skipped.push({path:file.path,reason:'文件在本会话改动后又被修改，未自动覆盖'});continue;}
   if(file.beforeSha256&&!file.snapshotAvailable){skipped.push({path:file.path,reason:'缺少原始内容快照，无法还原'});continue;}
   try{
    const path=projectPath(root,file.path,true);
    if(file.beforeSha256){
     const data=readSnapshot(s,file.beforeSha256);if(!data)throw new Error('原始快照读取失败');
     if(bytes+data.length>undoLimits.bytes)throw new Error('还原内容超过一次性上限');
     bytes+=data.length;restoreBytes(path,data,file.afterSha256!);
    }else{
     if(!existsSync(path))continue;
     unlinkSync(path);
    }
    event(s,'file_edit_result',{path:file.path,beforeSha256:file.afterSha256,afterSha256:file.beforeSha256,diff:'',diffTruncated:false,added:0,removed:0,recordedAt:now(),scope:'this_operation',tool:'undo',restored:true});
    restored.push(file.path);
   }catch(error){skipped.push({path:file.path,reason:error instanceof Error?error.message:String(error)});}
  }
  if(!restored.length&&!skipped.length)throw new Error('本会话没有可撤销的文件改动');
  return {restored,skipped,preview:view};
 }
 /**
  * pending - 查询项目中未完成的文件操作（有意图但无结果）
  * @param s - 当前会话
  * @param own - 是否只查询当前会话的操作（false 则查询整个项目）
  * @returns 未完成的操作列表
  */
 function pending(s:Session,own=false){const events=rows<{session_id:string;kind:string;body:string;id:number}>("SELECT e.* FROM assistant_events e JOIN assistant_sessions s ON s.id=e.session_id WHERE s.project_id=? AND e.kind IN ('file_edit_intent','file_edit_result','resumed') ORDER BY e.id",s.project_id),map=new Map<string,{sessionId:string;id:number;body:Record<string,unknown>;done:boolean}>(),resumed=new Map<string,number>();for(const e of events){const body=JSON.parse(e.body);if(e.kind==='resumed')resumed.set(e.session_id,e.id);else if(e.kind==='file_edit_intent')map.set(body.operationId,{sessionId:e.session_id,id:e.id,body,done:false});else if(map.has(body.operationId))map.get(body.operationId)!.done=true;}return [...map.values()].filter(e=>!e.done&&(!own||e.sessionId===s.id)&&(resumed.get(e.sessionId)??0)<=e.id);}
 /** assertClear - 检查项目是否有未核对的文件操作副作用，有则抛出错误 */
 function assertClear(s:Session,own=false){if(blocked.has(s.project_id)||pending(s,own).length)throw new Error('本项目文件操作的副作用尚未核对，请检查后恢复');}
 /** recover - 恢复未完成的文件操作，核对实际文件状态后解除 blocked 标记 */
 async function recover(s:Session){const root=rootFor(s.project_id);await projectIo('codingRecovery',[root,pending(s,true).map(op=>op.body.path)]);if(rootFor(s.project_id)!==root)throw new Error('检查期间项目路径已变化');event(s,'file_recovery_checked',{});blocked.delete(s.project_id);}
 /**
  * diff - 分页查询会话内的文件编辑历史
  * @param s - 当前会话
  * @param args - 包含 beforeEventId（分页游标）和 path（可选过滤）
  * @returns 包含文件列表、编辑记录、当前哈希对比的对象
  */
 async function diff(s:Session,args:Record<string,unknown>){
  const page=rows<{id:number;body:string}>("SELECT id,body FROM assistant_events WHERE session_id=? AND kind='file_edit_result' AND id<? ORDER BY id DESC LIMIT 101",s.id,Number(args.beforeEventId??Number.MAX_SAFE_INTEGER));const records=page.slice(0,100).reverse().map(e=>JSON.parse(e.body)).filter(e=>args.path===undefined||e.path===args.path);
  const paths=[...new Set<string>(records.map(e=>e.path))],root=rootFor(s.project_id),hashes:(string|null)[]=await projectIo('codingHashes',[root,paths]);if(rootFor(s.project_id)!==root)throw new Error('检查期间项目路径已变化');
  return {scope:'session_file_tools_only',excludes:'pre_existing_changes_and_command_edits',files:paths.map((path,index)=>{const edits=records.filter(e=>e.path===path),last=edits.at(-1)!,currentSha256=hashes[index]??null;return {path,beforeSha256:edits[0].beforeSha256,afterSha256:last.afterSha256,currentSha256,workspaceChangedSinceEdit:currentSha256!==last.afterSha256,edits};}),bounded:true,limit:100,historyComplete:page.length<=100,nextBeforeEventId:page.length>100?page[99]!.id:null};
 }
 /**
  * execute - 统一分发文件工具调用
  * @param s - 当前会话
  * @param tool - 工具名称（get_diff/edit_file/write_file/其他只读工具）
  * @param args - 工具参数
  * @param signal - 中断信号
  * @returns 工具执行结果
  * 设计意图：写操作（edit_file/write_file）必须先记录意图再执行，失败则标记项目为 blocked
  */
 function execute(s:Session,tool:string,args:Record<string,unknown>,signal:AbortSignal){
  if(signal.aborted)throw new Error('执行已停止');if(tool==='get_diff')return diff(s,args);
  const root=rootFor(s.project_id);if(!['edit_file','write_file'].includes(tool))return projectIo('readProjectTool',[root,tool,args]).then(result=>{if(signal.aborted||rootFor(s.project_id)!==root)throw new Error('文件检查期间执行已停止或项目路径变化');return result;});
  assertClear(s);let path:string,prepared:PreparedEdit|undefined,before:Buffer|null=null;
  try{path=projectPath(root,args.path,true);
  // All conflicts are determined before recording an intent or touching the file.
  if(tool==='edit_file'){prepared=prepareEdit(path,args);before=prepared.before;}
  else{
    if(typeof args.content!=='string'||args.content.includes('\0')||args.content.length>20000)throw new Error('写入内容无效或过大');
    if(existsSync(path))before=sourceBuffer(path,20000);
    // write_file 覆盖已有文件时的冲突检查：传了 expectedSha256 就必须对得上。
    // 此前只有 edit_file 有这道检查，write_file 会直接覆盖用户改动。
    const expected=args.expectedSha256;
    if(expected!==undefined){
      const actual=before?fileSha(before):null;
      if(actual===null)throw new Error('写入冲突：预期的文件不存在，无法校验 SHA256');
      if(expected!==actual)throw new Error('写入冲突：文件版本变化，请重新读取');
    }
  }
  }catch(error){throw new PreflightError(error);}
  const operationId=randomUUID(),beforeSha256=before?fileSha(before):null,afterSha256=prepared?.afterSha256??fileSha(String(args.content));
  // 撤销回到的是“本轮之前”，所以只保存每个文件在会话内的第一版原文；后续编辑不覆盖它。
  if(before&&beforeSha256&&!rows("SELECT 1 FROM assistant_events WHERE session_id=? AND kind='file_edit_result' AND json_extract(body,'$.path')=? LIMIT 1",s.id,String(args.path)).length)saveSnapshot(s,beforeSha256,before);
  event(s,'file_edit_intent',{operationId,path:args.path,beforeSha256,plannedAfterSha256:afterSha256,tool});
  try{
   if(signal.aborted)throw new Error('执行已停止');let actual;
   if(prepared)actual=commitEdit(path,prepared);else{fileTool(root,tool,args);const text=String(args.content),diff=`-${(before?.toString('utf8')??'').replaceAll('\n','\n-')}\n+${text.replaceAll('\n','\n+')}`;actual={beforeSha256,afterSha256:fileSha(sourceBuffer(path,80000)),diff:diff.slice(0,codingLimits.diffCharacters),diffTruncated:diff.length>codingLimits.diffCharacters,added:text.split('\n').length,removed:before?before.toString('utf8').split('\n').length:0};}
   const result={operationId,path:args.path,...actual,recordedAt:now(),scope:'this_operation'};event(s,'file_edit_result',{...result,executor:s.bot_id??'主助手'});return result;
  }catch{blocked.add(s.project_id);throw new CommandSafetyError('文件写入或变更证据未确认，请核对实际文件后恢复；不会自动重放',operationId,'file_operation');}
 }
 return {execute,diff,assertClear,recover,preview,undo};
}
