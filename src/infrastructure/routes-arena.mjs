import { arenaService } from '../../control-plane.mjs';
import { get, post, configLimit, messageLimit } from './route-definition.mjs';

export const arenaRoutes = [
  get(/^\/api\/projects\/([^/]+)\/arenas$/, ({ m }) => arenaService.listArenas(m[1]), { strictOwner: true }),
  post(/^\/api\/projects\/([^/]+)\/arenas$/, ({ m, body }) => arenaService.createArena(m[1], body), configLimit, { strictOwner: true }),
  get(/^\/api\/projects\/([^/]+)\/arenas\/([^/]+)$/, ({ m }) => arenaService.getArena(m[1], m[2]), { strictOwner: true }),
  post(/^\/api\/projects\/([^/]+)\/arenas\/([^/]+)\/authorize$/, ({ m, body }) => arenaService.authorizeAndStart(m[1], m[2], body), configLimit, { strictOwner: true }),
  post(/^\/api\/projects\/([^/]+)\/arenas\/([^/]+)\/refresh$/, ({ m }) => arenaService.syncArena(m[1], m[2]), undefined, { strictOwner: true }),
  post(/^\/api\/projects\/([^/]+)\/arenas\/([^/]+)\/cancel$/, ({ m }) => arenaService.cancelArena(m[1], m[2]), undefined, { strictOwner: true }),
  post(/^\/api\/projects\/([^/]+)\/arenas\/([^/]+)\/test$/, ({ m, body }) => arenaService.runUnifiedTests(m[1], m[2], body), configLimit, { strictOwner: true }),
  get(/^\/api\/projects\/([^/]+)\/arenas\/([^/]+)\/slots\/([^/]+)\/diff$/, ({ m, query }) => arenaService.getSlotDiff(m[1], m[2], m[3], { file: query.get('file') ?? '' }), { strictOwner: true }),
  post(/^\/api\/projects\/([^/]+)\/arenas\/([^/]+)\/slots\/([^/]+)\/preview-apply$/, ({ m }) => arenaService.previewApply(m[1], m[2], m[3]), undefined, { strictOwner: true }),
  post(/^\/api\/projects\/([^/]+)\/arenas\/([^/]+)\/slots\/([^/]+)\/apply$/, ({ m, body }) => arenaService.applySlot(m[1], m[2], m[3], body), configLimit, { strictOwner: true }),
  post(/^\/api\/projects\/([^/]+)\/arenas\/([^/]+)\/synthesize$/, ({ m, body }) => arenaService.synthesize(m[1], m[2], body), messageLimit, { strictOwner: true }),
];
