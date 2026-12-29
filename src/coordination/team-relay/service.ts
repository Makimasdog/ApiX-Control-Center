import {candidates} from './candidates.js';
import {clean, handoff} from './handoff.js';
import {assessSignal} from './signals.js';
import type {Blocked, Candidate, Cost, RelayDeps, RelayPolicy, RelayPreview, RelayRecommendation, RelayRequest, Signal, StructuredPlan} from './types.js';

function manual(reason:string,...details:string[]):Blocked {
  return {kind:'manual_required',reason,details,requiresConfirmation:true};
}
function blocked(reason:string):Blocked {
  return {kind:'not_recommended',reason,blockers:[reason]};
}

// undefined 表示没有硬限额，null 表示存在限额但无法核实余量。
function remaining(policy?:RelayPolicy):number|null|undefined {
  const {capMinor,spentMinor,remainingBudget} = policy ?? {};
  if (remainingBudget !== undefined && (!Number.isFinite(remainingBudget) || remainingBudget < 0)) return null;
  if (capMinor === undefined) return remainingBudget;
  if (!Number.isFinite(capMinor) || capMinor < 0) return null;
  if (spentMinor === undefined) return remainingBudget === undefined ? null : Math.min(capMinor,remainingBudget);
  if (!Number.isFinite(spentMinor) || spentMinor < 0) return null;
  return Math.min(capMinor - spentMinor,remainingBudget ?? Infinity);
}

export function evaluateAutoRelayPolicy(policy:RelayPolicy|undefined, target:Candidate, cost:Cost|undefined, signal:Signal) {
  const manualOnly = (confirmReason:string)=>({requiresConfirmation:true,confirmReason});
  if (signal !== 'rate_limit' && signal !== 'provider_error_repeated') return manualOnly('需人工核实失败原因');
  if (policy?.autoRelay !== true) return manualOnly('未开启自动接力');
  if (!Number.isSafeInteger(policy.relays) || policy.relays < 0 || !Number.isSafeInteger(policy.maxRelays) || policy.relays >= policy.maxRelays) return manualOnly('接力次数不足或未知');
  if (target.permission !== 'allow' || !policy.confirmedEmployeeIds.includes(target.employeeId)) return manualOnly('目标需要单独授权');
  if (cost?.newPayment !== false || cost.estimate == null || !Number.isFinite(cost.estimate) || cost.estimate < 0) return manualOnly('费用未知或涉及新增付费');
  const budget = remaining(policy);
  if (budget !== undefined && (budget === null || cost.estimate > budget)) return manualOnly('预算不足或未知');
  return {requiresConfirmation:false,confirmReason:'已开启自动接力，目标、费用和次数在确认范围内'};
}

export async function recommendRelay(input:RelayRequest,deps:RelayDeps):Promise<RelayRecommendation> {
  const result = assess(input,deps);
  if (result.kind !== 'relay') return result;
  const {state,evidence,signal,suggestions,decision} = result;
  const handoffSummary = handoff({originalGoal:evidence.goal || state.prompt || '待核对目标',
    plan:evidence.progress || `运行 ${state.latestRun?.status} · 退出码 ${state.latestRun?.exitCode ?? '未知'}`,
    files:evidence.files ?? [],gitChanges:evidence.gitStatus || '预览时核实工作区',
    tests:evidence.tests || '尚无检查记录',extraNote:'核对差异并继续未完成工作'},evidence,signal);
  return {kind:'relay',candidates:suggestions,handoffSummary,...decision};
}

