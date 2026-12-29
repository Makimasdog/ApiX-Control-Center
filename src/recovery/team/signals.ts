import type { IncidentEvidence, TeamIncident } from './types.js';

export const defaultStallMs = 300_000;

export function classifyTeamIncident(input: IncidentEvidence): TeamIncident {
  return classifyWithThreshold(input, defaultStallMs);
}

export function classifyWithThreshold(input: IncidentEvidence, stallThresholdMs: number): TeamIncident {
  const text = input.errorText ?? '';
  const status = input.runStatus?.trim() ?? '';
  const count = input.repeatedActionCount ?? 0;
  const idle = Date.parse(input.now ?? '') - Date.parse(input.lastProgressAt ?? '');
  const fault = (category: TeamIncident['category'], summary: string, evidence: string,
    retryable = false, severity: TeamIncident['severity'] = 'high'): TeamIncident =>
    ({ category, summary, evidence: [evidence], retryable, severity });

  // 仅保留规则命中摘要，命令和供应商原文可能含凭证。
  if (input.stopPaused || /^(cancelled|canceled|stopped)$/i.test(status))
    return fault('cancelled_or_stopped', '已取消或停止', input.stopPaused ? '全局急停' : '运行被主动终止');
  if (/quota|insufficient[_ -]?(balance|credits?)|额度耗尽|余额不足|配额不足/i.test(text))
    return fault('quota_exceeded', '供应商额度不足', '命中配额或余额错误');
  if (input.repeatedActionSignature?.trim() && count >= 3)
    return { ...fault('tool_loop', '工具重复执行', '同一动作连续出现 ' + count + ' 次'), scopeHint: ['仅检查重复动作的输入与退出条件'] };
  if (input.failedTestCommands?.length || input.testFailure === true || /tests? (failed|failure)|测试失败/i.test(text))
    return { ...fault('test_failure', '测试失败', input.failedTestCommands?.length ? '失败命令 ' + input.failedTestCommands.length + ' 条' : '测试报告失败', false, 'medium'), scopeHint: ['仅检查首个失败用例及对应函数'] };
  if (/\b429\b|rate[_ -]?limit|too many requests|限流/i.test(text))
    return fault('rate_limit', '供应商限流', '命中 429 或限流提示', true, 'medium');
  if (idle >= stallThresholdMs || /^(stalled|timed_out|timeout)$/i.test(status))
    return fault('stalled', '运行停滞', idle >= stallThresholdMs ? '无进展 ' + Math.floor(idle / 1000) + ' 秒' : '运行超时', true);
  if (/\b5(?:\d\d|xx)\b|timed?\s*out|ECONNRESET|ETIMEDOUT|fetch failed|network error|model.error|网络超时|模型错误/i.test(text))
    return fault('model_error', '模型或网络异常', '命中服务端错误或网络故障', true, 'medium');
  if ((input.budgetUsedRatio ?? 0) >= 0.85)
    return fault('budget_pressure', '预算逼近上限', '预算已使用 ' + ((input.budgetUsedRatio ?? 0) * 100).toFixed(1) + '%');
  return fault('unknown', '异常原因待确认', input.exitCode == null ? '没有匹配的故障特征' : '退出码 ' + input.exitCode, false, 'low');
}
