/**
 * 可视化工作流编排后端 (Flow Builder)
 *
 * 所属层级：协调层 - 工作流与恢复
 * 核心功能：
 *   1. 纯函数 DAG 校验：节点数量、ID 唯一性、环检测（Kahn 拓扑排序）、自环、重复边、缺失引用、输入输出映射、成本上限、重试边界、工具白名单
 *   2. 执行器能力矩阵与策略解析：按 runtime/backend 诚实声明支持项，禁止静默忽略；权限只能收紧、绝不放宽项目/员工授权
 *   3. 项目隔离模板库 flow_templates：保存、版本化、读取、删除，并只读暴露内置 workflow_packs 模板
 *   4. 真实计划生成与节点策略持久化 flow_runs / flow_node_policies：事务写入 plans / tasks / task_dependencies / approvals / decision_gates
 *   5. 真实执行闭环：启动前注入真实上游输入与结构化字段、强制模型/工具/权限上限与费用门、完成时提取输出并核对验收条件、失败时按重试上限受控自动重试
 */
import { createHash, randomUUID } from 'node:crypto';
import type { SQLInputValue } from 'node:sqlite';
import { type Store, object, text } from './contracts.js';
import type { Permissions } from './permissions.js';
import { ensureModuleSchema } from '../infrastructure/schema.js';
import { definitionFromPlan, successfulPlans } from './successful-plan.js';
import { classifyFault } from '../recovery/fault-policy.js';

export type FlowNodeType = 'agent' | 'gate';
export type FlowPermissionIntent = 'inherit' | 'full_access' | 'ask_approval' | 'read_only';
export type EffectiveDecision = 'allow' | 'ask' | 'deny';

export interface FlowInputMapping {
  name: string;
  sourceNodeId: string;
  sourceOutputKey: string;
}

export interface FlowOutputDecl {
  key: string;
  description: string;
}

export interface FlowNode {
  id: string;
  type: FlowNodeType;
  label: string;
  x: number;
  y: number;
  employeeId: string;
  model: string;
  allowedTools: string[];
  prompt: string;
  permissionMode: FlowPermissionIntent;
  inputs: FlowInputMapping[];
  outputs: FlowOutputDecl[];
  costLimitMinor: number | null;
  currency: string;
  retryMaxAttempts: number;
  acceptance: string;
  humanGate: boolean;
}

export interface FlowEdge {
  from: string;
  to: string;
}

export interface FlowDefinition {
  nodes: FlowNode[];
  edges: FlowEdge[];
}

export interface FlowDiagnostic {
  level: 'error' | 'warning';
  code: string;
  message: string;
  nodeId?: string;
}

export interface FlowValidationResult {
  valid: boolean;
  order: string[];
  cycleNodeIds: string[];
  errors: FlowDiagnostic[];
  warnings: FlowDiagnostic[];
  normalized: FlowDefinition;
}

export interface RuntimeNodeCapabilities {
  runtime: string;
  backend: string;
  modelOverride: boolean;
  permissionModes: FlowPermissionIntent[];
  allowedTools: boolean;
  readOnlyFlag: 'sandbox' | 'permission_mode' | 'no_tools' | 'none';
  outputExtraction: 'json_top_level_key';
}

export interface FlowCapabilities {
  dagValidation: true;
  humanGate: true;
  acceptanceCriteria: true;
  retryMaxLimit: number;
  costLimitMode: 'hard_gate';
  inputOutputMode: 'json_top_level_key';
  modelOverride: true;
  perTaskPermissionOverride: true;
  allowedTools: true;
  structuredOutputExtraction: true;
  runtimes: Record<string, RuntimeNodeCapabilities>;
  notes: string[];
}

export interface NodePolicyResolution {
  ok: boolean;
  errors: string[];
  warnings: string[];
  effectiveModel: string;
  effectivePermission: EffectiveDecision;
  allowedTools: string[];
  capabilities: RuntimeNodeCapabilities;
}

export const FLOW_MAX_NODES = 12;
export const FLOW_MAX_RETRY = 2; // 与 src/coordination/workflow-recovery.mjs 的真实上限一致

const NODE_ID_PATTERN = /^[a-zA-Z0-9_-]{1,48}$/;
const TEMPLATE_ID_PATTERN = /^[a-z0-9-]{2,60}$/;
const CURRENCY_PATTERN = /^[A-Z]{3}$/;
const TOOL_NAME_PATTERN = /^[a-zA-Z0-9_.:-]{1,48}$/;
const VALID_PERMISSIONS: readonly FlowPermissionIntent[] = ['inherit', 'full_access', 'ask_approval', 'read_only'];
const WRITE_TOOLS = new Set(['Edit', 'Write', 'Bash', 'NotebookEdit', 'MultiEdit', 'write', 'edit', 'bash']);

const DECISION_RANK: Record<EffectiveDecision, number> = { deny: 0, ask: 1, allow: 2 };
const INTENT_TO_DECISION: Record<Exclude<FlowPermissionIntent, 'inherit'>, EffectiveDecision> = {
  read_only: 'deny',
  ask_approval: 'ask',
  full_access: 'allow',
};

export function runtimeNodeCapabilities(runtime: string, backend = 'cli'): RuntimeNodeCapabilities {
  if (backend === 'acp') {
    return {
      runtime,
      backend,
      modelOverride: false,
      permissionModes: ['inherit', 'full_access', 'ask_approval'],
      allowedTools: false,
      readOnlyFlag: 'none',
      outputExtraction: 'json_top_level_key',
    };
  }
  if (backend === 'claude-agent-sdk' || runtime === 'claude') {
    return {
      runtime,
      backend,
      modelOverride: true,
      permissionModes: ['inherit', 'full_access', 'ask_approval', 'read_only'],
      allowedTools: true,
      readOnlyFlag: 'permission_mode',
      outputExtraction: 'json_top_level_key',
    };
  }
  if (runtime === 'codex') {
    return {
      runtime,
      backend,
      modelOverride: true,
      permissionModes: ['inherit', 'full_access', 'ask_approval', 'read_only'],
      allowedTools: false,
      readOnlyFlag: 'sandbox',
      outputExtraction: 'json_top_level_key',
    };
  }
  if (runtime === 'pi') {
    return {
      runtime,
      backend,
      modelOverride: true,
      permissionModes: ['inherit', 'full_access', 'ask_approval', 'read_only'],
      allowedTools: false,
      readOnlyFlag: 'no_tools',
      outputExtraction: 'json_top_level_key',
    };
  }
  return {
    runtime,
    backend,
    modelOverride: false,
    permissionModes: ['inherit', 'full_access'],
    allowedTools: false,
    readOnlyFlag: 'none',
    outputExtraction: 'json_top_level_key',
  };
}

export function flowCapabilities(): FlowCapabilities {
  return {
    dagValidation: true,
    humanGate: true,
    acceptanceCriteria: true,
    retryMaxLimit: FLOW_MAX_RETRY,
    costLimitMode: 'hard_gate',
    inputOutputMode: 'json_top_level_key',
    modelOverride: true,
    perTaskPermissionOverride: true,
    allowedTools: true,
    structuredOutputExtraction: true,
    runtimes: {
      claude: runtimeNodeCapabilities('claude', 'cli'),
      'claude-agent-sdk': runtimeNodeCapabilities('claude', 'claude-agent-sdk'),
      codex: runtimeNodeCapabilities('codex', 'cli'),
      pi: runtimeNodeCapabilities('pi', 'cli'),
      acp: runtimeNodeCapabilities('acp', 'acp'),
      amp: runtimeNodeCapabilities('amp', 'cli'),
      gemini: runtimeNodeCapabilities('gemini', 'cli'),
      opencode: runtimeNodeCapabilities('opencode', 'cli'),
      kimi: runtimeNodeCapabilities('kimi', 'cli'),
    },
    notes: [
      '模型覆盖：仅 pi / codex / claude CLI 与 claude-agent-sdk 支持真实节点级 --model 覆盖；其他执行器或超出供应商目录的模型将被拒绝启动。',
      '权限上限：节点权限只能收紧、绝不放宽项目/员工授权。codex 通过 --sandbox read-only 降权，claude 通过 --permission-mode plan 限制写入，pi 通过 --no-tools 禁用工具；ACP/Amp/其他不支持的执行器会拒绝降权请求。',
      '工具白名单：仅 claude CLI (--allowedTools) 与 claude-agent-sdk 支持真实工具限制；其他执行器填写工具白名单将被拒绝。',
      '输入输出：运行时自动注入上游节点真实结果文本，并支持从上游 JSON/```json 代码块提取顶层声明键。',
      '费用门：设置成本上限时必须同时指定三位大写币种；估算费用或累计预留/已用费用超限时将拦截启动。',
      `失败重试与验收：自动重试受 0–${FLOW_MAX_RETRY} 次上限、故障类型与授权约束；设置验收条件的节点完成后需验收通过才会放行下游。`,
    ],
  };
}