function assess(input:RelayRequest,deps:RelayDeps) {
  const state = deps.getState(input.taskId);
  if (state.projectId !== input.projectId || state.taskId !== input.taskId) throw Object.assign(new Error('任务不属于当前项目'),{statusCode:403});
  const run = state.latestRun;
  if (!run || state.supersedingTaskId || !(state.canPlanRecover || state.canDirectRetry) || state.employeeId?.startsWith('subagent:')) return blocked('任务已接续或不支持接力');
  if (state.conflicts.length) return manual('请先解决 Git 冲突');
  const evidence = deps.readEvidence(state);
  const signal = assessSignal(run,evidence,input);
  const stopped = state.definitelyExited || (!state.processMayExist && ['user-confirmed','quiescent'].includes(run.stopEvidence ?? ''));
  if (state.managedActive || !stopped || !['failed','cancelled','completed'].includes(run.status) || ['running','stopping','unknown'].includes(state.status)) {
    return manual('请先停止并核实原运行已结束',signal);
  }
  if (!run.endedAt) return manual('原运行缺少结束时间，尚未确认结算',signal);
  if (signal === 'tool_loop') return manual('工具调用循环，请先缩小任务范围');
  if (signal === 'test_failure') return manual('请先核查失败的测试命令');
  if (signal === 'mixed') return manual('同时存在多种故障，请先核实原因');
  if (!['failed','cancelled','blocked','needs_revision'].includes(state.status) || signal === 'other') return blocked('没有可靠的可接力故障证据');
  if (signal === 'quota_exceeded') return manual('额度耗尽，请先核对账户与费用',clean(evidence.error));
  if (signal === 'test_failure_repeated') return manual('连续测试失败，请先检查实现和断言',clean(evidence.error));
  const {policy} = evidence;
  if (policy && policy.relays >= policy.maxRelays) return blocked('已达到接力次数上限');
  const ranked = candidates(input,deps,state.employeeId,evidence);
  const selected = input.employeeId ? ranked.find(c=>c.employeeId === input.employeeId) : ranked[0];
  if (!selected) return blocked('没有符合条件的其他已授权执行器');
  const {employeeId,version:executorVersion} = selected;
  const cost = evidence.costs?.[employeeId];
  const budget = remaining(policy);
  if (budget === null) return manual('硬预算余量未知，请先核实上限与支出');
  if (budget !== undefined) {
    if (cost?.estimate == null || !Number.isFinite(cost.estimate) || cost.estimate < 0) return manual('硬预算下费用未知，请先核价');
    if (cost.estimate > budget) return blocked('预计费用超出剩余预算');
  }
  const suggestions = [selected,...ranked.filter(c=>c.employeeId !== employeeId)].slice(0,input.maxSuggestions ?? 3);
  return {kind:'relay' as const,state,evidence,signal,employeeId,executorVersion,suggestions,
    decision:evaluateAutoRelayPolicy(policy,selected,cost,signal)};
}

export async function prepareRelay(input:RelayRequest,deps:RelayDeps):Promise<RelayPreview> {
  const initial = assess(input,deps);
  if (initial.kind !== 'relay') return initial;
  const {state,employeeId,executorVersion} = initial;
  let plan:StructuredPlan;
  try {
    plan = await deps.perform(input.taskId,{action:'relay-preview',employeeId,teamRelay:true,executorVersion});
  } catch (error) {
    const code = error instanceof Error && 'code' in error ? error.code : undefined;
    if (code === 'RELAY_GIT_UNVERIFIED') return manual('Git 状态读取失败或清单不完整，请先人工核实');
    if (code === 'RELAY_SENSITIVE_CONTEXT') return manual('强制约束含敏感信息，请清理后再预览');
    return manual('无法安全预览，请核实权限、工作区冲突和运行状态');
  }
  const latest = assess({...input,employeeId},deps);
  if (latest.kind !== 'relay') return latest;
  const {state:current,evidence,signal,suggestions,decision} = latest;
  if (current.updatedAt !== state.updatedAt || current.latestRun?.id !== state.latestRun?.id || signal !== initial.signal) return manual('运行已变化，请重新核实');
  if (latest.executorVersion !== executorVersion) return blocked('授权已变化，请重新选择');
  const {mandatory,source,maxLength,fingerprint,redactionCount,plan:isPlan} = plan;
  if (clean(mandatory,30000) !== mandatory || clean(source,30000) !== source) return manual('强制约束或来源可能含敏感信息，请先处理');
  const tally = {count:redactionCount};
  const handoffSummary = handoff(plan.packet,evidence,signal,tally);
  const {completed,remaining,attempts} = handoffSummary;
  const draft = clean(plan.draft,30000) + `\n\n故障 ${signal} · 已尝试 ${attempts} 次\n已完成：${completed}\n待办：${remaining}`;
  if (draft.length > maxLength) return manual('接力内容超出长度上限，请精简后重新预览');
  return {kind:'relay',candidates:suggestions,handoffSummary,employeeId,executorVersion,
    mandatory,source,draft,maxLength,fingerprint,redactionCount:tally.count,plan:isPlan,
    ...decision};
}
