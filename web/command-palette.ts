/**
 * command-palette.ts - 统一快速导航与命令面板的检索、分组与常用操作清单
 *
 * 与 agent-navigator.ts 协作，避免把项目/视图/常用操作和过滤逻辑散落到公共入口。
 */

export type PaletteScope = 'all' | 'projects' | 'sessions' | 'actions';

export type PaletteProjectInput = {
  id: string;
  name: string;
  path?: string;
};

export type PaletteSessionInput = {
  id: string;
  project_id: string;
  kind: 'assistant' | 'coordination' | 'workspace';
  title: string;
  project: string;
  agent: string;
  status: string;
  updated_at: string;
};

export type PaletteItem =
  | {
      type: 'project';
      id: string;
      title: string;
      subtitle: string;
      keywords: string;
      badge: string;
      active: boolean;
      projectId: string;
    }
  | {
      type: 'session';
      id: string;
      title: string;
      subtitle: string;
      keywords: string;
      badge: string;
      status: string;
      session: PaletteSessionInput;
    }
  | {
      type: 'action';
      id: string;
      title: string;
      subtitle: string;
      keywords: string;
      badge: string;
      shortcut?: string;
      action:
        | {kind: 'view'; view: 'A' | 'B' | 'C' | 'IDE'}
        | {kind: 'page'; page: string}
        | {kind: 'click'; selector: string}
        | {kind: 'team'; tab: 'create'|'runs'}
        | {kind: 'panel'; panel: 'files' | 'git' | 'process' | 'terminal'};
    };

export const PALETTE_SCOPES: {id: PaletteScope; label: string}[] = [
  {id: 'all', label: '全部'},
  {id: 'projects', label: '项目'},
  {id: 'sessions', label: '会话'},
  {id: 'actions', label: '视图与操作'},
];

const GROUP_LABELS: Record<PaletteItem['type'], string> = {
  project: '项目',
  session: '会话',
  action: '视图与操作',
};

export const PALETTE_GROUP_ORDER: PaletteItem['type'][] = ['project', 'session', 'action'];

