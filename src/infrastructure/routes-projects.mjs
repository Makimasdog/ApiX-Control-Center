import { projectWorktrees, projectGit, projectGitSync, projectGitHub, sshWorkspace, projectFileSave, projectFileCreate, projectFileRename, projectFileMove, projectFileSearch, projectFileReplace, projectFileGitMarkers, projectFileGitHistory, projectFileReaderContent, teamRoles, saveTeamRole, registerEmployee, updateEmployee, deleteEmployee, createProject, updateProject, createConversation, renameConversation, createMemory, updateMemory, deleteMemory, createDepartment, updateDepartment, addRepository, prepareIntegration, applyIntegration } from '../../control-plane.mjs';
import { get, post, configLimit, messageLimit } from './route-definition.mjs';

const editorSaveLimit = [2 * 1024 * 1024, true];

function sendReaderBytes(res, result) {
  const name = encodeURIComponent(result.name).replace(/[!'()*]/g, c => '%' + c.charCodeAt(0).toString(16));
  res.writeHead(200, {
    'Content-Type': result.mime,
    'Content-Length': result.bytes.byteLength,
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Cross-Origin-Resource-Policy': 'same-origin',
    'Content-Security-Policy': "default-src 'none'; sandbox",
    'Content-Disposition': `inline; filename*=UTF-8''${name}`,
    'X-ApiX-Source': result.source === 'index' ? 'index' : 'worktree',
    'X-ApiX-Sha256': result.sha256,
  });
  res.end(result.bytes);
}

export const projectsRoutes = [
  // 本地轻量阅读器原始内容（严格所有者校验，staged 读索引而非工作区）
  get(/^\/api\/projects\/([^/]+)\/files\/reader-content$/, ({m, query, res}) => {
    sendReaderBytes(res, projectFileReaderContent(m[1], query.get('path') ?? ''));
  }, { strictOwner: true, raw: true }),
  get(/^\/api\/projects\/([^/]+)\/git\/file-content$/, async ({m, query, res}) => {
    sendReaderBytes(res, await projectGit.getReaderContent(m[1], {
      path: query.get('path') ?? '',
      scope: query.get('scope') ?? 'unstaged',
    }));
  }, { strictOwner: true, raw: true }),
  post(/^\/api\/projects\/([^/]+)\/files\/save$/,({m,body})=>projectFileSave(m[1],body),editorSaveLimit,{strictOwner:true}),
  post(/^\/api\/projects\/([^/]+)\/files\/create$/,({m,body})=>projectFileCreate(m[1],body),editorSaveLimit,{strictOwner:true}),
  post(/^\/api\/projects\/([^/]+)\/files\/rename$/,({m,body})=>projectFileRename(m[1],body),configLimit,{strictOwner:true}),
  post(/^\/api\/projects\/([^/]+)\/files\/move$/,({m,body})=>projectFileMove(m[1],body),configLimit,{strictOwner:true}),
  post(/^\/api\/projects\/([^/]+)\/files\/search$/,({m,body})=>projectFileSearch(m[1],body),configLimit,{strictOwner:true}),
  post(/^\/api\/projects\/([^/]+)\/files\/replace$/,({m,body})=>projectFileReplace(m[1],body),configLimit,{strictOwner:true}),
  get(/^\/api\/projects\/([^/]+)\/files\/git-markers$/,({m,query})=>projectFileGitMarkers(m[1],query.get('path')??''),{strictOwner:true}),
  get(/^\/api\/projects\/([^/]+)\/files\/git-history$/,({m,query})=>projectFileGitHistory(m[1],{path:query.get('path')??'',startLine:query.get('startLine'),endLine:query.get('endLine'),limit:query.get('limit')}),{strictOwner:true}),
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
  // GitHub 协作（基于预认证 gh CLI，全部要求 strictOwner）
  get(/^\/api\/projects\/([^/]+)\/github\/status$/,({m})=>projectGitHub.getStatus(m[1]),{strictOwner:true}),
  get(/^\/api\/projects\/([^/]+)\/github\/issues$/,({m,query})=>projectGitHub.listIssues(m[1],{state:query.get('state')??'open',limit:query.get('limit')??30}),{strictOwner:true}),
  get(/^\/api\/projects\/([^/]+)\/github\/issues\/(\d+)$/,({m})=>projectGitHub.getIssue(m[1],Number(m[2])),{strictOwner:true}),
  post(/^\/api\/projects\/([^/]+)\/github\/issues\/preview$/,({m,body})=>projectGitHub.previewIssue(m[1],body),undefined,{strictOwner:true}),
  post(/^\/api\/projects\/([^/]+)\/github\/issues$/,({m,body})=>projectGitHub.createIssue(m[1],body),undefined,{strictOwner:true}),
  post(/^\/api\/projects\/([^/]+)\/github\/issues\/(\d+)\/branch$/,({m,body})=>projectGitHub.createIssueBranch(m[1],Number(m[2]),body),undefined,{strictOwner:true}),
  post(/^\/api\/projects\/([^/]+)\/github\/issues\/(\d+)\/agent-brief$/,({m,body})=>projectGitHub.createIssueAgentBrief(m[1],Number(m[2]),body),undefined,{strictOwner:true}),
  get(/^\/api\/projects\/([^/]+)\/github\/prs$/,({m,query})=>projectGitHub.listPrs(m[1],{state:query.get('state')??'open',limit:query.get('limit')??30}),{strictOwner:true}),
  get(/^\/api\/projects\/([^/]+)\/github\/prs\/(\d+)$/,({m})=>projectGitHub.getPrDetail(m[1],Number(m[2])),{strictOwner:true}),
  get(/^\/api\/projects\/([^/]+)\/github\/prs\/(\d+)\/diff$/,({m})=>projectGitHub.getPrDiff(m[1],Number(m[2])),{strictOwner:true}),
  get(/^\/api\/projects\/([^/]+)\/github\/prs\/(\d+)\/checks$/,({m})=>projectGitHub.getPrChecks(m[1],Number(m[2])),{strictOwner:true}),
  get(/^\/api\/projects\/([^/]+)\/github\/runs\/(\d+)\/failed-log$/,({m})=>projectGitHub.getFailedRunLog(m[1],Number(m[2])),{strictOwner:true}),
  post(/^\/api\/projects\/([^/]+)\/github\/prs\/preview$/,({m,body})=>projectGitHub.previewPr(m[1],body),undefined,{strictOwner:true}),
  post(/^\/api\/projects\/([^/]+)\/github\/prs$/,({m,body})=>projectGitHub.createPr(m[1],body),undefined,{strictOwner:true}),
  post(/^\/api\/projects\/([^/]+)\/github\/prs\/(\d+)\/review-brief$/,({m,body})=>projectGitHub.createPrReviewBrief(m[1],Number(m[2]),body),undefined,{strictOwner:true}),
  post(/^\/api\/projects\/([^/]+)\/github\/prs\/(\d+)\/review-fix-brief$/,({m,body})=>projectGitHub.createReviewFixBrief(m[1],Number(m[2]),body),undefined,{strictOwner:true}),
  // SSH 远程项目工作区（全部要求 strictOwner + 项目 full_access）
  get(/^\/api\/projects\/([^/]+)\/ssh\/hosts$/,({m})=>sshWorkspace.listHosts(m[1]),{strictOwner:true}),
  post(/^\/api\/projects\/([^/]+)\/ssh\/connect$/,({m,body})=>sshWorkspace.connect(m[1],body),undefined,{strictOwner:true}),
  get(/^\/api\/projects\/([^/]+)\/ssh\/sessions\/([^/]+)\/status$/,({m})=>sshWorkspace.getStatus(m[1],m[2]),{strictOwner:true}),
  post(/^\/api\/projects\/([^/]+)\/ssh\/sessions\/([^/]+)\/disconnect$/,({m})=>sshWorkspace.disconnect(m[1],m[2]),undefined,{strictOwner:true}),
  post(/^\/api\/projects\/([^/]+)\/ssh\/sessions\/([^/]+)\/simulate-disconnect$/,({m})=>sshWorkspace.simulateDisconnect(m[1],m[2]),undefined,{strictOwner:true}),
  post(/^\/api\/projects\/([^/]+)\/ssh\/sessions\/([^/]+)\/reconnect$/,({m,body})=>sshWorkspace.reconnect(m[1],m[2],body),undefined,{strictOwner:true}),
  get(/^\/api\/projects\/([^/]+)\/ssh\/sessions\/([^/]+)\/files\/tree$/,({m,query})=>sshWorkspace.listFiles(m[1],m[2],query.get('path')??'',query.get('showHidden')==='1'),{strictOwner:true}),
  get(/^\/api\/projects\/([^/]+)\/ssh\/sessions\/([^/]+)\/files\/content$/,({m,query})=>sshWorkspace.readFile(m[1],m[2],query.get('path')??''),{strictOwner:true}),
  post(/^\/api\/projects\/([^/]+)\/ssh\/sessions\/([^/]+)\/files\/save$/,({m,body})=>sshWorkspace.saveFile(m[1],m[2],body),messageLimit,{strictOwner:true}),
  get(/^\/api\/projects\/([^/]+)\/ssh\/sessions\/([^/]+)\/git\/status$/,({m})=>sshWorkspace.gitStatus(m[1],m[2]),{strictOwner:true}),
  get(/^\/api\/projects\/([^/]+)\/ssh\/sessions\/([^/]+)\/git\/diff$/,({m,query})=>sshWorkspace.gitDiff(m[1],m[2],query.get('path')??'',query.get('scope')??'unstaged'),{strictOwner:true}),
  get(/^\/api\/projects\/([^/]+)\/ssh\/sessions\/([^/]+)\/git\/log$/,({m,query})=>sshWorkspace.gitLog(m[1],m[2],Number(query.get('limit')??20)),{strictOwner:true}),
  post(/^\/api\/projects\/([^/]+)\/ssh\/sessions\/([^/]+)\/git\/action$/,({m,body})=>sshWorkspace.gitAction(m[1],m[2],body),undefined,{strictOwner:true}),
  post(/^\/api\/projects\/([^/]+)\/ssh\/sessions\/([^/]+)\/terminal$/,({m,body})=>sshWorkspace.execTerminal(m[1],m[2],body),undefined,{strictOwner:true}),
  get(/^\/api\/projects\/([^/]+)\/ssh\/sessions\/([^/]+)\/telemetry$/,({m})=>sshWorkspace.getTelemetry(m[1],m[2]),{strictOwner:true}),
  get(/^\/api\/projects\/([^/]+)\/ssh\/sessions\/([^/]+)\/tasks$/,({m,query})=>query.get('refresh')==='1'?sshWorkspace.refreshTasks(m[1],m[2]):sshWorkspace.listTasks(m[1],m[2]),{strictOwner:true}),
  post(/^\/api\/projects\/([^/]+)\/ssh\/sessions\/([^/]+)\/tasks\/refresh$/,({m,body})=>sshWorkspace.refreshTasks(m[1],m[2],body),undefined,{strictOwner:true}),
  post(/^\/api\/projects\/([^/]+)\/ssh\/sessions\/([^/]+)\/tasks\/start$/,({m,body})=>sshWorkspace.startTask(m[1],m[2],body),undefined,{strictOwner:true}),
  post(/^\/api\/projects\/([^/]+)\/ssh\/sessions\/([^/]+)\/tasks\/stop$/,({m,body})=>sshWorkspace.stopTask(m[1],m[2],body),undefined,{strictOwner:true}),
  get(/^\/api\/projects\/([^/]+)\/ssh\/sessions\/([^/]+)\/agent\/clis$/,({m})=>sshWorkspace.listAgentClis(m[1],m[2]),{strictOwner:true}),
  post(/^\/api\/projects\/([^/]+)\/ssh\/sessions\/([^/]+)\/agent\/inspect$/,({m,body})=>sshWorkspace.runRemoteInspect(m[1],m[2],body),undefined,{strictOwner:true}),
  post(/^\/api\/projects\/([^/]+)\/ssh\/sessions\/([^/]+)\/agent\/run$/,({m,body})=>sshWorkspace.startRemoteAgent(m[1],m[2],body),undefined,{strictOwner:true}),
  post(/^\/api\/projects\/([^/]+)\/ssh\/sessions\/([^/]+)\/agent$/,({m,body})=>sshWorkspace.runRemoteAgent(m[1],m[2],body),undefined,{strictOwner:true}),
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
