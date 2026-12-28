import { saveExecutorPolicy, saveAgentProvider, previewAgentProvider, discoverAgentProvider, bindAgentProvider, removeAgentProvider, adoptAgentProvider, importEnvProviders, inspectEmployeeRuntime, saveAcpProvider, deleteAcpProvider, saveMcpServer, discoverMcpTools, scanRuntimes, saveProjectProfile, saveWorkflowPack, changePermission, saveManagerSettings, testManagerConnection, registerRuntimeAdapter, saveExecutionSettings, changeRuntimePause, schedulingAccount, resumeSchedulingAccount, saveEmployeeCapability, saveSchedulingPolicy, settleSchedulingCost, saveWorkflow, saveAutonomySettings } from '../../control-plane.mjs';
import { readLocalModels } from '../../dist/src/models/local-models.js';
import { post, configLimit } from './route-definition.mjs';
import { readExternalUsage } from '../../dist/src/agents/external-usage.js';
import { ToolError } from '../../dist/src/assistant/tool-governance.js';

export const runtimeRoutes = [
  post(/^\/api\/projects\/([^/]+)\/executors$/,({m,body})=>saveExecutorPolicy(m[1],body),configLimit,{strictOwner:true}),
  // ===== 运行时、供应商与配置（配置类限额 64KB）=====
  // 仅允许所有者主动查询本机汇总。日志位置由服务端固定，客户端不可指定。
  post(/^\/api\/external-agents\/usage$/, ({ body }) => {
    if (![1, 7, 30].includes(body?.days) || typeof body.refresh !== 'boolean' ||
        Object.keys(body).some(key => key !== 'days' && key !== 'refresh')) {
      throw new ToolError('INVALID_ARGUMENTS', '请选择今日、近 7 日或近 30 日，并指定是否刷新。', 'correct_input');
    }
    return readExternalUsage(body.days, body.refresh);
  }, [1024, true], {strictOwner:true}),
  // 运行时扫描与适配器注册
  post(/^\/api\/runtimes\/scan$/,()=>scanRuntimes()),
  post(/^\/api\/adapters$/,({body})=>registerRuntimeAdapter(body)),
  // ACP 代理登记：command/args/env 绑定到员工，env 拒绝携带凭据
  post(/^\/api\/employees\/([^/]+)\/acp-provider$/,({m,body})=>saveAcpProvider(m[1],body),configLimit),
  post(/^\/api\/employees\/([^/]+)\/acp-provider\/remove$/,({m})=>deleteAcpProvider(m[1])),
  // 员工运行时信息检测
  post(/^\/api\/employees\/([^/]+)\/runtime-info$/,async({m})=>inspectEmployeeRuntime(m[1])),
  // MCP 服务器保存与工具发现
  post(/^\/api\/projects\/([^/]+)\/mcp$/,async({m,body})=>saveMcpServer(m[1],body),configLimit),
  post(/^\/api\/projects\/([^/]+)\/mcp\/discover$/,async({m})=>discoverMcpTools(m[1])),
  // 权限变更与管理者设置
  post(/^\/api\/permissions$/,({body})=>changePermission(body.projectId,body),configLimit),
  post(/^\/api\/manager\/settings$/,({body})=>saveManagerSettings(body),configLimit),
  // Agent 供应商管理：保存/绑定/接管/删除
  post(/^\/api\/agent-providers$/,({body})=>saveAgentProvider(body),configLimit),
  post(/^\/api\/agent-providers\/preview$/,({body})=>previewAgentProvider(body),configLimit,{strictOwner:true}),
  // 读取供应商模型目录并自动保存（新连接或刷新已保存连接）
  post(/^\/api\/agent-providers\/discover$/,async({body})=>discoverAgentProvider(body),configLimit),
  post(/^\/api\/agent-providers\/bind$/,({body})=>bindAgentProvider(body),configLimit),
  post(/^\/api\/agent-providers\/adopt$/,({body})=>adoptAgentProvider(body),configLimit),
  post(/^\/api\/agent-providers\/remove$/,({body})=>removeAgentProvider(body),configLimit),
  // 从 .env 导入：只接受预设 ID，密钥由服务端读取后直接保存
  post(/^\/api\/agent-providers\/env$/,({body})=>importEnvProviders(body),configLimit),
  // 管理者连接测试与本地模型扫描
  post(/^\/api\/manager\/test$/,async({body})=>testManagerConnection(body),configLimit),
  post(/^\/api\/manager\/models$/,async({body})=>readLocalModels(body),configLimit),
  // 项目级配置保存：工作流/自治/档案/执行设置
  post(/^\/api\/projects\/([^/]+)\/workflow$/,({m,body})=>saveWorkflow(m[1],body),configLimit),
  post(/^\/api\/projects\/([^/]+)\/autonomy$/,({m,body})=>saveAutonomySettings(m[1],body),configLimit),
  post(/^\/api\/projects\/([^/]+)\/profile$/,({m,body})=>saveProjectProfile(m[1],body),configLimit),
  post(/^\/api\/projects\/([^/]+)\/execution$/,({m,body})=>saveExecutionSettings(m[1],body),configLimit),
  // 运行时暂停/恢复
  post(/^\/api\/projects\/([^/]+)\/execution\/runtime$/,({m,body})=>changeRuntimePause(m[1],body)),
  // 排程账户与能力管理
  post(/^\/api\/scheduling\/accounts$/,({body})=>schedulingAccount(body),configLimit),
  post(/^\/api\/scheduling\/accounts\/resume$/,({body})=>resumeSchedulingAccount(body)),
  post(/^\/api\/employees\/([^/]+)\/capabilities$/,({m,body})=>saveEmployeeCapability(m[1],body),configLimit),
  post(/^\/api\/projects\/([^/]+)\/scheduling$/,({m,body})=>saveSchedulingPolicy(m[1],body),configLimit),
  post(/^\/api\/projects\/([^/]+)\/scheduling\/settle$/,({m,body})=>settleSchedulingCost(m[1],body)),
  // 工作流包保存
  post(/^\/api\/packs$/,({body})=>saveWorkflowPack(body),configLimit),
];
