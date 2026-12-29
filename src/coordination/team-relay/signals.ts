import type {RecoveryState, RelayEvidence, Signal} from './types.js';

const quota = /insufficient[_ ]quota|quota[_ ](?:exceeded|exhausted)|exceeded (?:your )?(?:current )?quota|billing[_ ]hard[_ ]limit|insufficient credits|(?:配额|额度|余额)(?:已)?(?:用尽|耗尽|不足|超限)/i;
const rate = /\b(?:http(?:\/\d\.\d)?|status(?: code)?|error|code)\s*[:=]?\s*429\b|^\s*429\b|too many requests|rate[_ -]?limit(?:ed|[_ ]exceeded)?\b|触发限流/im;
const provider = /(?:provider|model|executor|upstream|模型|执行器|供应商).{0,32}(?:error|failed|unavailable|timeout|失败|报错|超时|不可用|5\d\d)|\bHTTP\s+5\d\d\b/i;
const tests = /tests? failed|failed tests?|assertionerror|测试失败|断言失败/i;

export function classifySignal(run:RecoveryState['latestRun'], evidence:RelayEvidence):Signal {
  if (!run || run.id !== evidence.runId || !['failed','cancelled','running','stopping','unknown'].includes(run.status)) return 'other';
  if (['agent.unresponsive','stalled','suspected'].includes(evidence.health ?? '')) return 'stalled';
  if (run.status !== 'failed' || run.exitCode === 0) return 'other';
  const {error, previousError = '', attempts} = evidence;
  if (quota.test(error)) return 'quota_exceeded';
  if (tests.test(error)) return attempts >= 2 && tests.test(previousError) ? 'test_failure_repeated' : 'other';
  if (rate.test(error) || run.exitCode === 429) return 'rate_limit';
  if (attempts >= 2 && provider.test(error) && provider.test(previousError)) return 'provider_error_repeated';
  return 'other';
}
