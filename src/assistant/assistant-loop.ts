/**
 * 助手主循环 (Assistant Loop) — 驱动 AI 助手完成「提示词构建 → LLM 推理 → 工具执行 → 结果回传」的核心循环
 *
 * 所属层级：助手层 - 核心循环
 * 核心功能：
 *   1. 管理会话生命周期（创建、运行、暂停、恢复、停止）
 *   2. 组装上下文并调用 LLM 推理，解析模型返回的 JSON 动作协议
 *   3. 分发并执行工具调用，处理审批、重试、安全门禁
 *   4. 管理可信验收验证（verification）与交付（delivery）流程
 *   5. 上下文压缩（compact）、记忆召回、Token 预算控制
 * 依赖关系：
 *   - 被 server.mjs / control-plane.mjs 的 HTTP 路由调用
 *   - 调用 [→ 见 src/assistant/assistant-inference.ts] 进行 LLM 推理
 *   - 调用 [→ 见 src/assistant/assistant-context.ts] 管理上下文窗口
 *   - 调用 [→ 见 src/assistant/assistant-tools.ts] 执行文件/命令工具
 *   - 调用 [→ 见 src/assistant/assistant-delivery.ts] 管理代码交付
 *   - 调用 [→ 见 src/assistant/assistant-verification.ts] 管理验收契约
 *   - 调用 [→ 见 src/assistant/assistant-effects.ts] 管理副作用日志
 *   - 调用 [→ 见 src/assistant/assistant-result.ts] 判定执行结果
 */
import {projectIo} from '../projects/project-io.js';
import {createToolGovernance,ToolError,redact} from './tool-governance.js';
import {createToolProgress} from './tool-progress.js';
import {createKnowledgeBase} from './knowledge-base.js';
import {createToolExecution} from './tool-execution.js';
import {classifyFault,FaultError,PreflightError} from '../recovery/fault-policy.js';
import {createEffectJournal} from './assistant-effects.js';
import {randomUUID,createHash} from 'node:crypto';
import {type Store,object,text,parseJsonObject,type Policy} from '../coordination/contracts.js';
import type {createRuntimeInteractions} from '../agents/runtime-interactions.js';
import {createToolRegistry,builtinTools,type ToolDefinition} from './tool-registry.js';
import {createContextOutputs,compactPrefix,estimateTokens,contextWindow,contextTarget,promptBudget,trimHistory} from './assistant-context.js';
import {createProjectMemory,sensitiveMemory,type ProjectMemory} from './project-memory.js';
import {createLiveAnswer,createPublicNote,type AnswerDelta} from './live-answer.js';
import {historyColumns} from './chat-history.js';
import {verificationContract,contractCurrent,verificationFingerprint,isVerificationInputError,type VerificationContract} from './assistant-verification.js';
import {assistantLimits,assertTaskTool,taskAllows,type TaskLimits} from '../execution/task-limits.js';
import {CommandSafetyError} from './assistant-commands.js';
import {commandCapabilities} from '../execution/command-capabilities.js';
import {hostResultSummary} from './assistant-result.js';
import {diagnoseNodeProject} from '../validation/node-project.js';
import {IndependentReview} from './independent-review.js';
import {createAssistantDelivery} from './assistant-delivery.js';
import {createTokenUsage} from './token-usage.js';
import {optimizedCatalog} from './context-optimizer.js';
import {legacyAssistantPrompt} from './prompt-descriptor.js';
import {launchesAgent,modeAllows,type WorkMode} from './work-mode.js';
import {workInstruction} from './prompt-spec.js';
import {dispatchToolCall,sessionTodos,type ToolDispatchHost} from './tool-dispatch.js';
import {createPromptProjection,type PromptStrategy} from './prompt-projection.js';
import {createContextCompaction,CompactionNoGainError} from './context-compaction.js';
import {createContextControl,applyContextBudget,listContextCandidates,type ContextRefKind} from './context-control.js';
import type {PromptDescriptor} from '../models/prompt-diagnostics.js';
import {messageFingerprint, verifyMessageParts, webAdapter, type ExternalChannel, type MessageEnvelope} from '../assistant-core/channels/message-format.js';
import {createMessageMedia} from '../assistant-core/channels/message-media.js';

import {ensureModuleSchema} from '../infrastructure/schema.js';

/** 助手会话数据结构 — 对应 assistant_sessions 表的一行 */
export interface AssistantSession {taskLimits?:TaskLimits;work_mode:WorkMode;id:string;project_id:string;title:string;status:string;version:number;steps:number;summary:string;compacted_through:number;pending:string|null;child_session_id:string|null;needs_verification:number;verification:string|null;started_at:string;updated_at:string;task_id?:string|null;message_channel?:ExternalChannel|null;bot_id?:string|null}
/** 事件记录 — 对应 assistant_events 表的一行，记录会话中的所有交互 */
interface Event {id:number;role:string;kind:string;body:string}
/** 依赖注入接口 — 定义主循环所需的外部能力，便于测试替换和模块解耦 */
interface Dependencies extends Store,ToolDispatchHost {
  globalStop?:{assertOpen():void;paused():boolean;signal():AbortSignal;trackReview(id:string):()=>void};
  governance?:ReturnType<typeof createToolGovernance>;
  progress?:ReturnType<typeof createToolProgress>;
  knowledge?:ReturnType<typeof createKnowledgeBase>;
  delegationUnavailable?(projectId:string):string|null;
  temporaryUnavailable?(runtime?:unknown):string|null;
  defaultProject?():string;
  defaultBot?():string|null;
  assertBot?(id:string):string;
  botInfo?(id:string|null):unknown;
  botContext?(session:AssistantSession):unknown;
  modelConfig?(sessionId:string):{model:string;followsManager:boolean};
  onCreated?(id:string):void;
  reuseAgentSetup?(projectId:string,args:Record<string,unknown>):unknown;
  autoDeliveryVersion?(projectId:string,contract:VerificationContract|null):string|null;
  describe(session:AssistantSession):unknown;
  infer(projectId:string,prompt:string,signal?:AbortSignal,sessionId?:string,usagePurpose?:string,promptDescriptor?:PromptDescriptor,onDelta?:AnswerDelta,onSummary?:AnswerDelta,reviewModel?:string):Promise<string>;
  fingerprint(projectId:string):string|Promise<string>;
  child(id:string):{status:string;complete:boolean;cancelled?:boolean;details:unknown};
  attentionSession?(projectId:string,excludeId:string|null):{childSessionId:string;reason:string;taskId:string|null;fingerprint?:string|null;title?:string;unlinked?:boolean;canResume?:boolean}|null;
  taskRepair?(projectId:string,taskId:string|null):string|null;
  stopChild(id:string):void;
  workerInteractions?:ReturnType<typeof createRuntimeInteractions>['forCoordination'];
  toolDefinitions?(projectId:string):ToolDefinition[];
  skillTools?(projectId:string):ToolDefinition[];
  callSkill?(session:AssistantSession,name:string,args:Record<string,unknown>,version:string,signal:AbortSignal):Promise<unknown>;
  discoverTools?(projectId:string,signal:AbortSignal):Promise<{tools:ToolDefinition[];errors:string[]}>;
  callExternal?(session:AssistantSession,name:string,args:Record<string,unknown>,version:string,signal:AbortSignal):Promise<unknown>;
  contextTokens?(sessionId:string):number;
  promptRouteRevision?(sessionId:string):number|null;
  memory?:ProjectMemory;
  /** 授权出处（时间/来源/原档位），用于让界面说清“自动执行是哪来的” */
  policyProvenance?(projectId:string):unknown;
  supervisionDebounceMs?:number;
  commandState?(session:AssistantSession,phase:'message'|'write'|'resume'):void|Promise<void>;
  checkpoints?:{
    beforeTurn?(session:AssistantSession,info:{turnId:string;messageEventId:number;summary:string}):void;
    afterTurn?(session:AssistantSession,info:{turnId:string;status:string;throughEventId:number;summary:string}):void;
  };
}
/** 解析 LLM 返回的 JSON，失败时抛出语法错误 */
function parse(raw:string){return parseJsonObject(raw);}
/**
 * parseAction - 解析并校验 LLM 返回的动作 JSON
 * @param raw - LLM 返回的原始字符串
 * @returns 包含 action 字段（tool/ask/clarify/finish）的动作对象
 * 设计意图：LLM 必须严格返回 JSON 动作协议，此函数做第一层格式校验
 */
function parseAction(raw:string){const decision=parse(raw);if(!['tool','ask','clarify','finish'].includes(String(decision.action)))throw new SyntaxError('回复缺少有效的 action 字段');if(decision.action==='tool'&&(typeof decision.tool!=='string'||!decision.tool.trim()||!decision.args||typeof decision.args!=='object'||Array.isArray(decision.args)))throw new SyntaxError('tool 动作缺少有效的 tool/args 字段');return decision;}
/**
 * modelFailures - 记录来自模型推理本身的故障，以及该故障是否属于可直接重试的类型
 * 免确认重试只依据「故障确实出自模型」和「本轮没有产生副作用」这两件事实，
 * 不再猜用户措辞是不是闲聊；协议不兼容等重复无益的故障只提供恢复入口，不算可直接重试。
 */
const modelFailures=new WeakMap<object,boolean>();
function asModelFailure<T>(error:T,retryable:boolean):T{if(error&&typeof error==='object')modelFailures.set(error as object,retryable);return error;}
/**
 * modelMessageFault - 模型动作正文为空或超长时给出归因于模型的故障
 * 这类问题来自上游模型没有生成有效回复，不能把面向表单输入的长度校验文案抛给用户。
 * @param value - 模型返回的 message 字段
 * @param model - 当前会话使用的模型名
 * @returns 需要抛出时返回 FaultError，正文正常时返回 null
 */
function modelMessageFault(value:unknown,model:string){
  const raw=typeof value==='string'?value:'';
  if(!raw.trim())return new FaultError(`模型返回了空内容（未生成有效回复，当前模型 ${model}），未执行新操作`,{schema:1,category:'protocol',strategy:'repair',retryable:false});
  if(raw.length>10000)return new FaultError(`模型回复超过 10000 字符上限（当前模型 ${model}），未执行新操作`,{schema:1,category:'protocol',strategy:'repair',retryable:false});
  return null;
}
/**
 * safeError - 安全地提取错误信息，自动脱敏环境变量中的密钥
 * @param error - 未知类型的错误对象
 * @returns 脱敏后的错误字符串（最长 1000 字符）
 */
function safeError(error:unknown){let result=String(error instanceof Error?error.message:error);for(const [key,value] of Object.entries(process.env))if(/KEY|TOKEN|SECRET|PASSWORD/i.test(key)&&value&&value.length>=6)result=result.split(value).join('<redacted>');return result.slice(0,1000);}
/** 压缩摘要的分节标题；只有【硬约束】段会被原样跨多次压缩延续。 */
const CONSTRAINT_HEADER='【硬约束】';
const SUMMARY_HEADER='【工作摘要】';
function extractConstraints(summary:string){
  if(!summary.startsWith(CONSTRAINT_HEADER))return [] as string[];
  return summary.slice(CONSTRAINT_HEADER.length).split(SUMMARY_HEADER)[0]!.split('\n').filter(line=>line.startsWith('- ')).map(line=>line.slice(2).trim()).filter(Boolean);
}
function mergeConstraints(input:unknown,previous:string[]){
  const next=Array.isArray(input)?input.filter((v):v is string=>typeof v==='string').map(v=>v.trim()).filter(Boolean):[];
  const unique=[...new Set([...previous,...next])].filter(c=>c.length<=160&&!sensitiveMemory(c));
  return unique.slice(0,8);
}
/** 去掉不影响意图判定的时间、否定与问法修饰，保留同一句里另行要求的操作。 */
function normalizedIntent(text:string){
  return text.replace(/(?:运行|执行)(?:时(?!钟)|期间?|过程中)/gu,'')
    .replace(/(?:不要|不得|禁止|无需|不能|不允许|不做|不)\s*(?:修改|改动|写入|删除|运行|执行|提交)/gu,'')
    // 仅消去问法直接修饰的动作，保留同一句里另行要求的操作，例如「再运行测试」。
    .replace(/(?:如何|怎么|怎样)\s*(?:实现|安装|运行|执行|部署|构建|提交)(?:[和或、](?:安装|运行|执行|部署|构建|提交))*/gu,'')
    .replace(/\bhow\s+(?:to|do\s+(?:i|we))\s+(?:run|install|build|deploy|commit|implement)\b/gi,'')
    .replace(/实现原理|运行原理|提交规范|提交要求/gu,'');
}
/** 工程与写入动作关键词；命中即视为工程请求，而不是可以按事实免确认重试的普通问答。 */
const engineeringTerms=/改动|修改|改为|改成|新建|创建|保存文件|生成文件|添加|更新|安装|推送|合并|修复|实现|重构|提交|部署|构建|运行|执行|验收|交付|核对|检查|扫描|委派|任务|基线|补丁|删掉|删除|写入|\b(?:create|update|remove|install|build|deploy|implement|fix|edit|write|run|verify|commit|task|patch|delete|git|npm)\b/i;
/**
 * writeIntent - 明确的写入或执行意图
 * 免确认重试只按「本轮是否真的产生副作用」判断；但用户明确要求改动/运行工程时，
 * 仍保留逐次确认的工程语义，避免把工程任务的容错口径改坏。
 */
function writeIntent(value:string){
  const text=value.normalize('NFKC').trim();
  if(!text)return false;
  if(/(?:请|帮我|替我|给我|直接|立即|先|再|麻烦你)\s*(?:运行|执行)/u.test(text))return true;
  const intent=normalizedIntent(text);
  if(engineeringTerms.test(intent))return true;
  return /^(?:请|帮我|替我|给我|麻烦你|你)?\s*(?:运行|执行|修改|修复|实现|重构|提交|部署|构建|写入|删掉|删除|新建|创建|安装|卸载|配置|启动|停止|重启|编译|打包|推送|拉取|合并|优化|添加|更新|生成文件|保存文件|委派|派发)/u.test(intent);
}
function ordinaryChat(value:string){
  const text=value.normalize('NFKC').trim();
  // “运行时类型”“方法在执行期间抛错”是时间或概念。明确发给助手的命令仍优先，
  // 其余文字继续逐项检查，以免混合请求里的修改、运行测试等操作被问号掩盖。
  if(!text||/(?:请|帮我|替我|给我|直接|立即|先|再|麻烦你)\s*(?:运行|执行)/u.test(text))return false;
  const intent=normalizedIntent(text);
  if(engineeringTerms.test(intent))return false;
  const greeting=/^(?:你好|您好|嗨|哈[喽啰]|早上好|上午好|中午好|下午好|晚上好|早安|午安|晚安|在吗|在么|在不在|谢谢|多谢|hello\b|hi\b|hey\b|yo\b|thanks?\b)/i;
  const conversation=/^(?:聊聊|请问|咨询|再详细|继续讲|举个例子|请?(?:只|仅)?(?:回复|回答|说|解释|介绍|讲讲|翻译|推荐|用.{0,20}(?:话|解释|说明|介绍|回答)|简述|概括)|帮我(?:解释|介绍|翻译|推荐)|(?:please )?(?:just |only )?(?:reply|respond|answer|explain)\b|what\b|how\b|why\b)|什么|怎么|如何|为什么|区别|多少|等于几|是谁|[?吗呢]$/i;
  // 明确的连通性测试与闲聊词不是工程任务，不触发基线冻结、交付验收或契约话术。
  const testOrPlayful=/^(?:test(?:\s*\d+)?|testing|ping|pong|测试|测试一下|测试下|测一下|测试消息|test一下|闲聊|随便聊聊|聊会儿|讲个笑话|说个笑话|讲个故事|笑死|哈哈+|你是谁|自我介绍)[!！。.~～\s]*$/iu;
  if(greeting.test(text)||conversation.test(text)||testOrPlayful.test(text)||/^(?:请)?(?:重新回答|重答|再讲一遍|再解释一下)/u.test(text))return true;
  // 其余普通问答与创作请求同样按聊天处理。
  // 聊天阶段若模型意外调用写入/命令/委派工具，仍会在副作用前强制补建基线并走完整验收。
  if(/^(?:下一任务|新任务)[：:]/u.test(text))return false;
  const action=/^(?:请|帮我|替我|给我|麻烦你|你)?\s*(?:运行|执行|修改|修复|实现|重构|提交|部署|构建|检查|扫描|写入|删掉|删除|新建|创建|安装|卸载|配置|启动|停止|重启|测试|验证|审查|验收|核对|委派|派发|排查|调试|编译|打包|推送|拉取|合并|优化|添加|更新|生成文件|保存文件)/u;
  return !action.test(intent);
}

/**
 * createAssistantLoop - 创建助手主循环实例，是整个 AI 助手的核心驱动引擎
 * @param deps - 依赖注入对象，包含数据库、推理、执行等外部能力
 * @returns 包含 create/message/reply/stop/resume/compact 等方法的会话管理对象
 *
 * 设计意图：采用闭包工厂模式而非类，将所有会话状态封装在作用域内，
 * 通过 SQLite 持久化 + 内存 Set/Map 实现并发互斥。
 * 核心循环：run() 中 while 循环不断「组装上下文 → 调用 LLM → 解析动作 → 执行工具」直到 finish/ask/clarify。
 */
