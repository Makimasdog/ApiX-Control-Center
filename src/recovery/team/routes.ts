import { assess } from './policy.js';
import type { createTeamRecoveryService, RecoveryDeps } from './service.js';
import type { IncidentEvidence, RecoveryPolicy } from './types.js';

interface RouteDeps {
  service: Pick<ReturnType<typeof createTeamRecoveryService>, 'timeline'>;
  assertProject: (projectId: string) => void;
  state: RecoveryDeps['state'];
}
interface Context {
  m: string[]; query: URLSearchParams;
  body: Partial<IncidentEvidence> & { evidence?: Partial<IncidentEvidence>; policy?: Partial<RecoveryPolicy>; originalRunSettled?: boolean };
}

export function createTeamRecoveryRoutes({ service, assertProject, state }: RouteDeps) {
  function project({ m, query }: Context) {
    const id = m[1];
    if (!id || (query.has('projectId') && query.get('projectId') !== id)) throw new Error('\u9879\u76EE\u4E0D\u5339\u914D');
    assertProject(id);
    return id;
  }
  return [
    {
      method: 'GET', pattern: /^\/api\/projects\/([^/]+)\/team-recovery\/timeline$/, strictOwner: true, limit: null,
      handler(ctx: Context) {
        const { query } = ctx;
        return service.timeline({ projectId: project(ctx), teamRunId: query.get('teamRunId') ?? undefined,
          taskId: query.get('taskId') ?? undefined, before: query.has('before') ? Number(query.get('before')) : undefined,
          limit: query.has('limit') ? Number(query.get('limit')) : undefined });
      },
    },
    {
      method: 'POST', pattern: /^\/api\/projects\/([^/]+)\/team-recovery\/classify$/, strictOwner: true, limit: [65536, true],
      handler(ctx: Context) {
        const projectId = project(ctx);
        const { body } = ctx;
        const input = body.evidence ?? body;
        if ([body.projectId, input.projectId].some(id => id !== undefined && id !== projectId)) throw new Error('\u9879\u76EE\u4E0D\u5339\u914D');
        if (typeof input !== 'object' || Array.isArray(input) ||
          [input.errorText, input.runStatus, input.repeatedActionSignature, input.lastProgressAt, input.now].some(v => v !== undefined && typeof v !== 'string') ||
          [input.budgetUsedRatio, input.repeatedActionCount, input.exitCode ?? undefined].some(v => v !== undefined && !Number.isFinite(v)) ||
          (input.failedTestCommands !== undefined && !Array.isArray(input.failedTestCommands))) throw new Error('\u5F02\u5E38\u8BC1\u636E\u683C\u5F0F\u65E0\u6548');
        return assess({ ...input, projectId, now: input.now ?? new Date().toISOString(), stopPaused: !!state().paused || input.stopPaused },
          body.policy ?? {}, [], body.originalRunSettled);
      },
    },
  ];
}
