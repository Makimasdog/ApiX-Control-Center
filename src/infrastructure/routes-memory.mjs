import { personalMemory, projectDecisions } from '../../control-plane.mjs';
import { get, post, messageLimit, configLimit } from './route-definition.mjs';

export const memoryRoutes = [
  get(/^\/api\/projects\/([^/]+)\/decisions$/,({m})=>projectDecisions(m[1])),
  post(/^\/api\/projects\/([^/]+)\/decisions$/,({m,body})=>projectDecisions(m[1],body),configLimit),
  get(/^\/api\/personal-memory$/,({query})=>personalMemory.list(query.get('botId')??undefined)),
  get(/^\/api\/personal-memory\/(work|long-term)\/([^/]+)$/,({m,query})=>personalMemory.get(m[1],m[2],query.get('botId')??undefined)),
  get(/^\/api\/personal-memory\/sessions\/([^/]+)\/recall$/,({m})=>personalMemory.recallForSession(m[1])),
  post(/^\/api\/personal-memory\/recall$/,({body})=>personalMemory.recall(body,body.botId),messageLimit),
  post(/^\/api\/personal-memory\/(work|long-term)$/,({m,body})=>personalMemory.save(m[1],body,undefined,body.botId),configLimit),
  post(/^\/api\/personal-memory\/(work|long-term)\/([^/]+)$/,({m,body})=>personalMemory.save(m[1],body,m[2],body.botId),configLimit),
  post(/^\/api\/personal-memory\/(work|long-term)\/([^/]+)\/delete$/,({m,body})=>personalMemory.remove(m[1],m[2],body,body.botId),configLimit),
];
