import type { AuthorizedScope, TeamPlan } from './types.js';
import { orderedSteps, planFingerprint, taskPrompt, validateTeamPlan } from './validation.js';

/** 仅供 createCollaborativePlan 直接使用。禁止再经 normalizeDirectorSteps，超过 8 步会被重拆。 */
export function toCollaborativePlanInput(plan: TeamPlan, scope: AuthorizedScope & {goal: string}) {
  const result = validateTeamPlan(plan, scope);
  if (!result.valid) throw new Error(result.errors.join('；'));
  if (!scope.goal.trim() || scope.goal.length > 20000 || !scope.projectId) throw new Error('项目或目标无效');
  if (planFingerprint(plan.steps) !== plan.fingerprint) throw new Error('计划已修改，请重新校验');
  const ordered = orderedSteps(plan.steps);
  if (ordered.length !== plan.steps.length) throw new Error('协作步骤不完整');
  const positions = new Map(ordered.map((s,i) => [s.id,i]));
  return { projectId:scope.projectId, goal:scope.goal, steps:ordered.map(s => ({
    employeeId:s.employeeId, prompt:taskPrompt(s), dependsOn:s.dependsOn.map(id => positions.get(id)!),
  })) };
}
