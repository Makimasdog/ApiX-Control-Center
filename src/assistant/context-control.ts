/**
 * context-control.ts - 上下文控制面板：占比分解、费用估计、@引用/固定、历史排除、自定义项目规则与预算截断
 *
 * 所属层级：助手层 - 上下文管理
 * 设计要点：
 *   1. 严格项目隔离：所有引用、排除和自定义规则均绑定 project_id + session_id。
 *   2. 必要规则保护：required=1 的项目规则与系统/契约/审批事件不可禁用、删除或排除。
 *   3. 私密与系统指令保护：返回给前端的注入预览不泄露完整系统提示原文，敏感内容统一脱敏。
 *   4. 真实影响下一轮请求：applyContextBudget 在 assemble 阶段真实过滤/截断并注入有效内容。
 */
import { createHash, randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { relative, resolve, sep } from 'node:path';
import type { Store } from '../coordination/contracts.js';
import { ensureModuleSchema } from '../infrastructure/schema.js';
import { projectPath } from './assistant-tools.js';
import { estimateTokens, type ContextEvent } from './assistant-context.js';
import { sensitiveMemory } from './project-memory.js';
import { redact } from './tool-governance.js';

export type ContextRefKind = 'file' | 'directory' | 'git_commit';

export interface ContextPinRow {
  id: string;
  session_id: string;
  project_id: string;
  kind: ContextRefKind;
  target: string;
  label: string;
  sha256: string | null;
  content_preview: string;
  pinned: number;
  created_at: string;
  updated_at: string;
}

export interface ProjectRuleRow {
  id: string;
  project_id: string;
  title: string;
  content: string;
  required: number;
  enabled: number;
  created_at: string;
  updated_at: string;
}

export interface TruncatedItem {
  category: 'files' | 'history' | 'memory' | 'skills' | 'rules';
  id: string;
  label: string;
  reason: 'budget_exceeded' | 'max_item_bytes' | 'excluded';
  originalTokens: number;
  keptTokens: number;
}

export interface ResolvedContextRef {
  id: string;
  kind: ContextRefKind;
  target: string;
  label: string;
  pinned: boolean;
  sha256: string | null;
  content: string;
  bytes: number;
  tokens: number;
  truncated: boolean;
  protectedNotice?: string;
}

/** 必要事件类型：包含验收契约、审批记录、安全中断和系统约束，不可排除 */
export const PROTECTED_EVENT_KINDS = new Set([
  'verification_contract',
  'verification_evidence',
  'request',
  'request_answer',
  'intent_confirmed',
  'delivery_accepted',
  'delivery_changes_requested',
  'restart_interrupted',
  'process_unknown',
  'memory_edited',
  'task_started',
  'compacted',
]);

const SKIP_DIRS = new Set(['node_modules', '.git', 'dist', '.tmp', '.agents', 'coverage', '.next', 'out']);
const MAX_REF_FILE_BYTES = 16 * 1024;
const MAX_DIR_ENTRIES = 60;
const MAX_GIT_DIFF_BYTES = 12 * 1024;
const MAX_CANDIDATES = 40;
const MAX_PINS_PER_SESSION = 30;
const MAX_RULES_PER_PROJECT = 30;

// 参考单价（未配置供应商费率时使用，仅作估算展示）
const DEFAULT_PRICING = {
  currency: 'CNY',
  inputRatePerMillion: 2,
  outputRatePerMillion: 8,
  source: 'default_reference',
};

function safeText(raw: string): string {
  if (!raw) return '';
  const cleaned = redact(raw, false);
  const value = typeof cleaned === 'string' ? cleaned : raw;
  return sensitiveMemory(value) ? '[疑似敏感内容已隐藏，不向界面明文展示]' : value;
}

function sha256(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

function isProtectedEvent(event: Pick<ContextEvent, 'role' | 'kind'>): boolean {
  return event.role === 'system' || PROTECTED_EVENT_KINDS.has(event.kind);
}

function gitEnv() {
  const clean: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (!/^GIT_/i.test(k)) clean[k] = v;
  }
  return {
    ...clean,
    GIT_TERMINAL_PROMPT: '0',
    GIT_ALLOW_PROTOCOL: '',
    GIT_LITERAL_PATHSPECS: '1',
  };
}

function runGitReadOnly(root: string, args: string[]): string {
  return execFileSync(
    'git',
    ['--no-optional-locks', '-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null', '-c', 'core.quotepath=false', ...args],
    { cwd: root, env: gitEnv(), timeout: 8000, encoding: 'utf8', maxBuffer: 512 * 1024 },
  );
}

function normalizeRelPath(input: unknown): string {
  const rel = String(input ?? '').trim().replaceAll('\\', '/').replace(/^\.\//, '');
  if (!rel || rel.length > 512 || /[\0\r\n]/.test(rel)) {
    throw new Error('路径无效');
  }
  if (rel.startsWith('/') || /^[a-zA-Z]:/.test(rel) || rel.split('/').some(p => p === '..' || p.toLowerCase() === '.git')) {
    throw new Error('路径越界或包含受保护目录');
  }
  return rel;
}

function validateGitTarget(input: unknown): string {
  const value = String(input ?? '').trim();
  if (!/^(?:[a-fA-F0-9]{4,40}|HEAD(?:~\d{1,3})?)$/.test(value)) {
    throw new Error('Git 提交引用无效，仅支持提交哈希或 HEAD');
  }
  return value;
}

export function resolveContextReference(
  root: string,
  kind: ContextRefKind,
  target: string,
): { label: string; sha256: string | null; content: string; truncated: boolean; protectedNotice?: string } {
  if (!root || !existsSync(root)) {
    throw new Error('项目目录不可访问');
  }
  const realRoot = realpathSync.native(root);

  if (kind === 'file') {
    const rel = normalizeRelPath(target);
    const full = projectPath(realRoot, rel, false);
    const st = statSync(full);
    if (!st.isFile()) throw new Error('目标不是普通文件');
    const buf = readFileSync(full);
    const truncated = buf.byteLength > MAX_REF_FILE_BYTES;
    const raw = buf.subarray(0, MAX_REF_FILE_BYTES).toString('utf8');
    if (sensitiveMemory(raw)) {
      return {
        label: rel,
        sha256: sha256(buf.toString('utf8')),
        content: '[文件包含疑似密钥或敏感信息，已保护隐藏]',
        truncated: false,
        protectedNotice: '敏感内容已拦截',
      };
    }
    return {
      label: rel,
      sha256: sha256(buf.toString('utf8')),
      content: raw,
      truncated,
    };
  }

  if (kind === 'directory') {
    const rel = target.trim() === '.' ? '.' : normalizeRelPath(target);
    const full = projectPath(realRoot, rel, false);
    const st = statSync(full);
    if (!st.isDirectory()) throw new Error('目标不是目录');
    const entries = readdirSync(full, { withFileTypes: true })
      .filter(e => !SKIP_DIRS.has(e.name) && !e.name.startsWith('.env'))
      .sort((a, b) => Number(b.isDirectory()) - Number(a.isDirectory()) || a.name.localeCompare(b.name));
    const truncated = entries.length > MAX_DIR_ENTRIES;
    const lines = entries.slice(0, MAX_DIR_ENTRIES).map(e => (e.isDirectory() ? `${e.name}/` : e.name));
    const content = `目录 ${rel}（共 ${entries.length} 项${truncated ? `，展示前 ${MAX_DIR_ENTRIES} 项` : ''}）：\n` + lines.join('\n');
    return { label: rel, sha256: sha256(content), content, truncated };
  }

  // git_commit（不输出 Author 邮箱，避免被敏感信息正则误拦截）
  const commit = validateGitTarget(target);
  const raw = runGitReadOnly(realRoot, ['show', '--format=commit %H%nDate: %ad%nSubject: %s%n', '--date=short', '--stat', '--patch', '--no-color', commit]);
  const truncated = Buffer.byteLength(raw, 'utf8') > MAX_GIT_DIFF_BYTES;
  const sliced = truncated ? Buffer.from(raw, 'utf8').subarray(0, MAX_GIT_DIFF_BYTES).toString('utf8') + '\n...[Git 补丁已按预算截断]' : raw;
  const hashLine = runGitReadOnly(realRoot, ['rev-parse', commit]).trim();
  const subject = runGitReadOnly(realRoot, ['log', '-1', '--pretty=%s', commit]).trim().slice(0, 80);
  if (sensitiveMemory(sliced)) {
    return {
      label: `${hashLine.slice(0, 7)} ${subject}`.trim(),
      sha256: hashLine,
      content: '[Git 提交内容包含疑似敏感信息，已保护隐藏]',
      truncated: false,
      protectedNotice: '敏感内容已拦截',
    };
  }
  return {
    label: `${hashLine.slice(0, 7)} ${subject}`.trim(),
    sha256: hashLine,
    content: sliced,
    truncated,
  };
}

export function listContextCandidates(root: string, kind: ContextRefKind, query = ''): { items: { kind: ContextRefKind; target: string; label: string; detail?: string }[]; error?: string } {
  if (!root || !existsSync(root)) return { items: [], error: '项目目录不可访问' };
  const realRoot = realpathSync.native(root);
  const q = query.trim().toLowerCase();

  if (kind === 'git_commit') {
    try {
      const out = runGitReadOnly(realRoot, ['log', '-n', '20', '--pretty=format:%H%x09%h%x09%ad%x09%an%x09%s', '--date=short']);
      const items = out
        .split(/\r?\n/)
        .filter(Boolean)
        .map(line => {
          const [full, short, date, author, subject] = line.split('\t');
          return {
            kind: 'git_commit' as const,
            target: full || short || '',
            label: `${short ?? ''} ${subject ?? ''}`.trim(),
            detail: [date, author].filter(Boolean).join(' · '),
          };
        })
        .filter(item => !q || item.target.toLowerCase().includes(q) || item.label.toLowerCase().includes(q) || (item.detail ?? '').toLowerCase().includes(q))
        .slice(0, MAX_CANDIDATES);
      return { items };
    } catch {
      return { items: [], error: '当前项目不是 Git 仓库或无法读取提交记录' };
    }
  }

  const found: { kind: ContextRefKind; target: string; label: string; detail?: string }[] = [];
  const walk = (dir: string, depth: number) => {
    if (depth > 4 || found.length >= MAX_CANDIDATES * 3) return;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (SKIP_DIRS.has(entry.name) || entry.name.startsWith('.env')) continue;
      const full = resolve(dir, entry.name);
      const rel = relative(realRoot, full).split(sep).join('/');
      if (!rel || rel.startsWith('..')) continue;
      if (entry.isDirectory()) {
        if (kind === 'directory' && (!q || rel.toLowerCase().includes(q))) {
          found.push({ kind: 'directory', target: rel, label: `${rel}/`, detail: '目录' });
        }
        walk(full, depth + 1);
      } else if (entry.isFile() && kind === 'file') {
        if (!q || rel.toLowerCase().includes(q)) {
          found.push({ kind: 'file', target: rel, label: rel, detail: '文件' });
        }
      }
      if (found.length >= MAX_CANDIDATES * 3) return;
    }
  };
  if (kind === 'directory' && (!q || '.'.includes(q) || 'root'.includes(q))) {
    found.push({ kind: 'directory', target: '.', label: './（项目根目录）', detail: '目录' });
  }
  walk(realRoot, 0);
  return { items: found.slice(0, MAX_CANDIDATES) };
}

export function estimateContextCost(
  inputTokens: number,
  windowTokens: number,
  pricing?: { currency?: string; inputRatePerMillion?: number; outputRatePerMillion?: number; source?: string } | null,
) {
  const rate = {
    currency: pricing?.currency ?? DEFAULT_PRICING.currency,
    inputRatePerMillion: Number.isFinite(pricing?.inputRatePerMillion) ? Number(pricing!.inputRatePerMillion) : DEFAULT_PRICING.inputRatePerMillion,
    outputRatePerMillion: Number.isFinite(pricing?.outputRatePerMillion) ? Number(pricing!.outputRatePerMillion) : DEFAULT_PRICING.outputRatePerMillion,
    source: pricing?.source ?? DEFAULT_PRICING.source,
  };
  const estimatedInputCost = Number(((Math.max(0, inputTokens) / 1_000_000) * rate.inputRatePerMillion).toFixed(6));
  // 按输出 1024 Token 估算一轮典型回复附加成本，仅作预算参考
  const typicalOutputTokens = 1024;
  const estimatedTurnCost = Number((estimatedInputCost + (typicalOutputTokens / 1_000_000) * rate.outputRatePerMillion).toFixed(6));
  return {
    estimated: true,
    currency: rate.currency,
    inputRatePerMillion: rate.inputRatePerMillion,
    outputRatePerMillion: rate.outputRatePerMillion,
    source: rate.source,
    estimatedInputCost,
    estimatedTurnCost,
    typicalOutputTokens,
    windowTokens,
    note: rate.source === 'default_reference' ? '按默认参考单价估算，不作为实际账单' : '按已配置费率估算，不作为实际账单',
  };
}

/**
 * 预算截断：
 * 必要规则与系统指令永不截断；其次保留固定引用（pinned）与最新事件；
 * 超出 targetTokens 时按「非固定引用 → 旧历史」顺序截断并记录原因。
 */
export function applyContextBudget<T extends ContextEvent>(input: {
  targetTokens: number;
  baseTokens: number;
  rules: ProjectRuleRow[];
  refs: ResolvedContextRef[];
  history: T[];
  excludedIds: Set<number>;
}): {
  activeRules: ProjectRuleRow[];
  activeRefs: ResolvedContextRef[];
  activeHistory: T[];
  truncatedItems: TruncatedItem[];
  excludedCount: number;
} {
  const truncatedItems: TruncatedItem[] = [];
  let remaining = Math.max(0, input.targetTokens - input.baseTokens);

  // 1. 自定义项目规则：required 永远保留，非必要规则在超出预算时按序截断
  const activeRules: ProjectRuleRow[] = [];
  const requiredRules = input.rules.filter(r => r.enabled && r.required);
  const optionalRules = input.rules.filter(r => r.enabled && !r.required);
  for (const r of requiredRules) {
    activeRules.push(r);
    remaining = Math.max(0, remaining - estimateTokens(r.content + r.title));
  }
  for (const r of optionalRules) {
    const t = estimateTokens(r.content + r.title);
    if (t <= remaining) {
      activeRules.push(r);
      remaining -= t;
    } else {
      truncatedItems.push({ category: 'rules', id: r.id, label: r.title, reason: 'budget_exceeded', originalTokens: t, keptTokens: 0 });
    }
  }

  // 2. 固定引用优先于非固定引用
  const sortedRefs = [...input.refs].sort((a, b) => Number(b.pinned) - Number(a.pinned));
  const activeRefs: ResolvedContextRef[] = [];
  for (const ref of sortedRefs) {
    if (ref.tokens <= remaining) {
      activeRefs.push(ref);
      remaining -= ref.tokens;
      if (ref.truncated) {
        truncatedItems.push({ category: 'files', id: ref.id, label: ref.label, reason: 'max_item_bytes', originalTokens: ref.tokens, keptTokens: ref.tokens });
      }
    } else if (ref.pinned && remaining >= 200) {
      // 固定引用尽量保留头段摘要，保证核心上下文不完全消失
      const keepChars = Math.max(120, Math.floor(remaining * 2.5));
      const keptContent = ref.content.slice(0, keepChars) + '\n...[固定引用已按预算截断]';
      const keptTokens = estimateTokens(keptContent);
      activeRefs.push({ ...ref, content: keptContent, bytes: Buffer.byteLength(keptContent, 'utf8'), tokens: keptTokens, truncated: true });
      truncatedItems.push({ category: 'files', id: ref.id, label: ref.label, reason: 'budget_exceeded', originalTokens: ref.tokens, keptTokens });
      remaining = Math.max(0, remaining - keptTokens);
    } else {
      truncatedItems.push({ category: 'files', id: ref.id, label: ref.label, reason: 'budget_exceeded', originalTokens: ref.tokens, keptTokens: 0 });
    }
  }

  // 3. 过滤用户排除的非必要历史事件
  let excludedCount = 0;
  const visibleHistory: T[] = [];
  for (const ev of input.history) {
    if (input.excludedIds.has(ev.id) && !isProtectedEvent(ev)) {
      excludedCount++;
      truncatedItems.push({
        category: 'history',
        id: String(ev.id),
        label: `#${ev.id} ${ev.kind}`,
        reason: 'excluded',
        originalTokens: estimateTokens(ev.body),
        keptTokens: 0,
      });
      continue;
    }
    visibleHistory.push(ev);
  }

  // 4. 若历史仍超预算，从最旧的非必要事件开始截断（至少保留最后 2 条）
  const activeHistory = [...visibleHistory];
  const historyTokens = () => activeHistory.reduce((sum, ev) => sum + estimateTokens(ev.body), 0);
  if (historyTokens() > remaining && activeHistory.length > 2) {
    const keepFrom = new Set<number>(activeHistory.slice(-2).map(e => e.id));
    let total = historyTokens();
    const dropped = new Set<number>();
    for (const ev of activeHistory) {
      if (total <= remaining) break;
      if (keepFrom.has(ev.id) || isProtectedEvent(ev)) continue;
      const t = estimateTokens(ev.body);
      dropped.add(ev.id);
      total -= t;
      truncatedItems.push({ category: 'history', id: String(ev.id), label: `#${ev.id} ${ev.kind}`, reason: 'budget_exceeded', originalTokens: t, keptTokens: 0 });
    }
    if (dropped.size) {
      return {
        activeRules,
        activeRefs,
        activeHistory: activeHistory.filter(e => !dropped.has(e.id)),
        truncatedItems,
        excludedCount,
      };
    }
  }

  return { activeRules, activeRefs, activeHistory, truncatedItems, excludedCount };
}

export function createContextControl(store: Store) {
  const { db, row, rows, now } = store;
  ensureModuleSchema(db, 'assistant-context-control');

  function assertSessionProject(sessionId: string, projectId?: string) {
    const s = row<{ id: string; project_id: string }>('SELECT id,project_id FROM assistant_sessions WHERE id=? AND archived_at IS NULL AND deleted_at IS NULL', sessionId);
    if (!s) throw new Error('对话不存在或已归档/删除');
    if (projectId && s.project_id !== projectId) throw new Error('项目隔离校验失败：无权跨项目操作上下文');
    return s;
  }

  function listPins(sessionId: string, projectId: string): ContextPinRow[] {
    return rows<ContextPinRow>('SELECT * FROM assistant_context_pins WHERE session_id=? AND project_id=? ORDER BY pinned DESC, updated_at DESC', sessionId, projectId);
  }

  function resolvePins(sessionId: string, projectId: string, root: string): ResolvedContextRef[] {
    const pins = listPins(sessionId, projectId);
    const out: ResolvedContextRef[] = [];
    for (const pin of pins) {
      try {
        const resolved = resolveContextReference(root, pin.kind, pin.target);
        out.push({
          id: pin.id,
          kind: pin.kind,
          target: pin.target,
          label: resolved.label,
          pinned: pin.pinned === 1,
          sha256: resolved.sha256,
          content: resolved.content,
          bytes: Buffer.byteLength(resolved.content, 'utf8'),
          tokens: estimateTokens(resolved.content),
          truncated: resolved.truncated,
          ...(resolved.protectedNotice ? { protectedNotice: resolved.protectedNotice } : {}),
        });
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        out.push({
          id: pin.id,
          kind: pin.kind,
          target: pin.target,
          label: pin.label,
          pinned: pin.pinned === 1,
          sha256: pin.sha256,
          content: `[引用暂时不可读：${msg}]`,
          bytes: 0,
          tokens: 16,
          truncated: false,
        });
      }
    }
    return out;
  }

  function upsertPin(sessionId: string, projectId: string, root: string, input: { kind: unknown; target: unknown; pinned?: unknown }) {
    assertSessionProject(sessionId, projectId);
    const kind = String(input.kind ?? '') as ContextRefKind;
    if (!['file', 'directory', 'git_commit'].includes(kind)) throw new Error('引用类型无效，仅支持 file / directory / git_commit');
    const target = String(input.target ?? '').trim();
    if (!target) throw new Error('引用目标不能为空');
    const existing = row<ContextPinRow>('SELECT * FROM assistant_context_pins WHERE session_id=? AND kind=? AND target=?', sessionId, kind, target);
    if (!existing) {
      const count = row<{ n: number }>('SELECT COUNT(*) AS n FROM assistant_context_pins WHERE session_id=?', sessionId)?.n ?? 0;
      if (count >= MAX_PINS_PER_SESSION) throw new Error(`单个会话最多保留 ${MAX_PINS_PER_SESSION} 个上下文引用`);
    }
    const resolved = resolveContextReference(root, kind, target);
    const pinned = input.pinned === undefined ? 1 : Number(Boolean(input.pinned));
    const ts = now();
    const preview = safeText(resolved.content.slice(0, 600));
    if (existing) {
      db.prepare('UPDATE assistant_context_pins SET label=?, sha256=?, content_preview=?, pinned=?, updated_at=? WHERE id=? AND project_id=?')
        .run(resolved.label, resolved.sha256, preview, pinned, ts, existing.id, projectId);
      return row<ContextPinRow>('SELECT * FROM assistant_context_pins WHERE id=?', existing.id)!;
    }
    const id = randomUUID();
    db.prepare('INSERT INTO assistant_context_pins(id,session_id,project_id,kind,target,label,sha256,content_preview,pinned,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)')
      .run(id, sessionId, projectId, kind, target, resolved.label, resolved.sha256, preview, pinned, ts, ts);
    return row<ContextPinRow>('SELECT * FROM assistant_context_pins WHERE id=?', id)!;
  }

  function removePin(sessionId: string, projectId: string, pinId: string) {
    assertSessionProject(sessionId, projectId);
    const res = db.prepare('DELETE FROM assistant_context_pins WHERE id=? AND session_id=? AND project_id=?').run(pinId, sessionId, projectId);
    if (!res.changes) throw new Error('引用不存在或不属于当前会话');
    return { deleted: true, id: pinId };
  }

  function listExcludedIds(sessionId: string, projectId: string): Set<number> {
    return new Set(rows<{ event_id: number }>('SELECT event_id FROM assistant_context_exclusions WHERE session_id=? AND project_id=?', sessionId, projectId).map(r => r.event_id));
  }

  function setExcluded(sessionId: string, projectId: string, eventId: number, excluded: boolean) {
    assertSessionProject(sessionId, projectId);
    const id = Number(eventId);
    if (!Number.isSafeInteger(id) || id < 1) throw new Error('事件 ID 无效');
    const ev = row<ContextEvent>('SELECT id,role,kind,body FROM assistant_events WHERE id=? AND session_id=?', id, sessionId);
    if (!ev) throw new Error('历史事件不存在或不属于当前会话');
    if (excluded && isProtectedEvent(ev)) {
      throw new Error('必要规则、系统指令、契约与审批记录不可排除');
    }
    if (excluded) {
      db.prepare('INSERT OR IGNORE INTO assistant_context_exclusions(session_id,project_id,event_id,created_at) VALUES (?,?,?,?)').run(sessionId, projectId, id, now());
    } else {
      db.prepare('DELETE FROM assistant_context_exclusions WHERE session_id=? AND project_id=? AND event_id=?').run(sessionId, projectId, id);
    }
    return { eventId: id, excluded, excludedIds: [...listExcludedIds(sessionId, projectId)] };
  }

  function listRules(projectId: string): ProjectRuleRow[] {
    return rows<ProjectRuleRow>('SELECT * FROM assistant_project_rules WHERE project_id=? ORDER BY required DESC, updated_at DESC', projectId);
  }

  function saveRule(projectId: string, input: { id?: unknown; title: unknown; content: unknown; required?: unknown; enabled?: unknown }) {
    if (!row('SELECT id FROM projects WHERE id=?', projectId)) throw new Error('项目不存在');
    const id = input.id ? String(input.id).trim() : '';
    const existing = id ? row<ProjectRuleRow>('SELECT * FROM assistant_project_rules WHERE id=? AND project_id=?', id, projectId) : undefined;
    if (id && !existing) throw new Error('规则不存在或不属于当前项目');
    const title = String(input.title ?? existing?.title ?? '').trim();
    const content = String(input.content ?? existing?.content ?? '').trim();
    if (!title || title.length > 120) throw new Error('规则标题需为 1–120 字符');
    if (!content || content.length > 4000) throw new Error('规则正文需为 1–4000 字符');
    if (sensitiveMemory(title + '\n' + content)) throw new Error('项目规则不能包含密钥、密码或敏感信息');
    // 必要规则一旦建立不允许降级为非必要或禁用
    const required = existing?.required === 1 ? 1 : Number(Boolean(input.required));
    const enabled = required === 1 ? 1 : input.enabled === undefined ? (existing?.enabled ?? 1) : Number(Boolean(input.enabled));
    const dup = row<{ id: string }>('SELECT id FROM assistant_project_rules WHERE project_id=? AND title=?', projectId, title);
    if (dup && dup.id !== existing?.id) throw new Error('当前项目已存在同名规则');
    const ts = now();
    if (existing) {
      db.prepare('UPDATE assistant_project_rules SET title=?, content=?, required=?, enabled=?, updated_at=? WHERE id=? AND project_id=?')
        .run(title, content, required, enabled, ts, existing.id, projectId);
      return row<ProjectRuleRow>('SELECT * FROM assistant_project_rules WHERE id=?', existing.id)!;
    }
    const count = row<{ n: number }>('SELECT COUNT(*) AS n FROM assistant_project_rules WHERE project_id=?', projectId)?.n ?? 0;
    if (count >= MAX_RULES_PER_PROJECT) throw new Error(`单个项目最多创建 ${MAX_RULES_PER_PROJECT} 条自定义规则`);
    const newId = randomUUID();
    db.prepare('INSERT INTO assistant_project_rules(id,project_id,title,content,required,enabled,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?)')
      .run(newId, projectId, title, content, required, enabled, ts, ts);
    return row<ProjectRuleRow>('SELECT * FROM assistant_project_rules WHERE id=?', newId)!;
  }

  function removeRule(projectId: string, ruleId: string) {
    const existing = row<ProjectRuleRow>('SELECT * FROM assistant_project_rules WHERE id=? AND project_id=?', ruleId, projectId);
    if (!existing) throw new Error('规则不存在或不属于当前项目');
    if (existing.required === 1) throw new Error('必要规则不可删除或排除');
    db.prepare('DELETE FROM assistant_project_rules WHERE id=? AND project_id=?').run(ruleId, projectId);
    return { deleted: true, id: ruleId };
  }

  function buildHistoryItems(sessionId: string, projectId: string, events: ContextEvent[]) {
    const excluded = listExcludedIds(sessionId, projectId);
    return events.slice(-40).map(ev => {
      let summary = '';
      try {
        const parsed = JSON.parse(ev.body) as Record<string, unknown>;
        summary = String(parsed.content ?? parsed.tool ?? parsed.error ?? parsed.message ?? ev.kind).slice(0, 120);
      } catch {
        summary = ev.body.slice(0, 120);
      }
      const protectedItem = isProtectedEvent(ev);
      return {
        id: ev.id,
        role: ev.role,
        kind: ev.kind,
        tokens: estimateTokens(ev.body),
        bytes: Buffer.byteLength(ev.body, 'utf8'),
        preview: safeText(summary),
        protected: protectedItem,
        excluded: !protectedItem && excluded.has(ev.id),
      };
    });
  }

  function buildCategoryShares(rawCategories: Record<string, number>, refsTokens: number, rulesTokens: number) {
    const system = rawCategories.system ?? rawCategories.stableCore ?? 0;
    const history = (rawCategories.history ?? 0) + (rawCategories.currentState ?? 0);
    const files = refsTokens;
    const tools = (rawCategories.tools ?? 0) + (rawCategories.toolResults ?? 0);
    const memory = (rawCategories.memoryIndex ?? 0) + (rawCategories.recalled ?? 0);
    const skills = rawCategories.skills ?? 0;
    const rules = (rawCategories.instructions ?? 0) + rulesTokens;
    const other = (rawCategories.other ?? 0) + (rawCategories.task ?? 0);
    const rows = [
      { key: 'system', label: '系统指令', tokens: system },
      { key: 'history', label: '对话历史', tokens: history },
      { key: 'files', label: '文件/目录/Git', tokens: files },
      { key: 'tools', label: '工具与结果', tokens: tools },
      { key: 'memory', label: '记忆', tokens: memory },
      { key: 'skills', label: 'Skills', tokens: skills },
      { key: 'rules', label: '项目规则', tokens: rules },
      { key: 'other', label: '任务与其他', tokens: other },
    ];
    const total = Math.max(1, rows.reduce((s, r) => s + r.tokens, 0));
    return rows.map(r => ({
      ...r,
      percent: Number(((r.tokens / total) * 100).toFixed(1)),
    }));
  }

  function buildSnapshot(input: {
    sessionId: string;
    projectId: string;
    root: string;
    budget: { categories: Record<string, number>; usedTokens: number; windowTokens: number; targetTokens: number };
    instructionMeta: { path: string; layer: string; bytes: number; lines: number; truncated: boolean; blocked?: string }[];
    memories: { title: string; kind: string; version: number; content?: string }[];
    memoryIndexContent: string;
    skills: { id?: string; name?: string; description?: string }[];
    events: ContextEvent[];
    refs: ResolvedContextRef[];
    rules: ProjectRuleRow[];
    truncatedItems: TruncatedItem[];
    compressions: Record<string, unknown>[];
    pricing?: { currency?: string; inputRatePerMillion?: number; outputRatePerMillion?: number; source?: string } | null;
  }) {
    const refsTokens = input.refs.reduce((s, r) => s + r.tokens, 0);
    const rulesTokens = input.rules.filter(r => r.enabled).reduce((s, r) => s + estimateTokens(r.title + r.content), 0);
    const shares = buildCategoryShares(input.budget.categories, refsTokens, rulesTokens);
    const cost = estimateContextCost(input.budget.usedTokens, input.budget.windowTokens, input.pricing);
    const safeMemories = input.memories.map(m => ({
      title: safeText(m.title),
      kind: m.kind,
      version: m.version,
      preview: safeText(String(m.content ?? '').slice(0, 240)),
      tokens: estimateTokens(m.content ?? m.title),
    }));
    const safePins = input.refs.map(r => ({
      id: r.id,
      kind: r.kind,
      target: r.target,
      label: r.label,
      pinned: r.pinned,
      sha256: r.sha256,
      bytes: r.bytes,
      tokens: r.tokens,
      truncated: r.truncated,
      preview: safeText(r.content.slice(0, 600)),
      ...(r.protectedNotice ? { protectedNotice: r.protectedNotice } : {}),
    }));
    return {
      schema: 1,
      shares,
      cost,
      injected: {
        systemInstruction: {
          protected: true,
          notice: '系统指令受保护，仅展示结构与 Token 占用，不返回内部原文',
          tokens: input.budget.categories.system ?? input.budget.categories.stableCore ?? 0,
        },
        rules: input.rules.map(r => ({
          id: r.id,
          title: r.title,
          content: safeText(r.content),
          required: r.required === 1,
          enabled: r.enabled === 1,
          tokens: estimateTokens(r.title + r.content),
          updatedAt: r.updated_at,
        })),
        instructionFiles: input.instructionMeta,
        memoryIndexPreview: safeText(input.memoryIndexContent.slice(0, 800)),
        memories: safeMemories,
        skills: input.skills.map(s => ({ id: s.id ?? s.name ?? '', name: s.name ?? s.id ?? '', description: safeText(String(s.description ?? '').slice(0, 140)) })),
        references: safePins,
      },
      historyItems: buildHistoryItems(input.sessionId, input.projectId, input.events),
      excludedIds: [...listExcludedIds(input.sessionId, input.projectId)],
      truncatedItems: input.truncatedItems,
      compressions: input.compressions.map(c => ({
        reason: c.reason,
        preserve: c.preserve ?? '',
        estimatedBeforeTokens: c.estimatedBeforeTokens,
        estimatedAfterTokens: c.estimatedAfterTokens,
        summaryBefore: safeText(String(c.summaryBefore ?? '')),
        summaryAfter: safeText(String(c.summaryAfter ?? c.summary ?? '')),
        count: c.count ?? 0,
        through: c.through,
      })),
    };
  }

  return {
    listPins,
    resolvePins,
    upsertPin,
    removePin,
    listExcludedIds,
    setExcluded,
    listRules,
    saveRule,
    removeRule,
    buildSnapshot,
    isProtectedEvent,
  };
}
