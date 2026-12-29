import type {RecoveryState, RelayEvidence, RelayRequest, Signal} from './types.js';

const denied = /(?<![\w.])40[13](?!\w|\.\d)|\b(?:(?:authentication|auth)[_ -](?:failed|failure|error)|invalid[_ -]api[_ -]?key|unauthorized|forbidden|(?:permission|access)[_ -]denied)\b|认证失败|权限不足|拒绝访问/i;
const quota = /insufficient[_ ]quota|quota[_ ](?:exceeded|exhausted)|exceeded (?:your )?(?:current )?quota|billing[_ ](?:hard[_ ])?limit|insufficient credits|(?:配额|额度|余额)(?:已)?(?:用尽|耗尽|不足|超限)/i;
const rate = /\b(?:http(?:\/\d\.\d)?|status(?: code)?|error|code)\s*[:=]?\s*429\b|^\s*429\b|too many requests|rate[_ -]?limit(?:ed|[_ ]exceeded)?\b|触发限流/im;
const provider = /(?:provider|model|executor|upstream|模型|执行器|供应商).{0,32}(?:error|failed|unavailable|timeout|失败|报错|超时|不可用|5\d\d)|\bHTTP\s+5\d\d\b/i;
const tests = /tests?[_ -](?:failed|failure)|failed tests?|assertionerror|测试失败|断言失败/i;

export function classifySignal(run:RecoveryState['latestRun'], evidence:RelayEvidence):Signal {
  const result = assessSignal(run,evidence);
  return result === 'tool_loop' || result === 'test_failure' || result === 'mixed' ? 'other' : result;
}

export function assessSignal(run:RecoveryState['latestRun'], evidence:RelayEvidence, input?:RelayRequest):Signal | 'tool_loop' | 'test_failure' | 'mixed' {
  if (!run || run.id !== evidence.runId || !['failed','cancelled','running','stopping','unknown'].includes(run.status)) return 'other';
  const {error, previousError = '', attempts} = evidence;
  // 请求提示只能收紧判断，不能凭客户端上报的 429 触发自动执行。
  const context = [error,evidence.signal,input?.signal].join('\n');
  if (denied.test(context) || (attempts >= 2 && denied.test(previousError))) return 'mixed';
  if (quota.test(context)) return 'quota_exceeded';
  if (/tool[_ -]loop|工具循环/i.test(context)) return 'tool_loop';
  if (tests.test(context) || evidence.failedTestCommands?.length || input?.failedTestCommands?.length) {
    return attempts >= 2 && tests.test(previousError) ? 'test_failure_repeated' : 'test_failure';
  }
  if (['agent.unresponsive','stalled','suspected'].includes(evidence.health ?? '') || evidence.signal === 'stalled') return 'stalled';
  if (/\bstalled\b/i.test(context)) return 'mixed';
  if (run.status !== 'failed' || run.exitCode === 0) return 'other';
  if (rate.test(error) || run.exitCode === 429) {
    return provider.test(context) || /\bprovider_error_repeated\b/i.test(context) ? 'mixed' : 'rate_limit';
  }
  if (attempts >= 2 && provider.test(error) && provider.test(previousError)) return 'provider_error_repeated';
  return 'other';
}
