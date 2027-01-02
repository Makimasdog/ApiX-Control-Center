import {launchFetch} from './launch-controls.js';
import {projectExecutionMode,sessionAccess,supportsDirectChat} from './session-tools.js';
import {mountSessionHandoff} from './session-handoff.js';
import {mountWorkspaceIde} from './workspace-ide.js';
import {mountWorkspaceTabs} from './workspace-tabs.js';
import {mountWorkspaceResume} from './workspace-resume.js';
import {sceneStore} from './workspace-continuity.js';
import {mountTaskTelemetry} from './task-telemetry.js';
import {draftStore,externalDraftId,failedDrafts,showOldDrafts,externalTargetCandidates,workspaceStateStore,type DraftScope,type RightPanelKind} from './workspace-continuity.js';
import {systemMessage} from './display-terms.js';
import {interactionForm,type RuntimeInteraction} from './runtime-interaction-form.js';
import {mountPersonalMemory} from './personal-memory.js';
import {mountBotItems} from './bot-items.js';
import {mountBotOps} from './bot-ops.js';
import {tokenUsageView} from './token-usage-view.js';
import {renderContextControl,bindContextControlEvents} from './context-control-panel.js';
import {mountComposerMentionPicker,type ComposerMentionHandle} from './composer-mention-picker.js';
import {extractClipboardImages,formatAttachmentSize,readAttachments} from './assistant-media.js';
import {html} from './html.js';
import {deliveryView} from './delivery-view.js';
import {conversationModelPicker} from './conversation-model.js';
import {mountTranscript, shouldShowScrollBottom} from './assistant-transcript.js';
import {ConversationParser} from './conversation-stream.js';
import {applyTurnFrame,visibleLocalSends,recoverDraftWithoutClobber,type TurnPreview,type LocalSend} from './assistant-stream.js';
import {approvalLabel,toolResultSucceeded,todoMarkup,toolSummary,type SessionTodo} from './assistant-view.js';
import {PERMISSION_MODE_ORDER,permissionOption,permissionLabels,permissionShortLabels,permissionShortLabel,resolveModeChange,projectScopeNote} from './permission-labels.js';
import {mountCollaborationScene,type CollaborationActivity,type CollaborationSpeech} from './collaboration-scene.js';
import {mountProjectFiles} from './project-files.js';
import {mountProjectGit} from './project-git.js';
import {mountCheckpointsPanel} from './checkpoints.js';
import {closeDialog,errorState,installDialogMotion,retryButton,skeletonList,toast,usageBar} from './ui.js';
type Pending={id:string;kind:string;question:string;tool?:string;toolDescription?:string;toolVersion?:string;args?:unknown;options?:string[];multiple?:boolean};
type ChildAttention={childSessionId:string;reason:string;taskId:string|null;fingerprint?:string|null;title?:string;unlinked?:boolean;canResume?:boolean;autoRepair?:boolean;employeeId?:string|null};
type Bot={id:string;name:string;purpose:string;template:string;status:string;home_dir:string;model_binding:string|null;created_at:string;updated_at:string};
type BotCatalog={bots:Bot[];templates:{id:string;label:string;description:string}[];defaultBotId:string};
const workModes={solo:'ApiX 独立完成，不委派',manager:'ApiX 拆分任务，团队执行',hybrid:'ApiX 按需独立完成或委派'};
type WorkMode=keyof typeof workModes;
type TaskLimits={files:'project'|'read'|'none';network:boolean;commands:boolean};
type Session={taskLimits?:TaskLimits;independentActive?:boolean;independentReports?:unknown[];liveAnswer?:string;todos?:SessionTodo[];workMode?:WorkMode;bot_id?:string|null;bot?:{id:string;name:string;purpose?:string;template?:string;status?:string}|null;completionReview?:string|null;modelConfigurationBlocked?:boolean;modelConfigurationDetail?:{status:number|null;failedModel:string|null;model:string;followsManager:boolean;category:string};streamRetryAvailable?:boolean;turnToolsStarted?:boolean;recoveryRequired?:boolean;childAttention?:ChildAttention|null;promptStrategy?:'legacy'|'stable-prefix-v1';promptSettingsVersion?:number;generation?:string|null;message_channel?:'wechat'|'telegram'|'discord'|null;optimizationMode?:'standard'|'saving';task_id?:string|null;limits?:{maxCalls:number};review?:any;capabilities?:{managedCommands:{available:boolean;reason:string|null}};verificationStatus?:string;acceptanceStatus?:string;id:string;project_id:string;title:string;status:string;version:number;steps:number;summary:string;child_session_id:string|null;busy:boolean;pending:Pending|null;workerInteractions?:RuntimeInteraction[];previousEventId:number|null;events:{id:number;role:string;kind:string;body:Record<string,unknown>}[];notes:{title:string;content:string;source:string;version:number;kind:string;status:string}[];policy:{mode:string;version:number};policySource?:{source:string;at?:string|null;actor?:string|null;previousMode?:string|null;note?:string}|null};
const root=document.querySelector<HTMLElement>('#page-assistant')!;
root.innerHTML=html`<div class="assistant-workspace"><section class="assistant-main"><header class="assistant-header"><div class="assistant-header-context"><button id="assistant-menu" type="button" class="icon-button" aria-label="打开导航" aria-expanded="false" aria-controls="main-navigation"><svg class="icon" aria-hidden="true"><use href="#icon-panel"/></svg></button><button id="workspace-back" type="button" aria-label="返回上一个标签" title="返回上一个标签"><svg class="icon" aria-hidden="true"><use href="#icon-chevron"/></svg></button><div id="workspace-tabs" role="tablist" aria-label="打开的会话和文件、终端"></div><button id="assistant-new" type="button" aria-label="新对话" title="新对话"><svg class="icon" aria-hidden="true"><use href="#icon-plus"/></svg></button></div><div class="assistant-header-actions"><button id="workspace-terminal" type="button" aria-label="新建本机终端" title="新建本机终端 (Ctrl+&#96;)" aria-keyshortcuts="Control+&#96;"><svg class="icon" aria-hidden="true"><use href="#icon-terminal"/></svg></button><button id="assistant-bot" type="button" class="text-action" aria-controls="bot-quick" aria-expanded="false" aria-label="智能体 · ApiX 助手" title="当前智能体"><svg class="icon" aria-hidden="true"><use href="#icon-cube"/></svg><span class="action-label">智能体 · ApiX 助手</span></button>
  <div id="bot-quick" popover="auto" role="group" aria-label="智能体快捷操作">
    <strong id="bot-quick-current"></strong>
    <div id="bot-quick-list" role="group" aria-label="切换到内置助手"></div>
    <button type="button" id="bot-quick-new">新建对话</button>
    <button type="button" id="workspace-cli" aria-haspopup="dialog">在终端启动 CLI</button>
    <button type="button" id="bot-quick-target">选择消息接收方</button>
    <button type="button" id="bot-quick-settings">管理外部连接</button>
    <div id="bot-quick-status" role="status"></div>
  </div>
  <details id="assistant-tools"><summary class="text-action" aria-label="对话工具"><svg class="icon" aria-hidden="true"><use href="#icon-dots"/></svg><span class="action-label">工具</span></summary>
    <div class="tool-options"><button id="assistant-items" class="text-action" aria-haspopup="dialog" aria-label="工作项" title="当前智能体的工作项"><svg class="icon" aria-hidden="true"><use href="#icon-check"/></svg><span class="action-label">工作项</span></button>
  <button id="assistant-bot-ops" class="text-action" aria-haspopup="dialog" aria-label="消息与自动化" title="智能体消息、等待回复与自动化"><svg class="icon" aria-hidden="true"><use href="#icon-chat"/></svg><span class="action-label">消息与自动化</span></button>
  <button id="assistant-personal-memory" class="text-action" aria-haspopup="dialog" aria-label="个人记忆" title="个人记忆"><svg class="icon" aria-hidden="true"><use href="#icon-bookmark"/></svg><span class="action-label">个人记忆</span></button></div>
  </details>
  <button id="assistant-details" class="text-action" aria-expanded="false" aria-controls="assistant-inspector" aria-label="详情" title="详情"><svg class="icon" aria-hidden="true"><use href="#icon-layers"/></svg><span class="action-label">详情</span></button>
  <button id="assistant-files-toggle" class="text-action" aria-expanded="false" aria-controls="assistant-files-pane" aria-label="文件" title="文件"><svg class="icon" aria-hidden="true"><use href="#icon-folder"/></svg><span class="action-label">文件</span></button>
  <button id="assistant-git-toggle" class="text-action" aria-expanded="false" aria-controls="assistant-git-pane" aria-label="源代码管理" title="源代码管理"><svg class="icon" aria-hidden="true"><use href="#icon-git-branch"/></svg><span class="action-label">源代码管理</span><span class="git-change-badge" id="assistant-git-badge" hidden>0</span></button>
  <button id="assistant-checkpoints-toggle" class="text-action" aria-expanded="false" aria-controls="assistant-checkpoints-pane" aria-label="检查点" title="检查点与恢复"><svg class="icon" aria-hidden="true"><use href="#icon-history"/></svg><span class="action-label">检查点</span></button>
  <button id="assistant-advanced" class="text-action" hidden aria-label="协作进度" title="协作进度"><svg class="icon" aria-hidden="true"><use href="#icon-activity"/></svg><span class="action-label">协作进度</span></button>
  <button id="assistant-config" class="text-action" hidden aria-label="协作设置" title="协作设置"><svg class="icon" aria-hidden="true"><use href="#icon-settings"/></svg><span class="action-label">协作设置</span></button>
  </div></header><section class="assistant-team" aria-label="协作工作台"><details id="assistant-team-details" class="assistant-team-details"><summary><svg class="icon" aria-hidden="true"><use href="#icon-chevron"/></svg><strong>协作工作台</strong><small id="assistant-team-summary">尚未委派角色任务</small></summary><div class="assistant-team-body"><p class="assistant-team-note">主会话统筹目标，角色过程与成果在此汇合。</p><div id="assistant-workers"><p class="assistant-team-empty">尚无角色执行。向 ApiX 描述目标后，可在这里跟进委派。</p></div><div class="assistant-team-foot"><button class="text-action" id="assistant-employees">角色与任务</button></div></div></details></section><div class="assistant-transcript-stage"><div id="assistant-transcript" class="assistant-transcript" aria-live="polite"></div><nav id="assistant-minimap" class="assistant-minimap" aria-label="对话消息刻度" hidden></nav></div><button id="assistant-scroll-bottom" class="assistant-scroll-bottom" type="button" hidden aria-label="回到底部" title="回到底部">↓ 回到底部</button><p id="assistant-error" role="alert"></p><div class="assistant-compose-wrap"><details id="assistant-todos" hidden></details><div id="assistant-pending"></div><section id="assistant-worker-interactions" aria-label="角色等待你的决定" hidden></section><div class="assistant-resume-bar" id="assistant-resume-bar" hidden><div id="assistant-resume-status"></div><button id="assistant-resume" type="button" class="outline-button">检查并继续</button></div><p id="assistant-recovery-hint" role="status" hidden></p><form id="assistant-form" class="assistant-composer"><div id="assistant-attachment-chips" class="assistant-attachment-chips" hidden></div><div id="assistant-advanced-toggle-row" class="assistant-advanced-toggle-row"><button type="button" id="assistant-advanced-toggle" aria-expanded="false" aria-controls="assistant-advanced-fields">高级选项</button></div><textarea id="assistant-input" rows="2" maxlength="10000" placeholder="向 ApiX 描述任务，也可以在执行中补充要求…" aria-label="给 ApiX 的消息"></textarea><div id="assistant-advanced-fields" class="assistant-advanced-fields"><div class="assistant-media-controls"><label class="attach-control"><svg class="icon" aria-hidden="true"><use href="#icon-attach"/></svg><span id="attachment-label">添加附件</span><input id="assistant-attachments" type="file" multiple aria-label="添加附件"></label><label title="只决定你发出的消息按 Markdown 还是纯文本发送；ApiX 的回复始终按 Markdown 安全渲染"><input id="assistant-markdown" type="checkbox">我的消息按 Markdown 发送</label></div><div class="assistant-compose-toolbar">
  <div class="assistant-compose-mode">
    <label class="ws-agent-pick" title="选择本条消息的接收方"><svg class="icon" aria-hidden="true"><use href="#icon-spark"/></svg><select id="assistant-agent-select" aria-label="消息接收方"><option value="builtin">内置助手 ApiX</option></select></label><label class="ws-agent-pick ws-agent-target" id="assistant-agent-target-wrap" hidden title="选择新建或续接本项目已有的外部直聊"><select id="assistant-agent-target" aria-label="外部直聊目标"><option value="">新建外部直聊</option></select></label><span id="assistant-agent-hint" class="ws-agent-hint" role="status"></span>
    <div class="assistant-work-mode">
      <label>工作模式<select id="assistant-work-mode" aria-describedby="work-mode-hint">
        <option value="solo">独立</option><option value="manager">管理</option><option value="hybrid" selected>混合</option>
      </select></label>
      <span id="work-mode-hint" role="status"></span>
      <button type="button" class="text-action" popovertarget="team-setup">团队设置</button>
      <section id="team-setup" popover aria-label="团队协作设置">
        <strong>团队协作</strong><p>工作模式只决定如何分工，执行权限单独设置。自动协作需要项目授权和所选角色授权，并在自主交付中批准验收命令。切换模式不会授权。</p>
        <button type="button" class="outline-button" data-team-setup="roles">团队管理</button>
        <button type="button" class="outline-button" data-team-setup="workflow">项目与角色授权</button>
        <button type="button" class="outline-button" data-team-setup="autonomy">自主交付与验收命令</button>
      </section>
    </div>
    <label class="assistant-mode" data-risk="high"><select id="assistant-execution-mode" aria-label="执行方式" aria-describedby="assistant-mode-hint"></select></label>
    <button id="assistant-stop" type="button" class="text-action" hidden>停止</button>
  </div>
  <div class="assistant-compose-actions">
    <div id="assistant-model"><button type="button" class="outline-button" data-choose-conversation-model>模型与思考强度</button></div>
    <button id="assistant-handoff-btn" type="button" class="outline-button assistant-handoff-trigger" title="将当前会话脱敏交接给指定 Agent（也可在输入框键入 @）">交接<span id="assistant-handoff-badge" class="git-change-badge" hidden>0</span></button>
    <span id="assistant-context-pill" class="assistant-context-pill" role="button" tabindex="0" style="cursor:pointer" hidden title="当前会话上下文占用 · 点击查看详情"></span>
    <button type="submit" class="send-button" aria-label="发送给 ApiX"><svg class="icon" aria-hidden="true"><use href="#icon-send"/></svg><span aria-hidden="true">…</span></button>
  </div>
</div>
</form></div><div class="workspace-context"><p id="assistant-compose-project" class="assistant-compose-project"><svg class="icon" aria-hidden="true"><use href="#icon-folder"/></svg><button type="button" class="text-action" id="assistant-compose-project-name">选择项目</button></p><span id="assistant-msg-count" class="assistant-msg-count" hidden></span><strong hidden id="assistant-project">主对话</strong><span id="assistant-status" class="assistant-status"><i class="assistant-status-dot" data-status="idle" aria-hidden="true"></i><span id="assistant-status-text">等待消息</span></span></div><p id="assistant-mode-source" class="assistant-mode-source" hidden></p><small id="assistant-mode-hint" title="自动执行可修改文件、运行命令和测试，可能产生模型费用。">自动执行（可修改文件、运行命令）· 可能产生费用</small><p id="assistant-channel-hint" hidden>此对话来自外部渠道，请通过原渠道继续。</p></div><div class="ws-terminal-dock" id="ws-terminal-dock" data-open="false"><button type="button" class="ws-terminal-dock-toggle" id="ws-terminal-dock-toggle" aria-expanded="false" aria-controls="ws-terminal-dock" title="展开或折叠底部终端 (Ctrl+&#96;)"><svg class="icon" aria-hidden="true"><use href="#icon-terminal"/></svg><span>终端</span><span class="ws-terminal-dock-status" id="ws-terminal-dock-status">已折叠</span><svg class="icon ws-terminal-dock-chevron" aria-hidden="true"><use href="#icon-chevron"/></svg></button><button type="button" class="ws-terminal-dock-close" id="ws-terminal-dock-close" aria-label="收起终端" title="收起终端" hidden><svg class="icon" aria-hidden="true"><use href="#icon-close"/></svg></button></div></section><aside class="ws-splitter" id="ws-right-splitter" role="separator" aria-orientation="vertical" aria-label="拖动调整右侧面板宽度" aria-controls="ws-right" tabindex="0"></aside><aside class="ws-right" id="ws-right" aria-label="右侧面板"><div class="ws-right-tabs" role="tablist" aria-label="右侧面板视图"><button type="button" class="ws-right-tab" role="tab" data-ws-right-tab="files" aria-selected="false" title="项目文件"><svg class="icon" aria-hidden="true"><use href="#icon-folder"/></svg><span>文件</span><span class="ws-tab-count" id="ws-right-files-count" hidden></span></button><button type="button" class="ws-right-tab" role="tab" data-ws-right-tab="git" aria-selected="false" title="Git 变更"><svg class="icon" aria-hidden="true"><use href="#icon-git-branch"/></svg><span>Git</span><span class="ws-tab-count" id="ws-right-git-count" hidden></span></button><button type="button" class="ws-right-tab" role="tab" data-ws-right-tab="process" aria-selected="false" title="执行过程与详情"><svg class="icon" aria-hidden="true"><use href="#icon-activity"/></svg><span>过程</span></button><button type="button" class="ws-right-tab" role="tab" data-ws-right-tab="checkpoints" aria-selected="false" title="逐轮检查点与恢复"><svg class="icon" aria-hidden="true"><use href="#icon-history"/></svg><span>检查点</span></button></div><div class="ws-right-body"><p class="ws-right-empty" id="ws-right-empty">右侧面板：查看项目文件、Git 变更、执行过程或检查点。</p><aside id="assistant-files-pane" class="workspace-files-pane" aria-label="项目文件树与预览" hidden></aside><aside id="assistant-git-pane" class="workspace-git-pane" aria-label="源代码管理" hidden></aside><aside id="assistant-checkpoints-pane" class="workspace-checkpoints-pane" aria-label="逐轮检查点与恢复" hidden></aside><aside id="assistant-inspector" class="assistant-inspector"><header class="workspace-files-bar"><button type="button" class="files-bar-btn" id="inspector-files" title="切换到文件树" aria-label="切换到文件树"><svg class="icon" aria-hidden="true"><use href="#icon-folder"/></svg></button><h2>工作详情</h2><button type="button" class="files-bar-btn" id="inspector-close" title="收起详情" aria-label="收起详情"><svg class="icon" aria-hidden="true"><use href="#icon-close"/></svg></button></header><section><h3>Node/npm 项目接入</h3><button id="npm-diagnose" type="button" class="outline-button">只读诊断项目</button><div id="npm-diagnosis"></div><form id="npm-proposal"><label>允许修改的源码路径（逗号分隔）<input name="paths" value="src" maxlength="1000" required></label><label><input name="network" type="checkbox">批准 npm 公共仓库下载（不包含安装脚本或模型费用）</label><button type="submit" class="outline-button">生成准备与检查方案</button></form><div id="npm-plan"></div></section><p id="assistant-inspect-status">选择项目后开始对话。</p><section><h3>工具与角色</h3><div id="assistant-activity"></div><div id="assistant-child"></div></section><section><h3>本任务交付</h3><div id="assistant-delivery"></div><p id="task-limit-status"></p><details><summary>开始下一任务</summary><form id="assistant-task-form"><label>本任务限制<select id="task-limit"><option value="default">沿用项目授权</option><option value="read">项目只读 · 禁命令 · 允许联网推理</option><option value="project">项目读写 · 禁命令 · 允许联网推理</option><option value="offline">禁止联网（主助手将拒绝启动）</option><option value="none">禁止读文件（主助手将拒绝启动）</option></select></label><small>禁命令同时关闭技能、MCP 和委派。<a href="/sandbox.html">进入离线试用</a></small><input name="description" maxlength="4000" placeholder="下一任务目标" aria-label="下一任务目标" required><button type="submit" class="outline-button">开始下一任务并发送</button></form></details></section><section><h3>本会话文件改动</h3><div id="assistant-changes" aria-live="polite">打开详情后读取本会话改过的文件。</div></section><section><h3>Token 用量与优化</h3><button id="assistant-usage-refresh" type="button" class="outline-button">刷新任务用量</button><div id="assistant-usage" aria-live="polite">选择对话后查看任务用量。</div><form id="assistant-optimization"><label>上下文模式<select name="mode"><option value="standard">标准</option><option value="saving">节省</option></select></label><label id="assistant-prompt-strategy" hidden>输入布局<select name="promptStrategy"><option value="legacy">现有布局</option><option value="stable-prefix-v1">稳定布局（试验）</option></select></label><button type="submit" class="outline-button">应用模式</button><small>节省模式按需加载工具参数并折叠较旧结果；完整记录可回读。空闲且安全状态已确认时可修改。</small></form><p id="assistant-optimization-status" role="status"></p></section><section><h3>上下文占用</h3><button id="assistant-context-refresh" type="button" class="outline-button">查看上下文占用</button><div id="assistant-budget" aria-live="polite"></div><form id="assistant-compact"><label>压缩时重点保留<textarea name="focus" maxlength="2000" placeholder="例如：验收标准、未完成事项和文件引用"></textarea></label><button type="submit" class="outline-button">压缩历史</button><small>调用当前模型，按现有费用预算执行；原始记录保留。</small></form></section><section><h3>工作摘要</h3><pre id="assistant-context">暂无压缩摘要；原始记录持续保存。</pre></section><section><h3>项目记忆</h3><div id="assistant-notes"></div><details><summary>添加或修改记忆</summary><form id="assistant-memory"><input name="title" placeholder="记忆标题" maxlength="120" required aria-label="记忆标题"><textarea name="content" placeholder="项目约定或偏好" maxlength="3000" required aria-label="记忆内容"></textarea><button type="submit" class="outline-button">保存记忆</button></form></details></section></aside></div></aside></div><dialog id="assistant-dialog" class="assistant-dialog" aria-labelledby="assistant-question"><form id="assistant-request"><h2 id="assistant-question"></h2><div id="assistant-options"></div><p id="assistant-request-error" role="alert"></p><textarea id="assistant-choice-text" maxlength="4000" placeholder="也可以补充说明" aria-label="补充回答"></textarea><div class="assistant-request-actions"><button id="assistant-request-dismiss" type="button" class="text-action">稍后处理</button>
  <button id="assistant-deny" type="button" class="outline-button">拒绝</button>
  <button id="assistant-approve" type="submit" class="primary-button">提交选择</button></div></form></dialog><dialog id="bot-dialog" class="assistant-dialog bot-dialog" aria-labelledby="bot-dialog-title"><form method="dialog"><h2 id="bot-dialog-title">智能体</h2><p class="bot-dialog-intro">选择主对话身份。每个智能体有独立的记忆和工作目录。切换只影响之后的消息，已有记录保留。</p><button type="button" class="text-action" data-close>关闭</button></form><p id="bot-current" class="bot-current" role="status"></p><div class="bot-shortcuts" role="group" aria-label="当前智能体工具">
    <button type="button" data-tool="assistant-items">工作项</button>
    <button type="button" data-tool="assistant-bot-ops">消息与自动化</button>
    <button type="button" data-tool="assistant-personal-memory">个人记忆</button>
    <button type="button" data-tool="team-roles-open">团队角色提示词与项目权限</button>
  </div><div id="bot-list" class="bot-list" aria-busy="true">正在读取智能体…</div>
  <form id="bot-edit" class="stacked-form" hidden>
    <h3>编辑智能体</h3>
    <label>名称<input name="name" maxlength="40" required autocomplete="off"></label>
    <label>用途<input name="purpose" maxlength="200" autocomplete="off"></label>
    <label>模型绑定（JSON，留空清除）<textarea name="modelBinding" rows="3" maxlength="4000" spellcheck="false"></textarea></label>
    <div class="bot-shortcuts"><button type="submit">保存修改</button><button type="button" id="bot-edit-cancel">取消</button><button type="button" id="bot-delete">删除智能体</button></div>
    <p role="status"></p>
  </form>
  <form id="bot-create" class="stacked-form"><h3>从模板新建</h3><label>名称<input name="name" maxlength="40" required autocomplete="off"></label><label>用途<input name="purpose" maxlength="200" placeholder="这个智能体负责什么" autocomplete="off"></label><label>模板<select name="template" required></select></label><button type="submit" class="outline-button">创建智能体</button></form><p id="bot-status" role="status"></p></dialog>`;
