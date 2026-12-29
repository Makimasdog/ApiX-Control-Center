import type { DispatchSample } from '../dispatch-history.js';

export interface TeamStep {
  id: string; title?: string; role: string; prompt: string; acceptance: string[];
  dependsOn: string[]; employeeId: string; moduleId?: string; reasons: string[]; historySamples: number;
}
export interface TeamPlan { steps: TeamStep[]; warnings: string[]; fingerprint: string }
export interface PlanValidation { valid: boolean; errors: string[]; warnings: string[] }
export interface PlanRequest {
  projectId: string; goal: string; acceptance: string[]; allowedEmployeeIds?: string[];
  maxSteps?: number; contextSummary?: string; useModel?: boolean;
  modelEmployeeId?: string; launchFingerprint?: string;
}
export interface AuthorizedScope { projectId: string; employeeIds: readonly string[]; maxSteps?: number }
export interface Member { projectId: string; id: string; name: string; role: string; model?: string }
export interface PlanningDeps {
  members(projectId: string): Member[];
  executorPolicy: {
    list(projectId: string): { id: string; available: boolean; authorized: boolean; source?: string }[];
    assertEmployee(projectId: string, id: string): void;
  };
  history(projectId: string): DispatchSample[];
  launchPreview?(path: string, body: {projectId: string; employeeId: string; prompt: string}): {
    fingerprint: string; targets: {agent: string; authorized: boolean}[];
  };
  decompose?(body: {projectId: string; employeeId: string; prompt: string}, signal: AbortSignal): Promise<unknown>;
}
export type Draft = Pick<TeamStep, 'id' | 'title' | 'role' | 'prompt' | 'acceptance' | 'dependsOn' | 'moduleId'>;
