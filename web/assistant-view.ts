import {html} from './html.js';
import {streamStatusLabel,type LocalSend} from './assistant-stream.js';

export type SessionTodo={content:string;status:'pending'|'in_progress'|'completed';priority:'high'|'medium'|'low'};
export function todoMarkup(items:SessionTodo[]){
  if(!items.length)return '';
  const done=items.filter(t=>t.status==='completed').length;
  const active=items.filter(t=>t.status==='in_progress');
  const focus=active.length>1?active.length+' 项进行中':active[0]?.content??(done===items.length?'全部已勾选':'待开始');
  const labels={pending:'待办',in_progress:'进行中',completed:'已完成'};
  const priorities={high:'高',medium:'中',low:'低'};
  return html`<summary><b>任务计划 ${done}/${items.length}</b><span>${focus}</span></summary><ol>`+
    items.map(t=>html`<li data-status="${t.status}"><strong>${labels[t.status]}</strong><span>${t.content}</span><small>${priorities[t.priority]}优先级</small></li>`).join('')+'</ol>';
}
import {attachmentCards} from './assistant-media.js';
import type {CollaborationSpeech} from './collaboration-scene.js';
export {escapeHtml as escapeAssistant} from './html.js';
import {hostResultSucceeded} from '../src/assistant/assistant-result.js';
function outputLink(value:unknown){if(!value||typeof value!=='object'||!('outputRef' in value))return '';return html`<button type="button" class="text-action" data-output-reference="${value.outputRef}">分段查看已保存结果</button>`;}
function logLinks(operationId:unknown){if(!operationId)return '';return html`<div class="assistant-evidence-actions">` + ((['stdout','stderr'] as const).map(channel=>(['head','tail'] as const).map(mode=>html`<button type="button" class="text-action" data-command-log="${operationId}" data-log-channel="${channel}" data-log-mode="${mode}">${channel} ${mode==='head'?'头部':'尾部'}</button>`).join('')).join('')) + html`</div>`;}
function fileCard(tool:unknown,value:Record<string,unknown>){return html`<details class="assistant-tool-detail assistant-file-result"><summary>${value.conflict?'!':'✓'} ${tool} · ${shortPath(value.path)||'本会话文件'} ${value.added!==undefined?`+${String((value.added)??'')} / −${String((value.removed)??'')}`:''}</summary><p>版本 ${value.beforeSha256??'新建'} → ${value.afterSha256??value.sha256??'见结果'}</p>` + (value.startLine!==undefined?html`<p>行 ${value.startLine}–${value.endLine} · ${value.bytesReturned??''} 字节</p>`:'') + (value.diffTruncated?'<p class="assistant-evidence-warning">差异受预算限制，未完整展示。</p>':'') + html`<pre>${publicProgress(value.diff??value.content)}</pre>` + (outputLink(value)) + html`</details>`;}
export function approvalLabel(kind:string,tool?:string){return kind==='approval'?(tool==='configure_agents'?'授权此项目并继续':tool==='configure_verification'?'批准此验收契约':'仅批准这一次'):'提交选择';}

