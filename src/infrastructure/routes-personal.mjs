import { builtinMarket } from '../../dist/src/assistant-core/skills/market.js';
import { agentSkills, assistantChannels, assistantGateway } from '../../control-plane.mjs';
import { get, post, configLimit } from './route-definition.mjs';

export const personalRoutes = [
  get(/^\/api\/gateway\/status$/,()=>assistantGateway.status()),
  get(/^\/api\/assistant\/channels$/,()=>assistantChannels.status()),
  post(/^\/api\/projects\/([^/]+)\/gateway\/events$/,({m,body})=>assistantGateway.ingest(m[1],body),configLimit),
  get(/^\/api\/projects\/([^/]+)\/gateway$/,({m})=>assistantGateway.projectState(m[1])),
  post(/^\/api\/projects\/([^/]+)\/gateway\/rules$/,({m,body})=>assistantGateway.save(m[1],body),configLimit),
  post(/^\/api\/projects\/([^/]+)\/gateway\/rules\/([^/]+)$/,({m,body})=>assistantGateway.save(m[1],body,m[2]),configLimit),
  post(/^\/api\/projects\/([^/]+)\/gateway\/rules\/([^/]+)\/delete$/,({m,body})=>assistantGateway.remove(m[1],m[2],body),configLimit),
  post(/^\/api\/projects\/([^/]+)\/gateway\/runs\/([^/]+)\/read$/,({m})=>assistantGateway.markRead(m[1],m[2]),configLimit),
  get(/^\/api\/agent-skills\/market$/,({query})=>builtinMarket.search(query.get('q')??'')),
  get(/^\/api\/agent-skills\/market\/([^/]+)\/([^/]+)$/,({m})=>builtinMarket.get(m[1],m[2])),
  get(/^\/api\/projects\/([^/]+)\/agent-skills$/,({m})=>agentSkills.list(m[1])),
  post(/^\/api\/projects\/([^/]+)\/agent-skills\/install$/,({m,body})=>agentSkills.install(m[1],body),configLimit),
  post(/^\/api\/projects\/([^/]+)\/agent-skills\/([^/]+)\/enabled$/,({m,body})=>agentSkills.setEnabled(m[1],m[2],body),configLimit),
  post(/^\/api\/projects\/([^/]+)\/agent-skills\/([^/]+)\/remove$/,({m})=>agentSkills.remove(m[1],m[2]),configLimit),
  post(/^\/api\/projects\/([^/]+)\/agent-skills\/([^/]+)\/run$/,({m,body})=>agentSkills.run(m[1],m[2],body),configLimit),
];
