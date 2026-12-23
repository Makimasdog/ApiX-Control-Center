import type {Store} from '../coordination/contracts.js';

type Activity = {
  kind:'task'|'run'|'ended'|'approval'|'api'|'settlement'; id:string; at:string; label:string; status:string;
  taskId:string|null; sessionId:string|null; source:string|null;
  input:number|null; output:number|null; cached:number|null; actual:number|null; currency:string|null;
  projectId:string; model:string|null; provider:string|null;
  usageComplete:number|null; estimatedPrompt:number|null; durationMs:number|null;
};

const kinds=new Set(['task','run','ended','approval','api','settlement']);

function boundary(value:string|null, fallback:string){
  if(value===null)return fallback;
  if(!Number.isFinite(Date.parse(value)) || new Date(value).toISOString()!==value)throw new Error('请提供有效的 ISO 时间');
  return value;
}

function listParam(raw:string|null, allowed:Set<string>|null, label:string){
  if(raw===null || raw==='')return [];
  const parts=raw.split(',').map(part=>part.trim()).filter(Boolean);
  if(parts.length>20 || (allowed && parts.some(part=>!allowed.has(part))))throw new Error(label+'筛选值无效');
  return [...new Set(parts)];
}

// 运行只按启动时间计量。结束、审批和任务行仅用于追溯，不能再带出用量。
function buildQuery(projectId:string, query:URLSearchParams){
  const scopeArgs:(string)[]=[];
  const scope=(column:string)=>{
    if(projectId==='all')return '';
    scopeArgs.push(projectId);
    return ' AND '+column+'=?';
  };
  const from=boundary(query.get('from'),''),to=boundary(query.get('to'),'9999-12-31T23:59:59.999Z');
  const rawPage=query.get('page')??'1',rawSize=query.get('size')??'40';
  const page=Number(rawPage),size=Number(rawSize);
  if(from>=to || !/^\d+$/.test(rawPage) || page<1 || !/^\d+$/.test(rawSize) || size<1 || size>100 || !Number.isSafeInteger(page*size)){
    throw new Error('时间范围、页码或每页条数无效');
  }
  const cte = `WITH costs AS (
    SELECT id, project_id, actual, currency, created_at FROM scheduling_reservations
    WHERE state='settled' AND actual IS NOT NULL${scope('project_id')}
  ), unlinked AS (
    SELECT * FROM costs c WHERE NOT EXISTS (
      SELECT 1 FROM runs r JOIN project_tasks t ON t.id=r.task_id WHERE r.id=c.id
    )
  ), project_tasks AS (
    SELECT t.id,t.project_id,t.created_at,t.status,COALESCE(e.name || ' · ','') || t.runtime label,t.runtime
    FROM tasks t LEFT JOIN employees e ON e.id=t.employee_id AND e.deleted_at IS NULL WHERE 1=1${scope('t.project_id')}
  ), events(kind,id,at,label,status,taskId,sessionId,source,input,output,cached,actual,currency,projectId,model,provider,usageComplete,estimatedPrompt,durationMs) AS (
    SELECT 'task',id,created_at,label,status,id,NULL,NULL,NULL,NULL,NULL,NULL,NULL,project_id,runtime,NULL,NULL,NULL,NULL FROM project_tasks
    UNION ALL
    SELECT 'approval',a.id,a.created_at,t.label,a.status,t.id,NULL,NULL,NULL,NULL,NULL,NULL,NULL,t.project_id,t.runtime,NULL,NULL,NULL,NULL
    FROM project_tasks t JOIN approvals a ON a.task_id=t.id
    UNION ALL
    SELECT 'ended',r.id,r.ended_at,r.runtime,r.status,t.id,NULL,NULL,NULL,NULL,NULL,NULL,NULL,t.project_id,r.runtime,NULL,NULL,NULL,
      CAST((julianday(r.ended_at)-julianday(r.started_at))*86400000 AS INTEGER)
    FROM project_tasks t JOIN runs r ON r.task_id=t.id WHERE r.ended_at IS NOT NULL
    UNION ALL
    SELECT 'run',r.id,r.started_at,r.runtime,r.status,t.id,NULL,u.source,u.input_tokens,u.output_tokens,u.cached_tokens,c.actual,c.currency,
      t.project_id,r.runtime,NULL,NULL,NULL,NULL
    FROM project_tasks t JOIN runs r ON r.task_id=t.id LEFT JOIN apix_run_usage u ON u.run_id=r.id
    LEFT JOIN costs c ON c.id=r.id
    UNION ALL
    SELECT 'api',m.id,m.created_at,m.provider || ' / ' || m.model || ' · 第 ' || m.attempt || ' 次',m.status,NULL,s.id,
      m.purpose,m.input_tokens,m.output_tokens,m.cached_input_tokens,NULL,NULL,m.project_id,m.model,m.provider,m.usage_complete,m.estimated_prompt_tokens,m.duration_ms
    FROM model_token_usage m LEFT JOIN assistant_sessions s ON s.id=m.session_id AND s.project_id=m.project_id
      AND s.archived_at IS NULL AND s.deleted_at IS NULL WHERE 1=1${scope('m.project_id')}
    UNION ALL
    SELECT 'settlement',c.id,c.created_at,'未关联运行','settled',NULL,NULL,NULL,NULL,NULL,NULL,c.actual,c.currency,c.project_id,NULL,NULL,NULL,NULL,NULL
    FROM unlinked c
  ), filtered AS (SELECT * FROM events WHERE at>=? AND at<?)`;

  const filters:string[]=[];
  const fargs:(string|number)[]=[];
  const kindList=listParam(query.get('kind'),kinds,'类型');
  if(kindList.length)filters.push('kind IN ('+kindList.map(()=>'?').join(',')+')'),fargs.push(...kindList);
  const statusList=listParam(query.get('status'),null,'状态');
  if(statusList.length){
    if(statusList.some(s=>s.length>60 || !/^[\w-]+$/.test(s)))throw new Error('状态筛选值无效');
    filters.push('status IN ('+statusList.map(()=>'?').join(',')+')'),fargs.push(...statusList);
  }
  const taskId=query.get('taskId')?.trim();
  if(taskId){
    if(taskId.length>200)throw new Error('任务编号过长');
    filters.push('(taskId=? OR id=?)'),fargs.push(taskId,taskId);
  }
  const sessionId=query.get('sessionId')?.trim();
  if(sessionId){
    if(sessionId.length>200)throw new Error('会话编号过长');
    filters.push('sessionId=?'),fargs.push(sessionId);
  }
  const q=query.get('q')?.trim();
  if(q){
    if(q.length>120)throw new Error('搜索关键词过长');
    const like='%'+q.replace(/[\\%_]/g,ch=>'\\'+ch)+'%';
    filters.push("(label LIKE ? ESCAPE '\\' OR COALESCE(model,'') LIKE ? ESCAPE '\\' OR COALESCE(provider,'') LIKE ? ESCAPE '\\' OR COALESCE(source,'') LIKE ? ESCAPE '\\' OR id LIKE ? ESCAPE '\\' OR taskId LIKE ? ESCAPE '\\')");
    fargs.push(like,like,like,like,like,like);
  }
  const where=filters.length?' AND '+filters.join(' AND '):'';
  const outerWhere=where.replace(/\b(kind|status|taskId|id|sessionId|label|model|provider|source)\b/g,'f.$1');
  const allArgs=[...scopeArgs,from,to,...fargs];

  const rawOffset=query.get('tzOffsetMinutes')??'0';
  const offset=Number(rawOffset);
  const minutes=Number.isInteger(offset)&&Math.abs(offset)<=840?offset:0;

  return {cte,where,outerWhere,allArgs,page,size,minutes,from,to};
}