// ISS-019.2：审批详情给用户看的操作说明。工具注册表里的 description 是写给模型的约束话术，
// 不能原样当 UI 描述，这里按工具名给出一句话的人类摘要，未知工具（含 MCP）落可读兜底。
const toolSummaries:Record<string,string>={
  read_todos:'读取本轮任务计划',
  write_todos:'更新本轮任务计划',
  search_knowledge:'检索本项目已授权的知识库',
  read_knowledge:'读取知识库条目',
  diagnose_project:'只读诊断 Node/npm 项目',
  read_file:'读取项目文件',
  search_files:'在项目内搜索代码文本',
  edit_file:'精确修改项目文件（需先读取原文件哈希）',
  get_diff:'查看本会话的文件改动',
  read_output:'读取本会话的命令日志',
  list_files:'列出项目目录',
  write_file:'写入或覆盖项目文件（需先读取原文件哈希）',
  configure_verification:'申请批准固定验收检查与可修改范围',
  run_check:'运行已获批准的检查',
  load_skill:'加载技能说明（仅作参考，不授予权限）',
  read_memory:'读取本项目记忆',
  remember:'保存项目记忆',
  inspect_agents:'查看本机运行时与委派状态',
  inspect_quota:'查询角色的运行时额度',
  configure_agents:'申请持续的项目协作授权',
  delegate_subagent:'把目标委派给本机 CLI 子代理',
  delegate:'把目标交给协作子流程',
  send_agent_message:'向正在运行的角色发送指导',
  send_bot_message:'给另一个智能体发消息',
  reply_bot_message:'回复发给当前智能体的消息',
  search_tools:'查找可用工具',
  read_context:'读取本会话保存的工具结果',
};
export function toolSummary(tool?:string){return (tool&&toolSummaries[tool])||'执行一次工具操作';}
export function toolResultSucceeded(body:Record<string,unknown>){return body.ok!==false&&hostResultSucceeded(body.result);}
// 系统错误的常见英文原文到中文解释；未命中时原样显示，不做猜测性翻译。
const errorHints:[RegExp,string][]=[
  [/ENOENT|The system cannot find the file specified/i,'系统找不到指定的文件'],
  [/EACCES|permission denied/i,'没有权限访问该文件或目录'],
  [/EPERM/i,'操作被系统拒绝'],
  [/EADDRINUSE|address already in use/i,'端口已被占用'],
  [/ETIMEDOUT|timed out/i,'操作超时'],
  [/EPIPE|broken pipe/i,'管道已断开'],
  [/ENOSPC|no space left/i,'磁盘空间不足'],
  [/not recognized as an internal or external command|command not found/i,'找不到该命令'],
];
function errorHint(value:string){for(const [pattern,zh] of errorHints)if(pattern.test(value))return zh;return '';}
// 失败的工具结果先给一行人话：命令 + 工作目录 + 中文解释，原始英文保留在括号里。
function failureNote(tool:unknown,body:Record<string,unknown>){
  const result=(body.result??{}) as Record<string,unknown>;
  const raw=publicProgress(body.error??result.error).trim();
  if(!raw)return '';
  const args=(body.args??{}) as Record<string,unknown>;
  const cwd=shortPath(args.cwd??result.cwd);
  const command=parameterSummary(args);
  const hint=errorHint(raw);
  const text=hint?hint+'（'+raw.slice(0,240)+'）':raw.slice(0,300);
  return html`<p class="assistant-evidence-warning">${tool?String(tool)+' ':'执行'}失败${command?'（命令 '+command+'）':''}${cwd?'，工作目录 '+cwd:''}：${text}</p>`;
}

function messageContent(value:unknown){
  const text=String(value??'');let output='',position=0;
  for(const match of text.matchAll(/KB:[\w-]+:[\w-]+:\d+:\d+/g)){
    const citation=match[0];
    output+=html`${text.slice(position,match.index)}<button type="button" class="text-action" data-kb-citation="${citation}">${citation}</button>`;
    position=match.index+citation.length;
  }
  return output+html`${text.slice(position)}`;
}

