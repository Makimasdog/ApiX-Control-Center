import type {Command} from './runtime-adapters.js';
import {ToolError} from '../assistant/tool-governance.js';
import type {AcpMcpServer} from './acp-backend.js';

export type RuntimeBackend='cli'|'codex-app-server'|'claude-agent-sdk'|'acp';
export interface RuntimeCapabilities {
  steer:boolean;queue:boolean;questions:boolean;approvals:boolean;resume:boolean;usage:boolean;
  compatibility:'verified'|'unverified'|'incompatible';
}
export const cliCapabilities:RuntimeCapabilities={steer:false,queue:false,questions:false,approvals:false,resume:false,usage:true,compatibility:'verified'};
/**
 * ACP 接入的真实能力：只声明探针实测过的项。
 * steer 用 session/cancel 中断当前回合并重开一轮（会丢当前回合的中间思考，UI 须标明代价）；
 * questions 未接入（ACP 子集没有提问方法）；resume 取决于对端是否声明 loadSession，
 * 不能写死，单次运行的可续性由 details().recoveryAvailable 反映。
 * approvals/usage/queue 已实测。兼容性是 unverified，真实账号验收另行进行。
 */
export const acpCapabilities:RuntimeCapabilities={steer:true,queue:true,questions:false,approvals:true,resume:false,usage:true,compatibility:'unverified'};
export interface RuntimeInput {
  command:Command;args:string[];cwd:string;env:NodeJS.ProcessEnv;
  runtime:string;format:'plain'|'jsonl';prompt:string;runId:string;
  fullAccess?:boolean;model?:string;resumeSessionId?:string;configArgs?:string[];
  /** 员工或 ApiX 显式选了只读：ACP 代理没有文件沙箱，只读下不启动。 */
  readOnly?:boolean;
  /** 工作流节点级工具白名单（仅 claude-agent-sdk / claude CLI 真实执行）。 */
  allowedTools?:string[];
  /** 会话来自显式导入时，在 session/load 前用 session/list 复核该会话仍属于当前工作目录。 */
  verifyResumedSession?:boolean;
  acpProbe?:(summary:{protocolVersion:number|null;agentName:string|null;agentVersion:string|null;loadSession:boolean})=>void;
  /** 仅 ACP：注入到 session/new 与 session/load 的 MCP 服务；默认空数组，不影响其他后端 */
  mcpServers?:AcpMcpServer[];
}
export type RuntimeTransportEvent=
  |{kind:'native';item:Record<string,any>}
  |{kind:'output'|'stderr'|'unparsed'|'trailing';text:string}
  |{kind:'error'|'stdin_error';message:string}
  |{kind:'batch';items:RuntimeTransportEvent[]}
  |{kind:'runtime';name:string;payload:Record<string,any>}
  |{kind:'closed';code:number|null;signal:NodeJS.Signals|null;evidence?:'quiescent'|'unknown';outcome?:'completed'|'failed'|'cancelled'};
export interface RunHandle {
  readonly events:AsyncIterable<RuntimeTransportEvent>;
  readonly pid:number|null;
  isActive():boolean;
  closeInput():void;
  interrupt():void;
  close():Promise<{evidence:'root_exited'|'quiescent'|'unknown'}>;
  send?(message:{messageId:string;content:string;mode:'steer'|'queue'}):Promise<{state:'accepted'|'queued'}>;
  answer?(id:string,answer:Record<string,any>):Promise<void>;
}

export function runtimeError(code:string,message:string,status=409){return new ToolError(code,message,'inspect_result',{},status);}
