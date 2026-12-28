import { projectActivity, projectMemoryState, assistantContext, assistantContextCandidates, projectContextCandidates, listProjectContextRules, projectFileTree, projectFileContent, assistantProjectDiagnosis, conversationModel, listAgentProviders, envProviderCandidates, mcpServers, assistantOutput, assistantLogOutput, assistantDelivery, assistantDeliveryFile, chatHistory, taskDetails, searchMemories, workflowPack, listMailboxes, receiveMessages, messageDetails, messageThread, listCoordinationSessions, coordinationSessionDetails, coordinationCollaborationActivity, coordinationTimeline, permissionPolicy, managerSettings, searchCoordinationMemory, workflowSettings, readiness, inspectTaskDelivery, autonomySettings, assistantSession, assistantSessions, desktopWorkerRequests, assistantEvents, assistantChanges, listAssistantCheckpoints, diffAssistantCheckpoints } from '../../control-plane.mjs';
import { browseFolders } from '../projects/project-folders.mjs';
import { readAppVersionInfo, checkForAppUpdates } from './app-updates.mjs';
import { BUILTIN_PROVIDERS } from '../../dist/src/models/model-providers.js';
import { get, requiredProject } from './route-definition.mjs';

export const settingsQueryRoutes = [
  // 应用版本信息与用户主动检查更新（不自动请求、不静默下载执行）
  get(/^\/api\/app-version$/,()=>readAppVersionInfo()),
  get(/^\/api\/app-updates$/,({query})=>checkForAppUpdates({channel:query.get('channel')==='beta'?'beta':'stable',authMode:query.get('auth')==='gh'?'gh':'anonymous'})),
  // 管理者设置与 Agent 供应商
  get(/^\/api\/manager\/settings$/,()=>managerSettings()),
  get(/^\/api\/agent-providers$/,()=>listAgentProviders()),
  // 环境变量里能导入的供应商（只含变量名，密钥不出服务端）
  get(/^\/api\/agent-providers\/env$/,()=>({providers:envProviderCandidates()})),
  // 聊天历史（支持 view 参数切换活跃/归档视图）
  get(/^\/api\/chat-history$/,({query})=>chatHistory(requiredProject(query),query.get('view')??'active')),
];