function inlineMarkdown(text:string){
  let output='',offset=0;
  for(const match of text.matchAll(/\*\*([^\n*]+)\*\*|`([^\n`]+)`/g)){
    output+=messageContent(text.slice(offset,match.index));
    output+=match[1]===undefined?html`<code class="inline-code">${match[2]}</code>`:html`<strong>${match[1]}</strong>`;
    offset=match.index+match[0].length;
  }
  return output+messageContent(text.slice(offset));
}

function formattedContent(value:unknown, format:unknown){
  if(format!=='markdown')return messageContent(value);
  const lines=String(value??'').split(/\r?\n/);
  const blocks:string[]=[];
  let listTag:''|'ul'|'ol'='';
  let listItems:string[]=[];
  let quoteLines:string[]=[];
  let inCode=false;
  let codeLang='';
  let codeLines:string[]=[];
  const flushList=()=>{
    if(!listTag||!listItems.length)return;
    blocks.push(`<${listTag} class="md-list">${listItems.join('')}</${listTag}>`);
    listTag='';listItems=[];
  };
  const flushQuote=()=>{
    if(!quoteLines.length)return;
    blocks.push(`<blockquote class="md-blockquote">${quoteLines.map(item=>`<p>${inlineMarkdown(item)}</p>`).join('')}</blockquote>`);
    quoteLines=[];
  };
  const flushCode=()=>{
    const label=codeLang?html`<span class="md-code-lang">${codeLang}</span>`:'<span class="md-code-lang">code</span>';
    blocks.push(`<div class="md-code-block"><div class="md-code-head">${label}<button type="button" class="md-code-copy" data-copy-code aria-label="复制代码">复制</button></div><pre class="md-code-pre"><code>${html`${codeLines.join('\n')}`}</code></pre></div>`);
    inCode=false;codeLang='';codeLines=[];
  };
  for(const line of lines){
    const trimmed=line.trim();
    const fence=/^```(\S*)\s*$/.exec(trimmed);
    if(inCode){
      if(fence&&!fence[1]){flushCode();}
      else{codeLines.push(line);}
      continue;
    }
    if(fence){
      flushList();flushQuote();
      inCode=true;codeLang=fence[1]??'';codeLines=[];
      continue;
    }
    if(!trimmed){flushList();flushQuote();continue;}
    const quote=/^>\s?(.*)$/.exec(trimmed);
    if(quote){
      flushList();
      quoteLines.push(quote[1]??'');
      continue;
    }
    flushQuote();
    const heading=/^#{1,3}\s+(.+)$/.exec(trimmed);
    if(heading){flushList();blocks.push(`<h4 class="md-heading">${inlineMarkdown(heading[1]!)}</h4>`);continue;}
    const ol=/^\d+\.\s+(.+)$/.exec(trimmed);
    if(ol){
      if(listTag!=='ol'){flushList();listTag='ol';}
      listItems.push(`<li>${inlineMarkdown(ol[1]!)}</li>`);
      continue;
    }
    const ul=/^[-*•]\s+(.+)$/.exec(trimmed);
    if(ul){
      if(listTag!=='ul'){flushList();listTag='ul';}
      listItems.push(`<li>${inlineMarkdown(ul[1]!)}</li>`);
      continue;
    }
    flushList();
    blocks.push(`<p class="md-paragraph">${inlineMarkdown(line)}</p>`);
  }
  if(inCode)flushCode();
  flushList();
  flushQuote();
  return blocks.length?blocks.join(''):messageContent(value);
}