const $=<T extends HTMLElement>(selector:string)=>root.querySelector<T>(selector)!;
const collaborationHost=document.createElement('div');
collaborationHost.className='collaboration-scene';
collaborationHost.hidden=true;
$('#assistant-workers').before(collaborationHost);
const updateCollaboration=mountCollaborationScene(collaborationHost);
const filesToggle=$<HTMLButtonElement>('#assistant-files-toggle');
const gitToggle=$<HTMLButtonElement>('#assistant-git-toggle');
const checkpointsToggle=$<HTMLButtonElement>('#assistant-checkpoints-toggle');
const gitBadge=$<HTMLElement>('#assistant-git-badge');
let blankTab=false;
let projectId='',current:Session|null=null,threadId='',active=false,loading=false,generation=0,lastRequest='',lastChildAttention='',posting=false;
let restoringProjectState=false,restoredScrollFor='',secretToastShown='';
let mentionPicker:ComposerMentionHandle|null=null;
const ide=mountWorkspaceIde(root);
const inIde=()=>document.body.dataset.workspaceView==='IDE';
const updateResume=mountWorkspaceResume(root);
const tabs=mountWorkspaceTabs(root,(tab,restore)=>{
  if(tab.kind==='file') { void filesController.openFile(tab.id,restore); return; }
  if(tab.kind==='diff') { const sep=tab.id.indexOf(':'); void gitController.openDiff(tab.id.slice(sep+1),tab.id.slice(0,sep) as 'staged'|'unstaged'|'untracked'|'conflict',restore); return; }
  if(projectId&&!restoringProjectState)workspaceStateStore.setActiveTab(projectId,{kind:'chat',id:tab.id,title:tab.title||'主对话'});
  if(tab.id===threadId) tabs.chat(projectId,threadId,current?.title);
  else {
    selectSession(tab.id);
    blankTab=!tab.id;
    void refresh();
  }
},{
  canClose:tab=>{
    if(tab.kind!=='file') return true;
    const ok = filesController.confirmDiscard(tab.id);
    if(ok) filesController.discardFile(tab.id);
    return ok;
  },
});
tabs.chat('','');
document.addEventListener('apix:focus-composer',()=>{
  const input=$<HTMLTextAreaElement>('#assistant-input');
  if(!input.checkVisibility()) tabs.returnToChat();
  input.focus();
});
export const filesController=mountProjectFiles($('#assistant-files-pane'),{
  previewHost:$('.assistant-header'),
  onFile:path=>{
    tabs.file(path);
    if(inIde())ide.reveal('editor');
    if(projectId&&!restoringProjectState)workspaceStateStore.setActiveTab(projectId,{kind:'file',id:path,title:path});
  },
  onCloseFile:path=>{
    tabs.closeFile();
    if(projectId&&path)workspaceStateStore.removeOpenFile(projectId,path);
  },
  onDirtyChange:(path,dirty)=>{
    tabs.setDirty('file',path,dirty);
  },
  onFileRenamed:(oldPath,newPath)=>{
    tabs.renameFile(oldPath,newPath);
    if(projectId){
      workspaceStateStore.removeOpenFile(projectId,oldPath);
      workspaceStateStore.setActiveTab(projectId,{kind:'file',id:newPath,title:newPath});
    }
  },
  onSaved:(id,path)=>gitController.fileSaved(id,path),
  prepareReference:(treeProject,kind,path)=>{
    const slot=activeDraftSlot();
    const recipient=agentSelect.value;
    const version=generation;
    return ()=>{
      const next=activeDraftSlot();
      if(!mentionPicker||treeProject!==projectId||version!==generation||recipient!==agentSelect.value||slot.scope!==next.scope||slot.sessionId!==next.sessionId||
        (next.scope==='assistant'&&threadId&&current?.id!==threadId)){
        toast('对话已切换或正在加载，请重新选择引用');
        return;
      }
      if(inIde())ide.reveal('chat');
      else {
        tabs.chat(projectId,threadId,current?.title);
        if(drawerLayout.matches)filesController.setOpen(false);
        workspaceStateStore.setActiveTab(projectId,{kind:'chat',id:threadId,title:current?.title||'主对话'});
      }
      void mentionPicker.appendReference(kind,path);
    };
  },
  onInsertDraft:(snippet)=>{
    const input=$<HTMLTextAreaElement>('#assistant-input');
    const existing=input.value.trim();
    input.value=existing?`${existing}\n\n${snippet}`:snippet;
    input.dispatchEvent(new Event('input',{bubbles:true}));
    if(inIde())ide.reveal('chat');
    else {
      tabs.returnToChat();
      if(projectId&&!restoringProjectState)workspaceStateStore.setActiveTab(projectId,{kind:'chat',id:threadId,title:current?.title||'主对话'});
    }
    input.focus();
  },
  onStatus:message=>toast(message),
  onFileRestoreFailed:(path,message)=>{
    if(projectId)workspaceStateStore.removeOpenFile(projectId,path);
    tabs.unavailable('file',path);
    toast(`上次打开的文件不可用，已回到对话：${path}（${message}）`);
  },
  onPreviewScroll:(path,scrollTop)=>{
    if(projectId)workspaceStateStore.saveScroll(projectId,'file:'+path,scrollTop);
  },
  getPreviewScroll:path=>projectId?workspaceStateStore.getScroll(projectId,'file:'+path):0,
  onReturn:()=>{
    tabs.returnToChat();
    if(projectId&&!restoringProjectState)workspaceStateStore.setActiveTab(projectId,{kind:'chat',id:threadId,title:current?.title||'主对话'});
  },
  onToggleChange(open){
    root.classList.toggle('show-files',open);
    filesToggle.setAttribute('aria-expanded',String(open));
  },
  onOpenInspector(){
    filesController.setOpen(false);
    if(!root.classList.contains('show-inspector'))$('#assistant-details').click();
  },
});
const gitController=mountProjectGit($('#assistant-git-pane'),{
  previewHost:$('.assistant-header'),
  onDiffOpen:(scope,path)=>{
    tabs.diff(`${scope}:${path}`,path);
    if(projectId&&!restoringProjectState)workspaceStateStore.setActiveTab(projectId,{kind:'diff',id:`${scope}:${path}`,title:path});
  },
  onCloseDiff:(id)=>{
    tabs.closeDiff(id);
    if(projectId&&!restoringProjectState)workspaceStateStore.setActiveTab(projectId,{kind:'chat',id:threadId,title:current?.title||'主对话'});
  },
  onDiffRestoreFailed:(scope,path,message)=>{
    tabs.unavailable('diff',`${scope}:${path}`);
    toast(`上次查看的差异已失效，已回到对话：${path}（${message}）`);
  },
  onDiffScroll:(scope,path,scrollTop)=>{
    if(projectId)workspaceStateStore.saveScroll(projectId,`diff:${scope}:${path}`,scrollTop);
  },
  getDiffScroll:(scope,path)=>projectId?workspaceStateStore.getScroll(projectId,`diff:${scope}:${path}`):0,
  onToggleChange(open){
    root.classList.toggle('show-git',open);
    gitToggle.setAttribute('aria-expanded',String(open));
  },
  onCountChange(count){
    gitBadge.hidden=count<=0;
    gitBadge.textContent=count>99?'99+':String(count);
  },
  onAgentBrief:({prompt})=>{
    const input=$<HTMLTextAreaElement>('#assistant-input');
    const existing=input.value.trim();
    input.value=existing?`${existing}\n\n${prompt}`:prompt;
    input.dispatchEvent(new Event('input',{bubbles:true}));
    tabs.returnToChat();
    if(projectId&&!restoringProjectState)workspaceStateStore.setActiveTab(projectId,{kind:'chat',id:threadId,title:current?.title||'主对话'});
    input.focus();
  },
});
// 文件预览、源代码管理和角色过程共用右栏，临时切换不覆盖文件栏偏好。
document.addEventListener('apix:open-agent-run',((event:CustomEvent<{workspace?:boolean}>)=>{
  if(event.detail.workspace){filesController.setOpen(false);gitController.setOpen(false);checkpointsController.setOpen(false);}
}) as EventListener);
$('#inspector-files').onclick=()=>filesToggle.click();
$('#inspector-close').onclick=()=>$('#assistant-details').click();

// ---- 工作台外壳：右栏标签、拖宽与底部终端折叠 ----
const rightSplitter=$('#ws-right-splitter');
const rightPanel=$('#ws-right');
const rightTabs=[...root.querySelectorAll<HTMLButtonElement>('[data-ws-right-tab]')];
const rightEmpty=$('#ws-right-empty');
function syncRightPanel(){
  const active:RightPanelKind=root.classList.contains('show-files')?'files':root.classList.contains('show-git')?'git':root.classList.contains('show-checkpoints')?'checkpoints':root.classList.contains('show-inspector')?'process':'none';
  root.dataset.wsRightActive=active==='none'?'':active;
  for(const button of document.querySelectorAll<HTMLElement>('[data-rail-panel]'))button.setAttribute('aria-pressed',String(button.dataset.railPanel===active));
  for(const tab of rightTabs){
    const on=tab.dataset.wsRightTab===active;
    tab.classList.toggle('is-active',on);
    tab.setAttribute('aria-selected',String(on));
  }
  if(rightEmpty){const hide=active!=='none';if(rightEmpty.hidden!==hide)rightEmpty.hidden=hide;}
  if(projectId&&!restoringProjectState)workspaceStateStore.setRightPanel(projectId,active);
}
new MutationObserver(syncRightPanel).observe(root,{attributes:true,attributeFilter:['class']});
for(const tab of rightTabs){
  tab.addEventListener('click',()=>{
    const id=tab.dataset.wsRightTab;
    if(id==='files'){ if(root.classList.contains('show-files'))filesController.setOpen(false,true); else $('#assistant-files-toggle').click(); }
    else if(id==='git'){ if(root.classList.contains('show-git'))gitController.setOpen(false); else $('#assistant-git-toggle').click(); }
    else if(id==='process'){ $('#assistant-details').click(); }
    else if(id==='checkpoints'){ if(root.classList.contains('show-checkpoints'))checkpointsController.setOpen(false); else checkpointsToggle.click(); }
  });
}

syncRightPanel();

// 文件栏与左栏默认等宽，拖动和键盘操作都可回到这一宽度。
const RIGHT_W_KEY='apix.wsRightWidth';
function clampRightWidth(value:number){
  return Math.round(Math.min(560,Math.max(200,value)));
}
try{ const saved=Number(localStorage.getItem(RIGHT_W_KEY)); if(Number.isFinite(saved)&&saved>0)root.style.setProperty('--ws-right-w',clampRightWidth(saved)+'px'); }catch{ /* 忽略存储失败 */ }
let rightDrag:{startX:number;startWidth:number;pointerId:number}|null=null;
rightSplitter?.addEventListener('pointerdown',event=>{
  if(event.button!==0)return;
  const width=rightPanel?.getBoundingClientRect().width??280;
  rightDrag={startX:event.clientX,startWidth:width,pointerId:event.pointerId};
  rightSplitter.setPointerCapture(event.pointerId);
  root.classList.add('resizing-right');
  event.preventDefault();
});
rightSplitter?.addEventListener('pointermove',event=>{
  if(!rightDrag||event.pointerId!==rightDrag.pointerId)return;
  root.style.setProperty('--ws-right-w',clampRightWidth(rightDrag.startWidth+(rightDrag.startX-event.clientX))+'px');
});
function finishRightDrag(event:PointerEvent){
  if(!rightDrag||event.pointerId!==rightDrag.pointerId)return;
  rightDrag=null;
  root.classList.remove('resizing-right');
  const width=parseInt(root.style.getPropertyValue('--ws-right-w'),10);
  if(Number.isFinite(width))try{ localStorage.setItem(RIGHT_W_KEY,String(width)); }catch{ /* 忽略存储失败 */ }
}
new ResizeObserver(()=>{
  if(!rightPanel.clientWidth)return;
  rightSplitter.setAttribute('aria-valuemin','200');
  rightSplitter.setAttribute('aria-valuemax','560');
  rightSplitter.setAttribute('aria-valuenow',String(rightPanel.offsetWidth));
}).observe(rightPanel);
rightSplitter?.addEventListener('pointerup',finishRightDrag);
rightSplitter?.addEventListener('pointercancel',finishRightDrag);
rightSplitter?.addEventListener('keydown',event=>{
  if(event.key!=='ArrowLeft'&&event.key!=='ArrowRight')return;
  const current=rightPanel?.getBoundingClientRect().width??280;
  const next=clampRightWidth(current+(event.key==='ArrowLeft'?16:-16));
  root.style.setProperty('--ws-right-w',next+'px');
  try{ localStorage.setItem(RIGHT_W_KEY,String(next)); }catch{ /* 忽略存储失败 */ }
  event.preventDefault();
});

