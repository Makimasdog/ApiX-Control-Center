import { projectWorktrees, projectGit, projectGitSync, teamRoles, saveTeamRole, registerEmployee, updateEmployee, deleteEmployee, createProject, updateProject, createConversation, renameConversation, createMemory, updateMemory, deleteMemory, createDepartment, updateDepartment, addRepository, prepareIntegration, applyIntegration } from '../../control-plane.mjs';
import { get, post } from './route-definition.mjs';

export const projectsRoutes = [
  post(/^\/api\/projects\/([^/]+)\/worktrees$/,({m,body})=>projectWorktrees(m[1],body),undefined,{strictOwner:true}),
  get(/^\/api\/projects\/([^/]+)\/git\/status$/,({m})=>projectGit.getStatus(m[1]),{strictOwner:true}),
  get(/^\/api\/projects\/([^/]+)\/git\/diff$/,({m,query})=>projectGit.getDiff(m[1],{path:query.get('path')??'',scope:query.get('scope')??'unstaged'}),{strictOwner:true}),
  get(/^\/api\/projects\/([^/]+)\/git\/log$/,({m,query})=>projectGit.getLog(m[1],{limit:query.get('limit')??40}),{strictOwner:true}),
  post(/^\/api\/projects\/([^/]+)\/git\/commit-suggestion$/,({m})=>projectGit.getCommitSuggestion(m[1]),undefined,{strictOwner:true}),
  post(/^\/api\/projects\/([^/]+)\/git\/stage$/,({m,body})=>projectGit.stageFiles(m[1],body),undefined,{strictOwner:true}),
  post(/^\/api\/projects\/([^/]+)\/git\/unstage$/,({m,body})=>projectGit.unstageFiles(m[1],body),undefined,{strictOwner:true}),
  post(/^\/api\/projects\/([^/]+)\/git\/hunk$/,({m,body})=>projectGit.applyHunk(m[1],body),undefined,{strictOwner:true}),
  post(/^\/api\/projects\/([^/]+)\/git\/commit$/,({m,body})=>projectGit.commitStaged(m[1],body),undefined,{strictOwner:true}),
  post(/^\/api\/projects\/([^/]+)\/git\/branches$/,({m,body})=>projectGit.handleBranch(m[1],body),undefined,{strictOwner:true}),
  post(/^\/api\/projects\/([^/]+)\/git\/merge$/,({m,body})=>projectGit.mergeBranch(m[1],body),undefined,{strictOwner:true}),
  post(/^\/api\/projects\/([^/]+)\/git\/merge\/continue$/,({m,body})=>projectGit.completeMerge(m[1],body),undefined,{strictOwner:true}),
  get(/^\/api\/projects\/([^/]+)\/git\/conflict$/,({m,query})=>projectGit.getConflict(m[1],{path:query.get('path')??''}),{strictOwner:true}),
  post(/^\/api\/projects\/([^/]+)\/git\/conflict\/resolve$/,({m,body})=>projectGit.resolveConflict(m[1],body),undefined,{strictOwner:true}),
  get(/^\/api\/projects\/([^/]+)\/git\/stashes$/,({m})=>projectGit.listStashes(m[1]),{strictOwner:true}),
  post(/^\/api\/projects\/([^/]+)\/git\/stash\/save$/,({m,body})=>projectGit.saveStash(m[1],body),undefined,{strictOwner:true}),
  post(/^\/api\/projects\/([^/]+)\/git\/stash\/apply$/,({m,body})=>projectGit.applyStash(m[1],body),undefined,{strictOwner:true}),
  get(/^\/api\/projects\/([^/]+)\/git\/sync$/,({m})=>projectGitSync.getSyncStatus(m[1]),{strictOwner:true}),
  post(/^\/api\/projects\/([^/]+)\/git\/fetch$/,({m,body})=>projectGitSync.fetchRemote(m[1],body),undefined,{strictOwner:true}),
  post(/^\/api\/projects\/([^/]+)\/git\/pull$/,({m,body})=>projectGitSync.pullRemote(m[1],body),undefined,{strictOwner:true}),
  post(/^\/api\/projects\/([^/]+)\/git\/push$/,({m,body})=>projectGitSync.pushRemote(m[1],body),undefined,{strictOwner:true}),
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
