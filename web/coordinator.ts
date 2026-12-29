import {launchFetch} from './launch-controls.js';
import { dispatchPanel, type DispatchOption } from './dispatch-recommendations.js';
import {taskStatusLabel, isTaskNeedsMine, buildSupersededSet} from './task-recovery-model.js';
import {html} from './html.js';
import {executorControls, type Executor} from './executor-policy.js';
import {confirmAction} from './ui.js';
import {systemMessage} from './display-terms.js';
import {createWorkflowGraph} from './workflow-graph.js';
import {conversationModelPicker} from './conversation-model.js';
import { readConversation } from './conversation-stream.js';
import {readinessView,type Readiness} from './readiness.js';
import { saveBrief } from './requirements-form.js';
import { instructionState, recoveryForm } from './execution-view.js';
import { schedulingView } from './scheduling-view.js';
import { permissionLabels, permissionShortLabels } from './permission-labels.js';
import {autonomyView,type AutonomyState} from './autonomy-view.js';
import type {AutonomyPolicy} from '../src/coordination/architecture.js';
import type { TaskProfile } from '../src/coordination/scheduling.js';
import {applicationModelSettings,trackSettingsSave} from './application-settings.js';
import {interactionForm,type RuntimeInteraction} from './runtime-interaction-form.js';
import {readGateCount, subscribeGateCount} from './decision-gate-store.js';
type Mode = 'full_access' | 'ask_approval' | 'read_only';
type InteractionMode = 'structured' | 'conversational';
type Policy = { mode: Mode; version: number };
type Step = { prompt: string; employeeId: string; dependsOn: number[]; moduleId?:string;scheduling?:TaskProfile };
interface Session {
  workerQuestions?:RuntimeInteraction[];
  reviewTaskId?:string;
  discussionIssue?:'model_blocked'|null;
  autonomy?:AutonomyState|null;autonomyPolicy?:AutonomyPolicy;autonomyRecoveryFingerprint?:string|null;
  workflow?:{enabled:boolean;version:number;employeeIds:string[]};
  id: string; title: string; project_id: string; revision: number; status: string; derivedStatus: string; plan_id: string | null; planVersion?: string; interaction_mode: InteractionMode; busy?: boolean;
  requirements: Record<string,string>; assessment: {score:number;ready:boolean;conflicts:string[]}; policy: Policy; workerPolicies: Record<string,Policy>;
  tasks: {id:string;prompt:string;employee_id:string;status:string;result?:string;queue_reason?:string}[]; dependencies: {task_id:string;depends_on_id:string}[];
  turns: {role:string;kind:string;content:string}[]; agent: {mode:string;error?:string};
  managerTools?:{toolName:string;phase:'start'|'end';isError?:boolean}[];
  instructions?: {id:string;taskId:string;runId:string;status:string;nativeDelivery?:string;payload:{content?:string;kind?:string};mailbox_seen_at?:string}[];
  capabilities?: {id:string;mailbox?:boolean}[];
  handoffs?: {task_id:string;status:string;input_commit:string;report:{files:string[];sources:{taskId:string;commit:string}[];error?:string}}[];
  scheduling?:Parameters<ReturnType<typeof schedulingView>['render']>[1];
  schedulingTasks?:{dispatch?:DispatchOption[];taskId:string;profile:TaskProfile;decision:{reviewMode?:string;candidates:{name:string;eligible:boolean;reasons:string[];warnings:string[];waiting:string|null;forecastMinor?:number|null;forecastCurrency?:string|null;forecastSource?:string;estimateMinor:number|null;currency:string|null;minutes:number|null;history:{samples:number;accepted:number}}[]}}[];
  planningMeetings?:{id:string;plan_id:string;round:number;status:string;body:{minutes:string;disagreements:string[];proposals:{employeeId:string;status:string;claims:unknown[];decline?:string;error?:string}[]}}[];
}
interface Delivery {nativeRecovery?:boolean;taskId:string;status:string;workspacePath?:string;inputCommit?:string;deliveryCommit?:string;error?:string;inspection?:{fingerprint:string|null;files:string[];conflicts:string[];preview:string;previewTruncated?:boolean};handoff?:{status:string;report:{error?:string}};latestRun?:{id:string;status:string;pid:number|null};processMayExist:boolean|null;managedActive:boolean;recoveryFingerprint:string|null;sourceHead?:string|null}
interface ExecutionPolicy {projectLimit:number;employeeLimit:number;paused:boolean;version:number;runtimePauses:{runtime:string;reason:string}[]}
interface Snapshot { projects:{id:string;name:string}[]; employees:{id:string;name:string;runtime:string}[]; artifacts:{id:string;run_id:string;content:string}[]; runs:{id:string;task_id:string;status:string;runtime_phase?:string;pending_interactions?:number}[] }
const root = document.querySelector<HTMLElement>('#page-coordinator')!;
const $ = <T extends HTMLElement = HTMLElement>(selector: string) => (root.querySelector<T>(selector) ?? document.querySelector<T>(selector))!;
let snapshot: Snapshot = {projects:[],employees:[],artifacts:[],runs:[]};
let projectId = ''; let sessionId = ''; let current: Session | null = null; let loading = false; let reloading = false; let editingBrief = false; let planKey = ''; let draft: Step[] = []; let reloadVersion = 0;
let streaming = false; let isComposing = false;
type Workflow={executors:Executor[];enabled:boolean;version:number;employeeIds:string[];manager:Policy;employees:{id:string;name:string;runtime:string;version:number}[]};
let workflow:Workflow|null=null;
let autonomyPolicy:AutonomyPolicy|null=null;
const messageDrafts = new Map<string,string>();
const failedReplies = new Map<string,{text:string;error:string}>();
const unsynced = new Set<string>();
const deliveryFingerprints = new Map<string,string>();
let executionPolicy:ExecutionPolicy|null=null;
let inspectedDelivery:Delivery|null=null;
let deliveryRequest=0;
const fields = [['goal','目标'],['scope','范围与边界'],['constraints','约束'],['deliverable','交付物'],['acceptance','验收标准']];
const statuses: Record<string,string> = {clarifying:'澄清中',ready:'待确认需求',plan_review:'待审查计划',running:'执行中',awaiting_acceptance:'待验收',completed:'已验收',attention:'等待你确认',cancelled:'已取消',awaiting_approval:'待批准',queued:'排队中',failed:'失败',blocked:'已阻塞',accepted:'已验收',stopping:'正在停止',unknown:'状态未知',needs_revision:'需要修改'};
async function api<T>(path: string, body?: unknown): Promise<T> {
  const r = await launchFetch(path,body === undefined ? undefined : {method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});
  const data = await r.json(); if (!r.ok) throw new Error(systemMessage(data.error ?? `HTTP ${r.status}`)); return data as T;
}
function notice(message: string, error = false) { for(const target of [$('#coord-notice'),$('#settings-notice')]){target.textContent=message;target.classList.toggle('error',error);} }
async function action(work:()=>Promise<void>,success='已保存') {
  if (loading) return; loading=true; root.classList.add('is-busy'); updateStreamingControls();
  const originProject=projectId; const originSession=sessionId;
  const originFocus=document.activeElement;
  notice('ApiX 正在处理…');
  try { await work(); if(document.activeElement===originFocus && originFocus instanceof HTMLButtonElement)originFocus.blur();if(projectId===originProject && sessionId===originSession)notice(success); await reload(); return true; }
  catch(e) { if(projectId===originProject && sessionId===originSession)notice(e instanceof Error ? e.message : String(e),true); }
  finally { loading=false; root.classList.remove('is-busy'); if(projectId!==originProject || sessionId!==originSession)notice('');updateStreamingControls(); }
}
// ISS-011：权限档位文案与主对话下拉、工作流编排共用 permission-labels 的同一套中文。
function modeOptions(mode: Mode) { return (['ask_approval','full_access','read_only'] as Mode[]).map((v)=>html`<option value="${v}" ${v===mode?'selected':''}>${permissionLabels[v]}</option>`).join(''); }
function interactionOptions(mode: InteractionMode) { return [['conversational','对话模式'],['structured','约束模式']].map(([v,l])=>html`<option value="${v}" ${v===mode?'selected':''}>${l}</option>`).join(''); }
function updateStreamingControls() {
  const disabled=streaming || loading || !current || current.id!==sessionId || !!current.busy || unsynced.has(sessionId);
  $<HTMLTextAreaElement>('#coord-message textarea').disabled=disabled;
  $<HTMLButtonElement>('#coord-message button').disabled=disabled;
}
function selectSession(id:string) {
  const input=$<HTMLTextAreaElement>('#coord-message textarea');
  if(sessionId)messageDrafts.set(sessionId,input.value);
  workflowGraph.reset();sessionId=id;current=null;reloadVersion++;editingBrief=false;planKey='';
  if(id)document.dispatchEvent(new CustomEvent('apix:thread-selected',{detail:{id,kind:'coordination'}}));
  if(id)localStorage.setItem('apix.chat.'+projectId,id);
  input.value=messageDrafts.get(id) ?? '';
  $('#coord-turns').querySelectorAll('.coord-turn:not(#coord-stream)').forEach(node=>node.remove());
  $('#coord-turns').dataset.session='';$('#coord-turns').dataset.rendered='';
  $('#coord-body').hidden=true;updateStreamingControls();
  root.querySelector('#coord-delivery-panel')?.remove();
  inspectedDelivery=null;
  $('#coord-history-output').textContent='';
  $<HTMLButtonElement>('#coord-history-earlier').hidden=true;
  const tools=root.querySelector<HTMLElement>('#desktop-tools');if(tools){tools.textContent='本次对话尚无工具调用。';delete tools.dataset.key;}
}
async function streamMessage(id:string,body:unknown,userContent:string) {
  if(streaming || current?.busy || unsynced.has(id))throw new Error('正在生成或同步回复，请稍后再试');
  const originProject=projectId;
  const ownsView=()=>sessionId===id && projectId===originProject;
  streaming=true;failedReplies.delete(id);updateStreamingControls();
  const history=$('#coord-turns');
  const nearBottom=()=>history.scrollHeight-history.scrollTop-history.clientHeight<100;
  history.querySelectorAll('[data-failed-reply]').forEach(node=>node.remove());
  const userTurn=document.createElement('article');userTurn.className='coord-turn from-user';userTurn.dataset.tempId='user';
  userTurn.innerHTML=html`<strong>你</strong><p>${userContent}</p>`;
  const apixTurn=document.createElement('article');apixTurn.className='coord-turn coord-stream';apixTurn.dataset.tempId='apix';
  apixTurn.innerHTML='<strong>ApiX</strong><p class="stream-tool" role="status"></p><p class="stream-text">正在思考…</p>';
  const follow=nearBottom();$('#coord-stream').before(userTurn,apixTurn);if(follow)history.scrollTop=history.scrollHeight;
  const streamText=apixTurn.querySelector<HTMLElement>('.stream-text')!;
  let partial='';let finalSession:Session|null=null;
  try {
    const response=await fetch('/api/coordination/sessions/'+encodeURIComponent(id)+'/messages/stream',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});
    await readConversation<Session>(response,id,{
      delta(text){partial+=text;if(ownsView()){const follow=nearBottom();streamText.textContent=partial;if(follow)history.scrollTop=history.scrollHeight;}},
      tool(event){if(ownsView())apixTurn.querySelector('.stream-tool')!.textContent=`${event.phase==='start'?'正在使用':event.isError?'工具失败':'工具完成'} · ${event.toolName}`;},
      complete(session){finalSession=session;},
    });
    userTurn.remove();apixTurn.remove();
    messageDrafts.delete(id);
    if(ownsView()){
      $<HTMLTextAreaElement>('#coord-message textarea').value='';
      if(finalSession){render(finalSession);if((finalSession as Session).reviewTaskId)await inspectDelivery((finalSession as Session).reviewTaskId!);}
    }
  } catch(error) {
    const detail=error instanceof Error?error.message:String(error);
    failedReplies.set(id,{text:partial,error:detail});unsynced.add(id);
    userTurn.remove();apixTurn.remove();
    try {
      const session=await api<Session>('/api/coordination/sessions/'+encodeURIComponent(id));
      unsynced.delete(id);if(ownsView())render(session);
    } catch { if(ownsView()){renderFailedReply(id);notice('同步目标失败，请等待恢复或刷新；请勿重复发送',true);} }
    throw error;
  } finally {
    streaming=false;updateStreamingControls();
    if(ownsView() && current)render(current);
  }
}
function renderFailedReply(id:string) {
  const history=$('#coord-turns');history.querySelectorAll('[data-failed-reply]').forEach(node=>node.remove());
  const failed=failedReplies.get(id);if(!failed)return;
  const article=document.createElement('article');article.className='coord-turn coord-turn-error';article.dataset.failedReply=id;
  article.innerHTML=html`<strong>ApiX</strong><p>${failed.text || '尚未收到回复'}</p><div class="stream-error-note">${'[生成中断] '+failed.error}</div>`;
  $('#coord-stream').before(article);
}
root.innerHTML = html`<div class="coord-header"><div><div class="eyebrow">APIX · MANAGER AGENT</div><h1>协作进度</h1><p>查看已有流程的角色执行、计划与验收；新任务在“主对话”中提出。</p></div><select id="coord-project" aria-label="当前项目"></select></div>
<div class="team-hub-overview" data-team-overview></div>
<div id="coord-notice" role="status" aria-live="polite"></div>
<div class="coord-layout"><aside class="coord-rail"><div id="coord-sessions"></div>
</aside>
<section id="coord-empty" class="surface-card coord-empty"><h2>从一个目标开始</h2><p>先选择项目，再告诉 ApiX 你想完成什么。需求、计划、角色记录和交付物都会保存在这里。</p><button class="outline-button" data-page-target="projects">管理项目</button></section>
<section id="coord-body" hidden><div class="coord-title coord-goal-head"><h2 id="coord-title"></h2><div class="coord-head-controls"><span id="coord-status" class="coord-pill"></span><button id="coord-hand-to-apix" type="button" class="outline-button" hidden>交给 ApiX 处理</button><label class="coord-mode">交互方式<select id="coord-interaction-mode">` + (interactionOptions('conversational')) + html`</select></label></div></div>
<div class="coord-columns"><section id="coord-conversation" class="surface-card"><div class="coord-title"><h3 id="coord-chat-title">任务对话</h3></div><div id="coord-backend" class="coord-muted"></div><div id="coord-turns" class="coord-turns" aria-live="polite"><article id="coord-stream" class="coord-turn coord-stream" hidden><strong>ApiX</strong><p id="coord-stream-text"></p></article></div><button id="coord-scroll-bottom" aria-label="回到底部" title="回到底部">↓</button><div id="coord-conversation-model"></div><form id="coord-message" class="coord-composer"><label><span id="coord-message-label">给 ApiX 发消息</span><textarea name="content" rows="3" required maxlength="10000" placeholder="补充所选流程的要求或处理意见…" aria-label="补充当前协作流程"></textarea></label><button class="primary-button" type="submit">发送给 ApiX</button></form></section>
<section id="coord-requirements" class="surface-card"><div class="coord-title"><h3>需求摘要</h3><span id="coord-score" class="coord-pill"></span></div><div id="coord-conflicts"></div><form id="coord-brief">` + (fields.map(([key,label])=>html`<label>${label}<textarea name="${key}" maxlength="4000" rows="2"></textarea></label>`).join('')) + html`<button class="outline-button" type="submit">保存修改</button></form><button id="coord-confirm" class="primary-button">确认需求，让 ApiX 安排任务</button><p class="coord-muted">完整度达到 100% 且无待处理冲突后可确认。完整访问模式下，可用角色也须获得完整访问授权，ApiX 才会自动派发。</p></section></div>
<section class="surface-card coord-section"><h3>权限由你决定</h3><p class="coord-muted">ApiX 与角色分别授权。${permissionShortLabels.ask_approval}会等待你审查计划；${permissionShortLabels.read_only}不会启动角色。更改权限将使已有执行授权失效。</p><div id="coord-permissions"></div></section>
<section class="surface-card coord-section"><div class="coord-title"><h3>任务安排</h3><button id="coord-add-step" class="text-action">新增步骤</button></div><div id="coord-plan"></div><div class="coord-actions"><button id="coord-save-plan" class="outline-button">保存计划修改</button><button id="coord-dispatch" class="primary-button">批准此计划并执行</button></div><div id="coord-tasks"></div></section>
<section id="coord-guidance-section" class="surface-card coord-section"><h3>指导正在执行的角色</h3><p class="coord-muted">ApiX 会依据角色的进度报告继续指导。你也可以补充当前任务范围内的说明；角色需在运行中读取 mailbox 才能收到。</p><form id="coord-instruction"><label>角色任务<select name="taskId"></select></label><label>补充说明<textarea name="content" required maxlength="2000" placeholder="例如：请优先核对已确认的验收标准。"></textarea></label><button class="outline-button">发送给角色</button></form></section>
<section class="surface-card coord-section"><h3>中途调整</h3><form id="coord-revise"><label>需要怎样调整<textarea name="reason" required placeholder="说明新的要求，ApiX 会取消未启动任务并请求停止运行中的任务。"></textarea></label><button class="outline-button">请求调整需求</button></form></section>
<section class="surface-card coord-section"><h3>角色交付与验收</h3><div id="coord-artifacts"></div></section>
<details class="surface-card coord-section"><summary>独立记忆与历史追溯</summary><form id="coord-history"><label>事件序号<input name="at" type="number" min="0" placeholder="留空查看当前"></label><button class="outline-button">重建该时刻状态</button></form><form id="coord-search"><label>检索项目记录<input name="q" required placeholder="需求、决策、执行记录中的关键词"></label><button class="outline-button">检索</button></form><pre id="coord-history-output"></pre></details></section></div>`;
const executionSection=document.createElement('section');executionSection.className='surface-card coord-section';executionSection.id='coord-execution';
$('#coord-tasks').parentElement!.before(executionSection);
function renderExecutionPolicy() {
  const p=executionPolicy;if(!p || executionSection.dataset.renderedProject===projectId&&(executionSection.contains(document.activeElement) || executionSection.closest('[data-settings-panel][data-unsaved="true"]')))return;
  executionSection.dataset.renderedProject=projectId;
  executionSection.innerHTML=html`<h3>执行限额与暂停</h3><p>暂停或降低并发只影响新启动的任务。状态未知的任务占用名额，请检查后恢复。</p><form id="coord-execution-form" data-settings-managed><div class="settings-field-grid"><label>项目并发<input name="projectLimit" type="number" min="1" max="8" required value="${p.projectLimit}"></label><label>每位角色在本项目的并发<input name="employeeLimit" type="number" min="1" max="4" required value="${p.employeeLimit}"></label></div><label class="settings-toggle"><input name="paused" type="checkbox" role="switch" ${p.paused?'checked':''}>暂停本项目的新任务</label><button class="outline-button">保存执行设置</button></form>` + (p.runtimePauses.map(r=>html`<p>${r.runtime} · ${r.reason} <button class="outline-button" data-resume-runtime="${r.runtime}">已检查额度，恢复新启动</button></p>`).join(''));
}
executionSection.addEventListener('submit',event=>{event.preventDefault();const form=event.target as HTMLFormElement;trackSettingsSave(form,action(async()=>{const project=projectId;const values=new FormData(form);await api(`/api/projects/${project}/execution`,{version:executionPolicy!.version,projectLimit:Number(values.get('projectLimit')),employeeLimit:Number(values.get('employeeLimit')),paused:values.has('paused')});document.dispatchEvent(new CustomEvent('apix:settings-saved',{detail:{section:'execution',form}}));}));});
executionSection.addEventListener('click',event=>{const button=(event.target as Element).closest<HTMLElement>('[data-resume-runtime]');if(button)void action(async()=>{await api(`/api/projects/${projectId}/execution/runtime`,{version:executionPolicy!.version,runtime:button.dataset.resumeRuntime,paused:false});});});
const schedulingSection=document.createElement('section');schedulingSection.className='surface-card coord-section';executionSection.after(schedulingSection);
const schedulingUI=schedulingView(schedulingSection,(path,body,form)=>trackSettingsSave(form,action(async()=>{const originalProject=projectId;const originalSession=sessionId;const focus=document.activeElement;await api(path,body);if(originalProject===projectId && originalSession===sessionId && document.activeElement===focus)(focus as HTMLElement)?.blur();if(form)document.dispatchEvent(new CustomEvent('apix:settings-saved',{detail:{section:'scheduling',form}}));})));
const autonomySection=document.createElement('section');autonomySection.className='surface-card coord-section';autonomySection.id='coord-autonomy';autonomySection.innerHTML='<h3>自主交付</h3>';executionSection.after(autonomySection);
const autonomyUI=autonomyView(autonomySection,(path,body,form)=>trackSettingsSave(form,action(async()=>{await api(path,body);if(form)document.dispatchEvent(new CustomEvent('apix:settings-saved',{detail:{section:'execution',form}}));})));
const meetingSection=document.createElement('section');meetingSection.className='surface-card coord-section';schedulingSection.after(meetingSection);
// Keep existing workflow controls while making progress the primary content.
const layout=$('.coord-layout');const body=$('#coord-body');const empty=$('#coord-empty');const rail=$('.coord-rail');
const inspector=document.createElement('aside');inspector.className='desktop-inspector';inspector.id='desktop-inspector';
const main=document.createElement('div');main.className='desktop-main';main.append(empty,body);
const chats=$('#coord-sessions');const processList=document.createElement('details');processList.className='coord-process-list surface-card';processList.setAttribute('aria-label','项目协作流程');processList.innerHTML='<summary>切换协作流程</summary><p>查看 ApiX 委派的流程及已有任务。新需求统一在“主对话”中提出。</p>';processList.append(chats);layout.before(processList);
chats.addEventListener('click',event=>{const button=(event.target as Element).closest<HTMLButtonElement>('button[data-session]');if(button && chats.contains(button) && button.dataset.session!==sessionId){selectSession(button.dataset.session!);void reload().catch(e=>notice(String(e),true));}});
inspector.innerHTML='<div class="desktop-inspector-head"><strong>工作详情</strong><button class="outline-button" id="desktop-close-details" aria-label="关闭工作详情">关闭</button></div><section id="desktop-workflow" class="surface-card"></section><details class="desktop-detail"><summary>ApiX 工具活动</summary><div id="desktop-tools"></div></details>';
for(const section of [...body.children])if(section.classList.contains('coord-section') || section.id==='coord-execution'){
  if(section.querySelector('#coord-tasks')){
    section.querySelector('h3')!.textContent='协作流程';
    const plan=document.createElement('details');plan.className='desktop-plan';plan.innerHTML='<summary>任务安排与审查</summary>';
    plan.append(section.querySelector('#coord-plan')!,section.querySelector('.coord-actions')!,section.querySelector('#coord-add-step')!);
    section.querySelector('#coord-tasks')!.after(plan);section.querySelector('h3')!.parentElement!.remove();body.querySelector('.coord-goal-head')!.after(section);continue;
  }
  const details=document.createElement('details');details.className='desktop-detail';const summary=document.createElement('summary');summary.textContent=section.querySelector('h3')?.textContent??'工作记录';details.append(summary,section);inspector.append(details);
}
const requirements=body.querySelector<HTMLElement>('#coord-requirements')!;const briefDetails=document.createElement('details');briefDetails.className='desktop-detail';briefDetails.innerHTML='<summary>需求与验收</summary>';briefDetails.append(requirements);inspector.append(briefDetails);
const interactionDetails=document.createElement('details');interactionDetails.className='desktop-detail';interactionDetails.innerHTML='<summary>对话方式</summary>';interactionDetails.append(body.querySelector('.coord-mode')!);inspector.append(interactionDetails);
layout.replaceChildren(main,inspector);
// Settings have their own route; the advanced conversation retains only task details.
const settings=document.querySelector<HTMLElement>('#application-settings')!;
applicationModelSettings(settings,()=>projectId,{workflow:$('#desktop-workflow'),execution:executionSection,scheduling:schedulingSection,autonomy:autonomySection});
rail.hidden=true;root.append(rail);
layout.classList.add('inspector-closed');
$('.coord-header').insertAdjacentHTML('beforeend','<button type="button" class="outline-button" data-page-target="flow-builder" title="编排团队任务并设置审批节点">工作流编排与审批</button><button id="desktop-back-assistant" class="outline-button">返回主对话</button><button id="desktop-project-settings" class="outline-button">项目设置</button>');
$('.coord-header h1').textContent='协作进度';
$('#desktop-back-assistant').addEventListener('click',()=>document.querySelector<HTMLButtonElement>('[data-page-target="assistant"]')?.click());
$('#coord-hand-to-apix').addEventListener('click',()=>document.querySelector<HTMLButtonElement>('.nav-item[data-page-target="assistant"]')?.click());
$('.coord-header').insertAdjacentHTML('afterend','<p id="desktop-model-state" role="status" hidden></p>');
$('.coord-header').insertAdjacentHTML('afterend','<section id="desktop-readiness" aria-label="首次使用与配置检查"></section>');
let setupUpdated=0;let setupRequest=0;
async function refreshReadiness(force=false){
  if(!force && Date.now()-setupUpdated<15000)return;
  setupUpdated=Date.now();const version=++setupRequest;const selected=projectId;
  try{const result=await api<Readiness>('/api/readiness?passive=1&projectId='+encodeURIComponent(selected));if(version===setupRequest && selected===projectId && !$('#desktop-readiness').contains(document.activeElement)){
      const expanded=$<HTMLDetailsElement>('#desktop-readiness details')?.open??false;
      $('#desktop-readiness').innerHTML=readinessView(result);$<HTMLDetailsElement>('#desktop-readiness details').open=expanded;
    }}
  catch{if(version===setupRequest)$('#desktop-readiness').textContent='配置检查暂不可用，请确认本地服务状态。';}
}
$('#desktop-readiness').addEventListener('click',event=>{
  const el=(event.target as Element).closest<HTMLElement>('[data-setup-action],[data-setup-refresh]');if(!el)return;
  if(el.hasAttribute('data-setup-refresh')){void refreshReadiness(true);return;}
  const target=el.dataset.setupAction;
  if(target==='model'){toggleInspector(true);document.dispatchEvent(new Event('apix:manager-settings'));}
  else if(target==='budget' || target==='permissions'){document.querySelector<HTMLButtonElement>('[data-page-target="settings"]')?.click();document.dispatchEvent(new CustomEvent('apix:settings-section',{detail:target==='budget'?'scheduling':'execution'}));}
  else document.querySelector<HTMLButtonElement>(`[data-page-target="${target}"]`)?.click();
});
function toggleInspector(open:boolean){layout.classList.toggle('inspector-closed',!open);$('#desktop-details').setAttribute('aria-expanded',String(open));}
$('#desktop-project-settings').addEventListener('click',()=>document.querySelector<HTMLButtonElement>('[data-page-target="settings"]')?.click());
$('#desktop-close-details').addEventListener('click',()=>toggleInspector(false));document.addEventListener('keydown',event=>{if(root.classList.contains('active-page') && event.key==='Escape' && !layout.classList.contains('inspector-closed') && !document.querySelector('dialog[open]')){toggleInspector(false);$('#desktop-details').focus();}});
for(const details of inspector.querySelectorAll<HTMLDetailsElement>('.desktop-detail')){const section=details.querySelector('section');if(section===executionSection)details.querySelector('summary')!.textContent='执行与暂停';if(section===schedulingSection)details.querySelector('summary')!.textContent='能力与预算';if(section===meetingSection)details.querySelector('summary')!.textContent='规划会议';}
empty.innerHTML='<div class="coord-progress-empty"><h2>暂无协作流程</h2><p>在“主对话”中描述目标，ApiX 需要多角色协作时会建立流程。这里用于查看执行、处理计划与验收。</p><button type="button" class="primary-button" data-page-target="assistant">前往主对话</button></div>';
/** 空态与计数文案必须与同页「待你拍板」的独立审批决策自洽（ISS-019.3）。 */
function renderEmptyState(){
  const gates=projectId?(readGateCount(projectId)??0):0;
  const note=gates>0
    ?`当前没有协作流程会话，但上方仍有 ${gates} 项独立审批决策待你拍板（如工作流审批门）。协作流程会话与独立审批决策是两套口径，二者不会互相计入。`
    :'在“主对话”中描述目标，ApiX 需要多角色协作时会建立流程。这里用于查看执行、处理计划与验收。';
  empty.innerHTML=html`<div class="coord-progress-empty"><h2>暂无协作流程</h2><p data-coord-empty-note>${note}</p><button type="button" class="primary-button" data-page-target="assistant">前往主对话</button></div>`;
}
let sessionCount=0;
/** 「待你拍板」面板是异步发布待办数的：发布后空态与流程摘要要跟着自洽，不能停在旧文案（ISS-019.3）。 */
function paintGateAware(){
  if(!projectId)return;
  const gates=readGateCount(projectId)??0;
  if(sessionCount===0)processList.querySelector('summary')!.textContent=`切换协作流程（0）${gates>0?` · 另有 ${gates} 项独立审批决策待拍板`:''}`;
  if(!empty.hidden)renderEmptyState();
}
subscribeGateCount(paintGateAware);
const records=document.createElement('details');records.className='coord-records surface-card';records.innerHTML='<summary>协作记录与当前流程补充</summary><p>仅补充或处理所选流程；新任务请在“主对话”中提出。</p>';const conversation=$('#coord-conversation');conversation.before(records);records.append(conversation);
document.addEventListener('apix:new-chat',()=>{document.querySelector<HTMLButtonElement>('[data-page-target="assistant"]')?.click();document.querySelector<HTMLButtonElement>('#assistant-new')?.click();});
$('#coord-message button').textContent='↑';$('#coord-message button').setAttribute('aria-label','补充当前协作流程');
$('#coord-message').insertAdjacentHTML('beforebegin','<div id="desktop-activity" class="desktop-activity" hidden></div>');
$('#coord-message').insertAdjacentHTML('beforebegin','<section id="coord-worker-questions" aria-label="角色等待你的决定" hidden></section>');
root.addEventListener('click',event=>{if((event.target as Element).closest('[data-review-plan]')){toggleInspector(true);$<HTMLDetailsElement>('.desktop-plan').open=true;}});
$('.coord-goal-head').insertAdjacentHTML('beforeend','<div class="desktop-work-actions"><button id="desktop-stop" class="outline-button">停止工作</button><button id="desktop-details" class="outline-button" aria-expanded="true">工作详情</button></div>');
$('#desktop-stop').addEventListener('click',async()=>{
  if(!current)return;
  const confirmed=await confirmAction({
    title:'停止协作任务',
    message:'将请求停止当前运行中的角色任务。确定要继续吗？',
    confirmLabel:'确认停止',
    danger:true,
  });
  if(!confirmed)return;
  void action(async()=>{await api(`/api/coordination/sessions/${sessionId}/stop`,{revision:current!.revision});});
});
$('#desktop-details').setAttribute('aria-expanded','false');
$('#desktop-details').addEventListener('click',()=>toggleInspector(layout.classList.contains('inspector-closed')));
$('.coord-header').insertAdjacentHTML('beforeend','<button id="desktop-capabilities" class="desktop-capabilities" title="查看工具权限和自动协作设置"></button>');
$('#desktop-capabilities').addEventListener('click',()=>document.querySelector<HTMLButtonElement>('[data-page-target="settings"]')?.click());
let setupTarget:'workflow'|'autonomy'|null=null;
document.addEventListener('apix:team-setup',((event:CustomEvent<'workflow'|'autonomy'|'scheduling'>)=>{
  setupTarget=event.detail==='scheduling'?null:event.detail;
  document.querySelector<HTMLButtonElement>('[data-page-target="settings"]')?.click();
  document.dispatchEvent(new CustomEvent('apix:settings-section',{detail:event.detail==='scheduling'?'scheduling':'execution'}));
}) as EventListener);
function focusSetup(){
  if(!setupTarget)return;
  const form=document.querySelector<HTMLFormElement>(setupTarget==='workflow'?'#desktop-automation':'[data-autonomy-policy]');
  if(!form)return;
  setupTarget=null;
  form.closest('details')!.open=true;
  const field=form.querySelector<HTMLElement>('textarea, input[name=employee], button:not(:disabled)');
  field?.focus();
  field?.scrollIntoView({block:'center'});
}
function renderWorkflow(next:Workflow){
  const section=$('#desktop-workflow');
  if(section.dataset.renderedProject===projectId&&(section.contains(document.activeElement)||section.closest('[data-settings-panel][data-unsaved="true"]')))return;
  workflow=next;
  const signature=JSON.stringify([projectId,workflow]);
  if(section.dataset.workflow===signature)return;
  section.dataset.workflow=signature;
  section.dataset.renderedProject=projectId;
  $('#desktop-capabilities').textContent=`${workflow.manager.mode==='full_access'?'工具已开启':workflow.manager.mode==='read_only'?'只读工具':'工具待授权'} · ${workflow.enabled?'自动协作':'计划待审'}`;
  $('#desktop-workflow').innerHTML=html`<h3>项目执行方式</h3><p>普通任务和测试直接在“主对话”中运行，无需先配置角色或开启多角色协作。${permissionShortLabels.full_access}允许当前项目文件修改、命令和测试；现有预算继续生效。更改方式会使旧执行授权失效。</p><form id="project-execution" data-settings-managed><label>执行方式<select name="mode">` + (modeOptions(workflow.manager.mode)) + html`</select></label><button class="outline-button">保存执行方式</button></form><details><summary>多角色自动协作（高级，可选）</summary><h3>${workflow.enabled?'自动协作已开启':'按计划审查'}</h3><p>${workflow.enabled?'明确任务会自动规划和派发；自主交付开启时按授权实测、自审及返工，其他目标完成后等待你验收。':'明确工作请求会生成待审计划；开启自动协作后按授权派发。'}</p><form id="desktop-automation">` + (workflow.enabled?'':html`<p>确认后，ApiX 和勾选的角色将获得本项目完全访问权限，可读写文件、运行命令并产生模型费用。暂停自动协作不会撤销执行权限。</p>` + (workflow.employees.map(e=>html`<label><input type="checkbox" name="employee" value="${e.id}">${e.name} · ${e.runtime}</label>`).join('')||'<button type="button" data-team-roles class="text-action">在团队中配置角色</button><button type="button" data-connect-worker class="text-action">接入外部 Agent</button>')) + html`<button class="outline-button" ${!workflow.enabled&&!workflow.employees.length?'disabled':''}>${workflow.enabled?'暂停自动安排':'授权并开启自动协作'}</button></form></details>`;
  section.insertAdjacentHTML('beforeend',executorControls(workflow.executors));
}
$('#desktop-workflow').addEventListener('click',event=>{
  const target=event.target as HTMLElement;
  const button=target.closest<HTMLButtonElement>('[data-executor]');
  if(button && $('#desktop-workflow').dataset.renderedProject===projectId){
    const executor=workflow?.executors.find(e=>e.id===button.dataset.executor);
    if(!executor)return;
    const {id,name,identity,version,executable}=executor;
    const authorized=button.dataset.allow==='yes';
    if(authorized && !window.confirm(`允许 ${name} 在本项目执行任务和直聊？可能修改文件、运行命令并产生费用。\n${executable}`))return;
    void action(async()=>{await api(`/api/projects/${projectId}/executors`,{id,identity,version,authorized});},authorized?'本项目已授权':'已撤销后续执行授权');
    return;
  }
  if(target.closest('[data-team-roles]'))$('#team-roles-open').click();
  if(target.closest('[data-connect-worker]')){
    $('#external-agents-open').click();
    $('[aria-controls="external-connections"]').click();
  }
});
$('#desktop-workflow').addEventListener('submit',event=>{event.preventDefault();const form=event.target as HTMLFormElement;trackSettingsSave(form,action(async()=>{if(form.id==='project-execution'){await api('/api/permissions',{projectId,subject:'apix',mode:new FormData(form).get('mode'),version:workflow!.manager.version});document.dispatchEvent(new CustomEvent('apix:settings-saved',{detail:{section:'execution',form}}));return;}const selected=new FormData(form).getAll('employee');
  if(!workflow!.enabled&&!selected.length)throw new Error('请选择至少一位要授权的角色');
  await api(`/api/projects/${projectId}/workflow`,{version:workflow!.version,enabled:!workflow!.enabled,approved:!workflow!.enabled,managerVersion:workflow!.manager.version,employees:workflow!.employees.filter(e=>selected.includes(e.id)).map(e=>({id:e.id,version:e.version}))});document.dispatchEvent(new CustomEvent('apix:settings-saved',{detail:{section:'execution',form}}));}));});