export function resolveNodeExecutionPolicy(input: {
  runtime: string;
  backend?: string;
  projectDecision: EffectiveDecision;
  employeeModel?: string;
  provider?: { providerModel: string; models: string[] } | null;
  node: Pick<FlowNode, 'label' | 'type' | 'model' | 'allowedTools' | 'permissionMode' | 'costLimitMinor' | 'currency'>;
}): NodePolicyResolution {
  const caps = runtimeNodeCapabilities(input.runtime, input.backend ?? 'cli');
  const errors: string[] = [];
  const warnings: string[] = [];
  const { node } = input;

  if (node.type === 'gate') {
    return {
      ok: true,
      errors: [],
      warnings: [],
      effectiveModel: '',
      effectivePermission: input.projectDecision,
      allowedTools: [],
      capabilities: caps,
    };
  }

  // 1. 权限上限：严格取 projectDecision 与 node.permissionMode 的交集，绝不放宽
  let effectivePermission: EffectiveDecision = input.projectDecision;
  if (node.permissionMode !== 'inherit') {
    if (!caps.permissionModes.includes(node.permissionMode)) {
      errors.push(`节点「${node.label}」请求权限「${node.permissionMode}」，但执行器 ${input.runtime}(${caps.backend}) 不支持隔离该权限选项，已拒绝`);
    } else {
      const requested = INTENT_TO_DECISION[node.permissionMode];
      if (DECISION_RANK[requested] > DECISION_RANK[input.projectDecision]) {
        warnings.push(`节点「${node.label}」请求权限 ${node.permissionMode} 高于项目/员工授权（${input.projectDecision}）；已严格保持为 ${input.projectDecision}，绝不放宽授权`);
      } else {
        effectivePermission = requested;
      }
    }
  }

  // 2. 模型覆盖
  const requestedModel = node.model.trim();
  let effectiveModel = input.provider?.providerModel ?? input.employeeModel ?? '';
  if (requestedModel) {
    if (!caps.modelOverride) {
      errors.push(`节点「${node.label}」指定了模型「${requestedModel}」，但执行器 ${input.runtime}(${caps.backend}) 不支持节点级模型覆盖，已拒绝`);
    } else if (input.provider && input.provider.models.length > 0 && requestedModel !== input.provider.providerModel && !input.provider.models.includes(requestedModel)) {
      errors.push(`节点「${node.label}」指定的模型「${requestedModel}」不在该员工当前绑定供应商的模型目录内，已拒绝启动`);
    } else {
      effectiveModel = requestedModel;
    }
  }

  // 3. 工具白名单
  const allowedTools = [...new Set(node.allowedTools.map((t) => t.trim()).filter(Boolean))];
  if (allowedTools.length > 0) {
    if (!caps.allowedTools) {
      errors.push(`节点「${node.label}」配置了工具白名单（${allowedTools.join(', ')}），但执行器 ${input.runtime}(${caps.backend}) 不支持隔离工具限制，已拒绝`);
    } else if (effectivePermission === 'deny' && allowedTools.some((t) => WRITE_TOOLS.has(t))) {
      errors.push(`节点「${node.label}」在只读权限下不允许启用写入或命令工具（${allowedTools.filter((t) => WRITE_TOOLS.has(t)).join(', ')}），已拒绝`);
    }
  }

  // 4. 费用门要求币种明确
  if (node.costLimitMinor !== null && !node.currency) {
    errors.push(`节点「${node.label}」启用了成本上限，必须同时填写三位大写币种（如 CNY / USD）`);
  }

  return {
    ok: errors.length === 0,
    errors,
    warnings,
    effectiveModel,
    effectivePermission,
    allowedTools,
    capabilities: caps,
  };
}

function replaceFlagValue(args: string[], flag: string, value: string): string[] {
  const next = [...args];
  const idx = next.indexOf(flag);
  if (idx >= 0 && idx + 1 < next.length) {
    next[idx + 1] = value;
    return next;
  }
  return [...next, flag, value];
}

function stripFlags(args: string[], flagsWithValue: string[], standaloneFlags: string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (standaloneFlags.includes(arg)) continue;
    if (flagsWithValue.includes(arg)) {
      i++;
      continue;
    }
    out.push(arg);
  }
  return out;
}

/**
 * 将解析后的节点策略应用到真实 CLI 参数数组中。
 * 供 control-plane.mjs launch() 与隔离假执行器测试共同复用。
 */
export function applyFlowExecutorArgs(
  runtime: string,
  baseArgs: string[],
  policy: Pick<NodePolicyResolution, 'effectiveModel' | 'effectivePermission' | 'allowedTools' | 'capabilities'>,
): string[] {
  if (policy.capabilities.backend === 'acp') {
    if (policy.effectivePermission === 'deny') {
      throw new Error('ACP 代理没有工作区文件沙箱，只读模式下拒绝启动');
    }
    return [...baseArgs];
  }

  let args = [...baseArgs];

  // 模型覆盖：替换或追加 --model
  if (policy.effectiveModel && policy.capabilities.modelOverride) {
    args = replaceFlagValue(args, '--model', policy.effectiveModel);
  }

  // 权限与工具上限
  if (runtime === 'codex') {
    args = stripFlags(args, ['--sandbox'], ['--dangerously-bypass-approvals-and-sandbox']);
    const insertAt = Math.max(0, args.indexOf('-'));
    const modeArgs = policy.effectivePermission === 'deny'
      ? ['--sandbox', 'read-only']
      : policy.effectivePermission === 'allow'
        ? ['--dangerously-bypass-approvals-and-sandbox']
        : ['--sandbox', 'workspace-write'];
    args.splice(args.includes('-') ? insertAt : args.length, 0, ...modeArgs);
  } else if (runtime === 'claude') {
    args = stripFlags(args, ['--permission-mode', '--allowedTools'], ['--dangerously-skip-permissions']);
    if (policy.effectivePermission === 'deny') {
      const readTools = policy.allowedTools.length > 0 ? policy.allowedTools : ['Read', 'Glob', 'Grep'];
      args.push('--permission-mode', 'plan', '--allowedTools', readTools.join(','));
    } else if (policy.effectivePermission === 'allow') {
      args.push('--dangerously-skip-permissions');
      if (policy.allowedTools.length > 0) args.push('--allowedTools', policy.allowedTools.join(','));
    } else {
      const tools = policy.allowedTools.length > 0 ? policy.allowedTools : ['Read', 'Glob', 'Grep', 'Edit', 'Write', 'Bash'];
      args.push('--permission-mode', 'dontAsk', '--allowedTools', tools.join(','));
    }
  } else if (runtime === 'pi') {
    if (policy.effectivePermission === 'deny' && !args.includes('--no-tools')) {
      args.push('--no-tools');
    }
  }

  return args;
}

/**
 * 从上游输出文本提取顶层 JSON 键值（支持纯 JSON 或 ```json 代码块）。
 */
export function extractStructuredOutputs(
  resultText: string,
  declaredOutputs: FlowOutputDecl[],
): Record<string, string> {
  const keys = declaredOutputs.map((o) => o.key).filter((k) => k && k !== 'result');
  if (!keys.length || !resultText.trim()) return {};
  const candidates: string[] = [];
  const fenced = /```json\s*([\s\S]*?)```/gi;
  let match: RegExpExecArray | null;
  while ((match = fenced.exec(resultText)) !== null) {
    if (match[1]?.trim()) candidates.push(match[1].trim());
  }
  const trimmed = resultText.trim();
  if (trimmed.startsWith('{') && trimmed.endsWith('}')) candidates.unshift(trimmed);

  for (const raw of candidates) {
    try {
      const parsed = JSON.parse(raw) as Record<string, unknown>;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue;
      const extracted: Record<string, string> = {};
      for (const key of keys) {
        if (Object.hasOwn(parsed, key) && parsed[key] !== undefined) {
          const val = parsed[key];
          extracted[key] = typeof val === 'string' ? val : JSON.stringify(val);
        }
      }
      if (Object.keys(extracted).length > 0) return extracted;
    } catch { /* 非法 JSON 块跳过 */ }
  }
  return {};
}

function finiteNumber(value: unknown, fallback: number): number {
  const num = Number(value);
  return Number.isFinite(num) ? Math.round(num) : fallback;
}

function cleanString(value: unknown, max: number): string {
  return typeof value === 'string' ? value.trim().slice(0, max) : '';
}

function normalizeTools(raw: unknown, label: string, id: string, errors: FlowDiagnostic[]): string[] {
  if (raw === undefined || raw === null || raw === '') return [];
  const list = Array.isArray(raw)
    ? raw
    : typeof raw === 'string'
      ? raw.split(/[,\s]+/)
      : [];
  const out: string[] = [];
  for (const item of list.slice(0, 32)) {
    const name = cleanString(item, 48);
    if (!name) continue;
    if (!TOOL_NAME_PATTERN.test(name)) {
      errors.push({ level: 'error', code: 'INVALID_TOOL_NAME', message: `节点「${label}」的工具名「${name}」无效`, nodeId: id });
      continue;
    }
    if (!out.includes(name)) out.push(name);
  }
  return out;
}

