import { classifyWithThreshold, defaultStallMs } from './signals.js';
import type { Assessment, IncidentEvidence, RecoveryCounters, RecoveryDecision, RecoveryPolicy, TeamIncident } from './types.js';

export function normalizeRecoveryPolicy(p: Partial<RecoveryPolicy> = {}): RecoveryPolicy {
  const limit = (n: number | undefined, fallback: number, max: number, min = 0) =>
    n === undefined ? fallback : Number.isFinite(n) ? Math.min(max, Math.max(min, Math.floor(n))) : min;
  const maxDelayMs = limit(p.maxDelayMs, 60_000, 3_600_000, 1);
  return {
    maxRecoveries: limit(p.maxRecoveries, 3, 10), maxRetriesPerIncident: limit(p.maxRetriesPerIncident, 2, 5),
    maxNarrow: limit(p.maxNarrow, 1, 5), maxRelays: limit(p.maxRelays, 2, 5),
    baseDelayMs: Math.min(limit(p.baseDelayMs, 1000, 60_000, 1), maxDelayMs), maxDelayMs,
    stallThresholdMs: limit(p.stallThresholdMs, defaultStallMs, 86_400_000, 1),
    budgetHardLimit: p.budgetHardLimit !== false, allowRelay: p.allowRelay === true,
    budgetRemainingRatio: p.budgetRemainingRatio === undefined ? 1 : Number.isFinite(p.budgetRemainingRatio) ? Math.max(0, Math.min(1, p.budgetRemainingRatio)) : 0,
  };
}

export function decideRecovery(incident: TeamIncident, counters: RecoveryCounters, policy: RecoveryPolicy): RecoveryDecision {
  const p = normalizeRecoveryPolicy(policy);
  const manual = (reason: string): RecoveryDecision => ({ kind: 'manual', reason });
  const category = incident.category;
  if (category === 'cancelled_or_stopped') return { kind: 'stop', reason: '已停止或取消，禁止重放' };
  const counts = [counters.retriesUsed, counters.recoveriesUsed, counters.relaysUsed, counters.narrowUsed, counters.consecutiveSameFault];
  if (counts.some(value => !Number.isSafeInteger(value) || value < 0)) return manual('恢复计数异常，需人工核查');
  if (counters.recoveriesUsed >= p.maxRecoveries) return { kind: 'stop', reason: '恢复次数耗尽，需显式调整上限后重启' };
  if (p.budgetHardLimit && p.budgetRemainingRatio <= 0) return { kind: 'stop', reason: '硬预算耗尽，需显式调整预算后重启' };
  if (p.budgetHardLimit && counters.costUnknown) return manual('费用未知，请先核实硬预算');
  if (category === 'budget_pressure' || p.budgetRemainingRatio <= 1 - 0.85) return manual('预算接近上限，请确认剩余额度');
  if (category === 'unknown') return manual('缺少可自动处理的故障证据');
  if (counters.originalRunSettled !== true) return manual('原运行状态未确认结束，禁止并发重试');
  if (incident.retryable && ['rate_limit', 'model_error', 'stalled'].includes(category) &&
      counters.retriesUsed < p.maxRetriesPerIncident && counters.consecutiveSameFault <= p.maxRetriesPerIncident) {
    return { kind: 'retry', delayMs: Math.min(p.baseDelayMs * 2 ** counters.retriesUsed, p.maxDelayMs), reason: incident.summary + '，原运行已结束，退避后重试' };
  }
  if (['tool_loop', 'test_failure', 'stalled'].includes(category) && counters.narrowUsed < p.maxNarrow)
    return { kind: 'narrow', scope: [...(incident.scopeHint ?? ['仅排查最后一个停滞步骤']), '禁止重复执行同一命令'], reason: incident.summary + '，收窄排查范围' };
  if (p.allowRelay && counters.relaysUsed < p.maxRelays)
    return { kind: 'relay', reason: category === 'quota_exceeded' ? '额度耗尽，仅接力至其他已授权账户' : incident.summary + '，请求授权范围内接力' };
  return manual(incident.summary + '，自动策略不可用或次数已满');
}

export function assess(e: IncidentEvidence, settings: Partial<RecoveryPolicy>, history: Assessment[], settled?: boolean, retryAfterMs?: number): Assessment {
  const policy = normalizeRecoveryPolicy(settings);
  if (e.budgetUsedRatio !== undefined) policy.budgetRemainingRatio = Math.max(0, Math.min(policy.budgetRemainingRatio, 1 - e.budgetUsedRatio));
  const incident = classifyWithThreshold(e, policy.stallThresholdMs);
  const streak = history.findIndex(item => item.incident.category !== incident.category);
  const same = streak < 0 ? history : history.slice(0, streak);
  const counters = {
    retriesUsed: same.filter(a => a.decision.kind === 'retry').length,
    recoveriesUsed: history.length, consecutiveSameFault: same.length + 1,
    relaysUsed: history.filter(a => a.decision.kind === 'relay').length,
    narrowUsed: history.filter(a => a.decision.kind === 'narrow').length,
    originalRunSettled: settled === true, costUnknown: e.costUnknown === true,
  };
  const decision = decideRecovery(incident, counters, policy);
  if (decision.kind === 'retry' && retryAfterMs !== undefined) decision.delayMs = Math.max(decision.delayMs, retryAfterMs);
  return { incident, counters, policy, decision };
}