export function buildPaletteActions(): PaletteItem[] {
  const entries: Omit<Extract<PaletteItem, {type: 'action'}>, 'type'>[] = [
    {id: 'action:start', title: '开任务', subtitle: '回到工作台描述任务，手动发送', keywords: '开始任务 新任务', badge: '导航', action: {kind: 'click', selector: '.workspace-toolbar [data-task-path="start"]'}},
    {id: 'action:review', title: '待验收', subtitle: '查看交付结果，逐项确认', keywords: '验收任务 检查交付', badge: '导航', action: {kind: 'click', selector: '.workspace-toolbar [data-task-path="review"]'}},
    {id: 'view:A', title: '开发工作台', subtitle: '切换到工作台视图', keywords: 'view workspace workbench 工作台 对话 视图', badge: '视图', shortcut: 'Alt+1', action: {kind: 'view', view: 'A'}},
    {id: 'view:B', title: '任务看板', subtitle: '按列查看与审批项目任务', keywords: 'view board kanban task 看板 任务 视图', badge: '视图', shortcut: 'Alt+2', action: {kind: 'view', view: 'B'}},
    {id: 'view:C', title: '代码审查', subtitle: '查看差异、暂存与提交', keywords: 'view review diff git 审查 差异 视图', badge: '视图', shortcut: 'Alt+3', action: {kind: 'view', view: 'C'}},
    {id: 'view:IDE', title: 'IDE 模式', subtitle: '在工作台内打开文件编辑器与终端', keywords: 'ide editor code terminal 编辑器 代码 IDE 视图', badge: '视图', shortcut: 'Alt+4', action: {kind: 'view', view: 'IDE'}},
    {id: 'team:open', title: '打开自主开发', subtitle: '查看自主团队任务', keywords: '团队干活', badge: '导航', action: {kind:'team', tab:'runs'}},
    {id: 'team:create', title: '新建自主团队任务', subtitle: '打开分工表单，手动确认', keywords: '自动分工 帮我做完这个功能', badge: '导航', action: {kind:'team', tab:'create'}},
    {id: 'team:progress', title: '查看团队交叉审查与接力进度', subtitle: '查看审查、接力和恢复状态', keywords: '多人审查 交叉检查 互相审查 换人接着做 主动接力 异常自动恢复', badge: '导航', action: {kind:'team', tab:'runs'}},
    {id: 'action:arena', title: 'Arena 方案比较', subtitle: '多 Agent 隔离工作树并行比较与综合', keywords: 'arena compare parallel multi agent 并行 方案 比较 综合', badge: '操作', action: {kind: 'click', selector: '#sidebar-arena-open'}},
    {id: 'action:new-chat', title: '新建对话', subtitle: '在当前项目开始新主对话', keywords: 'new chat thread 新建 对话 会话', badge: '操作', action: {kind: 'click', selector: '#sidebar-quick-new'}},
    {id: 'action:add-project', title: '添加项目', subtitle: '绑定本地目录作为项目空间', keywords: 'add project folder 添加 项目 目录', badge: '操作', action: {kind: 'click', selector: '#sidebar-add-project'}},
    {id: 'action:task-center', title: '打开任务中心', subtitle: '跨项目待审批、待交互与消息', keywords: 'center inbox approval 任务中心 待处理 审批', badge: '操作', action: {kind: 'click', selector: '#agent-center-open'}},
    {id: 'action:activity', title: '活动与用量', subtitle: '查看模型调用与 Token 用量', keywords: 'activity usage token 活动 用量 统计', badge: '操作', action: {kind: 'click', selector: '#activity-open'}},
    {id: 'panel:files', title: '切换文件面板', subtitle: '展开当前项目文件树', keywords: 'files tree panel 文件 目录 右栏', badge: '面板', action: {kind: 'panel', panel: 'files'}},
    {id: 'panel:git', title: '切换 Git 面板', subtitle: '展开 Git 变更与分支', keywords: 'git branch diff panel 变更 分支 右栏', badge: '面板', action: {kind: 'panel', panel: 'git'}},
    {id: 'panel:process', title: '切换执行过程', subtitle: '查看工具调用与过程详情', keywords: 'process inspector trace panel 过程 执行 右栏', badge: '面板', action: {kind: 'panel', panel: 'process'}},
    {id: 'panel:terminal', title: '切换底部终端', subtitle: '展开或收起工作区终端', keywords: 'terminal shell console 终端 命令行', badge: '面板', shortcut: 'Ctrl+`', action: {kind: 'panel', panel: 'terminal'}},
    {id: 'action:appearance', title: '外观设置', subtitle: '主题、强调色、字体与密度', keywords: 'theme appearance color font density 外观 主题 深色 浅色', badge: '操作', action: {kind: 'click', selector: '#workspace-appearance-open'}},
    {id: 'page:assistant', title: '主对话', subtitle: '回到当前项目 ApiX 主对话', keywords: 'assistant chat 主对话 对话', badge: '页面', action: {kind: 'page', page: 'assistant'}},
    {id: 'page:workspace', title: '外部直聊', subtitle: '直接与本机 CLI / 外部 Agent 对话', keywords: 'workspace external cli codex claude 外部直聊 直聊', badge: '页面', action: {kind: 'page', page: 'workspace'}},
    {id: 'page:coordinator', title: '协作进度', subtitle: '查看多 Agent 计划与协作讨论', keywords: 'coordinator plan goal 协作 计划 进度', badge: '页面', action: {kind: 'page', page: 'coordinator'}},
    {id: 'page:flow-builder', title: '工作流编排', subtitle: '生成、校验并启动多 Agent 工作流计划', keywords: 'flow builder workflow dag graph 工作流 编排 计划', badge: '页面', action: {kind: 'page', page: 'flow-builder'}},
    {id: 'page:overview', title: '管理总览', subtitle: '项目健康与运行状态总览', keywords: 'overview summary 管理总览 总览', badge: '页面', action: {kind: 'page', page: 'overview'}},
    {id: 'page:missions', title: '运行记录', subtitle: '查看任务、Run 与验收记录', keywords: 'missions runs history 运行记录 历史 任务', badge: '页面', action: {kind: 'page', page: 'missions'}},
    {id: 'page:projects', title: '项目管理', subtitle: '管理已绑定项目目录', keywords: 'projects manage 项目管理 项目', badge: '页面', action: {kind: 'page', page: 'projects'}},
    {id: 'page:memory', title: '项目记忆', subtitle: '维护项目档案与确认的记忆', keywords: 'memory profile 项目记忆 记忆', badge: '页面', action: {kind: 'page', page: 'memory'}},
    {id: 'page:knowledge', title: '知识库与工具安全', subtitle: '查看工具知识与安全策略', keywords: 'knowledge security policy 知识库 安全 工具', badge: '页面', action: {kind: 'page', page: 'knowledge'}},
    {id: 'page:resources', title: 'Skills 与 MCP', subtitle: '管理技能与 MCP 服务连接', keywords: 'skills mcp resources 技能 扩展 能力', badge: '页面', action: {kind: 'page', page: 'resources'}},
    {id: 'page:settings', title: '应用与协作设置', subtitle: '模型通道、权限与默认设置', keywords: 'settings config provider model 设置 供应商 模型', badge: '页面', action: {kind: 'page', page: 'settings'}},
  ];
  return entries.map(entry => ({type: 'action' as const, ...entry}));
}

