import {randomBytes} from 'node:crypto';
import {digest, redact} from '../../assistant/tool-governance.js';
import type {Store} from '../../coordination/contracts.js';
import type {createRuntimeInteractions} from '../../agents/runtime-interactions.js';
import {realpathSync, statSync} from 'node:fs';
import {isAbsolute, relative, resolve} from 'node:path';
import type {RemoteConfig, RemoteMessage} from './remote-adapter.js';

type Task = {id:string; project_id:string; status:string; runtime:string; updated_at:string; workspace_path:string|null};
type Run = {id:string; status:string; stop_requested_at:string|null};
type Ticket = {taskId:string; runId:string; expires:number; version:string} & (
  {operation:'暂停'|'追加'} | {operation:'interaction'; interaction:string; permission:string; fingerprint:string; kind:string}
);
export interface MobileRuntime {
  interactions: Pick<ReturnType<typeof createRuntimeInteractions>, 'list'|'answer'>;
  authorize(task:Task):void;
  stop(run:string):void;
  send(run:string,input:{requestId:string;content:string;mode:'queue'}):Promise<{delivery:string}>;
  files(id:string):Promise<string[]|undefined>;
}
const labels:Record<string,string> = {queued:'排队中',running:'执行中',completed:'完成待验收',accepted:'已验收',
  failed:'失败',blocked:'阻塞',stopping:'停止中',cancelled:'已取消',awaiting_approval:'待审批',needs_revision:'待修订'};
const stale = '操作码无效、已使用或目标已变化。发送「任务」重新查看。';
const identifier = (s:string) => /^[a-zA-Z0-9_-]{1,100}$/.test(s) && redact(s,false)===s ? s : '本机查看';
const title = (t:Task) => [identifier(t.id),['codex','claude','pi','gemini','opencode','kimi'].includes(t.runtime)?t.runtime:'其他运行时',
  Object.hasOwn(labels,t.status)?labels[t.status]:'待核对'].join(' · ');

type Item = ReturnType<MobileRuntime['interactions']['list']>[number];
function mobilePreview(item:Item, task:Task):string|null {
  const req=item.request;
  if (item.kind==='approval') {
    // SDK 的 summary 可能是完整工具输入。只还原单一 Read 目标，不转发原文或命令。
    if (task.runtime!=='claude' || req?.operation!=='Read' || typeof req.summary!=='string' || !task.workspace_path) return null;
    let args;
    try { args=JSON.parse(req.summary); } catch { return null; }
    const file=args?.file_path;
    if (typeof file!=='string' || req.summary!==JSON.stringify({file_path:file}) || /(?:^|[\\/])\.{1,2}(?:[\\/]|$)/.test(file)) return null;
    const target=resolve(task.workspace_path,file);
    if (target!==file) return null;
    const path=relative(task.workspace_path,target).replaceAll('\\','/');
    if (isAbsolute(path) || path.length>240 || !/^(?:[a-zA-Z0-9_-]+\/)*[a-zA-Z0-9_-]+(?:\.[a-zA-Z0-9_-]+)*\.(?:ts|js|mjs|css|html|md|py|rs|go|java)$/.test(path) ||
        /secret|password|credential|token|private|api[_-]?key/i.test(path) || redact(path,false)!==path) return null;
    try {
      if (relative(realpathSync(task.workspace_path),realpathSync(target)).replaceAll('\\','/')!==path || !statSync(target).isFile()) return null;
    } catch { return null; }
    return '仅本次读取工作区文件 '+path;
  }
  if (item.kind!=='question' || !Array.isArray(req?.questions) || !req.questions.length) return null;
  const parts:string[]=[];
  for (const q of req.questions) {
    if (!q || !Array.isArray(q.options??[])) return null;
    const fields=[q.question,...(q.options??[]).map((o:{label:string})=>o?.label)];
    if (!fields.every(s=>typeof s==='string' && /^[\p{L}\p{N} ，。？！、,.?!（）()-]{1,240}$/u.test(s) &&
      !/secret|password|credential|token|bearer|api[ -]?key|密码|密钥|口令|凭据|验证码|sk-/i.test(s) && redact(s,false)===s)) return null;
    parts.push(fields.join(' / '));
  }
  return parts.join(' ｜ ');
}

