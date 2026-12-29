export type TeamPhase='draft'|'planning'|'awaiting_confirmation'|'running'|'reviewing'|'repairing'|'recovering'|'awaiting_decision'|'paused'|'awaiting_delivery'|'stopped';
export interface TeamBudget {currency:string;capMinor:number|null;maxCalls:number;maxRepairs:number;maxRecoveries:number;maxRelays:number;deadlineAt:string|null}
export interface TeamScope {projectId:string;goal:string;acceptance:string[];employeeIds:string[];roles:string[];autoRelay:boolean;unknownCostAccepted:boolean;budget:TeamBudget}
export interface TeamStep {id:string;title:string;moduleId?:string;reasons?:string[];historySamples?:number;role?:string;prompt?:string;acceptance?:string[];employeeId:string;dependsOn:string[];reason:string;taskId?:string;passed?:boolean;lastEvidence?:string}
export interface TeamPlan {scope:TeamScope;steps:TeamStep[];fingerprint:string;warnings:string[];mode:'local_rules';modelCost:false}
export type Kind='dispatch'|'repair'|'relay'|'retry'|'narrow';
export interface Action {relayApproval?:string;relayAuto?:boolean;manualRetry?:boolean;attemptId?:number;relay?:RelayPreview;kind:Kind;stepId:string;employeeId:string;dueAt:number;instruction:string;revision:number;stopRevision:number}
export interface WorkspaceChanges {count:number;files:string[];truncated:boolean}
export interface TeamEvent {type:string;at:number;phase:TeamPhase;note:string}
export interface TeamSnapshot extends TeamPlan {id:string;projectId:string;phase:TeamPhase;revision:number;stopRevision:number;createdAt:number;updatedAt:number;reason:string;candidate?:string;current?:string;restartHold?:boolean;counts:{calls:number;repairs:number;relays:number;recoveries:number}}
export interface ConfirmInput {fingerprint:string;revision:number}
export interface Check {command:string;exitCode:number|null}
export interface Evidence {runtime?:string;model?:string;fingerprint:string;files:string[];diff:string;checks:Check[];taskId:string;author:string;scope:TeamScope}
export interface Review {role:string;findings:string[];verdict:'pass'|'repair'|'arbitrate'}
export interface Decision {action:Review['verdict'];reason:string}
export interface Incident {kind:string;message:string}
export interface Recovery {action:'retry'|'relay'|'narrow'|'ask'|'stop';delayMs?:number;instruction?:string}
export type Context=Record<string,unknown>;
export type Source={projectId:string;teamRunId:string;stepId:string;scope:TeamScope;step:TeamStep;taskId:string;message:string};
export interface PlanPort {createTeamPlan(input:TeamScope & {mode:'local_rules'},deps:Context,signal:AbortSignal):Promise<Pick<TeamPlan,'steps'|'warnings'|'mode'>&{members?:{id:string;name?:string;runtime?:string}[]}>; validateTeamPlan(plan:TeamPlan,scope:TeamScope):void|boolean}
export interface Reviewer {id:string;label:string;lens:string;employeeId:string;model?:string}
export interface Frozen {projectId:string;taskId:string;changedFiles:string[];diffText:string;deliveryFingerprint:string;authorIdentity:{employeeId:string;runtime?:string;model?:string};testResults:{command:string;passed:boolean;exitCode:number;summary:string}[];capturedAt:string}
export interface Policy {reviewers:Reviewer[];currentEvidenceFingerprint:string;currentContextFingerprint:string;callBudget:number;maxRepairs:number;repairRound:number;minReviews:number}
export interface Report {reviewerId:string;lens:string;verdict:'approve'|'changes_requested'|'inconclusive';findings:unknown[];evidenceFingerprint:string;contextFingerprint:string;summary:string;rawValid:boolean;rawExcerpt?:string}
export type RunReviewer=(request:{reviewer:Reviewer;prompt:string;tools:readonly [];evidenceFingerprint:string},signal:AbortSignal)=>Promise<string>;
export interface ReviewPort {
 computeEvidenceFingerprint(input:Pick<Frozen,'diffText'|'changedFiles'>):string;computeContextFingerprint(input:Frozen):string;
 reviewDelivery(evidence:Frozen,policy:Policy,deps:{runReviewer:RunReviewer},signal:AbortSignal):Promise<Report[]>;
 adjudicateReviews(reports:Report[],policy:Policy):{kind:Decision['action'];reason?:string;findings?:unknown[]};
}
export interface RecoveryScope {projectId:string;teamRunId:string;taskId:string;scopeRevision:number;originalRunSettled:boolean}
export interface Attempt {id:number;stopRevision:number;scopeRevision:number;scheduledAt:string;incident:{category:string};decision:{kind:'manual'|'stop'|'retry'|'narrow'|'relay';scope?:string[];reason:string}}
export interface RecoveryPort {service:{evaluate(scope:RecoveryScope,evidence:Context,policy:Context):Attempt;claimDue(now:string,scope:RecoveryScope):Attempt|null;cancelScope(scope:RecoveryScope,reason:string):unknown}}
export interface RelayPreview {kind:"relay";source:string;mandatory:string;confirmReason:string;employeeId:string;executorVersion:number;fingerprint:string;draft:string;requiresConfirmation:boolean;manual?:boolean}
export interface RelayPort {recommendRelay(input:Source,deps:Context):Promise<{employeeId:string;requiresConfirmation:boolean}|null>;prepareRelay(input:Source & {employeeId:string},deps:Context):Promise<RelayPreview>}
export interface Ports {plan:PlanPort;review:ReviewPort;recovery:RecoveryPort;relay:RelayPort}
export interface ExecutionAdapter {
  authorize(scope:TeamScope):string; status(taskId:string,projectId:string):{state:string;message:string;settled:boolean;failedTestCommands?:string[];runId?:string;exitCode?:number;runtimePause?:{runtime:string;reason:string}};
  execute(run:TeamSnapshot,step:TeamStep,action:Action,bind:(taskId:string)=>void,signal:AbortSignal):Promise<void>;
  reviewers(run:TeamSnapshot,author:string):Reviewer[];reviewer(run:TeamSnapshot):RunReviewer;
  verifyChecks?(run:TeamSnapshot,step:TeamStep,guard:()=>void):Promise<void>;
  cancel(run:TeamSnapshot):void;freeze(run:TeamSnapshot,step:TeamStep):Promise<Evidence>;
  executorVersion?(projectId:string,employeeId:string):number;
  manualRelayPreview?(run:TeamSnapshot,step:TeamStep,employeeId:string):Promise<RelayPreview>;
}
export interface DeliveryReport {goal:string;criteria:{item:string;status:string}[];history:unknown[];files:string[];checks:Check[];reviews:unknown[];events:TeamEvent[];costMinor:number|null;currency:string;elapsedMs:number;risks:string[];notice:string}
