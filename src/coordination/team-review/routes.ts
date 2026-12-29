import type { IncomingMessage } from 'node:http';
import { evaluateReviews } from './adjudication.js';
import { nonempty, validFinding } from './findings.js';
import type { ReviewPolicy, ReviewReport } from './types.js';

interface Input { projectId?: string; reports: ReviewReport[]; policy: ReviewPolicy }
interface Context {
  m: RegExpMatchArray;
  req: IncomingMessage;
  body: Input;
  send(status: number, data: unknown): void;
}
interface RouteDeps {
  ownsEvidence(projectId: string, fingerprint: string, request: IncomingMessage): boolean | Promise<boolean>;
}

function validInput(body: Input) {
  const p = body?.policy;
  return nonempty(p?.currentEvidenceFingerprint) && Array.isArray(p.reviewers) &&
    p.reviewers.every(r => nonempty(r?.id) && nonempty(r.label) && nonempty(r.lens) &&
      (r.model === undefined || nonempty(r.model)) && (r.employeeId === undefined || nonempty(r.employeeId))) &&
    [p.minReviews, p.callBudget, p.maxRepairs, p.repairRound].every(n => n === undefined || (Number.isSafeInteger(n) && n >= 0)) &&
    [p.allowUnknownIndependence, p.allowMinorFindingsOnPass].every(b => b === undefined || typeof b === 'boolean') &&
    Array.isArray(body.reports) && body.reports.every(r => nonempty(r?.reviewerId) && nonempty(r.lens) &&
      (r.model === undefined || nonempty(r.model)) && nonempty(r.evidenceFingerprint) && typeof r.rawValid === 'boolean' &&
      typeof r.summary === 'string' && ['distinct', 'same_model', 'unknown'].includes(r.independence) &&
      ['approve', 'changes_requested', 'inconclusive'].includes(r.verdict) && Array.isArray(r.findings) && r.findings.every(validFinding));
}

export function createTeamReviewRoutes(deps: RouteDeps) {
  const post = { method: 'POST', strictOwner: true, raw: true, limit: [262144, true] as const };
  return [
    { ...post, pattern: /^\/api\/projects\/([^/]+)\/team-review\/adjudicate$/,
      async handler({ m, req, body, send }: Context) {
        if (!validInput(body)) return send(400, { error: '审查报告或策略无效' });
        const id = m[1]!;
        if ((body.projectId !== undefined && body.projectId !== id) ||
            !await deps.ownsEvidence(id, body.policy.currentEvidenceFingerprint, req)) {
          return send(403, { error: '无权访问该项目证据' });
        }
        send(200, evaluateReviews(body.reports, body.policy));
      } },
    { ...post, pattern: /^\/api\/tasks\/([^/]+)\/team-review\/run$/,
      handler({ send }: Context) { send(503, { error: '未启用授权审查执行器' }); } },
  ];
}
