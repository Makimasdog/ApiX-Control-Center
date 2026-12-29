import { personalRoutes } from './routes-personal.mjs';
import { botsRoutes } from './routes-bots.mjs';
import { memoryRoutes } from './routes-memory.mjs';
import { eventsRoutes } from './routes-events.mjs';
import { settingsQueryRoutes, projectQueryRoutes, packQueryRoutes } from './routes-queries.mjs';
import { decisionRoutes } from './routes-decisions.mjs';
import { interactionRoutes } from './routes-interactions.mjs';
import { conversationsRoutes } from './routes-conversations.mjs';
import { runtimeRoutes } from './routes-runtime.mjs';
import { projectsRoutes } from './routes-projects.mjs';
import { arenaRoutes } from './routes-arena.mjs';
import { mailboxRoutes } from './routes-mailbox.mjs';
import { executionRoutes } from './routes-execution.mjs';
import { flowBuilderRoutes } from './routes-flow-builder.mjs';
import { handoffRoutes } from './routes-handoff.mjs';
import { directChatRoutes } from './routes-direct-chat.mjs';
import { legacyRoutes } from './routes-legacy.mjs';

export { requiredProject, messageLimit, configLimit, defaultLimit } from './route-definition.mjs';

// 首个方法和路径都匹配的声明生效。组内具体路径排在动态参数之前。
import {globalStop,launchPreview,teamAutonomy} from '../../control-plane.mjs';
import {needsLaunchPreview} from '../../dist/web/launch-path.js';
import {get,post,configLimit} from './route-definition.mjs';

const blockedDuringStop = [
  /^\/api\/tasks\/[^/]+\/team-(?:relay|review)\//,
  /^\/api\/(?:projects\/[^/]+\/)?team-(?:runs(?!\/[^/]+\/(?:pause|stop)$)|review|relay|recovery|plan)/,
  /^\/api\/projects\/[^/]+\/ssh\/sessions\/[^/]+\/(?:tasks\/start|agent\/run)$/,
  /^\/api\/projects\/[^/]+\/(?:flow-runs(?:\/[^/]+\/nodes\/[^/]+\/(?:gate|retry))?|arenas\/[^/]+\/test|direct-chat\/turns\/[^/]+\/permission)$/,
  /^\/api\/runs\/[^/]+\/(?:messages|interactions\/[^/]+\/answer)$/,
  /^\/api\/bots\/[^/]+\/workers$/,
  /^\/api\/coordination\/sessions\/[^/]+\/(?:confirm|resume|messages(?:\/stream)?|instructions)$/,
  /^\/api\/assistant\/sessions\/[^/]+\/(?:messages|channel-messages|resume|reply|tasks|npm-approval)$/,
];
const owner = {strictOwner:true};
export const apiRoutes = [
  get(/^\/api\/execution-control\/status$/,()=>globalStop.status(),owner),
  post(/^\/api\/execution-control\/stop$/,()=>globalStop.stop(),configLimit,owner),
  post(/^\/api\/execution-control\/resume$/,({body})=>globalStop.resume(body.revision),configLimit,owner),
  post(/^\/api\/execution-control\/preview$/,({body:{path,body}})=>{
    if(typeof path!=='string'||!needsLaunchPreview(path,body))throw new Error('不支持的启动目标');
    return launchPreview(path,body);
  },[6*1024*1024+4096,true],owner),
  ...teamAutonomy.routes,
  ...personalRoutes,
  ...botsRoutes,
  ...memoryRoutes,
  ...eventsRoutes,
  ...settingsQueryRoutes,
  ...decisionRoutes,
  ...projectQueryRoutes,
  ...interactionRoutes,
  ...packQueryRoutes,
  ...conversationsRoutes,
  ...runtimeRoutes,
  ...projectsRoutes,
  ...arenaRoutes,
  ...mailboxRoutes,
  ...executionRoutes,
  ...flowBuilderRoutes,
  ...handoffRoutes,
  ...directChatRoutes,
  ...legacyRoutes,
].map(route=>route.method!=='POST'?route:{...route,beforePost:ctx=>{
  const {req,body}=ctx;
  const path=new URL(req.url,'http://localhost').pathname;
  if (blockedDuringStop.some(pattern=>pattern.test(path))) globalStop.assertOpen();
  const legacyTask=/^\/api\/tasks\/([^/]+)\/(review|recovery|resume|recovery-action)$/.exec(path);
  if(legacyTask&&(legacyTask[2]!=='recovery-action'||['retry','relay'].includes(body.action))){
    // 看板「通过验收」的团队子任务由 acceptTask 的团队守卫给出明确原因，其余入口沿用接管拦截。
    if(!(legacyTask[2]==='review'&&body?.accepted===true))teamAutonomy.assertUnmanaged(legacyTask[1]);
  }
  const signature=req.headers['x-apix-launch'];
  const previewRequired=needsLaunchPreview(path,body);
  if(previewRequired || signature!==undefined) {
    globalStop.assertOpen();
    // 浏览器必须确认。保留现有非浏览器 API 客户端的审批协议。
    if(!previewRequired || ((path.startsWith('/api/team-runs/') || signature !== undefined || req.headers['sec-fetch-site']) && signature!==launchPreview(path,body).fingerprint)) {
      const error=new Error('启动目标或权限已变化，请重新预览并确认');
      error.statusCode=409;
      throw error;
    }
  }
}});