type TimelineEvent={id:number;role:string;kind:string;created_at?:string;body:Record<string,unknown>};
// ISS-006：助手回复正文默认走 Markdown 安全渲染（历史事件没带 textFormat 也生效），
// 用户消息仍按发送时选定的格式，流式草稿保持纯文本，两者都不变。
function contentFormat(event:TimelineEvent){
  const explicit=event.body.textFormat;
  if(explicit==='markdown'||explicit==='plain')return explicit;
  return event.kind==='answer'&&event.role!=='user'?'markdown':'plain';
}
function formatClock(value:unknown){
  const time=Date.parse(String(value??''));
  return Number.isFinite(time)?new Date(time).toLocaleTimeString('zh-CN',{hour:'2-digit',minute:'2-digit'}):'';
}
function chatMessage(speaker:string,avatar:string,content:string,id?:number,time='',inline=false,extraTop=''){
  const label=time&&!inline?speaker+' · '+time:speaker;
  return html`<article class="assistant-message chat-row ${speaker==='你'?'from-user':''}" data-event-id="${id}">`+(inline?'':html`<span class="collaboration-avatar chat-avatar" aria-hidden="true">${avatar}</span>`)+html`<div class="chat-bubble"><small>${label}</small>`+extraTop+'<div class="chat-content">'+content+'</div></div></article>';
}
// 只展示公开参数。任意工具载荷、环境变量和模型推理均不直接序列化到 DOM。
const privateText=/(?:authorization|bearer\s|cookie|api[_ -]?key|token|password|passwd|secret|private key|sk-[\w-]{10,}|reasoning|chain.of.thought|<think|密码|令牌|:\/\/[^\s/]+@)/i;
export function publicProgress(value:unknown){
  return typeof value==='string'&&!privateText.test(value)?value:'';
}
function shortPath(value:unknown){
  const path=publicProgress(value).replaceAll('\\','/');
  return /^(?:[a-z]:|\/)|(?:^|\/)\.\.(?:\/|$)/i.test(path)?path.split('/').at(-1)??'':path;
}
function parameterSummary(args:Record<string,unknown>){
  const parts=[shortPath(args.path),shortPath(args.executable),publicProgress(args.query),publicProgress(args.pattern)];
  for(const key of ['startLine','endLine','limit','timeoutMs'])if(typeof args[key]==='number')parts.push(key+'='+args[key]);
  return parts.filter(Boolean).join(' · ').slice(0,240);
}
function commandPreview(result:Record<string,unknown>){
  const output=[result.output,result.stdout,result.stderr].filter(v=>typeof v==='string').join('\n').trim();
  if(!output)return '';
  const lines=output.split(/\r?\n/).filter(line=>line.trim()&&publicProgress(line));
  if(!lines.length||/PRIVATE KEY|<think|reasoning/i.test(output))return '';
  const excerpt=lines.length>4?[lines[0],'…',...lines.slice(-3)]:lines;
  return html`<pre class="assistant-command-preview">${excerpt.map(line=>line?.slice(0,160)).join('\n')}</pre>`;
}
function timelineEvent(e:TimelineEvent,inline=false,sessionId=''){
  if(e.kind==='answer'&&String(e.body.content).startsWith('交付尚未通过可信验证，需要审查。'))return '<p class="assistant-system-note">本次改动仍需核对。</p>';
  if(e.kind==='tool_started')return html`<p class="assistant-tool-start">↗ ${e.body.tool} ${parameterSummary((e.body.args??{}) as Record<string,unknown>)}</p>`+outputLink(e.body.args);
  if(e.kind==='model_retry')return html`<p class="assistant-system-note">模型临时故障 · ${e.body.delayMs} ms 后重试第 ${e.body.attempt} 次请求；尚未执行工具</p>`;
  if(e.kind==='delivery_accepted')return html`<p class="assistant-system-note">${e.body.source==='apix'?'ApiX 已按项目规则验收本次交付':'已确认本次交付'}</p>`;
  if(e.kind==='delegation_blocked')return chatMessage('ApiX','✦',html`<strong>角色流程需要你的确认</strong><p>${e.body.content}</p><p>ApiX 已暂停自动监督，避免重复运行；处理后可继续。</p>`,e.id,inline?'':formatClock(e.created_at),inline);
  // 交付核对未通过是独立提醒：正文里的模型回答照常显示，这条只说明"还要核对"，不改写、不替代回答。
  if(e.kind==='verification_notice'){const note=publicProgress(e.body.content);return note?html`<p class="assistant-evidence-warning">${note}</p>`:'';}
  const raw=e.body.content??e.body.error??e.body.question;
  const content=raw===undefined||e.role==='user'||e.kind==='answer'||e.kind==='message'?raw:publicProgress(raw);
  // 系统与模型侧的空内容/纯标点占位(如孤立的".")不渲染成消息气泡;用户原话始终保留。
  if(typeof content==='string'&&e.role!=='user'&&!content.replace(/[\p{P}\p{S}\s]/gu,''))return '';
  const channel=({wechat:'微信',telegram:'Telegram',discord:'Discord'} as Record<string,string>)[String(e.body.channel??'')];
  if(content){const ps=e.role!=='user'&&typeof e.body.publicSummary==='string'&&publicProgress(e.body.publicSummary).trim()?html`<details class="assistant-summary-fold"><summary>模型公开摘要</summary><p>${e.body.publicSummary}</p></details>`:'';return chatMessage(e.role==='user'?channel??'你':e.role==='system'?'系统':'ApiX',e.role==='user'?'你':e.role==='system'?'系':'✦',formattedContent(content,contentFormat(e)),e.id,inline?'':formatClock(e.created_at),inline,ps)+attachmentCards(sessionId,e.body.attachments);}
  if(e.kind==='command_intent')return html`<details class="assistant-tool-detail"><summary class="assistant-tool-start">命令已登记 · ${publicProgress(e.body.displayCommand)}</summary>`+logLinks(e.body.operationId)+'</details>';
  if(e.kind==='command_identity')return (e.body.identity as Record<string,unknown>)?.pid?'<p class="assistant-system-note">命令已启动</p>':'';
  if(e.kind==='command_finished'){const log=(e.body.log??{}) as Record<string,unknown>,state=e.body.unknown?'进程结束未确认':e.body.sideEffectsNeedReview?'已结束 · 副作用待核对':'已结束';return html`<details class="assistant-tool-detail assistant-command-result"><summary>${toolResultSucceeded({result:e.body})?'✓':'!'} 命令${state} · 退出码 ${e.body.exitCode??'未知'}</summary><p>原因：${e.body.reason} · ${log.complete?'日志保存时完整（保留期内可读）':'日志不完整：'+String((log.reason??'未采集')??'')}</p>` + (logLinks(e.body.operationId)) + (outputLink(e.body)) + html`</details>`;}
  if(e.kind==='command_log_expired')return html`<p class="assistant-evidence-warning">日志已过期或按总容量清理</p>`;
  if(e.kind==='file_edit_intent')return html`<p class="assistant-system-note">正在提交文件修改：${shortPath(e.body.path)}</p>`;
  if(e.kind==='file_edit_result')return fileCard('实际文件变更',(e.body.result??e.body) as Record<string,unknown>);
  if(e.kind==='delivery_summary'){return html`<details class="assistant-tool-detail"><summary>交付证据 · ${e.body.acceptanceStatus==='accepted'?'ApiX 已自动验收':'尚未正式验收'}</summary><p>本次修改和检查证据如下。</p>` + (outputLink(e.body.result??e.body)) + html`</details>`; }
  if(e.kind==='command_started')return '<p class="assistant-system-note">进程启动</p>';
  if(e.kind==='verification_evidence')return html`<details class="assistant-tool-detail"><summary>${e.body.passed===true?'✓':'!'} 可信检查 ${publicProgress(e.body.checkId)}</summary>` + (outputLink(e.body)) + html`</details>`;
  if(e.kind==='delegation_result'&&e.body.kind==='subagent'){
    const task=(e.body.tasks as Array<Record<string,unknown>>|undefined)?.[0]??{};
    const completed=['completed','accepted'].includes(String(task.status));
    return html`<details class="assistant-tool-detail"><summary>${completed?'✓':'!'} 角色执行结果 · ${task.runtime}</summary><pre>${publicProgress(task.output)||'暂无执行输出'}</pre><button type="button" class="text-action" data-child-goal="${e.body.id}">查看任务与交付</button></details>`;
  }
  if(e.kind==='tool_result'||e.kind==='delegation_result'){
    const r=(e.body.result??{}) as Record<string,unknown>;
    if(e.body.ok!==false&&['edit_file','read_file','write_file'].includes(String(e.body.tool)))return fileCard(e.body.tool,r);
    if(e.body.ok===false&&['edit_file','write_file'].includes(String(e.body.tool)))return html`<article class="assistant-evidence-warning">文件编辑未提交 / 冲突：${e.body.error}</article>`;
    if(e.body.tool==='search_files'&&e.body.ok!==false)return html`<details class="assistant-tool-detail"><summary>代码搜索 · ${Array.isArray(r.matches)?r.matches.length+' 处':'见引用'} · ${r.scanComplete===false?'扫描不完整':'扫描状态见结果'}</summary>` + (r.scanComplete===false?'<p class="assistant-evidence-warning">部分扫描，不能据此断言全项目无匹配。</p>':'') + (Array.isArray(r.matches)?r.matches.map((m:Record<string,unknown>)=>html`<p>${shortPath(m.path)}:${m.line}:${m.column}</p><pre>${publicProgress(m.snippet)}</pre>`).join(''):'') + (outputLink(r)) + html`</details>`;
    if(e.body.tool==='get_diff'&&e.body.ok!==false)return html`<details class="assistant-tool-detail assistant-file-result"><summary>本会话实际差异 · 不包含原有改动</summary>` + (Array.isArray(r.files)?r.files.map((f:Record<string,unknown>)=>html`<h4>${shortPath(f.path)}</h4><p>${f.beforeSha256??'新建'} → ${f.afterSha256}</p>` + (f.workspaceChangedSinceEdit?'<p class="assistant-evidence-warning">文件在本次编辑后又有外部变化，未归为角色修改。</p>':'') + html``).join(''):'') + (r.historyComplete===false?'<p>有更早变更，请继续读取下一页。</p>':'') + (outputLink(r)) + html`</details>`;
    return failureNote(e.body.tool,e.body) + (['run_command','verify','run_check'].includes(String(e.body.tool))?commandPreview(r):'') + html`<details class="assistant-tool-detail"><summary>${toolResultSucceeded(e.body)?'✓':'!'} ${e.body.tool??'角色验收结果'} ${e.body.reused?'· 复用已完成结果，未再次执行':''} ${e.body.tool==='read_output'?(r.complete?'· 日志片段':'· 日志不完整 / 正在采集'):''}</summary>` + (outputLink(e.body.result)) + html`</details>`;
  }
  if(e.kind==='request_answer')return html`<p class="assistant-system-note">已收到你的${'approved'in e.body?(e.body.approved?'批准':'拒绝'):'选择'}，ApiX 将继续处理。</p>`;
  const label=({stopped:'已请求停止',resumed:'已确认继续',memory_edited:'项目记忆已更新'} as Record<string,string>)[e.kind];
  return label?html`<p class="assistant-system-note">${label}</p>`:'';
}
export type LiveTurnPreview={text:string;note?:string;summary?:string;phase?:string;tool?:string;busy?:boolean};

