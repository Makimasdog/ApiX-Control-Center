import type { AuthorizedScope, TeamPlan } from './types.js';
import { orderedSteps, planFingerprint, taskPrompt, validateTeamPlan } from './validation.js';

export function toCollaborativePlanInput(plan: TeamPlan, scope: AuthorizedScope & {goal: string}) {
  const result = validateTeamPlan(plan, scope);
  if (!result.valid) throw new Error(result.errors.join('；'));
  if (!scope.goal.trim() || scope.goal.length > 20000 || !scope.projectId) throw new Error('项目或目标无效');
  if (planFingerprint(plan.steps) !== plan.fingerprint) throw new Error('计划已修改，请重新校验');
  const ordered = orderedSteps(plan.steps);
  const positions = new Map(ordered.map((s,i) => [s.id,i]));
  return { projectId:scope.projectId, goal:scope.goal, steps:ordered.map(s => ({
    employeeId:s.employeeId, prompt:taskPrompt(s), dependsOn:s.dependsOn.map(id => positions.get(id)!),
  })) };
}
