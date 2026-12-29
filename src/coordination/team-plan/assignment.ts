import type { Draft, PlanningDeps, PlanRequest, TeamStep } from './types.js';

const roles = {
  testing: /测试|回归|test|qa/i, docs: /文档|说明|docs?|writer/i,
  review: /审查|复核|检查|review/i, analysis: /分析|调研|analysis/i,
  implementation: /开发|实现|工程|前端|后端|developer|engineer|implementation/i,
};

export function candidates(input: Pick<PlanRequest,'projectId'|'allowedEmployeeIds'>, deps: PlanningDeps) {
  const { projectId, allowedEmployeeIds } = input;
  const policy = new Map(deps.executorPolicy.list(projectId).map(item => [item.id, item]));
  const warnings: string[] = [];
  const members = deps.members(projectId).filter(member => {
    if (member.projectId !== projectId || (allowedEmployeeIds && !allowedEmployeeIds.includes(member.id))) return false;
    const entry = policy.get(member.id);
    if (entry?.authorized && entry.available) return true;
    const reason = entry?.source === 'revoked' ? '已撤权' : !entry?.authorized ? '未授权' : '不可用';
    warnings.push(member.name + ' 执行器' + reason + '，已排除');
    return false;
  }).sort((a,b) => a.id.localeCompare(b.id));
  if (allowedEmployeeIds?.some(id => !members.some(m => m.id === id))) warnings.push('已排除不在项目可用授权范围内的指定员工');
  return { members, warnings };
}

export function assign(draft: Draft, members: ReturnType<typeof candidates>['members'], history: ReturnType<PlanningDeps['history']>, selected?: string): TeamStep {
  const kind = Object.entries(roles).find(([,pattern]) => pattern.test(draft.role))?.[0] ?? 'implementation';
  const ranked = members.filter(m => !selected || m.id === selected).map(m => {
    const matches = roles[kind as keyof typeof roles].test(m.role) || m.role.includes(draft.role);
    const sample = history.find(h => h.employeeId === m.id && h.kind === kind && h.model === (m.model || null));
    const reasons = [m.name + ' · ' + m.role + (matches ? '，角色匹配' : '，可用候选')];
    let score = matches ? 2 : 0;
    if (sample?.samples) {
      score += (sample.accepted + 1) / (sample.samples + 2) - 0.5;
      reasons.push('同类任务人工验收通过 ' + sample.accepted + '/' + sample.samples);
      if (sample.averageMs != null) reasons.push('平均耗时 ' + Math.round(sample.averageMs) + ' ms（' + sample.timed + ' 次）');
      if (sample.averageMinor != null) reasons.push('平均费用 ' + sample.averageMinor.toFixed(2) + ' ' + sample.currency + ' 最小单位（' + sample.priced + ' 次）');
    } else reasons.push('暂无足够历史样本，按角色/任务类型匹配');
    return { score, employeeId: m.id, reasons, historySamples: sample?.samples ?? 0 };
  }).sort((a,b) => b.score - a.score);
  const best = ranked[0];
  if (!best) throw new Error('没有可用的项目授权员工');
  return { ...draft, employeeId: best.employeeId, reasons: best.reasons, historySamples: best.historySamples };
}