meetingSection.addEventListener('submit',event=>{event.preventDefault();void action(async()=>{const form=event.target as HTMLFormElement;const v=new FormData(form);const participants=[...form.querySelectorAll<HTMLInputElement>('[data-participant]:checked')].map(e=>({employeeId:e.value,estimateMinor:v.get('cap:'+e.value)===''?null:Number(v.get('cap:'+e.value))}));await api(`/api/coordination/sessions/${sessionId}/planning-meetings`,{meetingId:crypto.randomUUID(),revision:current!.revision,planVersion:current!.planVersion,approved:v.has('approved'),participants,previousId:v.get('previousId')||undefined});});});
meetingSection.addEventListener('click',event=>{const el=(event.target as Element).closest<HTMLElement>('[data-apply-meeting]');if(el)void action(async()=>{await api(`/api/coordination/sessions/${sessionId}/planning-meetings/apply`,{revision:current!.revision,planVersion:current!.planVersion,meetingId:el.dataset.applyMeeting});planKey='';});});
const updateModel=conversationModelPicker(root.querySelector<HTMLElement>('#coord-conversation-model')!);
const workflowGraph=createWorkflowGraph($('#coord-tasks'),{
  inspect:id=>{void action(()=>inspectDelivery(id),'节点检查完成');},
  overview:()=>{toggleInspector(true);const details=$('#coord-requirements').closest('details');if(details)details.open=true;$('#coord-requirements').scrollIntoView({block:'nearest'});},
  select:()=>{inspectedDelivery=null;deliveryRequest++;},
});
function render(s: Session) {
  updateModel('coordination',s.id,s.busy||s.tasks.some(t=>['running','queued','stopping'].includes(t.status)));
  if(inspectedDelivery&&s.tasks.find(t=>t.id===inspectedDelivery!.taskId)?.status!==inspectedDelivery.status){root.querySelector('#coord-delivery-panel')?.remove();inspectedDelivery=null;}
  current=s; $('#coord-empty').hidden=true; $('#coord-body').hidden=false;
  const questions=$('#coord-worker-questions'),items=s.workerQuestions??[];
  questions.hidden=!items.length;
  const signature=JSON.stringify(items);
  if(questions.dataset.signature!==signature){
    questions.dataset.signature=signature;
    questions.replaceChildren(...items.map(item=>interactionForm(item,api,()=>void reload(),error=>{
      if(current?.id===s.id)notice(error instanceof Error?error.message:String(error),true);
    })));
  }
  const tools=$('#desktop-tools');const toolKey=JSON.stringify(s.managerTools??[]);if(tools.dataset.key!==toolKey){tools.dataset.key=toolKey;tools.innerHTML=(s.managerTools??[]).map(e=>html`<p>${e.toolName} · ${e.phase==='start'?'开始':e.isError?'失败':'完成'}</p>`).join('')||'<p>本次对话尚无工具调用。</p>';}
  $('#desktop-model-state').hidden=!s.agent.error;$('#desktop-model-state').textContent=s.agent.error?`模型规划或连接需要处理：${s.agent.error}`:'';
  const planPanel=$<HTMLDetailsElement>('.desktop-plan');if(planPanel.dataset.status!==s.status){planPanel.open=s.status==='plan_review';planPanel.dataset.status=s.status;}
  const activity=$('#desktop-activity');activity.hidden=!s.tasks.length;
  const automaticQuality=s.autonomy?.state==='running'&&s.autonomyPolicy?.enabled===true;
  const finished=automaticQuality?undefined:s.tasks.find(t=>t.status==='completed');
  const queued=s.tasks.filter(t=>t.status==='queued');const queueReasons=[...new Set(queued.map(t=>t.queue_reason||'等待调度复核'))];
  const attentionReason=s.autonomy?.state==='attention'?s.autonomy.reason:s.tasks.find(t=>['failed','blocked','unknown','needs_revision','rejected'].includes(t.status))?.result;
  const superseded=buildSupersededSet(s.tasks);
  const pendingTasks=s.tasks.filter(t=>!(automaticQuality&&t.status==='completed')&&isTaskNeedsMine(t,snapshot.runs.find(run=>run.task_id===t.id),superseded));
  activity.onclick=event=>{
    const taskId=(event.target as Element).closest<HTMLElement>('[data-process-task]')?.dataset.processTask;
    if(taskId)document.dispatchEvent(new CustomEvent('apix:board-select-task',{detail:{taskId,projectId:s.project_id}}));
  };
  activity.innerHTML=html`<div><strong>${statuses[s.derivedStatus]??s.derivedStatus}</strong><span>${s.tasks.filter(t=>t.status==='running').length} 个执行中 · ${queued.length} 个排队 · ${s.tasks.filter(t=>t.status==='completed').length} 个${automaticQuality?'等待自动检查':'待验收'} · ${pendingTasks.length} 个需我处理（含 ${pendingTasks.filter(t=>t.status==='awaiting_approval').length} 个待审批）</span>` + pendingTasks.map(t=>html`<button type="button" class="outline-button" data-process-task="${t.id}">处理步骤 ${s.tasks.indexOf(t)+1} · ${taskStatusLabel(t.status)}</button>`).join('') + (attentionReason?html`<p>${String(attentionReason).slice(0,500)}</p>`:'') + (queueReasons.map(r=>html`<p>${r}</p>`).join('')) + (queued.length?'<button class="outline-button" data-queue-settings>查看执行暂停与账户阻塞</button>':'') + html`</div>` + (s.status==='plan_review'?'<button class="outline-button" data-review-plan>检查计划与阻塞原因</button>':finished?html`<button class="outline-button" data-delivery="${finished.id}">查看变更并验收</button>`:'');
  $('#desktop-stop').hidden=!s.tasks.some(t=>['running','queued','awaiting_approval','stopping'].includes(t.status));
  if(s.scheduling)schedulingUI.render(projectId,s.scheduling,snapshot.employees);
  if(!meetingSection.contains(document.activeElement)){
    const expanded=[...meetingSection.querySelectorAll<HTMLDetailsElement>('details[open]')].map(d=>d.querySelector('summary')?.textContent);
    const meetings=s.planningMeetings??[];const active=meetings.filter(m=>m.plan_id===s.plan_id);const first=active.find(m=>m.round===1);
    meetingSection.innerHTML=html`<h3>规划会议</h3><p>参与者独立提出可领取的步骤、依据与风险。当前支持 Pi 和具有 bare/restricted 模式的 Claude CLI；Pi 可配置不同模型。Codex 等其他 CLI 尚未验证。会议建议不等于执行审批。</p>` + (s.status==='plan_review'?html`<form data-meeting>` + (snapshot.employees.filter(e=>['pi','claude'].includes(e.runtime)).map(e=>html`<label><input type="checkbox" data-participant value="${e.id}">${e.name}<input name="cap:${e.id}" type="number" min="0" step="1" aria-label="${e.name} 会议费用上界" placeholder="费用上界，未知留空"></label>`).join('')||'<p>没有支持此会议模式的角色。</p>') + (first && !active.some(m=>m.round===2) && (first.status==='interrupted'||first.body.disagreements.length)?html`<label><input type="checkbox" name="previousId" value="${first.id}">${first.status==='interrupted'?'重新召开中断的会议（占用第二轮，不沿用中断提案）':'针对上一轮分歧进行第二轮'}</label>`:'') + html`<label><input type="checkbox" name="approved" required>批准以上参与者与本次会议费用预留（最多三位）</label><button class="outline-button" ${s.busy?'disabled':''}>召开规划会议</button></form>`:'') + (meetings.map(m=>html`<details><summary>第 ${m.round} 轮 · ${m.status}${m.plan_id!==s.plan_id?' · 历史计划':''}</summary><p>${m.body.minutes}</p>` + (m.body.proposals.map(p=>html`<article><strong>${snapshot.employees.find(e=>e.id===p.employeeId)?.name??p.employeeId} · ${p.status}</strong><pre>${p.error??JSON.stringify(p.claims,null,2)}</pre><p>${p.decline}</p></article>`).join('')) + html`<p>${m.body.disagreements.join('；')}</p>` + (m.status==='completed' && m.plan_id===s.plan_id && s.status==='plan_review'?html`<button class="outline-button" data-apply-meeting="${m.id}">按可用领取建议生成新待审计划</button>`:'') + html`</details>`).join(''));
    for(const detail of meetingSection.querySelectorAll<HTMLDetailsElement>('details'))if(expanded.includes(detail.querySelector('summary')?.textContent))detail.open=true;
  }
  root.dataset.interactionMode=s.interaction_mode;
  $('#coord-title').textContent=s.title; $('#coord-status').textContent=s.discussionIssue?'模型暂不可用':statuses[s.derivedStatus]??s.derivedStatus;
  $('#coord-hand-to-apix').hidden=s.derivedStatus!=='attention';
  $('#coord-chat-title').textContent=s.interaction_mode==='conversational'?'任务对话':'需求澄清记录';
  $('#coord-message-label').textContent='补充当前协作流程';
  $<HTMLSelectElement>('#coord-interaction-mode').value=s.interaction_mode;
  $<HTMLSelectElement>('#coord-interaction-mode').disabled=!['clarifying','ready'].includes(s.status);
  $('#coord-score').textContent=`${Math.round(s.assessment.score*100)}% · v${s.revision}`;
  $('#coord-backend').textContent=s.discussionIssue?'本轮分析未完成，已有需求和消息已保留。':s.agent.mode==='api'?'ApiX 正在直接调用模型 API':s.agent.mode==='pi'?'历史记录 · 旧 Pi 后端；后续请求使用 ApiX 模型 API':s.agent.error?`规则引导 · ${s.agent.error}`:'等待 ApiX 分析项目需求';
  const hasMessages=s.turns.some(t=>t.kind==='message');
  const turns=s.turns.filter((t,i)=>!(hasMessages && (t.kind==='goal'||i===1&&t.kind==='clarification'))).map(t=>html`<article class="coord-turn ${t.role==='user'?'from-user':''}"><strong>${t.role==='user'?'你':'ApiX'}</strong><p>${t.content}</p></article>`).join('');
  const history=$('#coord-turns');

  if (!streaming || history.dataset.session!==s.id || !history.querySelector('[data-temp-id]')) {
    if(history.dataset.session!==s.id || history.dataset.rendered!==turns) {
      const follow=history.dataset.session!==s.id || history.scrollHeight-history.scrollTop-history.clientHeight<100;
      history.dataset.session=s.id;history.dataset.rendered=turns;
      history.querySelectorAll('.coord-turn:not(#coord-stream)').forEach(node=>node.remove());
      $('#coord-stream').insertAdjacentHTML('beforebegin',turns);
      if(follow)history.scrollTop=history.scrollHeight;
    }
    renderFailedReply(s.id);
  }

  if (!editingBrief) for(const [key] of fields) $<HTMLTextAreaElement>(`#coord-brief [name="${key}"]`).value=s.requirements[key!] ?? '';
  const editable=['clarifying','ready'].includes(s.status);
  root.querySelectorAll<HTMLTextAreaElement>('#coord-brief textarea').forEach(t=>t.disabled=!editable);
  $<HTMLButtonElement>('#coord-brief button').disabled=!editable;
  $<HTMLButtonElement>('#coord-confirm').disabled=!editable || !s.assessment.ready;

  updateStreamingControls();

  $('#coord-conflicts').textContent=s.assessment.conflicts.join('；');
  const actors=[{id:'apix',name:'ApiX · 管理者'},...snapshot.employees.map(e=>({id:e.id,name:`${e.name} · ${e.runtime}`}))];
  if (!$('#coord-permissions').contains(document.activeElement)) $('#coord-permissions').innerHTML=actors.map(a=>html`<label class="coord-permission">${a.name}<select data-permission="${a.id}">` + (modeOptions((a.id==='apix'?s.policy:s.workerPolicies[a.id])?.mode ?? 'full_access')) + html`</select></label>`).join('');
  const key=JSON.stringify([s.plan_id,s.planVersion,s.status,s.tasks.map(t=>[t.id,t.employee_id,t.prompt])]);
  if (s.autonomyPolicy)autonomyUI.render(projectId,s.autonomyPolicy,{id:s.id,revision:s.revision,autonomy:s.autonomy??null,autonomyRecoveryFingerprint:s.autonomyRecoveryFingerprint});
  if (key!==planKey) { planKey=key; draft=s.tasks.map(t=>({moduleId:s.autonomy?.tasks.find(a=>a.task_id===t.id)?.module_id,prompt:t.prompt,employeeId:t.employee_id,dependsOn:s.dependencies.filter(d=>d.task_id===t.id).map(d=>s.tasks.findIndex(x=>x.id===d.depends_on_id)),scheduling:s.schedulingTasks?.find(p=>p.taskId===t.id)?.profile})); renderPlan(); }
  if(s.status==='plan_review')refreshDispatchPanels(s);
  for(const id of ['coord-save-plan','coord-dispatch','coord-add-step']) $( '#'+id).hidden=s.status!=='plan_review';
  workflowGraph.update({id:s.id,title:s.title,derivedStatus:s.derivedStatus,requirements:s.requirements,tasks:s.tasks.map(t=>({...t,statusLabel:t.status==='completed'&&automaticQuality?'等待自动检查':undefined,employeeName:snapshot.employees.find(e=>e.id===t.employee_id)?.name??'历史角色',runtime:snapshot.employees.find(e=>e.id===t.employee_id)?.runtime})),dependencies:s.dependencies});
  const active=s.tasks.filter(t=>t.status==='running');
  $('#coord-guidance-section').hidden=!active.length && !s.instructions?.length;
  $('#coord-instruction').hidden=!active.length;
  let instructionList=root.querySelector<HTMLElement>('#coord-instructions');
  if(!instructionList){instructionList=document.createElement('div');instructionList.id='coord-instructions';$('#coord-guidance-section').append(instructionList);}
  instructionList.innerHTML=(s.instructions ?? []).map(m=>html`<article class="coord-task"><div><strong>${instructionState(m.status,m.nativeDelivery)}</strong><p>${m.payload.content ?? (m.payload.kind==='progress_request'?'ApiX 请求真实进度':'协作消息')}</p><small>${s.tasks.findIndex(t=>t.id===m.taskId)+1} 号任务 · ${m.runId?.slice(0,8)} · ${m.mailbox_seen_at?'已检测到消息领取':'尚未检测到此运行领取消息'}</small></div></article>`).join('');
  const taskSelect=$<HTMLSelectElement>('#coord-instruction [name="taskId"]');
  const previousTask=taskSelect.value;
  taskSelect.innerHTML=active.map(t=>html`<option value="${t.id}">${snapshot.employees.find(e=>e.id===t.employee_id)?.name ?? t.employee_id} · ${t.prompt.slice(0,60)} · ${s.capabilities?.find(c=>c.id===snapshot.employees.find(e=>e.id===t.employee_id)?.runtime)?.mailbox?'声明支持实时消息':'需角色主动读取，未保证实时指导'}</option>`).join('');
  if(active.some(t=>t.id===previousTask)) taskSelect.value=previousTask;
  $('#coord-revise').hidden=['clarifying','ready'].includes(s.status);
  const runIds=snapshot.runs.filter(r=>s.tasks.some(t=>t.id===r.task_id)).map(r=>r.id);
  $('#coord-artifacts').innerHTML=snapshot.artifacts.filter(a=>runIds.includes(a.run_id)).map(a=>html`<details><summary>角色交付物 · ${a.id.slice(0,8)}</summary><pre>${a.content}</pre></details>`).join('') || '<p class="coord-muted">角色的实际交付物会显示在这里。</p>';
}
function renderPlan(modified=false) {
  $('#coord-plan').toggleAttribute('data-modified',modified);
  $('#coord-plan').innerHTML=current?.status==='plan_review' ? draft.map((s,i)=>html`<div class="coord-plan-step" data-step="${i}"><strong>步骤 ${i+1}</strong><label>任务<textarea data-prompt>${s.prompt}</textarea></label><label>角色<select data-employee>` + (snapshot.employees.map(e=>html`<option value="${e.id}" ${s.employeeId===e.id?'selected':''}>${e.name}</option>`).join('')) + html`</select></label><label>等待步骤（逗号分隔的编号）<input data-deps value="${s.dependsOn.map(n=>n+1).join(',')}"></label><details><summary>高级调度约束</summary><label>调度约束（JSON；费用为已批准上界，写入范围为相对路径）<textarea data-scheduling>${JSON.stringify(s.scheduling ?? {kind:'implementation',tags:[],tools:[],writePaths:[],estimateMinor:null},null,2)}</textarea></label></details>` + (modified?'请保存修改后查看历史推荐':candidateReasons(i)) + html`<button data-remove="${i}" class="text-action">删除步骤</button></div>`).join('') : '';
}
// 权限、额度与历史会独立于计划版本变化。只更新仍对应已保存约束的推荐区。
const renderedDispatch=new WeakMap<HTMLElement,string>();
function refreshDispatchPanels(session:Session) {
  for(const slot of $('#coord-plan').querySelectorAll<HTMLElement>('[data-dispatch-task]')){
    const report=session.schedulingTasks?.find(p=>p.taskId===slot.dataset.dispatchTask);
    const content=report?.dispatch?dispatchPanel(report.profile.kind,report.dispatch,snapshot.employees):'';
    if(renderedDispatch.get(slot)===content)continue;
    const expanded=slot.querySelector('details')?.open;
    slot.innerHTML=content;
    if(expanded && content)slot.querySelector('details')!.open=true;
    renderedDispatch.set(slot,content);
  }
}
function candidateReasons(index:number) {
  const task=current?.tasks[index];const report=current?.schedulingTasks?.find(p=>p.taskId===task?.id);
  const review=report?.decision.reviewMode;const reviewLabel=review==='self_review'?'此步骤为自审':review==='independent'?'此步骤由另一位角色审查':review?'未声明被审查步骤，独立性未验证':'';
  const panel=html`<div data-dispatch-task="${task?.id}"></div>`;
  return report?panel+html`<details><summary>选人与排除原因（计划生成时）</summary><p>${reviewLabel}</p><p>保存能力、账户、权限或任务约束后需要重新审查计划。可在 estimates 中为各 employeeId 填写人工估计的 estimateMinor 与 minutes；未知留空，不同币种不互相比价。</p>` + (report.decision.candidates.map(e=>html`<p><strong>${e.name} · ${e.eligible?'满足当前草案约束':'已排除'}</strong><br>${[...e.reasons.map(systemMessage),...e.warnings,e.waiting??''].filter(Boolean).join('；')||'无已知阻塞'}<br>已验收 ${e.history.accepted}/${e.history.samples} 个可比样本 · 预测 ${e.forecastMinor??'未知'} ${e.forecastCurrency??''}（${e.forecastSource??'unknown'}） · 费用上界 ${e.estimateMinor??'未知'} ${e.currency??''} · 时间 ${e.minutes??'未知'} 分钟</p>`).join('')) + html`</details>`:'';
}
function readDraft(): Step[] { return [...root.querySelectorAll<HTMLElement>('[data-step]')].map((el,index)=>({moduleId:draft[index]?.moduleId,scheduling:JSON.parse(el.querySelector<HTMLTextAreaElement>('[data-scheduling]')!.value),prompt:el.querySelector<HTMLTextAreaElement>('[data-prompt]')!.value,employeeId:el.querySelector<HTMLSelectElement>('[data-employee]')!.value,dependsOn:el.querySelector<HTMLInputElement>('[data-deps]')!.value.split(',').filter(v=>v.trim()).map(v=>Number(v.trim())-1)})); }
async function reload() {
  let version = ++reloadVersion; const selectedProject = projectId; reloading=true;
  try {
    if(!projectId) { sessionCount=0; processList.querySelector('summary')!.textContent='切换协作流程'; $('#coord-body').hidden=true; renderEmptyState(); $('#coord-empty').hidden=false; return; }
    const [list,policy,automatic,autonomous,budget]=await Promise.all([api<Pick<Session,'id'|'title'|'derivedStatus'>[]>(`/api/coordination/sessions?projectId=${encodeURIComponent(projectId)}&summary=1`),api<ExecutionPolicy>(`/api/projects/${encodeURIComponent(projectId)}/execution`),api<Workflow>(`/api/projects/${encodeURIComponent(projectId)}/workflow`),api<AutonomyPolicy>(`/api/projects/${encodeURIComponent(projectId)}/autonomy`),api<Parameters<ReturnType<typeof schedulingView>['render']>[1]>(`/api/projects/${encodeURIComponent(projectId)}/scheduling`)]);
    if(version!==reloadVersion || selectedProject!==projectId) return;
    const pendingGates=readGateCount(projectId)??0;
    sessionCount=list.length;
    processList.querySelector('summary')!.textContent=list.length
      ? `切换协作流程（${list.length}）`
      : `切换协作流程（0）${pendingGates>0?` · 另有 ${pendingGates} 项独立审批决策待拍板`:''}`;
    if(!list.some(s=>s.id===sessionId)) {const remembered=localStorage.getItem('apix.chat.'+projectId);selectSession(list.find(s=>s.id===remembered)?.id ?? list[0]?.id ?? '');version=reloadVersion;}
    renderWorkflow(automatic);
    autonomyPolicy=autonomous;
    autonomyUI.render(projectId,autonomous,current?.id===sessionId?{...current,autonomy:current.autonomy??null}:null);
    focusSetup();
    if(!sessionId)schedulingUI.render(projectId,budget,snapshot.employees);
    $('#coord-sessions').innerHTML=list.map(s=>html`<button class="coord-session ${s.id===sessionId?'selected':''}" aria-pressed="${s.id===sessionId}" data-session="${s.id}"><strong>${s.title}</strong><span>${statuses[s.derivedStatus] ?? s.derivedStatus}</span></button>`).join('')||'<p class="coord-muted">当前项目暂无协作流程。</p>';
    executionPolicy=policy;renderExecutionPolicy();
    const selected=list.find(s=>s.id===sessionId);
    if(selected) {const detail=await api<Session>(`/api/coordination/sessions/${selected.id}`);if(version!==reloadVersion || selectedProject!==projectId || selected.id!==sessionId)return;unsynced.delete(selected.id);render(detail);} else {current=null;$('#coord-body').hidden=true;renderEmptyState();$('#coord-empty').hidden=false;}
  } finally {if(version===reloadVersion)reloading=false;}
}
document.addEventListener('apix:snapshot', ((event: CustomEvent<{data:Snapshot;projectId:string}>)=>{
  snapshot=event.detail.data;
  const changed=projectId!==event.detail.projectId;
  if(changed) {
    selectSession('');projectId=event.detail.projectId;setupUpdated=0;
    // 切项目后不能用旧项目的角色清单或验收命令提交授权。
    const section=$('#desktop-workflow');
    section.replaceChildren();delete section.dataset.workflow;delete section.dataset.renderedProject;
    autonomySection.replaceChildren();
    workflow=null;autonomyPolicy=null;
  }
  void refreshReadiness();
  updateStreamingControls();
  const select=$<HTMLSelectElement>('#coord-project'); select.innerHTML=snapshot.projects.map(p=>html`<option value="${p.id}">${p.name}</option>`).join('');select.value=projectId;
  const settingSelect=$<HTMLSelectElement>('#settings-project');settingSelect.innerHTML=select.innerHTML;settingSelect.value=projectId;
  if((root.classList.contains('active-page')||$('#page-settings').classList.contains('active-page')) && (changed || (!loading && !reloading))) void reload().catch(e=>notice(String(e),true));
}) as EventListener);
document.addEventListener('apix:page',((event:CustomEvent<string>)=>{if(['coordinator','settings'].includes(event.detail) && !loading && !reloading)void reload().catch(e=>notice(String(e),true));}) as EventListener);
document.addEventListener('apix:open-goal',((event:CustomEvent<string>)=>{selectSession(event.detail);void reload().catch(e=>notice(String(e),true));document.querySelector<HTMLElement>('[data-page-target="coordinator"]')?.click();}) as EventListener);
document.addEventListener('apix:history-changed',((event:CustomEvent<{id:string;kind:string;action:string}>)=>{if(event.detail.kind==='coordination'&&event.detail.id===sessionId&&event.detail.action!=='restore'){selectSession('');localStorage.removeItem('apix.chat.'+projectId);}if(root.classList.contains('active-page'))void reload();}) as EventListener);
root.addEventListener('click',event=>{if((event.target as Element).closest('[data-queue-settings]')){document.querySelector<HTMLButtonElement>('[data-page-target="settings"]')?.click();document.dispatchEvent(new CustomEvent('apix:settings-section',{detail:'scheduling'}));}});
$('#settings-project').addEventListener('change',()=>document.dispatchEvent(new CustomEvent('apix:select-project',{detail:$<HTMLSelectElement>('#settings-project').value})));
$('#coord-project').addEventListener('change',()=>document.dispatchEvent(new CustomEvent('apix:select-project',{detail:$<HTMLSelectElement>('#coord-project').value})));

