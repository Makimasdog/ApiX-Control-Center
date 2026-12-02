/**
 * Runtime Interactions - 原生员工「提问 / 审批」的持久化与答复通道
 *
 * 所属层级：员工适配层（src/agents/）
 * 核心功能：
 *   1. 把 codex-app-server / claude-agent-sdk 在回合中途抛出的交互（问题、命令/文件审批）落库，
 *      使其能跨服务重启保留、汇总到主对话，并支持 API 与自动答复两条回答路径
 *   2. 回答前校验：归属 Run、过期时间、权限版本、答案与问题逐项对应
 *   3. 区分「已确认 / 已排队 / 未知」三种投递状态：原生侧没确认就不能声称已送达
 * 依赖关系：
 *   - 被 runtime-controller.ts 创建并托管，由 control-plane.mjs 间接调用 [→ 见 src/agents/runtime-controller.ts]
 */
import {digest,redact} from '../assistant/tool-governance.js';
import type {Store} from '../coordination/contracts.js';
import {runtimeError,type RunHandle} from './runtime-contract.js';

import {ensureModuleSchema} from '../infrastructure/schema.js';

// state 单向推进：pending → answered | denied | expired | invalidated，任何状态都不回到 pending
// answer_delivery：unknown（答案已落库但投递未确认）→ queued（CLI 追加消息待回显）| accepted（原生已确认）| cancelled（运行结束前未送达）
type InteractionRow={id:string;run_id:string;kind:string;payload_json:string;permission_version:string;state:string;answer_delivery:string;expires_at:string;answer_source:string|null};
// CLI 后端没有原生交互通道：答案只能作为一条追加消息排进 stdin，回显前都算「已排队」
export type QueueCliReply=(runId:string,questionId:string,answer:string,source:'user'|'apix')=>void;

