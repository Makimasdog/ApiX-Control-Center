import { acpSessionCandidates, acpEmployeeOptions, createAcpSessionTask, resolveApproval, stopRun, acceptTask, freezeHistoricalDelivery, createAgentSessionTurn, recoverTask, taskRecoveryState, taskRecoveryAction } from '../../control-plane.mjs';
import { get, post, messageLimit, configLimit } from './route-definition.mjs';

export const executionRoutes = [
  // ===== 执行控制 =====
  // 审批决议（批准/拒绝）
  post(/^\/api\/approvals\/([^/]+)$/,async ({m,body})=>({runId:(await resolveApproval(m[1],body.approved===true))})),
  // 停止运行中的推理
  post(/^\/api\/runs\/([^/]+)\/stop$/,({m})=>{stopRun(m[1]);return {requested:true};}),
  // 任务验收（接受/拒绝）与交付冻结
  post(/^\/api\/tasks\/([^/]+)\/review$/,async ({m,body})=>{(await acceptTask(m[1],body.accepted===true,body.fingerprint));return {reviewed:true};}),
  post(/^\/api\/tasks\/([^/]+)\/delivery$/,({m,body})=>freezeHistoricalDelivery(m[1],body),configLimit),
  // 任务恢复（从失败状态重试）
  post(/^\/api\/tasks\/([^/]+)\/recovery$/,async({m,body})=>recoverTask(m[1],body)),
  get(/^\/api\/tasks\/([^/]+)\/recovery-state$/,({m})=>taskRecoveryState(m[1]),{strictOwner:true}),
  post(/^\/api\/tasks\/([^/]+)\/recovery-action$/,({m,body})=>taskRecoveryAction(m[1],body),configLimit,{strictOwner:true}),
  post(/^\/api\/agent-sessions\/turns$/,({body})=>createAgentSessionTurn(body),messageLimit),
  // ACP 续跑：默认模式的独立入口。列出项目下可续跑 ACP 员工、查询其会话，并创建绑定该会话的直属任务。
  // 不开放通用旧 /api/tasks，也不依赖本机旧 CLI；任务仍走既有审批、预算与全授权路径。
  get(/^\/api\/projects\/([^/]+)\/acp-employees$/,({m})=>acpEmployeeOptions(m[1])),
  get(/^\/api\/projects\/([^/]+)\/acp-sessions$/,async({m,query})=>acpSessionCandidates(m[1],query.get('employeeId'))),
  post(/^\/api\/projects\/([^/]+)\/acp-session-tasks$/,async({m,body})=>createAcpSessionTask({...body,projectId:m[1]}),configLimit),
];