$('#coord-message').addEventListener('submit',event=>{event.preventDefault();if(!current || $<HTMLButtonElement>('#coord-message button').disabled)return;void action(async()=>{const content=$<HTMLTextAreaElement>('#coord-message textarea').value.trim();if(!content)return;const id=sessionId;messageDrafts.set(id,content);const reviewedDeliveries=current!.tasks.filter(t=>t.status==='completed'&&deliveryFingerprints.has(t.id)).map(t=>({taskId:t.id,fingerprint:deliveryFingerprints.get(t.id)!}));await streamMessage(id,{revision:current!.revision,content,reviewedDeliveries},content);});});
// 支持 Enter 发送、Shift+Enter 换行、处理中文输入法
const messageTextarea=$<HTMLTextAreaElement>('#coord-message textarea');
messageTextarea.addEventListener('input',()=>messageDrafts.set(sessionId,messageTextarea.value));
messageTextarea.addEventListener('compositionstart',()=>isComposing=true);
messageTextarea.addEventListener('compositionend',()=>isComposing=false);
messageTextarea.addEventListener('keydown',event=>{
  if(event.key==='Enter' && !event.shiftKey && !isComposing && !event.isComposing){
    event.preventDefault();
    if(!streaming && messageTextarea.value.trim()) {
      $<HTMLFormElement>('#coord-message').requestSubmit();
    }
  }
});