export function createMobileTasks({db,row,rows,now}:Store, config:RemoteConfig, runtime:MobileRuntime, route:string) {
  const started = now(), project = config.projectId;
  const tickets = new Map<string,Ticket>();
  const task = (id:string) => row<Task>('SELECT * FROM tasks WHERE project_id=? AND id=?',project,id);
  const latest = (id:string) => row<Run>('SELECT id,status,stop_requested_at FROM runs WHERE task_id=? ORDER BY rowid DESC LIMIT 1',id);
  const pending = (run:string) => runtime.interactions.list(run).filter(i=>i.state==='pending' && !i.reviewing && i.expiresAt>now());
  const clock = () => Date.parse(now());

  function issue(ticket:Ticket) {
    const code = randomBytes(6).toString('hex');
    tickets.set(code,ticket);
    return code;
  }

  async function detail(t:Task) {
    const lines = [title(t)];
    if (/^\d{4}-\d\d-\d\dT[\d:.]+Z$/.test(t.updated_at)) lines.push('更新于 '+t.updated_at);
    if (t.status !== 'running') {
      const files = t.workspace_path ? await runtime.files(t.id) : undefined;
      lines.push(files ? `变更 ${files.length} 个文件，路径请在本机查看` : '暂无可核对的文件变更记录');
      return lines.join('\n');
    }
    const run = latest(t.id);
    if (!run || run.status !== 'running' || run.stop_requested_at) return lines.join('\n');
    const items = pending(run.id);
    lines.push(`Run ${identifier(run.id)} · ${items.length} 项待处理，结束后可查文件变更`);
    if (config.mobileTasks !== 'control') return lines.join('\n');
    try { runtime.authorize(t); } catch { return lines.concat('当前授权不允许操作').join('\n'); }
    for (const [key,value] of tickets) if (value.taskId===t.id || value.expires<=clock()) tickets.delete(key);
    const base = {taskId:t.id,runId:run.id,expires:clock()+300000,version:t.updated_at};
    lines.push('操作码 5 分钟内单次有效，重新查询后换码。',
      `暂停 ${issue({...base,operation:'暂停'})}（停止本次运行）`,
      `追加 ${issue({...base,operation:'追加'})} 要求（支持排队的运行时）`);
    for (const i of items) {
      const approval = i.kind==='approval';
      const preview = mobilePreview(i,t);
      if (!preview) {
        if (!lines.includes('部分交互仅限本机处理。')) lines.push('部分交互仅限本机处理。');
        continue;
      }
      if (preview.length>1800 || lines.join('\n').length+preview.length>3450) {
        lines.push('其余内容请在本机查看处理。'); break;
      }
      const key = issue({...base,operation:'interaction',kind:i.kind,fingerprint:digest([t.workspace_path,i.request]),interaction:i.id,permission:i.permissionVersion,expires:Math.min(base.expires,Date.parse(i.expiresAt))});
      lines.push(`〔${approval?'审批':'提问'}内容〕${preview}`,approval ? `批准 ${key} 或 拒绝 ${key}` : `回答 ${key} 答案（多题按行）`);
    }
    return lines.join('\n');
  }

  async function handle(message:RemoteMessage) {
    const part = message.parts[0];
    const text = part?.kind==='text' ? part.text.trim() : '';
    if (text==='任务' || text==='/tasks') {
      const recent = rows<Task>(`SELECT id,runtime,status FROM tasks WHERE project_id=?
        ORDER BY (status='running') DESC,updated_at DESC LIMIT 12`,project);
      return [`项目 ${identifier(project)} · 发送「详情 任务ID」`,...recent.map(title),...(!recent.length?['暂无任务']:[])].join('\n');
    }
    const query = /^详情\s+(\S+)$/.exec(text);
    if (query) { const t=task(query[1]!); return t ? detail(t) : '未找到任务'; }
    const action = /^(批准|拒绝|回答|暂停|追加) +([a-f0-9]{12})(?: +([\s\S]+))?$/.exec(text);
    if (!action || config.mobileTasks!=='control') return '发送「任务」查看进度和可用操作。';
    const [,verb,key,body] = action;
    const ticket = tickets.get(key!);
    if (!ticket || ticket.expires<=clock() || (ticket.operation!=='interaction' && ticket.operation!==verb) || Boolean(body)!==(verb==='回答'||verb==='追加')) return stale;
    const t = task(ticket.taskId), run = t && latest(t.id);
    if (!t || t.status!=='running' || t.updated_at!==ticket.version || !run || run.id!==ticket.runId || run.status!=='running' || run.stop_requested_at) return stale;
    tickets.delete(key!);
    runtime.authorize(t);
    const requestId = 'mobile:'+key;
    let result;
    if (ticket.operation==='interaction') {
      const item = pending(run.id).find(i=>i.id===ticket.interaction && i.permissionVersion===ticket.permission);
      if (!item || item.kind!==ticket.kind || !mobilePreview(item,t) || digest([t.workspace_path,item.request])!==ticket.fingerprint || (item.kind==='approval' ? !['批准','拒绝'].includes(verb!) : verb!=='回答')) return stale;
      const values = body?.split(/\r?\n/);
      if (values && (values.length!==item.request.questions.length || values.some(v=>!v.trim()))) return '请重新查询，逐题各答一行。';
      const answer = values ? {answers:Object.fromEntries(item.request.questions.map((q:{id?:string;question:string},n:number)=>
        [q.id??q.question,item.request.answerFormat==='codex'?{answers:[values[n]]}:values[n]]))} : {decision:verb==='批准'?'approve':'deny'};
      result = await runtime.interactions.answer(run.id,item.id,{requestId,answer,expectedPermissionVersion:ticket.permission});
    } else if (verb==='暂停') {
      runtime.stop(run.id);
      return `已请求停止 Run ${identifier(run.id)}，请查询确认。`;
    } else if (verb==='追加') result = await runtime.send(run.id,{requestId,content:body!,mode:'queue'});
    else return stale;
    return `${verb} · Run ${identifier(run.id)} · `+(result.delivery==='accepted'?'已接收':result.delivery==='queued'?'已排队':'接收未确认，请核对');
  }

  function completed() {
    return rows<Task & {run_id:string}>(`SELECT t.id,t.runtime,t.status,r.id run_id FROM tasks t JOIN runs r ON r.task_id=t.id
      WHERE t.project_id=? AND r.status='completed' AND r.ended_at>=?
      AND NOT EXISTS (SELECT 1 FROM assistant_channel_deliveries WHERE route_key=? AND message_id='done:'||r.id)
      ORDER BY r.ended_at LIMIT 10`,project,started,route).map(t=>({channel:config.channel,accountId:config.accountId,
        senderId:config.peerId,conversationId:config.conversationId,id:'done:'+t.run_id,parts:[],
        text:`项目 ${identifier(project)} · Run ${identifier(t.run_id)} 已完成\n${title(t)}\n详情 ${identifier(t.id)}`}));
  }
  // 先持久化占位再操作。重启丢弃所有操作码，未知投递结果不重试。
  function claim(id:string) {
    return db.prepare('INSERT OR IGNORE INTO assistant_channel_deliveries VALUES (?,?,?,?)').run(route,id,'sending',now()).changes;
  }
  return {handle,completed,claim};
}
