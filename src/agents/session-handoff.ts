/**
 * session-handoff.ts - 同会话跨 Agent 交接服务
 *
 * 所属层级：代理层
 * 核心流程：
 *   1. listTargets(projectId) — 列出当前项目可用且可交接的真实 Agent 及有效授权模式
 *   2. createPreview(...) — 从源开发会话（assistant_sessions + assistant_events）与项目 Git 状态
 *      生成可编辑、自动脱敏的交接预览（原始目标、方案、文件清单、Git 变更、测试、未解决问题）
 *   3. updatePreview(...) — 更新可编辑预览字段并重新脱敏、重算摘要
 *   4. confirmAndDispatch(...) — 校验显式确认、授权模式与摘要一致性后，通过既有
 *      createAgentSessionTurn 启动目标 Agent 的独立会话/任务/运行记录
 *   5. listForSession(...) — 实时关联目标任务、最新运行、审批与脱敏结果
 *   6. returnToSession(...) — 将目标 Agent 成果脱敏后回写原会话，便于继续下一次交接
 *   7. cancelPreview(...) — 取消未派发的预览
 */
import { createHash, randomUUID } from 'node:crypto';
import type { Store } from '../coordination/contracts.js';
import { ToolError, redact } from '../assistant/tool-governance.js';
import { ensureModuleSchema } from '../infrastructure/schema.js';

export type AuthorizationMode = 'full_access' | 'ask_approval' | 'read_only';

export interface HandoffPacket {
  originalGoal: string;
  plan: string;
  files: string[];
  gitChanges: string;
  tests: string;
  openIssues: string;
  extraNote: string;
}

export interface HandoffTarget {
  id: string;
  name: string;
  runtime: string;
  role: string;
  mode: AuthorizationMode;
  enabled: boolean;
  reason: string;
}

interface HandoffRow {
  id: string;
  project_id: string;
  source_session_id: string;
  target_agent_id: string;
  target_agent_name: string;
  target_runtime: string;
  target_conversation_id: string | null;
  target_task_id: string | null;
  status: string;
  authorization_mode: AuthorizationMode;
  packet_json: string;
  redaction_count: number;
  redacted_fields_json: string;
  preview_digest: string;
  created_at: string;
  updated_at: string;
  confirmed_at: string | null;
  returned_at: string | null;
  return_summary: string | null;
}

interface AgentRecord {
  id: string;
  name: string;
  runtime: string;
  role?: string;
}

interface GitStatusResult {
  isRepo?: boolean;
  branch?: string | null;
  ahead?: number;
  behind?: number;
  staged?: { path: string; status: string }[];
  unstaged?: { path: string; status: string }[];
  untracked?: { path: string; status: string }[];
  conflicts?: { path: string; status: string }[];
  error?: string;
}

export interface SessionHandoffDeps {
  permissions: { decision(projectId: string, subject: string): 'allow' | 'ask' | 'deny' };
  availableAgents(): AgentRecord[];
  gitStatus(projectId: string): Promise<GitStatusResult>;
  createAgentSessionTurn(input: {
    projectId: string;
    conversationId: string | null;
    agentId: string;
    prompt: string;
  }): { id?: string; taskId?: string; conversationId?: string; status?: string; approvalId?: string } | string;
}

const MAX_TEXT = {
  originalGoal: 4000,
  plan: 6000,
  gitChanges: 8000,
  tests: 4000,
  openIssues: 4000,
  extraNote: 2000,
} as const;
const MAX_FILES = 200;
const MAX_FILE_PATH = 512;

const SECRET_PATTERNS: RegExp[] = [
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
  /\b(?:sk|pk|rk)-[A-Za-z0-9_-]{8,}\b/g,
  /\bgh[pousr]_[A-Za-z0-9]{12,}\b/g,
  /\bgithub_pat_[A-Za-z0-9_]{12,}\b/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g,
  /\bAIza[0-9A-Za-z_-]{20,}\b/g,
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g,
  /\b(?:Bearer|Basic)\s+[A-Za-z0-9._~+/-]{8,}=*/gi,
  /([a-z][a-z0-9+.-]*:\/\/[^:\s/]+:)([^@\s/]{3,})(@)/gi,
];