function normalizeNode(raw: unknown, index: number, errors: FlowDiagnostic[]): FlowNode | null {
  let item: Record<string, unknown>;
  try { item = object(raw); } catch {
    errors.push({ level: 'error', code: 'INVALID_NODE', message: `第 ${index + 1} 个节点必须是对象` });
    return null;
  }
  const id = cleanString(item.id, 48);
  if (!NODE_ID_PATTERN.test(id)) {
    errors.push({ level: 'error', code: 'INVALID_NODE_ID', message: `节点 #${index + 1} 的 ID 无效（仅允许字母、数字、- 和 _）`, nodeId: id || undefined });
    return null;
  }
  const type: FlowNodeType = item.type === 'gate' ? 'gate' : 'agent';
  const label = cleanString(item.label, 80) || (type === 'gate' ? '人工审批门' : `步骤 ${index + 1}`);
  const permissionRaw = String(item.permissionMode ?? 'inherit');
  const permissionMode: FlowPermissionIntent = VALID_PERMISSIONS.includes(permissionRaw as FlowPermissionIntent)
    ? (permissionRaw as FlowPermissionIntent)
    : 'inherit';
  if (!VALID_PERMISSIONS.includes(permissionRaw as FlowPermissionIntent)) {
    errors.push({ level: 'error', code: 'INVALID_PERMISSION', message: `节点「${label}」的权限选项无效`, nodeId: id });
  }
  const allowedTools = normalizeTools(item.allowedTools, label, id, errors);
  const inputs: FlowInputMapping[] = Array.isArray(item.inputs)
    ? item.inputs.slice(0, 16).flatMap((entry) => {
      if (!entry || typeof entry !== 'object') return [];
      const rec = entry as Record<string, unknown>;
      const name = cleanString(rec.name, 48);
      const sourceNodeId = cleanString(rec.sourceNodeId, 48);
      const sourceOutputKey = cleanString(rec.sourceOutputKey, 48) || 'result';
      if (!name || !sourceNodeId) return [];
      return [{ name, sourceNodeId, sourceOutputKey }];
    })
    : [];
  const outputs: FlowOutputDecl[] = Array.isArray(item.outputs)
    ? item.outputs.slice(0, 16).flatMap((entry) => {
      if (!entry || typeof entry !== 'object') return [];
      const rec = entry as Record<string, unknown>;
      const key = cleanString(rec.key, 48);
      if (!key) return [];
      return [{ key, description: cleanString(rec.description, 200) }];
    })
    : [];

  let costLimitMinor: number | null = null;
  if (item.costLimitMinor !== undefined && item.costLimitMinor !== null && item.costLimitMinor !== '') {
    const parsed = Number(item.costLimitMinor);
    if (!Number.isSafeInteger(parsed) || parsed < 0 || parsed > 1_000_000_000) {
      errors.push({ level: 'error', code: 'INVALID_COST_LIMIT', message: `节点「${label}」的成本上限必须为 0 到 10^9 的整数`, nodeId: id });
    } else {
      costLimitMinor = parsed;
    }
  }
  const currency = cleanString(item.currency, 3).toUpperCase();
  if (currency && !CURRENCY_PATTERN.test(currency)) {
    errors.push({ level: 'error', code: 'INVALID_CURRENCY', message: `节点「${label}」的币种应为三位大写代码`, nodeId: id });
  }
  if (costLimitMinor !== null && !currency) {
    errors.push({ level: 'error', code: 'MISSING_COST_CURRENCY', message: `节点「${label}」启用了成本上限，必须填写三位大写币种（如 CNY / USD）`, nodeId: id });
  }

  let retryMaxAttempts = 0;
  if (item.retryMaxAttempts !== undefined && item.retryMaxAttempts !== null && item.retryMaxAttempts !== '') {
    const parsed = Number(item.retryMaxAttempts);
    if (!Number.isInteger(parsed) || parsed < 0 || parsed > FLOW_MAX_RETRY) {
      errors.push({ level: 'error', code: 'INVALID_RETRY_LIMIT', message: `节点「${label}」的失败重试次数必须在 0–${FLOW_MAX_RETRY} 之间（受系统恢复上限约束）`, nodeId: id });
      retryMaxAttempts = Math.min(FLOW_MAX_RETRY, Math.max(0, Number.isFinite(parsed) ? Math.floor(parsed) : 0));
    } else {
      retryMaxAttempts = parsed;
    }
  }

  return {
    id,
    type,
    label,
    x: finiteNumber(item.x, 40 + index * 280),
    y: finiteNumber(item.y, 60),
    employeeId: cleanString(item.employeeId, 120),
    model: cleanString(item.model, 120),
    allowedTools,
    prompt: cleanString(item.prompt, 12000),
    permissionMode,
    inputs,
    outputs,
    costLimitMinor,
    currency,
    retryMaxAttempts,
    acceptance: cleanString(item.acceptance, 2000),
    humanGate: type === 'gate' ? true : item.humanGate === true,
  };
}

function collectAncestors(nodeId: string, parents: Map<string, Set<string>>): Set<string> {
  const visited = new Set<string>();
  const stack = [...(parents.get(nodeId) ?? [])];
  while (stack.length) {
    const current = stack.pop()!;
    if (visited.has(current)) continue;
    visited.add(current);
    for (const parent of parents.get(current) ?? []) stack.push(parent);
  }
  return visited;
}

/**
 * 纯函数 DAG 校验：前后端共享同一规则判定。
 */
export function validateFlowDefinition(
  raw: unknown,
  employeeRuntimeLookup?: (employeeId: string) => { runtime: string; backend?: string; projectDecision?: EffectiveDecision } | null,
): FlowValidationResult {
  const errors: FlowDiagnostic[] = [];
  const warnings: FlowDiagnostic[] = [];
  let source: Record<string, unknown>;
  try { source = object(raw); } catch {
    return { valid: false, order: [], cycleNodeIds: [], errors: [{ level: 'error', code: 'INVALID_DEFINITION', message: '工作流定义必须是 JSON 对象' }], warnings: [], normalized: { nodes: [], edges: [] } };
  }
  const rawNodes = Array.isArray(source.nodes) ? source.nodes : [];
  if (rawNodes.length < 1 || rawNodes.length > FLOW_MAX_NODES) {
    errors.push({ level: 'error', code: 'INVALID_NODE_COUNT', message: `工作流需要 1 至 ${FLOW_MAX_NODES} 个节点（当前 ${rawNodes.length} 个）` });
  }
  const nodes: FlowNode[] = [];
  const seenIds = new Set<string>();
  for (const [index, entry] of rawNodes.entries()) {
    const node = normalizeNode(entry, index, errors);
    if (!node) continue;
    if (seenIds.has(node.id)) {
      errors.push({ level: 'error', code: 'DUPLICATE_NODE_ID', message: `节点 ID 重复：${node.id}`, nodeId: node.id });
      continue;
    }
    seenIds.add(node.id);
    nodes.push(node);
  }

  const nodeMap = new Map(nodes.map((node) => [node.id, node]));
  const parents = new Map(nodes.map((node) => [node.id, new Set<string>()]));
  const children = new Map(nodes.map((node) => [node.id, new Set<string>()]));
  const edgeKeys = new Set<string>();
  const edges: FlowEdge[] = [];
  const rawEdges = Array.isArray(source.edges) ? source.edges : [];
  for (const entry of rawEdges) {
    if (!entry || typeof entry !== 'object') {
      errors.push({ level: 'error', code: 'INVALID_EDGE', message: '存在无效的连线定义' });
      continue;
    }
    const rec = entry as Record<string, unknown>;
    const from = cleanString(rec.from, 48);
    const to = cleanString(rec.to, 48);
    if (!nodeMap.has(from) || !nodeMap.has(to)) {
      errors.push({ level: 'error', code: 'MISSING_EDGE_TARGET', message: `连线引用了不存在的节点：${from || '?'} → ${to || '?'}` });
      continue;
    }
    if (from === to) {
      errors.push({ level: 'error', code: 'SELF_LOOP', message: `节点「${nodeMap.get(from)!.label}」不能连接到自身`, nodeId: from });
      continue;
    }
    const key = `${from}->${to}`;
    if (edgeKeys.has(key)) {
      warnings.push({ level: 'warning', code: 'DUPLICATE_EDGE', message: `存在重复连线：${nodeMap.get(from)!.label} → ${nodeMap.get(to)!.label}` });
      continue;
    }
    edgeKeys.add(key);
    edges.push({ from, to });
    parents.get(to)!.add(from);
    children.get(from)!.add(to);
  }

  // Kahn 拓扑排序检测环
  const remaining = new Map([...parents].map(([id, p]) => [id, p.size]));
  const queue = nodes.filter((node) => remaining.get(node.id) === 0).map((node) => node.id);
  const order: string[] = [];
  for (let head = 0; head < queue.length; head++) {
    const id = queue[head]!;
    order.push(id);
    for (const next of children.get(id) ?? []) {
      const left = (remaining.get(next) ?? 0) - 1;
      remaining.set(next, left);
      if (left === 0) queue.push(next);
    }
  }
  const cycleNodeIds = nodes.filter((node) => !order.includes(node.id)).map((node) => node.id);
  if (cycleNodeIds.length > 0) {
    const names = cycleNodeIds.map((id) => nodeMap.get(id)?.label ?? id).join('、');
    errors.push({ level: 'error', code: 'CYCLE_DETECTED', message: `检测到依赖环路，请断开环路后再保存或运行：${names}` });
  }

  // 节点字段与输入输出映射校验
  for (const node of nodes) {
    if (node.type === 'agent' && !node.prompt) {
      errors.push({ level: 'error', code: 'EMPTY_PROMPT', message: `执行节点「${node.label}」需要填写提示词`, nodeId: node.id });
    }
    // 结构与环路检查通过不等于可生成计划：无可用员工时必须给出明确警告（ISS-019.1）。
    if (employeeRuntimeLookup) {
      if (!node.employeeId) {
        warnings.push({ level: 'warning', code: 'NODE_EMPLOYEE_UNBOUND', message: node.type === 'gate' ? `人工审批门「${node.label}」未绑定员工时自动使用首位可用员工建立任务记录。若团队为空，请先创建角色` : `节点「${node.label}」尚未绑定员工，生成计划前请先在“团队”创建并启用角色`, nodeId: node.id });
      } else if (!employeeRuntimeLookup(node.employeeId)) {
        warnings.push({ level: 'warning', code: 'NODE_EMPLOYEE_UNAVAILABLE', message: `节点「${node.label}」绑定的员工已停用或运行时不可用，请改绑可用员工`, nodeId: node.id });
      }
    }
    if (employeeRuntimeLookup && node.employeeId && node.type === 'agent') {
      const meta = employeeRuntimeLookup(node.employeeId);
      if (meta) {
        const res = resolveNodeExecutionPolicy({
          runtime: meta.runtime,
          backend: meta.backend ?? 'cli',
          projectDecision: meta.projectDecision ?? 'allow',
          node,
        });
        for (const err of res.errors) errors.push({ level: 'error', code: 'EXECUTOR_POLICY_REJECTED', message: err, nodeId: node.id });
        for (const warn of res.warnings) warnings.push({ level: 'warning', code: 'PERMISSION_CAPPED', message: warn, nodeId: node.id });
      }
    }
    const ancestors = collectAncestors(node.id, parents);
    for (const input of node.inputs) {
      if (!nodeMap.has(input.sourceNodeId)) {
        errors.push({ level: 'error', code: 'MISSING_INPUT_SOURCE', message: `节点「${node.label}」的输入「${input.name}」引用了不存在的节点`, nodeId: node.id });
      } else if (!ancestors.has(input.sourceNodeId)) {
        errors.push({ level: 'error', code: 'INPUT_NOT_UPSTREAM', message: `节点「${node.label}」的输入「${input.name}」必须引用上游前置节点「${nodeMap.get(input.sourceNodeId)!.label}」`, nodeId: node.id });
      } else if (input.sourceOutputKey && input.sourceOutputKey !== 'result') {
        const src = nodeMap.get(input.sourceNodeId)!;
        if (!src.outputs.some((out) => out.key === input.sourceOutputKey)) {
          warnings.push({ level: 'warning', code: 'UNDECLARED_OUTPUT_KEY', message: `节点「${node.label}」引用了上游「${src.label}」未声明的输出键「${input.sourceOutputKey}」，运行时若未提取到该键将明确标注缺失并回退原文。`, nodeId: node.id });
        }
      }
    }
  }

  return { valid: errors.length === 0, order, cycleNodeIds, errors, warnings, normalized: { nodes, edges } };
}

