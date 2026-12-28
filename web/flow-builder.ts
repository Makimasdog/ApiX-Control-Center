import { confirmAction } from './ui.js';
import { html } from './html.js';
import { systemMessage } from './display-terms.js';
import { permissionLabel, permissionShortLabel, permissionDecisionLabel, acceptanceStatusLabel } from './permission-labels.js';

type FlowNodeType = 'agent' | 'gate';
type FlowPermissionIntent = 'inherit' | 'full_access' | 'ask_approval' | 'read_only';

interface FlowInputMapping {
  name: string;
  sourceNodeId: string;
  sourceOutputKey: string;
}

interface FlowOutputDecl {
  key: string;
  description: string;
}

interface FlowNode {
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

interface FlowEdge {
  from: string;
  to: string;
}

interface FlowDefinition {
  nodes: FlowNode[];
  edges: FlowEdge[];
}

interface FlowDiagnostic {
  level: 'error' | 'warning';
  code: string;
  message: string;
  nodeId?: string;
}

interface FlowTemplate {
  id: string;
  version: number;
  name: string;
  description: string;
  source: 'project' | 'builtin';
  definition: FlowDefinition;
}

interface FlowRunNodeState {
  nodeId: string;
  label: string;
  type: FlowNodeType;
  employeeId: string;
  model?: string;
  effectiveModel?: string;
  allowedTools?: string[];
  permissionMode?: FlowPermissionIntent;
  effectivePermission?: string;
  humanGate: boolean;
  acceptance: string;
  acceptanceStatus?: string;
  acceptanceNote?: string;
  costLimitMinor: number | null;
  currency: string;
  costGateStatus?: string;
  costGateReason?: string | null;
  retryMaxAttempts: number;
  retryUsed: number;
  outputsExtracted?: Record<string, string>;
  taskId: string | null;
  status: string;
  result: string;
  approvalId: string | null;
  approvalStatus: string | null;
  gateId: string | null;
  gateState: string | null;
  permissionDecision: string;
  upstreamResults: { name: string; sourceNodeId: string; available: boolean; preview: string }[];
}

interface FlowRun {
  id: string;
  name: string;
  goal: string;
  status: string;
  planId: string;
  templateId: string | null;
  templateVersion: number | null;
  nodes: FlowRunNodeState[];
  warnings: FlowDiagnostic[];
  createdAt: string;
}

interface RuntimeNodeCaps {
  runtime: string;
  backend: string;
  modelOverride: boolean;
  permissionModes: FlowPermissionIntent[];
  allowedTools: boolean;
  readOnlyFlag: string;
}

interface FlowCapabilities {
  retryMaxLimit: number;
  runtimes?: Record<string, RuntimeNodeCaps>;
  notes: string[];
}

interface EmployeeOption {
  id: string;
  name: string;
  runtime: string;
  mode?: string;
}

interface ProjectOption {
  id: string;
  name: string;
}

const NODE_WIDTH = 216;
const NODE_HEIGHT = 116;

const statusLabels: Record<string, string> = {
  planned: '已生成计划',
  awaiting_approval: '待审批',
  queued: '排队中',
  running: '执行中',
  starting: '启动中',
  stopping: '停止中',
  completed: '待验收',
  accepted: '已通过',
  failed: '执行失败',
  blocked: '已阻塞',
  rejected: '已拒绝',
  cancelled: '已取消',
  attention: '待处理',
  unknown: '状态未知',
  missing: '缺失',
};

// ISS-011：权限文案来自集中映射，与主对话下拉、应用设置「项目执行方式」保持同一套中文。
const permLabels: Record<string, string> = {
  inherit: permissionLabel('inherit'),
  full_access: permissionLabel('full_access'),
  ask_approval: permissionLabel('ask_approval'),
  read_only: permissionLabel('read_only'),
};

const root = document.querySelector<HTMLElement>('#page-flow-builder');
if (root) initFlowBuilder(root);

import {launchFetch} from './launch-controls.js';
async function api<T>(path: string, body?: unknown): Promise<T> {
  const response = await launchFetch(
    path,
    body === undefined
      ? undefined
      : { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) },
  );
  const data = await response.json();
  if (!response.ok) throw new Error(systemMessage(data.error ?? `HTTP ${response.status}`));
  return data as T;
}

function validateLocalDag(def: FlowDefinition): { valid: boolean; cycleNodeIds: string[]; errors: FlowDiagnostic[]; warnings: FlowDiagnostic[] } {
  const errors: FlowDiagnostic[] = [];
  const warnings: FlowDiagnostic[] = [];
  const nodeMap = new Map(def.nodes.map((node) => [node.id, node]));
  const parents = new Map(def.nodes.map((node) => [node.id, new Set<string>()]));
  const children = new Map(def.nodes.map((node) => [node.id, new Set<string>()]));
  if (def.nodes.length < 1 || def.nodes.length > 12) {
    errors.push({ level: 'error', code: 'COUNT', message: `节点数量需在 1–12 个之间（当前 ${def.nodes.length} 个）` });
  }
  const seen = new Set<string>();
  for (const edge of def.edges) {
    if (!nodeMap.has(edge.from) || !nodeMap.has(edge.to)) {
      errors.push({ level: 'error', code: 'MISSING', message: `连线引用了不存在的节点：${edge.from} → ${edge.to}` });
      continue;
    }
    if (edge.from === edge.to) {
      errors.push({ level: 'error', code: 'SELF_LOOP', message: `节点「${nodeMap.get(edge.from)!.label}」存在自环`, nodeId: edge.from });
      continue;
    }
    const key = `${edge.from}->${edge.to}`;
    if (seen.has(key)) {
      warnings.push({ level: 'warning', code: 'DUP', message: `存在重复连线：${nodeMap.get(edge.from)!.label} → ${nodeMap.get(edge.to)!.label}` });
      continue;
    }
    seen.add(key);
    parents.get(edge.to)!.add(edge.from);
    children.get(edge.from)!.add(edge.to);
  }
  const remaining = new Map([...parents].map(([id, set]) => [id, set.size]));
  const queue = def.nodes.filter((n) => remaining.get(n.id) === 0).map((n) => n.id);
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
  const cycleNodeIds = def.nodes.filter((n) => !order.includes(n.id)).map((n) => n.id);
  if (cycleNodeIds.length > 0) {
    errors.push({ level: 'error', code: 'CYCLE', message: `检测到环路：${cycleNodeIds.map((id) => nodeMap.get(id)?.label ?? id).join('、')}` });
  }
  for (const node of def.nodes) {
    if (node.type === 'agent' && !node.prompt.trim()) {
      errors.push({ level: 'error', code: 'EMPTY_PROMPT', message: `节点「${node.label}」未填写提示词`, nodeId: node.id });
    }
    if (!node.employeeId) {
      warnings.push({ level: 'warning', code: 'NODE_EMPLOYEE_UNBOUND', message: node.type === 'gate' ? `人工审批门「${node.label}」未绑定员工时自动使用首位可用员工建立任务记录。若团队为空，请先创建角色` : `节点「${node.label}」尚未绑定员工，生成计划前请先绑定可用员工或在“团队”创建角色`, nodeId: node.id });
    }
    if (node.model.trim()) {
      warnings.push({ level: 'warning', code: 'MODEL_UNSUPPORTED', message: `节点「${node.label}」填写了模型「${node.model}」：执行器暂不支持按节点动态切换模型，不会生效`, nodeId: node.id });
    }
    if (node.permissionMode !== 'inherit') {
      // 节点权限意图只在项目/员工授权上限内生效，绝不放宽（与服务端 resolveNodeExecutionPolicy 同口径）。
      warnings.push({
        level: 'warning',
        code: 'PERMISSION_INTENT',
        message: `节点「${node.label}」权限意图为 ${permLabels[node.permissionMode] ?? node.permissionMode}：执行时只在项目与角色授权上限内生效，绝不放宽`,
        nodeId: node.id,
      });
    }
  }
  return { valid: errors.length === 0, cycleNodeIds, errors, warnings };
}

