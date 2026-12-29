import { assign, candidates } from './assignment.js';
import { checkRequest, criteria, planFingerprint, taskPrompt, validateTeamPlan } from './validation.js';
import type { Draft, PlanningDeps, PlanRequest, TeamPlan } from './types.js';

export async function createTeamPlan(input: PlanRequest, deps: PlanningDeps, signal: AbortSignal): Promise<TeamPlan> {
  return (await previewTeamPlan(input, deps, signal)).plan;
}

export async function previewTeamPlan(input: PlanRequest, deps: PlanningDeps, signal: AbortSignal) {
  signal.throwIfAborted();
  const maxSteps = checkRequest(input);
  let pool = candidates(input, deps);
  if (!pool.members.length) throw new Error([...pool.warnings,'没有可用的项目授权员工'].join('；'));
  let drafts: Draft[] | undefined;
  const warnings: string[] = [];
  if (input.useModel === true) {
    const body = modelPreviewBody(input);
    if (!deps.decompose || !deps.launchPreview || !pool.members.some(m => m.id === body.employeeId)) throw new Error('模型拆解不可用或执行器未授权');
    deps.executorPolicy.assertEmployee(input.projectId, body.employeeId);
    const preview = deps.launchPreview('/api/tasks', body);
    if (!input.launchFingerprint || preview.fingerprint !== input.launchFingerprint || preview.targets.length !== 1 || !preview.targets.some(t => t.agent === body.employeeId && t.authorized === true)) throw new Error('请重新预览并确认模型拆解');
    let output: unknown;
    try {
      output = await deps.decompose(body,signal);
    } catch (error) {
      signal.throwIfAborted();
      if (!recoverableModelError(error)) throw error;
    }
    signal.throwIfAborted();
    try {
      drafts = parseDrafts(output, maxSteps, input);
    } catch {
      warnings.push('已尝试模型拆解但未成功，可能已产生调用次数或费用，已回退本地规则');
    }
    pool = candidates(input,deps);
  }
  if (!drafts) {
    warnings.push('本地规则拆解，请核对分工和依赖');
    drafts = localSteps(input,maxSteps);
  }
  const history = deps.history(input.projectId);
  const steps = drafts.map(d => assign(d,pool.members,history));
  const plan = { steps, warnings:[...warnings,...pool.warnings], fingerprint:planFingerprint(steps) };
  const validation = validateTeamPlan(plan,{projectId:input.projectId,employeeIds:pool.members.map(m=>m.id),maxSteps});
  if (!validation.valid) throw new Error(validation.errors.join('；'));
  return {plan, employees:pool.members.map(({id,name,role}) => ({id,name,role}))};
}

// 宿主策略拒绝也可能是无 code 的普通 Error，未知错误一律向上抛。
function recoverableModelError(error: unknown) {
  if (!error || typeof error !== 'object') return false;
  const e = error as {name?:string; status?:number; statusCode?:number; code?:string; executorPolicyViolation?:boolean};
  if (e.name === 'AbortError' || e.executorPolicyViolation === true || [e.status,e.statusCode].some(s => s === 401 || s === 403)) return false;
  return ['MODEL_UNAVAILABLE','MODEL_INVALID_OUTPUT','ECONNRESET','ETIMEDOUT','ECONNREFUSED','EAI_AGAIN'].includes(e.code ?? '') ||
    (!e.code && (error instanceof SyntaxError || [429,502,503,504].includes(e.status ?? e.statusCode ?? 0)));
}

export function modelPreviewBody(input: PlanRequest) {
  const maxSteps = checkRequest(input);
  if (!input.modelEmployeeId) throw new Error('请指定模型拆解员工');
  const prompt = '仅规划，不执行。返回 JSON 数组，2 至 ' + maxSteps + ' 步。步骤 ID 以英文字母或数字开头，仅限英文、数字、下划线和短横线，最长 64 位。每项仅含 id、role、prompt（字符串）、acceptance、dependsOn（字符串数组），可选 title、moduleId（字符串）。依赖为步骤 ID，无环。\n' + JSON.stringify({goal:input.goal,acceptance:input.acceptance,contextSummary:input.contextSummary});
  return {projectId:input.projectId,employeeId:input.modelEmployeeId,prompt};
}

function parseDrafts(raw: unknown, maxSteps: number, input: PlanRequest): Draft[] {
  const value: unknown = typeof raw === 'string' ? JSON.parse(raw) : raw;
  const fields = ['id','title','role','prompt','acceptance','dependsOn','moduleId'];
  if (!Array.isArray(value) || value.length > maxSteps || value.some(d => !d || typeof d !== 'object' || Object.keys(d).some(k => !fields.includes(k)))) throw new Error('模型步骤格式错误');
  const drafts: Draft[] = value;
  const steps = drafts.map(d => ({...d,employeeId:input.modelEmployeeId!,reasons:[],historySamples:0}));
  const result = validateTeamPlan({steps,warnings:[],fingerprint:''},{projectId:input.projectId,employeeIds:[input.modelEmployeeId!],maxSteps});
  if (!result.valid) throw new Error('模型计划无效');
  const dependencies = new Set(drafts.flatMap(d => d.dependsOn));
  const complete = drafts.map(d => dependencies.has(d.id) ? d : {...d,acceptance:[...new Set([...d.acceptance,...input.acceptance])]});
  if (complete.some(d => !criteria(d.acceptance) || taskPrompt(d).length > 20000)) throw new Error('合并验收条件超出预算');
  return complete;
}

function localSteps(input: PlanRequest, max: number): Draft[] {
  const {goal,acceptance,contextSummary} = input;
  const context = contextSummary ? '\n上下文：' + contextSummary : '';
  const docs = /文档|手册|说明|readme|docs/i.test([goal,...acceptance].join(' '));
  const analysis = /^(调研|分析|评估|梳理)/.test(goal.trim());
  const primaryRole = analysis ? '分析' : /^(编写|更新|整理|补充|撰写).{0,16}(文档|说明|手册|readme)/i.test(goal.trim()) ? '文档' : /^(测试|验证|回归)/.test(goal.trim()) ? '测试' : '开发';
  const parts = goal.split(/[；;\n]|(?:然后|并且|同时)(?=实现|修复|新增|开发)/).map(s=>s.trim()).filter(Boolean);
  const items = parts.length > 1 && parts.length <= max - (max > 2 ? 2 : 1) && parts.every(s=>/实现|修复|新增|开发|重构|接入/.test(s)) ? parts : [goal];
  const steps: Draft[] = items.map((item,i) => ({id:'work-'+(i+1), title:item.slice(0,80),role:primaryRole,
    prompt:(analysis?'分析并给出证据：':'完成交付：') + item + context, acceptance:[...acceptance],dependsOn:i && goal.includes('然后') ? ['work-'+i] : []}));
  steps.push({id:'verify',title:analysis?'核对结论':'验证交付',role:analysis?'审查':'测试',
    prompt:(analysis?'逐项核实依据并标出不确定项：':'按验收要求覆盖正常、失败与回归场景，记录结果：') + goal + context,
    acceptance,dependsOn:steps.map(s=>s.id)});
  if (steps.length < max && primaryRole !== '文档') steps.push({id:'finish',title:docs?'更新使用文档':'交付检查',role:docs?'文档':'审查',
    prompt:(docs?'根据验证结果补充使用示例与限制：':'对照验收记录检查遗漏并列出剩余风险：') + goal + context, acceptance,dependsOn:['verify']});
  return steps;
}
