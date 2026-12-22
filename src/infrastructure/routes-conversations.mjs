import { saveProjectMemorySettings, assistantCompact, assistantOptimization, assistantUpsertContextPin, assistantRemoveContextPin, assistantSetContextExcluded, saveProjectContextRule, removeProjectContextRule, assistantNpmProposal, assistantApproveNpm, saveConversationModel, assistantStartTask, assistantReviewDelivery, changeChatHistory, createCoordinationSession, answerCoordinationSession, confirmCoordinationSession, dispatchCoordinationSession, reviseCoordinationSession, discussCoordinationSession, setCoordinationInteractionMode, editCoordinationPlan, instructCoordinationEmployee, runPlanningMeeting, applyPlanningMeeting, stopCoordinationSession, resumeAutonomySession, createAssistantSession, assistantMedia, assistantMessage, assistantReply, assistantStop, assistantResume, assistantEditMemory, assistantUndoChanges, assistantSwitchBot, assistantSetWorkMode, createAssistantCheckpoint, previewAssistantCheckpointRestore, restoreAssistantCheckpoint, forkAssistantCheckpoint } from '../../control-plane.mjs';
import { get, post, messageLimit, configLimit } from './route-definition.mjs';

export const conversationsRoutes = [
  // ===== 对话与会话写操作（消息类限额 256KB）=====
  // 对话模型配置保存
  post(/^\/api\/conversation-models\/(assistant|coordination)\/([^/]+)$/,({m,body})=>saveConversationModel(m[1],m[2],body),configLimit),
  // 助手会话：npm 提案与审批
  post(/^\/api\/assistant\/sessions\/([^/]+)\/npm-proposal$/,({m,body})=>assistantNpmProposal(m[1],body)),
  post(/^\/api\/assistant\/sessions\/([^/]+)\/npm-approval$/,({m,body})=>assistantApproveNpm(m[1],body)),
  // 助手会话：创建/发消息/启动任务/交付审查/回复/停止/恢复
  post(/^\/api\/assistant\/sessions$/,({body})=>createAssistantSession(body)),
  post(/^\/api\/assistant\/sessions\/([^/]+)\/messages$/,({m,body})=>assistantMessage(m[1],body),messageLimit),
  post(/^\/api\/assistant\/sessions\/([^/]+)\/channel-messages$/,({m,body})=>assistantMessage(m[1],body),[6*1024*1024,true]),
  get(/^\/api\/assistant\/sessions\/([^/]+)\/media\/([^/]+)$/,({m,res})=>{
    const file=assistantMedia(m[1],m[2]);
    const name=encodeURIComponent(Buffer.from(file.name).toString('utf8')).replace(/[!'()*]/g,c=>'%'+c.charCodeAt(0).toString(16));
    res.writeHead(200,{'Content-Type':file.mime,'Content-Length':file.bytes.byteLength,
      'Content-Disposition':(file.inline?'inline':'attachment')+"; filename*=UTF-8''"+name,
      'Cache-Control':'no-store','X-Content-Type-Options':'nosniff','Cross-Origin-Resource-Policy':'same-origin','Content-Security-Policy':"default-src 'none'"});
    res.end(file.bytes);
  },{raw:true}),
  post(/^\/api\/assistant\/sessions\/([^/]+)\/tasks$/,({m,body})=>assistantStartTask(m[1],body),messageLimit),
  post(/^\/api\/assistant\/sessions\/([^/]+)\/delivery-review$/,({m,body})=>assistantReviewDelivery(m[1],body),messageLimit),
  post(/^\/api\/assistant\/sessions\/([^/]+)\/reply$/,async({m,body})=>assistantReply(m[1],body),messageLimit),
  post(/^\/api\/assistant\/sessions\/([^/]+)\/stop$/,({m})=>assistantStop(m[1])),
  post(/^\/api\/assistant\/sessions\/([^/]+)\/resume$/,({m,body})=>assistantResume(m[1],body)),
  // 只允许空闲会话切换工作模式或 Bot；执行中由主循环拒绝。
  post(/^\/api\/assistant\/sessions\/([^/]+)\/work-mode$/,({m,body})=>assistantSetWorkMode(m[1],body),configLimit),
  post(/^\/api\/assistant\/sessions\/([^/]+)\/bot$/,({m,body})=>assistantSwitchBot(m[1],body),configLimit),
  // 助手会话：优化/压缩/记忆编辑/记忆设置
  post(/^\/api\/assistant\/sessions\/([^/]+)\/optimization$/,({m,body})=>assistantOptimization(m[1],body),configLimit),
  post(/^\/api\/assistant\/sessions\/([^/]+)\/compact$/,async({m,body})=>assistantCompact(m[1],body),messageLimit),
  post(/^\/api\/assistant\/sessions\/([^/]+)\/context\/pins$/,({m,body})=>assistantUpsertContextPin(m[1],body),configLimit),
  post(/^\/api\/assistant\/sessions\/([^/]+)\/context\/pins\/([^/]+)\/remove$/,({m})=>assistantRemoveContextPin(m[1],m[2]),configLimit),
  post(/^\/api\/assistant\/sessions\/([^/]+)\/context\/exclusions$/,({m,body})=>assistantSetContextExcluded(m[1],body),configLimit),
  post(/^\/api\/projects\/([^/]+)\/context-rules$/,({m,body})=>saveProjectContextRule(m[1],body),configLimit),
  post(/^\/api\/projects\/([^/]+)\/context-rules\/([^/]+)\/remove$/,({m})=>removeProjectContextRule(m[1],m[2]),configLimit),
  post(/^\/api\/assistant\/sessions\/([^/]+)\/memory$/,({m,body})=>assistantEditMemory(m[1],body)),
  // 会话级撤销：只还原本会话文件工具改过、且此后没被别人改过的文件
  post(/^\/api\/assistant\/sessions\/([^/]+)\/changes\/undo$/,({m,body})=>assistantUndoChanges(m[1],body),configLimit),
  // 主对话逐轮检查点：手动快照、预览恢复、确认恢复、从检查点开新会话
  post(/^\/api\/assistant\/sessions\/([^/]+)\/checkpoints$/,({m,body})=>createAssistantCheckpoint(m[1],body),configLimit),
  post(/^\/api\/assistant\/sessions\/([^/]+)\/checkpoints\/([^/]+)\/preview$/,({m,body})=>previewAssistantCheckpointRestore(m[1],m[2],body),configLimit),
  post(/^\/api\/assistant\/sessions\/([^/]+)\/checkpoints\/([^/]+)\/restore$/,({m,body})=>restoreAssistantCheckpoint(m[1],m[2],body),configLimit),
  post(/^\/api\/assistant\/sessions\/([^/]+)\/checkpoints\/([^/]+)\/fork$/,({m,body})=>forkAssistantCheckpoint(m[1],m[2],body),configLimit),
  post(/^\/api\/projects\/([^/]+)\/memory-settings$/,({m,body})=>saveProjectMemorySettings(m[1],body),configLimit),
  // 协调会话：创建/讨论/切换交互模式/编辑计划
  post(/^\/api\/coordination\/sessions$/,({body})=>createCoordinationSession(body)),
  post(/^\/api\/coordination\/sessions\/([^/]+)\/messages$/,async({m,body})=>discussCoordinationSession(m[1],body),messageLimit),
  post(/^\/api\/coordination\/sessions\/([^/]+)\/mode$/,({m,body})=>setCoordinationInteractionMode(m[1],body)),
  post(/^\/api\/coordination\/sessions\/([^/]+)\/plan$/,({m,body})=>editCoordinationPlan(m[1],body),configLimit),
  // 协调会话：规划会议（运行与应用）
  post(/^\/api\/coordination\/sessions\/([^/]+)\/planning-meetings$/,async({m,body})=>runPlanningMeeting(m[1],body),configLimit),
  post(/^\/api\/coordination\/sessions\/([^/]+)\/planning-meetings\/apply$/,({m,body})=>applyPlanningMeeting(m[1],body)),
  // 协调会话：回答/确认/分派/修订/指令
  post(/^\/api\/coordination\/sessions\/([^/]+)\/answers$/,({m,body})=>answerCoordinationSession(m[1],body),messageLimit),
  post(/^\/api\/coordination\/sessions\/([^/]+)\/confirm$/,async({m,body})=>confirmCoordinationSession(m[1],body),messageLimit),
  post(/^\/api\/coordination\/sessions\/([^/]+)\/dispatch$/,({m,body})=>dispatchCoordinationSession(m[1],body)),
  post(/^\/api\/coordination\/sessions\/([^/]+)\/revise$/,({m,body})=>reviseCoordinationSession(m[1],body),messageLimit),
  post(/^\/api\/coordination\/sessions\/([^/]+)\/instructions$/,({m,body})=>instructCoordinationEmployee(m[1],body),messageLimit),
  // 协调会话：自治恢复与停止
  post(/^\/api\/coordination\/sessions\/([^/]+)\/autonomy\/resume$/,({m,body})=>resumeAutonomySession(m[1],body)),
  post(/^\/api\/coordination\/sessions\/([^/]+)\/stop$/,({m,body})=>stopCoordinationSession(m[1],body)),
  // 聊天历史修改（assistant 或 coordination 类型）
  post(/^\/api\/chat-history\/(assistant|coordination)\/([^/]+)$/,({m,body})=>changeChatHistory(m[1],m[2],body)),
];