const KV_SECRET_PATTERN =
  /((?:api[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|secret[_-]?key|client[_-]?secret|private[_-]?key|session[_-]?token|password|passwd|cookie|token|secret)\s*[=:]\s*["']?)([^\s,"';\r\n}]{4,})(["']?)/gi;

export function redactHandoffText(raw: string): { text: string; count: number } {
  if (!raw) return { text: '', count: 0 };
  let text = String(raw);
  let count = 0;

  // 先走已有工具治理脱敏（含 process.env 密钥值），再补充常见凭证模式。
  const base = String(redact(text, false));
  if (base !== text) {
    const prevHits = (text.match(/<redacted>/g) ?? []).length;
    const nextHits = (base.match(/<redacted>/g) ?? []).length;
    count += Math.max(1, nextHits - prevHits);
    text = base;
  }

  for (const [key, secret] of Object.entries(process.env)) {
    if (/KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL/i.test(key) && secret && secret.length >= 6) {
      if (text.includes(secret)) {
        const parts = text.split(secret);
        count += parts.length - 1;
        text = parts.join('<redacted>');
      }
    }
  }

  for (const pattern of SECRET_PATTERNS) {
    text = text.replace(pattern, (...args) => {
      const full = args[0] as string;
      if (full === '<redacted>') return full;
      // URL 凭证格式保留协议、用户名与 @
      if (pattern.source.includes(':\\/\\/')) {
        const prefix = args[1] as string;
        const value = args[2] as string;
        const suffix = args[3] as string;
        if (value === '<redacted>') return full;
        count += 1;
        return `${prefix}<redacted>${suffix}`;
      }
      count += 1;
      return '<redacted>';
    });
  }

  text = text.replace(KV_SECRET_PATTERN, (full, prefix: string, value: string, suffix: string) => {
    if (value === '<redacted>' || /^<[^>]+>$/.test(value)) return full;
    count += 1;
    return `${prefix}<redacted>${suffix}`;
  });

  return { text, count };
}

function decisionToMode(decision: 'allow' | 'ask' | 'deny'): AuthorizationMode {
  if (decision === 'allow') return 'full_access';
  if (decision === 'ask') return 'ask_approval';
  return 'read_only';
}

function modeReason(mode: AuthorizationMode): string {
  if (mode === 'full_access') return '自动执行 · 确认后直接启动目标 Agent';
  if (mode === 'ask_approval') return '需审批 · 确认后进入目标 Agent 启动审批';
  return '只读 · 当前项目或 Agent 禁止执行写操作，无法交接';
}

function parseJsonObject(value: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(value);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

function packetDigest(packet: HandoffPacket): string {
  return createHash('sha256').update(JSON.stringify(packet)).digest('hex').slice(0, 16);
}

function normalizeFiles(raw: unknown): string[] {
  const list = Array.isArray(raw)
    ? raw
    : typeof raw === 'string'
      ? raw.split(/[\r\n,]+/)
      : [];
  const unique: string[] = [];
  const seen = new Set<string>();
  for (const item of list) {
    if (typeof item !== 'string') continue;
    const cleaned = item.trim().slice(0, MAX_FILE_PATH);
    if (!cleaned || seen.has(cleaned)) continue;
    seen.add(cleaned);
    unique.push(cleaned);
    if (unique.length >= MAX_FILES) break;
  }
  return unique;
}

export function sanitizeAndRedactPacket(raw: Record<string, unknown>): {
  packet: HandoffPacket;
  redactionCount: number;
  redactedFields: string[];
} {
  let redactionCount = 0;
  const redactedFields: string[] = [];

  const cleanText = (key: keyof typeof MAX_TEXT): string => {
    const value = typeof raw[key] === 'string' ? raw[key] : '';
    const trimmed = value.slice(0, MAX_TEXT[key]);
    const result = redactHandoffText(trimmed);
    if (result.count > 0) {
      redactionCount += result.count;
      redactedFields.push(key);
    }
    return result.text;
  };

  const rawFiles = normalizeFiles(raw.files);
  const files: string[] = [];
  let fileRedacted = 0;
  for (const entry of rawFiles) {
    const result = redactHandoffText(entry);
    fileRedacted += result.count;
    files.push(result.text);
  }
  if (fileRedacted > 0) {
    redactionCount += fileRedacted;
    redactedFields.push('files');
  }

  return {
    packet: {
      originalGoal: cleanText('originalGoal'),
      plan: cleanText('plan'),
      files,
      gitChanges: cleanText('gitChanges'),
      tests: cleanText('tests'),
      openIssues: cleanText('openIssues'),
      extraNote: cleanText('extraNote'),
    },
    redactionCount,
    redactedFields,
  };
}

function formatHandoffPrompt(handoff: {
  id: string;
  sourceSessionId: string;
  targetAgentName: string;
  targetRuntime: string;
}, packet: HandoffPacket): string {
  const sections = [
    `[ApiX 跨 Agent 交接 · ${handoff.id}]`,
    `来源开发会话：${handoff.sourceSessionId}`,
    `目标身份：${handoff.targetAgentName} (${handoff.targetRuntime})`,
    '说明：以下交接内容已经过敏感信息脱敏；请以你自己的独立身份与当前授权范围继续执行，不要假设拥有来源会话的密钥或未授权能力。',
    '',
    `## 原始目标\n${packet.originalGoal || '（未填写）'}`,
    `## 当前方案\n${packet.plan || '（未填写）'}`,
    `## 文件清单\n${packet.files.length ? packet.files.map(f => `- ${f}`).join('\n') : '（无）'}`,
    `## Git 变更\n${packet.gitChanges || '（无）'}`,
    `## 测试与验证\n${packet.tests || '（尚无记录）'}`,
    `## 未解决问题\n${packet.openIssues || '（无）'}`,
  ];
  if (packet.extraNote.trim()) {
    sections.push(`## 补充说明\n${packet.extraNote.trim()}`);
  }
  return sections.join('\n\n').slice(0, 19500);
}

function formatGitSummary(status: GitStatusResult | null): string {
  if (!status) return '未能读取 Git 状态';
  if (status.isRepo === false) return status.error || '当前项目不是 Git 仓库';
  const lines: string[] = [];
  if (status.branch) {
    const sync = (status.ahead || status.behind) ? ` (↑${status.ahead ?? 0} ↓${status.behind ?? 0})` : '';
    lines.push(`分支: ${status.branch}${sync}`);
  }
  const addGroup = (label: string, items?: { path: string; status: string }[]) => {
    if (!items?.length) return;
    lines.push(`${label} (${items.length}):`);
    for (const item of items.slice(0, 40)) {
      lines.push(`  ${item.status} ${item.path}`);
    }
    if (items.length > 40) lines.push(`  …其余 ${items.length - 40} 项`);
  };
  addGroup('冲突', status.conflicts);
  addGroup('已暂存', status.staged);
  addGroup('未暂存', status.unstaged);
  addGroup('未跟踪', status.untracked);
  return lines.length ? lines.join('\n') : '工作区干净，无未提交变更';
}

function deriveStatus(row: HandoffRow, taskStatus?: string | null, runStatus?: string | null): string {
  if (['preview', 'returned', 'cancelled'].includes(row.status)) return row.status;
  if (taskStatus === 'awaiting_approval') return 'awaiting_approval';
  if (taskStatus === 'running' || taskStatus === 'stopping' || runStatus === 'running') return 'running';
  if (taskStatus === 'completed' || taskStatus === 'accepted') return 'completed';
  if (taskStatus === 'failed' || taskStatus === 'rejected' || taskStatus === 'unknown') return 'failed';
  if (taskStatus === 'cancelled') return 'cancelled';
  if (taskStatus === 'queued') return 'queued';
  return row.status;
}

export function createSessionHandoffService(store: Store, deps: SessionHandoffDeps) {
  const { db, row, rows, now } = store;
  ensureModuleSchema(db, 'agents-session-handoffs');

  function assertProject(projectId: unknown): string {
    if (typeof projectId !== 'string' || !projectId || !row('SELECT id FROM projects WHERE id=?', projectId)) {
      throw new ToolError('PROJECT_NOT_FOUND', '项目不存在', 'correct_input', {}, 404);
    }
    return projectId;
  }

  function assertSession(projectId: string, sessionId: unknown) {
    if (typeof sessionId !== 'string' || !sessionId) {
      throw new ToolError('INVALID_ARGUMENTS', '缺少源开发会话 ID', 'correct_input', {}, 400);
    }
    const session = row<{
      id: string;
      project_id: string;
      title: string;
      status: string;
      summary: string;
    }>('SELECT id, project_id, title, status, summary FROM assistant_sessions WHERE id=? AND project_id=?', sessionId, projectId);
    if (!session) {
      throw new ToolError('SESSION_NOT_FOUND', '源开发会话不存在或不属于当前项目', 'correct_input', {}, 404);
    }
    return session;
  }

  function assertHandoff(id: unknown, projectId: unknown): HandoffRow {
    const validProject = assertProject(projectId);
    if (typeof id !== 'string' || !id) {
      throw new ToolError('INVALID_ARGUMENTS', '缺少交接记录 ID', 'correct_input', {}, 400);
    }
    const record = row<HandoffRow>('SELECT * FROM session_handoffs WHERE id=? AND project_id=?', id, validProject);
    if (!record) {
      throw new ToolError('HANDOFF_NOT_FOUND', '交接记录不存在或不属于当前项目', 'correct_input', {}, 404);
    }
    return record;
  }

  function listTargets(projectIdRaw: unknown): { targets: HandoffTarget[] } {
    const projectId = assertProject(projectIdRaw);
    const targets = deps.availableAgents().map(agent => {
      const mode = decisionToMode(deps.permissions.decision(projectId, agent.id));
      return {
        id: agent.id,
        name: agent.name,
        runtime: agent.runtime,
        role: agent.role ?? '',
        mode,
        enabled: mode !== 'read_only',
        reason: modeReason(mode),
      };
    });
    return { targets };
  }

  function serialize(record: HandoffRow) {
    const packet = JSON.parse(record.packet_json) as HandoffPacket;
    const redactedFields = JSON.parse(record.redacted_fields_json || '[]') as string[];
    const task = record.target_task_id
      ? row<{
          id: string;
          status: string;
          result: string | null;
          runtime: string;
          employee_id: string | null;
          conversation_id: string | null;
          updated_at: string | null;
        }>('SELECT id, status, result, runtime, employee_id, conversation_id, updated_at FROM tasks WHERE id=? AND project_id=?', record.target_task_id, record.project_id)
      : null;
    const run = task
      ? row<{ id: string; status: string; runtime: string; started_at: string | null; ended_at: string | null }>(
          'SELECT id, status, runtime, started_at, ended_at FROM runs WHERE task_id=? ORDER BY rowid DESC LIMIT 1',
          task.id,
        )
      : null;
    const approval = task
      ? row<{ id: string; status: string }>(
          "SELECT id, status FROM approvals WHERE task_id=? ORDER BY rowid DESC LIMIT 1",
          task.id,
        )
      : null;
    const resultPreview = task?.result ? redactHandoffText(task.result.slice(0, 1200)).text : null;
    const status = deriveStatus(record, task?.status, run?.status);

    return {
      id: record.id,
      projectId: record.project_id,
      sourceSessionId: record.source_session_id,
      targetAgentId: record.target_agent_id,
      targetAgentName: record.target_agent_name,
      targetRuntime: record.target_runtime,
      targetConversationId: record.target_conversation_id ?? task?.conversation_id ?? null,
      targetTaskId: record.target_task_id,
      targetRunId: run?.id ?? null,
      targetRunStatus: run?.status ?? null,
      targetTaskStatus: task?.status ?? null,
      approvalId: approval?.status === 'pending' ? approval.id : null,
      approvalStatus: approval?.status ?? null,
      targetResultPreview: resultPreview,
      status,
      authorizationMode: record.authorization_mode,
      authorizationReason: modeReason(record.authorization_mode),
      packet,
      redactionCount: record.redaction_count,
      redactedFields,
      previewDigest: record.preview_digest,
      createdAt: record.created_at,
      updatedAt: record.updated_at,
      confirmedAt: record.confirmed_at,
      returnedAt: record.returned_at,
      returnSummary: record.return_summary,
    };
  }

  function appendSessionEvent(sessionId: string, kind: string, body: Record<string, unknown>) {
    db.prepare('INSERT INTO assistant_events(session_id, role, kind, body, created_at) VALUES (?,?,?,?,?)')
      .run(sessionId, 'system', kind, JSON.stringify(body), now());
    db.prepare('UPDATE assistant_sessions SET updated_at=? WHERE id=?').run(now(), sessionId);
  }

  async function extractPacketFromSession(projectId: string, session: { id: string; title: string; summary: string }) {
    const events = rows<{ id: number; role: string; kind: string; body: string }>(
      'SELECT id, role, kind, body FROM assistant_events WHERE session_id=? ORDER BY id ASC LIMIT 200',
      session.id,
    );

    const userMessages: string[] = [];
    const assistantNotes: string[] = [];
    const filesSet = new Set<string>();
    const testLines: string[] = [];
    const issueLines: string[] = [];

    for (const event of events) {
      const body = parseJsonObject(event.body);
      if (event.role === 'user' && typeof body.content === 'string' && body.content.trim()) {
        userMessages.push(body.content.trim());
      } else if (event.role === 'assistant' && typeof body.content === 'string' && body.content.trim()) {
        assistantNotes.push(body.content.trim());
      } else if (event.kind === 'tool_result') {
        const tool = typeof body.tool === 'string' ? body.tool : '';
        const args = body.args && typeof body.args === 'object' ? (body.args as Record<string, unknown>) : {};
        const result = body.result && typeof body.result === 'object' ? (body.result as Record<string, unknown>) : {};
        if (['read_file', 'write_file', 'edit_file'].includes(tool) && typeof args.path === 'string') {
          filesSet.add(args.path);
        }
        if (tool === 'run_check' || tool === 'run_command') {
          const ok = body.ok !== false && result.exitCode !== 1;
          const label = typeof args.checkId === 'string' ? args.checkId : tool;
          const summary = typeof result.summary === 'string' ? result.summary : (typeof body.error === 'string' ? body.error : '');
          testLines.push(`${ok ? '通过' : '失败'} · ${label}${summary ? `：${summary.slice(0, 200)}` : ''}`);
          if (!ok) issueLines.push(`检查未通过：${label}${summary ? `（${summary.slice(0, 160)}）` : ''}`);
        }
      } else if (event.kind === 'handoff.returned' && typeof body.summary === 'string' && body.summary.trim()) {
        assistantNotes.push(`[上次交接返回] ${body.summary.trim()}`);
      }
    }

    let gitStatus: GitStatusResult | null = null;
    try {
      gitStatus = await deps.gitStatus(projectId);
      if (gitStatus?.isRepo) {
        for (const group of [gitStatus.conflicts, gitStatus.staged, gitStatus.unstaged, gitStatus.untracked]) {
          for (const item of group ?? []) filesSet.add(item.path);
        }
        if (gitStatus.conflicts?.length) {
          issueLines.push(`Git 存在 ${gitStatus.conflicts.length} 个冲突文件`);
        }
      }
    } catch {
      gitStatus = null;
    }

    const originalGoal = userMessages[0] ?? session.title ?? '';
    const planParts: string[] = [];
    if (session.summary.trim()) planParts.push(session.summary.trim());
    if (assistantNotes.length) planParts.push(assistantNotes.slice(-3).join('\n\n'));

    return {
      originalGoal,
      plan: planParts.join('\n\n'),
      files: [...filesSet].slice(0, MAX_FILES),
      gitChanges: formatGitSummary(gitStatus),
      tests: testLines.slice(-15).join('\n') || '尚无自动检查记录',
      openIssues: issueLines.slice(-15).join('\n'),
      extraNote: '',
    };
  }

  function assertHandoffAllowed(sessionId: string) {
    const task = row<{body:string}>("SELECT body FROM assistant_events WHERE session_id=? AND kind='task_started' ORDER BY id DESC LIMIT 1",sessionId);
    if (task && JSON.parse(task.body).taskLimits) {
      throw new ToolError('TOOL_FORBIDDEN', '任务限制：外部 Agent 无法保证当前文件和命令限制，已拒绝交接。请在主助手继续。', 'request_owner', {}, 403);
    }
  }

  async function createPreview(input: Record<string, unknown>) {
    const projectId = assertProject(input.projectId);
    const session = assertSession(projectId, input.sourceSessionId);
    assertHandoffAllowed(session.id);
    const targetAgentId = typeof input.targetAgentId === 'string' ? input.targetAgentId : '';
    const target = deps.availableAgents().find(agent => agent.id === targetAgentId);
    if (!target) {
      throw new ToolError('AGENT_NOT_AVAILABLE', '目标 Agent 不存在或当前不可用', 'correct_input', {}, 404);
    }

    const mode = decisionToMode(deps.permissions.decision(projectId, target.id));
    const draft = await extractPacketFromSession(projectId, session);
    const { packet, redactionCount, redactedFields } = sanitizeAndRedactPacket(draft);
    const id = 'ho_' + randomUUID().replaceAll('-', '').slice(0, 16);
    const stamp = now();
    const digest = packetDigest(packet);

    db.prepare(`INSERT INTO session_handoffs (
      id, project_id, source_session_id, target_agent_id, target_agent_name, target_runtime,
      status, authorization_mode, packet_json, redaction_count, redacted_fields_json,
      preview_digest, created_at, updated_at
    ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
      id, projectId, session.id, target.id, target.name, target.runtime,
      'preview', mode, JSON.stringify(packet), redactionCount, JSON.stringify(redactedFields),
      digest, stamp, stamp,
    );

    const record = row<HandoffRow>('SELECT * FROM session_handoffs WHERE id=?', id)!;
    return serialize(record);
  }

  function updatePreview(idRaw: unknown, input: Record<string, unknown>) {
    const record = assertHandoff(idRaw, input.projectId);
    if (record.status !== 'preview') {
      throw new ToolError('INVALID_STATE', '只有待确认的预览允许编辑', 'correct_input', {}, 409);
    }
    if (typeof input.expectedDigest === 'string' && input.expectedDigest && input.expectedDigest !== record.preview_digest) {
      throw new ToolError('STALE_PREVIEW', '预览已被更新，请刷新后再编辑', 'refresh', {}, 409);
    }
    const rawPacket = input.packet && typeof input.packet === 'object' ? (input.packet as Record<string, unknown>) : null;
    if (!rawPacket) {
      throw new ToolError('INVALID_ARGUMENTS', '缺少交接预览内容', 'correct_input', {}, 400);
    }
    const { packet, redactionCount, redactedFields } = sanitizeAndRedactPacket(rawPacket);
    const digest = packetDigest(packet);
    const mode = decisionToMode(deps.permissions.decision(record.project_id, record.target_agent_id));
    db.prepare(`UPDATE session_handoffs
      SET packet_json=?, redaction_count=?, redacted_fields_json=?, preview_digest=?, authorization_mode=?, updated_at=?
      WHERE id=? AND project_id=?`).run(
      JSON.stringify(packet), redactionCount, JSON.stringify(redactedFields), digest, mode, now(), record.id, record.project_id,
    );
    return serialize(row<HandoffRow>('SELECT * FROM session_handoffs WHERE id=?', record.id)!);
  }

  function confirmAndDispatch(idRaw: unknown, input: Record<string, unknown>) {
    const record = assertHandoff(idRaw, input.projectId);
    assertHandoffAllowed(record.source_session_id);
    if (input.confirmed !== true) {
      throw new ToolError('CONFIRMATION_REQUIRED', '请明确勾选确认后再派发给目标 Agent', 'correct_input', {}, 400);
    }
    if (record.status !== 'preview') {
      throw new ToolError('INVALID_STATE', '该交接已处理，不能重复派发', 'correct_input', {}, 409);
    }
    if (typeof input.expectedDigest === 'string' && input.expectedDigest && input.expectedDigest !== record.preview_digest) {
      throw new ToolError('STALE_PREVIEW', '预览内容已变化，请核对最新脱敏预览后再确认', 'refresh', {}, 409);
    }
    const mode = decisionToMode(deps.permissions.decision(record.project_id, record.target_agent_id));
    if (mode === 'read_only') {
      throw new ToolError('FORBIDDEN', '项目或目标 Agent 处于只读权限，无法执行交接', 'adjust_permission', {}, 403);
    }
    const target = deps.availableAgents().find(agent => agent.id === record.target_agent_id);
    if (!target) {
      throw new ToolError('AGENT_NOT_AVAILABLE', '目标 Agent 当前不可用，请重新选择', 'correct_input', {}, 409);
    }

    const rawPacket = input.packet && typeof input.packet === 'object'
      ? (input.packet as Record<string, unknown>)
      : (JSON.parse(record.packet_json) as Record<string, unknown>);
    const { packet, redactionCount, redactedFields } = sanitizeAndRedactPacket(rawPacket);
    const digest = packetDigest(packet);
    const prompt = formatHandoffPrompt({
      id: record.id,
      sourceSessionId: record.source_session_id,
      targetAgentName: target.name,
      targetRuntime: target.runtime,
    }, packet);

    // 通过既有真实外部直聊执行路径创建目标 Agent 的独立会话、任务与审批/运行记录。
    const created = deps.createAgentSessionTurn({
      projectId: record.project_id,
      conversationId: null,
      agentId: target.id,
      prompt,
    });
    const taskId = typeof created === 'string' ? created : (created.taskId ?? created.id ?? null);
    const taskRow = taskId
      ? row<{ conversation_id: string | null; status: string }>('SELECT conversation_id, status FROM tasks WHERE id=?', taskId)
      : null;
    const conversationId = (typeof created === 'object' && created.conversationId) || taskRow?.conversation_id || null;
    const status = taskRow?.status === 'awaiting_approval' ? 'awaiting_approval' : 'dispatched';
    const stamp = now();

    db.prepare(`UPDATE session_handoffs
      SET target_agent_name=?, target_runtime=?, target_conversation_id=?, target_task_id=?,
          status=?, authorization_mode=?, packet_json=?, redaction_count=?, redacted_fields_json=?,
          preview_digest=?, confirmed_at=?, updated_at=?
      WHERE id=? AND project_id=?`).run(
      target.name, target.runtime, conversationId, taskId,
      status, mode, JSON.stringify(packet), redactionCount, JSON.stringify(redactedFields),
      digest, stamp, stamp, record.id, record.project_id,
    );

    appendSessionEvent(record.source_session_id, 'handoff.dispatched', {
      content: `已交接给 ${target.name}（${target.runtime}）· 授权：${modeReason(mode)} · 脱敏 ${redactionCount} 处 · 交接 ID ${record.id}`,
      handoffId: record.id,
      targetAgentId: target.id,
      targetAgentName: target.name,
      targetRuntime: target.runtime,
      targetConversationId: conversationId,
      targetTaskId: taskId,
      authorizationMode: mode,
      redactionCount,
      status,
    });

    return serialize(row<HandoffRow>('SELECT * FROM session_handoffs WHERE id=?', record.id)!);
  }

  function listForSession(projectIdRaw: unknown, sessionIdRaw: unknown) {
    const projectId = assertProject(projectIdRaw);
    const session = assertSession(projectId, sessionIdRaw);
    const items = rows<HandoffRow>(
      'SELECT * FROM session_handoffs WHERE project_id=? AND source_session_id=? ORDER BY created_at DESC, rowid DESC LIMIT 50',
      projectId, session.id,
    );
    return { handoffs: items.map(serialize) };
  }

  function returnToSession(idRaw: unknown, input: Record<string, unknown>) {
    const record = assertHandoff(idRaw, input.projectId);
    if (record.status === 'preview' || record.status === 'cancelled') {
      throw new ToolError('INVALID_STATE', '该交接尚未派发，不能返回结果', 'correct_input', {}, 409);
    }
    const serialized = serialize(record);
    const rawSummary = typeof input.summary === 'string' && input.summary.trim()
      ? input.summary.trim()
      : (serialized.targetResultPreview || `来自 ${record.target_agent_name} (${record.target_runtime}) 的交接状态：${serialized.status}`);
    const redacted = redactHandoffText(rawSummary.slice(0, 4000));
    const stamp = now();

    db.prepare(`UPDATE session_handoffs
      SET status='returned', returned_at=?, return_summary=?, updated_at=?
      WHERE id=? AND project_id=?`).run(stamp, redacted.text, stamp, record.id, record.project_id);

    appendSessionEvent(record.source_session_id, 'handoff.returned', {
      content: `交接返回（${record.target_agent_name} · ${record.target_runtime}）：${redacted.text.slice(0, 600)}`,
      handoffId: record.id,
      targetAgentId: record.target_agent_id,
      targetAgentName: record.target_agent_name,
      targetRuntime: record.target_runtime,
      targetConversationId: serialized.targetConversationId,
      targetTaskId: serialized.targetTaskId,
      targetRunId: serialized.targetRunId,
      summary: redacted.text,
    });

    return serialize(row<HandoffRow>('SELECT * FROM session_handoffs WHERE id=?', record.id)!);
  }

  function cancelPreview(idRaw: unknown, input: Record<string, unknown>) {
    const record = assertHandoff(idRaw, input.projectId);
    if (record.status !== 'preview') {
      throw new ToolError('INVALID_STATE', '只有待确认的预览允许取消', 'correct_input', {}, 409);
    }
    db.prepare("UPDATE session_handoffs SET status='cancelled', updated_at=? WHERE id=? AND project_id=?")
      .run(now(), record.id, record.project_id);
    return serialize(row<HandoffRow>('SELECT * FROM session_handoffs WHERE id=?', record.id)!);
  }

  return {
    listTargets,
    createPreview,
    updatePreview,
    confirmAndDispatch,
    listForSession,
    returnToSession,
    cancelPreview,
  };
}
