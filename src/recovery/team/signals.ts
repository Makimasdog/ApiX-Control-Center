import type { IncidentEvidence, TeamIncident } from './types.js';

export const defaultStallMs = 300_000;

export function classifyTeamIncident(input: IncidentEvidence): TeamIncident {
  return classifyWithThreshold(input, defaultStallMs);
}

export function classifyWithThreshold(input: IncidentEvidence, stallThresholdMs: number): TeamIncident {
  const text = input.errorText ?? '';
  const count = input.repeatedActionCount ?? 0;
  const idle = Date.parse(input.now ?? '') - Date.parse(input.lastProgressAt ?? '');
  const fault = (category: TeamIncident['category'], summary: string, evidence: string,
    retryable = false, severity: TeamIncident['severity'] = 'high'): TeamIncident =>
    ({ category, summary, evidence: [evidence], retryable, severity });

  // \u4EC5\u4FDD\u7559\u89C4\u5219\u547D\u4E2D\u6458\u8981\uFF0C\u547D\u4EE4\u548C\u4F9B\u5E94\u5546\u539F\u6587\u53EF\u80FD\u542B\u51ED\u8BC1\u3002
  if (input.stopPaused || /^(cancelled|canceled|stopped)$/i.test(input.runStatus ?? ''))
    return fault('cancelled_or_stopped', '\u5DF2\u53D6\u6D88\u6216\u505C\u6B62', input.stopPaused ? '\u5168\u5C40\u6025\u505C' : '\u8FD0\u884C\u88AB\u4E3B\u52A8\u7EC8\u6B62');
  if (/quota|insufficient[_ -]?(balance|credits?)|\u989D\u5EA6\u8017\u5C3D|\u4F59\u989D\u4E0D\u8DB3|\u914D\u989D\u4E0D\u8DB3/i.test(text))
    return fault('quota_exceeded', '\u4F9B\u5E94\u5546\u989D\u5EA6\u4E0D\u8DB3', '\u547D\u4E2D\u914D\u989D\u6216\u4F59\u989D\u9519\u8BEF');
  if (input.repeatedActionSignature?.trim() && count >= 3)
    return { ...fault('tool_loop', '\u5DE5\u5177\u91CD\u590D\u6267\u884C', '\u540C\u4E00\u52A8\u4F5C\u8FDE\u7EED\u51FA\u73B0 ' + count + ' \u6B21'), scopeHint: ['\u4EC5\u68C0\u67E5\u91CD\u590D\u52A8\u4F5C\u7684\u8F93\u5165\u4E0E\u9000\u51FA\u6761\u4EF6'] };
  if (idle >= stallThresholdMs || /^(stalled|timed_out|timeout)$/i.test(input.runStatus ?? ''))
    return fault('stalled', '\u8FD0\u884C\u505C\u6EDE', idle >= stallThresholdMs ? '\u65E0\u8FDB\u5C55 ' + Math.floor(idle / 1000) + ' \u79D2' : '\u8FD0\u884C\u8D85\u65F6', true);
  if (/\b429\b|rate[_ -]?limit|too many requests|\u9650\u6D41/i.test(text))
    return fault('rate_limit', '\u4F9B\u5E94\u5546\u9650\u6D41', '\u547D\u4E2D 429 \u6216\u9650\u6D41\u63D0\u793A', true, 'medium');
  if (input.failedTestCommands?.length || /tests? (failed|failure)|\u6D4B\u8BD5\u5931\u8D25/i.test(text))
    return { ...fault('test_failure', '\u6D4B\u8BD5\u5931\u8D25', input.failedTestCommands?.length ? '\u5931\u8D25\u547D\u4EE4 ' + input.failedTestCommands.length + ' \u6761' : '\u6D4B\u8BD5\u62A5\u544A\u5931\u8D25', false, 'medium'), scopeHint: ['\u4EC5\u68C0\u67E5\u9996\u4E2A\u5931\u8D25\u7528\u4F8B\u53CA\u5BF9\u5E94\u51FD\u6570'] };
  if (/\b5(?:\d\d|xx)\b|timed?\s*out|ECONNRESET|ETIMEDOUT|fetch failed|network error|model.error|\u7F51\u7EDC\u8D85\u65F6|\u6A21\u578B\u9519\u8BEF/i.test(text))
    return fault('model_error', '\u6A21\u578B\u6216\u7F51\u7EDC\u5F02\u5E38', '\u547D\u4E2D\u670D\u52A1\u7AEF\u9519\u8BEF\u6216\u7F51\u7EDC\u6545\u969C', true, 'medium');
  if ((input.budgetUsedRatio ?? 0) >= 0.85)
    return fault('budget_pressure', '\u9884\u7B97\u903C\u8FD1\u4E0A\u9650', '\u9884\u7B97\u5DF2\u4F7F\u7528 ' + ((input.budgetUsedRatio ?? 0) * 100).toFixed(1) + '%');
  return fault('unknown', '\u5F02\u5E38\u539F\u56E0\u5F85\u786E\u8BA4', input.exitCode == null ? '\u6CA1\u6709\u5339\u914D\u7684\u6545\u969C\u7279\u5F81' : '\u9000\u51FA\u7801 ' + input.exitCode, false, 'low');
}