// 滚动监听和回到底部功能
const turnsContainer=$<HTMLElement>('#coord-turns');
const scrollBottomBtn=$<HTMLButtonElement>('#coord-scroll-bottom');
turnsContainer.addEventListener('scroll',()=>{
  const isNearBottom=turnsContainer.scrollHeight - turnsContainer.scrollTop - turnsContainer.clientHeight < 100;
  scrollBottomBtn.classList.toggle('visible',!isNearBottom && turnsContainer.scrollHeight > turnsContainer.clientHeight + 200);
});
scrollBottomBtn.addEventListener('click',()=>{
  turnsContainer.scrollTo({top:turnsContainer.scrollHeight,behavior:'smooth'});
});
$('#coord-interaction-mode').addEventListener('change',event=>{const mode=(event.target as HTMLSelectElement).value;void action(async()=>{await api(`/api/coordination/sessions/${sessionId}/mode`,{revision:current!.revision,mode});}).then(()=>{if(mode==='conversational')$<HTMLTextAreaElement>('#coord-message textarea').focus();});});
$('#coord-brief').addEventListener('input',()=>editingBrief=true);
$('#coord-brief').addEventListener('submit',event=>{event.preventDefault();void action(async()=>{
  const original=current!;const originProject=projectId;const values=new FormData(event.target as HTMLFormElement);
  const entries: [string,string][]=fields.map(([field])=>[field!,String(values.get(field!) ?? '')]);
  const updated=await saveBrief(original,entries,(id,revision,field,value)=>api<Session>(`/api/coordination/sessions/${id}/answers`,{revision,field,value}));
  if(sessionId===original.id && projectId===originProject){current=updated;editingBrief=false;}
});});
$('#coord-confirm').addEventListener('click',()=>void action(async()=>{await api(`/api/coordination/sessions/${sessionId}/confirm`,{revision:current!.revision});}));
$('#coord-plan').addEventListener('click',event=>{
  const pick=(event.target as Element).closest<HTMLButtonElement>('[data-pick-worker]');
  if(!pick)return;
  const select=pick.closest('[data-step]')!.querySelector<HTMLSelectElement>('[data-employee]')!;
  select.value=pick.dataset.pickWorker!;
  select.dispatchEvent(new Event('input',{bubbles:true}));
  select.focus();
});
$('#coord-plan').addEventListener('input',event=>{
  $('#coord-plan').setAttribute('data-modified','');
  const field=event.target as HTMLElement;
  if(field.matches('[data-scheduling]'))field.closest('[data-step]')?.querySelector('[data-dispatch-task]')?.replaceWith('调度约束已改，请保存后查看推荐');
  notice('计划有修改，请先保存计划修改，再批准执行。');
});
$('#coord-dispatch').addEventListener('click',()=>void action(async()=>{
  if($('#coord-plan').hasAttribute('data-modified'))throw new Error('请先保存计划修改，再批准执行。');
  await api(`/api/coordination/sessions/${sessionId}/dispatch`,{planVersion:current!.planVersion});}));
