import type { IncomingMessage, ServerResponse } from 'node:http';
import { evaluateReviews } from './adjudication.js';
import { reviewLimits } from './reviewers.js';
import { inScope, nonempty, validFinding, validReviewPath } from './findings.js';
import type { ReviewDecision, ReviewPolicy, ReviewReport } from './types.js';

interface Input { projectId?: string; changedFiles?: string[]; reports: ReviewReport[]; policy: ReviewPolicy }
interface Context {
  m: RegExpMatchArray;
  req: IncomingMessage;
  res: ServerResponse;
  body: Input;
  send(status: number, data: unknown): void;
}
interface RunInput {
  taskId: string;
  projectId: string;
  body: Record<string, unknown>;
  req: IncomingMessage;
  signal: AbortSignal;
}
export interface RouteDeps {
  loadChangedFiles?(projectId: string, fingerprint: string, req: IncomingMessage): Promise<string[] | null> | string[] | null;
  authorizeReview?(input: RunInput): boolean | Promise<boolean>;
  runAuthorizedReview?(input: RunInput): Promise<{ reports: ReviewReport[]; decision: ReviewDecision }>;
  ownsEvidence(projectId: string, fingerprint: string, request: IncomingMessage): boolean | Promise<boolean>;
}

function validInput(body: Input) {
  const p = body?.policy;
  return nonempty(p?.currentEvidenceFingerprint) && Array.isArray(p.reviewers) &&
    p.reviewers.every(r => nonempty(r?.id) && nonempty(r.label) && nonempty(r.lens) &&
      (r.model === undefined || nonempty(r.model)) && (r.employeeId === undefined || nonempty(r.employeeId))) &&
    reviewLimits(p) !== null && (p.currentContextFingerprint === undefined || nonempty(p.currentContextFingerprint)) &&
    [p.allowUnknownIndependence, p.allowMinorFindingsOnPass].every(b => b === undefined || typeof b === 'boolean') &&
    Array.isArray(body.reports) && body.reports.every(r => nonempty(r?.reviewerId) && nonempty(r.lens) &&
      (r.model === undefined || nonempty(r.model)) && nonempty(r.evidenceFingerprint) && (r.contextFingerprint === undefined || nonempty(r.contextFingerprint)) && typeof r.rawValid === 'boolean' &&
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
        const files = deps.loadChangedFiles
          ? await deps.loadChangedFiles(id, body.policy.currentEvidenceFingerprint, req) : body.changedFiles;
        if (!Array.isArray(files) || !files.length || !files.every(validReviewPath)) {
          return send(400, { error: '缺少有效变更范围' });
        }
        const rejected = body.reports.flatMap(r => r.findings).filter(f => !inScope(f.path, files));
        if (rejected.length) return send(400, { error: 'out_of_scope 存在范围外发现，已拒绝试算', rejectedCount: rejected.length });
        send(200, evaluateReviews(body.reports, body.policy));
      } },
    { ...post, pattern: /^\/api\/tasks\/([^/]+)\/team-review\/run$/,
      async handler({ m, req, res, body, send }: Omit<Context, 'body'> & { body: Record<string, unknown> }) {
        if (!deps.runAuthorizedReview || !deps.authorizeReview) return send(503, { error: '未启用授权审查执行器' });
        const taskId = m[1]!;
        if (!nonempty(body?.projectId) || (body.taskId !== undefined && body.taskId !== taskId)) {
          return send(400, { error: '项目或任务无效' });
        }
        const controller = new AbortController();
        const closed = () => controller.signal.aborted || res.writableEnded || res.destroyed;
        const cancel = () => controller.abort();
        res.once('close', cancel);
        try {
          const input = { taskId, projectId: body.projectId, body, req, signal: controller.signal };
          const authorized = await deps.authorizeReview(input);
          if (closed()) return;
          if (!authorized) return send(403, { error: '未获任务审查授权' });
          const result = await deps.runAuthorizedReview(input);
          if (!closed()) send(200, result);
        } catch {
          if (closed()) return;
          send(500, { error: '交叉审查执行失败，请稍后重试或联系管理员' });
        } finally {
          res.off('close', cancel);
        }
      } },
  ];
}
