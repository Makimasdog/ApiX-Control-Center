import {rejectUnsupportedLimits} from '../../dist/src/execution/task-limits.js';
import { ToolError } from '../../dist/src/assistant/tool-governance.js';
import { readBody } from './http-body.mjs';

const projectTools = /^\/api\/projects\/([^/]+)\/(knowledge|tool-access|tool-limits)(?:\/(.*))?$/;
const notFound = () => new ToolError('NOT_FOUND', '接口不存在', 'correct_input', {}, 404);

// 只有路径不属于本模块时才交给通用路由。已匹配的未知操作保留结构化错误。
export async function handleProjectTools({ request, pathname, query, send }, services) {
  const match = projectTools.exec(pathname);
  if (!match) return false;
  const [, projectId, domain, operation] = match;
  const { knowledgeBase, toolGovernance, toolProgress } = services;
  const audit = domain === 'tool-access' && operation === 'audit';
  if (domain !== 'knowledge' && operation && !audit) throw notFound();
  if (audit && request.method !== 'GET') {
    throw new ToolError('METHOD_NOT_ALLOWED', '审计接口只允许读取', 'correct_input', {}, 405);
  }

  if (request.method === 'GET') {
    if (audit) send(200, toolGovernance.list(projectId));
    else if (domain === 'tool-access') send(200, toolGovernance.get(projectId, query.get('subject') ?? 'apix'));
    else if (domain === 'tool-limits') send(200, toolProgress.settings(projectId));
    else if (operation === 'source') send(200, knowledgeBase.read(projectId, query.get('citation') ?? ''));
    else if (!operation) send(200, knowledgeBase.list(projectId));
    else throw notFound();
    return true;
  }

  if (request.method !== 'POST' || request.headers['content-type']?.split(';')[0] !== 'application/json') {
    throw new ToolError('INVALID_ARGUMENTS', '需要 JSON POST');
  }
  const upload = domain === 'knowledge' && operation === 'documents/upload';
  const raw = await readBody(request, upload ? 1_500_000 : 30_000, true);
  const input = JSON.parse(raw || '{}');
  rejectUnsupportedLimits(input);
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new ToolError('INVALID_ARGUMENTS', '需要 JSON 对象');
  }
  if (domain === 'tool-access') send(200, toolGovernance.save(projectId, input));
  else if (domain === 'tool-limits') send(200, toolProgress.save(projectId, input));
  else send(200, runKnowledgeOperation(knowledgeBase, projectId, operation, input));
  return true;
}

function runKnowledgeOperation(knowledge, projectId, operation, input) {
  switch (operation) {
    case 'spaces/save': return knowledge.saveSpace(projectId, input);
    case 'spaces/remove': return knowledge.removeSpace(projectId, input);
    case 'documents/upload': return knowledge.upload(projectId, input);
    case 'documents/remove': return knowledge.removeDocument(projectId, input);
    case 'search': return knowledge.search(projectId, input.query, 'owner', input.spaceId, input.limit ?? 6);
    default: throw notFound();
  }
}
