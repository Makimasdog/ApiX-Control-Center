import { assign, candidates } from './assignment.js';
import { previewTeamPlan } from './planner.js';
import { checkLimits, planFingerprint, validateTeamPlan } from './validation.js';
import type { PlanningDeps, PlanRequest, TeamPlan } from './types.js';

interface Context { m: RegExpMatchArray; body: PlanRequest & {plan: TeamPlan}; signal?: AbortSignal }

export function createTeamPlanRoutes(deps: PlanningDeps & {projectExists(id: string): boolean}) {
  return ['preview','validate'].map(action => ({
    method:'POST', pattern:new RegExp('^/api/projects/([^/]+)/team-plan/' + action + '$'),
    strictOwner:true, limit:[1024 * 1024,true],
    async handler({m,body,signal}: Context) {
      const projectId = m[1];
      if (!projectId || !deps.projectExists(projectId) || !body || (body.projectId !== undefined && projectId !== body.projectId)) throw new Error('项目不存在或不匹配');
      const input = {...body,projectId};
      if (action === 'preview') {
        try {
          return await previewTeamPlan(input,deps,signal ?? AbortSignal.timeout(60000));
        } catch (error) {
          const code = (error as NodeJS.ErrnoException)?.code;
          if (!code || !['ENOENT','ENOTDIR','EACCES','EPERM','ELOOP','ENAMETOOLONG'].includes(code)) throw error;
          throw Object.assign(new Error('项目工作目录不存在或不可访问，请重新检查项目路径',{cause:error}),{statusCode:400});
        }
      }
      const maxSteps = checkLimits(input);
      const {members,warnings} = candidates(input,deps);
      const result = validateTeamPlan(body.plan,{projectId,maxSteps,employeeIds:members.map(m=>m.id)});
      result.warnings.push(...warnings);
      if (!result.valid) return {...result, fingerprint:null};
      const history = deps.history(projectId);
      const steps = body.plan.steps.map(({id,title,role,prompt,acceptance,dependsOn,moduleId,employeeId}) =>
        assign({id,title,role,prompt,acceptance,dependsOn,moduleId},members,history,employeeId));
      const fingerprint = planFingerprint(steps);
      return {...result, fingerprint, plan:{steps,fingerprint,warnings:result.warnings}};
    },
  }));
}
