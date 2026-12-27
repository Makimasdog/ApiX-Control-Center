import type { Store } from './contracts.js';
import type { FlowDefinition, FlowNode } from './flow-builder.js';

// 计划表可能仍是 planned。构建器和协调器的 completed 还可能等待验收。
export function successfulPlans(store: Store, projectId: string, limit: number, planId: string | null = null) {
  return store.rows<{ id: string; completedAt: string; steps: number }>(`
    SELECT p.id, MAX(t.updated_at) AS completedAt, COUNT(*) AS steps
    FROM plans p JOIN tasks t ON t.plan_id=p.id
    LEFT JOIN autonomy_plans a ON a.plan_id=p.id
    WHERE p.project_id=? AND (? IS NULL OR p.id=?)
      AND p.status IN ('planned','running','completed','accepted','approved','queued')
      AND (a.plan_id IS NULL OR a.state='completed')
    GROUP BY p.id HAVING COUNT(*) BETWEEN 1 AND ?
      AND MIN(t.project_id=p.project_id AND (t.status='accepted' OR
        (t.status='completed' AND p.mode NOT IN ('flow-builder','coordinator') AND t.kind!='gate')))=1
    ORDER BY completedAt DESC`, projectId, planId, planId, limit);
}

interface Step {
  id: string; kind: string; employee_id: string | null; label: string; prompt: string;
  retry_max_attempts: number | null; permission_mode: string | null; repairs: number | null;
}

// 自由文本只用于辨认步骤，不拼入新提示词、标识或验收条件。
function stepPurpose(step: Step) {
  if (step.kind === 'gate') return '人工审批';
  const hint = step.label || step.prompt;
  if (/发布|部署|上线|publish|deploy|release/i.test(hint)) return '发布前检查';
  if (/返工|修复|整改|rework|repair/i.test(step.kind + hint)) return '返工修复';
  if (/检查|审查|评审|验证|测试|验收|review|check|test/i.test(step.kind + hint)) return '检查验收';
  return '执行任务';
}

export function definitionFromPlan(store: Store, projectId: string, planId: string, limit: number, limitRetry: number): FlowDefinition {
  if (!successfulPlans(store, projectId, limit, planId).length) throw new Error('请选择当前项目已成功完成并通过验收的计划');
  const steps = store.rows<Step>(`SELECT t.id,t.kind,t.employee_id,t.prompt,f.label,f.retry_max_attempts,f.permission_mode,a.repairs
    FROM tasks t LEFT JOIN flow_node_policies f ON f.task_id=t.id
    LEFT JOIN autonomy_tasks a ON a.task_id=t.id WHERE t.plan_id=? ORDER BY t.rowid`, planId);
  const ids = new Map(steps.map((step, i) => [step.id, `step-${i + 1}`]));
  const links = store.rows<{ task_id: string; depends_on_id: string }>(`SELECT d.task_id,d.depends_on_id
    FROM task_dependencies d JOIN tasks t ON t.id=d.task_id WHERE t.plan_id=?`, planId);
  const edges = links.map(link => {
    const from = ids.get(link.depends_on_id);
    if (!from) throw new Error('计划含外部依赖，不能直接复用');
    return { from, to: ids.get(link.task_id)! };
  });
  const nodes = steps.map((step, i): FlowNode => {
    const purpose = stepPurpose(step);
    const gate = step.kind === 'gate';
    return {
      id: ids.get(step.id)!, type: gate ? 'gate' : 'agent', label: `${i + 1} · ${purpose}`,
      x: 40 + (i % 4) * 280, y: 60 + Math.floor(i / 4) * 180,
      employeeId: step.employee_id ?? '', model: '', allowedTools: [],
      prompt: gate ? '' : `${purpose}：{goal}。仅处理本步骤，提交检查依据，不得发布、部署或推送。`,
      permissionMode: step.permission_mode === 'read_only' ? 'read_only' : 'inherit',
      inputs: edges.filter(e => e.to === ids.get(step.id)).map(e => ({ name: `input_${e.from.replace('-', '_')}`, sourceNodeId: e.from, sourceOutputKey: 'result' })),
      outputs: [{ key: 'result', description: '本次步骤结果' }], costLimitMinor: null, currency: '',
      retryMaxAttempts: step.retry_max_attempts ?? Math.min(limitRetry, step.repairs ?? 0),
      acceptance: gate ? '重新核对本次目标和前置结果' : '人工检查本次结果与验证依据，不通过则退回返工',
      humanGate: true,
    };
  });
  return { nodes, edges };
}