function liveTurnMarkup(live:LiveTurnPreview){
  const status=streamStatusLabel(live.phase,live.tool);
  const showNote=live.note!==live.text?publicProgress(live.note):'';
  const parts:string[]=[];
  if(publicProgress(live.summary))parts.push(html`<div class="assistant-public-summary"><small>模型公开摘要</small><p>${live.summary}</p></div>`);
  if(showNote)parts.push(html`<p class="assistant-public-note">${showNote}</p>`);
  if(!live.summary&&!showNote&&live.busy!==false&&!live.text)parts.push(html`<p class="assistant-live-waiting">${status}…</p>`);
  const process=parts.length?html`<details class="assistant-run-records assistant-live-process" data-live-process="1"><summary>${live.busy===false?'本轮公开过程':status+(live.summary?' · 公开摘要':'')}</summary>`+parts.join('')+'</details>':'';
  const bubble=live.text?html`<div class="assistant-message chat-row assistant-live-message"><span class="collaboration-avatar chat-avatar" aria-hidden="true">✦</span><div class="chat-bubble"><small>${live.busy===false?'ApiX':'ApiX · 正在回复'}</small><div class="chat-content assistant-live-text">${messageContent(live.text)}</div></div></div>`:'';
  return process+bubble;
}

export function optimisticBubbles(items:LocalSend[]){
  return items.map(item=>{
    const failed=item.status==='failed';
    const meta=failed?html`<small class="send-fail-label">你 · 发送未成功</small>`:html`<small>你 · 正在发送</small>`;
    const actions=failed?html`<div class="assistant-send-actions"><button type="button" class="outline-button" data-retry-send="${item.clientId}">重试</button><button type="button" class="text-action" data-restore-draft="${item.clientId}">恢复草稿到输入框</button></div>`+(item.error?html`<p class="assistant-send-error" role="status">${item.error}</p>`:''):'';
    return html`<article class="assistant-message chat-row from-user assistant-local-send${failed?' is-failed':''}" data-local-send="${item.clientId}"><span class="collaboration-avatar chat-avatar" aria-hidden="true">你</span><div class="chat-bubble">`+meta+'<div class="chat-content">'+html`${item.content||'〔已添加附件〕'}`+'</div>'+actions+'</div></article>';
  }).join('');
}