function defaultFlow(defaultEmployeeId = ''): FlowDefinition {
  return {
    nodes: [
      {
        id: 'plan-1',
        type: 'agent',
        label: '需求分析',
        x: 36,
        y: 96,
        employeeId: defaultEmployeeId,
        model: '',
        allowedTools: [],
        prompt: '梳理目标与边界：{goal}',
        permissionMode: 'inherit',
        inputs: [],
        outputs: [{ key: 'result', description: '分析结论' }],
        costLimitMinor: null,
        currency: '',
        retryMaxAttempts: 1,
        acceptance: '给出明确范围、依赖与风险列表',
        humanGate: false,
      },
      {
        id: 'gate-1',
        type: 'gate',
        label: '人工方案确认',
        x: 316,
        y: 96,
        employeeId: defaultEmployeeId,
        model: '',
        allowedTools: [],
        prompt: '',
        permissionMode: 'inherit',
        inputs: [{ name: 'plan', sourceNodeId: 'plan-1', sourceOutputKey: 'result' }],
        outputs: [{ key: 'result', description: '审批结论' }],
        costLimitMinor: null,
        currency: '',
        retryMaxAttempts: 0,
        acceptance: '确认方案范围与成本后再进入实施',
        humanGate: true,
      },
      {
        id: 'exec-1',
        type: 'agent',
        label: '执行实施',
        x: 596,
        y: 96,
        employeeId: defaultEmployeeId,
        model: '',
        allowedTools: [],
        prompt: '按已确认方案实施：{goal}',
        permissionMode: 'inherit',
        inputs: [{ name: 'approval', sourceNodeId: 'gate-1', sourceOutputKey: 'result' }],
        outputs: [{ key: 'result', description: '变更与验证报告' }],
        costLimitMinor: null,
        currency: '',
        retryMaxAttempts: 1,
        acceptance: '完成变更并附上测试输出',
        humanGate: false,
      },
    ],
    edges: [
      { from: 'plan-1', to: 'gate-1' },
      { from: 'gate-1', to: 'exec-1' },
    ],
  };
}