export function createAssistantLoop(deps:Dependencies){
  const reviews=new Map<string,IndependentReview>();
  const startingReviews=new Map<string,{requestId:string;params:Record<string,unknown>;ready:Promise<void>}>();
  // === 初始化阶段：创建数据库表、并发控制结构、子模块实例 ===
  const {db,row,rows,now}=deps;
  /** busy Set — 进程内会话互斥锁，防止同一次慢推理被并发请求打断 [→ 见记忆: ApiX 并发控制架构] */
  const busy=new Set<string>();
  /** controllers — 每个会话的 AbortController，用于中断正在进行的 LLM 推理或工具执行 */
  const controllers=new Map<string,AbortController>();
  const activeTurns=new Map<string,{turnId:string;messageEventId:number;summary:string;checkpointed:boolean}>();
  function checkpointBeforeEffect(s:AssistantSession){
    if(!deps.checkpoints||s.message_channel)return;
    let turn=activeTurns.get(s.id);
    // 等待批准时重启会丢失内存中的轮次，首个写入前仍须保留恢复点。
    if(!turn&&deferredChat(s.id)){
      const msg=row<{id:number;body:string}>("SELECT id,body FROM assistant_events WHERE session_id=? AND role='user' AND kind='message' ORDER BY id DESC LIMIT 1",s.id);
      if(msg){
        turn={turnId:`turn-${msg.id}`,messageEventId:msg.id,summary:String(JSON.parse(msg.body).content??'').slice(0,160),checkpointed:false};
        activeTurns.set(s.id,turn);
      }
    }
    if(!turn||turn.checkpointed)return;
    deps.checkpoints?.beforeTurn?.(s,turn);
    turn.checkpointed=true;
  }
  const previews=new Map<string,{version:number;policy:number;read:()=>string|undefined}>();
  const progressNotes=new Map<string,{version:number;policy:number;read:()=>string|undefined}>();
  const summaries=new Map<string,{version:number;policy:number;read:()=>string|undefined}>();
  const turnSummaries=new Map<string,{version:number;text:string}>();
  const unsavedSafety=new Map<string,string>();
  const phases=new Map<string,'preparing'|'generating'|'retrying'|'checking'>();
  function streamPhase(id:string,phase:'preparing'|'generating'|'retrying'|'checking'){
    if(!busy.has(id))return;
    phases.set(id,phase);changedStream(id);
  }
  const subscribers=new Map<string,Set<()=>void>>();
  function changedStream(id:string){
    for(const schedule of subscribers.get(id)??[])schedule();
  }
  function visibleEntry(map:Map<string,{version:number;policy:number;read:()=>string|undefined}>,s:AssistantSession){
    const preview=map.get(s.id);
    if(!preview||preview.version!==s.version||s.status!=='running'||unsavedSafety.has(s.id)||
       controllers.get(s.id)?.signal.aborted||preview.policy!==deps.policy(s.project_id).version)return;
    return preview.read();
  }
  function visibleAnswer(s:AssistantSession){return visibleEntry(previews,s);}
  // 不在每帧执行 details() 的交付检查或投影整页历史。订阅期间仍复核会话和权限。
  function turnStream(id:string,projectId:string){
    const session=get(id);
    if(!projectId||session.project_id!==projectId||session.message_channel)throw new Error('请选择当前项目的主对话');
    const read=()=>{
      const s=get(id);
      if(s.project_id!==projectId||s.message_channel||unsavedSafety.has(id))return;
      const last=row<{id:number;kind:string;tool:string|null}>(
        "SELECT id,kind,CASE WHEN kind='tool_started' THEN json_extract(body,'$.tool') END AS tool FROM assistant_events WHERE session_id=? ORDER BY id DESC LIMIT 1",id);
      const tool=last?.tool&&/^[a-zA-Z0-9_.-]{1,80}$/.test(last.tool)?last.tool:undefined;
      const phase=last?.kind==='tool_started'?'tool':phases.get(id)??'preparing';
      return {version:s.version,status:s.status,step:s.steps,phase,tool,cursor:last?.id??0,text:visibleAnswer(s)??'',note:visibleEntry(progressNotes,s)??'',summary:visibleEntry(summaries,s)??''};
    };
    function subscribe(schedule:()=>void){
      const group=subscribers.get(id)??new Set<()=>void>();
      subscribers.set(id,group);group.add(schedule);
      return ()=>{group.delete(schedule);if(!group.size)subscribers.delete(id);};
    }
    return {read,subscribe};
  }
  ensureModuleSchema(db, "assistant-assistant-loop");
  const memory=deps.memory??createProjectMemory(deps), media=createMessageMedia(deps);
  ensureModuleSchema(db, "assistant-assistant-loop-2");
  ensureModuleSchema(db, "assistant-assistant-loop-3");
  const governance=deps.governance??createToolGovernance(deps),progress=deps.progress??createToolProgress(deps),knowledge=deps.knowledge;
  // === 子模块初始化 ===
  /** 副作用日志 — 记录工具执行产生的副作用，支持复用和核对 [→ 见 src/assistant/assistant-effects.ts] */
  const effects=createEffectJournal(deps);
  /** Token 用量统计 — 跟踪每个项目/会话的推理消耗 */
  const usage=createTokenUsage(deps);
  ensureModuleSchema(db, "assistant-assistant-loop-4");
  const saving=(id:string)=>row<{mode:string}>('SELECT mode FROM assistant_optimization WHERE session_id=?',id)?.mode==='saving';
  // 历史授权请求仍可通过原审批流程处理，模型目录和发现结果不发布配置工具。
  function modelTools(s:AssistantSession){
    if(s.message_channel)return [];
    const available=!s.taskLimits&&s.work_mode!=='solo'&&!s.child_session_id&&!deps.delegationUnavailable?.(s.project_id);
    return registry(s).catalog().filter(({name})=>taskAllows(s.taskLimits,name)&&modeAllows(s.work_mode,name)&&name!=='configure_agents'&&
      (name!=='delegate'||available)&&(name!=='delegate_subagent'||!s.child_session_id&&!deps.temporaryUnavailable?.()));
  }
  function assertToolMode(s:AssistantSession,tool:string,args:Record<string,unknown>){
    assertTaskTool(s.taskLimits,tool);
    if(reviews.has(s.id)&&['delegate','delegate_subagent'].includes(tool))throw new Error('独立审查返工仅允许原开发会话处理');
    if(s.message_channel)throw new ToolError('TOOL_FORBIDDEN','外部渠道仅支持文字对话','request_owner',{},403);
    const denied=!modeAllows(s.work_mode,tool)||s.work_mode==='solo'&&['run_command','verify'].includes(tool)&&launchesAgent(args);
    const unavailable=denied?null:tool==='delegate'?deps.delegationUnavailable?.(s.project_id):
      tool==='delegate_subagent'?deps.temporaryUnavailable?.(args.runtime):null;
    if(denied||unavailable)throw new ToolError('TOOL_FORBIDDEN',unavailable||
      (s.work_mode==='manager'?'管理模式只允许读取、分析和监督已授权团队。请在协作设置授权员工并配置验收命令，或切换到混合模式。':'独立模式禁止委派和外部工具，请亲自执行或切换到混合模式。'),'request_owner',{workMode:s.work_mode},403);
  }
  function catalog(s:AssistantSession){return optimizedCatalog(modelTools(s),saving(s.id),rows<{name:string}>('SELECT name FROM assistant_tool_discoveries WHERE session_id=?',s.id).map(t=>t.name));}
  const outputs=createContextOutputs(deps),projection=createPromptProjection(deps,outputs),compaction=createContextCompaction(deps),contextControl=createContextControl(deps);let cachedRegistry=createToolRegistry(),registryKey='';
  const stable=(id:string)=>projection.settings(id).promptStrategy==='stable-prefix-v1';
  function stableCatalog(s:AssistantSession){return optimizedCatalog(modelTools(s).filter(t=>builtinTools.some(b=>b.name===t.name)).sort((a,b)=>a.name.localeCompare(b.name,'en')),saving(s.id),[]);}
  function discoveredCatalog(s:AssistantSession){const names=new Set(rows<{name:string}>('SELECT name FROM assistant_tool_discoveries WHERE session_id=?',s.id).map(t=>t.name));return modelTools(s).filter(t=>names.has(t.name));}
  let restrictedRegistry:ReturnType<typeof createToolRegistry>|undefined;
  function registry(s:AssistantSession){
    if(s.taskLimits)return restrictedRegistry??=createToolRegistry([],false);
    const found=new Map(rows<{name:string;version:string}>('SELECT name,version FROM assistant_tool_discoveries WHERE session_id=?',s.id).map(t=>[t.name,t.version]));const extra=[...(deps.skillTools?.(s.project_id)??[]),...(deps.toolDefinitions?.(s.project_id)??[]).filter(t=>found.get(t.name)===t.version)],available=commandCapabilities().managedCommands.available;const key=JSON.stringify([extra,available]);if(key!==registryKey){cachedRegistry=createToolRegistry(extra,available);registryKey=key;}return cachedRegistry;}
  historyColumns(deps,'assistant');
  if(!rows<{name:string}>('PRAGMA table_info(assistant_sessions)').some(c=>c.name==='work_mode')){
    db.exec("ALTER TABLE assistant_sessions ADD COLUMN work_mode TEXT NOT NULL DEFAULT 'hybrid' CHECK(work_mode IN ('solo','manager','hybrid'))");
  }
  if(!rows<{name:string}>('PRAGMA table_info(assistant_sessions)').some(column=>column.name==='message_channel'))db.exec('ALTER TABLE assistant_sessions ADD COLUMN message_channel TEXT');
  db.exec('CREATE INDEX IF NOT EXISTS assistant_channel_request_id ON assistant_message_requests(request_id)');
  // === 恢复中断会话：服务重启后将所有 running 状态的会话标记为 attention ===
  const interrupted=rows<{id:string}>("SELECT id FROM assistant_sessions WHERE status='running'");
  db.prepare("UPDATE assistant_sessions SET status='attention',pending=NULL,version=version+1,updated_at=? WHERE status='running'").run(now());
  const get=(id:string)=>{const s=row<AssistantSession>('SELECT * FROM assistant_sessions WHERE id=? AND archived_at IS NULL AND deleted_at IS NULL',id);if(!s)throw new Error('对话不存在或已归档/删除，请先恢复');const task=deliveries.current(id);return {...s,task_id:task?.id??null,taskLimits:task?.taskLimits};};
  function assertSession(s:AssistantSession){if(get(s.id).version!==s.version)throw Object.assign(new Error('扫描期间会话已变化，请刷新后重试'),{code:'SESSION_CHANGED'});}
  function event(id:string,role:string,kind:string,body:unknown){
    const saved=db.prepare('INSERT INTO assistant_events(session_id,role,kind,body,created_at) VALUES (?,?,?,?,?)').run(id,role,kind,JSON.stringify(body),now());
    changedStream(id);
    return saved;
  }
  for(const s of interrupted)event(s.id,'system','restart_interrupted',{content:'服务重启中断了运行。请检查记录中的进程、委派与工具结果；不会自动重放未确认操作。'});
  function update(id:string,status:string){db.prepare('UPDATE assistant_sessions SET status=?,version=version+1,updated_at=? WHERE id=?').run(status,now(),id);changedStream(id);}
  function eventPage(id:string,before?:unknown){get(id);const cursor=before===undefined?Number.MAX_SAFE_INTEGER:Number(before);if(!Number.isSafeInteger(cursor)||cursor<1)throw new Error('历史游标无效');const events=outputs.history(id,rows<Event>('SELECT * FROM assistant_events WHERE session_id=? AND id<? ORDER BY id DESC LIMIT 100',id,cursor).reverse());const first=events[0]?.id;return {events,previousEventId:first&&row('SELECT id FROM assistant_events WHERE session_id=? AND id<? LIMIT 1',id,first)?first:null};}
  function contract(s:AssistantSession):VerificationContract|null {const saved=row<{body:string}>("SELECT e.body FROM assistant_events e JOIN assistant_sessions s ON s.id=e.session_id WHERE s.project_id=? AND e.kind='verification_contract' ORDER BY e.id DESC LIMIT 1",s.project_id);return saved?JSON.parse(saved.body):null;}
  async function projectJob(projectId:string,operation:string,args:unknown[]){const root=deps.projectRoot?.(projectId),result=await projectIo(operation,args);if(root!==deps.projectRoot?.(projectId))throw new Error('扫描期间项目路径已变化，请重新检查');return result;}
  const currentFingerprint=async (projectId:string)=>deps.projectRoot?(await projectJob(projectId,'verificationFingerprint',[deps.projectRoot(projectId),contract({project_id:projectId} as AssistantSession)])):deps.fingerprint(projectId);
  /**
   * verificationState - 计算当前会话的可信验收状态
   * @param s - 当前会话
   * @returns 包含 verificationStatus（verified/failed/unverified/needs_review/not_required）和检查证据的对象
   * 设计意图：通过比对代码指纹、契约版本和检查证据，判断交付是否通过验收
   */
  async function verificationState(s:AssistantSession){
    const c=contract(s);if(!s.needs_verification)return {verificationStatus:'not_required',contract:c,checks:[]};
    if(!c||!deps.projectRoot)return {verificationStatus:'needs_review',contract:c,checks:[]};
    try{if(!(await projectJob(s.project_id,'contractCurrent',[deps.projectRoot(s.project_id),c])))return {verificationStatus:'needs_review',contract:c,checks:[],reason:'验收契约或冻结文件已改变，必须重新批准'};}catch{return {verificationStatus:'needs_review',contract:c,checks:[],reason:'无法核对验收契约'};}
    const lastContract=row<{id:number}>("SELECT MAX(e.id) AS id FROM assistant_events e JOIN assistant_sessions s ON s.id=e.session_id WHERE s.project_id=? AND e.kind='verification_contract'",s.project_id)?.id??0;
    const lastWrite=rows<{id:number;body:string}>("SELECT e.id,e.body FROM assistant_events e JOIN assistant_sessions p ON p.id=e.session_id WHERE p.project_id=? AND e.kind='tool_started' ORDER BY e.id DESC",s.project_id).find(e=>{const body=JSON.parse(e.body),name=String(body.tool);return body.changesWorkspace||name.startsWith('mcp_')||registry(s).get(name)?.changesWorkspace;})?.id??0;
    const revision= row<{id:number}>("SELECT MAX(id) AS id FROM assistant_events WHERE session_id=? AND kind IN ('task_started','delivery_changes_requested')",s.id)?.id??0;
    const evidence=rows<{id:number;body:string}>("SELECT id,body FROM assistant_events WHERE session_id=? AND kind='verification_evidence' ORDER BY id DESC",s.id).filter(e=>e.id>Math.max(lastWrite,lastContract,revision)).map(e=>JSON.parse(e.body));
    let fingerprint:string;try{fingerprint=(await currentFingerprint(s.project_id));}catch{return {verificationStatus:'needs_review',contract:c,checks:[],reason:'当前代码超出完整核对范围或不可读取'};}
    const checks=c.checks.map(check=>evidence.find(e=>e.checkId===check.id));
    const current=checks.map(e=>e&&e.checkContractVersion===c.version&&e.projectFingerprint===fingerprint?e:null);
    return {verificationStatus:current.every(e=>e?.passed===true)?'verified':current.some(e=>e?.unknown||e?.verificationStatus==='running')?'unknown':current.some(e=>e?.passed===false)?'failed':'unverified',contract:c,checks:current};
  }
  const deliveries=createAssistantDelivery(deps,{root:deps.projectRoot,verification:async s=>(await verificationState(get(s.id))),admit:s=>admitReview(get(s.id)),artifacts:s=>contract(get(s.id))?.npm?.artifacts??[],fingerprint:async s=>(await currentFingerprint(s.project_id))});
  function admitReview(s:AssistantSession,finishing=false){
    if((!finishing&&(busy.has(s.id)||s.status==='running'))||s.child_session_id||['waiting_user','waiting_agents'].includes(s.status)||[...unsavedSafety.keys()].some(id=>get(id).project_id===s.project_id))throw new Error('项目仍在执行或安全状态未确认，不能审阅确认');
    deps.commandState?.(s,'write');
    const conflict=rows<{id:string;status:string;uncertain:number}>("SELECT s.id,s.status,(COALESCE((SELECT MAX(id) FROM assistant_events WHERE session_id=s.id AND kind IN ('restart_interrupted','process_unknown','stopped')),0)>COALESCE((SELECT MAX(id) FROM assistant_events WHERE session_id=s.id AND kind='resumed'),0)) AS uncertain FROM assistant_sessions s WHERE s.project_id=?",s.project_id).find(other=>other.uncertain||(!finishing||other.id!==s.id)&&(busy.has(other.id)||['running','waiting_agents'].includes(other.status)));if(conflict)throw new Error('本项目存在活跃或未核对操作，请先检查后继续');
  }
  function redactPending(p:Record<string,unknown>){return p.kind==='approval'?{...p,args:redact(p.args,false)}:p;}
  // attention 的原因只从已有记录派生（重启中断 / 待批准 / 检查失败），不新增状态字段；
  // 任何一次 resumed 都会重置前两种原因，避免恢复后仍挂着旧解释。
  function attentionReason(s:Pick<AssistantSession,'id'|'status'|'pending'>){
    if(s.status!=='attention')return null;
    if(s.pending&&object(JSON.parse(s.pending)).kind==='approval')return 'approval';
    const marks=row<{restart:number|null;rejected:number|null;resumed:number|null}>(`SELECT
      (SELECT MAX(id) FROM assistant_events WHERE session_id=? AND kind='restart_interrupted') restart,
      (SELECT MAX(id) FROM assistant_events WHERE session_id=? AND kind='completion_rejected') rejected,
      (SELECT MAX(id) FROM assistant_events WHERE session_id=? AND kind='resumed') resumed`,s.id,s.id,s.id)!;
    if((marks.restart??0)>(marks.resumed??0))return 'restart';
    if((marks.rejected??0)>(marks.resumed??0))return 'check_failed';
    return null;
  }
  function completionReview(s:AssistantSession){
    if(s.status!=='attention'||s.pending||s.child_session_id||unsavedSafety.has(s.id)||effects.pending(s.id)||unconfirmedRecovery(s.id))return null;
    const latest=row<{id:number;kind:string;body:string}>(`SELECT id,kind,body FROM assistant_events WHERE session_id=?
      AND kind IN ('completion_rejected','delivery_summary','message','resumed','model_retry_requested','tool_result','tool_loop_stopped','knowledge_scope_changed','error','delegation_blocked')
      ORDER BY id DESC LIMIT 1`,s.id);
    if(latest?.kind!=='completion_rejected')return null;
    const failure=JSON.parse(latest.body);
    if(failure.verificationStatus==='unknown')return null;
    const baseline=row<{reason:string}>(`SELECT json_extract(body,'$.reason') AS reason FROM assistant_events WHERE session_id=? AND kind='task_baseline_limited'
      AND id>(SELECT COALESCE(MAX(id),0) FROM assistant_events WHERE session_id=? AND kind IN ('message','resumed','model_retry_requested'))
      AND EXISTS(SELECT 1 FROM assistant_events e WHERE e.session_id=? AND e.kind='completion_unobserved' AND e.id>assistant_events.id AND e.id<?)
      ORDER BY id DESC LIMIT 1`,s.id,s.id,s.id,latest.id);
    return baseline?.reason ?? failure.reason ?? failure.error ?? '缺少可信检查证据';
  }
  async function details(id:string){
    for(let attempt=0;attempt<2;attempt++){
    const wasBusy=busy.has(id);let s=get(id),verification=await verificationState(s),review=await deliveries.state(s,verification);const fresh=get(id),changed=fresh.version!==s.version||wasBusy!==busy.has(id);
    if(changed&&!attempt)continue;
    if(changed){s=fresh;verification={verificationStatus:s.needs_verification?'not_run':'not_required',contract:contract(s),checks:[]};review={...review,task:deliveries.current(id),latestDelivery:null,baselineReady:false};}
    const liveAnswer=changed?undefined:visibleAnswer(s);
    const chatRecoveryAvailable=!changed&&recoverableChat(s),modelBlocked=s.status==='attention'&&modelConfigurationBlocked(id);
    // 模型故障详情：认证/配置阻塞时按原口径给出，其它可恢复模型故障同样给出，供界面合并成一处提示。
    const modelDetail=modelBlocked?modelConfigurationDetail(id):(!changed&&modelFailureDetail(id))||null;
    return {...s,todos:sessionTodos(db,s),streamVersion:1,...(chatRecoveryAvailable?{chatRecoveryAvailable}:{}),...(liveAnswer?{liveAnswer}:{}),workMode:s.work_mode,...projection.settings(id),optimizationMode:saving(id)?'saving':'standard',status:unsavedSafety.has(id)?'attention':s.status,modelConfigurationBlocked:modelBlocked,...(modelDetail?{modelConfigurationDetail:modelDetail}:{}),streamRetryAvailable:!changed&&streamRetryAvailable(s),turnToolsStarted:!changed&&turnToolsStarted(id),recoveryRequired:unconfirmedRecovery(id),attentionReason:attentionReason(s),completionReview:completionReview(s),childAttention:childAttention(s)??projectAttention(s),verification:verification.verificationStatus==='verified'?s.verification:null,...verification,independentActive:reviews.has(id),independentReports:rows<{body:string}>("SELECT body FROM assistant_events WHERE session_id=? AND kind='independent_review' AND json_extract(body,'$.taskId')=? ORDER BY id DESC LIMIT 12",id,review.task?.id??'').map(r=>JSON.parse(r.body)),acceptanceStatus:review.latestDelivery?.status==='accepted'?'accepted':'not_accepted',review,capabilities:commandCapabilities(),bot:deps.botInfo?.(s.bot_id??null)??null,runtimeSafety:unsavedSafety.has(id)?{persisted:false,error:unsavedSafety.get(id)}:null,pending:s.pending?redactPending(JSON.parse(s.pending)):null,workerInteractions:workerInteractions(s),busy:busy.has(id)||changed,limits:progress.settings(s.project_id),policy:deps.policy(s.project_id),policySource:deps.policyProvenance?.(s.project_id)??null,...eventPage(id),notes:notes(s.project_id)};
    }
    throw new Error('会话状态仍在变化，请刷新后重试');
  }
  function workerInteractions(s:Pick<AssistantSession,'project_id'|'child_session_id'|'status'>){
    return s.child_session_id&&s.status!=='stopped'?deps.workerInteractions?.(s.project_id,s.child_session_id)??[]:[];
  }
  function childAttention(s:Pick<AssistantSession,'child_session_id'>){
    if(!s.child_session_id)return null;
    try{
      const child=deps.child(s.child_session_id);if(child.status!=='attention')return null;
      const details=(child.details??{}) as {id?:string;tasks?:{id?:string;status?:string;failure?:string|null}[];autonomy?:{reason?:string|null};autonomyRecoveryFingerprint?:string|null};
      const task=details.tasks?.find(item=>item.id&&details.autonomy?.reason?.includes(item.id))??details.tasks?.find(item=>['failed','blocked','unknown','needs_revision','rejected','awaiting_approval','cancelled'].includes(String(item.status)));
      return {childSessionId:details.id??s.child_session_id,reason:String(details.autonomy?.reason??(task?.failure||(task?.status==='awaiting_approval'?'员工操作等待批准，请在协作进度中审阅':'员工流程需要处理，请在协作进度中检查任务和验收状态'))).slice(0,1200),taskId:task?.id??null,fingerprint:details.autonomyRecoveryFingerprint??null};
    }catch{return {childSessionId:s.child_session_id,reason:'员工流程状态暂时无法读取，请打开协作进度检查',taskId:null};}
  }
  function projectAttention(s:Pick<AssistantSession,'project_id'|'child_session_id'>){
    if(!deps.attentionSession)return null;
    try{const attention=deps.attentionSession(s.project_id,s.child_session_id),employeeId=attention?deps.taskRepair?.(s.project_id,attention.taskId)??null:null;return attention?{...attention,autoRepair:!!employeeId,employeeId}:null;}catch{return null;}
  }
  function desktopWorkerRequests(){
    const sessions=rows<Pick<AssistantSession,'id'|'project_id'|'child_session_id'|'status'>>(`
      SELECT id,project_id,child_session_id,status FROM assistant_sessions
      WHERE archived_at IS NULL AND deleted_at IS NULL AND child_session_id IS NOT NULL AND status<>'stopped'`);
    return sessions.flatMap(s=>workerInteractions(s).map(item=>({
      projectId:s.project_id,sessionId:s.id,interactionId:item.id,kind:item.kind,employee:item.employee,
    })));
  }
  function list(projectId:string,attention=false,botId?:string|null){
    const scoped=botId!==undefined&&botId!==null;
    if(!attention)return scoped
      ? rows<AssistantSession>('SELECT id,title,status,version,updated_at,bot_id FROM assistant_sessions WHERE project_id=? AND bot_id=? AND archived_at IS NULL AND deleted_at IS NULL ORDER BY updated_at DESC LIMIT 100',projectId,botId)
      : rows<AssistantSession>('SELECT id,title,status,version,updated_at,bot_id FROM assistant_sessions WHERE project_id=? AND archived_at IS NULL AND deleted_at IS NULL ORDER BY updated_at DESC LIMIT 100',projectId);
    const sessions=rows<Pick<AssistantSession,'id'|'title'|'status'|'project_id'|'child_session_id'|'bot_id'> & {pendingKind:string|null}>(`
      SELECT id,title,status,project_id,child_session_id,bot_id,json_extract(pending,'$.kind') AS pendingKind
      FROM assistant_sessions WHERE project_id=? ${scoped?'AND bot_id=?':''} AND archived_at IS NULL AND deleted_at IS NULL
      ORDER BY updated_at DESC,rowid DESC`,...(scoped?[projectId,botId]:[projectId]));
    return sessions.flatMap(s=>{
      const action=unsavedSafety.has(s.id)||s.status==='attention'?(modelConfigurationBlocked(s.id)?'model_config':'inspect')
        :s.status==='waiting_user'&&s.pendingKind?(s.pendingKind==='approval'?'approve':'answer')
        :s.status==='completed'&&!busy.has(s.id)&&deliveries.hasUnreviewedCodeDelivery(s.id)?'review':null;
      return [
        ...(action?[{id:s.id,title:s.title,action}]:[]),
        ...workerInteractions(s).map(item=>({
          id:s.id,title:s.title,action:item.kind==='approval'?'worker_approve':'worker_answer',
          interactionId:item.id,employee:item.employee,
        })),
      ];
    });
  }
  function modelConfigurationBlocked(id:string){
    const latest=row<{kind:string;modelConfiguration:number|null;error:string|null}>(`SELECT kind,json_extract(body,'$.modelConfiguration') AS modelConfiguration,json_extract(body,'$.error') AS error
      FROM assistant_events WHERE session_id=? AND kind IN ('error','process_unknown','restart_interrupted','stopped','resumed','message') ORDER BY id DESC LIMIT 1`,id);
    return !unsavedSafety.has(id)&&latest?.kind==='error'&&(latest.modelConfiguration===1||
      latest.modelConfiguration===null&&/^模型服务返回 HTTP (?:401|403)\b/.test(latest.error??''))&&!unconfirmedRecovery(id);
  }
  function modelConfigurationDetail(id:string){
    const failure=row<{status:number|null;model:string|null;category:string|null}>(`SELECT json_extract(body,'$.status') AS status,json_extract(body,'$.model') AS model,json_extract(body,'$.fault.category') AS category
      FROM assistant_events WHERE session_id=? AND kind='error' ORDER BY id DESC LIMIT 1`,id),config=deps.modelConfig?.(id);
    return {status:failure?.status??null,failedModel:failure?.model??null,model:String(config?.model||failure?.model||''),followsManager:config?.followsManager??true,category:String(failure?.category??'configuration')};
  }
  /** 本轮（最后一条用户消息之后）是否真的启动过工具或副作用操作，供界面按事实说明，不猜用户措辞。 */
  function turnToolsStarted(id:string){
    const turn=row<{id:number}>("SELECT id FROM assistant_events WHERE session_id=? AND role='user' AND kind='message' ORDER BY id DESC LIMIT 1",id);
    if(!turn)return false;
    return Boolean(row("SELECT id FROM assistant_events WHERE session_id=? AND id>? AND kind IN ('tool_started','command_intent','file_edit_intent','delegation_result','process_unknown') LIMIT 1",id,turn.id));
  }
  // 免确认重试按事实判定：故障确实出自模型推理，且当前轮次从未启动工具、无未核对进程或副作用；
  // 用户明确要求写入或运行工程时仍保留逐次确认。
  function streamRetryAvailable(s:Pick<AssistantSession,'id'|'status'|'message_channel'|'pending'|'child_session_id'>){
    if(s.status!=='attention'||s.message_channel||s.pending||s.child_session_id||unsavedSafety.has(s.id)||effects.pending(s.id)||unconfirmedRecovery(s.id))return false;
    const latest=row<{kind:string;modelRetry:number|null;category:string|null}>(`SELECT kind,json_extract(body,'$.modelRetry') AS modelRetry,json_extract(body,'$.fault.category') AS category
      FROM assistant_events WHERE session_id=? AND kind IN ('error','process_unknown','restart_interrupted','stopped','resumed','message') ORDER BY id DESC LIMIT 1`,s.id);
    if(latest?.kind!=='error'||latest.modelRetry!==1)return false;
    if(!['protocol','transient','timeout'].includes(String(latest.category??'')))return false;
    const turn=row<{id:number;content:string;attachments:unknown}>("SELECT id,json_extract(body,'$.content') AS content,json_extract(body,'$.attachments') AS attachments FROM assistant_events WHERE session_id=? AND role='user' AND kind='message' ORDER BY id DESC LIMIT 1",s.id);
    if(!turn||turn.attachments||typeof turn.content!=='string'||writeIntent(turn.content))return false;
    return !row("SELECT id FROM assistant_events WHERE session_id=? AND id>? AND kind IN ('tool_started','process_unknown','command_intent','request','file_edit_intent','delegation_result') LIMIT 1",s.id,turn.id);
  }
  /** 最近一次错误来自模型推理时返回模型故障详情，供界面合并成同一处提示；否则返回 null。 */
  function modelFailureDetail(id:string){
    const latest=row<{kind:string;modelFault:number|null}>(`SELECT kind,json_extract(body,'$.modelFault') AS modelFault FROM assistant_events WHERE session_id=? ORDER BY id DESC LIMIT 1`,id);
    return latest?.kind==='error'&&latest.modelFault===1?modelConfigurationDetail(id):null;
  }
  function unconfirmedRecovery(id:string){
    const latest=row<{kind:string}>("SELECT kind FROM assistant_events WHERE session_id=? AND kind IN ('restart_interrupted','process_unknown','stopped','resumed') ORDER BY id DESC LIMIT 1",id);
    return !!latest&&latest.kind!=='resumed';
  }
  function notes(projectId:string){return memory.list(projectId);}
  function remember(projectId:string,title:unknown,content:unknown,source='agent',kind='project',evidence:number|null=null){return memory.save(projectId,{title,content,kind,evidence},source);}
  /** 不传 bot 时落到默认 Bot；测试或旧调用方没有注册表时保留空值。 */
  function resolveBot(value:unknown){
    if(value!==undefined&&value!==null&&value!==''){const id=String(value);return deps.assertBot?deps.assertBot(id):id;}
    return deps.defaultBot?.()??null;
  }
  async function create(input:Record<string,unknown>){const projectId=text(input.projectId??deps.defaultProject?.(),100);if(!row('SELECT id FROM projects WHERE id=?',projectId))throw new Error('项目不存在');const id=randomUUID(),botId=resolveBot(input.botId??input.bot_id);db.prepare('INSERT INTO assistant_sessions(id,project_id,title,status,bot_id,started_at,updated_at) VALUES (?,?,?,?,?,?,?)').run(id,projectId,'新对话','idle',botId,now(),now());deps.onCreated?.(id);return (await details(id));}
  function createChannelSession(projectId:string,channel:ExternalChannel){
    const id=randomUUID();
    db.prepare('INSERT INTO assistant_sessions(id,project_id,title,status,message_channel,bot_id,started_at,updated_at) VALUES (?,?,?,?,?,?,?,?)')
      .run(id,projectId,'新对话','idle',channel,resolveBot(undefined),now(),now());
    deps.onCreated?.(id);
    return id;
  }
  function recordSafety(id:string,error:unknown,resource:string){
    try{event(id,'system','process_unknown',{resource,error:safeError(error),fault:classifyFault(error,{sideEffects:true})});update(id,'attention');}
    catch(recordError){unsavedSafety.set(id,safeError(error));try{update(id,'attention');}catch(stateError){console.error('安全状态未可靠保存：'+safeError(stateError));}console.error('安全事件未可靠保存：'+safeError(recordError));}
  }
  function kick(id:string){void run(id).catch(error=>{try{
    if(error?.code==='COMMAND_LIFECYCLE_UNKNOWN')recordSafety(id,error,error instanceof CommandSafetyError?error.resource:'command_operation');
    else if(error?.code==='MODEL_CLEANUP_UNKNOWN')recordSafety(id,error,'model_transport');
    else if(error?.code==='INFERENCE_ACCOUNTING_UNKNOWN')recordSafety(id,error,'inference_accounting');
    else if(effects.pending(id)||classifyFault(error).strategy==='review'){recordSafety(id,error,'failure_recovery');}
    else if(get(id).status==='running'){
      const fault=classifyFault(error),message=safeError(error);
      const modelConfiguration=error instanceof FaultError&&['authentication','configuration'].includes(fault.category),status=Number(message.match(/\bHTTP (\d{3})\b/)?.[1])||null;
      // 模型故障与「是否可直接重试」按事实落档，界面据此合并成一处提示，无需再猜措辞。
      const modelFault=!!error&&typeof error==='object'&&modelFailures.has(error),modelRetry=modelFault&&modelFailures.get(error)===true;
      event(id,'system','error',{error:message,fault,modelConfiguration,...(modelFault?{modelFault:1,modelRetry:modelRetry?1:0}:{}),...(modelConfiguration||modelFault||status===401||status===403?{status,model:deps.modelConfig?.(id)?.model??null}:{})});update(id,'attention');
    }
  }catch(recordError){recordSafety(id,recordError,'recovery_state');}});}
  async function reviewDelivery(id:string,input:Record<string,unknown>){
    const s=get(id);
    if(input.action==='stop_review'){
      const review=reviews.get(id);
      if(!review)throw new Error('没有进行中的独立审查');
      review.controller.abort();
      if(get(id).status==='running')await stop(id);
      return details(id);
    }
    if(input.action!=='independent'){
      if(reviews.has(id))throw new Error('请先停止独立审查');
      await deliveries.decide(s,input);return details(id);
    }
    const stopSignal=deps.globalStop?.signal();
    const receipt=deliveries.independentRequest(s,input);
    if(receipt.replay)return details(id);
    const starting=startingReviews.get(id);
    if(starting?.requestId===receipt.requestId){
      if(Object.entries(receipt.params).some(([key,value])=>starting.params[key]!==value))throw new Error('重复请求内容不匹配');
      await starting.ready;return details(id);
    }
    if(reviews.has(id))throw new Error('请先停止独立审查');
    const review=new IndependentReview({
      current:async()=>{
        const session=get(id);admitReview(session);
        if(session.message_channel||session.status!=='completed')throw new Error('仅支持已完成的主对话交付');
        const {latestDelivery}=await deliveries.state(session);
        if(get(id).version!==session.version)throw new Error('会话版本已变化');
        return {delivery:latestDelivery,version:session.version};
      },
      developers:task=>rows<{model:string}>("SELECT DISTINCT model FROM model_token_usage WHERE session_id=? AND task_id=? AND purpose IN ('assistant_loop','format_repair')",id,task).map(r=>r.model),
      developer:()=>deps.modelConfig?.(id).model??'',
      infer:(prompt,model,signal)=>deps.infer(s.project_id,prompt,signal,id,'independent_review',undefined,undefined,undefined,model),
      revise:async(d,version,comment)=>{
        await deliveries.decide(get(id),{version,deliveryId:d.id,deliveryVersion:d.version,requestId:randomUUID(),action:'request_changes',comment});
        review.controller.signal.throwIfAborted();
        if(get(id).version!==version+1)throw new Error('返工前会话已变化');
        await message(id,{content:'请核实本任务保存的独立审查意见，仅修复属实的中高严重度缺陷。重新运行可信检查并交付，有异议请暂停询问。'},review);
      },
      status:()=>busy.has(id)?'running':get(id).status,
      record:data=>event(id,'system','independent_review',data),
    },input);
    const abortReview=()=>review.controller.abort();
    const finishReview=deps.globalStop?.trackReview(id);
    const releaseReview=()=>{
      finishReview?.();
      stopSignal?.removeEventListener('abort',abortReview);
      reviews.delete(id);
    };
    stopSignal?.addEventListener('abort',abortReview,{once:true});
    reviews.set(id,review);
    // 准入检查期间共享同一次校验，首个推理请求发出前先持久化回执。
    const ready=review.initial().then(initial=>{
      stopSignal?.throwIfAborted();
      receipt.save();
      void review.run(initial).finally(()=>{releaseReview();changedStream(id);}).catch(error=>recordSafety(id,error,'independent_review'));
    });
    startingReviews.set(id,{...receipt,ready});
    try{await ready;}catch(error){releaseReview();throw error;}
    finally{startingReviews.delete(id);}
    return details(id);
  }
  async function message(id:string,input:Record<string,unknown>,review?:IndependentReview){
    deps.globalStop?.assertOpen();
    const envelope=await webAdapter.normalize({sessionId:id,body:input});
    if(reviews.get(id)!==review)throw new Error('请先停止独立审查再发送消息');
    review?.controller.signal.throwIfAborted();
    if(!envelope)throw new Error('消息格式无效');
    await acceptMessage(id,envelope,assistantLimits(input.taskLimits));
    return await details(id);
  }

  function deferredChat(id:string){
    const task=deliveries.current(id);
    if(!task)return false;
    const baseline=row<{kind:string}>(`SELECT kind FROM assistant_events WHERE session_id=?
      AND kind IN ('task_baseline_deferred','task_baseline_required','task_baseline','task_baseline_limited')
      AND json_extract(body,'$.taskId')=? ORDER BY id DESC LIMIT 1`,id,task.id);
    return baseline?.kind==='task_baseline_deferred'&&!row(`SELECT id FROM assistant_events WHERE session_id=? AND id>? AND kind='tool_started' AND (
      json_extract(body,'$.changesWorkspace')=1 OR json_extract(body,'$.tool') IN ('run_command','verify','run_check','delegate','delegate_subagent')) LIMIT 1`,id,task.startedEventId);
  }
  // 旧版把纯咨询的扫描失败写成了待验收。仅在原任务的完整记录能解释该标记时恢复。
  // 只允许内置文件查询，审批、写入、真实基线、交付反馈和恢复异常仍按工程流程处理。
  function recoverableChat(s:AssistantSession){
    if(s.status!=='attention'||!s.needs_verification||s.verification||s.message_channel||s.child_session_id||s.pending||
       busy.has(s.id)||unsavedSafety.has(s.id)||effects.pending(s.id)||contract(s))return false;
    const task=deliveries.current(s.id);
    if(!task)return false;
    const history=rows<{kind:string;body:string}>(`SELECT kind,CASE WHEN kind IN ('message','completion_rejected','completion_unobserved','task_baseline_limited') THEN body
      WHEN kind IN ('tool_started','tool_result') THEN json_object('tool',json_extract(body,'$.tool'),'changesWorkspace',json_extract(body,'$.changesWorkspace')) ELSE '{}' END AS body
      FROM assistant_events WHERE session_id=? AND id>? AND kind!='verification_notice' ORDER BY id`,s.id,task.startedEventId);
    if(history[0]?.kind!=='message'||history.at(-1)?.kind!=='answer')return false;
    let limited=false,unobserved=false,rejected=false;
    for(const e of history){
      switch(e.kind){
        case 'message':{
          const {content,attachments}=JSON.parse(e.body);
          if(attachments||typeof content!=='string'||!ordinaryChat(content))return false;
          if(e===history[0]&&content.slice(0,4000).trim()!==task.description)return false;
          limited=false;rejected=false;
          break;
        }
        case 'tool_started':case 'tool_result':{
          const {tool,changesWorkspace}=JSON.parse(e.body);
          if(changesWorkspace||!['list_files','read_file','search_files'].includes(tool))return false;
          break;
        }
        case 'activity':break;
        case 'task_baseline_limited':limited=JSON.parse(e.body).taskId===task.id;break;
        case 'completion_unobserved':unobserved=limited&&JSON.parse(e.body).taskId===task.id;break;
        case 'completion_rejected':{
          const failure=JSON.parse(e.body);
          if(!limited||!unobserved||failure.verificationStatus!=='needs_review'||failure.contract)return false;
          rejected=true;break;
        }
        case 'task_baseline_deferred':case 'task_baseline_required':case 'context_budget':case 'memory_recalled':
        case 'delivery_record':case 'delivery_summary':case 'answer':break;
        default:return false;
      }
    }
    return rejected;
  }
  function restoreChat(s:AssistantSession){
    event(s.id,'system','task_baseline_deferred',{taskId:s.task_id,reason:'旧版误将问答或文件阅读当成工程任务，原任务未执行副作用操作'});
    db.prepare('UPDATE assistant_sessions SET needs_verification=0 WHERE id=?').run(s.id);
  }
  async function acceptMessage(id:string,envelope:MessageEnvelope,limits?:TaskLimits){
    const s=get(id), requestId=envelope.id;
    if((s.message_channel??'web')!==envelope.channel)throw new ToolError('CHANNEL_SCOPE','请通过原渠道发送消息','correct_input',{},403);
    const {content:messageText,attachments}=verifyMessageParts(envelope.parts);
    const content=messageText || '〔已添加附件〕';
    const fingerprint=messageFingerprint(messageText,envelope.parts);
    const contentHash=limits?createHash('sha256').update(fingerprint+JSON.stringify(limits)).digest('hex'):fingerprint;
    const textFormat=envelope.parts.some(part=>part.kind==='text'&&part.format==='markdown')?'markdown':null;
    if(typeof requestId==='string'){
      const previous=row<{content_hash:string}>("SELECT content_hash FROM assistant_message_requests WHERE session_id=? AND request_id=?",id,requestId);
      if(previous){if(previous.content_hash!==contentHash)throw new ToolError('MESSAGE_REQUEST_CONFLICT','同一消息请求 ID 不能用于不同内容','correct_input',{},409);return;}
    }
    if(unsavedSafety.has(id))throw new Error('命令安全状态未可靠保存，请检查后恢复');if(effects.pending(id))throw new Error('本会话有副作用结果尚未核对，请先检查后继续');if(!s.message_channel)deps.commandState?.(s,'message');if(s.status==='waiting_user')throw new Error('请先回答当前选择或拒绝当前操作');
    if(unconfirmedRecovery(id))throw new Error('请先检查原进程并点击“检查并继续”恢复会话，或新建对话；普通消息不会重放中断操作');
    if(s.child_session_id&&['completed','stopped'].includes(s.status))throw new Error('原委派尚未处理，请先检查');
    const nextTask=/^(?:下一任务|新任务)[：:]\s*([\s\S]+)$/.exec(content)?.[1];
    if(nextTask&&!s.message_channel)admitReview(s);
    const taskBefore=deliveries.current(id);
    if(limits&&(s.message_channel||(!nextTask&&taskBefore)))throw new Error('任务限制只能在新建主助手任务时指定');
    const chat=!s.message_channel&&!attachments.length&&!nextTask&&ordinaryChat(messageText);
    let savedMessageEventId=0;
    db.exec('SAVEPOINT assistant_message');try{
      if(chat&&recoverableChat(s))restoreChat(s);
      if(!s.message_channel&&nextTask){
        deliveries.start(s,text(nextTask,4000),limits);
        db.prepare('UPDATE assistant_sessions SET needs_verification=0,verification=NULL WHERE id=?').run(id);
      }else if(!s.message_channel&&!deliveries.current(id)&&!row("SELECT id FROM assistant_events WHERE session_id=? AND kind NOT IN ('verification_contract','optimization_changed') LIMIT 1",id))deliveries.start(s,content.slice(0,4000),limits);
      else if(limits)throw new Error('请通过下一任务设置限制');
      const saved=event(id,'user','message',{content,...(typeof requestId==='string'?{requestId}:{}),...(textFormat?{textFormat}:{}),
        ...(attachments.length?{attachments:media.save(id,attachments),mediaAvailability:'附件仅保存于本机，当前模型仅收到元数据'}:{}),
        ...(envelope.channel==='web'?{}:{channel:envelope.channel})});
      savedMessageEventId=Number(saved.lastInsertRowid);
      if(typeof requestId==='string')db.prepare('INSERT INTO assistant_message_requests VALUES (?,?,?,?,?)').run(id,requestId,contentHash,savedMessageEventId,now());
      db.prepare("UPDATE assistant_sessions SET title=CASE WHEN title='新对话' THEN ? ELSE title END,steps=0,status='running',version=version+1,started_at=?,updated_at=? WHERE id=?").run(content.slice(0,80),now(),now(),id);db.exec('RELEASE assistant_message');
    }catch(error){db.exec('ROLLBACK TO assistant_message;RELEASE assistant_message');throw error;}
    if(!s.message_channel){
      const turnInfo={turnId:`turn-${savedMessageEventId}`,messageEventId:savedMessageEventId,summary:content.slice(0,160),checkpointed:false};
      activeTurns.set(id,turnInfo);
      const task=deliveries.current(id);
      if(task){
        const deferred=taskBefore?.id===task.id&&deferredChat(id);
        if(chat&&taskBefore?.id!==task.id){
          event(id,'system','task_baseline_deferred',{taskId:task.id});
        }else if(!chat||!deferred){
          checkpointBeforeEffect(get(id));
          // 先撤销聊天凭据，避免旧推理在异步扫描期间切轮时沿用它。
          if(deferred)event(id,'system','task_baseline_required',{taskId:task.id});
          try{await deliveries.ensureBaseline(get(id));}catch(e){event(id,'system','task_baseline_limited',{taskId:task.id,reason:safeError(e)});}
        }
      }
    }
    if(!s.message_channel&&get(id).status==='running'&&memory.settings(s.project_id).enabled){
      const check=memory.decisions.context(s.project_id,messageText,id,false);
      if(check?.conflicts.length){
        request(id,{kind:'choice',question:'请核对项目决策差异（仅本轮，不修改项目记录）\n'+check.conflicts.join('\n'),options:['沿用项目决策','本轮按消息中的新值'],multiple:false});
        return;
      }
    }
    kick(id);
  }
  function request(id:string,pending:Record<string,unknown>){db.exec('SAVEPOINT assistant_request');try{db.prepare("UPDATE assistant_sessions SET pending=?,status='waiting_user',version=version+1,updated_at=? WHERE id=?").run(JSON.stringify({...pending,id:randomUUID()}),now(),id);event(id,'assistant','request',redactPending(pending));db.exec('RELEASE assistant_request');}catch(error){db.exec('ROLLBACK TO assistant_request;RELEASE assistant_request');throw error;}}
  function timeBudget(id:string){const s=get(id),remaining=Math.max(1,Date.parse(s.started_at)+progress.settings(s.project_id).maxMs-Date.now());return setTimeout(()=>{
    if(!['running','waiting_user'].includes(get(id).status))return;
    try{event(id,'system','tool_loop_stopped',{content:'达到本轮总执行时间预算，已请求中断；有副作用的未确认结果仍需检查',reason:'TOOL_TIME_BUDGET_EXCEEDED'});
    db.prepare('UPDATE assistant_sessions SET pending=NULL WHERE id=?').run(id);update(id,'attention');}catch(error){recordSafety(id,error,'time_budget');}finally{controllers.get(id)?.abort();}
  },remaining);}
  const execute = createToolExecution<AssistantSession>({
    store: deps, governance, progress, knowledge, get, registry, timeBudget, assertToolMode,
    signal: id => controllers.get(id)?.signal, event, update, dispatch: executeInner,
  });
  /**
   * executeInner - 工具执行的内层实现，处理具体工具的分发逻辑
   * @param id - 会话 ID
   * @param tool - 工具名称
   * @param args - 工具参数
   * @param approved - 是否已经用户批准
   * 设计意图：与 execute 分离，负责实际的工具路由、副作用记录、安全门禁等
   */
  async function executeInner(id:string,tool:string,args:Record<string,unknown>,approved=false){
    let s=get(id);const definition=registry(s).get(tool);if(!definition)throw new Error('工具未注册或尚未发现');try{registry(s).validate(tool,args);}catch(error){event(id,'tool','tool_result',{tool,ok:false,error:safeError(error),fault:classifyFault(new Error('参数无效'),{kind:'tool'})});return true;}const readonly=definition.readOnly;const policy=deps.policy(s.project_id);if(!readonly&&policy.mode==='read_only')throw new ToolError('TOOL_FORBIDDEN','项目只读，不允许此操作','request_owner',{},403);
    if(s.child_session_id&&!readonly&&!['remember','send_agent_message'].includes(tool))throw new Error('委派尚在执行；请使用 inspect_agents 和 send_agent_message 监督，不能同时修改项目或重复委派');
    const declined=rows<{body:string}>("SELECT body FROM assistant_events WHERE session_id=? AND kind='request_answer' AND id>(SELECT COALESCE(MAX(id),0) FROM assistant_events WHERE session_id=? AND role='user' AND kind='message')",id,id).some(e=>{const answer=JSON.parse(e.body);return answer.approved===false&&answer.tool===tool;});
    if(declined){event(id,'tool','tool_result',{tool,ok:false,error:'用户已拒绝本轮的此类操作，请改变方案或说明阻塞；用户发送新的指示后才可重新申请。'});return true;}
    if(!readonly&&effects.pendingProject(s.project_id))throw new CommandSafetyError('本项目有副作用结果尚未核对，不能通过新对话重复执行');
    if(!readonly&&tool!=='remember'){
      if([...unsavedSafety.keys()].some(id=>get(id).project_id===s.project_id))throw new CommandSafetyError('本项目安全状态未可靠保存，请检查后恢复');
      deps.commandState?.(s,'write');
      const other=rows<{id:string;status:string;uncertain:number}>("SELECT s.id,s.status,(COALESCE((SELECT MAX(id) FROM assistant_events WHERE session_id=s.id AND kind IN ('restart_interrupted','process_unknown')),0)>COALESCE((SELECT MAX(id) FROM assistant_events WHERE session_id=s.id AND kind='resumed'),0)) AS uncertain FROM assistant_sessions s WHERE s.project_id=? AND s.id<>?",s.project_id,id).find(s=>busy.has(s.id)||['running','waiting_agents'].includes(s.status)||s.uncertain);
      if(other)throw new Error(`本项目会话 ${other.id} 尚在执行或有未确认的进程；请先检查，避免多个主循环同时修改项目。只读对话仍可使用。`);
    }
    // full_access 不授予持续配置权限。只有完全匹配既有明确授权的只读查询可以复用。
    const persistentSetup=tool==='configure_agents'||tool==='configure_verification';
    const requiresApproval=persistentSetup||tool!=='remember'&&!readonly&&(policy.mode!=='full_access'||knowledge?.hasReference(id));
    if(requiresApproval&&approved!==true){
      if(tool==='configure_agents'&&policy.mode==='full_access'&&!knowledge?.hasReference(id)){
        const existing=deps.reuseAgentSetup?.(s.project_id,args);
        if(existing){event(id,'tool','tool_result',{tool,ok:true,result:existing,reused:true});return true;}
      }
      // 只有参数形状错误可以回到模型纠正（跨 worker 用 code 识别）；worker/IO、扫描上限、授权变化仍按原路径中止。
      // 转成既有 ToolError 后由 execute 统一返回 tool_result、记录 progress 与 audit。
      let verificationDraft:VerificationContract|undefined;
      try{verificationDraft=tool==='configure_verification'&&deps.projectRoot?await projectJob(s.project_id,'verificationContract',[deps.projectRoot(s.project_id),args]):undefined;}
      catch(error){if(!isVerificationInputError(error))throw error;throw new ToolError('INVALID_ARGUMENTS',safeError(error));}
      if(verificationDraft&&policy.mode==='full_access'&&!knowledge?.hasReference(id)&&verificationDraft.version===contract(s)?.version){
        assertSession(s);if(deps.policy(s.project_id).version!==policy.version)throw new Error('扫描期间项目权限已变化');
        event(id,'tool','tool_result',{tool,ok:true,result:verificationDraft,reused:true});
        return true;
      }
      const fingerprint=verificationDraft?.npm&&deps.projectRoot?await projectJob(s.project_id,'verificationFingerprint',[deps.projectRoot(s.project_id),verificationDraft]):await currentFingerprint(s.project_id);
      assertSession(s);if(deps.policy(s.project_id).version!==policy.version)throw new Error('扫描期间项目权限已变化');
      request(id,{kind:'approval',tool,args,toolDescription:definition.description,toolVersion:definition.version,policyVersion:policy.version,fingerprint,verificationDraft,question:tool==='configure_verification'?'批准以下固定 Node 验收检查和可修改范围？范围外的项目文件将冻结，变化后须重新批准；技术验证不等于正式验收。':tool==='configure_agents'?'允许为本项目启用以下 Agent、授予管理者与员工完全访问，并持续运行列出的验收命令及最多两次返工？这是持续项目授权，可在协作设置撤销；不授予额外费用额度。':'允许本次操作？批准仅适用于下列参数，不更改项目权限。'});return false;}

    if(tool==='remember'&&sensitiveMemory(JSON.stringify(args))){event(id,'tool','tool_result',{tool,ok:false,error:'敏感内容不可写入记忆，参数未记录'});return true;}
    let memoryEvidence:number|null=null;
    if(tool==='remember'){
      const latest=row<{id:number;body:string}>("SELECT id,body FROM assistant_events WHERE session_id=? AND role='user' AND kind='message' ORDER BY id DESC LIMIT 1",id),user=latest?String(JSON.parse(latest.body).content):'',evidence=String(args.evidence??'');
      const explicit=/记住|偏好|约定|以后|始终|总是|纠正|习惯|不要|remember|prefer|always|convention|from now on/i.test(user)&&user.includes(evidence);
      const experience=args.kind==='reference'?rows<{id:number;body:string}>("SELECT id,body FROM assistant_events WHERE session_id=? AND kind='tool_result' AND json_extract(body,'$.tool') NOT IN ('read_todos','write_todos') ORDER BY id DESC LIMIT 5",id).find(e=>e.body.includes(evidence)):undefined;
      memoryEvidence=explicit?latest?.id??null:experience?.id??null;
      if(!evidence||(!explicit&&!experience)){event(id,'tool','tool_result',{tool,ok:false,error:'只保存有本轮明确约定或已观察工具证据的主题记忆；未保存普通对话'});return true;}
    }
    if(!readonly||definition.changesWorkspace){
      checkpointBeforeEffect(s);
      try{
        const baseline=await deliveries.ensureBaseline(s);
        if(deps.projectRoot&&!s.message_channel&&!baseline)throw new Error('没有可核对的项目任务，请开始新任务');
      }catch(error){
        if(get(id).version!==s.version||controllers.get(id)?.signal.aborted)throw error;
        const reason=safeError(error);
        event(id,'system','task_baseline_limited',{taskId:s.task_id,reason});
        event(id,'tool','completion_rejected',{error:reason,verificationStatus:'needs_review'});
        event(id,'assistant','answer',{content:'无法确认项目当前状态，已暂停，未执行这次操作。'});
        update(id,'attention');return false;
      }
    }
    const effectFingerprint=async ()=>tool.startsWith('mcp_')||!definition.changesWorkspace&&tool!=='run_check'?'host_metadata':(await currentFingerprint(s.project_id));
    const beforeEffect=!readonly?await effectFingerprint():undefined;assertSession(s);if(controllers.get(id)?.signal.aborted||deps.policy(s.project_id).version!==policy.version)throw new Error('扫描期间执行授权已变化');
    const receipt=!readonly?effects.begin(id,s.task_id??undefined,tool,args,beforeEffect!,String(definition.version??'builtin')+':'+policy.version+(tool==='run_check'?':'+contract(s)?.version:'')):null;
    if(receipt?.reused){event(id,'tool','tool_result',{tool,ok:true,result:receipt.result,operationId:receipt.id,reused:true});event(id,'system','operation_reused',{content:'该操作已有已确认结果，已复用记录，未再次执行：'+tool,operationId:receipt.id});return true;}
    const controller=controllers.get(id)!;assertSession(s);if(controller.signal.aborted||deps.policy(s.project_id).version!==policy.version)throw new Error('扫描期间执行授权已变化');event(id,'assistant','tool_started',{tool,args:redact(args),taskId:s.task_id,changesWorkspace:definition.changesWorkspace===true});
    let diagnosticBefore:string|undefined;if(!s.needs_verification&&['run_command','verify'].includes(tool)){try{diagnosticBefore=(await currentFingerprint(s.project_id));}catch{}}
    if(tool==='run_check')db.prepare('UPDATE assistant_sessions SET needs_verification=1 WHERE id=?').run(id);
    if(definition.changesWorkspace)db.prepare('UPDATE assistant_sessions SET needs_verification=1,verification=NULL WHERE id=?').run(id);
    const toolAccessVersion=governance.get(s.project_id).version;
    const guard=setInterval(()=>{if(governance.get(s.project_id).version!==toolAccessVersion)controller.abort();if(tool!=='configure_agents'&&deps.policy(s.project_id).version!==policy.version)controller.abort();},200);
    try{
      const result=await dispatchToolCall({
        id,session:s,tool,args,approved,definition,readonly,controller,policy,deps,db,now,event,update,getSession:()=>get(id),projectJob,currentFingerprint,contract,assertSession,
        catalog:()=>modelTools(s),saving,outputs,memory,remember,memoryEvidence,safeError,
        governanceCheck:(projectId,item,values)=>governance.check(projectId,'apix',item,values),
      });
      if(diagnosticBefore&&!controller.signal.aborted&&get(id).status==='running'){
        const r=object(result);if(typeof r.exitCode==='number'&&r.unknown===false&&r.timedOut===false&&r.aborted===false&&(await currentFingerprint(s.project_id))===diagnosticBefore)db.prepare('UPDATE assistant_sessions SET needs_verification=0,verification=NULL WHERE id=?').run(id);
      }
      const unsafe=!!(result&&typeof result==='object'&&(('unknown' in result&&result.unknown)||('sideEffectsNeedReview' in result&&result.sideEffectsNeedReview)));
      try{const saved=event(id,'tool','tool_result',{tool,ok:true,result,operationId:receipt?.id});if(receipt&&!unsafe)effects.complete(receipt.id,Number(saved.lastInsertRowid),(await effectFingerprint()));}catch(error){if(['run_command','verify','run_check'].includes(tool))throw new CommandSafetyError('命令结果事件未可靠保存：'+safeError(error));throw error;}
      if(unsafe){recordSafety(id,new CommandSafetyError('命令停止情况或部分副作用待核对，必须检查后恢复'),'command_operation');return false;}
      if(get(id).status!=='running')return false;
      if(tool!=='configure_agents'&&deps.policy(s.project_id).version!==policy.version)throw new Error('执行期间项目权限已变化，请检查后恢复');
      if(result&&typeof result==='object'&&'unknown' in result&&result.unknown)throw new Error('子进程停止情况未知，请检查进程后恢复，不能自动重试');
      if((tool==='delegate'||tool==='delegate_subagent')&&result&&typeof result==='object'&&'childSessionId' in result){const childId=String(result.childSessionId);const digest=createHash('sha256').update(JSON.stringify(deps.child(childId).details)).digest('hex');db.prepare("UPDATE assistant_sessions SET status='waiting_agents',child_session_id=?,version=version+1 WHERE id=?").run(childId,id);db.prepare('INSERT INTO assistant_supervision VALUES (?,?,?,0) ON CONFLICT(session_id) DO UPDATE SET digest=excluded.digest,last_wake_at=excluded.last_wake_at,wakes=0').run(id,digest,Date.now());return false;}
      return true;
    }catch(error){if((error as {code?:string})?.code==='COMMAND_LIFECYCLE_UNKNOWN')throw error;const fault=classifyFault(error,{kind:'tool',sideEffects:!readonly||tool.startsWith('mcp_')});event(id,'tool','tool_result',{tool,ok:false,error:safeError(error),operationId:receipt?.id,fault});if(fault.strategy==='review'&&receipt){recordSafety(id,error,receipt.id);return false;}if(receipt&&error instanceof PreflightError)effects.rejectPreflight(receipt.id);if(get(id).status!=='running')return false;
      if(tool==='delegate'&&error instanceof PreflightError){event(id,'assistant','answer',{content:safeError(error)});update(id,'attention');return false;}
      if(fault.strategy==='stop'){update(id,'attention');return false;}if(tool.startsWith('mcp_')){event(id,'system','process_unknown',{error:'MCP 外部副作用需检查，不自动重放'});throw error;}if(safeError(error).includes('停止情况未知')||deps.policy(s.project_id).version!==policy.version)throw error;return get(id).status==='running';}finally{clearInterval(guard);}
  }
  async function assemble(s:AssistantSession,fold=true,record=false){
    const window = contextWindow(deps.contextTokens?.(s.id) ?? 32768);
    const target = contextTarget(window, memory.settings(s.project_id).threshold, stable(s.id));
    const history=stable(s.id)?projection.events(s):rows<Event>('SELECT id,role,kind,body FROM assistant_events WHERE session_id=? AND id>? ORDER BY id LIMIT 201',s.id,s.compacted_through);
      const initial=row<{id:number;body:string}>("SELECT id,body FROM assistant_events WHERE session_id=? AND role='user' AND kind='message' ORDER BY id LIMIT 1",s.id);
      const latest=row<{body:string}>("SELECT body FROM assistant_events WHERE session_id=? AND role='user' AND kind='message' ORDER BY id DESC LIMIT 1",s.id);
      // 常规描述还会扫描用户技能和项目外指令。受限任务仅按需读取项目文件。
      const verification=await verificationState(s),description=s.taskLimits
        ?{taskLimits:s.taskLimits,scopeNote:'请使用 read_file 阅读项目内 AGENTS.md。禁用外部工具、技能和命令。'}
        :await deps.describe(s);
      const recalled=memory.context(s.project_id,latest?String(JSON.parse(latest.body).content):'',s.id,'assistant',undefined,record),memories=recalled.recalled;
      const instruction=workInstruction(s.work_mode);
      const rawProjectRoot=deps.projectRoot?.(s.project_id)??'';
      const allRules=contextControl.listRules(s.project_id);
      const allRefs=rawProjectRoot?contextControl.resolvePins(s.id,s.project_id,rawProjectRoot):[];
      const excludedIds=contextControl.listExcludedIds(s.id,s.project_id);
      const baseOverhead=estimateTokens(instruction)+estimateTokens(catalog(s).tools)+estimateTokens(recalled.index)+(recalled.projectDecisions?estimateTokens(recalled.projectDecisions):0)+estimateTokens(memories)+estimateTokens((description as any)?.skills??[])+estimateTokens(s.summary)+256;
      const controlled=applyContextBudget({targetTokens:target,baseTokens:baseOverhead,rules:allRules,refs:allRefs,history,excludedIds});
      const effectiveHistory=stable(s.id)?history.filter(ev=>!excludedIds.has(ev.id)):controlled.activeHistory;
      const contextReferences=controlled.activeRefs.map(r=>({id:r.id,kind:r.kind,target:r.target,label:r.label,pinned:r.pinned,sha256:r.sha256,truncated:r.truncated,content:r.content}));
      const projectRules=controlled.activeRules.map(r=>({id:r.id,title:r.title,content:r.content,required:r.required===1}));
      const value={todos:sessionTodos(db,s),progressReminder:progressReminder(s),workMode:s.work_mode,delegationUnavailable:s.taskLimits?'本任务禁止委派':s.work_mode==='solo'?'独立模式禁止委派':deps.delegationUnavailable?.(s.project_id)??null,toolAccess:governance.get(s.project_id),toolLimits:progress.settings(s.project_id),currentTask:deliveries.current(s.id),taskFeedback:rows<{body:string}>("SELECT body FROM assistant_events WHERE session_id=? AND kind='delivery_changes_requested' ORDER BY id DESC LIMIT 5",s.id).map(e=>JSON.parse(e.body)).filter(e=>e.taskId===deliveries.current(s.id)?.id),capabilities:s.work_mode==='manager'?{managedCommands:{available:false,reason:'管理模式禁止自行执行命令'}}:commandCapabilities(),initialRequest:initial?.body===latest?.body?{sameAsLatest:true}:initial?JSON.parse(initial.body):null,latestUserRequest:latest?JSON.parse(latest.body):null,summary:s.summary,history:stable(s.id)?[]:outputs.history(s.id,trimHistory(effectiveHistory),fold,saving(s.id)),deferredTools:catalog(s).deferred,context:description,botContext:deps.botContext?.(s)??null,projectDecisions:recalled.projectDecisions,recalledMemories:memories,memoryIndex:recalled.index,projectRules,contextReferences,contextControlMeta:{excludedCount:controlled.excludedCount,truncatedCount:controlled.truncatedItems.length},outputIndex:outputs.index(s.id),policy:deps.policy(s.project_id),needsVerification:!!s.needs_verification,hasVerification:verification.verificationStatus==='verified',verificationState:{...verification,checks:verification.checks.map(c=>c?{...hostResultSummary(c),checkId:c.checkId,checkContractVersion:c.checkContractVersion,projectFingerprint:c.projectFingerprint,...(c.npmValidation?{npmValidation:{status:c.npmValidation.status,source:c.npmValidation.source,runtime:c.npmValidation.runtime,preparation:c.npmValidation.preparation,commands:c.npmValidation.commands,artifacts:c.npmValidation.artifacts.map((a:any)=>({path:a.path,hash:a.hash,items:a.items,bytes:a.bytes,fresh:a.fresh}))}}:{})}:null)},contextBudget:{windowTokens:window,inputTargetTokens:target,estimator:'utf8_bytes_divided_by_3'}};
    if(saving(s.id))Object.assign(value,{contextReadPolicy:'history 中已有的 content/text 可直接用于核查，不因事件变旧而重读。contentAlreadyInHistory/duplicateOfEventId 指向本次 history 中已保留正文的事件；仅当所需范围缺失、nextCursor/nextOffset 尚未读完或需要新文件版本时补读，不能把部分页当成完整文件。'});
    const overhead=estimateTokens(instruction)+estimateTokens(catalog(s).tools);
    const projectionInput=stable(s.id)?{session:s,instruction,catalog:stableCatalog(s),discoveries:discoveredCatalog(s),mode:saving(s.id)?'saving':'standard',routeRevision:deps.promptRouteRevision?.(s.id)??null,value,history:effectiveHistory}:null;
    assertSession(s);knowledge?.assertSession(s.id,s.project_id);
    const rendered=projectionInput?projection.prepare(projectionInput):null;
    const budget = promptBudget(instruction, catalog(s).tools, value, rendered);
    return {value,history,effectiveHistory,memories,memoryIndexContent:recalled.index?.content??'',allRules,allRefs,truncatedItems:controlled.truncatedItems,overhead,window,target,budget,projectionInput,rendered};
  }
  // 只在下一次推理前提醒，不唤醒等待中的会话，也不占用工具调用次数。
  function progressReminder(s:AssistantSession){
    if(s.message_channel||s.status!=='running'||!s.steps)return;
    const hints:string[]=[];
    if(s.steps>=10){
      const count=row<{n:number}>(`SELECT count(*) n FROM assistant_events WHERE session_id=? AND kind='tool_result' AND created_at>=?
        AND id>COALESCE((SELECT id FROM assistant_events WHERE session_id=? AND kind='tool_result' AND created_at>=?
          AND json_extract(body,'$.tool')='write_todos' AND json_extract(body,'$.ok')=1 ORDER BY id DESC LIMIT 1),0)`,s.id,s.started_at,s.id,s.started_at)?.n??0;
      if(count&&count%10===0)hints.push('核对任务计划，有实际进展时用 write_todos 更新完整列表。');
    }
    const last=row<{created_at:string}>("SELECT created_at FROM assistant_events WHERE session_id=? AND role='assistant' AND kind='activity' AND created_at>=? ORDER BY id DESC LIMIT 1",s.id,s.started_at);
    if(Date.parse(now())-Date.parse(last?.created_at??s.started_at)>=60000)hints.push('已有一分钟未向用户报告进度。在下一条公开说明里简述新发现、阻塞或计划变化。');
    return hints.join('')||undefined;
  }
  async function contextInfo(id:string){const s=get(id);try{const assembled=await assemble(s);const {budget,value,history,memories,memoryIndexContent,allRules,allRefs,truncatedItems}=assembled;const compressions=rows<{body:string}>("SELECT body FROM assistant_events WHERE session_id=? AND kind='compacted' ORDER BY id DESC LIMIT 20",id).map(e=>JSON.parse(e.body));const instructionMeta=(value.context as any)?.instructions?.map?.(({content,...meta}:any)=>meta)??[];const skillsMeta=((value.context as any)?.skills??[]) as {id?:string;name?:string;description?:string}[];const control=contextControl.buildSnapshot({sessionId:s.id,projectId:s.project_id,root:deps.projectRoot?.(s.project_id)??'',budget,instructionMeta,memories,memoryIndexContent,skills:skillsMeta,events:history,refs:allRefs,rules:allRules,truncatedItems,compressions});return {...budget,remainingTokens:Math.max(0,budget.windowTokens-budget.usedTokens),usage:usage.report(s.project_id,s.id,deliveries.current(s.id)?.id??null),compaction:compaction.status(s),optimization:{mode:saving(id)?'saving':'standard',...catalog(s),...projection.settings(id),tools:undefined},instructions:instructionMeta,compressions,control};}catch(e){return {error:safeError(e)};}}
  function projectContextCandidates(projectId:string,kind:string,q=''){
    if(!['file','directory','git_commit'].includes(kind))throw new Error('候选类型无效');
    return listContextCandidates(deps.projectRoot?.(projectId)??'',kind as ContextRefKind,q);
  }
  function contextCandidates(id:string,kind:string,q=''){return projectContextCandidates(get(id).project_id,kind,q);}
  function upsertContextPin(id:string,input:Record<string,unknown>){const s=get(id);const root=deps.projectRoot?.(s.project_id)??'';const pin=contextControl.upsertPin(s.id,s.project_id,root,{kind:input.kind,target:input.target,pinned:input.pinned});return {pin};}
  function removeContextPin(id:string,pinId:string){const s=get(id);return contextControl.removePin(s.id,s.project_id,pinId);}
  function setContextExcluded(id:string,input:Record<string,unknown>){const s=get(id);return contextControl.setExcluded(s.id,s.project_id,Number(input.eventId),Boolean(input.excluded));}
  function listContextRules(projectId:string){return {rules:contextControl.listRules(projectId)};}
  function saveContextRule(projectId:string,input:Record<string,unknown>){return {rule:contextControl.saveRule(projectId,{id:input.id,title:input.title,content:input.content,required:input.required,enabled:input.enabled})};}
  function removeContextRule(projectId:string,ruleId:string){return contextControl.removeRule(projectId,ruleId);}
  /**
   * context - 组装 LLM 上下文，包含历史消息、记忆、工具目录等
   * @param s - 当前会话
   * @param manual - 是否手动触发（手动压缩允许更激进策略）
   * @param focus - 压缩时保留的重点内容
   * 设计意图：当历史超过 Token 预算时，自动调用 LLM 将旧对话压缩为摘要
   */
  async function context(s:AssistantSession,manual=false,focus=''){
    knowledge?.assertSession(s.id,s.project_id);
    for(let batch=0;batch<5;batch++){
      s=get(s.id);const prepared=await assemble(s,true,true);const {value,history,memories,overhead,target,budget,projectionInput}=prepared;
      if((!manual||batch>0)&&(projectionInput?trimHistory(history).length:history.length)<=200&&(projectionInput?budget.usedTokens:estimateTokens(value)+overhead)<=target){
        const recalled=memories.map(n=>({title:n.title,version:n.version,kind:n.kind,stale:n.stale}));const last=row<{body:string}>("SELECT body FROM assistant_events WHERE session_id=? AND kind='memory_recalled' ORDER BY id DESC LIMIT 1",s.id);
        if(recalled.length&&last?.body!==JSON.stringify({memories:recalled}))event(s.id,'system','memory_recalled',{memories:recalled});
        if(!manual)event(s.id,'system','context_budget',{...budget,instructions:(value.context as any)?.instructions?.map?.(({content,...meta}:any)=>({...meta,sha256:createHash('sha256').update(content??'').digest('hex')}))??[]});
        return {value,rendered:projectionInput?projection.prepare(projectionInput,true):null};
      }
      if(batch===4)break;
      await compactHistory(s,prepared,manual,focus);
    }
    throw new Error('本轮上下文整理达到上限，原始记录已保存；请检查后继续或缩小输入');
  }
  async function compactHistory(s:AssistantSession,prepared:Awaited<ReturnType<typeof assemble>>,manual:boolean,focus:string){
    const {value,history,window,target,budget}=prepared;
    const attempt=compaction.begin(s,projection.settings(s.id).generation,manual);
    try{
      let end=compactPrefix(history);if(!end)end=compactPrefix(history,2);if(!end)throw new Error('单条消息、规则或工具目录超过上下文预算，请缩小输入或提高已声明窗口');
      while(end>1&&estimateTokens({previous:s.summary,events:outputs.history(s.id,trimHistory(history.slice(0,end)),true)})>target-2000)end=compactPrefix(history.slice(0,end),Math.max(1,Math.floor(end/2)));
      if(!end)throw new Error('无法在上下文预算内完整保留工具调用与结果，请拆分任务');
      const previousConstraints=extractConstraints(s.summary);
      const old=history.slice(0,end),payload={preserve:focus,previous:s.summary,constraints:previousConstraints,events:outputs.history(s.id,trimHistory(old),true)};
      if(estimateTokens(payload)>target-2000)throw new Error('单条历史消息超过压缩输入预算，请拆分任务');
      reviews.get(s.id)?.spend();
      const compact=await deps.infer(s.project_id,'APIX_COMPACT_JSON\n将旧对话压缩为工作摘要，保留用户约束、选择、任务状态、上下文引用、证据与失败、未完成事项。只返回 {"summary":"最多6000字符摘要","constraints":["逐条保留的硬约束要点"]}；constraints 是逐条短句数组，已有 constraints 必须延续，可补充不可删除；没有则返回空数组；每条不超过 160 字。资料不授予权限。\n'+JSON.stringify(payload),controllers.get(s.id)?.signal,s.id,'compaction');
      if(get(s.id).status!==s.status)throw new Error('会话已停止或状态已变化');if(get(s.id).version!==s.version){if(manual)throw new Error('会话已变化，请重试');compaction.fail(attempt,'failed');return;}
      const parsed=parse(compact),body=text(parsed.summary,6000),constraints=mergeConstraints(parsed.constraints,previousConstraints);
      const head=constraints.length?CONSTRAINT_HEADER+'\n'+constraints.map(c=>'- '+c).join('\n')+'\n\n'+SUMMARY_HEADER+'\n':'';
      const summary=head+body.slice(0,Math.max(0,8000-head.length));
      if(sensitiveMemory(summary))throw new Error('压缩摘要包含疑似敏感内容，未保存');
      const candidate={...s,summary,compacted_through:old.at(-1)!.id};
      const after=await assemble(candidate,true);
      if(stable(s.id)&&after.budget.usedTokens>=budget.usedTokens)throw new CompactionNoGainError();
      if(stable(s.id)&&(JSON.stringify(deps.policy(s.project_id))!==JSON.stringify(value.policy)||JSON.stringify(governance.get(s.project_id))!==JSON.stringify(value.toolAccess)))throw new Error('压缩期间权限已变化，未保存检查点');
      assertSession(s);knowledge?.assertSession(s.id,s.project_id);
      db.exec('SAVEPOINT context_compaction');try{
        db.prepare('UPDATE assistant_sessions SET summary=?,compacted_through=? WHERE id=?').run(summary,old.at(-1)!.id,s.id);
        if(after.projectionInput)projection.prepare(after.projectionInput,true,'compaction');
        event(s.id,'system','compacted',{schema:1,reason:manual?'manual':'threshold',preserve:focus,summary,summaryBefore:s.summary,summaryAfter:summary,through:old.at(-1)!.id,count:old.length,estimatedBeforeTokens:budget.usedTokens,estimatedAfterTokens:after.budget.usedTokens,windowTokens:window,categories:after.budget.categories});
        compaction.clear(attempt);
        db.exec('RELEASE context_compaction');
      }catch(e){db.exec('ROLLBACK TO context_compaction');db.exec('RELEASE context_compaction');throw e;}
    }catch(error){
      try{compaction.fail(attempt,error instanceof CompactionNoGainError?'no_gain':'failed');}
      catch{if(error instanceof Error)error.message+='；压缩抑制原因更新未确认，进行中记录保留';}
      throw error;
    }
  }
  async function compact(id:string,input:Record<string,unknown>){const s=get(id);if(s.message_channel)throw new Error('外部渠道对话使用独立的消息窗口');if(input.version!==s.version)throw new Error('会话版本已变化');admitReview(s);const focus=String(input.focus??'').trim();if(sensitiveMemory(focus))throw new Error('保留重点不能包含敏感内容');if(focus.length>2000)throw new Error('保留重点过长');busy.add(id);controllers.set(id,new AbortController());try{await context(s,true,focus);}catch(e){if(['MODEL_CLEANUP_UNKNOWN','INFERENCE_ACCOUNTING_UNKNOWN'].includes(String((e as any)?.code)))recordSafety(id,e,'manual_compaction');throw e;}finally{controllers.delete(id);busy.delete(id);if(get(id).status==='running')kick(id);}return (await details(id));}
  /**
   * run - 主循环核心：不断「组装上下文 → 调用 LLM → 解析动作 → 执行工具」
   * @param id - 会话 ID
   * 设计意图：这是助手的心脏。每次迭代称为一个 "step"，受 maxCalls 和 maxMs 双重预算限制。
   * 循环在以下情况退出：模型返回 finish/ask/clarify、执行被中断、预算耗尽、发生不可恢复错误。
   */
  async function runChannel(s:AssistantSession,signal:AbortSignal){
    const history=rows<{role:string;body:string}>(`
      SELECT role,body FROM assistant_events WHERE session_id=? AND
        ((role='user' AND kind='message') OR (role='assistant' AND kind='answer'))
      ORDER BY id DESC LIMIT 12
    `,s.id);
    const turns:{role:string;content:string}[]=[];
    let remaining=12000;
    for(const item of history){
      const message=JSON.parse(item.body);
      const content=String(message.content)+(message.attachments?'（收到本地附件，正文未传入模型。）':'');
      if(content.length>remaining)break;
      turns.push({role:item.role,content});remaining-=content.length;
    }
    db.prepare('UPDATE assistant_sessions SET steps=1 WHERE id=?').run(s.id);
    const prompt='你是 ApiX 个人助手。根据同一渠道会话的消息直接用纯文本回复。此会话只有文字对话能力，附件只保存在本机。'+
      '不能读取工作区、其他会话或使用工具。不要声称已读取附件或执行操作。\n'+JSON.stringify(turns.reverse());
    const answer=text((await deps.infer(s.project_id,prompt,signal,s.id,'channel_reply')).slice(0,10000));
    const fresh=get(s.id);
    if(signal.aborted||fresh.status!=='running'||fresh.version!==s.version)return;
    db.exec('SAVEPOINT channel_answer');
    try{
      event(s.id,'assistant','answer',{content:answer,channel:s.message_channel});
      update(s.id,'completed');
      db.exec('RELEASE channel_answer');
    }catch(error){db.exec('ROLLBACK TO channel_answer;RELEASE channel_answer');throw error;}
  }

  async function run(id:string){
    if(deps.globalStop?.paused())return;
    if(unsavedSafety.has(id)||busy.has(id)||get(id).status!=='running')return;busy.add(id);controllers.set(id,new AbortController());const deadline=timeBudget(id);
    try{
      const session=get(id);
      if(session.message_channel){await runChannel(session,controllers.get(id)!.signal);return;}
      // 上下文因会话版本变化而重算的次数上限：这条 continue 发生在 steps++ 之前，
      // 若会话版本被外部持续写高（另一标签页、tick 唤醒），理论上可以无界空转。
      let contextRestarts=0;
      // 主循环：每轮迭代 = 一次 LLM 推理 + 一次工具执行
      while(get(id).status==='running'){
        let s=get(id);if(s.steps>=progress.settings(s.project_id).maxCalls||Date.now()-Date.parse(s.started_at)>progress.settings(s.project_id).maxMs)throw new Error('达到本轮模型步骤或时间预算；请检查后继续');
        // 第 1 阶段：组装上下文（含记忆召回、历史折叠、Token 预算控制）
        streamPhase(id,'preparing');
        let preparedContext:Awaited<ReturnType<typeof context>>;
        try{preparedContext=await context(s);}catch(error){if((error as {code?:string})?.code==='SESSION_CHANGED'&&get(id).status==='running'){if(++contextRestarts>3)throw new Error('会话在上下文组装期间反复变化，已停止本轮；请刷新后重新发送');continue;}throw error;}
        const currentContext=preparedContext.value;s=get(id);if(s.status!=='running')break;
        const revision=s.version;db.prepare('UPDATE assistant_sessions SET steps=steps+1 WHERE id=?').run(id);
        // 第 2 阶段：拼接系统指令 + 工具目录 + 上下文，发送给 LLM
        const {prompt,descriptor}=preparedContext.rendered??legacyAssistantPrompt(workInstruction(s.work_mode),catalog(s).tools,currentContext);
        let decision:Record<string,unknown>;let malformed='';
        // 只读工具后的普通问答与明确非交付闲聊均可预览 finish 正文；写入、委派、知识库证据待正式事件。
        // 工程会话基线建立后用户改发「你好/test」等普通聊天，也应能实时看到正文预览；验收门禁仍在 finish 处执行。
        const latestUser=row<{body:string}>("SELECT body FROM assistant_events WHERE session_id=? AND role='user' AND kind='message' ORDER BY id DESC LIMIT 1",id);
        let chatPreview=false;
        try{chatPreview=!!latestUser&&ordinaryChat(String(JSON.parse(latestUser.body).content??''));}catch{chatPreview=false;}
        const preview=!s.needs_verification&&!s.child_session_id&&!knowledge?.hasReference(id)&&(deferredChat(id)||chatPreview)?createLiveAnswer():null;
        const previewPolicy=deps.policy(s.project_id).version,notePreview=createPublicNote();
        const previewEntry={version:revision,policy:previewPolicy,read:preview?preview.read:()=>undefined};
        const noteEntry={version:revision,policy:previewPolicy,read:notePreview.read};
        let summaryText='';
        turnSummaries.set(id,{version:revision,text:''});
        const summaryEntry={version:revision,policy:previewPolicy,read:()=>summaryText.trim()?summaryText:undefined};
        if(preview)previews.set(id,previewEntry);else previews.delete(id);
        progressNotes.set(id,noteEntry);summaries.set(id,summaryEntry);
        const delta:AnswerDelta=(part,env)=>{preview?.onDelta(part,env);notePreview.onDelta(part,env);changedStream(id);};
        const onSummary:AnswerDelta=part=>{
          const clean=String(redact(part.replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g,''),false));
          // 只展示供应商公开摘要，拒绝混入思维链标签或协议字段的异常文本。
          if(/<\s*\/?\s*(?:think|analysis|reasoning)|reasoning_content|DSML/i.test(summaryText+clean))return;
          summaryText=(summaryText+clean).slice(0,4000);
          turnSummaries.set(id,{version:revision,text:summaryText});
          changedStream(id);
        };
        streamPhase(id,'generating');
        try{
          try{reviews.get(id)?.spend();malformed=await deps.infer(s.project_id,prompt,controllers.get(id)?.signal,id,'assistant_loop',descriptor,delta,onSummary);}
          catch(error){throw asModelFailure(error,true);}
          finally{changedStream(id);}
          decision=parseAction(malformed);
        }catch(error){if(!(error instanceof SyntaxError))throw error;
          // 格式修复：LLM 首次返回非 JSON 时，发送一次纠正提示要求严格 JSON 格式
          streamPhase(id,'retrying');
          event(id,'system','protocol_repair',{content:'模型未按 JSON 动作契约回复，正在请求一次格式纠正；未执行任何工具。'});
          const fresh=get(id);if(fresh.status!=='running'||fresh.version!==revision)continue;if(fresh.steps>=progress.settings(fresh.project_id).maxCalls)throw new Error('已达到本轮步数上限，未执行格式无效的操作');
          db.prepare('UPDATE assistant_sessions SET steps=steps+1 WHERE id=?').run(id);
          const previous=malformed.length>2000?malformed.slice(0,2000)+'…':malformed;
          try{reviews.get(id)?.spend();malformed=await deps.infer(s.project_id,prompt+'\n\n上次回复不是合法 JSON 动作：'+safeError(error)+'\n上次回复片段：'+JSON.stringify(previous)+'\n不要输出 DSML/XML、tool_calls 或 Markdown。只返回一个 JSON 对象：首个字符必须是 {，最后一个字符必须是 }；action 只能是 tool、ask、clarify、finish；查询员工额度使用 inspect_quota，不调用不存在的工具。',controllers.get(id)?.signal,id,'format_repair');decision=parseAction(malformed);}catch(repairError){if(repairError instanceof SyntaxError)throw asModelFailure(new Error('模型连续两次未返回有效 JSON 动作；没有执行未识别操作，请检查模型协议兼容性后继续'),false);throw asModelFailure(repairError,true);}
        }
        // TOCTOU 复查：LLM 推理耗时数十秒，必须重新检查会话状态和版本
        s=get(id);if(s.status!=='running')break;if(s.version!==revision)continue;knowledge?.assertSession(id,s.project_id);
        // 第 3 阶段：根据 action 类型分发处理
        // --- clarify: 意图澄清，向用户提出歧义问题（必须恰好 3 个候选） ---
        if(decision.action==='clarify'){
          const question=text(decision.question,2000),candidates=decision.candidates;
          if(!Array.isArray(candidates)||candidates.length!==3||candidates.some(v=>typeof v!=='string'||!v.trim()||v.length>300||v.trim()==='以上都不是，我来补充')||new Set(candidates.map(v=>String(v).normalize('NFKC').trim().toLowerCase())).size!==3)throw new Error('意图澄清必须提供恰好三个不同候选');
          const preparation=decision.preparation??[];if(!Array.isArray(preparation)||preparation.length>3)throw new Error('安全准备最多三项');
          for(const prep of preparation){const item=object(prep);if(!['list_files','read_file','search_files','get_diff'].includes(String(item.tool)))throw new Error('澄清准备仅允许本地文件只读操作');registry(s).validate(String(item.tool),object(item.args??{}));}
          const lastMessage=row<{id:number}>("SELECT MAX(id) AS id FROM assistant_events WHERE session_id=? AND role='user' AND kind='message'",id)?.id??0;
          if(preparation.length&&!row("SELECT id FROM assistant_events WHERE session_id=? AND kind='clarification_prepared' AND id>? LIMIT 1",id,lastMessage)){
            event(id,'system','clarification_prepared',{content:'ApiX 先做本地只读核查。请根据检查结果判断是否可以直接推进；只在仍缺少会改变结果的用户决定时提问。'});
            for(const prep of preparation){
              if(get(id).version!==s.version)break;
              const item=object(prep);
              if(!await execute(id,String(item.tool),object(item.args??{})))break;
            }
            continue;
          }
          request(id,{kind:'intent',question,options:[...candidates.map(v=>String(v).trim()),'以上都不是，我来补充'],multiple:false});
          break;
        }
        // --- ask: 向用户提问，等待用户选择或回答 ---
        if(decision.action==='ask'){
          const question=text(decision.question,2000);if(!Array.isArray(decision.options)||decision.options.length>8||decision.options.some(o=>typeof o!=='string'||!o.trim()||o.length>300)||typeof decision.multiple!=='boolean')throw new Error('用户选择格式无效');
          request(id,{kind:'choice',question,options:decision.options,multiple:decision.multiple});break;
        }
        // --- finish: 任务完成或阻塞，生成最终输出并创建交付记录 ---
        if(decision.action==='finish'){
          streamPhase(id,'checking');
          // 空正文或超长正文来自上游模型没有生成有效回复，按模型故障归因，不套用输入校验文案。
          const messageFault=modelMessageFault(decision.message,deps.modelConfig?.(id)?.model||'未获取模型');
          if(messageFault)throw asModelFailure(messageFault,true);
          let content=text(decision.message,10000);knowledge?.citations(id,s.project_id,content);if(knowledge)content=knowledge.answerEvidence(id,content);if(!['completed','blocked'].includes(String(decision.outcome)))throw new Error('交付结果无效');
          if(s.child_session_id&&(decision.outcome==='completed'||['running','queued'].includes(deps.child(s.child_session_id).status))){
            if(decision.outcome==='blocked')event(id,'system','supervision_waiting',{content:'员工仍在执行、排队或自动恢复，ApiX 将继续监督；当前没有把流程标记为失败。'});
            update(id,'waiting_agents');break;
          }
          if(s.work_mode==='manager'&&!s.child_session_id&&decision.outcome==='blocked'&&currentContext.delegationUnavailable){
            content+='\n'+currentContext.delegationUnavailable;
          }
          if(!s.child_session_id&&decision.outcome==='completed'){
            const last=row<{kind:string;body:string}>(`SELECT kind,body FROM assistant_events WHERE session_id=? AND
              (kind IN ('message','delegation_result','resumed') OR kind='tool_result' AND json_extract(body,'$.tool') IN ('delegate','delegate_subagent')
              OR kind='request_answer' AND json_extract(body,'$.approved')=0 AND json_extract(body,'$.tool') IN ('delegate','delegate_subagent')) ORDER BY id DESC LIMIT 1`,id);
            if(last){
              const body=JSON.parse(last.body);
              if(last.kind==='request_answer'||last.kind==='tool_result'&&!body.ok||last.kind==='delegation_result'&&(body.status==='cancelled'||body.kind==='subagent'&&!['completed','accepted'].includes(body.tasks[0]?.status))){
                content='委派未完成，请检查授权和运行结果后重试。'+String(body.error??body.tasks?.[0]?.status??'');
                decision.outcome='blocked';
              }
            }
          }
          const lightweight=!s.needs_verification&&deferredChat(id);
          if(decision.outcome==='completed'&&!s.needs_verification){
            const task=deliveries.current(id);
            if(!lightweight){
              const observed=await deliveries.observe(s);if(controllers.get(id)!.signal.aborted)break;if(get(id).version!==s.version)continue;
              if(observed.changes.length){db.prepare('UPDATE assistant_sessions SET needs_verification=1,verification=NULL WHERE id=?').run(id);s=get(id);}
              // 观察不到 ≠ 没有改动。存在项目根与交付任务、却拿不到基线时（例如基线扫描受限），
              // 无法断言"什么都没改"，不能把它当成已确认的空改动直接完成。
              // 此时要求核对：有验收契约就按契约验，没有就停在 needs_review。
              else if(!observed.observed&&deps.projectRoot&&task){
                event(id,'system','completion_unobserved',{content:'无法确认工作区是否有改动。',taskId:task.id});
                db.prepare('UPDATE assistant_sessions SET needs_verification=1,verification=NULL WHERE id=?').run(id);s=get(id);
              }
            }
          }
          if(decision.outcome==='completed'&&s.needs_verification){const state=(await verificationState(s));if(controllers.get(id)!.signal.aborted)break;if(get(id).version!==s.version)continue;if(state.verificationStatus!=='verified'){event(id,'tool','completion_rejected',{error:'缺少当前代码和契约的全部可信检查证据',...state});
            if(state.verificationStatus==='needs_review'||state.verificationStatus==='unknown'){
              // 核对未通过只作为独立提醒：模型针对本轮指令的真实回复必须先原样写入，不能用兜底句覆盖。
              // needs_verification 保持为 1，会话停在 attention，核对入口（completionReview）依赖的
              // completion_rejected 仍是最后一条参与判定的记录，状态与核对能力都不变。
              const turnSummary=turnSummaries.get(id),answerSummary=turnSummary&&turnSummary.version===s.version&&turnSummary.text.trim()&&!sensitiveMemory(turnSummary.text)?{publicSummary:turnSummary.text.trim().slice(0,4000)}:{};
              event(id,'assistant','answer',{content,...answerSummary});
              event(id,'system','verification_notice',{content:'还无法确认修改是否正确，请检查后再继续。',verificationStatus:state.verificationStatus,reason:state.reason??null,contract:state.contract?.version??null});
              update(id,'attention');break;
            }
            continue;}event(id,'system','delivery_verified',state);}
          const autoDeliveryVersion=deps.autoDeliveryVersion?.(s.project_id,contract(s));
          const policyVersion=deps.policy(s.project_id).version;
          let delivery;try{delivery=decision.outcome==='completed'&&!lightweight?await deliveries.freeze(s,content):null;}catch(error){if(controllers.get(id)!.signal.aborted)break;if((error as {code?:string}).code==='SESSION_CHANGED'&&get(id).version!==s.version)continue;throw error;}
          const finalVerification=await verificationState(s);if(controllers.get(id)!.signal.aborted)break;if(get(id).version!==s.version)continue;
          if(decision.outcome==='completed'&&s.needs_verification&&finalVerification.verificationStatus!=='verified'){
            event(id,'tool','completion_rejected',{error:'冻结期间代码或验收证据已变化',...finalVerification});
            event(id,'assistant','answer',{content:'检查后项目状态发生了变化，请重新检查修改。'});
            update(id,'attention');break;
          }
          let eligibleDelivery:typeof delivery=null;
          if(!reviews.has(id)&&delivery?.requiresVerification&&autoDeliveryVersion&&deps.autoDeliveryVersion?.(s.project_id,finalVerification.contract)===autoDeliveryVersion&&deps.policy(s.project_id).version===policyVersion&&!effects.pendingProject(s.project_id)){
            try{admitReview(s,true);eligibleDelivery=delivery;}catch{/* 保留交付，等待人工核对未完成的操作。 */}
          }
          db.exec('SAVEPOINT assistant_finish');try{
            const accepted=eligibleDelivery?deliveries.acceptVerified(s,eligibleDelivery,finalVerification):false;
            if(!lightweight)event(id,'system','delivery_summary',{taskId:s.task_id,deliveryId:delivery?.id,deliveryVersion:delivery?.version,verification:finalVerification,acceptanceStatus:accepted?'accepted':'not_accepted',files:delivery?.netChanges??[],scope:delivery?'task_net_changes':'legacy_scope_unknown',unverified:!!s.needs_verification&&finalVerification.verificationStatus!=='verified',diffTool:'get_diff'});
            const ts=turnSummaries.get(id);
            const publicSummary=ts&&ts.version===s.version&&ts.text.trim()&&!sensitiveMemory(ts.text)?{publicSummary:ts.text.trim().slice(0,4000)}:{};
            event(id,'assistant','answer',{content,...publicSummary});update(id,decision.outcome==='completed'?'completed':'attention');
            db.exec('RELEASE assistant_finish');
          }catch(error){db.exec('ROLLBACK TO assistant_finish;RELEASE assistant_finish');throw error;}
          break;
        }
        // --- tool: 执行工具调用，这是最常见的动作类型 ---
        if(decision.action!=='tool')throw new Error('模型返回了未知动作');
        const tool=String(decision.tool),args=object(decision.args);event(id,'assistant','activity',{content:sensitiveMemory(String(decision.message))?'正在处理（敏感描述已隐藏）':text(decision.message,2000)});
        if(!await execute(id,tool,args))break;
      }
    }finally{
      clearTimeout(deadline);
      try{
        const settled=get(id);
        if(!settled.message_channel&&['completed','attention','stopped'].includes(settled.status)){
          const turnInfo=activeTurns.get(id);
          const fallbackMsg=row<{id:number;body:string}>("SELECT id,body FROM assistant_events WHERE session_id=? AND role='user' AND kind='message' ORDER BY id DESC LIMIT 1",id);
          const turnId=turnInfo?.turnId??(fallbackMsg?`turn-${fallbackMsg.id}`:`turn-end-${Date.now()}`);
          const summary=turnInfo?.summary??(fallbackMsg?String(JSON.parse(fallbackMsg.body).content??'').slice(0,160):'');
          const throughEventId=row<{id:number|null}>('SELECT MAX(id) AS id FROM assistant_events WHERE session_id=?',id)?.id??0;
          if(turnInfo?.checkpointed||!turnInfo&&!deferredChat(id))deps.checkpoints?.afterTurn?.(settled,{turnId,status:settled.status,throughEventId,summary});
          activeTurns.delete(id);
        }
      }catch{/* ignore checkpoint finalization errors */}
      controllers.delete(id);busy.delete(id);phases.delete(id);turnSummaries.delete(id);previews.delete(id);progressNotes.delete(id);summaries.delete(id);changedStream(id);
    }
  }
  /**
   * reply - 处理用户对助手请求的回答（审批/选择/澄清）
   * @param id - 会话 ID
   * @param input - 包含 approved/selected/content/version 的回答数据
   * 设计意图：TOCTOU 防护——回答前重新校验 pending 状态、指纹、版本，防止过期审批
   */
  async function reply(id:string,input:Record<string,unknown>){
    deps.globalStop?.assertOpen();
    const s=get(id);if(busy.has(id)||s.status!=='waiting_user'||input.version!==s.version||!s.pending)throw new Error('请求已变化，请刷新后重试');const p=object(JSON.parse(s.pending));if(input.requestId!==p.id)throw new Error('请求不属于当前对话');
    if(p.kind==='approval'){
      if(input.approved===true)assertToolMode(s,String(p.tool),object(p.args));
      if(input.approved===true&&p.tool==='configure_verification'&&(!deps.projectRoot||(await projectJob(s.project_id,'verificationContract',[deps.projectRoot(s.project_id),object(p.args)])).version!==object(p.verificationDraft).version))throw new Error('验收契约文件已变化，请拒绝旧请求并重新检查');
      if(input.approved===true&&p.toolVersion!==undefined&&registry(s).get(String(p.tool))?.version!==p.toolVersion)throw new Error('工具或 MCP 配置已变化，请拒绝旧请求并重新发现');
      if(typeof input.approved!=='boolean')throw new Error('请选择批准或拒绝');
      if(input.approved){
        const draft=p.tool==='configure_verification'&&object(p.args).npm&&deps.projectRoot?await projectJob(s.project_id,'verificationContract',[deps.projectRoot(s.project_id),object(p.args)]):null;
        const fingerprint=draft&&deps.projectRoot?await projectJob(s.project_id,'verificationFingerprint',[deps.projectRoot(s.project_id),draft]):await currentFingerprint(s.project_id);
        assertSession(s);if(p.policyVersion!==deps.policy(s.project_id).version)throw new Error('项目权限已变化，请拒绝旧请求或重新开始');if(p.fingerprint!==fingerprint)throw new Error('项目文件已变化，请拒绝旧请求并重新检查');
      }
    }else{if(!Array.isArray(input.selected)||input.selected.some(v=>typeof v!=='string'||!(p.options as unknown[]).includes(v))||new Set(input.selected).size!==input.selected.length||!p.multiple&&input.selected.length>1)throw new Error('选择无效');if(!input.selected.length&&!String(input.content??'').trim())throw new Error('请选择或输入回答');text(input.content||'已选择',4000);}
    if(p.kind==='intent'&&Array.isArray(input.selected)&&input.selected.includes('以上都不是，我来补充')&&!String(input.content??'').trim())throw new Error('请补充你实际想完成的目标');
    db.exec('SAVEPOINT assistant_reply');try{
    if(p.kind==='intent'){const selected=(input.selected as string[]).filter(v=>v!=='以上都不是，我来补充');event(id,'user','intent_confirmed',{selected,correction:String(input.content??'')});event(id,'user','message',{content:'确认本次意图：'+selected.join('；')+(input.content?'\n补充或修正（优先于候选）：'+String(input.content):'')});}
    event(id,'user','request_answer',p.kind==='approval'?{approved:input.approved,tool:p.tool}:{selected:input.selected,content:input.content??''});db.prepare("UPDATE assistant_sessions SET pending=NULL,status='running',version=version+1,started_at=? WHERE id=?").run(now(),id);db.exec('RELEASE assistant_reply');}catch(error){db.exec('ROLLBACK TO assistant_reply;RELEASE assistant_reply');throw error;}
    if(p.kind==='approval'&&input.approved){busy.add(id);controllers.set(id,new AbortController());void (async()=>{try{await execute(id,String(p.tool),object(p.args),true);}catch(error){if((error as {code?:string})?.code==='COMMAND_LIFECYCLE_UNKNOWN'){recordSafety(id,error,error instanceof CommandSafetyError?error.resource:'command_operation');}else if(get(id).status==='running'){event(id,'system','error',{error:safeError(error),fault:classifyFault(error)});update(id,'attention');}}finally{busy.delete(id);controllers.delete(id);kick(id);}})();}else kick(id);return (await details(id));
  }
  /** stop - 停止会话，中断正在进行的 LLM 推理和工具执行 */
  async function stop(id:string){reviews.get(id)?.controller.abort();const s=get(id);update(id,'stopped');db.prepare('UPDATE assistant_sessions SET pending=NULL WHERE id=?').run(id);controllers.get(id)?.abort();if(s.child_session_id){try{deps.stopChild(s.child_session_id);}catch(error){event(id,'system','child_stop_error',{error:'已停止主循环；子流程需要检查：'+safeError(error)});}}event(id,'user','stopped',{});return (await details(id));}
  /** resume - 恢复被中断的会话（从 attention/stopped 状态重新进入 running） */
  async function resume(id:string,input:Record<string,unknown>){
    deps.globalStop?.assertOpen();
    const s=get(id);
    if(input.retryModel===true){
      if(busy.has(id)||s.status!=='attention'||s.version!==input.version||s.pending||s.child_session_id||effects.pending(id)||!modelConfigurationBlocked(id))throw new Error('当前对话不能直接重试模型，请刷新后查看原因');
      await deps.commandState?.(s,'message');assertSession(s);
      db.exec('SAVEPOINT model_retry_request');try{
        event(id,'user','model_retry_requested',{content:'用户请求使用当前对话配置继续处理上一条消息；从已保存的步骤继续。'});
        db.prepare("UPDATE assistant_sessions SET status='running',steps=0,started_at=?,version=version+1,updated_at=? WHERE id=?").run(now(),now(),id);
        db.exec('RELEASE model_retry_request');
      }catch(e){db.exec('ROLLBACK TO model_retry_request;RELEASE model_retry_request');throw e;}
      kick(id);return await details(id);
    }
    if(input.retryStream===true){
      if(busy.has(id)||s.version!==input.version||!streamRetryAvailable(s))throw new Error('当前断流状态不能直接重试，请刷新后检查执行记录');
      await deps.commandState?.(s,'message');assertSession(s);
      db.exec('SAVEPOINT stream_retry_request');try{
        event(id,'user','model_retry_requested',{content:'模型响应中断且本轮未执行工具，用户请求直接重试本轮。'});
        db.prepare("UPDATE assistant_sessions SET status='running',steps=0,started_at=?,version=version+1,updated_at=? WHERE id=?").run(now(),now(),id);
        db.exec('RELEASE stream_retry_request');
      }catch(e){db.exec('ROLLBACK TO stream_retry_request;RELEASE stream_retry_request');throw e;}
      kick(id);return await details(id);
    }
    if(busy.has(id)||!['attention','stopped'].includes(s.status)&&!unsavedSafety.has(id)||input.version!==s.version||input.confirmed!==true)throw new Error('请检查执行结果、确认原进程已停止并使用最新版本恢复');
    const retryChat=recoverableChat(s);
    await deps.commandState?.(s,retryChat?'message':'resume');
    assertSession(s);
    db.exec('SAVEPOINT recovery_resume');try{
      if(retryChat){
        if(!recoverableChat(s))throw new Error('问答状态已变化，请刷新后重试');
        restoreChat(s);
      }else effects.reconcile(id);
      event(id,'user','resumed',{confirmed:true,...(retryChat?{content:'请重新回答上一条技术问题。'}:{})});
      db.prepare("UPDATE assistant_sessions SET status=CASE WHEN child_session_id IS NULL THEN 'running' ELSE 'waiting_agents' END,steps=0,started_at=?,version=version+1 WHERE id=?").run(now(),id);
      db.exec('RELEASE recovery_resume');
    }catch(e){db.exec('ROLLBACK TO recovery_resume;RELEASE recovery_resume');throw e;}
    unsavedSafety.delete(id);kick(id);return (await details(id));
  }
  /**
   * tick - 监督委派任务的状态变化，决定是否需要唤醒主循环
   * @param childId - 可选的子会话 ID，只检查特定子任务
   * 设计意图：委派后主循环进入 waiting_agents 状态，通过 tick 轮询子任务完成情况
   */
  async function tick(childId?:string){
    const watching="SELECT * FROM assistant_sessions WHERE archived_at IS NULL AND deleted_at IS NULL AND child_session_id IS NOT NULL AND status IN ('waiting_agents','stopped')";
    for(const s of childId?rows<AssistantSession>(watching+' AND child_session_id=?',childId):rows<AssistantSession>(watching)){
      if(busy.has(s.id)||!s.child_session_id)continue;try{
        const child=deps.child(s.child_session_id),digest=createHash('sha256').update(JSON.stringify(child.details)).digest('hex');
        if(child.cancelled||s.status==='stopped'){
          // Stop is asynchronous. Keep the link while a worker or verification process is still unresolved.
          if(!child.cancelled&&(!child.complete||child.status==='cancelled'))continue;
          event(s.id,'tool','delegation_result',child.details);
          if(s.status!=='stopped')event(s.id,'system','delegation_blocked',{content:'委派已取消，未通过验收。请检查协作记录后重新安排。'});
          db.prepare('UPDATE assistant_sessions SET child_session_id=NULL,status=?,version=version+1,updated_at=? WHERE id=?').run(s.status==='stopped'?'stopped':'attention',now(),s.id);
          continue;
        }
        if(child.complete&&child.status!=='cancelled'){event(s.id,'tool','delegation_result',child.details);db.prepare("UPDATE assistant_sessions SET child_session_id=NULL,status='running',started_at=?,version=version+1 WHERE id=?").run(now(),s.id);kick(s.id);continue;}
        const previous=row<{digest:string;last_wake_at:number;wakes:number}>('SELECT * FROM assistant_supervision WHERE session_id=?',s.id);
        if(!previous){db.prepare('INSERT INTO assistant_supervision VALUES (?,?,?,0)').run(s.id,digest,Date.now());continue;}
        const blocked=['attention','cancelled','rejected','clarifying','ready','plan_review'].includes(child.status);
        if((digest!==previous.digest||blocked&&previous.wakes===0)&&previous.wakes<6&&s.steps<24&&(blocked||Date.now()-previous.last_wake_at>=(deps.supervisionDebounceMs??30000))){
          db.prepare('UPDATE assistant_supervision SET digest=?,last_wake_at=?,wakes=wakes+1 WHERE session_id=?').run(digest,Date.now(),s.id);
          event(s.id,'system','supervision_event',{content:'员工状态或验收证据发生变化，ApiX 正在核对并决定下一步。',child:child.details});db.prepare("UPDATE assistant_sessions SET status='running',started_at=?,version=version+1 WHERE id=?").run(now(),s.id);kick(s.id);
        }else if(blocked&&(previous.wakes>=6||s.steps>=24||digest===previous.digest)){event(s.id,'system','delegation_blocked',{content:'员工流程需要处理，自动监督已暂停。请打开协作进度核对失败原因、自动修复记录及验收状态；处理后使用“检查并继续”。',child:child.details});update(s.id,'attention');}
      }catch(error){event(s.id,'system','error',{error:safeError(error)});update(s.id,'attention');}
    }
  }
  async function editMemory(id:string,input:Record<string,unknown>){const s=get(id);const old=notes(s.project_id).find(n=>n.title===input.title);if(input.delete===true){if(!old)throw new Error('记忆不存在');memory.remove(s.project_id,old.id,Number(input.version));}else memory.save(s.project_id,{...input,id:old?.id});event(id,'user','memory_edited',{title:input.title,deleted:input.delete===true});return (await details(id));}
  async function projectDiagnosis(id:string){const s=get(id);if(!deps.projectRoot)throw new Error('项目路径不可用');return (await projectJob(s.project_id,'diagnoseNodeProject',[deps.projectRoot(s.project_id)]));}
  async function approveNpm(id:string,input:Record<string,unknown>){const s=get(id);if(s.work_mode==='manager')throw new Error('管理模式不能配置执行命令');if(input.version!==s.version||input.approved!==true)throw new Error('请刷新并明确批准 npm 准备与检查');admitReview(s);if(deps.policy(s.project_id).mode==='read_only')throw new Error('项目只读');if(!deps.projectRoot)throw new Error('项目路径不可用');const c=(await projectJob(s.project_id,'verificationContract',[deps.projectRoot(s.project_id),{npm:{network:input.network},writablePaths:input.writablePaths}]));assertSession(s);admitReview(get(id));if(deps.policy(s.project_id).mode==='read_only')throw new Error('项目只读');if(input.contractVersion!==c.version)throw new Error('诊断或配置已变化，请重新查看批准内容');db.exec('SAVEPOINT npm_approval');try{event(id,'user','verification_contract',c);db.prepare('UPDATE assistant_sessions SET verification=NULL,version=version+1 WHERE project_id=?').run(s.project_id);db.exec('RELEASE npm_approval');}catch(e){db.exec('ROLLBACK TO npm_approval');db.exec('RELEASE npm_approval');throw e;}return (await details(id));}
  async function npmProposal(id:string,input:Record<string,unknown>){const s=get(id);if(!deps.projectRoot)throw new Error('项目路径不可用');return (await projectJob(s.project_id,'verificationContract',[deps.projectRoot(s.project_id),{npm:{network:input.network},writablePaths:input.writablePaths}]));}
  async function startTask(id:string,input:Record<string,unknown>){const s=get(id);if(s.message_channel)throw new Error('请在 Web 对话中启动项目任务');if(input.version!==s.version)throw new Error('会话版本已变化');admitReview(s);db.exec('SAVEPOINT assistant_task_start');try{deliveries.start(s,text(input.description,4000),assistantLimits(input.taskLimits));const saved=db.prepare("UPDATE assistant_sessions SET status='idle',needs_verification=0,verification=NULL,steps=0,version=version+1 WHERE id=? AND version=?").run(id,s.version);if(saved.changes!==1)throw new Error('任务状态写入未确认');db.exec('RELEASE assistant_task_start');}catch(e){db.exec('ROLLBACK TO assistant_task_start');db.exec('RELEASE assistant_task_start');throw e;}const baselineTask=deliveries.current(id);try{await deliveries.ensureBaseline(get(id));}catch(e){event(id,'system','task_baseline_limited',{taskId:baselineTask?.id,reason:safeError(e)});}return (await details(id));}
  const notifications=new Set<string>();
  function notify(childId:string){if(notifications.has(childId))return;notifications.add(childId);setTimeout(()=>{notifications.delete(childId);void tick(childId).catch(()=>{});},30).unref();}
  // 复用执行/安全门禁，并将模式、会话版本和审计事件原子保存，任一步失败都回滚。
  async function setOptimization(id:string,input:Record<string,unknown>){
    const s=get(id);admitReview(s);
    if(input.version!==s.version)throw new Error('会话版本已变化');
    if(!['standard','saving'].includes(String(input.mode)))throw new Error('优化模式无效');
    if(input.promptStrategy!==undefined&&!['legacy','stable-prefix-v1'].includes(String(input.promptStrategy)))throw new Error('提示词策略无效');
    if(input.promptStrategy!==undefined&&input.promptSettingsVersion!==projection.settings(id).promptSettingsVersion)throw new Error('提示词设置版本已变化，请刷新');
    db.exec('SAVEPOINT optimization_settings');try{
      db.prepare('INSERT INTO assistant_optimization VALUES (?,?) ON CONFLICT(session_id) DO UPDATE SET mode=excluded.mode').run(id,String(input.mode));
      if(input.promptStrategy!==undefined&&input.promptStrategy!==projection.settings(id).promptStrategy)projection.configure(id,input.promptStrategy as PromptStrategy,Number(input.promptSettingsVersion));
      db.prepare('UPDATE assistant_sessions SET version=version+1,updated_at=? WHERE id=?').run(now(),id);
      event(id,'system','optimization_changed',{mode:input.mode,...(input.promptStrategy!==undefined?{promptStrategy:input.promptStrategy}:{})});db.exec('RELEASE optimization_settings');
    }catch(e){db.exec('ROLLBACK TO optimization_settings;RELEASE optimization_settings');throw e;}
    return await details(id);
  }
  // 不写对话事件，确保首条消息仍能建立任务和交付基线。
  async function setWorkMode(id:string,input:Record<string,unknown>){
    const s=get(id),mode=input.workMode;
    if(s.message_channel)throw new Error('仅主对话支持切换工作模式');
    if(input.version!==s.version)throw new Error('会话版本已变化，请刷新后重试');
    if(mode!=='solo'&&mode!=='manager'&&mode!=='hybrid')throw new Error('工作模式无效');
    if(busy.has(id)||s.pending||s.child_session_id||['running','waiting_user','waiting_agents'].includes(s.status)||effects.pending(id)||unsavedSafety.has(id)){
      throw new Error('执行、审批、委派或安全核对尚未结束，无法切换工作模式');
    }
    if(mode!==s.work_mode){
      const saved=db.prepare('UPDATE assistant_sessions SET work_mode=?,version=version+1,updated_at=? WHERE id=? AND version=?').run(mode,now(),id,s.version);
      if(saved.changes!==1)throw new Error('会话版本已变化，请刷新后重试');
    }
    return details(id);
  }
  /** 切换会话所属 Bot：只允许空闲会话，避免人格/记忆在推理中途变化。 */
  async function setBot(id:string,input:Record<string,unknown>){
    const s=get(id);
    if(busy.has(id)||['running','waiting_agents','waiting_user'].includes(s.status))throw new Error('执行中不能切换 Bot，请先停止或等待本轮完成');
    if(input.version!==s.version)throw new Error('会话版本已变化，请刷新后重试');
    const botId=resolveBot(input.botId??input.bot_id);
    if(!botId)throw new Error('Bot 不存在');
    if(botId===s.bot_id)return (await details(id));
    db.exec('SAVEPOINT assistant_bot');try{
      db.prepare('UPDATE assistant_sessions SET bot_id=?,version=version+1,updated_at=? WHERE id=? AND version=?').run(botId,now(),id,s.version);
      event(id,'system','bot_switched',{botId});
      db.exec('RELEASE assistant_bot');
    }catch(error){db.exec('ROLLBACK TO assistant_bot;RELEASE assistant_bot');throw error;}
    return (await details(id));
  }
  /**
   * wakeForBot - 工作项评论/回答触发的 Bot 主循环唤醒
   *
   * 只在 Bot 最近一条会话空闲或已停止时接管；执行中、等待用户决定或已有 pending 请求时不抢占。
   * 返回是否真正唤醒，调用方据此决定是否消费唤醒队列。
   */
  function wakeForBot(botId:string,evidence:{itemId?:string|null;reason?:string;payload?:Record<string,unknown>;kind?:string;content?:string}={}){
    const session=row<AssistantSession>(`SELECT * FROM assistant_sessions WHERE bot_id=? AND archived_at IS NULL AND deleted_at IS NULL
      AND status IN ('idle','stopped','attention') AND pending IS NULL
      ORDER BY updated_at DESC,rowid DESC LIMIT 1`,botId);
    if(!session||busy.has(session.id))return {woken:false};
    const content=typeof evidence.content==='string'&&evidence.content.trim()?evidence.content.trim().slice(0,8000):'Bot 工作项有新动态，请查看后决定是否继续或向 owner 汇报。';
    event(session.id,'system',evidence.kind??'bot_item_wake',{itemId:evidence.itemId??null,reason:evidence.reason??'comment',payload:evidence.payload??{},content});
    db.prepare("UPDATE assistant_sessions SET status='running',steps=0,version=version+1,started_at=?,updated_at=? WHERE id=? AND status=?").run(now(),now(),session.id,session.status);
    kick(session.id);
    return {woken:true,sessionId:session.id};
  }
  return {turnStream,streamPhase,setWorkMode,setOptimization,setBot,wakeForBot,isBusy:(id:string)=>{get(id);return busy.has(id);},contextInfo,contextCandidates,projectContextCandidates,upsertContextPin,removeContextPin,setContextExcluded,listContextRules,saveContextRule,removeContextRule,compact,projectDiagnosis,approveNpm,npmProposal,create,createChannelSession,acceptChannelMessage:acceptMessage,details,list,desktopWorkerRequests,message,readMedia:media.read,reply,stop,resume,tick,notify,notes,remember,editMemory,eventPage,startTask,reviewDelivery,delivery:(id:string,deliveryId:string)=>deliveries.get(get(id),deliveryId),deliveryFile:(id:string,deliveryId:string,args:Record<string,unknown>)=>deliveries.readFile(get(id),deliveryId,args),readOutput:(id:string,args:Record<string,unknown>)=>{get(id);return outputs.read(id,args);}};
}