export function buildProjectItems(projects: PaletteProjectInput[], currentProjectId: string): PaletteItem[] {
  return projects.map(project => ({
    type: 'project' as const,
    id: `project:${project.id}`,
    title: project.name,
    subtitle: project.path ?? '',
    keywords: `${project.name} ${project.path ?? ''} project 项目 切换`,
    badge: project.id === currentProjectId ? '当前项目' : '切换项目',
    active: project.id === currentProjectId,
    projectId: project.id,
  }));
}

export function buildSessionItems(
  sessions: PaletteSessionInput[],
  statusLabel: (status: string) => string,
): PaletteItem[] {
  return sessions.map(session => ({
    type: 'session' as const,
    id: `session:${session.kind}:${session.project_id}:${session.id}`,
    title: session.title,
    subtitle: `${session.project} · ${session.agent}`,
    keywords: `${session.project} ${session.agent} ${session.title} ${statusLabel(session.status)} 会话 对话`,
    badge: statusLabel(session.status),
    status: session.status,
    session,
  }));
}

function scoreItem(item: PaletteItem, words: string[], rawQuery: string): number {
  const title = item.title.toLowerCase();
  const hay = `${item.title} ${item.subtitle} ${item.keywords}`.toLowerCase();
  if (!words.every(word => hay.includes(word))) return -1;
  if (!rawQuery) return 0;
  if (title === rawQuery) return 100;
  if (title.startsWith(rawQuery)) return 80;
  if (title.includes(rawQuery)) return 60;
  if (item.subtitle.toLowerCase().includes(rawQuery)) return 40;
  return 20;
}

// 只补充导航候选，不把输入拼成选择器或命令。
const navigationIntents: [RegExp, string][] = [
  [/新建自主团队任务|自动分工|帮我做完这个功能/, 'team:create'],
  [/多人审查|交叉审查|交叉检查|互相审查|换人接着做|接力|异常自动恢复/, 'team:progress'],
  [/自主开发|团队干活/, 'team:open'],
  [/验收|检查交付|交付成果|交付结果/, 'action:review'],
  [/(?:开|新建|创建|开始|发起|安排).{0,5}任务|布置工作/, 'action:start'],
  [/协作进度|多人协作/, 'page:coordinator'],
  [/进度|做到哪|做完了?吗|卡在哪|任务状态|跑到哪|进行中/, 'view:B'],
  [/改了什么|改了哪些|代码变更|代码差异|审查代码|代码改动/, 'view:C'],
  [/待审批|需要我|等我处理|待办|谁在等/, 'action:task-center'],
  [/花了多少|消耗|费用|用量|用了多少/, 'action:activity'],
  [/换模型|切换模型|配置模型|供应商|权限设置|改权限/, 'page:settings'],
  [/换主题|深色模式|夜间模式|调字号|换皮肤/, 'action:appearance'],
  [/绑定项目|添加项目|打开文件夹|导入项目/, 'action:add-project'],
  [/切换项目|换个项目|管理项目/, 'page:projects'],
  [/运行历史|以前的任务|历史任务|执行记录/, 'page:missions'],
  [/工作流|编排流程/, 'page:flow-builder'],
  [/多方案|比较方案|对比方案/, 'action:arena'],
];

