import { setTimeout as delay } from 'node:timers/promises';
import type { Store, Policy } from '../coordination/contracts.js';
import { ToolError, errorInfo, type createToolGovernance } from './tool-governance.js';
import type { createToolProgress } from './tool-progress.js';
import type { createToolRegistry } from './tool-registry.js';
import type { createKnowledgeBase } from './knowledge-base.js';
import { hostResultSucceeded } from './assistant-result.js';

type Args = Record<string, unknown>;
type Session = { project_id: string; status: string };
interface ExecutionHost<S extends Session> {
  store: Pick<Store, 'db' | 'row' | 'rows'> & { policy(projectId: string): Policy };
  governance: ReturnType<typeof createToolGovernance>;
  progress: ReturnType<typeof createToolProgress>;
  knowledge?: Pick<ReturnType<typeof createKnowledgeBase>, 'assertSession'>;
  get(id: string): S;
  assertToolMode?(session:S,tool:string,args:Args):void;
  registry(session: S): ReturnType<typeof createToolRegistry>;
  timeBudget(id: string): ReturnType<typeof setTimeout>;
  signal(id: string): AbortSignal | undefined;
  event(id: string, role: string, kind: string, body: unknown): void;
  update(id: string, status: string): void;
  dispatch(id: string, tool: string, args: Args, approved: boolean): Promise<boolean>;
}

// 普通调用与审批后继续执行共用预算、权限检查、进度和审计。返回 false 时主循环暂停。
export function createToolExecution<S extends Session>(host: ExecutionHost<S>) {
  const { store, governance, progress, get, event } = host;
  const { db, row, rows } = store;
  // 缓存安全前提：assistant_events.id 单调递增且事件不会被删除（归档/删除只改 assistant_sessions 行），
  // 因此已有结果不会在 upto 之后被改写，只需扫描新增区间。
  const changedFilesBySession=new Map<string,{upto:number;files:Record<string,string>}>();
  /** 增量计算本会话的工具改动文件，只扫描 watermark 之后的新事件；返回浅拷贝避免调用方改到缓存。 */
  function changedFilesOf(id:string){
    const cached=changedFilesBySession.get(id)??{upto:0,files:{}};
    const watermark=row<{id:number}>('SELECT MAX(id) AS id FROM assistant_events WHERE session_id=?',id)?.id??0;
    if(watermark<=cached.upto)return {...cached.files};
    const files={...cached.files};
    for(const saved of rows<{body:string}>("SELECT body FROM assistant_events WHERE session_id=? AND id>? AND id<=? AND kind='tool_result' AND json_extract(body,'$.result.afterSha256') IS NOT NULL ORDER BY id",id,cached.upto,watermark)){const r=JSON.parse(saved.body);if(r.ok!==false&&!r.reused&&r.result.path&&r.result.beforeSha256!==r.result.afterSha256)files[r.result.path]=r.result.afterSha256;}
    changedFilesBySession.delete(id);changedFilesBySession.set(id,{upto:watermark,files});
    const oldest=changedFilesBySession.keys().next().value;if(changedFilesBySession.size>64&&oldest!==undefined)changedFilesBySession.delete(oldest);
    return {...files};
  }

  return async function execute(id: string, tool: string, args: Args, approved = false) {
    const session = get(id);
    const project = session.project_id;
    const access = governance.get(project);
    const files = changedFilesOf(id);
    const scope = JSON.stringify([access.version, store.policy(project).version, Object.entries(files).sort()]);
    const signature = progress.signature(tool, args, scope);
    const before = row<{id: number}>('SELECT MAX(id) AS id FROM assistant_events WHERE session_id=?', id)?.id ?? 0;
    const deadline = host.timeBudget(id);
    try {
      const permit = progress.check(id, project, tool, args, scope);
      if (permit.delay) await delay(permit.delay, undefined, { signal: host.signal(id) });
      if (get(id).status !== 'running') return false;
      host.knowledge?.assertSession(id, project);
      host.assertToolMode?.(session,tool,args);
      const registry = host.registry(session);
      const definition = registry.get(tool);
      if (!definition) throw new ToolError('TOOL_NOT_FOUND', '工具未注册');
      registry.validate(tool, args);
      governance.check(project, 'apix', definition, args);
      governance.audit(project, 'apix', tool, args, 'authorized');
      const continued = await host.dispatch(id, tool, args, approved);
      // 一次调用可能只发出审批请求，不能把上次的工具结果计入本次调用。
      const saved = row<{body: string}>("SELECT body FROM assistant_events WHERE session_id=? AND kind='tool_result' AND id>? ORDER BY id DESC LIMIT 1", id, before);
      if (saved) {
        const body = JSON.parse(saved.body);
        const failed = body.ok === false || !hostResultSucceeded(body.result);
        const code = failed ? body.fault?.code ?? body.fault?.category ?? 'EXECUTION_FAILED' : undefined;
        progress.observe(id, signature, body, code);
        governance.audit(project, 'apix', tool, args, code ? 'failed' : 'completed', code);
      } else {
        governance.audit(project, 'apix', tool, args, 'waiting_approval');
      }
      return continued;
    } catch (error) {
      if (!(error instanceof ToolError)) {
        governance.audit(project, 'apix', tool, args, 'execution_interrupted', 'EXECUTION_FAILED');
        throw error;
      }
      const info = errorInfo(error);
      event(id, 'tool', 'tool_result', { tool, ok: false, error: error.message, fault: info });
      progress.observe(id, signature, info, error.code, ['TOOL_PATH_BLOCKED', 'TOOL_LOOP_STOPPED', 'TOOL_BUDGET_EXCEEDED'].includes(error.code));
      governance.audit(project, 'apix', tool, args, 'rejected', error.code);
      if (error.code==='TOOL_FORBIDDEN' && (error.details as {workMode?:string})?.workMode) {
        event(id,'assistant','answer',{content:error.message});
        host.update(id,'attention');
        return false;
      }
      if (!['TOOL_LOOP_STOPPED', 'TOOL_BUDGET_EXCEEDED', 'KNOWLEDGE_SCOPE_CHANGED'].includes(error.code)) return true;
      const kind = error.code === 'KNOWLEDGE_SCOPE_CHANGED' ? 'knowledge_scope_changed' : 'tool_loop_stopped';
      event(id, 'system', kind, { content: error.message, reason: error.code });
      db.prepare('UPDATE assistant_sessions SET pending=NULL WHERE id=?').run(id);
      host.update(id, 'attention');
      return false;
    } finally {
      clearTimeout(deadline);
    }
  };
}