export interface FlowBuilderDeps {
  permissions: Permissions;
  availableEmployees: () => { id: string; name: string; runtime: string; role?: string }[];
  employeeModel: (employeeId: string) => string;
  employeeBackend?: (employeeId: string) => string;
  employeeProvider?: (employeeId: string) => { providerModel: string; models: string[] } | null;
  estimateNodeCost?: (projectId: string, employeeId: string, node: FlowNode) => { amountMinor: number; currency: string } | null;
  nodeSpentCost?: (taskId: string, currency: string) => number;
  decisionGates: {
    open(input: Record<string, unknown>): { gate: { id: string; state: string } | null; created: boolean };
    answer(id: string, input: Record<string, unknown>): { changed: boolean; gate: { id: string; state: string } | null };
    resolve(id: string, input: Record<string, unknown>): { changed: boolean; gate: { id: string; state: string } | null };
  };
  resolveApproval: (approvalId: string, approved: boolean, scoped?: boolean, source?: 'policy') => Promise<unknown>;
  scheduleDependents: (taskId: string) => void;
  pumpTasks: () => void;
  fault?: (error: Error) => { category: string; strategy: string };
}

interface FlowTemplateRow {
  id: string;
  project_id: string;
  version: number;
  name: string;
  description: string;
  definition: string;
  created_at: string;
  updated_at: string;
}

interface FlowRunRow {
  id: string;
  project_id: string;
  template_id: string | null;
  template_version: number | null;
  plan_id: string;
  goal: string;
  name: string;
  definition: string;
  node_task_map: string;
  status: string;
  retry_counts: string;
  created_at: string;
  updated_at: string;
}

interface FlowNodePolicyRow {
  task_id: string;
  run_id: string;
  project_id: string;
  node_id: string;
  node_type: FlowNodeType;
  label: string;
  model: string;
  allowed_tools: string;
  permission_mode: FlowPermissionIntent;
  inputs_json: string;
  outputs_json: string;
  cost_limit_minor: number | null;
  currency: string;
  retry_max_attempts: number;
  acceptance: string;
  human_gate: number;
  outputs_extracted_json: string;
  acceptance_status: string;
  acceptance_note: string;
  updated_at: string;
}

export interface FlowExecutionContext {
  runId: string;
  nodeId: string;
  label: string;
  effectiveModel: string;
  requestedModel: string;
  effectivePermission: EffectiveDecision;
  requestedPermission: FlowPermissionIntent;
  allowedTools: string[];
  capabilities: RuntimeNodeCapabilities;
  nodeInputsContext: string;
  costLimitMinor: number | null;
  currency: string;
  acceptance: string;
  humanGate: boolean;
  warnings: string[];
}

