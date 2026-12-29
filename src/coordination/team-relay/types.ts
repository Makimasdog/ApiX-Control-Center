export interface RelayRequest {
  projectId: string;
  taskId: string;
  teamRunId?: string;
  stepId?: string;
  signal?: string;
  failedTestCommands?: string[];
  exclusionEmployeeIds?: string[];
  maxSuggestions?: number;
  employeeId?: string;
}
export type Signal = 'rate_limit' | 'quota_exceeded' | 'provider_error_repeated' | 'stalled' | 'test_failure_repeated' | 'other';
export interface RecoveryState {
  taskId: string; projectId: string; employeeId: string | null; status: string; updatedAt: string;
  prompt?: string; managedActive: boolean; definitelyExited: boolean; processMayExist: boolean | null;
  supersedingTaskId: string | null; conflicts: string[]; canPlanRecover: boolean; canDirectRetry: boolean;
  latestRun: {id: string; status: string; exitCode: number | null; endedAt?: string | null; stopEvidence?: string | null} | null;
}
export interface RelayPolicy {
  autoRelay: boolean; maxRelays: number; relays: number; confirmedEmployeeIds: string[];
  remainingBudget?: number; capMinor?: number; spentMinor?: number;
}
export interface Cost { estimate: number | null; newPayment: boolean }
export interface RelayEvidence {
  runId: string; attempts: number; error: string; previousError?: string; health?: string; signal?: string; failedTestCommands?: string[];
  goal?: string; progress?: string; files?: string[]; gitStatus?: string; tests?: string;
  completed?: string; remaining?: string; policy?: RelayPolicy; costs?: Record<string, Cost>;
}
export interface Candidate {
  employeeId: string; label: string; reasons: string[]; warnings: string[]; version: number;
  permission: 'allow' | 'ask';
}
export interface HandoffSummary {
  goal: string; progress: string; completed: string; remaining: string; files: string[]; gitStatus: string;
  tests: string; evidence: string; failure: Signal; attempts: number;
}
export type Blocked = {kind:'not_recommended'; reason:string; blockers:string[]} |
  {kind:'manual_required'; reason:string; details:string[]; requiresConfirmation:true};
export type Recommendation = {
  kind:'relay'; candidates:Candidate[]; handoffSummary:HandoffSummary; requiresConfirmation:boolean; confirmReason:string;
};
export type RelayRecommendation = Recommendation | Blocked;
export interface Plan {
  source:string; draft:string; mandatory:string; fingerprint:string; maxLength:number; plan:boolean; redactionCount:number;
}
export type RelayPreview = Blocked | (Recommendation & Plan & {employeeId:string; executorVersion:number});
export interface StructuredPlan extends Plan {
  packet:{originalGoal:string; plan:string; files:string[]; gitChanges:string; tests:string; extraNote:string};
}
export interface RelayDeps {
  getState(taskId:string):RecoveryState;
  readEvidence(state:RecoveryState):RelayEvidence;
  executorPolicy:{list(projectId:string):Array<{id:string; name:string; available:boolean; authorized:boolean; version:number}>;
    assertEmployee(projectId:string,id:string):void};
  permissions:{decision(projectId:string,id:string):'allow'|'deny'|'ask'};
  perform(taskId:string,input:{action:'relay-preview'; employeeId:string; teamRelay:true; executorVersion:number}):Promise<StructuredPlan>;
}