$('#coord-save-plan').addEventListener('click',()=>void action(async()=>{await api(`/api/coordination/sessions/${sessionId}/plan`,{revision:current!.revision,planVersion:current!.planVersion,steps:readDraft()});planKey='';}));
$('#coord-add-step').addEventListener('click',()=>{draft=readDraft();draft.push({prompt:'',employeeId:snapshot.employees[0]?.id ?? '',dependsOn:[]});renderPlan(true);});
$('#coord-revise').addEventListener('submit',event=>{event.preventDefault();void action(async()=>{await api(`/api/coordination/sessions/${sessionId}/revise`,{revision:current!.revision,reason:new FormData(event.target as HTMLFormElement).get('reason')});editingBrief=false;planKey='';});});
$('#coord-instruction').addEventListener('submit',event=>{event.preventDefault();void action(async()=>{const form=event.target as HTMLFormElement;const originSession=sessionId;const originProject=projectId;const input=form.querySelector<HTMLTextAreaElement>('textarea')!;const content=input.value;const fingerprint=JSON.stringify([originSession,...new FormData(form)]);await api(`/api/coordination/sessions/${originSession}/instructions`,{revision:current!.revision,requestId:(form.dataset.guidanceContent===fingerprint?form.dataset.guidanceRequest:(form.dataset.guidanceContent=fingerprint,form.dataset.guidanceRequest=crypto.randomUUID())),...Object.fromEntries(new FormData(form))});if(originSession===sessionId && originProject===projectId && input.value===content){input.value='';delete form.dataset.guidanceContent;delete form.dataset.guidanceRequest;}});});
$('#coord-permissions').addEventListener('change',event=>{const select=event.target as HTMLSelectElement;const subject=select.dataset.permission!;void action(async()=>{const policy=subject==='apix'?current!.policy:current!.workerPolicies[subject] ?? {version:0};await api('/api/permissions',{projectId,subject,mode:select.value,version:policy.version});});});
function renderDelivery(d:Delivery) {
  const inspectionHost=workflowGraph.inspectionHost(d.taskId);inspectedDelivery=d;
  root.querySelector('#coord-delivery-panel')?.remove();
  const panel=document.createElement('section');panel.id='coord-delivery-panel';panel.className='surface-card coord-section';
  if(d.inspection?.fingerprint)deliveryFingerprints.set(d.taskId,d.inspection.fingerprint);else deliveryFingerprints.delete(d.taskId);
  panel.innerHTML=html`<h3>代码差异与交接检查</h3><p>任务 ${current!.tasks.findIndex(t=>t.id===d.taskId)+1} · ${taskStatusLabel(d.status)}</p><p>${d.error ?? d.handoff?.report.error ?? ''}</p><p>输入版本：${d.inputCommit ?? '未知'}<br>冻结交付：${d.deliveryCommit ?? '尚未冻结'}</p>` + (d.inspection ? html`<p>变更文件：${d.inspection.files.join('、') || '无代码变更'}</p><pre>${d.inspection.preview}</pre>` + (d.inspection.previewTruncated?'<p>预览已截断，请同时检查本地完整差异。</p>':'') : '') + (d.status==='completed'?html`<p>核对代码、运行结果与验收证据后，通过验收会冻结当前 Git 内容并允许后续步骤取得该版本。</p><button class="outline-button" data-coord-accept="${d.taskId}" ${d.inspection?.fingerprint?'':'disabled'}>通过验收</button>`:'') + (d.status==='accepted' && !d.deliveryCommit?html`<button class="outline-button" data-freeze-delivery="${d.taskId}" ${d.inspection?.fingerprint?'':'disabled'}>冻结已审查的历史交付</button>`:'');
  inspectionHost.append(panel);
  panel.querySelector('h3')!.insertAdjacentHTML('afterend',html`<p>工作区：${d.workspacePath ?? '尚未创建'}</p>`);
  if(d.sourceHead) panel.querySelector('p')!.insertAdjacentHTML('afterend',html`<p>源基线：${d.sourceHead}</p>`);
  if(['queued','failed','cancelled','unknown','needs_revision','blocked'].includes(d.status)) {
    const task=current!.tasks.find(t=>t.id===d.taskId)!;
    const dependenciesAccepted=current!.dependencies.filter(dep=>dep.task_id===d.taskId).every(dep=>current!.tasks.some(t=>t.id===dep.depends_on_id && t.status==='accepted'));
    panel.insertAdjacentHTML('beforeend',recoveryForm(d,task,snapshot.employees,dependenciesAccepted));
  }
  panel.tabIndex=-1;panel.scrollIntoView({block:'start',behavior:'smooth'});panel.focus({preventScroll:true});
}
async function inspectDelivery(id:string){const originProject=projectId,originSession=sessionId,request=++deliveryRequest;const d=await api<Delivery>(`/api/tasks/${id}/delivery`);if(request===deliveryRequest&&projectId===originProject&&sessionId===originSession&&current?.tasks.some(t=>t.id===id)){if(current.tasks.find(t=>t.id===id)!.status!==d.status)throw new Error('任务状态已变化，请重新检查当前节点');renderDelivery(d);}}
root.addEventListener('submit',event=>{const form=event.target as HTMLFormElement;if(form.id!=='coord-recovery')return;event.preventDefault();void action(async()=>{const d=inspectedDelivery!;const original=current!;const project=projectId;const values=new FormData(form);const result=await api<{failure:string|null}>(`/api/tasks/${d.taskId}/recovery`,{revision:original.revision,runId:d.latestRun?.id ?? null,fingerprint:d.recoveryFingerprint,reviewed:values.has('reviewed'),confirmedStopped:values.has('confirmedStopped'),employeeId:values.get('employeeId'),continuation:values.get('continuation')??'fresh',resumeFromRunId:d.latestRun?.id});if(project===projectId && original.id===sessionId)root.querySelector('#coord-delivery-panel')?.remove();if(result.failure)throw new Error(result.failure);});});
root.addEventListener('click',event=>{const el=(event.target as Element).closest<HTMLElement>('button[data-remove],button[data-coord-accept],button[data-coord-reject],button[data-delivery],button[data-freeze-delivery]');if(!el || !root.contains(el))return;
  if(el.dataset.remove!==undefined){draft=readDraft();const n=Number(el.dataset.remove);draft.splice(n,1);draft=draft.map(s=>({...s,dependsOn:s.dependsOn.filter(d=>d!==n).map(d=>d>n?d-1:d)}));renderPlan(true);}
  if(el.dataset.delivery)void action(()=>inspectDelivery(el.dataset.delivery!));
  if(el.dataset.freezeDelivery)void action(async()=>{const id=el.dataset.freezeDelivery!;const originProject=projectId;const originSession=sessionId;await api(`/api/tasks/${id}/delivery`,{fingerprint:deliveryFingerprints.get(id)});if(projectId===originProject && sessionId===originSession)root.querySelector('#coord-delivery-panel')?.remove();});
  if(el.dataset.coordAccept || el.dataset.coordReject)void action(async()=>{const id=el.dataset.coordAccept ?? el.dataset.coordReject!;const originProject=projectId;const originSession=sessionId;await api(`/api/tasks/${id}/review`,{accepted:!!el.dataset.coordAccept,fingerprint:el.dataset.coordAccept?deliveryFingerprints.get(id):undefined});if(projectId===originProject && sessionId===originSession)root.querySelector('#coord-delivery-panel')?.remove();deliveryFingerprints.delete(id);});
});
$('#coord-history').insertAdjacentHTML('beforeend','<button type="button" id="coord-history-earlier" class="outline-button" hidden>查看更早的 200 条记录</button>');
$('#coord-history').addEventListener('submit',event=>{event.preventDefault();void action(async()=>{const at=new FormData(event.target as HTMLFormElement).get('at');const id=sessionId;const result=await api<{previousAt:number|null}>(`/api/coordination/sessions/${id}/timeline${at?`?at=${encodeURIComponent(String(at))}`:''}`);if(id!==sessionId)return;$('#coord-history-output').textContent=JSON.stringify(result,null,2);const button=$<HTMLButtonElement>('#coord-history-earlier');button.hidden=!Number.isSafeInteger(result.previousAt);button.dataset.at=String(result.previousAt);});});
$('#coord-history-earlier').addEventListener('click',()=>{($<HTMLFormElement>('#coord-history').elements.namedItem('at') as HTMLInputElement).value=$('#coord-history-earlier').dataset.at??'';$<HTMLFormElement>('#coord-history').requestSubmit();});
$('#coord-search').addEventListener('submit',event=>{event.preventDefault();void action(async()=>{const q=new FormData(event.target as HTMLFormElement).get('q');$('#coord-history-output').textContent=JSON.stringify(await api(`/api/coordination/memory?projectId=${projectId}&q=${encodeURIComponent(String(q))}`),null,2);});});