function initFlowBuilder(container: HTMLElement) {
  let projects: ProjectOption[] = [];
  let projectId = localStorage.getItem('apix.flowBuilder.project') ?? localStorage.getItem('apix.selectedProject') ?? '';
  let employees: EmployeeOption[] = [];
  let templates: FlowTemplate[] = [];
  let successfulPlans: { id: string; completedAt: string; steps: number }[] = [];
  let runName = '';
  let runs: FlowRun[] = [];
  let capabilities: FlowCapabilities | null = null;
  let definition: FlowDefinition = defaultFlow();
  let selectedNodeId: string | null = definition.nodes[0]?.id ?? null;
  let selectedEdgeKey: string | null = null;
  let activeTemplateId = '';
  let activeTemplateVersion: number | null = null;
  let templateIdDraft = 'custom-flow';
  let templateNameDraft = '自定义协作工作流';
  let templateDescDraft = '';
  let goalDraft = '';
  let zoom = 1;
  let nodeCounter = 1;
  let busy = false;
  let initialized = false;
  let userEditedEmployees = false;
  let noticeText = '';
  let noticeTone: '' | 'ok' | 'warning' | 'error' = '';
  let serverValidation: { valid: boolean; errors: FlowDiagnostic[]; warnings: FlowDiagnostic[] } | null = null;

  let draggingNodeId: string | null = null;
  let dragStartX = 0;
  let dragStartY = 0;
  let nodeStartX = 0;
  let nodeStartY = 0;
  let connectingFromId: string | null = null;
  let draftLineEnd: { x: number; y: number } | null = null;

  container.innerHTML = html`
    <div class="fb-shell">
      <header class="fb-header">
        <div>
          <span class="eyebrow"><span class="eyebrow-line"></span> FLOW BUILDER</span>
          <h1>工作流编排</h1>
          <p>可视化拖放节点、连线校验 DAG、保存可复用模板，并生成真实协作计划与人工审批门。</p>
        </div>
        <div class="fb-header-controls">
          <label class="sr-only" for="fb-project-select">选择项目</label>
          <select id="fb-project-select" aria-label="选择项目"></select>
          <button type="button" class="outline-button" data-fb-refresh>刷新数据</button>
        </div>
      </header>

      <div class="fb-capability-bar" data-fb-capabilities></div>

      <div class="fb-toolbar">
        <div class="fb-toolbar-group">
          <select data-fb-template-select aria-label="选择模板"><option value="">选择已保存模板…</option></select>
          <button type="button" class="outline-button" data-fb-load-template>加载模板</button>
          <input type="text" data-fb-template-id placeholder="模板 ID（如 release-flow）" aria-label="模板 ID" />
          <input type="text" data-fb-template-name placeholder="模板名称" aria-label="模板名称" />
          <button type="button" class="outline-button" data-fb-save-template>保存模板</button>
          <button type="button" class="outline-button" data-fb-delete-template>删除模板</button>
        </div>
        <div class="fb-toolbar-group">
          <select data-fb-source aria-label="已成功完成的计划"></select>
          <input data-fb-new-name maxlength="100" placeholder="新模板名称" aria-label="新模板名称" />
          <button type="button" class="outline-button" data-fb-convert>转为项目模板</button>
          <span class="coord-muted">复用流程结构，步骤名和执行人可能变化。请核对角色并逐步重新审批。</span>
        </div>
        <div class="fb-toolbar-group fb-goal-input">
          <input data-fb-run-name maxlength="100" placeholder="本次流程名称" aria-label="本次流程名称" />
          <button type="button" class="outline-button" data-fb-preview>预览流程</button>
          <input type="text" data-fb-goal class="fb-goal-input" placeholder="输入工作流目标（将替换提示词中的 {goal}）" aria-label="工作流目标" />
          <button type="button" class="outline-button" data-fb-validate>校验 DAG</button>
          <button type="button" class="outline-button" data-fb-generate>生成计划</button>
          <button type="button" class="primary-button" data-fb-generate-run>生成并按授权运行</button>
        </div>
      </div>

      <p class="fb-notice" data-fb-notice role="status" aria-live="polite" hidden></p>
      <div class="fb-notice-actions" data-fb-notice-actions hidden>
        <button type="button" class="outline-button" data-fb-goto-team>前往团队创建角色</button>
      </div>

      <div class="fb-workspace">
        <aside class="fb-panel" aria-label="节点面板">
          <h2>节点面板</h2>
          <p class="coord-muted" style="font-size:11px;margin:0 0 8px;">拖拽到画布或点击直接添加</p>
          <div class="fb-palette">
            <button type="button" class="fb-palette-item" draggable="true" data-fb-add="agent">
              <strong>+ Agent 执行节点</strong>
              <small>绑定员工与提示词，生成真实任务</small>
            </button>
            <button type="button" class="fb-palette-item" draggable="true" data-fb-add="gate">
              <strong>+ 人工审批门</strong>
              <small>阻塞后续节点，直到人工批准</small>
            </button>
          </div>
          <hr style="border:0;border-top:1px solid var(--border);margin:12px 0;" />
          <h3>校验摘要</h3>
          <ul class="fb-diagnostics" data-fb-diagnostics></ul>
        </aside>

        <section class="fb-panel fb-canvas-card" aria-label="DAG 画布">
          <div class="fb-canvas-toolbar">
            <div class="fb-actions-row">
              <button type="button" class="outline-button" data-fb-auto-layout>自动布局</button>
              <button type="button" class="outline-button" data-fb-delete-selected>删除选中</button>
            </div>
            <div class="fb-zoom-group">
              <button type="button" data-fb-zoom="out" aria-label="缩小画布">−</button>
              <output data-fb-scale>100%</output>
              <button type="button" data-fb-zoom="in" aria-label="放大画布">＋</button>
              <button type="button" data-fb-zoom="reset" title="重置缩放为 100%">重置</button>
            </div>
          </div>
          <div class="fb-viewport" data-fb-viewport tabindex="0" role="region" aria-label="可拖拽工作流画布">
            <div class="fb-stage" data-fb-stage>
              <svg class="fb-edges-svg" data-fb-svg></svg>
              <div data-fb-nodes></div>
            </div>
          </div>
        </section>

        <aside class="fb-panel fb-inspector" data-fb-inspector aria-label="节点属性检查器"></aside>
      </div>

      <section class="fb-panel fb-runs-section" aria-label="工作流运行状态">
        <div class="fb-run-header">
          <h2>运行记录与失败处理</h2>
          <button type="button" class="outline-button" data-fb-refresh-runs>刷新状态</button>
        </div>
        <div data-fb-runs></div>
      </section>
    </div>
  `;

  const q = <T extends Element = HTMLElement>(selector: string) => container.querySelector<T>(selector)!;

  function setNotice(message: string, tone: '' | 'ok' | 'warning' | 'error' = '') {
    noticeText = message;
    noticeTone = tone;
    const el = q('[data-fb-notice]');
    el.hidden = !message;
    el.textContent = message;
    el.className = `fb-notice${tone ? ` is-${tone}` : ''}`;
    // 节点没有可用员工时，校验/生成计划的提示都要带「前往团队创建角色」入口（ISS-019.1）。
    const needsTeam = Boolean(message) && /未绑定可用员工|未绑定员工|尚未绑定员工|已停用或运行时不可用/.test(message);
    q('[data-fb-notice-actions]').hidden = !needsTeam;
    if (initialized && message && (tone === 'error' || tone === 'warning')) {
      el.scrollIntoView({ block: 'nearest' });
    }
  }

  function renderCapabilities() {
    const el = q('[data-fb-capabilities]');
    if (!capabilities) {
      el.innerHTML = html`<span class="fb-cap-badge">正在读取执行能力说明…</span>`;
      return;
    }
    el.innerHTML = html`
      <span class="fb-cap-badge is-supported">✓ DAG 环路校验</span>
      <span class="fb-cap-badge is-supported">✓ 模型覆盖 (pi/codex/claude)</span>
      <span class="fb-cap-badge is-supported">✓ 权限只能收紧 (绝不放宽)</span>
      <span class="fb-cap-badge is-supported">✓ 工具白名单 (claude)</span>
      <span class="fb-cap-badge is-supported">✓ 上游输入注入 + JSON 键抽取</span>
      <span class="fb-cap-badge is-supported">✓ 硬费用门拦截</span>
      <span class="fb-cap-badge is-supported">✓ 人工审批门 & 验收条件</span>
      <span class="fb-cap-badge is-supported">✓ 自动/受控重试 0–${capabilities.retryMaxLimit} 次</span>
    `;
  }

  function renderProjectsAndTemplates() {
    const projSelect = q<HTMLSelectElement>('#fb-project-select');
    projSelect.innerHTML = projects.length
      ? projects.map((p) => html`<option value="${p.id}" ${p.id === projectId ? 'selected' : ''}>${p.name}</option>`).join('')
      : html`<option value="">暂无项目</option>`;

    q<HTMLInputElement>('[data-fb-run-name]').value = runName;
    q('[data-fb-source]').innerHTML = html`<option value="">${successfulPlans.length ? '选择成功计划…' : '暂无可复用计划'}</option>` +
      successfulPlans.map(p => html`<option value="${p.id}">${new Date(p.completedAt).toLocaleString()} · ${p.steps} 步 · ${p.id.slice(0, 8)}</option>`).join('');
    const tplSelect = q<HTMLSelectElement>('[data-fb-template-select]');
    tplSelect.innerHTML =
      html`<option value="">选择模板…</option>` +
      templates
        .map((t) => html`<option value="${t.id}" ${t.id === activeTemplateId ? 'selected' : ''}>${t.name} (v${t.version})</option>`)
        .join('');

    q<HTMLInputElement>('[data-fb-template-id]').value = templateIdDraft;
    q<HTMLInputElement>('[data-fb-template-name]').value = templateNameDraft;
    q<HTMLInputElement>('[data-fb-goal]').value = goalDraft;
  }

  function edgePath(from: FlowNode, to: FlowNode): string {
    const x1 = from.x + NODE_WIDTH;
    const y1 = from.y + NODE_HEIGHT / 2;
    const x2 = to.x;
    const y2 = to.y + NODE_HEIGHT / 2;
    const bend = Math.max(40, Math.abs(x2 - x1) / 2);
    return `M ${x1} ${y1} C ${x1 + bend} ${y1}, ${x2 - bend} ${y2}, ${x2} ${y2}`;
  }

  function renderCanvas() {
    const validation = validateLocalDag(definition);
    const cycleSet = new Set(validation.cycleNodeIds);
    const stage = q('[data-fb-stage]');
    const maxX = Math.max(920, ...definition.nodes.map((n) => n.x + NODE_WIDTH + 80));
    const maxY = Math.max(420, ...definition.nodes.map((n) => n.y + NODE_HEIGHT + 80));
    stage.style.width = `${maxX}px`;
    stage.style.height = `${maxY}px`;
    stage.style.transform = `scale(${zoom})`;
    q('[data-fb-scale]').textContent = `${Math.round(zoom * 100)}%`;

    const nodeMap = new Map(definition.nodes.map((n) => [n.id, n]));
    const svg = q<SVGSVGElement>('[data-fb-svg]');
    svg.setAttribute('width', String(maxX));
    svg.setAttribute('height', String(maxY));
    const edgeMarkup = definition.edges
      .map((edge) => {
        const from = nodeMap.get(edge.from);
        const to = nodeMap.get(edge.to);
        if (!from || !to) return '';
        const key = `${edge.from}->${edge.to}`;
        const isCycle = cycleSet.has(edge.from) && cycleSet.has(edge.to);
        return html`<path d="${edgePath(from, to)}" class="fb-edge-path ${key === selectedEdgeKey ? 'is-selected' : ''} ${isCycle ? 'is-cycle' : ''}" data-fb-edge="${key}" marker-end="url(#fb-arrow)" />`;
      })
      .join('');
    const draftMarkup =
      connectingFromId && draftLineEnd && nodeMap.has(connectingFromId)
        ? (() => {
          const from = nodeMap.get(connectingFromId)!;
          const x1 = from.x + NODE_WIDTH;
          const y1 = from.y + NODE_HEIGHT / 2;
          return html`<path d="M ${x1} ${y1} L ${draftLineEnd.x} ${draftLineEnd.y}" class="fb-edge-path is-draft" />`;
        })()
        : '';
    svg.innerHTML =
      html`<defs><marker id="fb-arrow" markerWidth="8" markerHeight="8" refX="7" refY="4" orient="auto"><path d="M 0 0 L 8 4 L 0 8 Z" fill="context-stroke"/></marker></defs>` +
      edgeMarkup +
      draftMarkup;

    const nodesHost = q('[data-fb-nodes]');
    nodesHost.innerHTML = definition.nodes
      .map((node) => {
        const emp = employees.find((e) => e.id === node.employeeId);
        const isSelected = node.id === selectedNodeId;
        const isCycle = cycleSet.has(node.id);
        return html`<div class="fb-node ${node.type === 'gate' ? 'is-gate' : ''} ${isSelected ? 'is-selected' : ''} ${isCycle ? 'is-cycle' : ''}" style="left:${node.x}px;top:${node.y}px" data-fb-node="${node.id}" tabindex="0" role="button" aria-label="节点 ${node.label}">
          <button type="button" class="fb-port fb-port-in" data-fb-port-in="${node.id}" aria-label="连接到 ${node.label} 的输入端口"></button>
          <div class="fb-node-head">
            <span>${node.type === 'gate' ? 'HUMAN GATE' : 'AGENT'}</span>
            <span>${node.humanGate ? '人工门' : `重试≤${node.retryMaxAttempts}`}</span>
          </div>
          <div class="fb-node-title">${node.label}</div>
          <div class="fb-node-meta">
            <span>${emp ? `${emp.name} (${emp.runtime})` : node.type === 'gate' && !node.employeeId ? '自动关联可用员工' : '未绑定员工'}</span>`
          + (node.costLimitMinor !== null ? html`<span>· 上限 ${node.costLimitMinor}${node.currency ? ` ${node.currency}` : ''}</span>` : '')
          + html`</div>
          <button type="button" class="fb-port fb-port-out" data-fb-port-out="${node.id}" aria-label="从 ${node.label} 的输出端口拖出连线"></button>
        </div>`;
      })
      .join('');

    const diagItems = serverValidation ? [...serverValidation.errors, ...serverValidation.warnings] : [...validation.errors, ...validation.warnings];
    q('[data-fb-diagnostics]').innerHTML = diagItems.length
      ? diagItems.map((d) => html`<li class="${d.level === 'error' ? 'is-error' : 'is-warning'}">${d.message}</li>`).join('')
      : html`<li style="color:var(--success);">✓ DAG 校验通过，无环路与错误</li>`;
  }

  function renderInspector() {
    const panel = q('[data-fb-inspector]');
    const node = definition.nodes.find((n) => n.id === selectedNodeId);
    if (!node) {
      if (selectedEdgeKey) {
        const [from, to] = selectedEdgeKey.split('->');
        panel.innerHTML = html`<h2>连线详情</h2><p style="font-size:12px;">${from} → ${to}</p><button type="button" class="outline-button" data-fb-delete-edge="${selectedEdgeKey}">删除此连线</button>`;
      } else {
        panel.innerHTML = html`<h2>节点属性</h2><p class="coord-muted" style="font-size:12px;">点击画布上的节点或连线进行配置。</p>`;
      }
      return;
    }

    const otherNodes = definition.nodes.filter((n) => n.id !== node.id);
    const parentIds = new Set(definition.edges.filter((e) => e.to === node.id).map((e) => e.from));
    const currentEmp = employees.find((e) => e.id === node.employeeId);
    const empCaps = currentEmp ? capabilities?.runtimes?.[currentEmp.runtime] : undefined;
    const modelSupported = !empCaps || empCaps.modelOverride;
    const toolsSupported = !empCaps || empCaps.allowedTools;
    const empOptions =
      html`<option value="">${node.type === 'gate' ? '自动关联首位可用员工' : '未选择员工'}</option>` +
      employees
        .map((e) => html`<option value="${e.id}" ${e.id === node.employeeId ? 'selected' : ''}>${e.name} · ${e.runtime}${e.mode ? ` · ${permissionShortLabel(e.mode, '权限未知')}` : ''}</option>`)
        .join('');

    const permissionOptions = (['inherit', 'full_access', 'ask_approval', 'read_only'] as FlowPermissionIntent[])
      .map((m) => {
        const disabled = Boolean(empCaps && !empCaps.permissionModes.includes(m));
        return html`<option value="${m}" ${m === node.permissionMode ? 'selected' : ''} ${disabled ? 'disabled' : ''}>${permLabels[m]}${disabled ? '（当前执行器不支持）' : ''}</option>`;
      })
      .join('');
    const promptField = node.type === 'agent'
      ? html`<label class="fb-field"><span class="fb-field-label">提示词 (支持 {goal})</span><textarea data-fb-prop="prompt" maxlength="12000">${node.prompt}</textarea></label>`
      : '';
    const connectOptions = otherNodes
      .filter((n) => !parentIds.has(n.id))
      .map((n) => html`<option value="${n.id}">${n.label}</option>`)
      .join('');
    const parentRows = [...parentIds]
      .map((pid) => {
        const p = definition.nodes.find((n) => n.id === pid);
        return html`<div class="fb-actions-row" style="justify-content:space-between;align-items:center;"><small>${p?.label ?? pid} → ${node.label}</small><button type="button" class="text-action" data-fb-delete-edge="${pid}->${node.id}">断开</button></div>`;
      })
      .join('');
    const inputRows = node.inputs
      .map((inp, idx) =>
        html`<div class="fb-map-item"><input data-fb-input-name="${idx}" value="${inp.name}" placeholder="输入名" /><select data-fb-input-src="${idx}"><option value="">上游节点</option>`
        + otherNodes.map((n) => html`<option value="${n.id}" ${n.id === inp.sourceNodeId ? 'selected' : ''}>${n.label}</option>`).join('')
        + html`</select><button type="button" class="text-action" data-fb-input-del="${idx}">删</button></div>`)
      .join('');

    panel.innerHTML =
      html`<h2>节点属性 · ${node.id}</h2>
      <div class="fb-row">
        <label class="fb-field"><span class="fb-field-label">节点名称</span><input data-fb-prop="label" value="${node.label}" maxlength="80" /></label>
        <label class="fb-field"><span class="fb-field-label">节点类型</span>
          <select data-fb-prop="type">
            <option value="agent" ${node.type === 'agent' ? 'selected' : ''}>Agent 执行</option>
            <option value="gate" ${node.type === 'gate' ? 'selected' : ''}>人工审批门</option>
          </select>
        </label>
      </div>
      <label class="fb-field"><span class="fb-field-label">执行员工 (Agent)</span><select data-fb-prop="employeeId">`
      + empOptions
      + html`</select>`
      + (!node.employeeId
        ? html`<small class="fb-field-warn" style="color:var(--warning,#b45309);">${node.type === 'gate' ? '员工仅用于建立记录，仍需人工审批。团队为空时请先创建角色。' : '当前未绑定员工，生成计划前请选择可用员工'} <button type="button" class="text-action" data-fb-goto-team>前往团队创建角色</button></small>`
        : '')
      + html`</label>
      <label class="fb-field">
        <span class="fb-field-label">模型覆盖 <span class="fb-cap-badge ${modelSupported ? 'is-supported' : 'is-unsupported'}">${modelSupported ? '执行器支持' : '当前执行器不支持'}</span></span>
        <input data-fb-prop="model" value="${node.model}" placeholder="${modelSupported ? '留空使用员工档案模型' : '该执行器不支持动态模型切换'}" ${modelSupported ? '' : 'disabled'} />
        <small>${modelSupported ? '启动时通过 --model 真实覆盖；绑定供应商时须在模型目录内。' : `当前员工 (${currentEmp?.runtime ?? ''}) 不支持节点级模型覆盖，已禁用。`}</small>
      </label>
      <label class="fb-field">
        <span class="fb-field-label">工具白名单 <span class="fb-cap-badge ${toolsSupported ? 'is-supported' : 'is-unsupported'}">${toolsSupported ? 'claude 支持' : '当前执行器不支持'}</span></span>
        <input data-fb-prop="allowedTools" value="${(node.allowedTools ?? []).join(', ')}" placeholder="${toolsSupported ? '如 Read, Glob, Grep（留空继承）' : '该执行器不支持工具白名单'}" ${toolsSupported ? '' : 'disabled'} />
        <small>${toolsSupported ? '以逗号分隔；只读模式下禁止包含 Edit/Write/Bash。' : `当前员工 (${currentEmp?.runtime ?? ''}) 无法隔离工具白名单，已禁用。`}</small>
      </label>
      <label class="fb-field">
        <span class="fb-field-label">权限上限 <span class="fb-cap-badge is-supported">只能收紧</span></span>
        <select data-fb-prop="permissionMode">`
      + permissionOptions
      + html`</select>
        <small>当前员工项目权限：${permissionLabel(currentEmp?.mode)}。节点设置仅可收紧，绝不放宽授权。</small>
      </label>`
      + promptField
      + html`<div class="fb-row">
        <label class="fb-field"><span class="fb-field-label">成本上限（最小单位：分/美分）</span><input type="number" min="0" step="1" data-fb-prop="costLimitMinor" value="${node.costLimitMinor ?? ''}" placeholder="如 500" /></label>
        <label class="fb-field"><span class="fb-field-label">币种 (三位大写)</span><input data-fb-prop="currency" maxlength="3" value="${node.currency}" placeholder="CNY / USD" /></label>
      </div>
      <label class="fb-field"><span class="fb-field-label">失败重试上限 (0–2)</span><input type="number" min="0" max="2" step="1" data-fb-prop="retryMaxAttempts" value="${node.retryMaxAttempts}" /><small>最多自动重试 2 次，与系统恢复策略上限一致。</small></label>
      <label class="fb-field"><span class="fb-field-label">验收条件</span><textarea data-fb-prop="acceptance" maxlength="2000" placeholder="写入任务提示并在审批门展示">${node.acceptance}</textarea></label>
      <label class="fb-checkbox"><input type="checkbox" data-fb-prop="humanGate" ${node.humanGate || node.type === 'gate' ? 'checked' : ''} ${node.type === 'gate' ? 'disabled' : ''} /><span>启用人工审批门（阻塞直到批准）</span></label>
      <hr style="border:0;border-top:1px solid var(--border);margin:4px 0;" />
      <div class="fb-field">
        <span class="fb-field-label">前置依赖连线</span>
        <div style="display:flex;gap:4px;">
          <select data-fb-connect-source aria-label="选择前置节点"><option value="">选择上游节点…</option>`
      + connectOptions
      + html`</select>
          <button type="button" class="outline-button" data-fb-connect-add>连线</button>
        </div>`
      + parentRows
      + html`</div>
      <div class="fb-field">
        <span class="fb-field-label">输入映射（全文引用上游结果）</span>`
      + inputRows
      + html`<button type="button" class="outline-button" data-fb-input-add>+ 添加输入映射</button>
      </div>
      <button type="button" class="outline-button" data-fb-delete-node="${node.id}">删除此节点</button>`;
  }

  function renderRuns() {
    const host = q('[data-fb-runs]');
    if (!runs.length) {
      host.innerHTML = html`<p class="coord-muted" style="font-size:12px;">当前项目尚未生成可视化工作流运行记录。</p>`;
      return;
    }
    host.innerHTML = runs
      .map((run) => {
        const warningList = run.warnings.length
          ? '<ul class="fb-diagnostics">' + run.warnings.map((w) => html`<li class="is-warning">${w.message}</li>`).join('') + '</ul>'
          : '';
        const nodeCards = run.nodes
          .map((n) => {
            const gateButtons = n.status === 'awaiting_approval' && (n.humanGate || n.type === 'gate')
              ? html`<button type="button" class="primary-button" data-fb-gate-approve="${run.id}:${n.nodeId}">批准</button><button type="button" class="outline-button" data-fb-gate-reject="${run.id}:${n.nodeId}">拒绝</button>`
              : '';
            const retryButton = ['failed', 'rejected', 'cancelled', 'needs_revision'].includes(n.status)
              ? html`<button type="button" class="outline-button" data-fb-node-retry="${run.id}:${n.nodeId}">重试节点</button>`
              : '';
            const acceptButtons = ['completed', 'needs_revision'].includes(n.status) && n.type !== 'gate'
              ? html`<button type="button" class="primary-button" data-fb-node-accept="${run.id}:${n.nodeId}">验收通过</button><button type="button" class="outline-button" data-fb-node-reject="${run.id}:${n.nodeId}">退回修改</button>`
              : '';
            const extractedKeys = Object.keys(n.outputsExtracted ?? {});
            return html`<div class="fb-run-node" data-fb-run-node="${n.nodeId}">
              <div class="fb-run-header">
                <strong>${n.label}</strong>
                <span class="fb-status-chip is-${n.status}">${statusLabels[n.status] ?? n.status}</span>
              </div>
              <div style="color:var(--text-secondary);font-size:11px;">
                ${n.type === 'gate' ? '人工审批门' : 'Agent 任务'} · 生效权限 ${permissionDecisionLabel(n.effectivePermission ?? n.permissionDecision)} · 模型 ${n.effectiveModel || '默认'} · 重试 ${n.retryUsed}/${n.retryMaxAttempts}`
              + (n.allowedTools?.length ? html` · 工具 ${n.allowedTools.join(',')}` : '')
              + `</div>`
              + (n.costGateStatus === 'blocked' ? html`<small style="color:var(--danger);">费用门拦截：${n.costGateReason ?? ''}</small>` : '')
              + (n.acceptance ? html`<small>验收要求：${n.acceptance} · ${acceptanceStatusLabel(n.acceptanceStatus)}</small>` : '')
              + (extractedKeys.length ? html`<small>已提取输出键：${extractedKeys.join(', ')}</small>` : '')
              + (n.result ? html`<pre>${n.result}</pre>` : '')
              + '<div class="fb-actions-row">'
              + gateButtons
              + acceptButtons
              + retryButton
              + '</div></div>';
          })
          .join('');
        return html`<article class="fb-run-card" data-fb-run="${run.id}">
          <div class="fb-run-header">
            <div>
              <strong>${run.name}</strong>
              <small style="margin-left:8px;color:var(--text-secondary);">计划 ${run.planId.slice(0, 8)} · ${new Date(run.createdAt).toLocaleString('zh-CN')}</small>
            </div>
            <div class="fb-actions-row">
              <span class="fb-status-chip is-${run.status}">${statusLabels[run.status] ?? run.status}</span>
              <button type="button" class="outline-button" data-fb-run-start="${run.id}">按授权启动就绪节点</button>
            </div>
          </div>
          <p style="margin:0;font-size:12px;color:var(--text-secondary);">目标：${run.goal}</p>`
          + warningList
          + '<div class="fb-run-nodes">'
          + nodeCards
          + '</div></article>';
      })
      .join('');
  }

  function renderAll() {
    renderCapabilities();
    renderProjectsAndTemplates();
    renderCanvas();
    renderInspector();
    renderRuns();
  }

  async function loadProjectData() {
    try {
      const [snap, caps] = await Promise.all([
        api<{ projects: ProjectOption[]; employees: EmployeeOption[] }>('/api/snapshot'),
        api<FlowCapabilities>('/api/flow-builder/capabilities'),
      ]);
      projects = snap.projects ?? [];
      employees = snap.employees ?? [];
      capabilities = caps;
      if (!projectId || !projects.some((p) => p.id === projectId)) {
        projectId = projects[0]?.id ?? '';
      }
      if (projectId) {
        const requestedProject = projectId;
        const [wf, tplRes, runRes] = await Promise.all([
          api<{ employees: { id: string; mode: string }[] }>(`/api/projects/${encodeURIComponent(projectId)}/workflow`).catch(() => ({ employees: [] })),
          api<{ templates: FlowTemplate[]; successfulPlans: typeof successfulPlans }>(`/api/projects/${encodeURIComponent(projectId)}/flow-templates`),
          api<{ runs: FlowRun[] }>(`/api/projects/${encodeURIComponent(projectId)}/flow-runs`),
        ]);
        if (requestedProject !== projectId) return;
        successfulPlans = tplRes.successfulPlans ?? [];
        const modeMap = new Map((wf.employees ?? []).map((e) => [e.id, e.mode]));
        employees = employees.map((e) => ({ ...e, mode: modeMap.get(e.id) }));
        templates = tplRes.templates ?? [];
        runs = runRes.runs ?? [];
        if (!userEditedEmployees && employees.length > 0 && definition.nodes.every((n) => !n.employeeId)) {
          definition = defaultFlow(employees[0]!.id);
          selectedNodeId = definition.nodes[0]?.id ?? null;
        }
      }
      renderAll();
      // 成功重新加载后清掉上一次遗留的红色报错横幅，避免角色建好后旧报错仍挂着（ISS-019.1）。
      if (noticeTone === 'error') setNotice('');
    } catch (error) {
      setNotice(error instanceof Error ? error.message : String(error), 'error');
    }
  }

  function addNode(type: FlowNodeType, x?: number, y?: number) {
    if (definition.nodes.length >= 12) {
      setNotice('最多支持 12 个节点', 'warning');
      return;
    }
    nodeCounter++;
    const id = `${type}-${Date.now().toString(36).slice(-4)}-${nodeCounter}`;
    const offset = definition.nodes.length * 36;
    const node: FlowNode = {
      id,
      type,
      label: type === 'gate' ? `人工门 ${definition.nodes.length + 1}` : `步骤 ${definition.nodes.length + 1}`,
      x: Math.max(16, Math.round(x ?? 60 + offset)),
      y: Math.max(16, Math.round(y ?? 80 + (offset % 200))),
      employeeId: employees[0]?.id ?? '',
      model: '',
      allowedTools: [],
      prompt: type === 'agent' ? '处理目标：{goal}' : '',
      permissionMode: 'inherit',
      inputs: [],
      outputs: [{ key: 'result', description: '输出文本' }],
      costLimitMinor: null,
      currency: '',
      retryMaxAttempts: type === 'gate' ? 0 : 1,
      acceptance: '',
      humanGate: type === 'gate',
    };
    definition.nodes.push(node);
    selectedNodeId = id;
    selectedEdgeKey = null;
    serverValidation = null;
    renderCanvas();
    renderInspector();
  }

  function autoLayout() {
    const parents = new Map(definition.nodes.map((n) => [n.id, new Set<string>()]));
    const children = new Map(definition.nodes.map((n) => [n.id, new Set<string>()]));
    for (const e of definition.edges) {
      if (parents.has(e.to) && children.has(e.from)) {
        parents.get(e.to)!.add(e.from);
        children.get(e.from)!.add(e.to);
      }
    }
    const remaining = new Map([...parents].map(([id, set]) => [id, set.size]));
    const queue = definition.nodes.filter((n) => remaining.get(n.id) === 0).map((n) => n.id);
    const levels = new Map<string, number>();
    for (let head = 0; head < queue.length; head++) {
      const id = queue[head]!;
      levels.set(id, Math.max(0, ...[...(parents.get(id) ?? [])].map((p) => (levels.get(p) ?? 0) + 1)));
      for (const next of children.get(id) ?? []) {
        const left = (remaining.get(next) ?? 0) - 1;
        remaining.set(next, left);
        if (left === 0) queue.push(next);
      }
    }
    const cols = new Map<number, FlowNode[]>();
    for (const node of definition.nodes) {
      const lvl = levels.get(node.id) ?? 0;
      cols.set(lvl, [...(cols.get(lvl) ?? []), node]);
    }
    for (const [lvl, list] of cols) {
      list.forEach((node, rowIdx) => {
        node.x = 36 + lvl * 280;
        node.y = 44 + rowIdx * 156;
      });
    }
    renderCanvas();
  }

  function addEdge(from: string, to: string) {
    if (from === to) {
      setNotice('节点不能连接到自身', 'error');
      return;
    }
    if (definition.edges.some((e) => e.from === from && e.to === to)) return;
    definition.edges.push({ from, to });
    serverValidation = null;
    renderCanvas();
    renderInspector();
  }

  function deleteNode(nodeId: string) {
    definition.nodes = definition.nodes.filter((n) => n.id !== nodeId);
    definition.edges = definition.edges.filter((e) => e.from !== nodeId && e.to !== nodeId);
    for (const node of definition.nodes) {
      node.inputs = node.inputs.filter((inp) => inp.sourceNodeId !== nodeId);
    }
    if (selectedNodeId === nodeId) selectedNodeId = definition.nodes[0]?.id ?? null;
    serverValidation = null;
    renderCanvas();
    renderInspector();
  }

  function loadTemplate(tpl: FlowTemplate) {
    goalDraft = runName = '';
    userEditedEmployees = true;
    definition = structuredClone(tpl.definition);
    if (tpl.source === 'builtin' && employees.length > 0) {
      for (const n of definition.nodes) {
        if (!n.employeeId) n.employeeId = employees[0]!.id;
      }
    }
    activeTemplateId = tpl.source === 'project' ? tpl.id : '';
    activeTemplateVersion = tpl.source === 'project' ? tpl.version : null;
    templateIdDraft = tpl.source === 'project' ? tpl.id : `${tpl.id}-copy`.slice(0, 60);
    templateNameDraft = tpl.source === 'project' ? tpl.name : tpl.name.replace(/（内置模板）$/, '') + ' 副本';
    templateDescDraft = tpl.description;
    selectedNodeId = definition.nodes[0]?.id ?? null;
    selectedEdgeKey = null;
    serverValidation = null;
    renderAll();
  }

  function preview() {
    if (!goalDraft.trim()) throw new Error('请先输入工作流目标');
    const steps = definition.nodes.map(node => {
      const who = node.type === 'gate' ? '人工审批' : employees.find(e => e.id === node.employeeId)?.name ?? '未绑定';
      const deps = definition.edges.filter(e => e.to === node.id).map(e => definition.nodes.find(n => n.id === e.from)?.label);
      return [node.label, who, deps.length ? '依赖 ' + deps.join('、') : '起点', node.humanGate ? '需审批' : permissionLabel(node.permissionMode),
        node.prompt.replaceAll('{goal}', goalDraft), node.acceptance, '重试上限 ' + node.retryMaxAttempts].filter(Boolean).join(' · ');
    });
    return [runName.trim() || templateNameDraft, goalDraft, ...steps].join('\n\n');
  }

  async function withBusy(fn: () => Promise<void>) {
    if (busy) return;
    busy = true;
    // 操作进行中会静默忽略新的点击（避免重复提交），把状态暴露出来便于界面与校验脚本等待。
    container.dataset.fbBusy = '1';
    try {
      await fn();
    } catch (error) {
      setNotice(error instanceof Error ? error.message : String(error), 'error');
    } finally {
      busy = false;
      delete container.dataset.fbBusy;
    }
  }

  // Palette drag & drop
  container.addEventListener('dragstart', (event) => {
    const item = (event.target as Element).closest<HTMLElement>('[data-fb-add]');
    if (item && event.dataTransfer) {
      event.dataTransfer.setData('text/apix-flow-node', item.dataset.fbAdd!);
    }
  });
  const viewport = q('[data-fb-viewport]');
  viewport.addEventListener('dragover', (event) => {
    if (event.dataTransfer?.types.includes('text/apix-flow-node')) event.preventDefault();
  });
  viewport.addEventListener('drop', (event) => {
    const type = event.dataTransfer?.getData('text/apix-flow-node') as FlowNodeType | '';
    if (!type) return;
    event.preventDefault();
    const rect = viewport.getBoundingClientRect();
    const x = (event.clientX - rect.left + viewport.scrollLeft) / zoom - NODE_WIDTH / 2;
    const y = (event.clientY - rect.top + viewport.scrollTop) / zoom - NODE_HEIGHT / 2;
    addNode(type, x, y);
  });

  // Pointer drag for nodes and edge wiring
  viewport.addEventListener('pointerdown', (event) => {
    const target = event.target as HTMLElement;
    const portOut = target.closest<HTMLElement>('[data-fb-port-out]');
    if (portOut) {
      event.stopPropagation();
      connectingFromId = portOut.dataset.fbPortOut!;
      const rect = viewport.getBoundingClientRect();
      draftLineEnd = {
        x: (event.clientX - rect.left + viewport.scrollLeft) / zoom,
        y: (event.clientY - rect.top + viewport.scrollTop) / zoom,
      };
      viewport.setPointerCapture(event.pointerId);
      renderCanvas();
      return;
    }
    const edgeEl = target.closest<SVGPathElement>('[data-fb-edge]');
    if (edgeEl) {
      selectedEdgeKey = edgeEl.dataset.fbEdge ?? null;
      selectedNodeId = null;
      renderCanvas();
      renderInspector();
      return;
    }
    const nodeEl = target.closest<HTMLElement>('[data-fb-node]');
    if (nodeEl && !target.closest('[data-fb-port-in]')) {
      const id = nodeEl.dataset.fbNode!;
      selectedNodeId = id;
      selectedEdgeKey = null;
      const node = definition.nodes.find((n) => n.id === id);
      if (node) {
        draggingNodeId = id;
        dragStartX = event.clientX;
        dragStartY = event.clientY;
        nodeStartX = node.x;
        nodeStartY = node.y;
        viewport.setPointerCapture(event.pointerId);
      }
      renderCanvas();
      renderInspector();
    }
  });

  viewport.addEventListener('pointermove', (event) => {
    if (connectingFromId) {
      const rect = viewport.getBoundingClientRect();
      draftLineEnd = {
        x: (event.clientX - rect.left + viewport.scrollLeft) / zoom,
        y: (event.clientY - rect.top + viewport.scrollTop) / zoom,
      };
      renderCanvas();
      return;
    }
    if (draggingNodeId) {
      const node = definition.nodes.find((n) => n.id === draggingNodeId);
      if (!node) return;
      node.x = Math.max(8, Math.round(nodeStartX + (event.clientX - dragStartX) / zoom));
      node.y = Math.max(8, Math.round(nodeStartY + (event.clientY - dragStartY) / zoom));
      renderCanvas();
    }
  });

  viewport.addEventListener('pointerup', (event) => {
    if (connectingFromId) {
      const target = document.elementFromPoint(event.clientX, event.clientY) as HTMLElement | null;
      const portIn = target?.closest<HTMLElement>('[data-fb-port-in]');
      const nodeTarget = target?.closest<HTMLElement>('[data-fb-node]');
      const toId = portIn?.dataset.fbPortIn ?? nodeTarget?.dataset.fbNode;
      if (toId && toId !== connectingFromId) addEdge(connectingFromId, toId);
      connectingFromId = null;
      draftLineEnd = null;
      renderCanvas();
    }
    draggingNodeId = null;
  });

  // Keyboard delete
  container.addEventListener('keydown', (event) => {
    const tag = (event.target as HTMLElement).tagName;
    if (['INPUT', 'TEXTAREA', 'SELECT'].includes(tag)) return;
    if (event.key === 'Delete' || event.key === 'Backspace') {
      if (selectedNodeId) deleteNode(selectedNodeId);
      else if (selectedEdgeKey) {
        definition.edges = definition.edges.filter((e) => `${e.from}->${e.to}` !== selectedEdgeKey);
        selectedEdgeKey = null;
        renderCanvas();
        renderInspector();
      }
    }
  });

  // Inspector input edits
  container.addEventListener('input', (event) => {
    const el = event.target as HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement;
    if (el.matches('[data-fb-template-id]')) { templateIdDraft = el.value.trim(); return; }
    if (el.matches('[data-fb-template-name]')) { templateNameDraft = el.value; return; }
    if (el.matches('[data-fb-run-name]')) { runName = el.value; return; }
    if (el.matches('[data-fb-goal]')) { goalDraft = el.value; return; }
    const node = definition.nodes.find((n) => n.id === selectedNodeId);
    if (!node) return;
    if (el.dataset.fbProp) {
      const prop = el.dataset.fbProp;
      if (prop === 'label') node.label = el.value;
      else if (prop === 'prompt') node.prompt = el.value;
      else if (prop === 'model') node.model = el.value;
      else if (prop === 'allowedTools') node.allowedTools = el.value.split(/[,\s]+/).map((s) => s.trim()).filter(Boolean);
      else if (prop === 'currency') node.currency = el.value.toUpperCase();
      else if (prop === 'acceptance') node.acceptance = el.value;
      else if (prop === 'costLimitMinor') node.costLimitMinor = el.value === '' ? null : Number(el.value);
      else if (prop === 'retryMaxAttempts') node.retryMaxAttempts = Math.min(2, Math.max(0, Number(el.value) || 0));
      serverValidation = null;
      renderCanvas();
    } else if (el.dataset.fbInputName !== undefined) {
      const idx = Number(el.dataset.fbInputName);
      if (node.inputs[idx]) node.inputs[idx]!.name = el.value;
    }
  });

  container.addEventListener('change', (event) => {
    const el = event.target as HTMLInputElement | HTMLSelectElement;
    if (el.id === 'fb-project-select') {
      projectId = el.value;
      activeTemplateId = goalDraft = runName = templateDescDraft = '';
      activeTemplateVersion = null;
      templateIdDraft = 'custom-flow';
      templateNameDraft = '自定义协作工作流';
      q<HTMLInputElement>('[data-fb-new-name]').value = '';
      templates = [];
      successfulPlans = [];
      runs = [];
      definition = defaultFlow('');
      userEditedEmployees = false;
      selectedNodeId = definition.nodes[0]?.id ?? null;
      selectedEdgeKey = serverValidation = null;
      renderAll();
      localStorage.setItem('apix.flowBuilder.project', projectId);
      void loadProjectData();
      return;
    }
    const node = definition.nodes.find((n) => n.id === selectedNodeId);
    if (!node) return;
    if (el.dataset.fbProp === 'type') {
      node.type = el.value === 'gate' ? 'gate' : 'agent';
      if (node.type === 'gate') node.humanGate = true;
      renderCanvas();
      renderInspector();
    } else if (el.dataset.fbProp === 'employeeId') {
      userEditedEmployees = true;
      node.employeeId = el.value;
      serverValidation = null;
      renderCanvas();
      renderInspector();
    } else if (el.dataset.fbProp === 'permissionMode') {
      node.permissionMode = el.value as FlowPermissionIntent;
      renderCanvas();
      renderInspector();
    } else if (el.dataset.fbProp === 'humanGate') {
      node.humanGate = (el as HTMLInputElement).checked;
      renderCanvas();
    } else if (el.dataset.fbInputSrc !== undefined) {
      const idx = Number(el.dataset.fbInputSrc);
      if (node.inputs[idx]) node.inputs[idx]!.sourceNodeId = el.value;
    }
  });

  // Button clicks
  container.addEventListener('click', (event) => {
    const button = (event.target as Element).closest<HTMLButtonElement>('button');
    if (!button || !container.contains(button)) return;

    if (button.dataset.fbAdd) {
      addNode(button.dataset.fbAdd as FlowNodeType);
      return;
    }
    if (button.hasAttribute('data-fb-auto-layout')) {
      autoLayout();
      return;
    }
    if (button.hasAttribute('data-fb-delete-selected')) {
      if (selectedNodeId) deleteNode(selectedNodeId);
      else if (selectedEdgeKey) {
        definition.edges = definition.edges.filter((e) => `${e.from}->${e.to}` !== selectedEdgeKey);
        selectedEdgeKey = null;
        renderCanvas();
        renderInspector();
      }
      return;
    }
    if (button.dataset.fbDeleteNode) {
      deleteNode(button.dataset.fbDeleteNode);
      return;
    }
    if (button.dataset.fbDeleteEdge) {
      const key = button.dataset.fbDeleteEdge;
      definition.edges = definition.edges.filter((e) => `${e.from}->${e.to}` !== key);
      if (selectedEdgeKey === key) selectedEdgeKey = null;
      serverValidation = null;
      renderCanvas();
      renderInspector();
      return;
    }
    if (button.hasAttribute('data-fb-connect-add') && selectedNodeId) {
      const src = q<HTMLSelectElement>('[data-fb-connect-source]').value;
      if (src) addEdge(src, selectedNodeId);
      return;
    }
    if (button.hasAttribute('data-fb-input-add') && selectedNodeId) {
      const node = definition.nodes.find((n) => n.id === selectedNodeId);
      if (node) {
        node.inputs.push({ name: `input_${node.inputs.length + 1}`, sourceNodeId: '', sourceOutputKey: 'result' });
        renderInspector();
      }
      return;
    }
    if (button.dataset.fbInputDel !== undefined && selectedNodeId) {
      const node = definition.nodes.find((n) => n.id === selectedNodeId);
      if (node) {
        node.inputs.splice(Number(button.dataset.fbInputDel), 1);
        renderInspector();
      }
      return;
    }
    if (button.dataset.fbZoom) {
      const mode = button.dataset.fbZoom;
      zoom = mode === 'reset' ? 1 : Math.max(0.5, Math.min(1.5, Number((zoom + (mode === 'in' ? 0.1 : -0.1)).toFixed(2))));
      renderCanvas();
      return;
    }
    if (button.hasAttribute('data-fb-goto-team')) {
      // 快捷跳转到真实的团队/角色入口：页头的「团队」按钮会打开角色与项目权限弹窗。
      const teamOpen = document.querySelector<HTMLButtonElement>('#team-roles-open');
      if (teamOpen) { teamOpen.click(); return; }
      const fallback = [...document.querySelectorAll<HTMLElement>('[data-page-target]')]
        .find((el) => /团队|角色/.test(el.textContent ?? ''));
      fallback?.click();
      return;
    }
    if (button.hasAttribute('data-fb-refresh') || button.hasAttribute('data-fb-refresh-runs')) {
      void loadProjectData();
      return;
    }
    if (button.hasAttribute('data-fb-convert')) {
      void withBusy(async () => {
        const sourcePlanId = q<HTMLSelectElement>('[data-fb-source]').value;
        const name = q<HTMLInputElement>('[data-fb-new-name]').value.trim();
        if (!sourcePlanId) throw new Error('请选择成功计划');
        if (!name) throw new Error('请填写新模板名称');
        const target = projectId;
        const saved = await api<FlowTemplate>(`/api/projects/${encodeURIComponent(target)}/flow-templates`, {
          sourcePlanId, name, id: `reuse-${crypto.randomUUID()}`,
        });
        if (target !== projectId) return;
        templates.unshift(saved);
        const replace = await confirmAction({
          title: '加载已保存的模板',
          message: `模板「${saved.name}」已保存。现在加载并替换当前画布吗？未保存的编辑将丢失。选择取消可保留当前草稿。`,
          confirmLabel: '替换当前画布',
        });
        if (target !== projectId) return;
        if (!replace) {
          q<HTMLSelectElement>('[data-fb-template-select]').add(new Option(`${saved.name} (v${saved.version})`, saved.id), 1);
          setNotice('模板已保存，已保留当前草稿。可稍后从模板列表加载。', 'ok');
          return;
        }
        loadTemplate(saved);
        setNotice('已保存并加载。请核对角色、检查与返工步骤，填写新目标后预览。', 'ok');
      });
      return;
    }
    if (button.hasAttribute('data-fb-load-template')) {
      const id = q<HTMLSelectElement>('[data-fb-template-select]').value;
      const tpl = templates.find((t) => t.id === id);
      if (!tpl) {
        setNotice('请先选择一个模板', 'warning');
        return;
      }
      loadTemplate(tpl);
      setNotice(`已加载模板「${tpl.name}」`, 'ok');
      return;
    }
    if (button.hasAttribute('data-fb-save-template')) {
      void withBusy(async () => {
        if (!projectId) throw new Error('请先选择项目');
        const saved = await api<FlowTemplate & { warnings: FlowDiagnostic[] }>(
          `/api/projects/${encodeURIComponent(projectId)}/flow-templates`,
          {
            id: templateIdDraft,
            name: templateNameDraft,
            description: templateDescDraft,
            definition,
          },
        );
        activeTemplateId = saved.id;
        activeTemplateVersion = saved.version;
        setNotice(`已保存模板「${saved.name}」v${saved.version}${saved.warnings.length ? `（含 ${saved.warnings.length} 条兼容性提示）` : ''}`, saved.warnings.length ? 'warning' : 'ok');
        await loadProjectData();
      });
      return;
    }
    if (button.hasAttribute('data-fb-delete-template')) {
      void withBusy(async () => {
        const id = q<HTMLSelectElement>('[data-fb-template-select]').value || activeTemplateId;
        if (!id) throw new Error('请先选择要删除的项目模板');
        await api(`/api/projects/${encodeURIComponent(projectId)}/flow-templates/${encodeURIComponent(id)}/delete`, {});
        if (activeTemplateId === id) { activeTemplateId = ''; activeTemplateVersion = null; }
        setNotice(`已删除模板 ${id}`, 'ok');
        await loadProjectData();
      });
      return;
    }
    if (button.hasAttribute('data-fb-validate')) {
      void withBusy(async () => {
        const result = await api<{ valid: boolean; errors: FlowDiagnostic[]; warnings: FlowDiagnostic[] }>(
          `/api/projects/${encodeURIComponent(projectId)}/flow-builder/validate`,
          { definition },
        );
        serverValidation = result;
        const warningHint = result.warnings.length
          ? `（${result.warnings.length} 条提示）：${result.warnings[0]!.message}`
          : '';
        setNotice(
          result.valid
            ? `服务端 DAG 校验通过${warningHint}`
            : `校验未通过：${result.errors.map((e) => e.message).join('；')}`,
          result.valid ? (result.warnings.length ? 'warning' : 'ok') : 'error',
        );
        // 节点没有可用员工的警告写在诊断列表里，提示条文案本身不含该字样，
        // 所以这里按警告内容再决定「前往团队创建角色」入口是否出现（ISS-019.1）。
        q('[data-fb-notice-actions]').hidden = !result.warnings.some((w) => /未绑定可用员工|尚未绑定员工|已停用或运行时不可用/.test(w.message));
        renderCanvas();
      });
      return;
    }
    if (button.hasAttribute('data-fb-preview')) {
      void withBusy(async () => {
        await confirmAction({ title: '流程预览', message: preview(), confirmLabel: '关闭预览' });
      });
      return;
    }
    if (button.hasAttribute('data-fb-generate') || button.hasAttribute('data-fb-generate-run')) {
      const authorizeRun = button.hasAttribute('data-fb-generate-run');
      void withBusy(async () => {
        if (!projectId) throw new Error('请先选择项目');
        if (!goalDraft.trim()) throw new Error('请先输入工作流目标');
        if (authorizeRun && activeTemplateId) {
          const target = projectId;
          const confirmed = await confirmAction({
            title: '创建新计划并按当前权限运行？',
            message: preview(),
            confirmLabel: '创建并运行',
          });
          if (!confirmed || target !== projectId) return;
        }
        const res = await api<{ run: FlowRun; launched: string[]; waitingGates: string[]; blocked: { nodeId: string; reason: string }[] }>(
          `/api/projects/${encodeURIComponent(projectId)}/flow-runs`,
          {
            name: runName.trim() || templateNameDraft || goalDraft.slice(0, 40),
            goal: goalDraft,
            templateId: activeTemplateId || null,
            templateVersion: activeTemplateVersion,
            definition,
            authorizeRun,
          },
        );
        const parts = [`已生成真实计划 ${res.run.planId.slice(0, 8)}`];
        if (res.launched.length) parts.push(`启动 ${res.launched.length} 个已授权节点`);
        if (res.waitingGates.length) parts.push(`${res.waitingGates.length} 个节点等待人工审批门`);
        if (res.blocked.length) parts.push(`${res.blocked.length} 个节点被拦截：${res.blocked.map((b) => b.reason).join('；')}`);
        setNotice(parts.join(' · '), res.blocked.length ? 'warning' : 'ok');
        await loadProjectData();
      });
      return;
    }
    if (button.dataset.fbRunStart) {
      const runId = button.dataset.fbRunStart;
      void withBusy(async () => {
        const res = await api<{ launched: string[]; waitingGates: string[]; blocked: { reason: string }[] }>(
          `/api/projects/${encodeURIComponent(projectId)}/flow-runs/${encodeURIComponent(runId)}/start`,
          {},
        );
        setNotice(`已启动 ${res.launched.length} 个节点，${res.waitingGates.length} 个等待人工门`, res.blocked.length ? 'warning' : 'ok');
        await loadProjectData();
      });
      return;
    }
    if (button.dataset.fbGateApprove || button.dataset.fbGateReject) {
      const approved = Boolean(button.dataset.fbGateApprove);
      const [runId, nodeId] = (button.dataset.fbGateApprove ?? button.dataset.fbGateReject)!.split(':');
      void withBusy(async () => {
        await api(
          `/api/projects/${encodeURIComponent(projectId)}/flow-runs/${encodeURIComponent(runId!)}/nodes/${encodeURIComponent(nodeId!)}/gate`,
          { approved },
        );
        setNotice(approved ? '已批准人工门并尝试放行后续节点' : '已拒绝人工门', approved ? 'ok' : 'warning');
        await loadProjectData();
      });
      return;
    }
    if (button.dataset.fbNodeAccept || button.dataset.fbNodeReject) {
      const accepted = Boolean(button.dataset.fbNodeAccept);
      const [runId, nodeId] = (button.dataset.fbNodeAccept ?? button.dataset.fbNodeReject)!.split(':');
      void withBusy(async () => {
        await api(
          `/api/projects/${encodeURIComponent(projectId)}/flow-runs/${encodeURIComponent(runId!)}/nodes/${encodeURIComponent(nodeId!)}/accept`,
          { accepted },
        );
        setNotice(accepted ? '已验收通过并尝试放行下游节点' : '已退回修改，下游保持阻塞', accepted ? 'ok' : 'warning');
        await loadProjectData();
      });
      return;
    }
    if (button.dataset.fbNodeRetry) {
      const [runId, nodeId] = button.dataset.fbNodeRetry.split(':');
      void withBusy(async () => {
        await api(
          `/api/projects/${encodeURIComponent(projectId)}/flow-runs/${encodeURIComponent(runId!)}/nodes/${encodeURIComponent(nodeId!)}/retry`,
          {},
        );
        setNotice('已重新提交待审批任务，等待授权启动', 'ok');
        await loadProjectData();
      });
    }
  });

  document.addEventListener('apix:page', ((event: CustomEvent<string>) => {
    if (event.detail === 'flow-builder') {
      initialized = true;
      void loadProjectData();
    }
  }) as EventListener);

  if (!initialized) renderAll();
}
