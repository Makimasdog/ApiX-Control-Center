import { projectWorktrees, teamRoles, saveTeamRole, registerEmployee, updateEmployee, deleteEmployee, createProject, updateProject, createConversation, renameConversation, createMemory, updateMemory, deleteMemory, createDepartment, updateDepartment, addRepository, prepareIntegration, applyIntegration } from '../../control-plane.mjs';
import { get, post } from './route-definition.mjs';

export const projectsRoutes = [
  post(/^\/api\/projects\/([^/]+)\/worktrees$/,({m,body})=>projectWorktrees(m[1],body),undefined,{strictOwner:true}),
  // ===== 基础数据增删改 =====
  // 项目 CRUD
  post(/^\/api\/projects$/,({body})=>({id:createProject(body)})),
  post(/^\/api\/projects\/([^/]+)$/,({m,body})=>{updateProject(m[1],body);return {updated:true};}),
  // 员工 CRUD
  get(/^\/api\/team-roles$/,()=>teamRoles()),
  post(/^\/api\/employees$/,({body})=>({id:body.profile ? saveTeamRole(null,body) : registerEmployee(body)})),
  post(/^\/api\/employees\/([^/]+)\/delete$/,({m})=>{deleteEmployee(m[1]);return {deleted:true};}),
  post(/^\/api\/employees\/([^/]+)$/,({m,body})=>{if(body.profile) saveTeamRole(m[1],body); else updateEmployee(m[1],body);return {updated:true};}),
  // 对话 CRUD
  post(/^\/api\/conversations$/,({body})=>({id:createConversation(body)})),
  post(/^\/api\/conversations\/([^/]+)$/,({m,body})=>{renameConversation(m[1],body);return {updated:true};}),
  // 记忆 CRUD
  post(/^\/api\/memories$/,({body})=>({id:createMemory(body)})),
  post(/^\/api\/memories\/([^/]+)\/delete$/,({m,body})=>{deleteMemory(m[1],body);return {deleted:true};}),
  post(/^\/api\/memories\/([^/]+)$/,({m,body})=>updateMemory(m[1],body)),
  // 部门管理
  post(/^\/api\/departments$/,({body})=>({id:createDepartment(body)})),
  post(/^\/api\/departments\/([^/]+)$/,({m,body})=>{updateDepartment(m[1],body);return {updated:true};}),
  // 仓库添加与集成（两阶段提交：prepare → apply）
  post(/^\/api\/repositories$/,async({body})=>({id:await addRepository(body)})),
  post(/^\/api\/integrations$/,({body})=>prepareIntegration(body)),
  post(/^\/api\/integrations\/([^/]+)\/apply$/,({m})=>applyIntegration(m[1])),
];
