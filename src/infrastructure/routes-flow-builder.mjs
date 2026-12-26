import {
  flowBuilderCapabilities,
  validateFlowBuilderDefinition,
  listFlowTemplates,
  getFlowTemplate,
  saveFlowTemplate,
  deleteFlowTemplate,
  listFlowRuns,
  getFlowRun,
  createFlowPlanRun,
  startFlowRun,
  decideFlowGate,
  acceptFlowNode,
  retryFlowNode,
} from '../../control-plane.mjs';
import { get, post, configLimit, defaultLimit } from './route-definition.mjs';

export const flowBuilderRoutes = [
  get(/^\/api\/flow-builder\/capabilities$/, () => flowBuilderCapabilities()),
  post(/^\/api\/projects\/([^/]+)\/flow-builder\/validate$/, ({ m, body }) => validateFlowBuilderDefinition(body?.definition ?? body, m[1]), configLimit),
  get(/^\/api\/projects\/([^/]+)\/flow-templates$/, ({ m }) => listFlowTemplates(m[1])),
  get(/^\/api\/projects\/([^/]+)\/flow-templates\/([^/]+)$/, ({ m, query }) =>
    getFlowTemplate(m[1], m[2], query.has('version') ? Number(query.get('version')) : undefined)),
  post(/^\/api\/projects\/([^/]+)\/flow-templates$/, ({ m, body }) => saveFlowTemplate(m[1], body), configLimit, { strictOwner: true }),
  post(/^\/api\/projects\/([^/]+)\/flow-templates\/([^/]+)\/delete$/, ({ m }) => deleteFlowTemplate(m[1], m[2]), defaultLimit, { strictOwner: true }),
  get(/^\/api\/projects\/([^/]+)\/flow-runs$/, ({ m }) => listFlowRuns(m[1])),
  get(/^\/api\/projects\/([^/]+)\/flow-runs\/([^/]+)$/, ({ m }) => getFlowRun(m[1], m[2])),
  post(/^\/api\/projects\/([^/]+)\/flow-runs$/, async ({ m, body }) => createFlowPlanRun(m[1], body), configLimit, { strictOwner: true }),
  post(/^\/api\/projects\/([^/]+)\/flow-runs\/([^/]+)\/start$/, async ({ m }) => startFlowRun(m[1], m[2]), defaultLimit, { strictOwner: true }),
  post(/^\/api\/projects\/([^/]+)\/flow-runs\/([^/]+)\/nodes\/([^/]+)\/gate$/, async ({ m, body }) => decideFlowGate(m[1], m[2], m[3], body), defaultLimit, { strictOwner: true }),
  post(/^\/api\/projects\/([^/]+)\/flow-runs\/([^/]+)\/nodes\/([^/]+)\/accept$/, async ({ m, body }) => acceptFlowNode(m[1], m[2], m[3], body), defaultLimit, { strictOwner: true }),
  post(/^\/api\/projects\/([^/]+)\/flow-runs\/([^/]+)\/nodes\/([^/]+)\/retry$/, async ({ m, body }) => retryFlowNode(m[1], m[2], m[3], body), defaultLimit, { strictOwner: true }),
];
