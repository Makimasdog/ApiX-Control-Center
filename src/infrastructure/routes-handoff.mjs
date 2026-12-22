import { sessionHandoffs } from '../../control-plane.mjs';
import { get, post, configLimit, messageLimit } from './route-definition.mjs';

export const handoffRoutes = [
  // ===== 同会话跨 Agent 交接（全部严格校验本机所有者身份）=====
  get(/^\/api\/projects\/([^/]+)\/handoffs\/targets$/, ({ m }) => sessionHandoffs.listTargets(m[1]), { strictOwner: true }),
  get(/^\/api\/assistant\/sessions\/([^/]+)\/handoffs$/, ({ m, query }) => sessionHandoffs.listForSession(query.get('projectId') ?? '', m[1]), { strictOwner: true }),
  post(/^\/api\/assistant\/sessions\/([^/]+)\/handoffs\/preview$/, async ({ m, body }) => sessionHandoffs.createPreview({ ...body, sourceSessionId: m[1] }), configLimit, { strictOwner: true }),
  post(/^\/api\/handoffs\/([^/]+)\/preview$/, ({ m, body }) => sessionHandoffs.updatePreview(m[1], body), messageLimit, { strictOwner: true }),
  post(/^\/api\/handoffs\/([^/]+)\/confirm$/, ({ m, body }) => sessionHandoffs.confirmAndDispatch(m[1], body), messageLimit, { strictOwner: true }),
  post(/^\/api\/handoffs\/([^/]+)\/return$/, ({ m, body }) => sessionHandoffs.returnToSession(m[1], body), messageLimit, { strictOwner: true }),
  post(/^\/api\/handoffs\/([^/]+)\/cancel$/, ({ m, body }) => sessionHandoffs.cancelPreview(m[1], body), configLimit, { strictOwner: true }),
];