export const projectQueryRoutes = [
  get(/^\/api\/activity-insights$/,({query})=>projectActivity(query.get('projectId')?.trim()||requiredProject(query),query)),
  // 项目目录浏览
  get(/^\/api\/project-folders$/,({query})=>browseFolders(query.get('path'))),
  // 项目内只读文件树与文件内容预览
  get(/^\/api\/projects\/([^/]+)\/files\/tree$/,({m,query})=>projectFileTree(m[1],query.get('path')??'',query.get('showHidden')==='1')),
  get(/^\/api\/projects\/([^/]+)\/files\/content$/,({m,query})=>projectFileContent(m[1],query.get('path')??'')),
  // 项目级 MCP 服务器列表
  get(/^\/api\/projects\/([^/]+)\/mcp$/,({m})=>mcpServers(m[1])),
  // 助手会话事件历史（支持 before 游标分页）
  get(/^\/api\/assistant\/sessions\/([^/]+)\/events$/,({m,query})=>assistantEvents(m[1],query.get('before')??undefined)),
  // 助手会话的输出内容（支持 offset 分页，默认限制 6000 字符）
  get(/^\/api\/assistant\/sessions\/([^/]+)\/outputs\/([^/]+)$/,({m,query})=>assistantOutput(m[1],{id:m[2],offset:query.has('offset')?Number(query.get('offset')):0,limit:6000})),
  // 助手会话的日志输出（支持 channel/mode/offset 参数）
  get(/^\/api\/assistant\/sessions\/([^/]+)\/logs\/([^/]+)$/,({m,query})=>assistantLogOutput(m[1],{operationId:m[2],channel:query.get('channel')??'stdout',mode:query.get('mode')??'head',offset:Number(query.get('offset')??0),limit:6000})),
  // 助手交付物详情与文件列表
  get(/^\/api\/assistant\/sessions\/([^/]+)\/deliveries\/([^/]+)$/,({m})=>assistantDelivery(m[1],m[2])),
  get(/^\/api\/assistant\/sessions\/([^/]+)\/deliveries\/([^/]+)\/files$/,({m,query})=>assistantDeliveryFile(m[1],m[2],{version:Number(query.get('version')),path:query.get('path'),side:query.get('side'),offset:Number(query.get('offset')??0)})),
  // 对话模型配置查询（assistant 或 coordination 类型）
  get(/^\/api\/conversation-models\/(assistant|coordination)\/([^/]+)$/,({m})=>conversationModel(m[1],m[2])),
  // 项目诊断信息
  get(/^\/api\/assistant\/sessions\/([^/]+)\/project-diagnosis$/,({m})=>assistantProjectDiagnosis(m[1])),
  // 会话级撤销预览（本会话文件工具的改动能否还原）
  get(/^\/api\/assistant\/sessions\/([^/]+)\/changes$/,({m})=>assistantChanges(m[1])),
  // 主对话逐轮检查点时间线与任意两点差异
  get(/^\/api\/assistant\/sessions\/([^/]+)\/checkpoints\/diff$/,({m,query})=>diffAssistantCheckpoints(m[1],{from:query.get('from')??'',to:query.get('to')??'workspace',file:query.get('file')??undefined,projectId:query.get('projectId')??undefined})),
  get(/^\/api\/assistant\/sessions\/([^/]+)\/checkpoints$/,({m,query})=>listAssistantCheckpoints(m[1],query.get('projectId')??undefined)),
  // 助手会话列表与会话详情
  get(/^\/api\/assistant\/sessions$/,({query})=>assistantSessions(query.get('projectId')??'',query.get('view')==='attention',query.get('botId')??undefined)),
  get(/^\/api\/assistant\/worker-notifications$/,()=>desktopWorkerRequests()),
  get(/^\/api\/assistant\/sessions\/([^/]+)$/,({m})=>assistantSession(m[1])),
  // 就绪检查（员工/项目是否准备好执行任务）
  get(/^\/api\/readiness$/,async({query})=>readiness(query.get('projectId')??'',query.get('passive')==='1')),
  // 项目级工作流与自治设置
  get(/^\/api\/projects\/([^/]+)\/workflow$/,({m})=>workflowSettings(m[1])),
  get(/^\/api\/projects\/([^/]+)\/autonomy$/,({m})=>autonomySettings(m[1])),
  // 内置模型供应商列表
  get(/^\/api\/manager\/providers$/,()=>({providers:BUILTIN_PROVIDERS})),
  // 权限策略查询
  get(/^\/api\/permissions$/,({query})=>permissionPolicy(query.get('projectId'),query.get('subject')??'apix')),
  // 项目记忆状态与助手上下文
  get(/^\/api\/projects\/([^/]+)\/memory-state$/,({m})=>projectMemoryState(m[1])),
  get(/^\/api\/projects\/([^/]+)\/context\/candidates$/,({m,query})=>projectContextCandidates(m[1],query.get('kind')??'file',query.get('q')??'')),
  get(/^\/api\/projects\/([^/]+)\/context-rules$/,({m})=>listProjectContextRules(m[1])),
  get(/^\/api\/assistant\/sessions\/([^/]+)\/context$/,({m})=>assistantContext(m[1])),
  get(/^\/api\/assistant\/sessions\/([^/]+)\/context\/control$/,({m})=>assistantContext(m[1])),
  get(/^\/api\/assistant\/sessions\/([^/]+)\/context\/candidates$/,({m,query})=>assistantContextCandidates(m[1],query.get('kind')??'file',query.get('q')??'')),
  // 协调会话相关查询
  get(/^\/api\/coordination\/memory$/,({query})=>searchCoordinationMemory(query.get('projectId'),query.get('q')??'')),
  get(/^\/api\/coordination\/sessions$/,({query})=>listCoordinationSessions(query.get('projectId'),query.get('summary')==='1')),
  get(/^\/api\/coordination\/sessions\/([^/]+)\/timeline$/,({m,query})=>coordinationTimeline(m[1],query.has('at')?Number(query.get('at')):undefined)),
  get(/^\/api\/coordination\/sessions\/([^/]+)\/activity$/,({m})=>coordinationCollaborationActivity(m[1])),
  get(/^\/api\/coordination\/sessions\/([^/]+)$/,({m})=>coordinationSessionDetails(m[1])),
  // 记忆搜索
  get(/^\/api\/memories\/search$/,({query})=>searchMemories(query.get('projectId'),query.get('q'))),
  // Mailbox 与消息查询
  get(/^\/api\/mailboxes$/,({query})=>listMailboxes(requiredProject(query))),
  get(/^\/api\/messages$/,({query})=>receiveMessages({projectId:query.get('projectId'),agentId:query.get('agentId'),limit:query.get('limit')})),
  get(/^\/api\/messages\/thread$/,({query})=>messageThread(query.get('projectId'),query.get('correlationId'),query.get('agentId'))),
  get(/^\/api\/messages\/([^/]+)$/,({m,query})=>messageDetails(m[1],query.get('agentId'))),
  // 任务详情与交付检查
  get(/^\/api\/tasks\/([^/]+)\/details$/,({m})=>taskDetails(m[1])),
  get(/^\/api\/tasks\/([^/]+)\/delivery$/,async({m})=>inspectTaskDelivery(m[1])),
];

export const packQueryRoutes = [
  // 工作流包查询
  get(/^\/api\/packs\/([^/]+)$/,({m})=>workflowPack(m[1])),
];
