import type { Provider } from './external-usage.js';

type Fields = Record<string, unknown>;
export function fields(value: unknown): Fields {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Fields : {};
}
function time(value: unknown): number {
  if (typeof value === 'number' && Number.isSafeInteger(value)) return value < 1e11 ? value * 1000 : value;
  return typeof value === 'string' && /^\d{4}-\d\d-\d\dT/.test(value) ? Date.parse(value) : NaN;
}
function count(value: unknown): number {
  if (value == null) return 0;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0 || value > 1e10) throw new Error();
  return value;
}
function identity(value: unknown) {
  return typeof value === 'string' && value.length <= 256 ? value : '';
}

type Tokens = { input: number; output: number; cached: number };
function codex(value: unknown): Tokens | undefined {
  const u = fields(value);
  if (u.input_tokens == null && u.output_tokens == null) return;
  const input = count(u.input_tokens), cached = count(u.cached_input_tokens ?? u.cache_read_input_tokens);
  if (cached > input) throw new Error();
  return { input, output: count(u.output_tokens), cached };
}
function signature(u?: Tokens) {
  return u ? `${u.input},${u.output},${u.cached}` : '';
}
const labels = new Map([['five_hour', '5 小时'], ['seven_day', '7 天'], ['seven_day_opus', '7 天 · Opus'], ['seven_day_sonnet', '7 天 · Sonnet']]);

export class Usage {
  partial = false;
  failed = false;
  private messages = new Map<string, Tokens & { at: number }>();
  private windows = new Map<string, Provider['windows'][number]>();
  constructor(readonly id: Provider['id'], readonly start: number, readonly now: number) {}

  private observe(key: string, label: string, percent: unknown, reset: unknown, at: number) {
    if (!Number.isFinite(at) || at > this.now || typeof percent !== 'number' || !Number.isFinite(percent) || percent < 0 || percent > 100) return;
    const end = time(reset);
    if (reset != null && !(end > this.now && end <= at + 32 * 86400000)) return;
    if (reset == null && this.now - at > 3600000) return;
    const observedAt = new Date(at).toISOString();
    if ((this.windows.get(key)?.observedAt ?? '') > observedAt) return;
    this.windows.set(key, { label, usedPercent: Math.round(percent * 100) / 100,
      resetAt: reset == null ? null : new Date(end).toISOString(), observedAt });
  }

  private record(key: string, at: number, tokens: Tokens) {
    if (!Number.isFinite(at)) {
      this.partial = true;
      return;
    }
    if (at > this.now || tokens.input + tokens.output === 0) return;
    const old = this.messages.get(key);
    if (!old) {
      if (this.messages.size >= 50000) {
        this.partial = true;
        return;
      }
      this.messages.set(key, { ...tokens, at });
      return;
    }
    // Streamed assistant fragments can carry successively corrected usage.
    old.at = Math.min(old.at, at);
    old.input = Math.max(old.input - old.cached, tokens.input - tokens.cached) + Math.max(old.cached, tokens.cached);
    old.cached = Math.max(old.cached, tokens.cached);
    old.output = Math.max(old.output, tokens.output);
  }

