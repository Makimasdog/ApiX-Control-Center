import type {Store} from '../coordination/contracts.js';

type Activity = {
  kind:'task'|'run'|'ended'|'approval'|'api'|'settlement'; id:string; at:string; label:string; status:string;
  taskId:string|null; sessionId:string|null; source:string|null;
  input:number|null; output:number|null; cached:number|null; actual:number|null; currency:string|null;
};

// 运行只按启动时间计量。结束、审批和任务行仅用于追溯，不能再带出用量。
const timeline = `WITH costs AS (
  SELECT id, actual, currency, created_at FROM scheduling_reservations
  WHERE project_id=? AND state='settled' AND actual IS NOT NULL
), unlinked AS (
  SELECT * FROM costs c WHERE NOT EXISTS (
    SELECT 1 FROM runs r JOIN project_tasks t ON t.id=r.task_id WHERE r.id=c.id
  )
), project_tasks AS (
  SELECT t.id,t.created_at,t.status,COALESCE(e.name || ' · ','') || t.runtime label
  FROM tasks t LEFT JOIN employees e ON e.id=t.employee_id AND e.deleted_at IS NULL WHERE t.project_id=?
), events(kind,id,at,label,status,taskId,sessionId,source,input,output,cached,actual,currency) AS (
  SELECT 'task',id,created_at,label,status,id,NULL,NULL,NULL,NULL,NULL,NULL,NULL FROM project_tasks
  UNION ALL
  SELECT 'approval',a.id,a.created_at,t.label,a.status,t.id,NULL,NULL,NULL,NULL,NULL,NULL,NULL
  FROM project_tasks t JOIN approvals a ON a.task_id=t.id
  UNION ALL
  SELECT 'ended',r.id,r.ended_at,r.runtime,r.status,t.id,NULL,NULL,NULL,NULL,NULL,NULL,NULL
  FROM project_tasks t JOIN runs r ON r.task_id=t.id WHERE r.ended_at IS NOT NULL
  UNION ALL
  SELECT 'run',r.id,r.started_at,r.runtime,r.status,t.id,NULL,u.source,u.input_tokens,u.output_tokens,u.cached_tokens,c.actual,c.currency
  FROM project_tasks t JOIN runs r ON r.task_id=t.id LEFT JOIN apix_run_usage u ON u.run_id=r.id
  LEFT JOIN costs c ON c.id=r.id
  UNION ALL
  SELECT 'api',m.id,m.created_at,m.provider || ' / ' || m.model || ' · 第 ' || m.attempt || ' 次',m.status,NULL,s.id,
    m.purpose,m.input_tokens,m.output_tokens,m.cached_input_tokens,NULL,NULL
  FROM model_token_usage m LEFT JOIN assistant_sessions s ON s.id=m.session_id AND s.project_id=m.project_id
    AND s.archived_at IS NULL AND s.deleted_at IS NULL WHERE m.project_id=?
  UNION ALL
  SELECT 'settlement',c.id,c.created_at,'未关联运行','settled',NULL,NULL,NULL,NULL,NULL,NULL,c.actual,c.currency
  FROM unlinked c
), filtered AS (SELECT * FROM events WHERE at>=? AND at<?)`;

function boundary(value:string|null, fallback:string){
  if(value===null)return fallback;
  if(!Number.isFinite(Date.parse(value)) || new Date(value).toISOString()!==value)throw new Error('请提供有效的 ISO 时间');
  return value;
}

export function activityInsights({row,rows}:Store, projectId:string, query:URLSearchParams){
  if(!row('SELECT id FROM projects WHERE id=?',projectId))throw new Error('项目不存在');
  const from=boundary(query.get('from'),''),to=boundary(query.get('to'),'9999-12-31T23:59:59.999Z');
  const page=Number(query.get('page')??1),size=40;
  if(from>=to || page<1 || !Number.isInteger(page) || !Number.isSafeInteger(page*size))throw new Error('时间范围或页码无效');
  const args=[projectId,projectId,projectId,from,to];
  const totals=row<{
    count:number; runs:number; calls:number; failures:number; input:number|null; output:number|null; cached:number|null;
    inputs:number; outputs:number; caches:number; priced:number; eligible:number; estimateInput:number; estimateOutput:number;
  }>(`${timeline}, usage AS (
    SELECT *, actual IS NULL AND input IS NOT NULL AND output IS NOT NULL AND status!='pending'
      AND (kind='run' OR NOT EXISTS (SELECT 1 FROM unlinked)) eligible FROM filtered
  ) SELECT COUNT(*) count,COUNT(*) FILTER(WHERE kind='run') runs,COUNT(*) FILTER(WHERE kind='api') calls,
    COUNT(*) FILTER(WHERE kind IN ('api','run') AND status='failed') failures,
    TOTAL(input) FILTER(WHERE eligible) estimateInput,TOTAL(output) FILTER(WHERE eligible) estimateOutput,
    COUNT(*) FILTER(WHERE eligible) eligible,COUNT(actual) FILTER(WHERE kind='run') priced,
    SUM(input) input,SUM(output) output,SUM(cached) cached,COUNT(input) inputs,COUNT(output) outputs,COUNT(cached) caches FROM usage`,...args)!;
  const costs=rows<{currency:string|null;actual:number;unlinked:number}>(`${timeline}
    SELECT currency,SUM(actual) actual,COUNT(*) FILTER(WHERE kind='settlement') unlinked
    FROM filtered WHERE actual IS NOT NULL GROUP BY currency ORDER BY currency`,...args);
  const events=rows<Activity>(`${timeline} SELECT * FROM filtered ORDER BY at DESC,kind,id LIMIT ? OFFSET ?`,...args,size,(page-1)*size);
  return {totals,costs,events,page,size};
}
export type ActivityReport=ReturnType<typeof activityInsights>;