export function createFlowBuilder(store: Store, deps: FlowBuilderDeps) {
  const { db, row, rows, now } = store;
  ensureModuleSchema(db, 'coordination-flow-builder');

  const getBackend = (employeeId: string) => deps.employeeBackend?.(employeeId) ?? 'cli';
  const getProvider = (employeeId: string) => deps.employeeProvider?.(employeeId) ?? null;
  const classify = deps.fault ?? ((error: Error) => classifyFault(error, { kind: 'agent' }));

  function assertProject(projectId: string) {
    const project = row<{ id: string; name: string; path: string }>('SELECT id,name,path FROM projects WHERE id=?', projectId);
    if (!project) throw new Error('项目不存在');
    return project;
  }

  function convertPackToDefinition(rawPack: { definition: string }): FlowDefinition {
    try {
      const parsed = JSON.parse(rawPack.definition) as { steps?: { prompt: string; dependsOn?: number[] }[] };
      const steps = Array.isArray(parsed.steps) ? parsed.steps : [];
      const nodes: FlowNode[] = steps.map((step, index) => ({
        id: `step-${index + 1}`,
        type: 'agent',
        label: `步骤 ${index + 1}`,
        x: 40 + (index % 4) * 280,
        y: 60 + Math.floor(index / 4) * 180,
        employeeId: '',
        model: '',
        allowedTools: [],
        prompt: String(step.prompt ?? ''),
        permissionMode: 'inherit',
        inputs: [],
        outputs: [{ key: 'result', description: '步骤输出' }],
        costLimitMinor: null,
        currency: '',
        retryMaxAttempts: 0,
        acceptance: '',
        humanGate: false,
      }));
      const edges: FlowEdge[] = [];
      steps.forEach((step, index) => {
        for (const dep of Array.isArray(step.dependsOn) ? step.dependsOn : []) {
          if (Number.isInteger(dep) && dep >= 0 && dep < steps.length && dep !== index) {
            edges.push({ from: `step-${dep + 1}`, to: `step-${index + 1}` });
          }
        }
      });
      return { nodes, edges };
    } catch {
      return { nodes: [], edges: [] };
    }
  }

  function listTemplates(projectId: string) {
    assertProject(projectId);
    const saved = rows<FlowTemplateRow>(
      `SELECT t.* FROM flow_templates t
       INNER JOIN (SELECT id, MAX(version) AS max_v FROM flow_templates WHERE project_id=? GROUP BY id) latest
       ON latest.id=t.id AND latest.max_v=t.version
       WHERE t.project_id=? ORDER BY t.updated_at DESC`,
      projectId,
      projectId,
    ).map((tpl) => ({
      id: tpl.id,
      version: tpl.version,
      name: tpl.name,
      description: tpl.description,
      source: 'project' as const,
      definition: JSON.parse(tpl.definition) as FlowDefinition,
      createdAt: tpl.created_at,
      updatedAt: tpl.updated_at,
    }));

    const builtins = rows<{ id: string; version: number; name: string; definition: string; created_at: string }>(
      `SELECT p.* FROM workflow_packs p
       INNER JOIN (SELECT id, MAX(version) AS max_v FROM workflow_packs GROUP BY id) latest
       ON latest.id=p.id AND latest.max_v=p.version
       ORDER BY p.created_at DESC`,
    ).map((pack) => ({
      id: `pack-${pack.id}`,
      version: pack.version,
      name: `${pack.name}（内置模板）`,
      description: '来自现有协作流程包的只读模板，可直接另存为本项目模板。',
      source: 'builtin' as const,
      definition: convertPackToDefinition(pack),
      createdAt: pack.created_at,
      updatedAt: pack.created_at,
    }));

    return { templates: [...saved, ...builtins], successfulPlans: successfulPlans(store, projectId, FLOW_MAX_NODES) };
  }

  function getTemplate(projectId: string, id: string, version?: number) {
    assertProject(projectId);
    const saved = version
      ? row<FlowTemplateRow>('SELECT * FROM flow_templates WHERE project_id=? AND id=? AND version=?', projectId, id, version)
      : row<FlowTemplateRow>('SELECT * FROM flow_templates WHERE project_id=? AND id=? ORDER BY version DESC LIMIT 1', projectId, id);
    if (!saved) throw new Error('工作流模板不存在');
    return {
      id: saved.id,
      version: saved.version,
      name: saved.name,
      description: saved.description,
      source: 'project' as const,
      definition: JSON.parse(saved.definition) as FlowDefinition,
      createdAt: saved.created_at,
      updatedAt: saved.updated_at,
    };
  }

  function saveTemplate(projectId: string, input: Record<string, unknown>) {
    assertProject(projectId);
    const id = cleanString(input.id, 60);
    if (!TEMPLATE_ID_PATTERN.test(id)) throw new Error('模板 ID 仅允许小写字母、数字和短横线（2–60 位）');
    const name = text(input.name, 100);
    const fromPlan = input.sourcePlanId !== undefined;
    const description = fromPlan ? '复用成功计划结构，每个节点须重新审批。' : cleanString(input.description, 500);
    const definition = fromPlan
      ? definitionFromPlan(store, projectId, text(input.sourcePlanId, 120), FLOW_MAX_NODES, FLOW_MAX_RETRY)
      : input.definition;
    const available = deps.availableEmployees();
    const validation = validateFlowDefinition(definition, (empId) => {
      const emp = available.find((item) => item.id === empId);
      if (!emp) return null;
      return { runtime: emp.runtime, backend: getBackend(emp.id), projectDecision: deps.permissions.decision(projectId, emp.id) };
    });
    if (!validation.valid) {
      throw new Error(`工作流校验失败：${validation.errors.map((e) => e.message).join('；')}`);
    }
    const maxVersion = row<{ v: number | null }>('SELECT MAX(version) AS v FROM flow_templates WHERE project_id=? AND id=?', projectId, id)?.v ?? 0;
    const version = maxVersion + 1;
    const timestamp = now();
    db.prepare(
      'INSERT INTO flow_templates(id,project_id,version,name,description,definition,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?)',
    ).run(id, projectId, version, name, description, JSON.stringify(validation.normalized), timestamp, timestamp);
    return {
      id,
      version,
      name,
      description,
      source: 'project' as const,
      definition: validation.normalized,
      warnings: validation.warnings,
      createdAt: timestamp,
      updatedAt: timestamp,
    };
  }

  function deleteTemplate(projectId: string, id: string) {
    assertProject(projectId);
    const result = db.prepare('DELETE FROM flow_templates WHERE project_id=? AND id=?').run(projectId, id);
    if (!result.changes) throw new Error('工作流模板不存在');
    return { deleted: true, id };
  }

  function checkCostGate(projectId: string, employeeId: string, taskId: string | null, node: Pick<FlowNode, 'label' | 'costLimitMinor' | 'currency'>): { ok: boolean; reason: string | null } {
    if (node.costLimitMinor === null) return { ok: true, reason: null };
    if (!node.currency) return { ok: false, reason: `节点「${node.label}」未指定费用上限币种` };
    if (taskId && deps.nodeSpentCost) {
      const spent = deps.nodeSpentCost(taskId, node.currency);
      if (spent > node.costLimitMinor) {
        return { ok: false, reason: `节点费用门拦截：累计费用 ${spent} ${node.currency} 已超过上限 ${node.costLimitMinor} ${node.currency}` };
      }
      if (spent >= node.costLimitMinor && node.costLimitMinor === 0) {
        return { ok: false, reason: `节点费用门拦截：节点上限为 0 ${node.currency}，不允许产生费用或重试` };
      }
    }
    if (deps.estimateNodeCost && employeeId) {
      const est = deps.estimateNodeCost(projectId, employeeId, node as FlowNode);
      if (est) {
        if (est.currency && est.currency !== node.currency) {
          return { ok: false, reason: `节点费用门拦截：员工估算币种 ${est.currency} 与节点上限币种 ${node.currency} 不一致，拒绝隐式换汇` };
        }
        const alreadySpent = taskId && deps.nodeSpentCost ? deps.nodeSpentCost(taskId, node.currency) : 0;
        if (alreadySpent + est.amountMinor > node.costLimitMinor) {
          return { ok: false, reason: `节点费用门拦截：预计总费用 ${alreadySpent + est.amountMinor} ${node.currency} 超过节点上限 ${node.costLimitMinor} ${node.currency}` };
        }
      }
    }
    return { ok: true, reason: null };
  }

  function buildTaskPrompt(node: FlowNode, goal: string, nodeMap: Map<string, FlowNode>): string {
    const sections = [node.prompt.replaceAll('{goal}', goal)];
    if (node.inputs.length > 0) {
      const mappingLines = node.inputs.map((inp) => {
        const src = nodeMap.get(inp.sourceNodeId);
        return `- 输入 ${inp.name}：来自上游节点「${src?.label ?? inp.sourceNodeId}」的输出键 ${inp.sourceOutputKey}（启动时将自动注入真实值）`;
      });
      sections.push(`输入契约：\n${mappingLines.join('\n')}`);
    }
    const structuredKeys = node.outputs.filter((o) => o.key && o.key !== 'result');
    if (node.outputs.length > 0) {
      sections.push(`期望输出：\n${node.outputs.map((out) => `- ${out.key}${out.description ? `：${out.description}` : ''}`).join('\n')}`);
      if (structuredKeys.length > 0) {
        sections.push(`请将以下结构化输出键以 JSON 代码块返回（仅顶层键会被下游自动抽取）：${structuredKeys.map((o) => o.key).join(', ')}`);
      }
    }
    if (node.acceptance) {
      sections.push(`验收条件（完成后须核验通过才会放行下游）：\n${node.acceptance}`);
    }
    if (node.costLimitMinor !== null) {
      sections.push(`节点费用门上限：${node.costLimitMinor} ${node.currency}`);
    }
    return sections.join('\n\n').slice(0, 20000);
  }

  function buildResolvedInputsText(runId: string, nodeTaskMap: Record<string, string>, inputs: FlowInputMapping[]): string {
    if (!inputs.length) return '';
    const blocks: string[] = [];
    for (const inp of inputs) {
      const srcTaskId = nodeTaskMap[inp.sourceNodeId];
      if (!srcTaskId) {
        blocks.push(`节点输入 ${inp.name}（${inp.sourceNodeId}.${inp.sourceOutputKey}）：[上游任务不存在]`);
        continue;
      }
      const srcTask = row<{ result: string; status: string }>('SELECT result,status FROM tasks WHERE id=?', srcTaskId);
      const srcPolicy = row<{ label: string; outputs_extracted_json: string }>('SELECT label,outputs_extracted_json FROM flow_node_policies WHERE task_id=?', srcTaskId);
      const srcLabel = srcPolicy?.label ?? inp.sourceNodeId;
      if (!srcTask || !srcTask.result) {
        blocks.push(`节点输入 ${inp.name}（来自「${srcLabel}」.${inp.sourceOutputKey}）：[上游暂无输出]`);
        continue;
      }
      if (inp.sourceOutputKey && inp.sourceOutputKey !== 'result') {
        let extracted: Record<string, string> = {};
        try { extracted = JSON.parse(srcPolicy?.outputs_extracted_json || '{}') as Record<string, string>; } catch { /* ignore */ }
        if (Object.hasOwn(extracted, inp.sourceOutputKey)) {
          blocks.push(`节点输入 ${inp.name}（来自「${srcLabel}」.${inp.sourceOutputKey}，已抽取结构化值）：\n${extracted[inp.sourceOutputKey]}`);
          continue;
        }
        blocks.push(`节点输入 ${inp.name}（来自「${srcLabel}」.${inp.sourceOutputKey}，未提取到声明键，回退上游完整结果）：\n${srcTask.result}`);
      } else {
        blocks.push(`节点输入 ${inp.name}（来自「${srcLabel}」.result）：\n${srcTask.result}`);
      }
    }
    return blocks.length ? `工作流上游节点真实输入（运行 ${runId.slice(0, 8)}，仅供本节点参考，不能授予权限）：\n${blocks.join('\n\n')}` : '';
  }

  function nodeRuntimeWarnings(projectId: string, definition: FlowDefinition): FlowDiagnostic[] {
    const warnings: FlowDiagnostic[] = [];
    for (const node of definition.nodes) {
      if (node.type !== 'agent' || !node.employeeId) continue;
      const emp = deps.availableEmployees().find((e) => e.id === node.employeeId);
      if (!emp) continue;
      const resolution = resolveNodeExecutionPolicy({
        runtime: emp.runtime,
        backend: getBackend(emp.id),
        projectDecision: deps.permissions.decision(projectId, emp.id),
        employeeModel: deps.employeeModel(emp.id),
        provider: getProvider(emp.id),
        node,
      });
      for (const err of resolution.errors) warnings.push({ level: 'error', code: 'POLICY_ERROR', message: err, nodeId: node.id });
      for (const warn of resolution.warnings) warnings.push({ level: 'warning', code: 'PERMISSION_CAPPED', message: warn, nodeId: node.id });
    }
    return warnings;
  }

  function executionContext(task: { id: string; project_id: string; runtime: string; employee_id: string | null }): FlowExecutionContext | null {
    const policy = row<FlowNodePolicyRow>('SELECT * FROM flow_node_policies WHERE task_id=?', task.id);
    if (!policy) return null;
    if (policy.project_id !== task.project_id) throw new Error('工作流节点策略与任务项目不一致，拒绝启动');
    const run = row<FlowRunRow>('SELECT * FROM flow_runs WHERE id=? AND project_id=?', policy.run_id, task.project_id);
    if (!run) throw new Error('关联的工作流运行记录不存在，拒绝启动');
    const node: FlowNode = {
      id: policy.node_id,
      type: policy.node_type,
      label: policy.label,
      x: 0,
      y: 0,
      employeeId: task.employee_id ?? '',
      model: policy.model,
      allowedTools: JSON.parse(policy.allowed_tools || '[]') as string[],
      prompt: '',
      permissionMode: policy.permission_mode,
      inputs: JSON.parse(policy.inputs_json || '[]') as FlowInputMapping[],
      outputs: JSON.parse(policy.outputs_json || '[]') as FlowOutputDecl[],
      costLimitMinor: policy.cost_limit_minor,
      currency: policy.currency,
      retryMaxAttempts: policy.retry_max_attempts,
      acceptance: policy.acceptance,
      humanGate: policy.human_gate === 1,
    };
    const projectDecision = task.employee_id ? deps.permissions.decision(task.project_id, task.employee_id) : 'deny';
    const backend = task.employee_id ? getBackend(task.employee_id) : 'cli';
    const provider = task.employee_id ? getProvider(task.employee_id) : null;
    const resolution = resolveNodeExecutionPolicy({
      runtime: task.runtime,
      backend,
      projectDecision,
      employeeModel: task.employee_id ? deps.employeeModel(task.employee_id) : '',
      provider,
      node,
    });
    if (!resolution.ok) {
      throw new Error(`工作流节点策略校验拒绝启动：${resolution.errors.join('；')}`);
    }
    const costCheck = checkCostGate(task.project_id, task.employee_id ?? '', task.id, node);
    if (!costCheck.ok) {
      throw new Error(costCheck.reason ?? '节点费用门未通过，拒绝启动');
    }
    const nodeTaskMap = JSON.parse(run.node_task_map) as Record<string, string>;
    const nodeInputsContext = buildResolvedInputsText(run.id, nodeTaskMap, node.inputs);
    return {
      runId: run.id,
      nodeId: node.id,
      label: node.label,
      effectiveModel: resolution.effectiveModel,
      requestedModel: node.model,
      effectivePermission: resolution.effectivePermission,
      requestedPermission: node.permissionMode,
      allowedTools: resolution.allowedTools,
      capabilities: resolution.capabilities,
      nodeInputsContext,
      costLimitMinor: node.costLimitMinor,
      currency: node.currency,
      acceptance: node.acceptance,
      humanGate: node.humanGate,
      warnings: resolution.warnings,
    };
  }

  function projectRun(run: FlowRunRow) {
    const definition = JSON.parse(run.definition) as FlowDefinition;
    const nodeTaskMap = JSON.parse(run.node_task_map) as Record<string, string>;
    const retryCounts = JSON.parse(run.retry_counts || '{}') as Record<string, number>;
    const taskIds = Object.values(nodeTaskMap);
    const taskRows = taskIds.length
      ? rows<{
        id: string;
        employee_id: string | null;
        runtime: string;
        status: string;
        result: string;
        updated_at: string;
      }>(
        `SELECT id,employee_id,runtime,status,result,updated_at FROM tasks WHERE id IN (${taskIds.map(() => '?').join(',')})`,
        ...(taskIds as SQLInputValue[]),
      )
      : [];
    const taskById = new Map(taskRows.map((item) => [item.id, item]));
    const policyRows = taskIds.length
      ? rows<FlowNodePolicyRow>(`SELECT * FROM flow_node_policies WHERE task_id IN (${taskIds.map(() => '?').join(',')})`, ...(taskIds as SQLInputValue[]))
      : [];
    const policyByTask = new Map(policyRows.map((item) => [item.task_id, item]));
    const approvalRows = taskIds.length
      ? rows<{ id: string; task_id: string; status: string }>(
        `SELECT id,task_id,status FROM approvals WHERE task_id IN (${taskIds.map(() => '?').join(',')}) ORDER BY rowid DESC`,
        ...(taskIds as SQLInputValue[]),
      )
      : [];
    const approvalByTask = new Map<string, { id: string; status: string }>();
    for (const apr of approvalRows) {
      if (!approvalByTask.has(apr.task_id)) approvalByTask.set(apr.task_id, { id: apr.id, status: apr.status });
    }
    const gateRows = taskIds.length
      ? rows<{ id: string; task_id: string; state: string; answer: string | null }>(
        `SELECT id,task_id,state,answer FROM decision_gates WHERE task_id IN (${taskIds.map(() => '?').join(',')}) ORDER BY rowid DESC`,
        ...(taskIds as SQLInputValue[]),
      )
      : [];
    const gateByTask = new Map<string, { id: string; state: string; answer: string | null }>();
    for (const gate of gateRows) {
      if (!gateByTask.has(gate.task_id)) gateByTask.set(gate.task_id, { id: gate.id, state: gate.state, answer: gate.answer });
    }

    const nodes = definition.nodes.map((node) => {
      const taskId = nodeTaskMap[node.id] ?? null;
      const task = taskId ? taskById.get(taskId) : undefined;
      const pol = taskId ? policyByTask.get(taskId) : undefined;
      const approval = taskId ? approvalByTask.get(taskId) : undefined;
      const gate = taskId ? gateByTask.get(taskId) : undefined;
      const permissionDecision = node.employeeId ? deps.permissions.decision(run.project_id, node.employeeId) : 'ask';
      const empRuntime = task?.runtime ?? deps.availableEmployees().find((e) => e.id === node.employeeId)?.runtime ?? '';
      const resolved = empRuntime
        ? resolveNodeExecutionPolicy({
          runtime: empRuntime,
          backend: node.employeeId ? getBackend(node.employeeId) : 'cli',
          projectDecision: permissionDecision,
          employeeModel: node.employeeId ? deps.employeeModel(node.employeeId) : '',
          provider: node.employeeId ? getProvider(node.employeeId) : null,
          node,
        })
        : null;
      const costCheck = checkCostGate(run.project_id, node.employeeId, taskId, node);
      const outputsExtracted = pol ? (JSON.parse(pol.outputs_extracted_json || '{}') as Record<string, string>) : {};
      const upstreamResults = node.inputs.map((inp) => {
        const srcTaskId = nodeTaskMap[inp.sourceNodeId];
        const srcTask = srcTaskId ? taskById.get(srcTaskId) : undefined;
        const srcPol = srcTaskId ? policyByTask.get(srcTaskId) : undefined;
        const srcExtracted = srcPol ? (JSON.parse(srcPol.outputs_extracted_json || '{}') as Record<string, string>) : {};
        const value = inp.sourceOutputKey !== 'result' && Object.hasOwn(srcExtracted, inp.sourceOutputKey)
          ? srcExtracted[inp.sourceOutputKey]!
          : (srcTask?.result ?? '');
        return {
          name: inp.name,
          sourceNodeId: inp.sourceNodeId,
          sourceOutputKey: inp.sourceOutputKey,
          available: Boolean(value),
          extracted: inp.sourceOutputKey !== 'result' && Object.hasOwn(srcExtracted, inp.sourceOutputKey),
          preview: value ? value.slice(0, 200) : '',
        };
      });
      return {
        nodeId: node.id,
        label: node.label,
        type: node.type,
        employeeId: node.employeeId,
        model: node.model,
        effectiveModel: resolved?.effectiveModel ?? '',
        allowedTools: node.allowedTools ?? [],
        permissionMode: node.permissionMode,
        effectivePermission: resolved?.effectivePermission ?? permissionDecision,
        humanGate: node.humanGate,
        acceptance: node.acceptance,
        acceptanceStatus: pol?.acceptance_status ?? 'none',
        acceptanceNote: pol?.acceptance_note ?? '',
        costLimitMinor: node.costLimitMinor,
        currency: node.currency,
        costGateStatus: costCheck.ok ? 'ok' : 'blocked',
        costGateReason: costCheck.reason,
        retryMaxAttempts: node.retryMaxAttempts,
        retryUsed: retryCounts[node.id] ?? 0,
        outputsExtracted,
        taskId,
        status: task?.status ?? 'missing',
        result: task?.result ?? '',
        approvalId: approval?.id ?? null,
        approvalStatus: approval?.status ?? null,
        gateId: gate?.id ?? null,
        gateState: gate?.state ?? null,
        gateAnswer: gate?.answer ?? null,
        permissionDecision,
        upstreamResults,
        updatedAt: task?.updated_at ?? run.updated_at,
      };
    });

    const statuses = nodes.map((item) => item.status);
    let derivedStatus = 'planned';
    if (statuses.some((s) => ['failed', 'blocked', 'rejected', 'cancelled', 'unknown', 'needs_revision'].includes(s))) derivedStatus = 'attention';
    else if (statuses.length > 0 && statuses.every((s) => ['accepted', 'completed'].includes(s))) derivedStatus = 'completed';
    else if (statuses.some((s) => ['running', 'stopping', 'starting'].includes(s))) derivedStatus = 'running';
    else if (statuses.some((s) => s === 'queued')) derivedStatus = 'queued';
    else if (statuses.some((s) => s === 'awaiting_approval')) derivedStatus = 'awaiting_approval';

    return {
      id: run.id,
      projectId: run.project_id,
      templateId: run.template_id,
      templateVersion: run.template_version,
      planId: run.plan_id,
      goal: run.goal,
      name: run.name,
      status: derivedStatus,
      definition,
      nodes,
      warnings: nodeRuntimeWarnings(run.project_id, definition),
      capabilities: flowCapabilities(),
      createdAt: run.created_at,
      updatedAt: run.updated_at,
    };
  }

  function listRuns(projectId: string) {
    assertProject(projectId);
    const items = rows<FlowRunRow>('SELECT * FROM flow_runs WHERE project_id=? ORDER BY created_at DESC LIMIT 30', projectId);
    return { runs: items.map(projectRun) };
  }

  function getRun(projectId: string, runId: string) {
    assertProject(projectId);
    const run = row<FlowRunRow>('SELECT * FROM flow_runs WHERE id=? AND project_id=?', runId, projectId);
    if (!run) throw new Error('工作流运行记录不存在或不属于当前项目');
    return projectRun(run);
  }

  async function dispatchReadyNodes(projectId: string, runId: string) {
    const run = row<FlowRunRow>('SELECT * FROM flow_runs WHERE id=? AND project_id=?', runId, projectId);
    if (!run) throw new Error('工作流运行记录不存在或不属于当前项目');
    const definition = JSON.parse(run.definition) as FlowDefinition;
    const nodeTaskMap = JSON.parse(run.node_task_map) as Record<string, string>;
    const launched: string[] = [];
    const waitingGates: string[] = [];
    const blocked: { nodeId: string; reason: string }[] = [];

    for (const node of definition.nodes) {
      const taskId = nodeTaskMap[node.id];
      if (!taskId) continue;
      const task = row<{ id: string; status: string; employee_id: string; runtime: string }>('SELECT id,status,employee_id,runtime FROM tasks WHERE id=?', taskId);
      if (!task || task.status !== 'awaiting_approval') continue;
      const approval = row<{ id: string; status: string }>("SELECT id,status FROM approvals WHERE task_id=? AND status='pending' ORDER BY rowid DESC LIMIT 1", taskId);
      if (!approval) continue;

      if (node.humanGate || node.type === 'gate') {
        waitingGates.push(node.id);
        continue;
      }
      const depsNotDone = rows<{ status: string }>('SELECT t.status FROM tasks t JOIN task_dependencies d ON d.depends_on_id=t.id WHERE d.task_id=?', taskId)
        .some((dep) => dep.status !== 'accepted');
      if (depsNotDone) {
        blocked.push({ nodeId: node.id, reason: '等待前置节点验收完成' });
        continue;
      }
      const perm = deps.permissions.decision(projectId, task.employee_id);
      if (perm !== 'allow') {
        blocked.push({ nodeId: node.id, reason: perm === 'deny' ? '员工或项目当前为只读权限，拒绝自动启动' : '员工当前需要逐次审批，未自动放行' });
        continue;
      }
      const resolution = resolveNodeExecutionPolicy({
        runtime: task.runtime,
        backend: getBackend(task.employee_id),
        projectDecision: perm,
        employeeModel: deps.employeeModel(task.employee_id),
        provider: getProvider(task.employee_id),
        node,
      });
      if (!resolution.ok) {
        blocked.push({ nodeId: node.id, reason: resolution.errors.join('；') });
        continue;
      }
      if (node.permissionMode === 'ask_approval' || node.permissionMode === 'read_only') {
        blocked.push({ nodeId: node.id, reason: `节点权限上限为 ${node.permissionMode==='read_only'?'只读':'逐次确认'}，需人工确认启动` });
        continue;
      }
      const costCheck = checkCostGate(projectId, task.employee_id, taskId, node);
      if (!costCheck.ok) {
        blocked.push({ nodeId: node.id, reason: costCheck.reason ?? '节点费用门未通过' });
        continue;
      }
      try {
        await deps.resolveApproval(approval.id, true, false, 'policy');
        launched.push(node.id);
      } catch (error) {
        blocked.push({ nodeId: node.id, reason: error instanceof Error ? error.message : String(error) });
      }
    }
    deps.pumpTasks();
    return { run: getRun(projectId, runId), launched, waitingGates, blocked };
  }

  async function createPlanRun(projectId: string, input: Record<string, unknown>) {
    const project = assertProject(projectId);
    const goal = text(input.goal, 20000);
    const name = cleanString(input.name, 100) || goal.slice(0, 60);
    const templateId = cleanString(input.templateId, 60) || null;
    const templateVersion = Number.isInteger(input.templateVersion) ? Number(input.templateVersion) : null;
    const available = deps.availableEmployees();
    const validation = validateFlowDefinition(input.definition, (empId) => {
      const emp = available.find((item) => item.id === empId);
      if (!emp) return null;
      return { runtime: emp.runtime, backend: getBackend(emp.id), projectDecision: deps.permissions.decision(projectId, emp.id) };
    });
    if (!validation.valid) {
      throw new Error(`工作流 DAG 校验未通过：${validation.errors.map((e) => e.message).join('；')}`);
    }
    const def = validation.normalized;
    const nodeMap = new Map(def.nodes.map((node) => [node.id, node]));

    const prepared = def.nodes.map((node) => {
      const employee = node.employeeId
        ? available.find((emp) => emp.id === node.employeeId)
        : (node.type === 'gate' ? available[0] : undefined);
      if (!employee) {
        throw new Error(node.type === 'gate'
          ? `人工门节点「${node.label}」需要至少一个可用员工以建立任务记录`
          : `节点「${node.label}」未绑定可用员工`);
      }
      if (node.type === 'agent') {
        const res = resolveNodeExecutionPolicy({
          runtime: employee.runtime,
          backend: getBackend(employee.id),
          projectDecision: deps.permissions.decision(project.id, employee.id),
          employeeModel: deps.employeeModel(employee.id),
          provider: getProvider(employee.id),
          node,
        });
        if (!res.ok) {
          throw new Error(`节点「${node.label}」执行策略不支持：${res.errors.join('；')}`);
        }
        const costCheck = checkCostGate(project.id, employee.id, null, node);
        if (!costCheck.ok) {
          throw new Error(costCheck.reason ?? `节点「${node.label}」费用门未通过`);
        }
      }
      return { node, employee };
    });

    const planId = randomUUID();
    const runId = randomUUID();
    const nodeTaskMap: Record<string, string> = {};
    const timestamp = now();
    db.exec('BEGIN');
    try {
      db.prepare(
        'INSERT INTO plans(id,project_id,goal,status,created_at,updated_at,pack_id,pack_version,mode) VALUES (?,?,?,?,?,?,?,?,?)',
      ).run(planId, project.id, goal, 'planned', timestamp, timestamp, templateId, templateVersion, 'flow-builder');

      db.prepare(
        'INSERT INTO flow_runs(id,project_id,template_id,template_version,plan_id,goal,name,definition,node_task_map,status,retry_counts,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)',
      ).run(runId, project.id, templateId, templateVersion, planId, goal, name, JSON.stringify(def), '{}', 'planned', '{}', timestamp, timestamp);

      for (const { node, employee } of prepared) {
        const taskId = randomUUID();
        nodeTaskMap[node.id] = taskId;
        const prompt = node.type === 'gate'
          ? `【人工审批门】${node.label}\n目标：${goal}${node.acceptance ? `\n确认条件：${node.acceptance}` : ''}`
          : buildTaskPrompt(node, goal, nodeMap);
        db.prepare(
          'INSERT INTO tasks(id,project_id,runtime,prompt,status,created_at,updated_at,employee_id,plan_id,kind) VALUES (?,?,?,?,?,?,?,?,?,?)',
        ).run(taskId, project.id, employee.runtime, prompt, 'awaiting_approval', timestamp, timestamp, employee.id, planId, node.type === 'gate' ? 'gate' : 'work');
        db.prepare(
          'INSERT INTO flow_node_policies(task_id,run_id,project_id,node_id,node_type,label,model,allowed_tools,permission_mode,inputs_json,outputs_json,cost_limit_minor,currency,retry_max_attempts,acceptance,human_gate,outputs_extracted_json,acceptance_status,acceptance_note,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
        ).run(
          taskId,
          runId,
          project.id,
          node.id,
          node.type,
          node.label,
          node.model,
          JSON.stringify(node.allowedTools ?? []),
          node.permissionMode,
          JSON.stringify(node.inputs),
          JSON.stringify(node.outputs),
          node.costLimitMinor,
          node.currency,
          node.retryMaxAttempts,
          node.acceptance,
          node.humanGate ? 1 : 0,
          '{}',
          'none',
          '',
          timestamp,
        );
        db.prepare(
          'INSERT INTO approvals(id,task_id,action,status,created_at,target_path,prompt_hash) VALUES (?,?,?,?,?,?,?)',
        ).run(randomUUID(), taskId, node.type === 'gate' ? 'flow-human-gate' : 'start-agent-in-project', 'pending', timestamp, project.path, createHash('sha256').update(prompt).digest('hex'));

        if (node.humanGate || node.type === 'gate') {
          deps.decisionGates.open({
            projectId: project.id,
            key: `flow-gate:${runId}:${node.id}`,
            kind: 'approval',
            source: 'flow-builder',
            title: `工作流审批门：${node.label}`,
            body: {
              runId,
              nodeId: node.id,
              planId,
              type: node.type,
              acceptance: node.acceptance || null,
              // 卡片要能区分属于哪份计划/目标，不能只显示同名审批门（ISS-019.3）。
              runName: name,
              goal: goal.slice(0, 160),
            },
            options: ['批准', '拒绝'],
            recommend: '批准',
            taskId,
          });
        }
      }

      db.prepare('UPDATE flow_runs SET node_task_map=? WHERE id=?').run(JSON.stringify(nodeTaskMap), runId);

      for (const edge of def.edges) {
        db.prepare('INSERT INTO task_dependencies(task_id,depends_on_id) VALUES (?,?)').run(nodeTaskMap[edge.to]!, nodeTaskMap[edge.from]!);
      }
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }

    if (input.authorizeRun === true) {
      return dispatchReadyNodes(project.id, runId);
    }
    return { run: getRun(project.id, runId), launched: [], waitingGates: def.nodes.filter((n) => n.humanGate || n.type === 'gate').map((n) => n.id), blocked: [] };
  }

  function onTaskCompleted(taskId: string, resultText: string) {
    const policy = row<FlowNodePolicyRow>('SELECT * FROM flow_node_policies WHERE task_id=?', taskId);
    if (!policy) return null;
    const outputs = JSON.parse(policy.outputs_json || '[]') as FlowOutputDecl[];
    const extracted = extractStructuredOutputs(resultText, outputs);
    const timestamp = now();
    const hasAcceptance = Boolean(policy.acceptance.trim());
    if (hasAcceptance && !resultText.trim()) {
      db.prepare("UPDATE flow_node_policies SET outputs_extracted_json=?,acceptance_status='rejected',acceptance_note=?,updated_at=? WHERE task_id=?")
        .run(JSON.stringify(extracted), '节点设置了验收条件，但执行结果为空', timestamp, taskId);
      db.prepare("UPDATE tasks SET status='needs_revision',updated_at=? WHERE id=? AND status='completed'").run(timestamp, taskId);
      return { extracted, acceptanceStatus: 'rejected' as const };
    }
    const nextAcceptance = hasAcceptance ? 'pending_review' : 'none';
    db.prepare('UPDATE flow_node_policies SET outputs_extracted_json=?,acceptance_status=?,updated_at=? WHERE task_id=?')
      .run(JSON.stringify(extracted), nextAcceptance, timestamp, taskId);
    if (!hasAcceptance) {
      db.prepare("UPDATE tasks SET status='accepted',updated_at=? WHERE id=? AND status='completed'").run(timestamp, taskId);
    }
    return { extracted, acceptanceStatus: nextAcceptance };
  }

  function hasPendingAutoRetry(task: { id: string; status: string; result?: string | null }) {
    if (task.status !== 'failed') return false;
    const policy = row<FlowNodePolicyRow>('SELECT * FROM flow_node_policies WHERE task_id=?', task.id);
    if (!policy || policy.node_type === 'gate' || policy.human_gate === 1) return false;
    if (policy.permission_mode === 'ask_approval' || policy.permission_mode === 'read_only') return false;
    const run = row<FlowRunRow>('SELECT * FROM flow_runs WHERE id=?', policy.run_id);
    if (!run) return false;
    const retryCounts = JSON.parse(run.retry_counts || '{}') as Record<string, number>;
    const used = retryCounts[policy.node_id] ?? 0;
    if (used >= Math.min(FLOW_MAX_RETRY, policy.retry_max_attempts)) return false;
    const fault = classify(new Error(task.result ?? ''));
    return fault.strategy === 'repair';
  }

  function onTaskFailed(taskId: string, reason = ''): { retried: boolean; attempt?: number; blockedReason?: string } {
    const policy = row<FlowNodePolicyRow>('SELECT * FROM flow_node_policies WHERE task_id=?', taskId);
    if (!policy) return { retried: false };
    if (policy.node_type === 'gate' || policy.human_gate === 1) return { retried: false, blockedReason: '人工门节点禁止自动重试' };
    if (policy.permission_mode === 'ask_approval' || policy.permission_mode === 'read_only') {
      return { retried: false, blockedReason: `节点权限为 ${policy.permission_mode}，禁止自动重试` };
    }
    const task = row<{ id: string; project_id: string; employee_id: string; status: string; prompt: string; result: string }>('SELECT id,project_id,employee_id,status,prompt,result FROM tasks WHERE id=?', taskId);
    if (!task || task.status !== 'failed') return { retried: false };
    if (deps.permissions.decision(task.project_id, task.employee_id) !== 'allow') {
      return { retried: false, blockedReason: '项目或员工当前授权不是全自动，禁止自动重试' };
    }
    const run = row<FlowRunRow>('SELECT * FROM flow_runs WHERE id=?', policy.run_id);
    if (!run) return { retried: false };
    const retryCounts = JSON.parse(run.retry_counts || '{}') as Record<string, number>;
    const used = retryCounts[policy.node_id] ?? 0;
    const maxAllowed = Math.min(FLOW_MAX_RETRY, policy.retry_max_attempts);
    if (used >= maxAllowed) return { retried: false, blockedReason: `已达到重试上限 ${used}/${maxAllowed}` };
    const fault = classify(new Error(reason || task.result || ''));
    if (fault.strategy !== 'repair') return { retried: false, blockedReason: `故障类型 ${fault.category} 不允许自动重试` };
    const costCheck = checkCostGate(task.project_id, task.employee_id, taskId, {
      label: policy.label,
      costLimitMinor: policy.cost_limit_minor,
      currency: policy.currency,
    });
    if (!costCheck.ok) return { retried: false, blockedReason: costCheck.reason ?? '费用门拦截自动重试' };

    const timestamp = now();
    const attempt = used + 1;
    retryCounts[policy.node_id] = attempt;
    const diagnostic = (reason || task.result || '上次执行失败').slice(-1500);
    const nextPrompt = `${task.prompt}\n\n[工作流自动重试 ${attempt}/${maxAllowed}] 上次失败原因：${diagnostic}`;
    db.exec('BEGIN');
    try {
      db.prepare('UPDATE flow_runs SET retry_counts=?,updated_at=? WHERE id=?').run(JSON.stringify(retryCounts), timestamp, run.id);
      db.prepare("UPDATE tasks SET status='queued',prompt=?,updated_at=? WHERE id=?").run(nextPrompt.slice(0, 20000), timestamp, taskId);
      const project = assertProject(task.project_id);
      db.prepare('INSERT INTO approvals(id,task_id,action,status,created_at,resolved_at,target_path,prompt_hash) VALUES (?,?,?,?,?,?,?,?)')
        .run(randomUUID(), taskId, 'start-agent-in-project', 'approved', timestamp, timestamp, project.path, createHash('sha256').update(nextPrompt).digest('hex'));
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
    deps.pumpTasks();
    return { retried: true, attempt };
  }

  /**
   * pruneStaleGrants - 清理本次运行里已不可执行节点的残留授权（ISS-001）
   *
   * 人工门被拒绝、节点被退回修改或阻塞后，节点不得继续持有可用的授权令牌。
   * 只清理已不可能继续执行的节点；failed 保留令牌以支持策略内的自动重试。
   */
  function pruneStaleGrants(runId: string) {
    db.prepare(
      "DELETE FROM apix_grants WHERE task_id IN (SELECT p.task_id FROM flow_node_policies p JOIN tasks t ON t.id=p.task_id WHERE p.run_id=? AND t.status IN ('rejected','blocked','cancelled','needs_revision'))",
    ).run(runId);
  }

  async function acceptNode(projectId: string, runId: string, nodeId: string, input: Record<string, unknown>) {
    assertProject(projectId);
    const run = row<FlowRunRow>('SELECT * FROM flow_runs WHERE id=? AND project_id=?', runId, projectId);
    if (!run) throw new Error('工作流运行记录不存在或不属于当前项目');
    const nodeTaskMap = JSON.parse(run.node_task_map) as Record<string, string>;
    const taskId = nodeTaskMap[nodeId];
    if (!taskId) throw new Error('节点尚未生成任务');
    const task = row<{ id: string; status: string }>('SELECT id,status FROM tasks WHERE id=?', taskId);
    if (!task || !['completed', 'needs_revision'].includes(task.status)) {
      throw new Error('仅 completed / needs_revision 状态的节点可执行验收');
    }
    const accepted = input.accepted === true;
    const note = cleanString(input.note, 500);
    const timestamp = now();
    db.prepare('UPDATE flow_node_policies SET acceptance_status=?,acceptance_note=?,updated_at=? WHERE task_id=?')
      .run(accepted ? 'accepted' : 'rejected', note, timestamp, taskId);
    db.prepare('UPDATE tasks SET status=?,updated_at=? WHERE id=?')
      .run(accepted ? 'accepted' : 'needs_revision', timestamp, taskId);
    deps.scheduleDependents(taskId);
    deps.pumpTasks();
    pruneStaleGrants(runId);
    return getRun(projectId, runId);
  }

  async function decideGate(projectId: string, runId: string, nodeId: string, input: Record<string, unknown>) {
    assertProject(projectId);
    const run = row<FlowRunRow>('SELECT * FROM flow_runs WHERE id=? AND project_id=?', runId, projectId);
    if (!run) throw new Error('工作流运行记录不存在或不属于当前项目');
    const definition = JSON.parse(run.definition) as FlowDefinition;
    const node = definition.nodes.find((item) => item.id === nodeId);
    if (!node) throw new Error('工作流节点不存在');
    const nodeTaskMap = JSON.parse(run.node_task_map) as Record<string, string>;
    const taskId = nodeTaskMap[nodeId];
    if (!taskId) throw new Error('节点尚未生成任务');
    const approved = input.approved === true;
    const note = cleanString(input.note, 500);
    const task = row<{ id: string; status: string }>('SELECT id,status FROM tasks WHERE id=?', taskId);
    if (!task || task.status !== 'awaiting_approval') throw new Error('该节点当前不在待审批状态');

    const gate = row<{ id: string; state: string }>("SELECT id,state FROM decision_gates WHERE task_id=? AND state='open' ORDER BY rowid DESC LIMIT 1", taskId);
    if (gate) {
      deps.decisionGates.answer(gate.id, { decision: approved ? '批准' : '拒绝', answeredBy: 'person', note });
    }
    const approval = row<{ id: string }>("SELECT id FROM approvals WHERE task_id=? AND status='pending' ORDER BY rowid DESC LIMIT 1", taskId);
    const timestamp = now();

    if (node.type === 'gate') {
      if (approval) {
        db.prepare('UPDATE approvals SET status=?,resolved_at=? WHERE id=?').run(approved ? 'approved' : 'rejected', timestamp, approval.id);
      }
      const nextStatus = approved ? 'accepted' : 'rejected';
      const resultText = approved ? `人工审批通过${note ? `：${note}` : ''}` : `人工审批拒绝${note ? `：${note}` : ''}`;
      db.prepare('UPDATE tasks SET status=?,result=?,updated_at=? WHERE id=?').run(nextStatus, resultText, timestamp, taskId);
      deps.scheduleDependents(taskId);
      if (approved) deps.pumpTasks();
    } else if (approval) {
      await deps.resolveApproval(approval.id, approved);
      if (!approved) deps.scheduleDependents(taskId);
      deps.pumpTasks();
    }
    pruneStaleGrants(runId);
    return getRun(projectId, runId);
  }

  async function retryNode(projectId: string, runId: string, nodeId: string, input: Record<string, unknown> = {}) {
    const project = assertProject(projectId);
    const run = row<FlowRunRow>('SELECT * FROM flow_runs WHERE id=? AND project_id=?', runId, projectId);
    if (!run) throw new Error('工作流运行记录不存在或不属于当前项目');
    const definition = JSON.parse(run.definition) as FlowDefinition;
    const node = definition.nodes.find((item) => item.id === nodeId);
    if (!node) throw new Error('工作流节点不存在');
    const nodeTaskMap = JSON.parse(run.node_task_map) as Record<string, string>;
    const taskId = nodeTaskMap[nodeId];
    if (!taskId) throw new Error('节点尚未生成任务');
    const task = row<{ id: string; status: string; prompt: string; employee_id: string }>('SELECT id,status,prompt,employee_id FROM tasks WHERE id=?', taskId);
    if (!task || !['failed', 'rejected', 'cancelled', 'needs_revision'].includes(task.status)) {
      throw new Error('仅 failed / rejected / cancelled / needs_revision 状态的节点可重试');
    }
    const depsNotDone = rows<{ status: string }>('SELECT t.status FROM tasks t JOIN task_dependencies d ON d.depends_on_id=t.id WHERE d.task_id=?', taskId)
      .some((dep) => dep.status !== 'accepted');
    if (depsNotDone) throw new Error('前置节点尚未验收完成，暂不能重试此节点');

    const retryCounts = JSON.parse(run.retry_counts || '{}') as Record<string, number>;
    const used = retryCounts[nodeId] ?? 0;
    const maxAllowed = Math.min(FLOW_MAX_RETRY, node.retryMaxAttempts);
    if (used >= maxAllowed && input.force !== true) {
      throw new Error(`已达到节点重试上限（${used}/${maxAllowed}），如需人工再试请确认强制重试`);
    }
    const costCheck = checkCostGate(project.id, task.employee_id, taskId, node);
    if (!costCheck.ok) {
      throw new Error(costCheck.reason ?? '节点费用门未通过，拒绝重试');
    }
    const timestamp = now();
    const approvalId = randomUUID();
    db.exec('BEGIN');
    try {
      retryCounts[nodeId] = used + 1;
      db.prepare('UPDATE flow_runs SET retry_counts=?,updated_at=? WHERE id=?').run(JSON.stringify(retryCounts), timestamp, runId);
      db.prepare("UPDATE tasks SET status='awaiting_approval',updated_at=? WHERE id=?").run(timestamp, taskId);
      db.prepare("UPDATE flow_node_policies SET acceptance_status='none',updated_at=? WHERE task_id=?").run(timestamp, taskId);
      db.prepare('INSERT INTO approvals(id,task_id,action,status,created_at,target_path,prompt_hash) VALUES (?,?,?,?,?,?,?)')
        .run(approvalId, taskId, node.type === 'gate' ? 'flow-human-gate' : 'start-agent-in-project', 'pending', timestamp, project.path, createHash('sha256').update(task.prompt).digest('hex'));
      if (node.humanGate || node.type === 'gate') {
        deps.decisionGates.open({
          projectId: project.id,
          key: `flow-gate:${runId}:${node.id}:retry:${used + 1}`,
          kind: 'approval',
          source: 'flow-builder',
          title: `工作流审批门（重试 ${used + 1}）：${node.label}`,
          body: { runId, nodeId, retry: used + 1, planId: run.plan_id, runName: run.name, goal: run.goal.slice(0, 160) },
          options: ['批准', '拒绝'],
          recommend: '批准',
          taskId,
        });
      }
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }

    if (input.authorizeRun === true && !node.humanGate && node.type !== 'gate') {
      const perm = deps.permissions.decision(project.id, task.employee_id);
      if (perm === 'allow') {
        await deps.resolveApproval(approvalId, true, false, 'policy');
        deps.pumpTasks();
      }
    }
    return getRun(projectId, runId);
  }

  /** 与 createPlanRun 同口径的员工可用性查询：用于把「未绑定可用员工」暴露为警告而不是沉默通过。 */
  function projectEmployeeLookup(projectId: string) {
    const available = deps.availableEmployees();
    return (employeeId: string) => {
      const emp = available.find((item) => item.id === employeeId);
      if (!emp) return null;
      return { runtime: emp.runtime, backend: getBackend(emp.id), projectDecision: deps.permissions.decision(projectId, emp.id) };
    };
  }

  return {
    capabilities: flowCapabilities,
    validate: (definition: unknown, projectId?: string) =>
      validateFlowDefinition(definition, projectId ? projectEmployeeLookup(projectId) : undefined),
    listTemplates,
    getTemplate,
    saveTemplate,
    deleteTemplate,
    listRuns,
    getRun,
    createPlanRun,
    dispatchReadyNodes,
    executionContext,
    onTaskCompleted,
    onTaskFailed,
    hasPendingAutoRetry,
    acceptNode,
    decideGate,
    retryNode,
  };
}
