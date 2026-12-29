import type {Repository} from './repository.js';
import type {DeliveryReport,Check} from './contracts.js';
export function deliveryReport(repo:Repository,id:string):DeliveryReport {
 const run=repo.get(id),events=repo.events(id),currency=run.scope.budget.currency;
 const history=repo.db.prepare(`SELECT s.step_id,s.kind,s.employee_id,t.status,s.task_id,r.id run_id,r.exit_code,a.model,b.actual,b.currency,
 (SELECT COUNT(*) FROM events e WHERE e.run_id=r.id) event_count FROM team_steps s JOIN tasks t ON s.task_id=t.id
 LEFT JOIN runs r ON r.task_id=t.id LEFT JOIN scheduling_attempts a ON a.run_id=r.id
 LEFT JOIN scheduling_reservations b ON b.id=r.id AND b.state='settled'
 WHERE s.run_id=? AND t.project_id=? ORDER BY s.rowid,r.rowid`).all(id,run.projectId);
 const reviews=repo.db.prepare('SELECT task_id,fingerprint,body FROM team_reviews WHERE run_id=? ORDER BY rowid').all(id).map(r=>({taskId:r.task_id,fingerprint:r.fingerprint,...JSON.parse(String(r.body)) as {checks:Check[];files:string[]}}));
 const checks=reviews.flatMap(r=>r.checks),risks=['变更统计包含工作区已有改动，请逐项核对'];
 const costMinor=history.length&&history.every(h=>typeof h.actual==='number'&&h.currency===currency)?history.reduce((sum,h)=>sum+Number(h.actual),0):null;
 if(costMinor===null||reviews.length)risks.push('执行或审查费用未知，未报告部分未计入');
 if(!checks.length)risks.push('没有可核验的测试命令与退出码');
 if(checks.some(c=>c.exitCode!==0))risks.push('存在历史失败或未完成检查');
 if(run.reason)risks.push(run.reason);
 const status=run.steps.every(s=>s.passed)?'步骤审查通过，逐项验收待核实':'未验证';
 return {goal:run.scope.goal,criteria:run.scope.acceptance.map(item=>({item,status})),history,events,reviews,files:[...new Set(reviews.flatMap(r=>r.files))],checks,costMinor,currency,elapsedMs:(['stopped','awaiting_delivery'].includes(run.phase)?run.updatedAt:Date.now())-run.createdAt,risks,notice:run.phase==='stopped'?'已停止，未交付（未合并）':'尚未合并，等待你检查与决定'};
}
