import { directChat } from '../../control-plane.mjs';
import { get, post, messageLimit, configLimit } from './route-definition.mjs';

export const directChatRoutes = [
  get(/^\/api\/projects\/([^/]+)\/direct-chat\/threads$/, ({ m }) => ({ threads: directChat.listThreads(m[1]) }), { strictOwner: true }),
  get(/^\/api\/projects\/([^/]+)\/direct-chat\/threads\/([^/]+)$/, ({ m }) => directChat.getThread(m[1], m[2]), { strictOwner: true }),
  get(/^\/api\/projects\/([^/]+)\/direct-chat\/threads\/([^/]+)\/stream$/, ({ m, req, res }) => directChat.streamThread(m[1], m[2], req, res), { strictOwner: true, raw: true }),
  post(/^\/api\/projects\/([^/]+)\/direct-chat\/messages$/, ({ m, body }) => directChat.sendMessage(m[1], body), messageLimit, { strictOwner: true }),
  post(/^\/api\/projects\/([^/]+)\/direct-chat\/turns\/([^/]+)\/approval$/, ({ m, body }) => directChat.approveTurn(m[1], m[2], body.approved === true), messageLimit, { strictOwner: true }),
  post(/^\/api\/projects\/([^/]+)\/direct-chat\/turns\/([^/]+)\/permission$/, ({ m, body }) => directChat.answerPermission(m[1], m[2], body.id, body.approved === true), configLimit, { strictOwner: true }),
  post(/^\/api\/projects\/([^/]+)\/direct-chat\/turns\/([^/]+)\/stop$/, ({ m }) => directChat.stopTurn(m[1], m[2]), configLimit, { strictOwner: true }),
  post(/^\/api\/projects\/([^/]+)\/direct-chat\/turns\/([^/]+)\/retry$/, ({ m }) => directChat.retryTurn(m[1], m[2]), configLimit, { strictOwner: true }),
];
