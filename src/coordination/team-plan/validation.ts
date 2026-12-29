import { createHash } from 'node:crypto';
import type { AuthorizedScope, Draft, PlanRequest, PlanValidation, TeamPlan, TeamStep } from './types.js';

const text = (v: unknown, max: number) => typeof v === 'string' && !!v.trim() && v.length <= max;
const stepId = (value: unknown) => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(value);
const planFields = new Set(['steps','warnings','fingerprint']);
const stepFields = new Set(['id','title','role','prompt','acceptance','dependsOn','employeeId','moduleId','reasons','historySamples']);
function onlyFields(value: unknown, allowed: Set<string>) {
  return !!value && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype &&
    Object.keys(value).every(key => allowed.has(key));
}
const ids = (v: unknown) => Array.isArray(v) && v.every(id => text(id, 128));
export const criteria = (v: unknown) => Array.isArray(v) && v.length > 0 && v.length <= 32 && v.every(s => text(s, 2000)) && v.join('\n').length <= 6000;

export function checkLimits(input: Pick<PlanRequest,'maxSteps'|'allowedEmployeeIds'>) {
  const max = input.maxSteps === undefined ? 8 : input.maxSteps;
  if (!Number.isInteger(max) || max < 2 || max > 12) throw new Error('步骤预算必须为 2 至 12');
  if (input.allowedEmployeeIds !== undefined && !ids(input.allowedEmployeeIds)) throw new Error('员工范围无效');
  return max;
}

export function checkRequest(input: PlanRequest) {
  if (!text(input.projectId,128) || !text(input.goal,4000) || !criteria(input.acceptance)) throw new Error('请提供有效项目、目标和验收条件');
  if (input.contextSummary !== undefined && (typeof input.contextSummary !== 'string' || input.contextSummary.length > 4000)) throw new Error('上下文超出 4000 字符限制');
  return checkLimits(input);
}

export function taskPrompt(s: Draft) {
  return [s.title, '角色：' + s.role, s.moduleId && '模块：' + s.moduleId, s.prompt, '验收要求', ...s.acceptance].filter(Boolean).join('\n');
}

export function orderedSteps(steps: TeamStep[]) {
  const result: TeamStep[] = [];
  const done = new Set<string>();
  while (result.length < steps.length) {
    const next = steps.find(s => !done.has(s.id) && s.dependsOn.every(id => done.has(id)));
    if (!next) break;
    result.push(next);
    done.add(next.id);
  }
  return result;
}

export function validateTeamPlan(plan: TeamPlan, scope: AuthorizedScope): PlanValidation {
  const errors: string[] = [], warnings: string[] = [];
  if (!onlyFields(plan,planFields)) return {valid:false,errors:['计划包含非法字段或格式无效'],warnings};
  const steps = plan.steps;
  const max = scope.maxSteps ?? 8;
  if (!Number.isInteger(max) || max < 2 || max > 12 || !Array.isArray(steps) || steps.length < 2 || steps.length > max) {
    return { valid:false, errors:['步骤数超出预算或少于 2'], warnings };
  }
  const seen = new Set<string>();
  for (const s of steps) {
    if (!onlyFields(s,stepFields)) { errors.push('步骤包含非法字段或格式无效'); continue; }
    if (!stepId(s.id) || seen.has(s.id)) { errors.push('步骤 ID 重复或无效，请以字母或数字开头，仅用英文、数字、下划线和短横线，最长 64 位'); continue; }
    seen.add(s.id);
    if (!text(s.role,100) || !text(s.prompt,20000) || !criteria(s.acceptance) || (s.title !== undefined && !text(s.title,200)) || (s.moduleId !== undefined && !text(s.moduleId,128))) errors.push(s.id + ' 标题、角色、任务、模块或验收条件无效');
    else if (taskPrompt(s).length > 20000 || taskPrompt(s).includes('{goal}')) errors.push(s.id + ' 提示超长或含未展开的目标占位符');
    if (!text(s.employeeId,128) || !scope.employeeIds.includes(s.employeeId)) errors.push(s.id + ' 员工不在项目授权范围');
    if (!Array.isArray(s.dependsOn) || !s.dependsOn.every(stepId) || new Set(s.dependsOn).size !== s.dependsOn.length) errors.push(s.id + ' 依赖格式无效或重复');
    else if (s.dependsOn.includes(s.id)) errors.push(s.id + ' 不能自依赖');
  }
  if (!errors.length) {
    for (const s of steps) if (s.dependsOn.some(id => !seen.has(id))) errors.push(s.id + ' 依赖缺失');
    if (!errors.length && orderedSteps(steps).length !== steps.length) errors.push('存在环依赖');
  }
  return { valid: !errors.length, errors, warnings };
}

export function planFingerprint(steps: TeamStep[]) {
  const normalized = steps.map(({id,title,role,prompt,acceptance,dependsOn,employeeId,moduleId}) =>
    ({id,title,role,prompt,acceptance,dependsOn:[...dependsOn].sort(),employeeId,moduleId}));
  return createHash('sha256').update(JSON.stringify(normalized)).digest('hex');
}