export function createRuntimeInteractions({db,row,rows,now}:Store,guard:(runId:string)=>string,handle:(id:string)=>RunHandle|undefined,stop:(id:string)=>void=id=>handle(id)?.interrupt(),reviewing=new Set<string>(),queueCliReply?:QueueCliReply){
  ensureModuleSchema(db, "agents-runtime-interactions");
  if(!rows<{name:string}>('PRAGMA table_info(agent_runtime_interactions)').some(c=>c.name==='answer_source'))db.exec('ALTER TABLE agent_runtime_interactions ADD COLUMN answer_source TEXT');
  // 启动即收口：上一次进程留下的 pending 交互已没有人能回答，统一标记失效而不是等用户点进去才发现
  // 已有答案的（answer_request_id 非空）投递状态降为 unknown——重启时无法确认原生侧是否收到
  db.prepare("UPDATE agent_runtime_interactions SET state='invalidated',answer_delivery=CASE WHEN answer_request_id IS NULL THEN answer_delivery ELSE 'unknown' END WHERE state='pending'").run();
  // CLI 的 queued 依赖内存里的 stdin 管道，进程已不在，排队中的答复永远等不到回显
  db.prepare("UPDATE agent_runtime_interactions SET answer_delivery='unknown' WHERE answer_delivery='queued' AND json_extract(payload_json,'$.answerFormat')='cli'").run();
  function open(runId:string,payload:Record<string,any>){
    // guard 失败直接抛：权限/配置已变时不应再产生新的可答复交互
    const version=guard(runId),run=row<{started_at:string}>('SELECT started_at FROM runs WHERE id=?',runId)!;
    // 双重上限：交互自身 15 分钟，且不越过本 Run 的最长存活时间（APIX_AGENT_MAX_RUN_MS，默认 30 分钟）
    const expires=new Date(Math.min(Date.parse(now())+900000,Date.parse(run.started_at)+Number(process.env.APIX_AGENT_MAX_RUN_MS??1800000))).toISOString();
    const request=redact(payload.request,false);
    // INSERT OR IGNORE：同一 interactionId 重复上报不报错；changes===0 返回 null，调用方据此跳过重复处理
    const created=db.prepare("INSERT OR IGNORE INTO agent_runtime_interactions(id,run_id,kind,payload_json,permission_version,state,expires_at) VALUES (?,?,?,?,?,'pending',?)").run(payload.interactionId,runId,payload.kind,JSON.stringify(request),version,expires);
    return created.changes?{id:String(payload.interactionId),request,permissionVersion:version,expiresAt:expires}:null;
  }
  function invalidate(id:string){db.prepare("UPDATE agent_runtime_interactions SET state='invalidated' WHERE run_id=? AND state='pending'").run(id);}
  // 运行终止时收口 CLI 排队答复：它们已无法送达，不能停留在 queued 假装还在路上
  function closeCliReplies(runId:string){
    db.prepare("UPDATE agent_runtime_interactions SET answer_delivery='cancelled' WHERE run_id=? AND answer_delivery='queued' AND json_extract(payload_json,'$.answerFormat')='cli'").run(runId);
  }
  const view=(r:InteractionRow)=>({id:r.id,runId:r.run_id,kind:r.kind,request:JSON.parse(r.payload_json),permissionVersion:r.permission_version,state:r.state,answerDelivery:r.answer_delivery,expiresAt:r.expires_at,answerSource:r.answer_source,reviewing:r.state==='pending'&&reviewing.has(r.id)});
  function list(runId:string){return rows<InteractionRow>('SELECT * FROM agent_runtime_interactions WHERE run_id=? ORDER BY rowid',runId).map(view);}
  function forCoordination(projectId:string,sessionId:string){
    // 只把「当前仍在跑、未请求停止、未过期」且未被自动答复占用（reviewing）的交互暴露给主对话；
    // 过滤在内存里做是因为 reviewing 是进程内状态，SQL 层看不到
    return rows<InteractionRow & {employee:string}>(`
      SELECT i.id,i.run_id,i.kind,i.payload_json,i.permission_version,i.state,i.answer_delivery,i.expires_at,i.answer_source,
             COALESCE(e.name,r.runtime) AS employee
      FROM coordination_sessions s
      JOIN tasks t ON t.plan_id=s.plan_id AND t.project_id=s.project_id
      JOIN runs r ON r.task_id=t.id
      JOIN agent_runtime_interactions i ON i.run_id=r.id
      LEFT JOIN employees e ON e.id=t.employee_id
      WHERE s.id=? AND s.project_id=? AND s.archived_at IS NULL AND s.deleted_at IS NULL
        AND r.status IN ('starting','running') AND r.stop_requested_at IS NULL
        AND i.state='pending' AND i.expires_at>?
      ORDER BY i.rowid`,sessionId,projectId,now()).filter(r=>!reviewing.has(r.id)).map(r=>({...view(r),employee:r.employee}));
  }
  async function answer(runId:string,id:string,input:Record<string,any>,source:'user'|'apix'='user'){
    const saved=row<any>('SELECT * FROM agent_runtime_interactions WHERE id=? AND run_id=?',id,runId);if(!saved)throw runtimeError('INTERACTION_EXPIRED','此交互不属于当前 Run');
    if(!/^[a-zA-Z0-9:_-]{8,100}$/.test(input.requestId??''))throw runtimeError('INVALID_ARGUMENTS','回答请求 ID 无效',400);
    const value=input.answer,hash=digest(value);
    // 幂等：幂等键与答案哈希都一致则重放旧结果；任一不同说明同一问题被不同答案抢答，必须报冲突
    if(saved.answer_request_id){if(saved.answer_request_id!==input.requestId||saved.answer_hash!==hash)throw runtimeError('IDEMPOTENCY_CONFLICT','问题已有其他答案');return {state:saved.state,delivery:saved.answer_delivery};}
    if(saved.state!=='pending'||saved.expires_at<=now())throw runtimeError('INTERACTION_EXPIRED','此交互已失效');
    // 用户答复时若发现权限已变，顺手让整个 Run 的 pending 交互失效，避免用户对着过期问题继续点；
    // apix 自动答复不做此副作用，交给 runtime-controller 的 guard 失败处理
    let version:string;try{version=guard(runId);}catch(error){if(source==='user')invalidate(runId);throw error;}
    if(input.expectedPermissionVersion!==saved.permission_version||version!==saved.permission_version){if(source==='user')invalidate(runId);throw runtimeError('PERMISSION_CHANGED','执行权限或需求已变化，请重新检查任务');}
    if(!value||typeof value!=='object'||Array.isArray(value))throw runtimeError('INVALID_ARGUMENTS','回答格式无效',400);
    let textReply:string|undefined;
    // 审批只收 decision 一个字段，防止夹带其他指令
    if(saved.kind==='approval'){if(!['approve','deny'].includes(value.decision)||Object.keys(value).some(k=>k!=='decision'))throw runtimeError('INVALID_ARGUMENTS','仅允许批准或拒绝本次操作',400);}
    else{
      // 问答必须与原始问题逐项对齐：不允许多余键、缺项键或超出长度的自由文本；
      // 答案结构随 answerFormat 不同（claude/cli 为字符串，codex 为 {answers:string[]}），此处按存储的格式校验
      const spec=JSON.parse(saved.payload_json),answers=value.answers;
      const allowed=(spec.questions??[]).map((q:any)=>String(q.id??q.question));
      if(Object.keys(value).some(k=>k!=='answers')||!answers||typeof answers!=='object'||Array.isArray(answers)||Object.keys(answers).some(k=>!allowed.includes(k))||allowed.some((k:string)=>!Object.hasOwn(answers,k))||Object.values(answers).some(v=>spec.answerFormat==='claude'||spec.answerFormat==='cli'?typeof v!=='string'||v.length>4000||spec.answerFormat==='cli'&&!v.trim():!v||typeof v!=='object'||Object.keys(v).length!==1||!Array.isArray((v as any).answers)||(v as any).answers.length>30||(v as any).answers.some((x:any)=>typeof x!=='string'||x.length>4000))||JSON.stringify(answers).length>16000)throw runtimeError('INVALID_ARGUMENTS','问题答案须与当前问题逐项对应',400);
      if(spec.answerFormat==='cli')textReply=answers.text;
    }
    // CLI 路径：排队与记账必须同一事务，避免「消息已写入 stdin 但库里没有记录」或反之
    if(textReply!==undefined&&queueCliReply){
      db.exec('SAVEPOINT cli_question_reply');
      try{
        queueCliReply(runId,id,textReply,source);
        db.prepare("UPDATE agent_runtime_interactions SET state='answered',answer_request_id=?,answer_hash=?,answer_delivery='queued',answered_at=?,answer_source=? WHERE id=?").run(input.requestId,hash,now(),source,id);
        db.exec('RELEASE cli_question_reply');
      }catch(error){db.exec('ROLLBACK TO cli_question_reply; RELEASE cli_question_reply');throw error;}
      return {state:'answered',delivery:'queued'};
    }
    // 原生路径：先落库为 unknown 再投递；投递抛错时不回滚记录——答案已经写进去了，
    // 只能如实报告「未确认」，让用户核对而不是重发
    const active=handle(runId);if(!active?.answer)throw runtimeError('RUN_NOT_ACTIVE','运行不再接收回答');
    db.prepare("UPDATE agent_runtime_interactions SET state=?,answer_request_id=?,answer_hash=?,answer_delivery='unknown',answered_at=?,answer_source=? WHERE id=? AND state='pending'").run(value.decision==='deny'?'denied':'answered',input.requestId,hash,now(),source,id);
    try{await active.answer(id,value);db.prepare("UPDATE agent_runtime_interactions SET answer_delivery='accepted' WHERE id=?").run(id);}catch{throw runtimeError('DELIVERY_UNKNOWN','答案已保存，但原生接收未确认；不要重复发送');}
    return {state:value.decision==='deny'?'denied':'answered',delivery:'accepted'};
  }
  // 定时巡检到期交互：先整体过期再停止 Run——已有交互过期说明员工在等人，不应继续空转
  function tick(){for(const entry of rows<{run_id:string}>("SELECT DISTINCT run_id FROM agent_runtime_interactions WHERE state='pending' AND expires_at<=?",now())){db.prepare("UPDATE agent_runtime_interactions SET state='expired' WHERE run_id=? AND state='pending'").run(entry.run_id);stop(entry.run_id);}}
  // CLI 回显确认：只有 queued 才能转 accepted，重复调用返回 false 让调用方跳过重复记录
  function cliReplyReceived(runId:string,id:string){
    return db.prepare("UPDATE agent_runtime_interactions SET answer_delivery='accepted' WHERE id=? AND run_id=? AND answer_delivery='queued' AND json_extract(payload_json,'$.answerFormat')='cli'").run(id,runId).changes>0;
  }
  // 只要还有一条 CLI 答复没被回显，Run 就不能算回到正常执行阶段
  function unfinishedCliQuestion(runId:string){
    return !!row("SELECT id FROM agent_runtime_interactions WHERE run_id=? AND json_extract(payload_json,'$.answerFormat')='cli' AND answer_delivery<>'accepted'",runId);
  }
  return {open,invalidate,list,forCoordination,answer,tick,cliReplyReceived,closeCliReplies,unfinishedCliQuestion,pending:(id:string)=>!!row("SELECT id FROM agent_runtime_interactions WHERE run_id=? AND state='pending' AND expires_at>?",id,now())};
}
