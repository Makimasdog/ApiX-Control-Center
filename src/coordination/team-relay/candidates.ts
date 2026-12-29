import {clean} from './handoff.js';
import type {Candidate, RelayDeps, RelayEvidence, RelayRequest} from './types.js';

export function candidates(input:RelayRequest, deps:RelayDeps, source:string|null, evidence:RelayEvidence):Candidate[] {
  const excluded = new Set([source, ...input.exclusionEmployeeIds ?? []]);
  const result:Candidate[] = [];
  for (const agent of deps.executorPolicy.list(input.projectId)) {
    const {id, version} = agent;
    if (excluded.has(id) || id.startsWith('subagent:') || !agent.available || !agent.authorized) continue;
    const permission = deps.permissions.decision(input.projectId,id);
    if (permission === 'deny') continue;
    try { deps.executorPolicy.assertEmployee(input.projectId,id); } catch { continue; }
    const reasons = ['当前项目已授权，执行器可用'];
    const warnings:string[] = [];
    if (permission === 'ask') warnings.push('需逐次审批');
    else reasons.push('项目允许执行');
    if (evidence.policy?.confirmedEmployeeIds.includes(id)) reasons.push('在已确认名单内');
    const cost = evidence.costs?.[id];
    if (cost?.newPayment) warnings.push('涉及新增付费');
    warnings.push(cost?.estimate == null ? '费用未知' : `预计费用 ${cost.estimate}`);
    result.push({employeeId:id,label:clean(agent.name,100),version,permission,reasons,warnings});
  }
  return result.sort((a,b)=>a.warnings.length-b.warnings.length || b.reasons.length-a.reasons.length || a.employeeId.localeCompare(b.employeeId));
}