export function filterPaletteItems(
  items: PaletteItem[],
  options: {query: string; scope: PaletteScope; status?: string},
): PaletteItem[] {
  const rawQuery = options.query.trim().toLowerCase();
  const words = rawQuery ? rawQuery.split(/\s+/).filter(Boolean) : [];
  const phrase = words.join('');
  const intent = navigationIntents.find(([pattern]) => pattern.test(phrase))?.[1];
  const status = options.status ?? '';
  const typeForScope: Record<Exclude<PaletteScope, 'all'>, PaletteItem['type']> = {
    projects: 'project',
    sessions: 'session',
    actions: 'action',
  };

  const scored: {item: PaletteItem; score: number; index: number}[] = [];
  for (let index = 0; index < items.length; index++) {
    const item = items[index]!;
    if (options.scope !== 'all' && item.type !== typeForScope[options.scope]) continue;
    if (status) {
      if (item.type !== 'session' || item.status !== status) continue;
    }
    const score = Math.max(scoreItem(item, words, rawQuery), item.id === intent ? 90 : -1);
    if (score < 0) continue;
    scored.push({item, score, index});
  }

  if (rawQuery) {
    scored.sort((a, b) => b.score - a.score || a.index - b.index);
  }
  return scored.map(entry => entry.item);
}

export function groupPaletteItems(items: PaletteItem[]): {type: PaletteItem['type']; label: string; items: {item: PaletteItem; flatIndex: number}[]}[] {
  const groups: {type: PaletteItem['type']; label: string; items: {item: PaletteItem; flatIndex: number}[]}[] = [];
  const buckets = new Map<PaletteItem['type'], {item: PaletteItem; flatIndex: number}[]>();
  for (let i = 0; i < items.length; i++) {
    const item = items[i]!;
    const bucket = buckets.get(item.type) ?? [];
    bucket.push({item, flatIndex: i});
    buckets.set(item.type, bucket);
  }
  for (const type of PALETTE_GROUP_ORDER) {
    const list = buckets.get(type);
    if (list?.length) groups.push({type, label: GROUP_LABELS[type], items: list});
  }
  return groups;
}

export function paletteEmptyMessage(scope: PaletteScope, query: string, status: string): string {
  const suffix = query.trim() || status ? '，可尝试清空关键词或筛选条件' : '';
  if (scope === 'projects') return `没有匹配的项目${suffix}`;
  if (scope === 'sessions') return `没有匹配的会话${suffix}`;
  if (scope === 'actions') return `没有匹配的视图或操作${suffix}`;
  return `没有匹配的项目、会话或操作${suffix}`;
}

export function truncateMiddlePath(path: string, maxChars = 48): string {
  if (!path || path.length <= maxChars) return path;
  const head = Math.max(8, Math.floor((maxChars - 1) * 0.42));
  const tail = Math.max(10, maxChars - 1 - head);
  return `${path.slice(0, head)}…${path.slice(-tail)}`;
}

export function isElementFocusable(el: Element | null | undefined): el is HTMLElement {
  if (!(el instanceof HTMLElement)) return false;
  if (!el.isConnected) return false;
  if (el.hasAttribute('disabled') || el.closest('[inert], [hidden]')) return false;
  if (typeof el.checkVisibility === 'function') {
    return el.checkVisibility({visibilityProperty: true, opacityProperty: true});
  }
  return el.getClientRects().length > 0;
}

export function resolveRestoreFocus(
  previous: Element | null | undefined,
  fallbacks: (Element | null | undefined)[],
): HTMLElement | null {
  if (isElementFocusable(previous)) return previous;
  for (const candidate of fallbacks) {
    if (isElementFocusable(candidate)) return candidate;
  }
  return null;
}