export function activityInsights(store:Store, projectId:string, query:URLSearchParams){
  const {row,rows}=store;
  let projects:{id:string;name:string}[];
  if(projectId==='all'){
    projects=rows<{id:string;name:string}>('SELECT id,name FROM projects ORDER BY created_at DESC, name');
  }else{
    const found=row<{id:string;name:string}>('SELECT id,name FROM projects WHERE id=?',projectId);
    if(!found)throw new Error('项目不存在');
    projects=[found];
  }
  const {cte,where,outerWhere,allArgs,page,size,minutes,from,to}=buildQuery(projectId,query);

  const totals=row<{
    count:number; runs:number; calls:number; failures:number; input:number|null; output:number|null; cached:number|null;
    inputs:number; outputs:number; caches:number; priced:number; eligible:number; estimateInput:number; estimateOutput:number;
    pendingCalls:number; incompleteCalls:number; estimatedUnknownInput:number|null; estimatedUnknownCount:number;
  }>(`${cte}
    SELECT COUNT(*) count,COUNT(*) FILTER(WHERE kind='run') runs,COUNT(*) FILTER(WHERE kind='api') calls,
      COUNT(*) FILTER(WHERE kind IN ('api','run') AND status='failed') failures,
      TOTAL(input) FILTER(WHERE eligible) estimateInput,TOTAL(output) FILTER(WHERE eligible) estimateOutput,
      COUNT(*) FILTER(WHERE eligible) eligible,COUNT(actual) FILTER(WHERE kind='run') priced,
      SUM(input) input,SUM(output) output,SUM(cached) cached,COUNT(input) inputs,COUNT(output) outputs,COUNT(cached) caches,
      COUNT(*) FILTER(WHERE kind='api' AND status='pending') pendingCalls,
      COUNT(*) FILTER(WHERE kind='api' AND status!='pending' AND usageComplete=0) incompleteCalls,
      SUM(estimatedPrompt) FILTER(WHERE kind='api' AND input IS NULL) estimatedUnknownInput,
      COUNT(*) FILTER(WHERE kind='api' AND input IS NULL) estimatedUnknownCount
    FROM (
      SELECT *, actual IS NULL AND input IS NOT NULL AND output IS NOT NULL AND status!='pending'
        AND (kind='run' OR NOT EXISTS (SELECT 1 FROM unlinked)) eligible FROM filtered WHERE 1=1${where}
    )`,...allArgs)!;

  const costs=rows<{currency:string|null;actual:number;unlinked:number}>(`${cte}
    SELECT currency,SUM(actual) actual,COUNT(*) FILTER(WHERE kind='settlement') unlinked
    FROM filtered WHERE 1=1${where} AND actual IS NOT NULL GROUP BY currency ORDER BY currency`,...allArgs);

  const events=rows<Activity & {projectName:string|null}>(`${cte}
    SELECT f.*,p.name projectName FROM filtered f LEFT JOIN projects p ON p.id=f.projectId
    WHERE 1=1${outerWhere} ORDER BY at DESC,kind,id LIMIT ? OFFSET ?`,...allArgs,size,(page-1)*size)
    .map(({projectName,...event})=>({...event,projectName:projectName??projects.find(p=>p.id===event.projectId)?.name??null}));

  const localMod=(minutes>=0?'+':'')+minutes+' minutes';
  const dailyRows=rows<{date:string;runs:number;calls:number;failures:number;input:number|null;output:number|null;cached:number|null}>(
    cte+" SELECT substr(datetime(at,'"+localMod+"'),1,10) date,"+
    "COUNT(*) FILTER(WHERE kind='run') runs,COUNT(*) FILTER(WHERE kind='api') calls,"+
    "COUNT(*) FILTER(WHERE kind IN ('api','run') AND status='failed') failures,"+
    "SUM(input) input,SUM(output) output,SUM(cached) cached FROM filtered WHERE 1=1"+where+" GROUP BY date ORDER BY date",...allArgs);

  const group=(expr:string,extra='')=>rows<{key:string|null;count:number;input:number|null;output:number|null}>(
    cte+' SELECT '+expr+' key,COUNT(*) count,SUM(input) input,SUM(output) output FROM filtered WHERE 1=1'+where+' '+extra+
    ' GROUP BY '+expr+' ORDER BY count DESC,key LIMIT 12',...allArgs);

  const breakdown={
    byProject:rows<{key:string;name:string;count:number;input:number|null;output:number|null}>(
      cte+" SELECT f.projectId key,COALESCE(p.name,f.projectId) name,COUNT(*) count,SUM(f.input) input,SUM(f.output) output "+
      'FROM filtered f LEFT JOIN projects p ON p.id=f.projectId WHERE 1=1'+outerWhere+' GROUP BY f.projectId ORDER BY count DESC, name LIMIT 12',...allArgs),
    byModel:group("CASE WHEN kind='api' THEN COALESCE(model,'未知模型') WHEN kind='run' THEN 'CLI · '||COALESCE(model,'未知') END","AND kind IN ('api','run')"),
    byProvider:group("CASE WHEN kind='api' THEN COALESCE(provider,'未知供应商') WHEN kind='run' THEN COALESCE(source,'CLI 运行') END","AND kind IN ('api','run')"),
    byKind:group('kind'),
    byStatus:group('status'),
  };

  return {
    totals,costs,events,page,size,
    range:{from:from||null,to:to||null},
    projects:projects.map(p=>({id:p.id,name:p.name})),
    daily:dailyRows,breakdown,
  };
}
export type ActivityReport=ReturnType<typeof activityInsights>;