document.querySelector('#page-missions')!.insertAdjacentHTML('beforeend', html`<section class="surface-card coord-section"><h3>接入自定义 CLI</h3><p class="coord-muted">适用于提供非交互 CLI 的外部 Agent。通过标准输入接收任务，通过标准输出返回结果；保存后会出现在外部 Agent 列表，ApiX 可在对话中委派。</p><p class="coord-muted">Pi、Codex、Claude Code、Gemini、OpenCode、Kimi、Oh My Pi（omp）、Amp、Antigravity（agy）已内置支持，安装后可直接发现。不可用时请检查对应 CLI 的安装和路径，再点击“重新扫描”。这些 CLI 均为可选，ApiX 自身通过模型 API 独立运行。</p><form id="adapter-form" class="stacked-form"><label>适配器 ID<input name="id" required maxlength="50" pattern="[a-z][a-z0-9\\-]*" aria-describedby="adapter-id-help" title="以小写英文字母开头，只能包含小写字母、数字和连字符（-），最多 50 字符" placeholder="qoder-cli"></label><p id="adapter-id-help" class="coord-muted">例如 qoder-cli；仅使用小写字母、数字和连字符，以小写字母开头。pi、codex、claude、gemini、opencode、kimi 为内置保留 ID。</p><label>名称<input name="name" required placeholder="Qoder CLI"></label><label>可执行文件绝对路径<input name="executable" required placeholder="C:\\Program Files\\nodejs\\node.exe"></label><label>启动参数（JSON 字符串数组）<input name="args" required value="[]"></label><label>输出格式<select name="format"><option value="plain">纯文本</option><option value="jsonl">JSONL 事件</option></select></label><button class="outline-button">注册适配器</button><p id="adapter-notice" role="status"></p></form></section>`);
document.querySelector('#adapter-form')!.addEventListener('submit',async event=>{
  event.preventDefault(); const form=event.target as HTMLFormElement; const output=document.querySelector('#adapter-notice')!;
  try {const values=Object.fromEntries(new FormData(form)); await api('/api/adapters',{...values,args:JSON.parse(String(values.args))}); output.textContent='适配器已保存，可在对话中委派。';}catch(e){output.textContent=String(e instanceof Error ? e.message : e);}
});
document.addEventListener('apix:manager-settings',()=>{ document.querySelector<HTMLButtonElement>('[data-page-target="settings"]')?.click(); });