// 底部终端折叠条：展开时激活或创建终端标签，折叠时回到会话标签。
const terminalDock=$('#ws-terminal-dock');
const terminalDockToggle=$('#ws-terminal-dock-toggle');
const terminalDockClose=$('#ws-terminal-dock-close');
const terminalDockStatus=$('#ws-terminal-dock-status');
// 跨过抽屉断点或切回终端时，原先并排的面板不能覆盖终端工具条。
const drawerLayout=matchMedia('(max-width: 1200px)');
function revealTerminal(){
  if(inIde() || !drawerLayout.matches || !root.classList.contains('using-terminal'))return;
  if(filesController.isOpen())filesController.setOpen(false);
  if(gitController.isOpen())gitController.setOpen(false);
  if(root.classList.contains('show-inspector')){
    root.classList.remove('show-inspector');
    $('#assistant-details').setAttribute('aria-expanded','false');
  }
}
drawerLayout.addEventListener('change',revealTerminal);
function syncTerminalDock(){
  const open=root.classList.contains('using-terminal');
  if(open && terminalDock.dataset.open!=='true')revealTerminal();
  if(terminalDock&&terminalDock.dataset.open!==String(open))terminalDock.dataset.open=String(open);
  if(terminalDockToggle&&terminalDockToggle.getAttribute('aria-expanded')!==String(open))terminalDockToggle.setAttribute('aria-expanded',String(open));
  const statusText=open?'已展开':'已折叠';if(terminalDockStatus&&terminalDockStatus.textContent!==statusText)terminalDockStatus.textContent=statusText;
  if(terminalDockClose&&terminalDockClose.hidden!==!open)terminalDockClose.hidden=!open;
  if(root.classList.contains('ws-terminal-collapsed')===open)root.classList.toggle('ws-terminal-collapsed',!open);
}
function collapseTerminal(){
  if(inIde()){tabs.collapseDock();return;}
  tabs.returnToChat();
}
terminalDockToggle?.addEventListener('click',()=>{
  if(root.classList.contains('using-terminal')){collapseTerminal();return;}
  const terminalTab=root.querySelector<HTMLButtonElement>('#workspace-tabs [data-tab^="terminal:"]');
  if(terminalTab)terminalTab.click(); else $('#workspace-terminal').click();
});
terminalDockClose?.addEventListener('click',collapseTerminal);
new MutationObserver(syncTerminalDock).observe(root,{attributes:true,attributeFilter:['class']});
syncTerminalDock();
const checkpointsController=mountCheckpointsPanel($('#assistant-checkpoints-pane'),{
  onOpenChange:open=>{
    root.classList.toggle('show-checkpoints',open);
    checkpointsToggle.setAttribute('aria-expanded',String(open));
  },
  onForked:nextSessionId=>{
    selectSession(nextSessionId,projectId);
    void refresh();
  },
  onRestored:()=>{
    changesKey='';
    void gitController.refresh?.();
    void refresh();
  },
  onError:err=>error(err),
});
checkpointsToggle.addEventListener('click',()=>{
  const next=!checkpointsController.isOpen();
  if(next){
    document.dispatchEvent(new Event('apix:close-agent-run'));
    filesController.setOpen(false);
    gitController.setOpen(false);
  }
  if(next&&root.classList.contains('show-inspector')){
    root.classList.remove('show-inspector');
    $('#assistant-details').setAttribute('aria-expanded','false');
  }
  checkpointsController.setOpen(next);
});
filesToggle.addEventListener('click',()=>{
  const next=!filesController.isOpen();
  if(next){
    document.dispatchEvent(new Event('apix:close-agent-run'));
    gitController.setOpen(false);
    checkpointsController.setOpen(false);
  }
  if(next&&root.classList.contains('show-inspector')){
    root.classList.remove('show-inspector');
    $('#assistant-details').setAttribute('aria-expanded','false');
  }
  filesController.setOpen(next,true);
});
gitToggle.addEventListener('click',()=>{
  const next=!gitController.isOpen();
  if(next){
    document.dispatchEvent(new Event('apix:close-agent-run'));
    filesController.setOpen(false);
    checkpointsController.setOpen(false);
  }
  if(next&&root.classList.contains('show-inspector')){
    root.classList.remove('show-inspector');
    $('#assistant-details').setAttribute('aria-expanded','false');
  }
  gitController.setOpen(next);
});
const updateModel=conversationModelPicker(root.querySelector<HTMLElement>('#assistant-model')!, true);
let olderEvents:Session['events']=[],olderCursor:number|null|undefined,notesSignature='';
let collaborationSpeech:CollaborationSpeech[]=[];
let modeProject='',modeDirty=false,contextGeneration=0,contextPillGeneration=-1;
const executionMode=$<HTMLSelectElement>('#assistant-execution-mode');
// ISS-011：三处共用同一套权限文案，档位选项由集中映射生成，不在模板里另写一份。
executionMode.innerHTML=PERMISSION_MODE_ORDER.map(mode=>permissionOption(mode,false)).join('');
// 上次已确认的档位：取消提升时回退到这里，保证下拉与服务端授权始终一致。
let confirmedMode:string='full_access';
// 风险等级只由执行方式决定，随下拉框实时更新；颜色在 CSS 里按 data-risk 取值。
const executionRisks:Record<string,[string,string,string]>={
  read_only:['low',`${permissionShortLabels.read_only} · 禁止写入项目，调用收费模型仍会产生费用`,`${permissionShortLabels.read_only}限制项目写入。发送问题仍会调用模型，可能消耗订阅额度或产生 API 费用。`],
  ask_approval:['medium',`${permissionShortLabels.ask_approval} · 模型可能产生费用`,`${permissionShortLabels.ask_approval}模式下，请在批准前检查操作范围。模型调用可能产生费用。`],
  full_access:['high',`${permissionShortLabels.full_access}（可修改文件、运行命令）· 可能产生费用`,`${permissionShortLabels.full_access}可修改文件、运行命令和测试，可能产生模型费用。`],
};
function showExecutionRisk(){
  const [risk,shortText,detail]=executionRisks[executionMode.value]??executionRisks.ask_approval!;
  const shell=executionMode.closest('label');
  if(!shell)return;
  shell.dataset.risk=risk;
  const serverMode=current?.policy.mode;
  const pending=modeDirty&&serverMode&&executionMode.value!==serverMode;
  const pendingNote=pending?`（待应用：下次发送时写入当前项目；当前服务端仍为「${permissionShortLabel(serverMode)}」）`:'';
  shell.title=`${detail}${pendingNote}${projectScopeNote}`;
  const hint=$('#assistant-mode-hint');
  const model=document.querySelector<HTMLElement>('#assistant-model input')?.getAttribute('title')?.trim()
    ??document.querySelector<HTMLElement>('#assistant-model')?.textContent?.trim()??'';
  const offline=Boolean(model)&&/delivery-local-protocol|local|mock|offline|fixture/i.test(model);
  const permission=permissionShortLabel(executionMode.value as keyof typeof permissionShortLabels);
  hint.textContent=offline
    ? `离线 / 本地模拟（${permission}：可修改文件、运行命令）· 不调用外部收费模型，不产生外部模型费用${pendingNote}`
    : `${shortText}${pendingNote}`;
  hint.title=offline
    ? `当前模型通道 ${model} 为本地模拟；发送任务不会调用外部收费模型，但 ${permission} 仍可修改文件、运行命令和测试。切换真实外部模型后恢复费用警示。`
    : `${detail}${pendingNote}${projectScopeNote}`;
}
// 载入会话前先按服务端默认值显示；拿到会话后由 policy.mode 覆盖。
executionMode.value='full_access';confirmedMode=executionMode.value;
showExecutionRisk();
// 只有“自动执行”需要解释出处：另外两档的风险已经在徽标和提示里说完了。
function renderPolicySource(s:Session){
  const box=$('#assistant-mode-source'),source=s.policySource;
  // 每秒都会 render；内容没变就不重写 DOM，否则“降级”按钮会在按下与抬起之间被换掉。
  const signature=s.policy.mode==='full_access'?JSON.stringify([s.policy.mode,source?.at??'',source?.source??'',source?.previousMode??'']):'';
  if(box.dataset.signature===signature)return;
  box.dataset.signature=signature;
  if(s.policy.mode!=='full_access'){box.hidden=true;box.replaceChildren();return;}
  box.hidden=false;
  const at=source?.at?new Date(source.at).toLocaleString('zh-CN',{month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',hour12:false}).replace(/\//g,'-'):'';
  const origin=source?.source==='workflow'?'开启自动协作时自动提升':source?.at?'已授权自动执行':source?.note??'没有变更记录';
  const from=source?.previousMode&&source.previousMode!=='full_access'?`（原为${permissionShortLabel(source.previousMode,source.previousMode)}）`:'';
  box.innerHTML=html`<details class="policy-source-fold"><summary>权限来源说明</summary><span>${at?`最近一次授权：${at} · `:'授权来源：'}${origin}${from}</span><button type="button" class="text-action" data-downgrade-mode>降级为逐次确认</button></details>`;
  // 展开后把降级按钮滚进可视区，避免它落在折叠区下方或被底部固定条压住。
  const fold=box.querySelector<HTMLDetailsElement>('.policy-source-fold');
  fold?.addEventListener('toggle',()=>{if(fold.open)fold.querySelector<HTMLButtonElement>('[data-downgrade-mode]')?.scrollIntoView({block:'nearest'});});
}
$('#assistant-execution-mode').addEventListener('change',()=>{
  const next=executionMode.value;
  // ISS-011：从受限档位切到「自动执行」是提升权限，必须先确认；取消则原样回退且保留先前尚未应用的受限选择。
  const outcome=resolveModeChange(confirmedMode,next,message=>window.confirm(message),modeDirty);
  confirmedMode=outcome.confirmed;
  modeDirty=outcome.dirty;
  if(outcome.mode!==next)executionMode.value=outcome.mode;
  showExecutionRisk();
});
const starters=[
  ['folder','了解项目','请梳理项目结构、主要入口和本地运行方式，先不要修改文件。'],
  ['search','检查改动','请审查当前工作区的改动，按影响列出潜在问题和缺少的测试，先不要修改文件。'],
  ['check','规划任务','请先澄清需求，列出实现步骤和验收标准，等我确认后再实施。目标是：'],
] as const;
const defaultModel=()=>document.querySelector<HTMLElement>('.provider-center')?.dataset.defaultModel;
const modelRequired='请先配置模型并应用到 ApiX，再发送。草稿已保留。';
// ISS-017：纯空白内容本地拦截，只给轻提示，保留用户输入，不发任何写请求。
const blankMessageHint='请输入内容后再发送。';
// ISS-008：会话已停止或原进程未确认时后端会拒绝新消息，前端同口径拦截并保留草稿。
const recoveryHintText='会话已停止或原进程未确认：请先点「检查并继续」恢复会话，再发送新消息。';
function syncBlankModel(){
  const model=defaultModel();
  const button=root.querySelector<HTMLButtonElement>('[data-choose-conversation-model]');
  if(button){
    button.textContent=model?`${model} · 模型与思考强度`:'模型与思考强度';
    button.title=button.textContent;
  }
  const hint=root.querySelector<HTMLElement>('[data-model-setup]');
  if(hint)hint.hidden=!!model;
  if(model&&$('#assistant-error').textContent===modelRequired)$('#assistant-error').textContent='';
}
document.addEventListener('apix:model-default-changed',()=>{syncBlankModel();showExecutionRisk();});
new MutationObserver(showExecutionRisk).observe($('#assistant-model'),{childList:true,subtree:true,characterData:true,attributes:true,attributeFilter:['title']});
function showWelcome(){
  const box=$('#assistant-transcript');
  if(box.childElementCount || current?.message_channel)return;
  const options=starters.map(([icon,title],i)=>html`<button type="button" data-starter="${i}"><svg class="icon" aria-hidden="true"><use href="#icon-${icon}"/></svg>${title}</button>`).join('');
  box.innerHTML=projectId
    ? '<div class="assistant-welcome"><h1>从哪里开始？</h1><p>描述任务，或选择一个起点填入草稿。确认后再发送。</p><div class="starter-actions">'+options+'</div><p role="status"></p></div>'
    : `<div class="assistant-welcome project-welcome">
        <h1><svg class="icon" aria-hidden="true"><use href="#icon-folder"/></svg>添加第一个项目</h1>
        <p>选择本地目录或新建目录。只想聊天？直接在下方输入。</p>
        <button class="primary-button" type="button" data-create-project><svg class="icon" aria-hidden="true"><use href="#icon-plus"/></svg>添加项目</button>
      </div>`;
  const hint=document.createElement('p');
  hint.dataset.modelSetup='';
  hint.innerHTML='首次提问前，请先为 ApiX 选择供应商并应用模型。只读限制项目写入，模型调用仍可能收费。 <button type="button" class="outline-button">配置模型</button>';
  hint.querySelector('button')!.addEventListener('click',openConfiguration);
  box.querySelector('.assistant-welcome')!.append(hint);
  syncBlankModel();
}
$('#assistant-transcript').addEventListener('click',event=>{
  const target=event.target as Element;
  if(target.closest('[data-create-project]'))document.querySelector<HTMLButtonElement>('#add-project')?.click();
  const action=target.closest<HTMLButtonElement>('[data-starter]');
  if(!action||posting||!projectId)return;
  const input=$<HTMLTextAreaElement>('#assistant-input');
  const status=$('.assistant-welcome [role=status]');
  if(input.value)status.textContent='已保留现有草稿，清空后可重新选择。';
  else {
    input.value=starters[Number(action.dataset.starter)]![2];
    input.dispatchEvent(new Event('input',{bubbles:true}));
  }
  input.focus();
});
$('#assistant-input').addEventListener('input',()=>{
  const status=root.querySelector('.assistant-welcome [role=status]');
  if(status)status.textContent='';
  const target=activeDraftSlot();
  const value=$<HTMLTextAreaElement>('#assistant-input').value;
  const saved=draftStore.set(target.scope,projectId,target.sessionId,value);
  if(saved.reason==='secret'){
    const marker=`${target.scope}:${projectId}:${target.sessionId}`;
    if(secretToastShown!==marker){
      secretToastShown=marker;
      toast('检测到疑似密钥，草稿仅在当前页保留，不写入本地存储');
    }
  }else if(secretToastShown===`${target.scope}:${projectId}:${target.sessionId}`){
    secretToastShown='';
  }
});
const tools=$<HTMLDetailsElement>('#assistant-tools');
tools.addEventListener('keydown',event=>{
  if(event.key==='Escape'&&tools.open){
    event.preventDefault();tools.open=false;tools.querySelector('summary')?.focus();
  }
});
for(const type of ['click','focusin'])document.addEventListener(type,event=>{
  // 重试按钮可能在事件冒泡前被替换，原始路径仍可识别所属弹窗。
  if(tools.open && !event.composedPath().some(node=>node===tools||node instanceof HTMLDialogElement))tools.open=false;
});
const attachments=$<HTMLInputElement>('#assistant-attachments');
let pendingFiles:File[]=[],pasteImageSeq=0;
function updateAttachments(){
  const label=$('#attachment-label');
  label.textContent=pendingFiles.length>1?`${pendingFiles.length} 个附件`:pendingFiles[0]?.name??'添加附件';
  label.title=pendingFiles.map(file=>file.name).join('、');
  const chips=$('#assistant-attachment-chips');
  chips.hidden=!pendingFiles.length;
  if(!pendingFiles.length){chips.replaceChildren();return;}
  chips.innerHTML=pendingFiles.map((file,index)=>html`<span class="assistant-attachment-chip" title="${file.name}"><span class="assistant-attachment-name">${file.name}</span><small>${formatAttachmentSize(file.size)}</small><button type="button" class="assistant-attachment-remove" data-remove-attachment="${index}" aria-label="移除附件 ${file.name}" title="移除">×</button></span>`).join('')
    +'<button type="button" id="assistant-attachments-clear" class="text-action assistant-attachments-clear">清空</button>';
  for(const button of chips.querySelectorAll<HTMLButtonElement>('button'))button.disabled=posting;
}
function addPendingFiles(files:File[]){
  if(!files.length)return;
  pendingFiles=[...pendingFiles,...files];
  updateAttachments();
}
attachments.addEventListener('change',()=>{
  const picked=Array.from(attachments.files??[]);
  attachments.value='';
  addPendingFiles(picked);
});
$('#assistant-attachment-chips').addEventListener('click',event=>{
  if(posting)return;
  const target=event.target;
  if(!(target instanceof Element))return;
  const removeBtn=target.closest<HTMLButtonElement>('[data-remove-attachment]');
  if(removeBtn){
    const index=Number(removeBtn.dataset.removeAttachment);
    if(Number.isInteger(index)&&index>=0&&index<pendingFiles.length){pendingFiles.splice(index,1);updateAttachments();}
    return;
  }
  if(target.closest('#assistant-attachments-clear')){pendingFiles=[];attachments.value='';updateAttachments();}
});
$('#assistant-input').addEventListener('paste',event=>{
  if(posting||root.matches('.reading-file,.reading-git-diff')||current?.message_channel)return;
  const images=extractClipboardImages(event.clipboardData,()=>++pasteImageSeq);
  if(!images.length)return;
  if(!event.clipboardData?.getData('text/plain'))event.preventDefault();
  addPendingFiles(images);
});
$('#assistant-compose-project-name').addEventListener('click',()=>document.querySelector<HTMLButtonElement>('#sidebar-project-pill')?.click());
let projectName='通用对话';
showWelcome();
// 输入框上方常驻项目名：头部显示的是对话标题，光靠左栏高亮看不出正在跟哪个项目说话。
function setProjectName(name:string){projectName=name;$('#assistant-compose-project-name').textContent=name;$('#assistant-compose-project-name').title=name;if(!current)$('#assistant-project').textContent='主对话';}
const teamDetails=$<HTMLDetailsElement>('#assistant-team-details'),teamSummary=$('#assistant-team-summary');
// 用户手动收起后轮询不得再自动展开；仅在再次回到“无角色”状态时重置该标记。
let teamUserClosed=false,teamExpectedOpen=false;
teamDetails.addEventListener('toggle',()=>{if(teamDetails.open!==teamExpectedOpen){teamExpectedOpen=teamDetails.open;if(!teamDetails.open)teamUserClosed=true;}});
function setTeamOpen(open:boolean){teamExpectedOpen=open;if(teamDetails.open!==open)teamDetails.open=open;}
function setStatus(text:string,status:string){$('#assistant-status-text').textContent=text;root.querySelector<HTMLElement>('.assistant-status-dot')!.dataset.status=status;}
$('#assistant-menu').addEventListener('click',()=>document.querySelector<HTMLButtonElement>('#navigation-toggle')?.click());
let stopRequestPending=false;
let reviewSignature='' ;
type AssistantDestination={id:string;delivery?:boolean;approval?:boolean;interactionId?:string};
let destination:AssistantDestination|undefined;
let lastDraftSlot:{scope:DraftScope;projectId:string;sessionId:string}={scope:'assistant',projectId:'',sessionId:''};
function activeDraftSlot():{scope:DraftScope;projectId:string;sessionId:string}{
  const external=agentSelect.value!=='builtin';
  return external
    ? {scope:'external',projectId,sessionId:externalDraftId(agentSelect.value,agentTargetSelect.value)}
    : {scope:'assistant',projectId,sessionId:threadId};
}
function saveActiveDraft(){
  const input=$<HTMLTextAreaElement>('#assistant-input');
  if(!lastDraftSlot.projectId&&!projectId)return;
  draftStore.set(lastDraftSlot.scope,lastDraftSlot.projectId||projectId,lastDraftSlot.sessionId,input.value);
}
draftStore.onExternalChange((project,id,value)=>{
  if(lastDraftSlot.scope==='external'&&lastDraftSlot.projectId===project&&lastDraftSlot.sessionId===id){
    const input=$<HTMLTextAreaElement>('#assistant-input');
    if(input.value!==value)input.value=value;
  }
});
function loadActiveDraft(){
  mentionPicker?.reset();
  const input=$<HTMLTextAreaElement>('#assistant-input');
  const next=activeDraftSlot();
  lastDraftSlot=next;
  input.value=draftStore.get(next.scope,next.projectId,next.sessionId);
}
const localSends=new Map<string,LocalSend>();
const localSendFiles=new Map<string,File[]>();
const workMode=$<HTMLSelectElement>('#assistant-work-mode');
const blankModeKey=()=> 'apix.blankWorkMode.'+projectId;
let savingMode:WorkMode|null=null;
function isBusy(s:Session){return Boolean(s.busy||['running','waiting_agents','waiting_user'].includes(s.status));}
function updateWorkMode(){
  const draft=sessionStorage.getItem(blankModeKey());
  const selected=current?.workMode??(!threadId&&(draft==='solo'||draft==='manager')?draft:'hybrid');
  const saving=savingMode;
  workMode.value=saving||selected;
  const busy=current&&(isBusy(current)||current.child_session_id||current.pending);
  workMode.disabled=posting||Boolean(threadId&&!current||busy||current?.message_channel)||root.classList.contains('ws-external-agent');
  workMode.title=workModes[selected];
  const modeHint=$('#work-mode-hint');
  modeHint.textContent=saving?'正在保存…':threadId&&!current?'载入中…':busy?'任务处理中，暂不可切换':'';
  modeHint.hidden=!modeHint.textContent;
}
updateWorkMode();
async function saveWorkMode(s:Session,mode:WorkMode){
  const revision=generation;
  savingMode=mode;
  updateWorkMode();
  try{
    const next=await api<Session>('/api/assistant/sessions/'+encodeURIComponent(s.id)+'/work-mode',{version:s.version,workMode:mode});
    if(next.id!==s.id||next.project_id!==s.project_id||next.workMode!==mode)throw new Error('工作模式未保存，请重试');
    if(threadId===s.id&&projectId===s.project_id){
      if(current&&current.version>next.version)throw new Error('对话状态已变更，请重新确认工作模式');
      render(next);
    }
    if(revision!==generation||threadId!==s.id)throw new Error('对话已切换，未发送消息');
    return next;
  }finally{savingMode=null;updateWorkMode();}
}
workMode.addEventListener('change',()=>{
  if(workMode.disabled)return;
  const mode=workMode.value as WorkMode;
  if(!current){sessionStorage.setItem(blankModeKey(),mode);updateWorkMode();return;}
  const revision=generation;
  $('#assistant-error').textContent='';
  setPosting(true);
  void saveWorkMode(current,mode).catch(e=>{if(revision===generation)error(e);}).finally(()=>setPosting(false));
});
$('#team-setup').addEventListener('click',event=>{
  const section=(event.target as HTMLElement).dataset.teamSetup;
  if(!section)return;
  $('#team-setup').hidePopover();
  if(section==='roles'){document.querySelector<HTMLButtonElement>('#team-roles-open')!.click();return;}
  if(!projectId){root.querySelector<HTMLButtonElement>('[data-create-project]')?.click();return;}
  document.dispatchEvent(new CustomEvent('apix:team-setup',{detail:section}));
});
function setPosting(value:boolean){
  posting=value;
  updateWorkMode();
  const form=$<HTMLFormElement>('#assistant-form'),send=form.querySelector<HTMLButtonElement>('button[type="submit"]')!;
  form.setAttribute('aria-busy',String(value));
  send.disabled=value;
  $<HTMLInputElement>('#assistant-attachments').disabled=value;
  $<HTMLInputElement>('#assistant-markdown').disabled=value;
  for(const button of $('#assistant-attachment-chips').querySelectorAll<HTMLButtonElement>('button'))button.disabled=value;
  send.setAttribute('aria-label',value?'正在发送给 ApiX':'发送给 ApiX');
  $<HTMLButtonElement>('#assistant-new').disabled=value;
  syncAgentChoice();
}
async function api<T>(path:string,body?:unknown,signal?:AbortSignal):Promise<T>{const response=await launchFetch(path,body===undefined?{signal}:{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body),signal});const value=await response.json();if(!response.ok){const failure=new Error(systemMessage(value.error??'请求失败')) as Error & {code?:string;status?:number};failure.code=typeof value.code==='string'?value.code:undefined;failure.status=response.status;throw failure;}return value as T;}
let botCatalog:BotCatalog={bots:[],templates:[],defaultBotId:''};
let activeBotId='',botsReady=false,botBusy=false,botListSignature='';
const defaultDisplayName='ApiX 助手';
function botName(id?:string|null){
  const bot=botCatalog.bots.find(item=>item.id===(id||botCatalog.defaultBotId));
  if(!bot&&botsReady&&id&&current?.bot?.id===id)return current.bot.name+'（已归档）';
  if(!bot)return botsReady?'未知智能体':'正在读取…';
  return bot.id===botCatalog.defaultBotId && bot.name==='ApiX'?defaultDisplayName:bot.name;
}
function botTemplateLabel(id:string){return id==='default'?'默认':botCatalog.templates.find(template=>template.id===id)?.label??id;}
const quick=$('#bot-quick'),quickTrigger=$('#assistant-bot'),quickList=$('#bot-quick-list');
const quickStatus=$('#bot-quick-status');
let catalogRequest=0;
function renderBotHeader(id?:string|null){
  const builtin=botName(id??current?.bot_id??activeBotId);
  const external=agentSelect.value!=='builtin';
  const name=external?agentSelect.selectedOptions[0]?.textContent||'外部直聊':builtin;
  agentSelect.options[0]!.textContent='内置助手 · '+builtin;
  const button=$<HTMLButtonElement>('#assistant-bot'),label=button.querySelector<HTMLElement>('.action-label');
  $('#bot-quick-current').textContent=external?'发送给 '+name+' · '+agentTargetSelect.selectedOptions[0]?.textContent:(current?'当前对话 · ':'新对话 · ')+name;
  if(label)label.textContent=external?'发送给 '+name:'智能体 · '+name;
  button.setAttribute('aria-label','消息接收方：'+name);
  button.title=`消息接收方：${name}。点击切换或新建对话。`;
}
function renderBotCurrent(){
  $('#bot-current').textContent=current?`当前对话：${botName(current.bot_id)}`:`尚未选择对话；新对话将使用 ${botName(activeBotId)}`;
}
function renderBotList(force=false){
  if(!botsReady)return;
  const list=$('#bot-list'),selected=current?.bot_id||activeBotId;
  const signature=JSON.stringify([selected,botCatalog.bots,agentSelect.value]);
  if(!force&&signature===botListSignature)return;
  botListSignature=signature;
  list.setAttribute('aria-busy','false');
  const quickFocus=quickList.contains(document.activeElement)?(document.activeElement as HTMLElement).dataset.botId:undefined;
  quickList.innerHTML=botCatalog.bots.map(bot=>html`<button type="button" data-bot-id="${bot.id}" aria-pressed="${agentSelect.value==='builtin'&&bot.id===selected}">${botName(bot.id)}</button>`).join('')||'没有可用智能体';
  if(quickFocus)(quickList.querySelector<HTMLElement>(`[data-bot-id="${quickFocus}"]`)??$('#bot-quick-new')).focus();
  const focused=list.contains(document.activeElement)?(document.activeElement as HTMLElement).dataset.botId:undefined;
  if(!botCatalog.bots.length){list.innerHTML='<p class="bot-empty">还没有可用智能体。用下方模板创建一个。</p>';return;}
  list.innerHTML=botCatalog.bots.map(bot=>html`<div class="bot-row"><button type="button" class="bot-option${bot.id===selected?' is-current':''}" data-bot-id="${bot.id}" aria-pressed="${bot.id===selected}"><strong>${botName(bot.id)}</strong><small>${bot.purpose||'未填写用途'}</small><small>${botTemplateLabel(bot.template)}</small></button><button type="button" data-bot-edit="${bot.id}" aria-label="编辑 ${botName(bot.id)}">编辑</button></div>`).join('');
  // 轮询或切换会重建列表；把键盘焦点留在同一个智能体上。
  if(focused)list.querySelector<HTMLElement>(`[data-bot-id="${focused}"]`)?.focus();
}
async function loadBots(force=false){
  if(botsReady&&!force)return;
  const request=++catalogRequest;
  const list=$('#bot-list');
  if(!botsReady)quickList.textContent='正在读取智能体…';
  list.setAttribute('aria-busy','true');
  if(!botCatalog.bots.length)list.innerHTML=skeletonList(2,'正在读取智能体');
  try{
    const value=await api<BotCatalog>('/api/bots');
    if(request!==catalogRequest)return;
    botCatalog=value;
    if(!activeBotId||!value.bots.some(bot=>bot.id===activeBotId))activeBotId=value.defaultBotId;
    botsReady=true;
    $('#bot-create [name=template]').replaceChildren(...value.templates.map(template=>new Option(template.label,template.id)));
    renderBotList(true);renderBotCurrent();renderBotHeader(current?.bot_id??activeBotId);
  }catch(e){
    if(request!==catalogRequest)return;
    botsReady=false;
    quickList.innerHTML='<button type="button" data-retry>读取失败，重新读取</button>';
    quickStatus.textContent=e instanceof Error?e.message:String(e);
    list.setAttribute('aria-busy','false');
    list.innerHTML=errorState('读取智能体失败',e instanceof Error?e.message:String(e),retryButton('重新读取'));
  }
}
async function switchBot(id:string,status=$('#bot-status')){
  if(botBusy){status.textContent='请等待当前操作完成';return;}
  const bot=botCatalog.bots.find(item=>item.id===id);
  if(!bot){status.textContent='智能体不存在或已归档';return;}
  if(!current){activeBotId=id;renderBotList();renderBotCurrent();renderBotHeader(id);status.textContent=`新对话将使用 ${botName(bot.id)}`;return true;}
  if(current.bot_id===id){status.textContent=`当前对话已在使用 ${botName(bot.id)}`;return true;}
  if(current.busy||['running','waiting_agents','waiting_user'].includes(current.status)){status.textContent='当前对话正在执行，结束后再切换。';return;}
  botBusy=true;
  const saved=current;
  status.textContent='正在切换…';
  try{
    const next=await api<Session>('/api/assistant/sessions/'+encodeURIComponent(saved.id)+'/bot',{version:saved.version,botId:id});
    if(current?.id!==saved.id){status.textContent='已切换对话';return;}
    activeBotId=id;
    applyCurrent(next);
    renderBotList();renderBotCurrent();renderBotHeader(id);
    status.textContent=`当前对话已切换到 ${botName(bot.id)}`;
    return true;
  }catch(e){
    status.textContent=e instanceof Error?e.message:String(e);
    if(!status.getClientRects().length)toast(status.textContent);
  }
  finally{botBusy=false;}
}
const botDialog=$<HTMLDialogElement>('#bot-dialog');
installDialogMotion(botDialog);
botDialog.querySelector('[data-close]')!.addEventListener('click',()=>closeDialog(botDialog));
function positionQuick(){
  const rect=quickTrigger.getBoundingClientRect();
  quick.style.top=rect.bottom+6+'px';
  quick.style.right=Math.max(8,Math.min(innerWidth-quick.offsetWidth-8,innerWidth-rect.right))+'px';
}
quickTrigger.setAttribute('popovertarget','bot-quick');
quick.addEventListener('beforetoggle',event=>{
  const opening=(event as ToggleEvent).newState==='open';
  quickTrigger.setAttribute('aria-expanded',String(opening));
  if(!opening){window.removeEventListener('resize',positionQuick);return;}
  quickStatus.textContent='';
  renderBotHeader(current?.bot_id??activeBotId);renderBotList();
  void loadBots(true);
  window.addEventListener('resize',positionQuick);
});
quick.addEventListener('toggle',()=>{
  if(!quick.matches(':popover-open'))return;
  positionQuick();
  (quickList.querySelector<HTMLElement>('[aria-pressed=true]')??quick.querySelector('button'))?.focus();
});
function closeQuick(){quick.hidePopover();quickTrigger.focus();}
quick.addEventListener('keydown',event=>{
  if(event.key==='Escape'){event.preventDefault();event.stopPropagation();closeQuick();}
});
quickList.addEventListener('click',event=>{
  const button=(event.target as Element).closest('button');
  if(button?.hasAttribute('data-retry')){quickStatus.textContent='';void loadBots(true);return;}
  if(posting)return;
  if(button?.dataset.botId)void switchBot(button.dataset.botId,quickStatus).then(ok=>{
    if(ok&&agentSelect.value!=='builtin'){
      agentSelect.value='builtin';
      agentSelect.dispatchEvent(new Event('change'));
    }
    if(ok&&quick.matches(':popover-open'))closeQuick();
  });
});
$('#bot-quick-target').onclick=()=>{closeQuick();agentSelect.focus();};
$('#bot-quick-settings').onclick=()=>{closeQuick();document.getElementById('external-agents-open')?.click();};
$('#workspace-cli').addEventListener('click',closeQuick,true);
$('#bot-quick-new').addEventListener('click',()=>{
  if(posting||botBusy){quickStatus.textContent='请等待当前操作完成';return;}
  closeQuick();$('#assistant-new').click();
});
document.querySelector('#bot-open')!.addEventListener('click',()=>{
  if(botDialog.open)return;
  if(!root.classList.contains('active-page'))document.querySelector<HTMLButtonElement>('[data-mode-jump=assistant]')?.click();
  $('#bot-status').textContent='';
  renderBotCurrent();renderBotList();
  botDialog.showModal();
  void loadBots(true);
});
botDialog.querySelectorAll<HTMLButtonElement>('[data-tool]').forEach(button=>{
  button.addEventListener('click',()=>{
    botDialog.close();
    document.getElementById(button.dataset.tool!)?.click();
  });
});
const botEdit=$<HTMLFormElement>('#bot-edit'),editStatus=$('#bot-edit [role=status]');
const deleteBot=$<HTMLButtonElement>('#bot-delete');
botDialog.addEventListener('close',()=>{botEdit.hidden=true;});
$('#bot-edit-cancel').onclick=()=>{
  botEdit.hidden=true;
  botDialog.querySelector<HTMLElement>(`[data-bot-edit="${botEdit.dataset.id}"]`)?.focus();
};
$('#bot-list').addEventListener('click',event=>{
  const button=(event.target as Element).closest('button');
  if(!button)return;
  if(button.hasAttribute('data-retry')){void loadBots(true);return;}
  if(button.dataset.botId){void switchBot(button.dataset.botId);return;}
  const bot=botCatalog.bots.find(item=>item.id===button.dataset.botEdit);
  if(!bot||botBusy)return;
  botEdit.dataset.id=bot.id;
  const name=$<HTMLInputElement>('#bot-edit [name=name]');
  name.value=bot.name;
  $<HTMLInputElement>('#bot-edit [name=purpose]').value=bot.purpose;
  $<HTMLTextAreaElement>('#bot-edit [name=modelBinding]').value=bot.model_binding??'';
  deleteBot.disabled=bot.id===botCatalog.defaultBotId||bot.template==='default';
  editStatus.textContent=deleteBot.disabled?'默认智能体不能删除。':'';
  botEdit.hidden=false;
  name.focus();
});
async function saveBot(remove:boolean){
  const bot=botCatalog.bots.find(item=>item.id===botEdit.dataset.id);
  if(botBusy)return;
  if(!bot){editStatus.textContent='智能体不存在或已归档';return;}
  const data=new FormData(botEdit),name=String(data.get('name')).trim();
  const modelBinding=String(data.get('modelBinding')).trim()||null;
  if(remove){
    if(bot.template==='default'||bot.id===botCatalog.defaultBotId)return;
    if(!window.confirm(`确认删除智能体「${bot.name}」？它将被归档并从可选列表移除，历史对话保留。`))return;
  }else{
    if(!name||name===defaultDisplayName){editStatus.textContent='请填写有效且不重复的名称。';return;}
    if(modelBinding)try{JSON.parse(modelBinding);}catch{editStatus.textContent='模型绑定应为有效 JSON。';$('#bot-edit [name=modelBinding]').focus();return;}
  }
  botBusy=true;botEdit.inert=true;editStatus.textContent=remove?'正在归档…':'正在保存…';
  try{
    await api('/api/bots/'+encodeURIComponent(bot.id)+(remove?'/delete':''),remove?{}:{name,purpose:String(data.get('purpose')).trim(),modelBinding});
    await loadBots(true);
    botEdit.hidden=true;
    toast(remove?'智能体已归档':'智能体已更新');
    if(botDialog.open)(botDialog.querySelector<HTMLElement>(`[data-bot-edit="${bot.id}"]`)??$('#bot-dialog [data-close]')).focus();
  }catch(e){editStatus.textContent=e instanceof Error?e.message:String(e);if(botEdit.hidden)toast(editStatus.textContent);}
  finally{botBusy=false;botEdit.inert=false;}
}
botEdit.onsubmit=event=>{event.preventDefault();void saveBot(false);};
deleteBot.onclick=()=>void saveBot(true);
$('#bot-create').addEventListener('submit',event=>{
  event.preventDefault();
  if(botBusy)return;
  const form=event.currentTarget as HTMLFormElement,data=new FormData(form),button=form.querySelector('button')!;
  const name=String(data.get('name')??'').trim();
  if(name===defaultDisplayName || botCatalog.bots.some(bot=>bot.name===name)){
    $('#bot-status').textContent='智能体名称已存在，请换一个名称。';
    form.querySelector<HTMLInputElement>('[name=name]')!.focus();
    return;
  }
  botBusy=true;button.disabled=true;form.setAttribute('aria-busy','true');$('#bot-status').textContent='正在创建…';
  void api<Bot>('/api/bots',{name,purpose:String(data.get('purpose')??'').trim(),template:String(data.get('template')??'')}).then(async bot=>{
    form.reset();
    await loadBots(true);
    toast('智能体已创建');
    $('#bot-status').textContent=`已创建 ${bot.name}。选择它可切换当前对话。`;
  }).catch(e=>{$('#bot-status').textContent=e instanceof Error?e.message:String(e);}).finally(()=>{botBusy=false;button.disabled=false;form.removeAttribute('aria-busy');});
});
mountPersonalMemory(root,api,()=>current?.id,()=>current?.bot_id??(activeBotId||undefined));
const botItemsPanel=mountBotItems(root,api,()=>current?.bot_id??(activeBotId||undefined),id=>botName(id),()=>projectId);
$('#assistant-items').addEventListener('click',()=>botItemsPanel.open(current?.bot_id??activeBotId));
const botOpsPanel=mountBotOps(root,api,()=>current?.bot_id??(activeBotId||undefined),id=>botName(id),()=>botCatalog.bots.filter(bot=>bot.status==='active'));
$('#assistant-bot-ops').addEventListener('click',()=>botOpsPanel.open(current?.bot_id??activeBotId));
function error(value:unknown){$('#assistant-error').textContent=value instanceof Error?value.message:String(value);}
function showWorkerInteractions(s:Session){
  const box=$('#assistant-worker-interactions'),items=s.workerInteractions??[];
  const mounted=new Map([...box.querySelectorAll<HTMLFormElement>('[data-interaction]')].map(form=>[form.dataset.interaction,form]));
  const activeIds=new Set(items.map(item=>item.id));
  for(const [id,form] of mounted)if(!id||!activeIds.has(id))form.remove();
  const version=generation;
  for(const item of items)if(!mounted.has(item.id)){
    box.append(interactionForm(item,api,()=>void refresh(),value=>{
      if(version===generation&&current?.id===s.id)error(value);
    }));
  }
  box.hidden=!items.length;
}
const transcript = mountTranscript(root);
const transcriptBox = $('#assistant-transcript');
const scrollBottomBtn = $<HTMLButtonElement>('#assistant-scroll-bottom');
const syncScrollBottom = () => {
  scrollBottomBtn.hidden = !shouldShowScrollBottom(transcriptBox);
};
transcriptBox.addEventListener('scroll', () => {
  syncScrollBottom();
  if (projectId && threadId && current?.id === threadId && restoredScrollFor === `${projectId}:${threadId}`) {
    workspaceStateStore.saveScroll(projectId, `assistant:${threadId}`, transcriptBox.scrollTop);
  }
}, { passive: true });
scrollBottomBtn.addEventListener('click', () => {
  transcript.scrollToBottom();
  scrollBottomBtn.hidden = true;
});
let liveStream:TurnPreview|null=null,streamConn:{id:string;projectId:string;version:number;abort:AbortController}|null=null;
let streamPaintTimer:ReturnType<typeof setTimeout>|undefined,streamRefreshQueued=false,forceBottomOnce=false;
function stopLiveStream(){
  streamConn?.abort.abort();streamConn=null;liveStream=null;
  if(streamPaintTimer){clearTimeout(streamPaintTimer);streamPaintTimer=undefined;}
}
function scheduleStreamPaint(){
  if(streamPaintTimer)return;
  streamPaintTimer=setTimeout(()=>{streamPaintTimer=undefined;if(current?.status==='running')renderTranscript(current);},32);
}
function scheduleStreamRefresh(){
  if(streamRefreshQueued)return;
  streamRefreshQueued=true;
  setTimeout(()=>{streamRefreshQueued=false;void refresh();},40);
}
function startLiveStream(s:Session){
  const handle={id:s.id,projectId:s.project_id,version:s.version,abort:new AbortController()};
  streamConn=handle;
  liveStream=liveStream&&liveStream.version===s.version?liveStream:{version:s.version,text:s.liveAnswer??'',note:'',summary:'',phase:'preparing'};
  const url='/api/assistant/sessions/'+encodeURIComponent(s.id)+'/stream?version='+encodeURIComponent(String(s.version))+'&projectId='+encodeURIComponent(s.project_id);
  void(async()=>{
    for(let attempt=1;attempt<=3&&streamConn===handle;attempt++){
      try{
        const response=await fetch(url,{signal:handle.abort.signal});
        if(!response.ok||!response.body)throw new Error('流式连接失败（HTTP '+response.status+'）');
        const reader=response.body.getReader(),parser=new ConversationParser();
        let finished=false,resync=false;
        try{
          while(streamConn===handle){
            const {value,done}=await reader.read();
            for(const ev of parser.push(value??new Uint8Array(),done)){
              if(streamConn!==handle)return;
              const frame=ev.data as Record<string,unknown>;
              const decision=applyTurnFrame(liveStream,s.version,ev.type,frame);
              if(!decision.done&&frame.version===s.version){
                liveStream=decision.state;scheduleStreamPaint();
                const cursor=frame.cursor;
                if(typeof cursor==='number'&&cursor>(current?.events.at(-1)?.id??0))scheduleStreamRefresh();
              }
              if(decision.resync){resync=true;break;}
              if(decision.done){finished=true;break;}
            }
            if(finished||resync){await reader.cancel().catch(()=>{});break;}
            if(done)break;
          }
        }finally{reader.releaseLock();}
        if(streamConn!==handle)return;
        if(finished){
          // 保留最后一帧预览直到正式会话拉取回来，由 render 原子替换为正式 answer，避免闪烁。
          streamConn=null;handle.abort.abort();scheduleStreamRefresh();return;
        }
        if(resync){await new Promise(r=>setTimeout(r,80));continue;}
      }catch{
        if(streamConn!==handle||handle.abort.signal.aborted)return;
      }
      if(current?.id!==s.id||current?.status!=='running'||current?.version!==s.version)return;
      await new Promise(r=>setTimeout(r,150*attempt));
    }
    if(streamConn===handle){streamConn=null;scheduleStreamRefresh();}
  })();
}
function syncLiveStream(s:Session){
  if(s.status!=='running'||s.message_channel){stopLiveStream();return;}
  if(streamConn&&streamConn.id===s.id&&streamConn.version===s.version&&streamConn.projectId===s.project_id)return;
  stopLiveStream();
  startLiveStream(s);
}
function currentLivePreview(s:Session){
  if(s.status!=='running')return null;
  const fromStream=liveStream&&liveStream.version===s.version?liveStream:null;
  let text=fromStream?.text??'';
  if(s.liveAnswer&&s.liveAnswer.length>text.length&&s.liveAnswer.startsWith(text.slice(0,Math.min(text.length,s.liveAnswer.length))))text=s.liveAnswer;
  return {text,note:fromStream?.note??'',summary:fromStream?.summary??'',phase:fromStream?.phase??'generating',...(fromStream?.tool?{tool:fromStream.tool}:{}),busy:true};
}
function currentOptimistic(s:Session){return visibleLocalSends([...localSends.values()],s.project_id,s.id,s.events);}
function renderLocalSendsInPlace(forceBottom=false){
  if(current){renderTranscript(current,forceBottom);return;}
  transcript.renderLocalOptimistic(visibleLocalSends([...localSends.values()],projectId,'',[]));
  showWelcome();
  if(forceBottom)transcriptBox.scrollTop=transcriptBox.scrollHeight;
}
function renderTranscript(s: Session, forceBottom=false) {
  const bottom=forceBottom||forceBottomOnce;forceBottomOnce=false;
  const optimistic=currentOptimistic(s);
  // 发送回执前仍订阅着上一版本，旧预览不能跟到新气泡下面。
  const live=optimistic.some(item=>item.status==='sending')?null:currentLivePreview(s);
  // 验收原因保留在技术详情中，正文只显示助手给出的结论。
  const visible=(event:Session['events'][number])=>event.kind!=='completion_rejected'&&event.kind!=='completion_unobserved';
  transcript.render({...s,events:s.events.filter(visible)}, olderEvents.filter(visible), olderCursor, collaborationSpeech, {live,optimistic,forceBottom:bottom});
  showWelcome();
  if (projectId && s.id && restoredScrollFor !== `${projectId}:${s.id}` && s.events.length > 0) {
    const savedTop = workspaceStateStore.getScroll(projectId, `assistant:${s.id}`);
    if (savedTop > 0) {
      transcriptBox.scrollTop = Math.min(savedTop, Math.max(0, transcriptBox.scrollHeight - transcriptBox.clientHeight));
    }
    restoredScrollFor = `${projectId}:${s.id}`;
  }
  syncScrollBottom();
}
// 助手工具落盘后让文件树与 Git 徽标跟上：只按「成功写入」事件（file_edit_result）的 id 去重，
// 读文件、跑命令等无关工具结果和流式增量都不会触发刷新，避免树形面板反复闪烁。
let workspaceRefreshKey='';
function refreshWorkspaceAfterTools(s:Session){
  const writes=s.events.filter(e=>e.kind==='file_edit_result');
  const key=s.id+'|'+(writes.at(-1)?.id??0);
  if(key===workspaceRefreshKey)return;
  const switched=workspaceRefreshKey!==''&&!workspaceRefreshKey.startsWith(s.id+'|');
  workspaceRefreshKey=key;
  // 切换会话只记录基线，不补刷（切换会话本身由面板自己的刷新负责）。
  if(!writes.length||switched)return;
  filesController.refreshIfVisible();
  void gitController.refresh();
}
// 会话级撤销：只在详情面板打开、且本轮已停止时读取一次，避免每秒轮询都去算文件哈希。
let changesKey='';
function renderChanges(s:Session){
  if(!root.classList.contains('show-inspector')||s.busy||['running','waiting_agents','waiting_user'].includes(s.status))return;
  const key=s.id+'|'+(s.events.at(-1)?.id??0);
  if(key===changesKey)return;
  changesKey=key;
  void showChanges();
}
async function showChanges(){
  const id=current?.id,box=$('#assistant-changes');
  if(!id){box.textContent='选择对话后查看。';return;}
  box.textContent='正在读取本会话的改动…';
  try{
    const view=await api<{files:{path:string;status:string;snapshotAvailable?:boolean;beforeSha256:string|null}[];restorable:number;undoable:boolean;truncated:boolean}>('/api/assistant/sessions/'+id+'/changes');
    if(current?.id!==id)return;
    if(!view.files.length){filesController.setChangeCount(0);box.textContent='本会话还没有通过文件工具产生的改动。';return;}
    filesController.setChangeCount(view.files.length);
    box.innerHTML=view.files.map(file=>html`<p class="assistant-change-row" data-change="${file.status}"><code>${file.path}</code> · ${file.status==='conflict'?'改动后又被修改，不自动还原':file.status==='already'?'已在本轮之前的状态':file.beforeSha256?(file.snapshotAvailable===false?'缺少原始快照':'可还原到本轮之前'):'本会话新建，撤销会删除'}</p>`).join('')+(view.truncated?'<p class="assistant-evidence-warning">只列出最近 50 个文件。</p>':'')+(view.undoable?html`<button type="button" class="outline-button" data-undo-changes="${id}">撤销本会话改动（${view.restorable} 个文件）</button>`:html`<p class="coord-muted">没有可自动还原的文件。</p>`);
  }catch(value){if(current?.id===id)box.textContent=value instanceof Error?value.message:String(value);}
}
let todoSignature='[]';
function renderTodos(items:SessionTodo[]=[],reset=false){
  const panel=$<HTMLDetailsElement>('#assistant-todos');
  if(reset||!items.length)panel.open=false;
  const signature=JSON.stringify(items);
  if(signature===todoSignature)return;
  panel.innerHTML=todoMarkup(items);
  panel.hidden=!items.length;
  todoSignature=signature;
}
function render(s:Session){
  // POST 回执可能晚于同一轮的轮询，包括相同版本下已有更多工具事件的快照。
  if(current?.id===s.id&&(s.version<current.version||s.version===current.version&&(s.events.at(-1)?.id??0)<(current.events.at(-1)?.id??0)))return;
  $('#task-limit-status').textContent=s.taskLimits&&!s.taskLimits.commands?`本任务 · ${s.taskLimits.files==='read'?'项目只读':'项目内读写受项目授权约束'} · 禁命令 · 允许联网推理`:'';
  renderTodos(s.todos,current?.id!==s.id);
  if(current?.id!==s.id||current?.task_id!==s.task_id){
    const form=$<HTMLFormElement>('#assistant-task-form');
    form.reset();
    form.closest('details')!.open=false;
  }
  if(current?.id!==s.id){
    collaborationSpeech=[];
    $('#assistant-error').textContent='';
  }
  if(threadId!==s.id) tabs.chat(s.project_id,s.id,s.title);
  else tabs.update(s.id,s.title||'主对话');

  const switchedSession=current?.id!==s.id;
  if(current?.id===s.id&&current.policy.mode!==s.policy.mode)void gitController.refresh();
  if(!s.recoveryRequired&&$('#assistant-error').textContent===recoveryHintText)$('#assistant-error').textContent='';
  checkpointsController.setSession(s.id,s.title||'',s.id+'|'+(s.events.at(-1)?.id??0),isBusy(s));
  refreshWorkspaceAfterTools(s);
  const wasBusy=current?.id===s.id?isBusy(current):false;
  const sessionBusy=isBusy(s);
  const becameIdle=current?.id===s.id&&wasBusy&&!sessionBusy;
  updateModel('assistant',s.id,sessionBusy);
  syncLiveStream(s);
  $('#assistant-transcript').dataset.busy=String(sessionBusy);
  if(active&&current?.id!==s.id)document.dispatchEvent(new CustomEvent('apix:thread-selected',{detail:{id:s.id,kind:'assistant'}}));
  if(current?.id!==s.id||current?.promptStrategy!==s.promptStrategy){$('#assistant-prompt-strategy').hidden=s.promptSettingsVersion===undefined;$<HTMLSelectElement>('#assistant-optimization [name=promptStrategy]').value=s.promptStrategy??'legacy';}if(current?.id!==s.id){$('#assistant-usage').textContent='点击刷新任务用量查看当前任务。';$('#assistant-optimization-status').textContent='';$<HTMLSelectElement>('#assistant-optimization [name=mode]').value=s.optimizationMode??'standard';}if(current?.optimizationMode!==s.optimizationMode)$<HTMLSelectElement>('#assistant-optimization [name=mode]').value=s.optimizationMode??'standard';if(current&&current.id!==s.id){olderEvents=[];olderCursor=undefined;notesSignature='';}
  if(modeProject!==s.project_id){modeProject=s.project_id;}if(!modeDirty){executionMode.value=s.policy.mode;confirmedMode=s.policy.mode;}showExecutionRisk();renderPolicySource(s);
  if(current?.task_id!==s.task_id)$('#assistant-usage').textContent='任务已切换，请刷新任务用量。';current=s;threadId=s.id;if(agentSelect.value==='builtin')lastDraftSlot={scope:'assistant',projectId:s.project_id,sessionId:s.id};if(s.bot_id&&(!botsReady||botCatalog.bots.some(bot=>bot.id===s.bot_id)))activeBotId=s.bot_id;renderBotHeader(s.bot_id??activeBotId);if(botDialog.open||quick.matches(':popover-open')){renderBotCurrent();renderBotList();}root.classList.toggle('assistant-external-session',Boolean(s.message_channel));$('#assistant-channel-hint').hidden=!s.message_channel;localStorage.setItem('apix.assistant.'+projectId,s.id);workspaceStateStore.patch(projectId,{assistantSessionId:s.id});setStatus(({idle:'等待消息',running:'正在执行',waiting_user:'需要你的决定',waiting_agents:'等待子流程结果',completed:'本轮完成',attention:'需要检查',stopped:'已停止'} as Record<string,string>)[s.status]??s.status,s.status);
  updateWorkMode();
  $('#assistant-project').textContent=s.title?.trim()||'主对话';
  $('#assistant-inspect-status').textContent=`${({verified:s.acceptanceStatus==='accepted'?'可信检查通过 · 当前交付已验收':'可信检查通过 · 尚未正式验收',needs_review:'未验证 · 待审查',unverified:'尚缺可信检查',failed:'可信检查失败',unknown:'检查结果未知',not_required:'本轮无需代码验证'} as Record<string,string>)[s.verificationStatus??'']??'未验证'} · 本轮 ${s.steps}/${s.limits?.maxCalls??24} 步 · ${s.policy.mode==='full_access'?'项目完全访问':s.policy.mode==='read_only'?'只读':'按次批准'}`;
  if(s.capabilities?.managedCommands.available===false)$('#assistant-inspect-status').textContent+=' · '+s.capabilities.managedCommands.reason;
  const reviewKey=JSON.stringify([s.id,s.review,s.busy,s.version,s.independentActive,s.independentReports]);if(reviewSignature!==reviewKey){const previousDelivery=root.querySelector<HTMLElement>('[data-reviewed-delivery]')?.dataset.reviewedDelivery;const draft=root.querySelector<HTMLTextAreaElement>('#delivery-feedback')?.value??'';root.querySelector<HTMLElement>('#assistant-delivery')!.innerHTML=deliveryView({...s.review,independentActive:s.independentActive,independentReports:s.independentReports},sessionBusy||Boolean(s.message_channel||s.independentActive));const field=root.querySelector<HTMLTextAreaElement>('#delivery-feedback');if(field&&previousDelivery===s.review?.latestDelivery?.id)field.value=draft;reviewSignature=reviewKey;}
  renderTranscript(s);
  $('#assistant-context').textContent=s.summary||'暂无压缩摘要；原始记录持续保存。';
  $('#assistant-activity').innerHTML=s.events.filter(e=>['tool_started','tool_result'].includes(e.kind)).slice(-10).map(e=>html`<div class="assistant-tool-row ${e.kind==='tool_result'&&!toolResultSucceeded(e.body)?'failed':''}"><span>${e.kind==='tool_started'?'↗':toolResultSucceeded(e.body)?'✓':'!'}</span>${e.body.tool}</div>`).join('')||'<p>工具调用会显示在这里。</p>';
  telemetry.updateSession(s.events,s.steps,s.limits?.maxCalls??24);
  const childId=s.child_session_id??s.events.filter(e=>e.kind==='delegation_result').at(-1)?.body.id;
  void showWorkers(s,typeof childId==='string'?childId:null);
  $('#assistant-child').innerHTML=childId?html`<p>已关联子流程</p><code>${childId}</code><button class="text-action" data-child-goal="${childId}">查看契约与验收</button>`:'';
  if(notesSignature!==JSON.stringify(s.notes)){notesSignature=JSON.stringify(s.notes);$('#assistant-notes').innerHTML=s.notes.map(n=>html`<details><summary>${n.title} <small>${n.source==='user'?'你':'ApiX'} · ${n.kind} · ${n.status==='candidate'?'待确认':'已确认'}</small></summary><p>${n.content}</p>` + (n.status==='candidate'?html`<button type="button" class="text-action" data-approve-note="${n.title}" data-version="${n.version}">确认并用于后续召回</button>`:'') + html`<button type="button" class="text-action" data-delete-note="${n.title}" data-version="${n.version}">删除</button></details>`).join('')||'<p>跨对话共享的项目笔记，随时可查看和修改。</p>';}
  $<HTMLButtonElement>('#assistant-approve').disabled=!!s.pending&&s.busy;
  $<HTMLButtonElement>('#assistant-deny').disabled=!!s.pending&&s.busy;
  showWorkerInteractions(s);
  const attention=s.childAttention;
  const attentionKey=attention?JSON.stringify([attention.childSessionId,attention.reason,attention.taskId]):'';
  const attentionDialog=$<HTMLDialogElement>('#assistant-dialog');
  if(s.pending&&attentionDialog.dataset.attentionChild)closeAttentionDialog();
  // 有可直接处理的提问或审批时保留行内焦点，仍可从「查看原因」打开流程提醒。
  if(active&&attention&&!s.pending&&!s.workerInteractions?.length&&attentionKey!==lastChildAttention){
    lastChildAttention=attentionKey;
    void api<Record<string,unknown>>('/api/coordination/sessions/'+encodeURIComponent(attention.childSessionId))
      .then(child=>openChildAttention(s,attention,child))
      .catch(value=>error(value));
  }else if(!attention)lastChildAttention='';
  const pendingBox=$('#assistant-pending');
  const modelDetail=s.modelConfigurationDetail,modelStatus=modelDetail?.status??null,modelName=modelDetail?.failedModel&&modelDetail.failedModel!==modelDetail.model
    ?`上次请求 ${modelDetail.failedModel}，当前模型 ${modelDetail.model}`:`当前模型 ${modelDetail?.model||'未获取模型'}`;
  const modelAuth=modelDetail?.category==='authentication'||modelStatus===401||modelStatus===403;
  const overrideHint=modelDetail?.followsManager===false?'本对话使用单会话模型覆盖，修改全局配置不会自动同步到本对话；可点“改用默认模型”切换。':'';
  // 模型故障集中在这一处说明原因、模型名、单会话覆盖与动作按钮；恢复条不再复读同一长句。
  const modelFailure=Boolean(modelDetail)&&!s.completionReview;
  const modelRetryable=Boolean(s.modelConfigurationBlocked||s.streamRetryAvailable);
  const modelReason=modelFailure
    ?modelStatus===401?`HTTP 401 认证失败：密钥无效、已过期或不匹配（${modelName}）`
    :modelStatus===403?`HTTP 403 访问被拒绝：密钥权限不足或未开通该模型（${modelName}）`
    :modelAuth?`模型认证失败${modelStatus?`（HTTP ${modelStatus}）`:''}（${modelName}）`
    :s.modelConfigurationBlocked?`模型配置不可用${modelStatus?`（HTTP ${modelStatus}）`:''}（${modelName}）`
    :modelStatus&&modelStatus>=500?`模型服务返回 HTTP ${modelStatus}：上游服务暂时不可用（${modelName}）`
    :modelStatus?`模型服务返回 HTTP ${modelStatus}（${modelName}）`
    :`模型没有返回有效回复（${modelName}）`:'';
  // 是否真的启动过工具只按后端给出的事实说明，不由故障类型推断。
  const toolsNote=modelRetryable
    ?(s.turnToolsStarted?'本轮已启动过工具；重试只重跑模型推理，不会重放工具。':'本轮没有执行任何工具，可直接重试（可能收费）。')
    :(s.turnToolsStarted?'本轮已启动过工具，请先核对后再点「检查并继续」。':'请先点「检查并继续」确认本轮状态。');
  const modelLine=modelFailure?`${modelReason}。${overrideHint}${toolsNote}`:'';
  // 按钮按完整模板拼接（html 会转义插值），避免把标签当文本渲染。
  const modelActions=modelFailure
    ?(modelRetryable?html`<button id="assistant-retry-model" type="button" class="outline-button">重试本轮</button>`:'')
      +(modelDetail?.followsManager===false?html`<button id="assistant-use-default-model" type="button" class="text-action">改用默认模型</button>`:'')
      +(s.modelConfigurationBlocked?html`<button id="assistant-config-model" type="button" class="text-action">配置模型</button>`:'')
    :'';
  const modelMarkup=modelFailure?html`<span>${modelLine}</span>`+modelActions:'';
  const pendingId=s.pending?.id??(modelFailure?`model-failure:${modelReason}:${overrideHint}:${modelRetryable}:${s.turnToolsStarted}:${s.modelConfigurationBlocked}`:s.childAttention?`child:${s.childAttention.childSessionId}`:'');
  if((pendingBox.dataset.request??'')!==pendingId||(pendingId&&!pendingBox.childElementCount)){
    pendingBox.dataset.request=pendingId;
    pendingBox.innerHTML=s.pending?html`<button id="assistant-open-request" type="button" class="outline-button">${s.pending.kind==='approval'?'操作待批准 · 查看详情':s.pending.kind==='intent'?'查看候选答案':'需要你的决定 · 查看并回答'}</button>`:s.childAttention?html`<button id="assistant-open-child-attention" type="button" class="outline-button">${s.childAttention.unlinked?'协作流程等待确认':'角色流程需要确认'} · 查看原因</button>`:modelMarkup;
  }
  $<HTMLTextAreaElement>('#assistant-input').placeholder=s.pending?.kind==='intent'?'直接回复上方的问题，ApiX 会继续处理…':'向 ApiX 描述任务，也可以在执行中补充要求…';
  if(s.modelConfigurationBlocked)setStatus('模型连接需要配置','attention');
  else if(s.streamRetryAvailable)setStatus('模型响应中断，可直接重试','attention');
  else if(s.completionReview)setStatus('交付待核对','attention');
  const paused=['attention','stopped'].includes(s.status);
  // 只有故障提示里已经给出「重试本轮」时才收起恢复条；仍需检查（如已启动工具）时保留「检查并继续」。
  const modelPromptShown=modelFailure&&modelRetryable;
  $('#assistant-resume-bar').hidden=!paused||modelPromptShown;
  const resumeStatus=$('#assistant-resume-status');
  if(s.completionReview){
    if(resumeStatus.querySelector('details div')?.textContent!==s.completionReview){
      resumeStatus.innerHTML=html`<details><summary>需要检查 · 技术详情</summary><div>${s.completionReview}</div></details>`;
    }
  }else resumeStatus.textContent=modelFailure?(s.turnToolsStarted?'模型故障已在上方提示；确认已检查本轮操作后可继续。':'模型故障已在上方提示；确认本轮状态后可继续。'):s.streamRetryAvailable?'模型响应中断且本轮未执行工具，可直接重试（可能收费）':s.status==='stopped'?'任务已停止':'任务需要检查';
  $('#assistant-resume').hidden=Boolean(s.completionReview);
  $('#assistant-resume').textContent=s.modelConfigurationBlocked?'配置模型':s.streamRetryAvailable?'直接重试本轮':'检查并继续';
  // 停止或原进程未确认时，发送会被后端拒绝；在输入区前置说明先恢复会话。
  const recoveryHint=$('#assistant-recovery-hint');
  recoveryHint.hidden=!(s.recoveryRequired&&!s.completionReview&&!modelPromptShown);
  recoveryHint.textContent=recoveryHint.hidden?'':recoveryHintText;
  $('#assistant-stop').hidden=!['running','waiting_agents','waiting_user'].includes(s.status);
  updateStopButton();
  renderChanges(s);
  if(switchedSession||becameIdle){
    contextGeneration++;
    void refreshContextPill(s);
  }
  const target=active&&destination?.id===s.id?destination:undefined;
  if(s.pending&&s.pending.id!==lastRequest&&active){lastRequest=s.pending.id;if(!target?.interactionId&&s.pending.kind==='choice')openRequest();}
  else if(!s.pending&&(!s.childAttention||!active))$<HTMLDialogElement>('#assistant-dialog').close();
  if(target){
    destination=undefined;
    if(target.approval&&s.pending?.kind==='approval')openRequest();
    if(target.delivery){
      if(!root.classList.contains('show-inspector'))$('#assistant-details').click();
      $('#assistant-delivery').scrollIntoView({block:'start'});
    }
    if(target.interactionId){
      $<HTMLDialogElement>('#assistant-dialog').close();
      const card=[...$('#assistant-worker-interactions').querySelectorAll<HTMLFormElement>('[data-interaction]')]
        .find(form=>form.dataset.interaction===target.interactionId);
      if(card){
        card.tabIndex=-1;
        card.scrollIntoView({block:'nearest'});
        card.focus({preventScroll:true});
      }else error('该角色请求已处理或失效。');
    }
  }
}
function clearAttentionDialog(){const dialog=$<HTMLDialogElement>('#assistant-dialog');delete dialog.dataset.attentionChild;delete dialog.dataset.attentionSession;delete dialog.dataset.attentionCanResume;delete dialog.dataset.attentionStopConfirmed;delete dialog.dataset.attentionAutoRepair;}
function closeAttentionDialog(){const dialog=$<HTMLDialogElement>('#assistant-dialog');dialog.close();clearAttentionDialog();}
function openRequest(){const p=current?.pending;if(!p)return;clearAttentionDialog();$('#assistant-request-error').textContent='';$('#assistant-question').textContent=(p.kind==='intent'?'确认你的意图 · ':'')+p.question;
  // ISS-019.2：人类可读摘要 + 分隔开的工具名徽标；模型可见的约束话术不再当 UI 描述，仅折叠保留给技术用户。
  const approvalMarkup=p.kind==='approval'
    ?html`<strong>${toolSummary(p.tool)}</strong><small class="approval-tool-name">工具：${p.tool??'未知工具'}${p.toolVersion?` · 版本 ${p.toolVersion}`:''}</small><pre>${JSON.stringify(p.args,null,2)}</pre>`
      +(p.toolDescription?html`<details class="approval-tool-raw"><summary>模型可见的工具说明</summary><small>${p.toolDescription}</small></details>`:'')
    :(p.options??[]).map((option,i)=>html`<label><input type="${p.multiple?'checkbox':'radio'}" name="choice" value="${i}"><span>${option}</span></label>`).join('');
  $('#assistant-options').innerHTML=approvalMarkup;
  $<HTMLTextAreaElement>('#assistant-choice-text').value='';$('#assistant-choice-text').hidden=p.kind==='approval';$('#assistant-deny').hidden=p.kind!=='approval';$('#assistant-approve').textContent=approvalLabel(p.kind,p.tool);const dialog=$<HTMLDialogElement>('#assistant-dialog');if(!dialog.open)dialog.showModal();
}
function openChildAttention(s:Session,attention:ChildAttention,child:Record<string,unknown>){
  if(!active||current?.id!==s.id||current.pending||current.childAttention?.childSessionId!==attention.childSessionId||current.childAttention.taskId!==attention.taskId)return;
  const dialog=$<HTMLDialogElement>('#assistant-dialog');
  const childAutonomy=(child.autonomy??{}) as {state?:string};
  const canResume=attention.canResume??(childAutonomy.state==='attention'||['attention','stopped'].includes(s.status));
  $('#assistant-request-error').textContent='';
  $('#assistant-question').textContent=attention.unlinked?'协作流程等待你的确认':'角色流程需要你的确认';
  const tasks=Array.isArray(child.tasks)?child.tasks as {id?:string;status?:string;employee_name?:string}[]:[];
  const task=tasks.find(item=>item.id===attention.taskId)??tasks.find(item=>['failed','blocked','unknown','needs_revision'].includes(String(item.status)));
  $('#assistant-options').innerHTML=(attention.title?html`<strong>${attention.title}</strong>`:'')+html`<p>${attention.reason}</p><small>${task?`${task.employee_name??'角色'} · ${task.status??'需要处理'}`:'ApiX 已暂停自动监督，避免重复运行'} · ${canResume?'详细运行与验收证据保留在协作进度。':'这项异常需要核对运行记录后才能继续。'}</small>`;
  $<HTMLTextAreaElement>('#assistant-choice-text').hidden=true;
  $('#assistant-deny').hidden=!attention.autoRepair&&!canResume;$('#assistant-deny').textContent='查看详细记录';
  $('#assistant-approve').textContent=attention.autoRepair?'交给 ApiX 处理':canResume?'让 ApiX 继续处理':'查看详细记录';
  dialog.dataset.attentionSession=s.id;
  dialog.dataset.attentionChild=attention.childSessionId;
  dialog.dataset.attentionCanResume=canResume?'1':'0';
  if(attention.autoRepair)dialog.dataset.attentionAutoRepair='1';else delete dialog.dataset.attentionAutoRepair;
  delete dialog.dataset.attentionStopConfirmed;
  if(!dialog.open)dialog.showModal();
}
function forgetSession(id:string){
  const next=tabs.forget(id);
  if(id===threadId){selectSession(next);blankTab=!next;}
}
async function refresh(){if(!active||!projectId||loading)return;loading=true;const version=generation,selected=threadId;
  try{const list=await api<{id:string;title:string;status:string}[]>('/api/assistant/sessions?projectId='+encodeURIComponent(projectId));if(version!==generation)return;
    const pending=tabs.pendingChats();
    // 项目列表只返回最近 100 条，较早的已打开会话需单独确认。
    if(list.length===100) for(const id of pending){
      if(list.some(s=>s.id===id))continue;
      try{
        const session=await api<Session>('/api/assistant/sessions/'+encodeURIComponent(id));
        if(session.project_id===projectId)list.push(session);
      }catch(e){if(!(e instanceof Error&&e.message.includes('对话不存在或已归档/删除')))throw e;}
      if(version!==generation)return;
    }
    tabs.restoreChats(list);
    if(pending.length&&selected&&!list.some(s=>s.id===selected)){
      forgetSession(selected);
      return;
    }
    if(!selected&&!blankTab&&list.length&&!posting&&!draftStore.get('assistant',projectId,'')){selectSession(list[0]!.id);return;}
    if(selected){const session=await api<Session>('/api/assistant/sessions/'+selected);if(version===generation&&threadId===selected&&(!current||session.version>=current.version)){if(session.project_id!==projectId){forgetSession(selected);return;}render(session);void sessionHandoff.syncCount();}}
  }catch(e){if(version===generation){if(e instanceof Error&&e.message.includes('对话不存在或已归档/删除'))forgetSession(selected);else error(e);}}finally{loading=false;if(active&&(version!==generation||selected!==threadId))void refresh();}
}
async function newSession(startFresh=false,pendingSend?:LocalSend){
  const version=generation, needsProject=!projectId;
  const key=blankModeKey(),mode=current||threadId?'hybrid':workMode.value as WorkMode;
  const s=await api<Session>('/api/assistant/sessions',{...(projectId?{projectId}:{}),...(activeBotId?{botId:activeBotId}:{})});
  if(version!==generation)throw new Error('对话已切换，请重试');
  if(startFresh)selectSession(s.id,s.project_id);
  if(needsProject){projectId=s.project_id;document.dispatchEvent(new CustomEvent('apix:select-project',{detail:projectId}));}
  if(pendingSend){pendingSend.sessionId=s.id;if(needsProject)pendingSend.projectId=s.project_id;}
  render(s);
  sessionStorage.removeItem(key);
  return mode===(s.workMode??'hybrid')?s:saveWorkMode(s,mode);
}
function applyCurrent(s:Session){if(s.project_id===projectId&&s.id===threadId)render(s);}
let npmPlan:any=null;
function npmError(e:unknown){npmPlan=null;$('#npm-plan').textContent=e instanceof Error?e.message:String(e);error(e);}
$('#npm-diagnose').addEventListener('click',()=>{if(!current)return;const id=current.id,rev=generation;void api<any>('/api/assistant/sessions/'+id+'/project-diagnosis').then(d=>{if(current?.id!==id||rev!==generation)return;const summary=document.createElement('p');summary.textContent=({needs_approval:'需要批准准备与检查',needs_review:'等待核对',configuration_incomplete:'配置不完整',unsupported:'暂不支持',scan_incomplete:'扫描未完成'} as Record<string,string>)[d.status]??d.status;const pre=document.createElement('pre');pre.textContent=JSON.stringify({blocks:d.blocks,runtime:d.runtime,project:d.project,source:d.source?{files:d.source.files.length,bytes:d.source.bytes,hash:d.source.hash,complete:d.scanComplete}:null,dependencies:d.dependencies,git:d.git,artifacts:d.artifactCandidates?.map((a:any)=>({path:a.path,files:a.items,bytes:a.bytes}))},null,2);$('#npm-diagnosis').replaceChildren(summary,pre);}).catch(error);});
$('#npm-proposal').addEventListener('submit',event=>{event.preventDefault();if(!current)return;const id=current.id,rev=generation,data=new FormData(event.currentTarget as HTMLFormElement);void api<any>('/api/assistant/sessions/'+id+'/npm-proposal',{network:data.has('network'),writablePaths:String(data.get('paths')).split(',').map(p=>p.trim())}).then(c=>{if(current?.id!==id||rev!==generation)return;npmPlan=c;$('#npm-plan').innerHTML=html`<p>在任务副本中 npm ci；关闭安装脚本。按序执行下列全部 pre/main/post 检查；不授予模型费用。项目脚本可访问本机，当前环境不是 OS 沙箱。</p><pre>${JSON.stringify(c,null,2)}</pre><button id="npm-approve" type="button" class="outline-button">批准此版本的准备与全部检查</button>`;}).catch(npmError);});
root.addEventListener('click',event=>{if(!(event.target instanceof Element)||!event.target.closest('#npm-approve')||!current||!npmPlan||posting)return;const s=current,c=npmPlan;setPosting(true);void api<Session>('/api/assistant/sessions/'+s.id+'/npm-approval',{version:s.version,approved:true,contractVersion:c.version,network:c.npm.network,writablePaths:c.writablePaths}).then(next=>{applyCurrent(next);npmPlan=null;$('#npm-plan').textContent='已批准；发送修复目标后，使用现有 run_check 检查和交付审阅。';}).catch(npmError).finally(()=>setPosting(false));});
$('#assistant-task-form').addEventListener('submit',event=>{event.preventDefault();if(!current||posting||current.message_channel)return;
  const field=$<HTMLInputElement>('#assistant-task-form [name=description]'),description=field.value.trim();
  if(!description){field.value='';field.reportValidity();return;}
  const choice=$<HTMLSelectElement>('#task-limit').value;
  const limits:TaskLimits|undefined=choice==='default'?undefined:{files:choice==='read'||choice==='none'?choice:'project',commands:false,network:choice!=='offline'};
  $('#assistant-error').textContent='';
  setPosting(true);void sendMessage(current,'下一任务：'+description,'plain',[],undefined,limits).then(()=>refresh()).catch(error).finally(()=>setPosting(false));});
async function sendMessage(s:Session,content:string,format='plain',attachments:Awaited<ReturnType<typeof readAttachments>>=[],requestId?:string,taskLimits?:TaskLimits){
  const version=generation;if(s.project_id!==projectId)throw new Error('项目已切换，请重新发送');
  const mode=executionMode.value;
  if(modeDirty&&taskLimits)throw new Error('请先处理项目执行模式变更，再启动受限任务');
  if(modeDirty){
    if(s.policy.mode!==mode){const policy=await api<Session['policy']>('/api/permissions',{projectId:s.project_id,subject:'apix',mode,version:s.policy.version});s.policy=policy;}
    modeDirty=false;
  }
  if(version!==generation||s.project_id!==projectId)throw new Error('项目已切换，消息尚未发送');
  return api<Session>('/api/assistant/sessions/'+s.id+'/channel-messages',{content,format,attachments,taskLimits,requestId:requestId??crypto.randomUUID()});
}
async function executeLocalSend(item:LocalSend,files:File[],version:number,mode:string){
  item.status='sending';delete item.error;
  renderLocalSendsInPlace();
  setPosting(true);
  try{
    const attachments=await readAttachments(files);
    if(version!==generation||projectId!==item.projectId)throw new Error('项目或对话已切换，消息未发送');
    const s=current??await newSession(false,item);
    if(!item.sessionId)item.sessionId=s.id;
    if(version!==generation||threadId!==s.id||s.project_id!==item.projectId)throw new Error('对话已切换，消息未发送');
    if((s.workMode??'hybrid')!==mode)throw new Error('工作模式已变化，请确认后重新发送');
    const accepted=item.intentReply
      ? await (async()=>{
          if(!s.pending||s.pending.kind!=='intent')throw new Error('当前问题已变化，请核对后重新回答');
          return api<Session>('/api/assistant/sessions/'+s.id+'/reply',{version:s.version,requestId:s.pending.id,selected:[],content:item.content});
        })()
      : await sendMessage(s,item.content,item.format,attachments,item.requestId);
    localSends.delete(item.clientId);localSendFiles.delete(item.clientId);
    $('#assistant-error').textContent='';
    if(version===generation&&threadId===s.id)render(accepted);
    else void refresh();
  }catch(value){
    const message=value instanceof Error?value.message:String(value);
    const sameSlot=version===generation&&projectId===item.projectId&&(threadId===item.sessionId||(!item.sessionId&&!threadId));
    if(sameSlot){
      // 保留失败气泡与 requestId：重试走幂等 requestId，恢复草稿也不覆盖新输入。
      item.status='failed';item.error=message;
      renderLocalSendsInPlace();
    }else{
      if(!draftStore.get('assistant',item.projectId,item.sessionId))draftStore.set('assistant',item.projectId,item.sessionId,item.rawDraft);
      localSends.delete(item.clientId);localSendFiles.delete(item.clientId);
      toast('消息未发出，草稿已保留在原对话草稿中');
    }
  }finally{setPosting(false);}
}
// 统一输入区选外部 Agent 时，默认新建，也可明确选择续接同项目、同 Agent 的已有直聊。
type AgentData=Parameters<typeof sessionAccess>[0] & {runs?:import('./task-feedback-model.js').FeedbackRun[];conversations?:{id:string;project_id:string;title:string}[];tasks?:{id:string;project_id:string;conversation_id:string|null;employee_id:string|null;status:string;prompt?:string;result?:string;updated_at?:string}[];taskImports?:{task_id:string}[]};
const agentSelect=$<HTMLSelectElement>('#assistant-agent-select');
const agentTargetWrap=$<HTMLElement>('#assistant-agent-target-wrap');
const agentTargetSelect=$<HTMLSelectElement>('#assistant-agent-target');
let agentData:AgentData|undefined;
let lastExternalAgentId='';
type DirectThreadSummary={id:string;projectId:string;agentId:string;title:string;messageCount?:number;latestTurnStatus?:string|null;updatedAt?:string};
let directThreads:{key:string;items:DirectThreadSummary[]}|undefined;
let directThreadsRequest=0;
async function refreshDirectThreads(project:string,agentId:string){
  const key=`${project}:${agentId}`,request=++directThreadsRequest;
  try{
    const result=await api<{threads:DirectThreadSummary[]}>(`/api/projects/${encodeURIComponent(project)}/direct-chat/threads`);
    if(request!==directThreadsRequest)return;
    directThreads={key,items:(result.threads??[]).filter(item=>item.projectId===project&&item.agentId===agentId)};
  }catch{if(request===directThreadsRequest&&directThreads?.key!==key)directThreads={key,items:[]};}
  if(projectId===project&&agentSelect.value===agentId&&agentId!=='builtin')syncAgentChoice(false);
}
function externalTargetOptions(agentId:string){
  const threads=directThreads?.key===`${projectId}:${agentId}`?directThreads.items:[];
  const legacy=externalTargetCandidates(agentData,projectId,agentId);
  return {
    threads,
    legacy,
    markup:'<option value="">新建外部直聊</option>'
      +threads.map(item=>html`<option value="thread:${item.id}">续接直聊：${item.title||'外部直聊'} · ${item.id.slice(-6)}</option>`).join('')
      +legacy.map(item=>html`<option value="legacy:${item.id}">旧任务会话：${item.title} · ${item.id.slice(-6)}</option>`).join(''),
  };
}
function renderExternalTargets(agentId:string,resetSelection=false){
  if(!agentId||agentId==='builtin'){
    agentTargetWrap.hidden=true;
    agentTargetSelect.innerHTML='<option value="">新建外部直聊</option>';
    agentTargetSelect.value='';
    agentTargetSelect.dataset.options='';
    return;
  }
  const {threads,legacy,markup}=externalTargetOptions(agentId);
  if(resetSelection||agentTargetSelect.dataset.options!==markup){
    const previous=resetSelection?'':agentTargetSelect.value;
    agentTargetSelect.innerHTML=markup;
    agentTargetSelect.dataset.options=markup;
    const values=new Set(['',...threads.map(item=>`thread:${item.id}`),...legacy.map(item=>`legacy:${item.id}`)]);
    agentTargetSelect.value=values.has(previous)?previous:'';
  }
  agentTargetWrap.hidden=false;
}

function syncAgentChoice(resetTarget=false){
  const id=agentSelect.value;
  const external=id!=='builtin';
  if(!external){
    lastExternalAgentId='';
    renderExternalTargets('');
  }else{
    const key=`${projectId}:${id}`;
    if(directThreads?.key!==key){directThreads=undefined;if(projectId)void refreshDirectThreads(projectId,id);}
    const changedAgent=resetTarget||id!==lastExternalAgentId;
    lastExternalAgentId=id;
    renderExternalTargets(id,changedAgent);
  }
  const access=external&&agentData&&!agentSelect.selectedOptions[0]?.disabled?sessionAccess(agentData,projectId,id):null;
  const selectedTargetId=external?agentTargetSelect.value:'';
  if(external&&(lastDraftSlot.scope!=='external'||lastDraftSlot.projectId!==projectId||lastDraftSlot.sessionId!==activeDraftSlot().sessionId))loadActiveDraft();
  renderBotHeader();
  renderBotList();
  const targetLabel=selectedTargetId.startsWith('legacy:')?'续接旧任务会话':selectedTargetId.startsWith('thread:')?'续接直聊，不创建任务':'新建外部直聊，不创建任务';
  root.classList.toggle('ws-external-agent',external);
  agentSelect.disabled=posting;
  agentTargetSelect.disabled=posting;
  const hintText=external?`${targetLabel} · ${access?.label??'等待授权信息'}`:'';
  const send=$<HTMLButtonElement>('#assistant-form button[type=submit]');
  send.disabled=posting||Boolean(external&&!access?.enabled);
  const input=$<HTMLTextAreaElement>('#assistant-input');
  const recipient=external?agentSelect.selectedOptions[0]?.textContent||id:'ApiX';
  input.setAttribute('aria-label',`给 ${recipient} 的消息`);
  send.setAttribute('aria-label',`${posting?'正在发送给':'发送给'} ${recipient}`);
  // 每次轮询都刷新状态，但保留同一接收方的按钮节点和键盘焦点。
  const hint=$('#assistant-agent-hint');
  const nextHint=document.createElement('span');
  nextHint.textContent=hintText;
  if(external)showOldDrafts(nextHint,input,projectId,id,selectedTargetId,recipient);
  const project=projectId;
  for(const item of failedDrafts.list(project)){
    const {agentId,target,requestId}=item;
    if(external&&(id!==agentId||selectedTargetId!==target))continue;
    const option=[...agentSelect.options].find(o=>o.value===agentId&&!o.disabled);
    if(!option||agentId==='builtin')continue;
    const recover=document.createElement('button');
    recover.type='button';recover.className='text-action';recover.disabled=posting;
    const destination=target?(target.startsWith('thread:')?'已有直聊':'旧任务')+' '+target.slice(-6):'新建直聊';
    recover.dataset.recoverRequest=requestId;
    recover.textContent=(external?'恢复未发消息':'切换并恢复未发消息')+' · '+option.textContent+' · '+destination;
    recover.title='恢复到原接收方的草稿开头，保留后续输入，不会自动发送';
    recover.onclick=async()=>{
      if(!recover.isConnected||posting||projectId!==project)return;
      if(!external){
        if(target.startsWith('thread:'))await refreshDirectThreads(project,agentId);
        if(projectId!==project||posting||agentSelect.value!=='builtin'||![...agentSelect.options].some(o=>o.value===agentId&&!o.disabled))return;
        const {threads,legacy}=externalTargetOptions(agentId);
        if(target&&!threads.some(t=>'thread:'+t.id===target)&&!legacy.some(t=>'legacy:'+t.id===target)){
          toast('原会话不可用，未切换接收方或追加消息');return;
        }
        saveActiveDraft();
        agentSelect.value=agentId;
        renderExternalTargets(agentId,true);
        agentTargetSelect.value=target;
        lastExternalAgentId=agentId;
        syncAgentChoice();
      }
      const slot=activeDraftSlot();
      const text=slot.scope==='external'&&failedDrafts.take(project,slot.sessionId,requestId);
      if(!text){toast('请核对原接收方和会话，未恢复消息');return;}
      input.value=text+(input.value?'\n'+input.value:'');
      input.dispatchEvent(new Event('input',{bubbles:true}));
      syncAgentChoice();input.focus();
    };
    nextHint.append(recover);
  }
  const scope=JSON.stringify([project,id,selectedTargetId]);
  if(hint.dataset.scope!==scope||hint.innerHTML!==nextHint.innerHTML){
    hint.dataset.scope=scope;
    hint.replaceChildren(...nextHint.childNodes);
  }
  $<HTMLTextAreaElement>('#assistant-input').placeholder=external?(selectedTargetId?'输入续接消息，Enter 发送…':'输入消息，Enter 发送…'):'向 ApiX 描述任务，也可以在执行中补充要求…';
  updateWorkMode();
}
agentSelect.onchange=()=>{
  saveActiveDraft();
  syncAgentChoice(true);
  if(agentSelect.value==='builtin')loadActiveDraft();
};
agentTargetSelect.onchange=()=>{
  saveActiveDraft();
  syncAgentChoice(false);
};
type ExternalTarget={mode:'new'|'thread'|'legacy';id:string};
function parseExternalTarget(value:string):ExternalTarget{
  if(value.startsWith('thread:'))return {mode:'thread',id:value.slice(7)};
  if(value.startsWith('legacy:'))return {mode:'legacy',id:value.slice(9)};
  return {mode:'new',id:''};
}
async function sendToExternalAgent(agentId:string,content:string,rawDraft:string,targetValue:string){
  const project=projectId,revision=generation;
  if(!project||!agentData)return;
  const access=sessionAccess(agentData,project,agentId);
  if(!access.enabled){error(new Error(access.label));return;}
  const target=parseExternalTarget(targetValue);
  if(target.mode==='thread'){
    const known=directThreads?.key===`${project}:${agentId}`&&directThreads.items.some(item=>item.id===target.id);
    if(!known){error(new Error('目标外部直聊已变化或不属于当前项目/Agent，请重新选择'));return;}
  }
  if(target.mode==='legacy'){
    const valid=externalTargetCandidates(agentData,project,agentId).some(item=>item.id===target.id);
    if(!valid){error(new Error('目标旧任务会话已变化或不属于当前项目/Agent，请重新选择'));return;}
  }
  const input=$<HTMLTextAreaElement>('#assistant-input');
  // 即发即清：点击发送立刻清空输入框与草稿槽，不等后端确认；失败时再按不覆盖新输入的原则恢复。
  input.value='';
  const draftId=externalDraftId(agentId,targetValue);
  draftStore.clear('external',project,draftId,rawDraft);
  $('#assistant-error').textContent='';
  setPosting(true);
  try{
    let opened:{kind:'thread';threadId:string}|{kind:'legacy';conversationId:string};
    if(target.mode==='legacy'){
      const created=await api<{conversationId:string}>('/api/agent-sessions/turns',{projectId:project,conversationId:target.id,agentId,prompt:content});
      opened={kind:'legacy',conversationId:created.conversationId};
    }else{
      // 默认新消息与外部直聊页共用独立消息链：不创建看板任务。
      const created=await api<{threadId:string}>(`/api/projects/${encodeURIComponent(project)}/direct-chat/messages`,{threadId:target.mode==='thread'?target.id:null,agentId,content,requestId:crypto.randomUUID()});
      opened={kind:'thread',threadId:created.threadId};
    }
    if(revision!==generation||projectId!==project||activeDraftSlot().sessionId!==draftId)return;
    if(opened.kind==='thread'&&target.mode==='new'&&input.value){
      const next=externalDraftId(agentId,'thread:'+opened.threadId);
      draftStore.set('external',project,next,input.value);
      draftStore.clear('external',project,draftId);
    }
    agentSelect.value='builtin';
    agentTargetSelect.value='';
    lastExternalAgentId='';
    if(opened.kind==='thread')directThreads=undefined;
    renderExternalTargets('');
    loadActiveDraft();
    $('#assistant-error').textContent='';
    if(opened.kind==='thread')document.dispatchEvent(new CustomEvent('apix:open-direct-chat-thread',{detail:{projectId:project,threadId:opened.threadId}}));
    else document.dispatchEvent(new CustomEvent('apix:open-external-conversation',{detail:{projectId:project,conversationId:opened.conversationId}}));
  }catch(e){
    if(!draftStore.get('external',project,draftId))draftStore.set('external',project,draftId,rawDraft);
    else {
      const saved=failedDrafts.add(project,{agentId,target:targetValue,requestId:crypto.randomUUID(),text:rawDraft});
      toast(saved?'消息未发出，点击“恢复未发消息”可将原文放回草稿开头':'未发消息仅在当前页保留，请在刷新前恢复');
    }
    if(projectId===project&&revision===generation&&activeDraftSlot().sessionId===draftId){
      const code=(e as {code?:string})?.code;
      // 旧任务会话状态未知时回到原会话原地处理，处理完成即可继续。
      if(target.mode==='legacy'&&(code==='TASK_PREVIOUS_UNKNOWN'||code==='TASK_PREVIOUS_STOPPING')){
        document.dispatchEvent(new CustomEvent('apix:open-external-conversation',{detail:{projectId:project,conversationId:target.id}}));
      }
      error(e);
    }else toast('消息未发出，原草稿已保留在原项目外部草稿中');
  }finally{setPosting(false);}
}
$('#assistant-form').addEventListener('submit',event=>{event.preventDefault();
  if(posting||root.matches('.reading-file,.reading-git-diff')||current?.message_channel)return;
  const externalAgent=agentSelect.value==='builtin'?'':agentSelect.value;
  if(externalAgent){
    if(current?.taskLimits){error(new Error('当前任务受限，无法切换到外部 Agent。请切回主助手继续，或另开独立对话。'));return;}
    const externalInput=$<HTMLTextAreaElement>('#assistant-input'),rawDraft=externalInput.value,externalContent=rawDraft.trim();
    if(!externalContent){
      if(!agentSelect.selectedOptions[0]?.disabled){error(new Error(blankMessageHint));externalInput.focus();}
      return;
    }
    if(agentSelect.selectedOptions[0]?.disabled)return;
    if(modeDirty&&executionMode.value!==agentData?.sessionPolicies.find(p=>p.project_id===projectId&&p.subject==='apix')?.mode){error(new Error('权限选择尚未应用，请先切回内置助手核对项目授权。'));return;}
    if(pendingFiles.length){error(new Error('外部 Agent 直聊暂不支持附件，请移除附件后再发送。'));return;}
    void sendToExternalAgent(externalAgent,externalContent,rawDraft,agentTargetSelect.value);
    return;
  }
  if(threadId&&!current){error(new Error('正在载入对话，请稍后再发送。'));return;}
  const input=$<HTMLTextAreaElement>('#assistant-input'),rawDraft=input.value,content=rawDraft.trim();
  const fileInput=$<HTMLInputElement>('#assistant-attachments'),files=[...pendingFiles];
  // 纯空白在模型检查之前本地拦截：给轻提示、保留输入、不产生写请求。
  if(!content&&!files.length){
    error(new Error(blankMessageHint));
    input.focus();
    return;
  }
  // 会话停止或原进程未确认时必须先「检查并继续」，否则后端必然 400；本地拦截并保留草稿。
  if(current?.recoveryRequired&&!current.pending){
    error(new Error(recoveryHintText));
    $('#assistant-recovery-hint').hidden=false;
    $('#assistant-recovery-hint').textContent=recoveryHintText;
    input.focus();
    return;
  }
  if(!threadId&&!defaultModel()){
    error(new Error(modelRequired));
    input.focus();
    return;
  }
  const targetProject=projectId,targetSession=threadId;
  const version=generation,mode=workMode.value,intentReply=current?.pending?.kind==='intent';
  const format=$<HTMLInputElement>('#assistant-markdown').checked?'markdown':'plain';
  // 即发即清：同步清空输入框与草稿槽，乐观上屏；后续任何成功回调都不再改写输入框。
  input.value='';
  draftStore.clear('assistant',targetProject,targetSession);
  pendingFiles=[];fileInput.value='';updateAttachments();$('#assistant-error').textContent='';
  const item:LocalSend={clientId:crypto.randomUUID(),requestId:crypto.randomUUID(),projectId:targetProject,sessionId:targetSession,content,rawDraft,format,status:'sending',intentReply,mode,createdAt:Date.now()};
  localSends.set(item.clientId,item);localSendFiles.set(item.clientId,files);
  forceBottomOnce=true;
  renderLocalSendsInPlace(true);
  void executeLocalSend(item,files,version,mode);
});
root.addEventListener('click',event=>{
  const target=event.target instanceof Element?event.target:null;
  const retry=target?.closest<HTMLButtonElement>('[data-retry-send]'),restore=target?.closest<HTMLButtonElement>('[data-restore-draft]');
  if(!retry&&!restore)return;
  const id=(retry??restore)!.dataset.retrySend??(retry??restore)!.dataset.restoreDraft??'';
  const item=localSends.get(id);
  if(!item)return;
  const input=$<HTMLTextAreaElement>('#assistant-input');
  if(restore){
    if(agentSelect.value!=='builtin'||versionMismatch(item)){toast('请回到原 ApiX 对话恢复草稿');return;}
    input.value=input.value?input.value.replace(/\n+$/,'')+'\n'+item.rawDraft:item.rawDraft;
    input.dispatchEvent(new Event('input',{bubbles:true}));
    localSends.delete(item.clientId);localSendFiles.delete(item.clientId);
    renderLocalSendsInPlace();input.focus();return;
  }
  if(posting||versionMismatch(item))return;
  void executeLocalSend(item,localSendFiles.get(item.clientId)??[],generation,item.mode??workMode.value);
});
function versionMismatch(item:LocalSend){return item.projectId!==projectId||item.sessionId!==threadId;}
$('#assistant-input').addEventListener('keydown',event=>{if(event instanceof KeyboardEvent&&!event.defaultPrevented&&event.key==='Enter'&&!event.shiftKey&&!event.isComposing){event.preventDefault();$<HTMLFormElement>('#assistant-form').requestSubmit();}});
$('#assistant-new').addEventListener('click',()=>{if(posting)return;setPosting(true);void newSession(true).then(()=>refresh()).catch(error).finally(()=>setPosting(false));});
function updateStopButton(){
  const stop=$<HTMLButtonElement>('#assistant-stop');
  stop.disabled=stopRequestPending;
  stop.textContent=stopRequestPending?'停止中…':'停止';
}
$('#assistant-stop').addEventListener('click',()=>{
  if(!current||stopRequestPending)return;
  stopRequestPending=true;
  updateStopButton();
  void api<Session>('/api/assistant/sessions/'+current.id+'/stop',{}).then(applyCurrent).catch(error).finally(()=>{
    stopRequestPending=false;
    updateStopButton();
  });
});
$('#assistant-resume').addEventListener('click',()=>{if(current?.completionReview||posting)return;if(current?.modelConfigurationBlocked){openModelConfiguration();return;}if(current?.streamRetryAvailable){const s=current;setPosting(true);void api<Session>('/api/assistant/sessions/'+s.id+'/resume',{version:s.version,retryStream:true}).then(applyCurrent).catch(error).finally(()=>setPosting(false));return;}if(current&&window.confirm('请确认已检查工具、角色和验证结果，原命令已停止；继续不会重放未确认的操作。'))void api<Session>('/api/assistant/sessions/'+current.id+'/resume',{version:current.version,confirmed:true}).then(applyCurrent).catch(error);});
function openConfiguration(){document.dispatchEvent(new Event('apix:manager-settings'));}
function openModelConfiguration(){
  document.querySelector<HTMLButtonElement>('[data-page-target="settings"]')?.click();
  document.dispatchEvent(new CustomEvent('apix:settings-section',{detail:'providers'}));
  const notice=document.querySelector<HTMLElement>('[data-provider-status]');
  if(notice&&current?.modelConfigurationDetail?.followsManager===false){
    notice.textContent='本对话单独指定了模型。修改全局配置后，请返回主对话选择“改用默认模型”，再重试本轮。';
  }
}
$('#assistant-details').addEventListener('click',()=>{document.dispatchEvent(new Event('apix:close-agent-run'));const open=root.classList.toggle('show-inspector');$('#assistant-details').setAttribute('aria-expanded',String(open));if(open){filesController.setOpen(false);gitController.setOpen(false);checkpointsController.setOpen(false);changesKey='';void showChanges();}});
$('#assistant-config').addEventListener('click',openConfiguration);
$('#assistant-advanced').addEventListener('click',()=>{
  const childId=current?.child_session_id??current?.events.filter(e=>e.kind==='delegation_result').at(-1)?.body.id;
  if(typeof childId==='string')document.dispatchEvent(new CustomEvent('apix:open-goal',{detail:childId}));
  else document.querySelector<HTMLButtonElement>('[data-page-target="coordinator"]')?.click();
});
root.addEventListener('click',event=>{const target=event.target;if(!(target instanceof Element))return;
  const copyBtn=target.closest<HTMLButtonElement>('[data-copy-turn]');
  if(copyBtn){
    const turn=copyBtn.closest('.assistant-turn');
    const text=[...(turn?.querySelectorAll('.chat-content')??[])].map(node=>node.textContent?.trim()??'').filter(Boolean).join('\n\n');
    if(text)void navigator.clipboard?.writeText(text).then(()=>{copyBtn.textContent='已复制';setTimeout(()=>{copyBtn.textContent='复制';},1200);});
    return;
  }
  const copyCodeBtn=target.closest<HTMLButtonElement>('[data-copy-code]');
  if(copyCodeBtn){
    const code=copyCodeBtn.closest('.md-code-block')?.querySelector('pre code')?.textContent??'';
    if(code)void navigator.clipboard?.writeText(code).then(()=>{copyCodeBtn.textContent='已复制';setTimeout(()=>{if(copyCodeBtn.isConnected)copyCodeBtn.textContent='复制';},1200);});
    return;
  }
  const jumpBtn=target.closest<HTMLButtonElement>('[data-minimap-jump]');
  if(jumpBtn){
    const idx=Number(jumpBtn.dataset.minimapJump);
    const items=$('#assistant-transcript').querySelectorAll<HTMLElement>('.assistant-message.from-user, .assistant-turn');
    items[idx]?.scrollIntoView({behavior:'smooth',block:'start'});
    return;
  }
  if(target.closest('[data-refresh-changes]')){changesKey='';void showChanges();return;}
  const undo=target.closest<HTMLButtonElement>('[data-undo-changes]');if(undo&&current&&!posting){const id=current.id;if(!window.confirm('把本会话文件工具改过的文件还原到本轮之前？改动后被再次修改的文件会跳过。'))return;undo.disabled=true;void api<{restored:string[];skipped:{path:string;reason:string}[]}>('/api/assistant/sessions/'+id+'/changes/undo',{confirm:true}).then(result=>{if(current?.id!==id)return;const box=$('#assistant-changes');box.innerHTML=html`<p>已还原 ${result.restored.length} 个文件。</p>`+(result.skipped.length?html`<p class="assistant-evidence-warning">跳过 ${result.skipped.length} 个：${result.skipped.map(item=>item.path+'（'+item.reason+'）').join('；')}</p>`:'')+html`<button type="button" class="text-action" data-refresh-changes>重新检查</button>`;void refresh();}).catch(error).finally(()=>{undo.disabled=false;});}
  const downgrade=target.closest('[data-downgrade-mode]');if(downgrade&&current&&!posting){const s=current;if(!window.confirm(`把本项目的执行方式降为「${permissionLabels.ask_approval}」？运行中的任务会按停止请求处理。`))return;setPosting(true);void api<Session['policy']>('/api/permissions',{projectId:s.project_id,subject:'apix',mode:'ask_approval',version:s.policy.version}).then(policy=>{s.policy={mode:policy.mode,version:policy.version};modeDirty=false;executionMode.value=policy.mode;confirmedMode=policy.mode;showExecutionRisk();renderPolicySource(s);void refresh();}).catch(error).finally(()=>setPosting(false));}
  const historical=target.closest<HTMLButtonElement>('[data-delivery-history]');if(historical&&current){const id=current.id,revision=generation;void api<any>('/api/assistant/sessions/'+id+'/deliveries/'+historical.dataset.deliveryHistory).then(d=>{if(current?.id!==id||generation!==revision)return;const viewer=root.querySelector<HTMLElement>('#delivery-history-view');if(viewer){viewer.innerHTML='<h4>冻结历史版本（只读回看）</h4>'+deliveryView({task:{id:d.taskId,description:d.description},latestDelivery:d},true,true);}}).catch(error);}
  const decision=target.closest<HTMLButtonElement>('[data-delivery-action]');if(decision&&current&&!posting){const s=current;setPosting(true);void api<Session>('/api/assistant/sessions/'+s.id+'/delivery-review',{version:s.version,deliveryId:decision.dataset.deliveryId,deliveryVersion:Number(decision.dataset.deliveryVersion),action:decision.dataset.deliveryAction,...(decision.dataset.deliveryAction==='independent'?{reviewer:$<HTMLInputElement>('#review-model').value.trim(),maxRepairs:$<HTMLInputElement>('#review-repairs').valueAsNumber,callBudget:$<HTMLInputElement>('#review-budget').valueAsNumber}:{}),requestId:crypto.randomUUID(),comment:root.querySelector<HTMLTextAreaElement>('#delivery-feedback')?.value??''}).then(applyCurrent).catch(error).finally(()=>setPosting(false));}
  if(target.closest('#delivery-next-task')&&current&&!posting){
    const field=$<HTMLInputElement>('#assistant-task-form [name=description]');
    field.closest('details')!.open=true;
    field.focus();
  }
  if(target.closest('#delivery-continue')&&current&&!posting){
    const field=$<HTMLTextAreaElement>('#delivery-feedback'),comment=field.value.trim();
    const saved=current.review?.latestDelivery?.status==='changes_requested';
    if(!comment&&!saved){
      field.placeholder='写下希望修改的内容，再点「继续修改」';
      field.focus();
      return;
    }
    const content=comment?'请继续修改当前任务：'+comment:'请按本任务已保存的修改意见继续，重新检查并提交新的交付版本；沿用现有权限和预算。';
    setPosting(true);void sendMessage(current,content).then(()=>refresh()).catch(error).finally(()=>setPosting(false));
  }
  const file=target.closest<HTMLButtonElement>('[data-delivery-file]');if(file&&current){const id=current.id,revision=generation,deliveryId=file.dataset.deliveryId!;file.disabled=true;void api<{text:string|null;detail:string;nextOffset:number|null}>('/api/assistant/sessions/'+id+'/deliveries/'+deliveryId+'/files?version='+file.dataset.deliveryVersion+'&path='+encodeURIComponent(file.dataset.deliveryFile!)+'&side='+file.dataset.side+'&offset='+(file.dataset.offset??0)).then(page=>{if(generation!==revision||current?.id!==id||!root.querySelector('[data-reviewed-delivery="'+deliveryId+'"]'))return;const pre=document.createElement('pre');pre.textContent=page.text??'仅有冻结元数据：'+page.detail;file.after(pre);if(page.nextOffset!==null){const next=file.cloneNode(true) as HTMLButtonElement;next.disabled=false;next.dataset.offset=String(page.nextOffset);next.textContent='继续读取冻结内容';pre.after(next);}}).catch(error).finally(()=>file.disabled=false);}
  if(target.closest('[data-choose-conversation-model]')&&!posting){setPosting(true);void newSession().catch(error).finally(()=>setPosting(false));}
  if(target.closest('#assistant-open-request'))openRequest();
  if(target.closest('#assistant-open-child-attention')&&current?.childAttention){const attention=current.childAttention,s=current;void api<Record<string,unknown>>('/api/coordination/sessions/'+encodeURIComponent(attention.childSessionId)).then(child=>openChildAttention(s,attention,child)).catch(error);}
  if(target.closest('[data-open-child-attention]')&&current?.childAttention){const attention=current.childAttention,s=current;void api<Record<string,unknown>>('/api/coordination/sessions/'+encodeURIComponent(attention.childSessionId)).then(child=>openChildAttention(s,attention,child)).catch(error);}
  if(target.closest('#assistant-config-model')&&current&&!posting){openModelConfiguration();return;}
  if(target.closest('#assistant-retry-model')&&current&&!posting){
    const s=current;
    if(s.modelConfigurationBlocked){setPosting(true);void api<Session>('/api/assistant/sessions/'+s.id+'/resume',{version:s.version,retryModel:true}).then(applyCurrent).catch(error).finally(()=>setPosting(false));}
    else if(s.streamRetryAvailable){setPosting(true);void api<Session>('/api/assistant/sessions/'+s.id+'/resume',{version:s.version,retryStream:true}).then(applyCurrent).catch(error).finally(()=>setPosting(false));}
  }
  if(target.closest('#assistant-use-default-model')&&current?.modelConfigurationDetail&&!posting){const s=current;setPosting(true);void api<{version:number}>('/api/conversation-models/assistant/'+encodeURIComponent(s.id)).then(config=>api<unknown>('/api/conversation-models/assistant/'+encodeURIComponent(s.id),{useGlobal:true,version:config.version})).then(()=>api<Session>('/api/assistant/sessions/'+s.id)).then(next=>{if(current?.id!==s.id)return;applyCurrent(next);updateModel('assistant','');updateModel('assistant',next.id,next.busy||next.status==='running');}).catch(error).finally(()=>setPosting(false));}
  const log=target.closest<HTMLButtonElement>('[data-command-log]');if(log&&current){const session=current.id,version=generation,operation=log.dataset.commandLog!,channel=log.dataset.logChannel??'stdout',mode=log.dataset.logMode??'head',offset=log.dataset.logOffset??'0';log.disabled=true;void api<{text:string;nextOffset:number|null;complete:boolean;status:string;reason?:string}>('/api/assistant/sessions/'+session+'/logs/'+encodeURIComponent(operation)+'?channel='+channel+'&mode='+mode+'&offset='+offset).then(page=>{if(generation!==version||current?.id!==session)return;const viewer=document.createElement('section'),label=document.createElement('p'),pre=document.createElement('pre');viewer.className='assistant-log-page';label.textContent=page.status==='recording'?'日志正在采集':page.complete?'已保存日志片段':'日志不完整 / 已过期：'+(page.reason??page.status);pre.textContent=page.text;viewer.append(label,pre);if(page.nextOffset!==null){const next=document.createElement('button');next.type='button';next.className='text-action';next.textContent='继续读取下一页';next.dataset.commandLog=operation;next.dataset.logChannel=channel;next.dataset.logMode=mode;next.dataset.logOffset=String(page.nextOffset);viewer.append(next);}log.after(viewer);}).catch(error).finally(()=>log.disabled=false);}
  const output=target.closest<HTMLButtonElement>('[data-output-reference]');if(output&&current){const id=current.id,offset=output.dataset.outputOffset??'0';output.disabled=true;void api<{text:string;nextOffset:number|null}>('/api/assistant/sessions/'+id+'/outputs/'+encodeURIComponent(output.dataset.outputReference!)+'?offset='+offset).then(page=>{const viewer=document.createElement('div'),pre=document.createElement('pre');pre.textContent=page.text;viewer.append(pre);if(page.nextOffset!==null){const next=document.createElement('button');next.type='button';next.className='text-action';next.textContent='继续读取下一段';next.dataset.outputReference=output.dataset.outputReference;next.dataset.outputOffset=String(page.nextOffset);viewer.append(next);}output.after(viewer);output.hidden=true;}).catch(error).finally(()=>{output.disabled=false;});}
  const child=target.closest<HTMLElement>('[data-child-goal]');if(child)document.dispatchEvent(new CustomEvent('apix:open-goal',{detail:child.dataset.childGoal}));
  if(target.closest('#assistant-load-older')&&current){const id=current.id,version=generation,cursor=olderCursor===undefined?current.previousEventId:olderCursor;const box=$('#assistant-transcript'),height=box.scrollHeight,top=box.scrollTop;void api<{events:Session['events'];previousEventId:number|null}>('/api/assistant/sessions/'+id+'/events?before='+cursor).then(page=>{if(generation!==version||current?.id!==id)return;olderEvents=[...page.events,...olderEvents,...current.events];olderCursor=page.previousEventId;transcript.invalidate();render(current);box.scrollTop=top+box.scrollHeight-height;}).catch(error);}
  const note=target.closest<HTMLElement>('[data-delete-note]');if(note&&current)void api<Session>('/api/assistant/sessions/'+current.id+'/memory',{title:note.dataset.deleteNote,version:Number(note.dataset.version),delete:true}).then(applyCurrent).catch(error);
});
function clearSession(){
  renderTodos();
  telemetry.reset();
  $('.assistant-team').classList.remove('has-plan');
  $('.assistant-team-note').textContent='主会话统筹目标，角色过程与成果在此汇合。';
  mentionPicker?.reset();
  destination=undefined;stopLiveStream();forceBottomOnce=false;transcript.reset();root.classList.remove('assistant-external-session');$('#assistant-channel-hint').hidden=true;pendingFiles=[];attachments.value='';updateAttachments();$('#assistant-worker-interactions').replaceChildren();$('#assistant-worker-interactions').hidden=true;workerContext='';document.dispatchEvent(new Event('apix:close-agent-run'));teamUserClosed=false;setTeamOpen(false);teamSummary.textContent='尚未委派角色任务';$('#assistant-workers').dataset.signature='';$('#assistant-workers').innerHTML='<p class="assistant-team-empty">尚未委派角色任务。向 ApiX 描述目标后，可在这里跟进参与协作的角色。</p>'; $('#assistant-prompt-strategy').hidden=true;npmPlan=null;$('#npm-plan').textContent='';$('#npm-diagnosis').textContent='';reviewSignature='';root.querySelector<HTMLElement>('#assistant-delivery')!.textContent='选择对话后查看本任务交付';updateModel('assistant','');$('#assistant-model').innerHTML='<button type="button" class="outline-button" data-choose-conversation-model>模型与思考强度</button>';generation++;olderEvents=[];olderCursor=undefined;notesSignature='';current=null;threadId='';lastRequest='';lastChildAttention='';clearAttentionDialog();$<HTMLDialogElement>('#assistant-dialog').close();$('#assistant-transcript').replaceChildren();$('#assistant-notes').textContent='';$('#assistant-activity').textContent='';$('#assistant-context').textContent='暂无压缩摘要；原始记录持续保存。';$('#assistant-budget').textContent='';$('#assistant-usage').textContent='选择对话后查看任务用量。';$('#assistant-optimization-status').textContent='';$('#assistant-child').textContent='';changesKey='';$('#assistant-changes').textContent='打开详情后读取本会话改过的文件。';$('#assistant-mode-source').hidden=true;$('#assistant-mode-source').replaceChildren();delete $('#assistant-mode-source').dataset.signature;$('#assistant-pending').textContent='';setStatus('等待消息','idle');setProjectName(projectName);$('#assistant-inspect-status').textContent='选择对话后查看详情';$('#assistant-error').textContent='';$('#assistant-resume-bar').hidden=true;$('#assistant-recovery-hint').hidden=true;$('#assistant-recovery-hint').textContent='';$('#assistant-stop').hidden=true;$('#assistant-msg-count').hidden=true;$('#assistant-minimap').hidden=true;$('#assistant-minimap').replaceChildren();contextGeneration++;contextPillGeneration=-1;$('#assistant-context-pill').hidden=true;$('#assistant-context-pill').textContent='';filesController.setChangeCount(0);}
document.addEventListener('apix:open-assistant',((event:CustomEvent<string|AssistantDestination>)=>{
  const target=typeof event.detail==='string'?{id:event.detail}:event.detail;
  if(!target.interactionId||current?.id!==target.id)selectSession(target.id);
  else tabs.chat(projectId,current.id,current.title);
  destination=target;
  document.dispatchEvent(new CustomEvent('apix:thread-selected',{detail:{id:threadId,kind:'assistant'}}));void refresh();
}) as EventListener);
document.addEventListener('apix:prepare-first-question',((event:CustomEvent<string>)=>{
  if(posting||pendingFiles.length||!projectId||projectId!==event.detail)return;
  selectSession('');
  blankTab=true;
  const input=$<HTMLTextAreaElement>('#assistant-input');
  if(!input.value){
    input.value='请用三句话介绍这个项目，并推荐一个阅读起点。只读，不修改文件。';
    input.dispatchEvent(new Event('input',{bubbles:true}));
  }
  document.dispatchEvent(new CustomEvent('apix:thread-selected',{detail:{id:'',kind:'assistant'}}));
  event.preventDefault();
}) as EventListener);
function selectSession(id:string,nextProject=projectId,savedChats?:Set<string>){
  saveActiveDraft();
  agentSelect.value='builtin';
  agentTargetSelect.value='';
  lastExternalAgentId='';
  syncAgentChoice(true);
  clearSession();
  delete $('#assistant-pending').dataset.request;
  collaborationSpeech=updateCollaboration(null);
  projectId=nextProject;
  threadId=id;
  restoredScrollFor='';
  savingMode=null;
  updateWorkMode();
  blankTab=savedChats?.size===0;
  tabs.chat(projectId,id,undefined,savedChats);
  showWelcome();
  loadActiveDraft();
  if(projectId){
    if(!id){
      localStorage.removeItem('apix.assistant.'+projectId);
      workspaceStateStore.patch(projectId,{assistantSessionId:''});
    }else{
      localStorage.setItem('apix.assistant.'+projectId,id);
      workspaceStateStore.patch(projectId,{assistantSessionId:id});
    }
  }
}
document.addEventListener('apix:history-changed',((event:CustomEvent<{id:string;kind:string;action:string}>)=>{if(event.detail.kind==='assistant'&&event.detail.action!=='restore'){
  forgetSession(event.detail.id);
}void refresh();}) as EventListener);
$('#assistant-request-dismiss').addEventListener('click',()=>closeAttentionDialog());
async function answer(approved:boolean){const s=current,p=s?.pending;if(!s||!p||posting)return;setPosting(true);
  try{const selected=[...root.querySelectorAll<HTMLInputElement>('#assistant-options input:checked')].map(i=>(p.options??[])[Number(i.value)]);const result=await api<Session>('/api/assistant/sessions/'+s.id+'/reply',{version:s.version,requestId:p.id,approved,selected,content:$<HTMLTextAreaElement>('#assistant-choice-text').value});$<HTMLDialogElement>('#assistant-dialog').close();applyCurrent(result);}catch(e){error(e);$('#assistant-request-error').textContent=e instanceof Error?e.message:String(e);}finally{setPosting(false);}
}
async function answerChildAttention(approved:boolean,repair=false){
  const s=current,dialog=$<HTMLDialogElement>('#assistant-dialog'),childId=dialog.dataset.attentionChild;if(!s||!childId||posting)return;
  const canResume=dialog.dataset.attentionCanResume==='1',stopConfirmed=dialog.dataset.attentionStopConfirmed==='1';
  const autoRepair=dialog.dataset.attentionAutoRepair==='1';
  if(!approved||(!canResume&&!repair)){closeAttentionDialog();document.dispatchEvent(new CustomEvent('apix:open-goal',{detail:childId}));return;}
  setPosting(true);
  let needsRecovery=false;
  try{
    const child=await api<{revision:number;autonomy?:{state?:string};autonomyRecoveryFingerprint?:string|null;tasks?:{id:string;status:string}[]}>(`/api/coordination/sessions/${encodeURIComponent(childId)}`);
    needsRecovery=child.autonomy?.state==='attention';
    if(repair){
      const attention=current?.childAttention;
      const task=(child.tasks??[]).find(item=>item.id===attention?.taskId&&item.status==='failed');
      if(!task)throw new Error('当前协作流程没有可自动恢复的失败任务');
      const result=await api<{failure:string|null}>(`/api/tasks/${encodeURIComponent(task.id)}/recovery`,{revision:child.revision,useExistingAuthorization:true});
      if(result.failure)throw new Error(result.failure);
    }else if(needsRecovery)await api<Record<string,unknown>>(`/api/coordination/sessions/${encodeURIComponent(childId)}/autonomy/resume`,{revision:child.revision,fingerprint:child.autonomyRecoveryFingerprint,reviewed:true,...(stopConfirmed?{confirmedStopped:true}:{})});
    else await api<Session>('/api/assistant/sessions/'+s.id+'/resume',{version:s.version,confirmed:true});
    closeAttentionDialog();await refresh();
  }catch(value){
    const message=value instanceof Error?value.message:String(value);
    if((needsRecovery||repair)&&autoRepair&&!stopConfirmed&&/确认已停止|确认原进程停止|请先停止或恢复原Agent运行/.test(message)){
      dialog.dataset.attentionStopConfirmed='1';
      $('#assistant-question').textContent='需要确认原进程已停止';
      $('#assistant-options').innerHTML=html`<p>${message}</p><small>ApiX 不会重放未确认的操作。请先停止原角色运行；确认已停止后再继续。</small>`;
      $('#assistant-approve').textContent='已确认停止，继续';
      $('#assistant-deny').hidden=false;$('#assistant-deny').textContent='查看详细记录';
      $('#assistant-request-error').textContent='';
      return;
    }
    error(value);$('#assistant-request-error').textContent=message;
  }
  finally{setPosting(false);}
}
$('#assistant-request').addEventListener('submit',event=>{event.preventDefault();const dialog=$<HTMLDialogElement>('#assistant-dialog');if(dialog.dataset.attentionChild)void answerChildAttention(true,dialog.dataset.attentionAutoRepair==='1');else void answer(true);});
$('#assistant-deny').addEventListener('click',()=>{const dialog=$<HTMLDialogElement>('#assistant-dialog');if(dialog.dataset.attentionChild)void answerChildAttention(false);else void answer(false);});
$('#assistant-memory').addEventListener('submit',event=>{event.preventDefault();if(!current)return;const data=new FormData(event.currentTarget as HTMLFormElement),title=String(data.get('title')),content=String(data.get('content')),old=current.notes.find(n=>n.title===title);void api<Session>('/api/assistant/sessions/'+current.id+'/memory',{title,content,version:old?.version??0}).then(applyCurrent).catch(error);});
root.addEventListener('click',event=>{const button=(event.target as Element).closest<HTMLElement>('[data-approve-note]');if(button&&current)void api<Session>('/api/assistant/sessions/'+current.id+'/memory',{title:button.dataset.approveNote,version:Number(button.dataset.version),approve:true}).then(applyCurrent).catch(error);});
document.addEventListener('apix:workspace-view',()=>{
  ide.setEnabled(inIde());
  filesController.setIde(inIde());
  tabs.setIde(inIde());
  active=(inIde()||document.body.dataset.workspaceView==='A')&&root.classList.contains('active-page');
  if(active){
    if(inIde()||root.classList.contains('show-git'))void gitController.refresh();
    void refresh();
  }
});
document.addEventListener('apix:page',((event:CustomEvent<string>)=>{
  active=event.detail==='assistant';
  if(!active){$<HTMLDialogElement>('#assistant-dialog').close();return;}
  lastChildAttention='';
  if(projectId&&agentSelect.value!=='builtin')void refreshDirectThreads(projectId,agentSelect.value);
  else directThreads=undefined;
  void refresh();
}) as EventListener);
document.addEventListener('apix:snapshot',((event:CustomEvent<{projectId:string;data:AgentData & {projects:{id:string;name:string}[]}}>)=>{
  const id=event.detail.projectId;
  agentData=event.detail.data;
  updateResume(id,agentData.tasks??[],agentData.runs??[]);
  const candidates=agentData.agentConnections.filter(a=>id&&supportsDirectChat(a));
  const options=html`<option value="builtin">内置助手 ApiX</option>`+candidates.map(a=>html`<option value="${a.id}">${a.name}</option>`).join('');
  if(agentSelect.dataset.options!==options){
    const previous=agentSelect.value;
    agentSelect.innerHTML=options;
    agentSelect.dataset.options=options;
    if(candidates.some(a=>a.id===previous))agentSelect.value=previous;
    else if(previous!=='builtin'&&id===projectId){
      const missing=new Option('连接不可用，请重选',previous,true,true);
      missing.disabled=true;
      agentSelect.add(missing);
      agentSelect.value=previous;
    }
  }
  filesToggle.hidden=!id;
  filesController.setProject(id);
  gitController.setProject(id);
  checkpointsController.setProject(id);
  const name=event.detail.data.projects.find(p=>p.id===id)?.name??'通用对话';
  if(name!==projectName)setProjectName(name);
  $('#assistant-compose-project').hidden=!id;
  if(id!==projectId){
    modeProject=id;modeDirty=false;
    const savedState=workspaceStateStore.get(id);
    const layout=sceneStore.layout(id);
    if(layout)savedState.activeTab=layout.selected??null;
    const savedSession=savedState.assistantSessionId||localStorage.getItem('apix.assistant.'+id)||'';
    restoringProjectState=true;
    try{
      const chats=tabs.savedChats(id);
      const selected=chats&&!chats.has(savedSession)?[...chats].at(-1)??'':savedSession;
      selectSession(selected,id,chats);
      if(id&&window.innerWidth>=1201){
        const panel=savedState.rightPanel;
        if(panel==='files'){gitController.setOpen(false);checkpointsController.setOpen(false);root.classList.remove('show-inspector');$('#assistant-details').setAttribute('aria-expanded','false');filesController.setOpen(true);}
        else if(panel==='git'){filesController.setOpen(false);checkpointsController.setOpen(false);root.classList.remove('show-inspector');$('#assistant-details').setAttribute('aria-expanded','false');gitController.setOpen(true);}
        else if(panel==='checkpoints'){filesController.setOpen(false);gitController.setOpen(false);root.classList.remove('show-inspector');$('#assistant-details').setAttribute('aria-expanded','false');checkpointsController.setOpen(true);}
        else if(panel==='process'){filesController.setOpen(false);gitController.setOpen(false);checkpointsController.setOpen(false);root.classList.add('show-inspector');$('#assistant-details').setAttribute('aria-expanded','true');changesKey='';void showChanges();}
      }
      if(id&&savedState.activeTab){
        if(savedState.activeTab.kind==='file'){
          void filesController.openFile(savedState.activeTab.id,true);
        }else if(savedState.activeTab.kind==='diff'){
          const sep=savedState.activeTab.id.indexOf(':');
          if(sep>0)void gitController.openDiff(savedState.activeTab.id.slice(sep+1),savedState.activeTab.id.slice(0,sep) as 'staged'|'unstaged'|'untracked'|'conflict',true);
        }
      }
    }finally{
      restoringProjectState=false;
    }
  }
  if(!current&&!modeDirty){
    executionMode.value=projectExecutionMode(agentData.sessionPolicies,id);
    confirmedMode=executionMode.value;
    showExecutionRisk();
  }
  syncAgentChoice();
  void refresh();
}) as EventListener);
setInterval(()=>void refresh(),1200);
void loadBots();
document.addEventListener('apix:collaboration-change',()=>{
  if(current?.child_session_id)void refresh();
});

const advancedToggle=$<HTMLButtonElement>('#assistant-advanced-toggle');
const advancedFields=$<HTMLElement>('#assistant-advanced-fields');
const advancedToggleRow=$<HTMLElement>('#assistant-advanced-toggle-row');
function syncAdvancedFields(){
  const idle=Boolean(root.querySelector('.assistant-welcome'));
  const narrow=window.innerWidth<768;
  const collapsed=narrow&&advancedToggle.getAttribute('aria-expanded')!=='true';
  advancedToggleRow.hidden=!narrow;
  advancedFields.hidden=false;
  advancedFields.toggleAttribute('data-collapsed',collapsed);
  const telemetryEl=document.getElementById('assistant-telemetry');
  if(telemetryEl)telemetryEl.toggleAttribute('hidden',idle&&window.innerWidth>=768||collapsed);
}
advancedToggle.onclick=()=>{
  advancedToggle.setAttribute('aria-expanded',String(advancedToggle.getAttribute('aria-expanded')!=='true'));
  syncAdvancedFields();
};
window.addEventListener('resize',()=>{syncAdvancedFields();requestAnimationFrame(syncScrollBottom);});
new MutationObserver(()=>{syncAdvancedFields();syncScrollBottom();}).observe($('#assistant-transcript'),{childList:true});
document.addEventListener('apix:snapshot',()=>syncAdvancedFields());

const telemetry=mountTaskTelemetry(root.querySelector<HTMLElement>('.assistant-compose-wrap')!,()=>openContextDetails());
syncAdvancedFields();
function updateContextPill(value:{usedTokens?:unknown;windowTokens?:unknown;usage?:unknown}){
  telemetry.updateContext(value as any);
  const pill=$('#assistant-context-pill');
  const windowTokens=Number(value.windowTokens);
  if(windowTokens>0){
    const pct=Math.min(100,Math.round((Number(value.usedTokens)/windowTokens)*100));
    pill.hidden=false;
    pill.textContent=`${pct}%`;
  }else{
    pill.hidden=true;
    pill.textContent='';
  }
}
async function refreshContextPill(s:Session){
  const id=s.id,taskId=s.task_id,contextRequest=contextGeneration;
  if(!id||contextPillGeneration===contextRequest)return;
  contextPillGeneration=contextRequest;
  try{
    const value=await api<any>('/api/assistant/sessions/'+id+'/context');
    if(contextRequest!==contextGeneration||current?.id!==id||current?.task_id!==taskId)return;
    if(value.error)return;
    updateContextPill(value);
  }catch{
    // 轻量徽标刷新失败时不打断对话主流程，也不覆盖详情区报错。
  }
}
function openContextDetails(){
  if(!root.classList.contains('show-inspector'))$('#assistant-details').click();
  $('#assistant-budget').closest('section')?.scrollIntoView({block:'start'});
  if(current)void showContext();
}
$('#assistant-context-pill').addEventListener('click',openContextDetails);
$('#assistant-context-pill').addEventListener('keydown',event=>{
  if(event instanceof KeyboardEvent&&(event.key==='Enter'||event.key===' ')){
    event.preventDefault();
    openContextDetails();
  }
});
const contextControlHost={api,getSessionId:()=>current?.id??null,getProjectId:()=>current?.project_id??projectId??null,refreshContext:()=>showContext(),notifyError:(e:unknown)=>error(e)};
bindContextControlEvents($('#assistant-budget'),contextControlHost);
// 同时校验请求代次、会话和任务，防止慢响应覆盖切换后或更新后的用量视图。
async function showContext(){const id=current?.id,taskId=current?.task_id,contextRequest=++contextGeneration;contextPillGeneration=contextRequest;const box=$('#assistant-budget');if(!id){box.textContent='请先选择或创建对话。';return;}box.textContent='正在计算…';$('#assistant-usage').textContent='正在读取任务用量…';try{const value=await api<any>('/api/assistant/sessions/'+id+'/context');if(contextRequest!==contextGeneration||current?.id!==id||current?.task_id!==taskId)return;if(value.error)throw new Error(value.error);if(value.optimization.promptSettingsVersion!==undefined&&current?.promptSettingsVersion!==undefined&&value.optimization.promptSettingsVersion<current.promptSettingsVersion)return;$('#assistant-usage').innerHTML=tokenUsageView(value.usage);$('#assistant-prompt-strategy').hidden=value.optimization.promptSettingsVersion===undefined;if(current){current.promptStrategy=value.optimization.promptStrategy;current.promptSettingsVersion=value.optimization.promptSettingsVersion;}$<HTMLSelectElement>('#assistant-optimization [name=promptStrategy]').value=value.optimization.promptStrategy??'legacy';$<HTMLSelectElement>('#assistant-optimization [name=mode]').value=value.optimization.mode;$('#assistant-optimization-status').textContent=value.optimization.mode==='saving'?'节省模式：当前工具目录估算减少 '+value.optimization.estimatedReductionTokens+' Token；不代表任务总节省量。':'标准模式：保留完整工具目录。';const labels:Record<string,string>={stableCore:'稳定核心',currentState:'当前状态与结束契约',system:'系统提示',instructions:'指令记忆',memoryIndex:'自动记忆索引',recalled:'召回正文',skills:'Skill 元数据',tools:'工具目录',task:'当前任务',history:'历史事件',toolResults:'工具结果',other:'摘要与其他'};updateContextPill(value);const controlHtml=value.control?renderContextControl(value.control):'';box.innerHTML=(value.compaction?.blocked?html`<p>自动压缩已暂停：${value.compaction.reason==='no_gain'?'上次压缩没有缩小上下文':value.compaction.reason==='failed'?'上次压缩失败':'压缩进行中或上次结果未确认'}。新增有效用户/工具输入后重新评估，也可点击下方“压缩历史”明确重试；刷新和普通恢复不会重试压缩。</p>`:value.compaction?html`<p>已有新的有效输入，自动压缩可重新评估。</p>`:'')+html`<p>估算 ${value.usedTokens.toLocaleString()} / ${value.windowTokens.toLocaleString()} Token · 剩余 ${value.remainingTokens.toLocaleString()} · 整理阈值 ${value.targetTokens.toLocaleString()}</p>`+usageBar({label:'上下文占用',used:Number(value.usedTokens),max:Number(value.windowTokens),detail:`${Number(value.usedTokens).toLocaleString()} / ${Number(value.windowTokens).toLocaleString()} Token`})+controlHtml+html`<details><summary>原始预算字段</summary><dl>` + (Object.entries(value.categories).map(([key,tokens])=>html`<div><dt>${labels[key]??key}</dt><dd>${tokens} Token</dd></div>`).join('')) + html`</dl></details><details><summary>实际加载的指令文件</summary>` + (value.instructions.map((f:any)=>html`<p>${f.path} · ${f.layer} · ${f.bytes} B · ${f.truncated?'已截断':'未截断'} ${f.blocked??''}</p>`).join('')) + html`</details><details><summary>压缩历史 (${value.compressions.length})</summary>` + (value.compressions.map((c:any)=>html`<p>${c.reason==='manual'?'手动':'自动'} · ${c.estimatedBeforeTokens} → ${c.estimatedAfterTokens??'—'} Token<br>${c.preserve??''}</p>`).join('')) + html`</details>`;}catch(e){if(contextRequest!==contextGeneration||current?.id!==id||current?.task_id!==taskId)return;box.textContent=e instanceof Error?e.message:String(e);$('#assistant-usage').textContent='读取用量失败：'+box.textContent;}}
$('#assistant-context-refresh').addEventListener('click',()=>void showContext());
$('#assistant-compact').addEventListener('submit',async event=>{event.preventDefault();if(!current)return;const id=current.id,form=event.currentTarget as HTMLFormElement,button=form.querySelector('button')!;button.disabled=true;$('#assistant-budget').textContent='正在压缩，原始记录会保留…';try{const result=await api<Session>('/api/assistant/sessions/'+id+'/compact',{version:current.version,focus:new FormData(form).get('focus')});if(current?.id===id){applyCurrent(result);await showContext();}}catch(e){error(e);if(current?.id===id)await showContext();}finally{button.disabled=false;}});

$('#assistant-usage-refresh').addEventListener('click',()=>void showContext());
$('#assistant-optimization').addEventListener('submit',async event=>{event.preventDefault();if(!current)return;const id=current.id,version=current.version,form=event.currentTarget as HTMLFormElement,button=form.querySelector('button')!;button.disabled=true;$('#assistant-optimization-status').textContent='正在保存…';try{const result=await api<Session>('/api/assistant/sessions/'+id+'/optimization',{version,mode:new FormData(form).get('mode'),...(current.promptSettingsVersion!==undefined?{promptStrategy:new FormData(form).get('promptStrategy'),promptSettingsVersion:current.promptSettingsVersion}:{})});if(current?.id===id){applyCurrent(result);await showContext();}}catch(e){if(current?.id===id)$('#assistant-optimization-status').textContent=e instanceof Error?e.message:String(e);}finally{button.disabled=false;}});

$('#assistant-employees').addEventListener('click',()=>document.querySelector<HTMLButtonElement>('[data-page-target=missions]')?.click());
let workerEmployees:{id:string;name:string}[]=[];
let workerSelection:string|null=null;
document.addEventListener('apix:agent-run-selected',((event:CustomEvent<string|null>)=>{workerSelection=event.detail;for(const row of root.querySelectorAll<HTMLElement>('[data-worker-run]'))row.setAttribute('aria-pressed',String(row.dataset.workerRun===workerSelection));}) as EventListener);
let workerRuns:{id:string;task_id:string;runtime:string;status:string;started_at:string;ended_at?:string;runtime_phase?:string;pending_interactions?:number}[]=[];
document.addEventListener('apix:snapshot',((event:CustomEvent<{data:{runs:typeof workerRuns;employees:typeof workerEmployees}}>)=>{workerRuns=event.detail.data.runs??[];workerEmployees=event.detail.data.employees??[];}) as EventListener);
let workerContext='';
let workerRequest=0;
let appliedWorkerRequest=0;
type WorkerTask={id:string;employee_id:string;employee_name?:string;runtime:string;status:string;prompt:string;result?:string;queue_reason?:string;
  recovery?:{automatic:boolean;state:string;attempts:number;maxAttempts:number;reason?:string}};
async function showWorkers(s:Session,childId:string|null){
  const box=$('#assistant-workers'),context=s.id+':'+childId,request=++workerRequest;
  if(workerContext!==context){
    $('.assistant-team').classList.toggle('has-plan',!!childId);
    $('.assistant-team-note').innerHTML=childId?html`<span></span><button type="button" class="text-action" data-child-goal="${childId}">查看协作流程与验收</button>`:'主会话统筹目标，角色过程与成果在此汇合。';
    box.replaceChildren();box.dataset.signature='';
    teamUserClosed=false;setTeamOpen(false);workerContext=context;}
  if(!childId){
    collaborationSpeech=updateCollaboration(null);
    renderTranscript(s);
    box.dataset.signature='';
    box.innerHTML='<p class="assistant-team-empty">ApiX 向团队派工后，会在这里显示执行进度。</p>';
    teamSummary.textContent='尚未委派';
    return;
  }
  try{
    const path='/api/coordination/sessions/'+encodeURIComponent(childId);
    const [child,activity]=await Promise.all([
      api<{title:string;plan_id:string|null;tasks:WorkerTask[];autonomy?:{checks:{task_id:string;status:string}[]}|null}>(path),
      api<CollaborationActivity>(path+'/activity').catch(()=>null),
    ]);
    if(current?.id!==s.id||workerContext!==context||request<appliedWorkerRequest)return;
    appliedWorkerRequest=request;
    const names=new Map(workerEmployees.map(employee=>[employee.id,employee.name]));
    const workers=child.tasks.map(task=>({id:task.employee_id,name:names.get(task.employee_id)??task.employee_name??task.runtime}));
    const count=(states:string[])=>child.tasks.filter(task=>states.includes(task.status)).length;
    const summary=[['运行中',count(['running','starting'])],['排队',count(['queued'])],
      ['待验收',count(['completed'])],['已验收',count(['accepted'])],['待确认',count(['awaiting_approval','failed','blocked','unknown','needs_revision','rejected'])]]
      .filter(([,value])=>value).map(([label,value])=>value+' '+label).join(' · ');
    if(activity?.planId===child.plan_id){
      const participants=new Set(activity.events.flatMap(event=>[event.from,event.to]));
      collaborationSpeech=updateCollaboration(activity,[...workerEmployees.filter(employee=>participants.has(employee.id)),...workers],summary);
    }else collaborationSpeech=updateCollaboration(null);
    renderTranscript(current);
    const runs=workerRuns.filter(run=>child.tasks.some(task=>task.id===run.task_id));
    const checks=child.autonomy?.checks??[];
    const signature=JSON.stringify([workerEmployees,child.title,child.tasks,runs,checks]);
    const hasWorkers=child.tasks.length>0;
    // 真正有角色任务时自动展开；用户手动收起后轮询保持收起。
    if(hasWorkers){if(!teamDetails.open&&!teamUserClosed)setTeamOpen(true);}
    teamSummary.textContent=hasWorkers?child.tasks.length+' 项委派'+(summary?' · '+summary:''):'协作计划尚未生成任务';
    if(box.dataset.signature===signature)return;
    box.dataset.signature=signature;
    const accepted=count(['accepted']),total=child.tasks.length;
    $('.assistant-team-note span').innerHTML=html`${child.title||'协作计划'} · 已验收 ${accepted}/${total} <progress aria-label="协作验收进度" value="${accepted}" max="${total||1}"></progress>`;
    box.innerHTML=child.tasks.length?child.tasks.map((t,index)=>{
      const run=runs.find(r=>r.task_id===t.id),name=workers[index]!.name;
      const recovery=t.recovery?.automatic?'等待自动修复':t.recovery?.state==='dispatched'&&t.status==='running'?`自动修复中（${t.recovery.attempts}/${t.recovery.maxAttempts}）`:null;
      const status=run?.runtime_phase==='waiting_input'?'等待回答':run?.runtime_phase==='waiting_approval'?'等待批准':recovery??({running:'运行中',queued:'排队',awaiting_approval:'等待计划批准',completed:'待验收',accepted:'已验收',failed:'失败',blocked:'受阻',needs_revision:'待修复',rejected:'已拒绝',cancelled:'已取消',unknown:'状态未知'} as Record<string,string>)[t.status]??t.status;
      const check=checks.find(c=>c.task_id===t.id); // 验收记录按最新在前返回。
      const result=check?({passed:'通过',failed:'未通过',error:'错误',interrupted:'中断'} as Record<string,string>)[check.status]??check.status:null;
      const elapsed=run?Math.max(0,Math.floor(((run.ended_at?Date.parse(run.ended_at):Date.now())-Date.parse(run.started_at))/1000))+' 秒':'尚未启动';
      const reason=t.recovery?.reason??(t.status==='queued'?t.queue_reason:null);
      return html`<button type="button" class="agent-worker-row" aria-pressed="${run?.id===workerSelection}" ${run?'':'disabled'} data-worker-task="${t.id}" data-worker-run="${run?.id??''}"><strong>${t.prompt}</strong><span>${name} · ${t.runtime} · ${status} · ${run?.pending_interactions?run.pending_interactions+' 项待处理 · ':''}${elapsed}</span>`+(result?html`<small>最近验收检查 · ${result}</small>`:'')+(['failed','blocked','unknown','needs_revision'].includes(t.status)&&t.result?html`<small class="agent-worker-failure">失败原因：${String(t.result).slice(-500)}</small>`:'')+(reason?html`<small>${reason}</small>`:'')+'</button>';
    }).join(''):'<p class="assistant-team-empty">协作计划尚未生成角色任务，可从协作进度继续。</p>';
  }catch(error){if(current?.id===s.id&&workerContext===context&&request>=appliedWorkerRequest){appliedWorkerRequest=request;box.dataset.signature='';box.textContent='角色过程加载失败，可从协作进度重试。';teamSummary.textContent='角色过程加载失败';}}
}
root.addEventListener('click',event=>{const button=(event.target as Element).closest<HTMLElement>('[data-worker-run]');if(button?.dataset.workerRun)document.dispatchEvent(new CustomEvent('apix:open-agent-run',{detail:{runId:button.dataset.workerRun,taskId:button.dataset.workerTask,workspace:true}}));});
const sessionHandoff=mountSessionHandoff({
  triggerButton:$<HTMLButtonElement>('#assistant-handoff-btn'),
  badgeEl:$('#assistant-handoff-badge'),
  getContext:()=>({projectId,sessionId:threadId}),
  ensureSession:async()=>{const s=current??await newSession();return s.id;},
  onRefreshSession:async()=>{await refresh();},
  onOpenExternalConversation:(targetProjectId,conversationId)=>{
    document.dispatchEvent(new CustomEvent('apix:open-external-conversation',{detail:{projectId:targetProjectId,conversationId}}));
  },
});
mentionPicker=mountComposerMentionPicker($<HTMLTextAreaElement>('#assistant-input'),{
  api,
  getProjectId:()=>projectId||null,
  getSessionId:()=>agentSelect.value==='builtin'?threadId||null:null,
  onSelectAgent:agentId=>{void sessionHandoff.open(agentId,true);},
  referenceHint:()=>agentSelect.value!=='builtin'?'仅添加到外部草稿':threadId?'固定到当前对话':'新建对话并固定',
  async onReference(kind,target,duplicate){
    const slot=activeDraftSlot(),version=generation;
    const dirty=filesController.dirtyPaths().some(path=>kind==='file'?path===target:kind==='directory'&&path.startsWith(target+'/'));
    const warning=(dirty?'有未保存的编辑，引用使用磁盘版本。':'')+(duplicate?'草稿已有此引用，未重复插入。':'');
    const added=kind==='git_commit'?'仅添加提交 ID':'仅添加路径';
    if(slot.scope==='external'){
      toast(`${warning}外部草稿${added}，未固定：${target}`);
      return;
    }
    if(posting||(threadId&&current?.id!==threadId)){
      toast(`${warning}${added}，对话处理中，请稍后重新固定：${target}`);
      return;
    }
    setPosting(true);
    toast(`${warning}正在固定：${target}`);
    const sameDraft=()=>generation===version&&projectId===slot.projectId&&agentSelect.value==='builtin';
    try{
      const session=current??await newSession();
      if(!sameDraft()||session.id!==threadId||session.project_id!==projectId)return;
      if(!slot.sessionId){
        // 建立会话时输入框仍可编辑，迁移最新值，不回填请求发出前的旧草稿。
        saveActiveDraft();
        draftStore.clear('assistant',projectId,'',draftStore.get('assistant',projectId,session.id));
      }
      await api('/api/assistant/sessions/'+encodeURIComponent(session.id)+'/context/pins',{kind,target,pinned:true});
      if(!sameDraft()||threadId!==session.id)return;
      toast(`${warning}已固定到当前对话：${target}`);
      void showContext();
    }catch(e){
      if(sameDraft())toast(`${warning}${added}，固定失败：${e instanceof Error?e.message:String(e)}`);
    }finally{setPosting(false);}
  },
});
