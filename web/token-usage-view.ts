import {html} from './html.js';
import type {TokenUsageReport} from '../src/assistant/token-usage.js';
import type {RequestDiagnostic} from '../src/models/prompt-diagnostics.js';
import type {UsageDetails} from '../src/models/model-usage.js';
import {usageBar} from './ui.js';
// 缺失计数显示“未知”，不能用零替代，也不能把估算冒充供应商实际计数。
const number=(value:unknown)=>typeof value==='number'?value.toLocaleString():'未知';
const purposes:Record<string,string>={assistant_loop:'任务推理',compaction:'历史压缩',format_repair:'格式纠正',planning:'规划',discussion:'讨论',connection_test:'连接测试',legacy_director:'遗留规划',worker_question:'员工提问',bot_answer:'Bot 代答'};
function usageDetailsView(value:unknown){
  if(!value)return '';
  const d=value as UsageDetails,sources={standard:'标准字段',native:'原生字段',both:'标准与原生字段',missing:'未知'};
  return html`<p>缓存来源：${sources[d.cacheSource]}；一致性：${d.cacheConsistency==='conflict'?'冲突（缓存未知）':d.cacheConsistency==='observed'?'已观测':'未知'}；原生未命中 ${number(d.nativeMiss)} Token；总输入来源：${d.inputSource==='derived_from_provider_parts'?'供应商分项重建':d.inputSource==='observed'?'供应商总数':'未知'}。</p>`;
}
function stableCoreView(d:RequestDiagnostic){
  const s=d.stableCore;if(!s)return '';
  const labels={unknown:'核心未比较',preserved:'共同旧核心保持',unreported_change:'同代核心发生未声明变化',declared_generation:'已声明切代'};
  const reasons:Record<string,string>={explicit_strategy_switch:'切换输入布局',layout_version:'布局版本变化',optimization_mode:'上下文模式变化',catalog_contract:'工具定义变化',model_route:'模型配置变化',compaction:'历史压缩',history_rewind:'历史水位回退',permission_scope_change:'权限范围变化',bot_identity:'Bot 身份变化',instructions:'固定指令变化'};
  return html`<p>稳定核心 ${number(s.bytes)} 字节；${labels[s.change]}；共同核心前缀 ${number(s.commonPrefixBytes)} 字节；动态尾部${s.tailChanged===null?'未比较':s.tailChanged?'变化':'保持'}。本代建立原因：${reasons[s.generationReason??'']??'未知'}。代：${d.generation??'未知'}。</p>`;
}
function requestDiagnosticView(value:unknown){
  if(!value||typeof value!=='object'||(value as RequestDiagnostic).schema!==1)return '';
  const d=value as RequestDiagnostic,reasons:Record<string,string>={first_request:'首个请求',restart:'进程重启后无字节基线',memory_budget:'字节基线已淘汰',scope_change:'比较范围变化'};
  const mutations:Record<string,string>={none:'共同旧事件保持',rewrite:'事件表示改写',remove:'历史事件移除',reorder:'历史事件重排',unknown:'未比较'};
  return html`<details><summary>最终请求诊断</summary><p>请求体 ${number(d.wireBodyBytes)} 字节 · 布局 ${d.layout} · ${d.comparisonState==='available'?'有可比较基线':reasons[d.baselineUnavailableReason??'']??'基线未知'}</p><p>公共前缀：请求 JSON ${number(d.wireBodyPrefixBytes)} 字节 / 提示词 ${number(d.logicalInputPrefixBytes)} 字节。</p><p>首个变化区域：${d.firstChangedRegion??'未定位'}；宿主字段候选：${d.firstChangedHostField??'未定位'}；事件候选：${d.firstChangedEventId??'未定位'}。${(d.historyChanges?.length?d.historyChanges.map(change=>mutations[change]).join('、'):mutations[d.historyMutation])??'未比较'}。</p><p>全部字段变化：${d.changedHostFields?.join('、')||'未观察到'}；参数变化：${d.changedParameters?.join('、')||'未观察到'}；响应头：${d.transportObservation?.responseHeaders?'已观察到':'未确认'}。</p><small>本次用量 ${d.usageId}，比较基线 ${d.baselineUsageId??'无'}。请求哈希 ${d.wireBodyHash}。本地字节前缀不等于缓存 Token，供应商缓存原因未知。</small>`+stableCoreView(d)+html`</details>`;
}
/** 展示已知小计和逐字段覆盖率；缓存、推理是细分项，不能与输入、输出再次相加。 */
export function tokenUsageView(value:TokenUsageReport){
  const task=value.task;
  const metrics=[['inputTokens','输入（含缓存）'],['outputTokens','输出（含推理）'],['cachedInputTokens','缓存读取'],['cacheWriteTokens','缓存写入'],['reasoningTokens','推理输出']] as const;
  return html`<p>当前任务 · ${task.calls} 次请求 · ${task.retries} 次重试 · ${task.failed} 次失败 · ${task.pending} 次待确认</p>`+
    usageBar({label:'任务用量观测覆盖',used:Math.max(0,task.calls-task.incomplete),max:task.calls,detail:`${Math.max(0,task.calls-task.incomplete)} / ${task.calls} 次请求有完整用量`,unit:' 次'})+html`<dl>`+
    metrics.map(([key,label])=>html`<div><dt>${label}</dt><dd>${number(task[key])} Token <small>（${task.coverage[key]} / ${task.calls} 次已观测）</small></dd></div>`).join('')+
    html`</dl><p>已观测请求中的输入缓存占比：${task.cacheRead?.ratio==null?'未知':(task.cacheRead.ratio*100).toFixed(2)+'%'}；${task.cacheRead?.coverageComplete?'完整覆盖':'部分覆盖'} ${task.cacheRead?.eligibleCalls??0}/${task.calls}。</p>`+
    html`<p>${task.incomplete} 次请求缺少完整用量。已观测数为已知小计；缓存、推理是细分项，不能重复相加。费用未知，沿用原有预算结算。</p><details><summary>会话与项目累计</summary><p>本对话：${value.session.calls} 次请求；输入 ${number(value.session.inputTokens)} / 输出 ${number(value.session.outputTokens)} Token；${value.session.incomplete} 次不完整。</p><p>本项目 ApiX API：${value.project.calls} 次请求；输入 ${number(value.project.inputTokens)} / 输出 ${number(value.project.outputTokens)} Token；${value.project.incomplete} 次不完整。</p><p>外部 CLI 用量未知；升级前的历史调用不补造。</p></details><details><summary>当前任务最近 ${value.recent.length} 次请求（最多 ${value.historyLimit} 次）</summary>`+
    (value.recent.length?value.recent.map(r=>html`<article class="token-usage-record"><strong>${purposes[String(r.purpose)]??r.purpose}</strong><p>${r.provider} / ${r.model} · 第 ${r.attempt} 次 · ${r.status==='completed'?'完成':r.status==='failed'?'失败':'待确认'}</p><p>输入 ${number(r.inputTokens)} / 输出 ${number(r.outputTokens)} Token · 缓存读取 ${number(r.cachedInputTokens)} Token · ${r.usageComplete?'用量完整':'用量不完整'} · ${number(r.durationMs)} ms</p><small>${r.createdAt}</small>`+usageDetailsView(r.usageDetails)+requestDiagnosticView(r.requestDiagnostics)+html`</article>`).join(''):html`<p>暂无请求记录；供应商未提供的用量显示未知。</p>`)+
    html`</details><p class="assistant-system-note">请求正文估算累计 ${number(task.estimatedPromptTokens)} Token（UTF-8 字节÷3，不含传输层系统提示）；此估算不作为实际用量或费用。</p>`;
}
