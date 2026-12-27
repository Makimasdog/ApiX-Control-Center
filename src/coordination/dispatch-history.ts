import type { Store } from './contracts.js';

export interface DispatchSample {
  employeeId:string;
  kind:string;
  model:string|null;
  samples:number;
  accepted:number;
  timed:number;
  averageMs:number|null;
  priced:number;
  averageMinor:number|null;
  currency:string|null;
}

// 一次运行只计最后一次人工验收。重试有独立 run_id，不能把成本或评价归给重试后的员工。
export function dispatchHistory(store:Store, projectId:string) {
  return store.rows<DispatchSample>(`WITH reviewed AS (
    SELECT a.employee_id AS employeeId, a.kind, NULLIF(a.observed_model,'') AS model,
      json_extract(e.payload,'$.accepted') AS passed,
      ROUND((julianday(r.ended_at)-julianday(r.started_at))*86400000) AS ms,
      b.actual, b.currency,
      ROW_NUMBER() OVER (PARTITION BY r.id ORDER BY e.rowid DESC) AS position
    FROM tasks t JOIN runs r ON r.task_id=t.id JOIN scheduling_attempts a ON a.run_id=r.id
    JOIN events e ON e.run_id=r.id AND e.kind='task_reviewed' AND e.source='user'
    LEFT JOIN scheduling_reservations b ON b.id=r.id AND b.project_id=t.project_id
      AND b.state='settled' AND b.actual IS NOT NULL AND b.currency IS NOT NULL
    WHERE t.project_id=? AND json_type(e.payload,'$.type') IS NULL
      AND json_type(e.payload,'$.accepted') IN ('true','false')
      AND COALESCE(a.observed_model,'')!='[mixed models]'
  ) SELECT employeeId,kind,model,COUNT(*) AS samples,SUM(passed) AS accepted,
    COUNT(CASE WHEN ms>=0 THEN ms END) AS timed,AVG(CASE WHEN ms>=0 THEN ms END) AS averageMs,
    COUNT(actual) AS priced,CASE WHEN COUNT(DISTINCT currency)=1 THEN AVG(actual) END AS averageMinor,
    CASE WHEN COUNT(DISTINCT currency)=1 THEN MIN(currency) END AS currency
    FROM reviewed WHERE position=1 GROUP BY employeeId,kind,model`,projectId);
}