export function assistantTimeline(events:TimelineEvent[],speech:CollaborationSpeech[]=[],sessionId='',state:{settled?:boolean;blocked?:boolean;live?:LiveTurnPreview|null;optimistic?:LocalSend[]}={}){
 let result='',records:TimelineEvent[]=[];
 // 一段对话的最后一轮只有在"已静止、无门禁阻断、末尾是本轮助手消息"时才升格为收口块。
 // 其余情况保持普通气泡，避免把中途汇报或反问误标成结论。
 // 用容器持有待定的一轮，避免闭包赋值被 TS 收窄成 never。
 const pendingTurn:{current:{markup:string;eligible:boolean}|null}={current:null};
 // 一轮 = 用户消息之后的所有 ApiX 事件；同一轮共享一个 ApiX 头像与时间线，失败/审批/引用不入折叠。
 let turn:string[]|null=null,turnTime='',turnStartMs=Number.NaN,turnEndMs=Number.NaN,turnTail='',turnInterrupted=false,turnHadError=false;
 const foldable=new Set(['activity','tool_started','tool_result','command_intent','command_identity','command_started','command_finished','file_edit_intent','file_edit_result']);
 function formatTurnElapsed(start:number,end:number){
   if(!Number.isFinite(start)||!Number.isFinite(end)||end<=start)return '';
   const sec=Math.round((end-start)/1000);
   if(sec<=0)return '';
   return sec>=60?`${Math.floor(sec/60)}m ${sec%60}s`:`${sec}s`;
 }
 function toolLabel(event:TimelineEvent){
   const tool=String(event.body.tool??'');
   const args=(event.body.args??{}) as Record<string,unknown>;
   const detail=shortPath(args.path??args.executable);
   return tool+(detail?`(${detail})`:'');
 }
 function flush(){
   if(!records.length)return;
   const steps=records.filter(event=>event.kind==='tool_started');
   const labels=steps.map(toolLabel);
   // 耗时只在事件自带时间戳时计算，不用当前时钟，保证同一输入渲染稳定。
   const first=steps[0]?.created_at;
   const last=records.filter(event=>event.kind==='tool_result').at(-1);
   const finished=last&&last.id>= (steps.at(-1)?.id??Infinity)?last.created_at:undefined;
   const ms=first&&finished?Date.parse(finished)-Date.parse(first):Number.NaN;
   const elapsed=Number.isFinite(ms)&&ms>=0?`用时 ${ms>=1000?(ms/1000).toFixed(1)+' 秒':ms+' 毫秒'}`:'';
   const parts=[steps.length?`${steps.length} 次工具调用`:`${records.length} 项`,labels.length?labels.slice(0,3).join('、')+(labels.length>3?` 等 ${labels.length} 项`:''):'',elapsed].filter(Boolean);
   const details=records.map(event=>event.kind==='activity'?html`<p class="assistant-system-note">${publicProgress(event.body.content)}</p>`:timelineEvent(event,true,sessionId)).join('');
   const markup=details?html`<details class="assistant-run-records" data-execution-record="${records[0]!.id}"><summary>执行记录 · ${parts.join(' · ')}</summary>`+details+'</details>':'';
   records=[];
   if(markup)append(markup);
 }
 function commitPending(){const value=pendingTurn.current;if(value){result+=value.markup;pendingTurn.current=null;}}
 function append(markup:string){if(turn){turn.push(markup);turnTail='record';}else{commitPending();result+=markup;}}
 function beginTurn(event:TimelineEvent){
   const ts=Date.parse(String(event.created_at??''));
   if(!turn){turn=[];turnTime=formatClock(event.created_at);turnStartMs=ts;turnEndMs=ts;}
   else if(Number.isFinite(ts)){
     if(turnHadError&&event.kind!=='error'&&event.kind!=='stopped'){turnStartMs=ts;turnHadError=false;}
     turnEndMs=ts;if(!turnTime)turnTime=formatClock(event.created_at);
   }
   if(event.kind==='error'||event.kind==='stopped')turnHadError=true;
 }
 function closeTurn(){
   flush();
   if(turn?.length){
     commitPending();
     const elapsed=formatTurnElapsed(turnStartMs,turnEndMs);
     const foot=html`<footer class="assistant-turn-foot"><span class="turn-meta-spark" aria-hidden="true">✦</span>`+(elapsed?html`<span class="turn-meta-elapsed">耗时 ${elapsed}</span>`:'')+html`<button type="button" class="turn-action-btn" data-copy-turn aria-label="复制本轮回复" title="复制本轮回复">复制</button>`+(turnTime?html`<span class="turn-meta-time">${turnTime}</span>`:'')+html`</footer>`;
     pendingTurn.current={markup:html`<article class="assistant-turn"><header class="assistant-turn-head"><span class="collaboration-avatar chat-avatar" aria-hidden="true">✦</span><small>ApiX${turnTime?' · '+turnTime:''}</small></header>`+turn.join('')+foot+'</article>',eligible:turnTail==='message'&&!turnInterrupted};
   }
   turn=null;turnTime='';turnStartMs=Number.NaN;turnEndMs=Number.NaN;turnTail='';turnInterrupted=false;turnHadError=false;
 }
 // 只有本轮末尾是助手消息、没有失败工具或待答问题，且会话已静止时，才把它标成收口块。
 // 措辞固定为"本轮收口"，不写"已完成"——前端无法证明任务真的完成。
 function conclusionTurn(markup:string){
   // 只改本轮最后一条消息的元信息行，不动左侧头像栏：那里只有 37px 宽，放不下四个字。
   const at=markup.lastIndexOf('<small>ApiX'),head='<small>ApiX';
   const labelled=at<0?markup:markup.slice(0,at)+'<small class="assistant-conclusion-label">本轮收口 · ApiX'+markup.slice(at+head.length);
   return labelled.replace('class="assistant-turn"','class="assistant-turn assistant-turn-conclusion"');
 }
 const visible=new Set([...foldable,'message','answer','request','request_answer','model_retry','delegation_blocked','delegation_result','delivery_accepted','delivery_summary','verification_evidence','verification_notice','command_log_expired','error','stopped','resumed','memory_edited','restart_interrupted','process_unknown','tool_loop_stopped','delivery_changes_requested','intent_confirmed']);
 let next=0;
 for(const event of events){
   while(speech[next]&&event.created_at&&speech[next]!.time<event.created_at){flush();append(speech[next++]!.markup);}
   if(!visible.has(event.kind))continue;
   if(event.kind==='delivery_summary'&&(event.body.verification as Record<string,unknown>)?.verificationStatus==='not_required')continue;
   if(event.kind==='activity'&&!publicProgress(event.body.content))continue;
   const failedTool=event.kind==='tool_result'&&!toolResultSucceeded(event.body);
   // 失败工具、待回答的问题和需要确认的委派都算阻断：这一轮不能当作正常收口。
   if(failedTool||event.kind==='request'||event.kind==='request_answer'||event.kind==='delegation_blocked'||Boolean(event.body.question))turnInterrupted=true;
   if(!failedTool&&foldable.has(event.kind)){beginTurn(event);records.push(event);continue;}
   if(event.kind==='model_retry'||failedTool||event.body.content||event.body.error||event.body.question){
     const markup=timelineEvent(event,event.role!=='user',sessionId);
     flush();
     if(!markup)continue;
     if(event.role==='user'){closeTurn();commitPending();result+=markup;}
     else{
       beginTurn(event);
       turn!.push(markup);
       turnTail=event.kind==='model_retry'?'note':'message';
     }
   }else {beginTurn(event);records.push(event);}
 }
 flush();
 const confirmed=new Set(events.filter(e=>e.kind==='message'&&e.role==='user').map(e=>e.body.requestId));
 const optimistic=(state.optimistic??[]).filter(item=>!item.requestId||!confirmed.has(item.requestId));
 const sending=optimistic.some(item=>item.status==='sending');
 const liveMarkup=state.live?liveTurnMarkup(state.live):'';
 // 预览只归属尚未关闭的当前轮，不能回找上一轮的页脚。
 if(sending){
   closeTurn();commitPending();result+=optimisticBubbles(optimistic);
 }
 if(liveMarkup){
   if(turn)append(liveMarkup);
   else result+='<article class="assistant-turn assistant-turn-live"><header class="assistant-turn-head"><span class="collaboration-avatar chat-avatar" aria-hidden="true">✦</span><small>ApiX · 正在处理</small></header>'+liveMarkup+'</article>';
 }
 closeTurn();
 const tail=speech.slice(next).map(item=>item.markup).join('');
 const last=pendingTurn.current;
 if(last){
   // 尾部还有协作发言时，本轮不算收口。
   result+=last.eligible&&state.settled===true&&state.blocked!==true&&!tail?conclusionTurn(last.markup):last.markup;
   pendingTurn.current=null;
 }
 return result+tail+(sending?'':optimisticBubbles(optimistic));
}