  transcript(truncated: boolean) {
    let previous: Tokens | undefined;
    const snapshots = new Set<string>();
    return (row: Fields) => {
      const m = fields(row.message);
      const at = time(row.timestamp ?? m.timestamp);
      if (this.id === 'codex') {
        const p = fields(row.payload);
        if (row.type !== 'event_msg' || p.type !== 'token_count') return;
        const limits = fields(p.rate_limits);
        if (limits.limit_id == null || limits.limit_id === 'codex') {
          for (const key of ['primary', 'secondary']) {
            const w = fields(limits[key]);
            const minutes = w.window_minutes;
            const label = typeof minutes === 'number' && Number.isInteger(minutes) && minutes > 0 && minutes <= 44640
              ? minutes % 1440 === 0 ? `${minutes / 1440} 天` : minutes % 60 === 0 ? `${minutes / 60} 小时` : `${minutes} 分钟`
              : key === 'primary' ? '主窗口' : '次窗口';
            this.observe(key, label, w.used_percent, w.resets_at, at);
          }
        }
        const info = fields(p.info);
        const total = codex(info.total_token_usage), last = codex(info.last_token_usage);
        const base = previous;
        if (total) {
          const key = signature(total);
          if (key === signature(base) || snapshots.has(key)) return;
          snapshots.add(key);
          previous = total;
        } else if (base && last) {
          previous = { input: base.input + last.input, output: base.output + last.output, cached: base.cached + last.cached };
        }
        let delta = last;
        if (!delta && total) {
          if (!base && truncated) return;
          const input = total.input - (base?.input ?? 0), output = total.output - (base?.output ?? 0);
          const cached = total.cached - (base?.cached ?? 0);
          if (input < 0 || output < 0 || cached < 0 || cached > input) {
            this.partial = true;
            previous = base;
            return;
          }
          delta = { input, output, cached };
        }
        // A fork can replay the original events under a different session ID.
        if (delta) this.record(`${at}:${signature(total ?? delta)}`, at, delta);
        return;
      }
      if (this.id === 'claude' && row.type === 'rate_limit_event') {
        const r = fields(row.rate_limit_info);
        const key = identity(r.rateLimitType ?? r.rate_limit_type), label = labels.get(key);
        const u = r.utilization;
        if (label && typeof u === 'number' && u >= 0 && u <= 1) this.observe(key, label, u * 100, r.resetsAt ?? r.resets_at, at);
        return;
      }
      const claude = this.id === 'claude';
      if (claude ? row.type !== 'assistant' || (m.role != null && m.role !== 'assistant') : row.type !== 'message' || m.role !== 'assistant') return;
      if (!m.usage) return;
      const u = fields(m.usage);
      const cached = claude ? count(u.cache_read_input_tokens) + count(u.cache_creation_input_tokens)
        : count(u.cacheRead) + count(u.cacheWrite);
      const tokens = { input: count(claude ? u.input_tokens : u.input) + cached, output: count(claude ? u.output_tokens : u.output), cached };
      const id = claude ? identity(m.id) || identity(row.requestId) || identity(row.uuid) : identity(m.responseId) || identity(m.id) || identity(row.id);
      this.record(id ? `id:${id}` : `${at}:${signature(tokens)}`, at, tokens);
    };
  }

  openCode(row: Fields) {
    if (row.role !== 'assistant') return;
    const u = fields(row.tokens), cache = fields(u.cache);
    const cached = count(cache.read) + count(cache.write);
    const tokens = { input: count(u.input) + cached, output: count(u.output) + count(u.reasoning), cached };
    const at = time(fields(row.time).created ?? row.time_created);
    this.record(identity(row.id) || `${at}:${signature(tokens)}`, at, tokens);
  }

  result(): Omit<Provider, 'name'> {
    let input = 0, output = 0, cached = 0, requests = 0, latest = 0;
    for (const m of this.messages.values()) {
      if (m.at < this.start) continue;
      input += m.input;
      output += m.output;
      cached += m.cached;
      requests++;
      latest = Math.max(latest, m.at);
    }
    const windows = [...this.windows.values()];
    const hasData = requests > 0 || windows.length > 0;
    const status = this.failed && !hasData ? 'error' : this.partial || this.failed ? 'partial' : hasData ? 'ok' : 'empty';
    const note = [status === 'error' ? '本机来源读取失败。' : status === 'partial' ? '扫描不完整，部分文件或记录已跳过。' : '',
      requests ? '本机输入含缓存读写，按去重后的用量记录计次。' : '所选日期暂无可用本机 Token 记录。',
      windows.length ? '额度为独立的历史观测，可能来自不同账号，以采集时间为准。' : '无可信额度快照。'].join('');
    return { id: this.id, status, input: requests ? input : null, output: requests ? output : null,
      cached: requests ? cached : null, total: requests ? input + output : null, requests: requests || null,
      updatedAt: latest ? new Date(latest).toISOString() : null, windows, note };
  }
}
