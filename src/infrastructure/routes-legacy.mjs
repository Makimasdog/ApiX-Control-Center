import { createTaskFromRequest, resumeTask, createDirectorPlan, sendDirectorMessage, saveDirectorProposal, approveDirectorProposal, approveDirectorPlan, cancelPendingDirectorPlan, revisePendingPlanTask, createCollaborativePlan, createReviewMeeting, createManagerReview } from '../../control-plane.mjs';
import { post, defaultLimit, messageLimit, configLimit } from './route-definition.mjs';

export const legacyRoutes = [
  // ===== 旧接口（legacy:true）=====
  // 未设 APIX_LEGACY_API=1 时，http-handler.mjs 对这些路由返回 409 Conflict，引导用户迁移到协调会话 API
  // 任务管理旧接口
  post(/^\/api\/tasks$/,({body})=>createTaskFromRequest(body),defaultLimit,{legacy:true}),
  post(/^\/api\/tasks\/([^/]+)\/resume$/,({m,body})=>resumeTask(m[1],body),defaultLimit,{legacy:true}),
  post(/^\/api\/tasks\/([^/]+)\/revise$/,({m,body})=>revisePendingPlanTask(m[1],body),defaultLimit,{legacy:true}),
  // 总监（Director）旧接口：计划/消息/提案/审批
  post(/^\/api\/director\/plans$/,({body})=>({id:createDirectorPlan(body)}),defaultLimit,{legacy:true}),
  post(/^\/api\/director\/messages$/,async({body})=>sendDirectorMessage(body),messageLimit,{legacy:true}),
  post(/^\/api\/director\/proposals\/([^/]+)\/approve$/,({m,body})=>approveDirectorProposal(m[1],body),configLimit,{legacy:true}),
  post(/^\/api\/director\/proposals\/([^/]+)$/,({m,body})=>saveDirectorProposal(m[1],body),configLimit,{legacy:true}),
  post(/^\/api\/director\/plans\/([^/]+)\/approve$/,({m,body})=>approveDirectorPlan(m[1],body),defaultLimit,{legacy:true}),
  post(/^\/api\/director\/plans\/([^/]+)\/cancel-pending$/,({m})=>cancelPendingDirectorPlan(m[1]),defaultLimit,{legacy:true}),
  // 协作计划与评审会议旧接口
  post(/^\/api\/collaboration\/plans$/,({body})=>createCollaborativePlan(body),configLimit,{legacy:true}),
  post(/^\/api\/meetings$/,({body})=>({id:createReviewMeeting(body)}),configLimit,{legacy:true}),
  post(/^\/api\/manager-reviews$/,({body})=>createManagerReview(body),configLimit,{legacy:true}),
];
