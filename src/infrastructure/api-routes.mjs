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
export const apiRoutes = [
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
];
