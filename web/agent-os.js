import {launchFetch, mountLaunchControls} from './dist/web/launch-controls.js';
mountLaunchControls();
import {mountProjectDecisions} from './dist/web/project-decisions.js';
import {filesController} from './dist/web/assistant.js';
import {askToLeave, createProjectSelection} from './dist/web/project-selection.js';
import {mountTeamRoles} from './dist/web/team-roles.js';
import {systemMessage} from './dist/web/display-terms.js';
import {mountProjectOrganizer, pinnedFirst} from './dist/web/project-organizer.js';
import {mountSessionTools, sessionAccess, turnMessage} from './dist/web/session-tools.js';
import {mountExternalAgents} from './dist/web/external-agents.js';
import {mountActivity} from './dist/web/activity-insights.js';
import {mountAgentCenter} from './dist/web/agent-center.js';
import {mountAgentNavigator} from './dist/web/agent-navigator.js';
import {html, escapeHtml} from './dist/web/html.js';
import './dist/web/agent-run-view.js';
import {showTaskEvents} from './dist/web/task-events.js';
import {mountWorkspaceShell} from './dist/web/workspace-shell.js';
import {draftStore, externalDraftId, workspaceStateStore} from './dist/web/workspace-continuity.js';
import {mountTaskFeedback} from './dist/web/task-feedback.js';
import {mountDirectChat} from './dist/web/direct-chat.js';
import {mountAboutDialog} from './dist/web/about-dialog.js';
const $ = (selector) => document.querySelector(selector);
const $$ = (selector) => [...document.querySelectorAll(selector)];
const icon = (name) => html`<svg class="icon" aria-hidden="true"><use href="#icon-${name}"/></svg>`;
const time = (value) => value ? new Date(value).toLocaleString("zh-CN") : "—";
const names = { pi: "Pi", codex: "Codex CLI", omp: "Oh My Pi", amp: "Amp", antigravity: "Antigravity" };
const labels = { planned: "已生成计划", queued: "排队中", blocked: "已阻塞", awaiting_approval: "等待启动审批", running: "运行中", stopping: "停止请求中", completed: "已完成", cancelled: "已停止", failed: "失败", unknown: "状态未知", rejected: "已拒绝", accepted: "已验收", needs_revision: "未通过验收" };

let data = { plans: [], projects: [], conversations: [], profiles: [], memories: [], directorThreads: [], directorMessages: [], directorProposals: [], tasks: [], taskImports: [], runs: [], approvals: [], events: [], artifacts: [], runtimes: [], employees: [], agentConnections: [], dependencies: [], workspaces: [], departments: [], repositories: [], packs: [], meetings: [], meetingItems: [], sharedArtifacts: [], integrations: [], mailboxes: [], messages: [], messageEvents: [], messageAttempts: [], messageArtifacts: [], locks: [] };
let selectedProjectId = localStorage.getItem("apix.selectedProject") ?? null;
let selectedConversationId = selectedProjectId ? (workspaceStateStore.get(selectedProjectId).externalConversationId || localStorage.getItem("apix.selectedConversation") || null) : (localStorage.getItem("apix.selectedConversation") ?? null);
let selectedTaskId = null;
let selectedDetails = null;
let directChat = null;
let externalScrollRestoredFor = null;
let lastRenderedConversationId = null;
let profileLoadedProjectId = null;
let memoryResults = null;
let renderedProposalKey = null;
let directorSending = false;
let currentPage = "assistant";
let editing = null;
let toastTimer;
let messageStream = null;
let streamProjectId = null;
const localKey = "apix.settings.v1";
let settings;
try { settings = JSON.parse(localStorage.getItem(localKey)) ?? {}; } catch { settings = {}; }
settings.skills ??= [];
settings.mcps ??= [];
const saveSettings = () => localStorage.setItem(localKey, JSON.stringify(settings));

async function api(path, body) {
  const response = await launchFetch(path, body === undefined ? {} : { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  const value = await response.json();
  if (!response.ok) throw new Error(systemMessage(value.error ?? `HTTP ${response.status}`));
  return value;
}
function toast(message) {
  $(".toast.show")?.classList.remove("show");
  const element = $(".session-tools[open] .toast") ?? $("#agent-center[open] .toast") ?? $("#toast");
  element.textContent = message; element.classList.add("show");
  clearTimeout(toastTimer); toastTimer = setTimeout(() => element.classList.remove("show"), 3500);
}
function setFormBusy(form, busy) {
  form.setAttribute("aria-busy", String(busy));
  for (const button of form.querySelectorAll("button")) {
    if (busy && !button.disabled) { button.disabled = true; button.dataset.formBusy = "true"; }
    else if (!busy && button.dataset.formBusy) { button.disabled = false; delete button.dataset.formBusy; }
  }
}
async function withFormBusy(form, action) {
  if (form.getAttribute("aria-busy") === "true") return;
  setFormBusy(form, true);
  try { return await action(); }
  finally { setFormBusy(form, false); if(form.id==='chat-form') renderConversations(); }
}
function onBusySubmit(selector, action) {
  $(selector).addEventListener("submit", event => {
    event.preventDefault();
    const form = event.currentTarget;
    void withFormBusy(form, () => action(form));
  });
}
function confirmAction(title, message) {
  return new Promise((resolve) => {
    const dialog = $("#confirm-dialog");
    $("#confirm-title").textContent = title;
    $("#confirm-message").textContent = message;
    const finish = (accepted) => {
      dialog.close();
      $("#confirm-accept").removeEventListener("click", accept);
      $("#confirm-cancel").removeEventListener("click", cancel);
      $("#confirm-close").removeEventListener("click", cancel);
      dialog.removeEventListener("cancel", escape);
      resolve(accepted);
    };
    const accept = () => finish(true);
    const cancel = () => finish(false);
    const escape = (event) => { event.preventDefault(); finish(false); };
    $("#confirm-accept").addEventListener("click", accept);
    $("#confirm-cancel").addEventListener("click", cancel);
    $("#confirm-close").addEventListener("click", cancel);
    dialog.addEventListener("cancel", escape);
    dialog.showModal();
  });
}
function project() { return data.projects.find((item) => item.id === selectedProjectId); }
function task() { return data.tasks.find((item) => item.id === selectedTaskId); }
function runFor(taskId) { return data.runs.find((item) => item.task_id === taskId); }
const navigation = $("#main-navigation");
const navigationToggle = $("#navigation-toggle");
const compactNavigation = matchMedia("(max-width: 767px)");
function setNavigation(open, restoreFocus = false) {
  const expanded = compactNavigation.matches && open;
  document.body.toggleAttribute("data-navigation-open", expanded);
  navigation.inert = compactNavigation.matches && !expanded;
  $("#main-content").inert = expanded;
  $(".workspace-toolbar").inert = expanded;
  $("#assistant-menu")?.setAttribute("aria-expanded", String(expanded));
  navigationToggle.setAttribute("aria-expanded", String(expanded));
  navigationToggle.setAttribute("aria-label", expanded ? "关闭导航" : "打开导航");
  $("#navigation-backdrop").hidden = !expanded;
  // 对话页合并顶栏后全局顶栏被隐藏，焦点还原改落在可见的会话内菜单按钮上。
  if (restoreFocus) visibleNavigationToggle().focus();
}
function visibleNavigationToggle() {
  const assistantMenu = document.querySelector("#assistant-menu");
  // 对话页隐藏全局顶栏后，按钮自身的 display 仍是 grid，需用 checkVisibility 连祖先一起判定，
  // 否则会把焦点还原到不可见的 #navigation-toggle 上造成焦点丢失。
  if (assistantMenu && !navigationToggle.checkVisibility() && assistantMenu.checkVisibility()) return assistantMenu;
  return navigationToggle;
}
navigationToggle.addEventListener("click", () => {
  const open = !document.body.hasAttribute("data-navigation-open");
  setNavigation(open);
  if (open) navigation.querySelector("button")?.focus();
});
function dismissNavigation() {
  if (document.body.hasAttribute("data-navigation-open")) setNavigation(false, true);
}
$("#sidebar-close").addEventListener("click", dismissNavigation);
$("#navigation-backdrop").addEventListener("click", dismissNavigation);
document.addEventListener("keydown", event => {
  if (!document.body.hasAttribute("data-navigation-open")) return;
  if (document.querySelector("dialog[open]")) return;
  if (event.key === "Escape" && navigation.querySelector(".sidebar-bottom details[open]")) return;
  if (event.key === "Escape") { event.preventDefault(); setNavigation(false, true); }
  if (event.key === "Tab") {
    const controls = [...navigation.querySelectorAll("button, a, summary, input, select, textarea")].filter(element => element.tabIndex >= 0 && !element.matches(":disabled") && !element.closest("[hidden], [inert]") && element.checkVisibility({visibilityProperty:true, opacityProperty:true}));
    const first = controls[0], last = controls.at(-1);
    const index = controls.indexOf(document.activeElement);
    if (event.shiftKey && index <= 0) { event.preventDefault(); last?.focus(); }
    else if (!event.shiftKey && (index < 0 || document.activeElement === last)) { event.preventDefault(); first?.focus(); }
  }
});
compactNavigation.addEventListener("change", () => setNavigation(false));
setNavigation(false);
function go(page) {
  if (page === "director") page = "coordinator";
  currentPage = page;
  if(page==='memory') decisionsPanel(true,true);
  $$(".page").forEach((item) => item.classList.toggle("active-page", item.id === `page-${page}`));
  $$(".nav-item").forEach((item) => item.classList.toggle("active", item.dataset.pageTarget === page));
  $$(".nav-item").forEach(item => { if (item.dataset.pageTarget === page) item.setAttribute("aria-current", "page"); else item.removeAttribute("aria-current"); });
  $$("[data-mode-jump]").forEach(btn => {
    const active = btn.dataset.modeJump === page;
    btn.classList.toggle("is-active", active);
    btn.setAttribute("aria-pressed", String(active));
  });
  if (document.body.hasAttribute("data-navigation-open")) { setNavigation(false, true); }
  // 设置页有自己的分区导航，收起侧栏的对话历史，聚焦当前分区。
  const sidebarHistory = $("#sidebar-history");
  if (sidebarHistory) sidebarHistory.hidden = page === "settings";
  const pageTitle = { assistant: "对话", settings: "应用与协作设置", overview: "管理总览", coordinator: "协作进度", "flow-builder": "工作流编排", workspace: "外部直聊", director: "Director", missions: "运行记录", employee: "运行时连接", memory: "项目记忆", knowledge:"知识库与工具安全", projects: "项目管理", resources: "Skills 与 MCP" }[page] ?? "工作区";
  $("#breadcrumb-page").textContent = pageTitle;
  document.title = `${pageTitle} · ApiX`;
  const popover = $("#sidebar-more-popover");
  if (popover && popover.open) popover.open = false;
  document.dispatchEvent(new CustomEvent("apix:page", { detail: page }));
}
let refreshing=false;let snapshotETag='';let refreshPending=Promise.resolve();
function refresh() {
  if(refreshing)return refreshPending;refreshing=true;
  refreshPending=(async()=>{
  try {
    const response=await fetch('/api/snapshot',{headers:snapshotETag?{'If-None-Match':snapshotETag}:{}});
    if(response.status!==304){if(!response.ok)throw new Error(`HTTP ${response.status}`);data=await response.json();snapshotETag=response.headers.get('ETag') ?? '';}
    if (!data.projects.some((item) => item.id === selectedProjectId)) {
      if (filesController.hasDirty()) {
        publishSnapshot();
        return true;
      }
      selectedProjectId = data.projects[0]?.id ?? null;
      if (selectedProjectId) localStorage.setItem("apix.selectedProject", selectedProjectId);
      else localStorage.removeItem("apix.selectedProject");
      selectedConversationId = selectedProjectId ? (workspaceStateStore.get(selectedProjectId).externalConversationId || null) : null;
    }
    if (selectedConversationId && !data.conversations.some((item) => item.id === selectedConversationId && item.project_id === selectedProjectId)) {
      selectedConversationId = null;
      if (selectedProjectId) workspaceStateStore.patch(selectedProjectId, {externalConversationId: ""});
    }
    if (selectedConversationId) {
      localStorage.setItem("apix.selectedConversation", selectedConversationId);
      if (selectedProjectId) workspaceStateStore.patch(selectedProjectId, {externalConversationId: selectedConversationId});
    } else localStorage.removeItem("apix.selectedConversation");
    const conversationTasks = selectedConversationId ? data.tasks.filter(item=>item.project_id === selectedProjectId && item.conversation_id === selectedConversationId) : [];
    if (!conversationTasks.some(item=>item.id === selectedTaskId)) selectedTaskId = conversationTasks[0]?.id ?? null;
    const requestedTask = selectedTaskId;
    const details = requestedTask && currentPage === "workspace" ? await api(`/api/tasks/${requestedTask}/details`) : null;
    if (requestedTask === selectedTaskId) selectedDetails = details;
    publishSnapshot();
    return true;
  } catch (error) { document.dispatchEvent(new Event("apix:snapshot-error")); toast(`本地服务不可用：${error.message}`); }
  finally{refreshing=false;}
  })();return refreshPending;
}
function publishSnapshot() {
  if (selectedProjectId !== streamProjectId) {
    messageStream?.close();
    streamProjectId = selectedProjectId;
    messageStream = selectedProjectId ? new EventSource(`/api/events/stream?projectId=${encodeURIComponent(selectedProjectId)}&agentId=apix-director`) : null;
    if (messageStream) for (const eventName of ["message.created", "message.delivered", "message.acknowledged", "message.completed", "message.failed", "message.expired", "message.retry_scheduled", "message.artifact_attached", "director.intercepted", "lock.acquired", "lock.released", "agent.status"]) messageStream.addEventListener(eventName, () => {
      void refresh();
      document.dispatchEvent(new Event('apix:collaboration-change'));
    });
  }
  render();
  document.dispatchEvent(new CustomEvent("apix:snapshot", { detail: { data: {...data, employees:data.agentConnections}, projectId: selectedProjectId ?? "" } }));
}
function render() { renderProjects(); renderAgents(); renderTasks(); renderPlans(); renderDirector(); renderConversations(); renderWorkspace(); renderSettings(); renderCollaboration(); renderMemory(); renderMessageSupervision(); }
function renderMessageSupervision() {
  const messages = data.messages.filter((item) => item.project_id === selectedProjectId).slice(0, 50);
  const locks = data.locks.filter((item) => item.project_id === selectedProjectId);
  $("#mailbox-summary").textContent = `${messages.filter((item) => ["queued", "delivered", "processing"].includes(item.status)).length} 条待处理 · ${messages.filter((item) => item.status === "rejected").length} 条已拦截 · ${locks.length} 个锁`;
  $("#agent-message-list").innerHTML = messages.map((item) => {
    const attachment = data.messageArtifacts.find((entry) => entry.message_id === item.id);
    return html`<article class="collab-line"><strong>${data.employees.find((employee) => employee.id === item.from_agent)?.name ?? item.from_agent} → ${data.employees.find((employee) => employee.id === item.to_agent)?.name ?? item.to_agent}</strong><span>${item.type} · ${item.status} · ${time(item.created_at)} · 重试 ${item.retry_count}/${item.max_retries} · ${item.payload_bytes} 字节</span><p>${typeof item.payload === "string" ? item.payload.slice(0, 300) : JSON.stringify(item.payload).slice(0, 300)}</p><small>关联 ${item.correlation_id?.slice(0, 8)} · ${item.error ?? "无拦截原因"}${attachment ? ` · 交付物 ${attachment.artifact_id.slice(0, 8)}` : ""}</small>` + (["queued", "delivered", "processing"].includes(item.status) ? html`<button class="text-action danger" data-reject-message="${item.id}">Director 拦截</button>` : "") + html`</article>`;
  }).join("") || html`<div class="empty-card">当前项目暂无角色消息。</div>`;
  $("#agent-lock-list").innerHTML = locks.map((item) => html`<div class="collab-line"><strong>${item.resource_type} · ${item.resource_key}</strong><span>持有者 ${data.employees.find((employee) => employee.id === item.owner_agent_id)?.name ?? item.owner_agent_id} · 到期 ${time(item.expires_at)}</span><button class="text-action danger" data-release-lock="${item.id}">强制释放</button></div>`).join("") || html`<div class="empty-card">暂无资源锁。</div>`;
}
function renderPlans() {
  $("#plan-board").innerHTML = data.plans.filter((plan) => plan.project_id === selectedProjectId).map((plan) => {
    const tasks = data.tasks.filter((item) => item.plan_id === plan.id);
    const fromDirector = data.directorProposals.some((proposal) => proposal.plan_id === plan.id);
    const canApproveAll = fromDirector && tasks.length > 0 && tasks.every((item) => item.kind === "work" && item.status === "awaiting_approval" && data.approvals.some((approval) => approval.task_id === item.id && approval.status === "pending"));
    const canCancelPending = fromDirector && tasks.some((item) => item.kind === "work" && ["awaiting_approval", "queued", "blocked"].includes(item.status));
    const steps = tasks.map((item, index) => {
      const dependency = data.dependencies.find((entry) => entry.task_id === item.id);
      const approval = data.approvals.find((entry) => entry.task_id === item.id);
      return html`<div class="plan-step"><span class="step-number">${index + 1}</span><div><strong>${item.prompt}</strong><p>${item.employee_name ?? "未匹配"} · ${labels[item.status] ?? item.status}${dependency ? ` · 依赖 ${dependency.depends_on_id.slice(0, 8)}` : " · 根任务"}</p></div>` + (["awaiting_approval", "queued"].includes(item.status) ? html`<button class="text-action" data-edit-plan-task="${item.id}">修改步骤</button>` : "") + (item.status === "awaiting_approval" && approval?.status === "pending" ? html`<button class="text-action" data-plan-approve="${approval.id}">批准</button>` : item.status === "queued" ? html`<span class="type-label">等待前置任务</span>` : "") + html`</div>`;
    }).join("");
    return html`<article class="plan-card"><div class="plan-head"><div><span class="card-kicker">${plan.project_name}</span><h2>${plan.goal.slice(0, 140)}</h2></div><span class="mission-status status-${plan.derived_status}">${labels[plan.derived_status] ?? plan.derived_status}</span></div><div class="mission-actions">` + (canApproveAll ? html`<button class="primary-button" data-approve-plan="${plan.id}">审查并批准整份计划</button>` : "") + (canCancelPending ? html`<button class="outline-button" data-cancel-plan="${plan.id}">取消未启动步骤</button>` : "") + html`</div><div class="plan-steps">` + (steps) + html`</div></article>`;
  }).join("") || html`<div class="empty-card">还没有计划。先主对话并检查提案。</div>`;
}
function renderDirector() {
  const current = project();
  $("#director-project-name").textContent = current ? `当前项目：${current.name}。可以持续补充约束并要求 ApiX 重新规划。` : "先选择项目，再主对话。";
  const thread = data.directorThreads.find((item) => item.project_id === selectedProjectId);
  const messages = data.directorMessages.filter((item) => item.thread_id === thread?.id).slice(-30);
  $("#director-messages").innerHTML = messages.map((item) => html`<article class="director-message ${item.role}"><strong>${item.role === "user" ? "你" : "ApiX"}</strong><p>${item.content}</p><small>${item.status === "processing" ? "整理中" : item.status === "failed" ? "中断" : time(item.created_at)}</small></article>`).join("") || html`<div class="empty-card">告诉 ApiX 你的目标和约束，它会整理一份可修改的协作提案。</div>`;
  const proposal = data.directorProposals.find((item) => item.thread_id === thread?.id);
  const key = proposal ? `${proposal.id}:${proposal.version}:${proposal.status}` : `empty:${selectedProjectId}`;
  if (key === renderedProposalKey) return;
  renderedProposalKey = key;
  if (!proposal) { $("#director-proposal").innerHTML = ""; return; }
  if (proposal.status === "approved") { $("#director-proposal").innerHTML = html`<div class="surface-card"><h2>已创建协作计划</h2><p>计划 ${proposal.plan_id?.slice(0, 8)} 已进入看板。你仍可修改未启动的步骤，每个 Run 需要单独批准。</p></div>`; return; }
  const employees = data.employees.filter((item) => item.enabled && data.runtimes.some((runtime) => runtime.id === item.runtime && runtime.available && runtime.managed));
  $("#director-proposal").innerHTML = html`<form id="director-proposal-form" class="surface-card stacked-form" data-proposal-id="${proposal.id}" data-version="${proposal.version}"><div class="block-header"><div><h2>ApiX 的协作提案</h2><p>编辑目标、步骤、角色和依赖后保存，或直接创建待审批计划。</p></div><span class="type-label">草案 v${proposal.version}</span></div><label>目标<textarea name="goal" required maxlength="20000">${proposal.goal}</textarea></label><div class="director-step-list">` + (proposal.steps.map((step, index) => html`<div class="director-step"><strong>步骤 ${index + 1}</strong><label>任务<textarea data-proposal-prompt="${index}" required maxlength="20000">${step.prompt}</textarea></label><label>角色<select data-proposal-employee="${index}" required><option value="">选择角色</option>` + (employees.map((employee) => html`<option value="${employee.id}" ${employee.id === step.employeeId ? "selected" : ""}>${employee.name} · ${employee.role}</option>`).join("")) + html`</select></label><label>依赖步骤编号（逗号分隔）<input data-proposal-deps="${index}" value="${step.dependsOn.map((value) => value + 1).join(",")}" placeholder="无依赖可并行"></label></div>`).join("")) + html`</div><div class="form-actions"><button class="outline-button" type="button" id="save-director-proposal">保存修改</button><button class="primary-button" type="submit">创建待审批计划</button></div></form>`;
}
function directorProposalValues() {
  const form = $("#director-proposal-form");
  const steps = $$("[data-proposal-prompt]").map((field, index) => ({ prompt: field.value.trim(), employeeId: $(`[data-proposal-employee="${index}"]`).value, dependsOn: $(`[data-proposal-deps="${index}"]`).value.split(/[，,\s]+/).filter(Boolean).map((value) => Number(value) - 1) }));
  return { id: form.dataset.proposalId, version: Number(form.dataset.version), goal: form.elements.goal.value.trim(), steps };
}
function renderProjects() {
  const countNode = $("#sidebar-project-count");
  if (countNode) countNode.textContent = data.projects.length ? String(data.projects.length) : "";
  $("#sidebar-quick-search").hidden = !selectedProjectId;
  const projects = $("#sidebar-projects");
  const historyTitle = $("#sidebar-history .sidebar-group-title span");
  const name = project()?.name;
  historyTitle.textContent = name ? `对话 · ${name}` : "对话";
  historyTitle.title = historyTitle.textContent;
  const projectRows = pinnedFirst(data.projects).map((item) => {
    return html`<button class="sidebar-project ${item.id === selectedProjectId ? "selected" : ""}" data-select-project="${item.id}" aria-pressed="${item.id === selectedProjectId}" title="${item.name}"><svg class="icon" aria-hidden="true"><use href="#icon-folder"/></svg><span class="sidebar-project-name">${item.name}</span></button>`;
  }).join("") || html`<div class="activity-empty">暂无项目</div>`;
  $("#project-grid").innerHTML = data.projects.map((item) => html`<article class="project-card ${item.id === selectedProjectId ? "selected" : ""}"><div class="item-card-top"><span class="project-icon violet">` + (icon("folder")) + html`</span><span class="type-label">已验证目录</span></div><h3 class="item-card-title">${item.name}</h3><p class="item-card-description">${item.description}</p><div class="project-meta">` + (icon("folder")) + html`${item.path}</div><div class="item-card-bottom"><button class="text-action" data-select-project="${item.id}">选择项目</button><button class="text-action" data-edit-project="${item.id}">编辑</button></div></article>`).join("") || html`<div class="empty-card">添加一个已有目录，开始管理任务。</div>`;
  // 轮询期间保留搜索焦点、历史菜单和列表滚动位置。
  if (projects.dataset.rows !== projectRows) {
    projects.dataset.rows = projectRows;
    projects.innerHTML = projectRows;
    positionSidebarHistory();
  }
  const workspaceProject = $("#workspace-project");
  const projectOptions = data.projects.map(item=>html`<option value="${item.id}">${item.name}</option>`).join("");
  if (workspaceProject.innerHTML !== projectOptions) workspaceProject.innerHTML = projectOptions;
  workspaceProject.value = selectedProjectId ?? "";
  workspaceProject.disabled = !data.projects.length;
  const footerProject = $("#sidebar-project-pill-name");
  if (footerProject) footerProject.textContent = project()?.name ?? "项目管理";
}
function renderAgents() {
  $("#runtime-grid").innerHTML = data.agentConnections.map(agent=>html`<article class="resource-card"><div class="item-card-top"><h3 class="item-card-title">${agent.name}</h3><span class="type-label">${agent.backend}</span></div><p class="item-card-description">${agent.available ? "连接可用" : "连接未就绪"}</p><button class="text-action" data-open-employee="${agent.id}">配置连接</button></article>`).join("") + data.runtimes.filter(runtime=>!runtime.managed && runtime.available).map(runtime=>html`<article class="resource-card"><h3 class="item-card-title">${runtime.name}</h3><p>已发现本机应用，暂无会话适配器。</p></article>`).join("");
}
function renderTasks() {
  const status = $("#run-filter").value;
  const groups = {approval:["awaiting_approval"], active:["planned","queued","running","stopping"], attention:["failed","unknown","blocked","needs_revision"], done:["completed","accepted","cancelled","rejected"]};
  const runs = data.tasks.filter(item=>item.project_id === selectedProjectId && (!status || groups[status].includes(item.status)));
  $("#task-list").innerHTML = runs.map((item) => {
    const run = runFor(item.id);
    const approval = data.approvals.find((entry) => entry.task_id === item.id);
    const artifact = run && data.artifacts.find((entry) => entry.run_id === run.id);
    const result = artifact?.content ?? item.result;
    const importEntry = data.taskImports.some((entry) => entry.task_id === item.id)?html`<span class="type-label">ACP 历史续跑</span>`:"";
    return html`<article class="mission-card ${item.id === selectedTaskId ? "selected" : ""}"><div class="mission-head"><div><strong>${item.prompt.slice(0, 110)}</strong><p>${item.project_name} · ${data.conversations.find((entry) => entry.id === item.conversation_id)?.title ?? "计划任务"} · ${item.employee_name ?? names[item.runtime] ?? item.runtime} · ${time(item.created_at)}</p></div><span class="mission-status status-${item.status}">${labels[item.status] ?? item.status}</span></div><div class="mission-meta">${run ? `Run ${run.id.slice(0, 8)} · 来源 ${run.status_source??""} · 可信度 ${{ confirmed: "已确认", observed: "当前观测", unavailable: "不可确认" }[run.status_confidence] ?? "未知"}` : "尚未启动"}</div>` + (item.status === "awaiting_approval" && approval ? html`<div class="mission-actions"><button class="primary-button" data-approve="${approval.id}">审查并启动</button><button class="outline-button" data-reject="${approval.id}">拒绝</button></div>` : "") + (run && ["running", "stopping"].includes(run.status) ? html`<div class="mission-actions"><button class="outline-button" data-stop="${run.id}" ${run.status === "stopping" ? "disabled" : ""}>${run.status === "stopping" ? "等待停止确认" : "请求停止"}</button></div>` : "") + (result ? html`<details class="mission-result"><summary>${item.status === "failed" ? "查看失败原因" : "查看交付物"}</summary><pre>${result}</pre></details>` : "") + (item.status === "completed" ? html`<div class="mission-actions"><button class="primary-button" data-accept="${item.id}">验收通过</button><button class="outline-button" data-revise="${item.id}">需要修改</button></div>` : "") + html`</div><div class="mission-actions"><button class="text-action" data-open-task="${item.id}">查看对话与事件</button>` + importEntry + html`</div></article>`;
  }).join("") || html`<div class="empty-card">${!selectedProjectId ? "请先选择项目。" : status ? "没有此状态的任务。" : "当前项目还没有运行记录。"}</div>`;
}
$("#run-filter").addEventListener("change", renderTasks);
function canStartSession(agent) {
  return agent.id.startsWith("runtime:") && agent.available && agent.backend !== "acp";
}
const chatRecoveryAssess = new Map();
let chatRecoveryLoading = false;
function ensureChatRecoveryBar() {
  let bar = document.getElementById("chat-recovery-banner");
  if (!bar && $("#chat-form")) {
    bar = document.createElement("section");
    bar.id = "chat-recovery-banner";
    bar.className = "chat-recovery-banner";
    bar.setAttribute("role", "region");
    bar.setAttribute("aria-label", "上次运行异常恢复");
    bar.hidden = true;
    $("#chat-form").before(bar);
  }
  return bar;
}
async function refreshChatAssessment(taskId) {
  if (chatRecoveryLoading) return;
  chatRecoveryLoading = true;
  try {
    const response = await fetch("/api/tasks/" + encodeURIComponent(taskId) + "/recovery-state");
    const data = await response.json().catch(() => null);
    if (response.ok && data) chatRecoveryAssess.set(taskId, data);
  } catch {} finally { chatRecoveryLoading = false; }
  renderConversations();
}
function renderChatRecoveryBanner(latestTask) {
  const bar = ensureChatRecoveryBar();
  if (!bar) return;
  if (!latestTask || (latestTask.status !== "unknown" && latestTask.status !== "stopping")) {
    bar.hidden = true;
    bar.dataset.taskId = "";
    bar.innerHTML = "";
    return;
  }
  bar.hidden = false;
  const cached = chatRecoveryAssess.get(latestTask.id);
  const assessment = cached && cached.status === latestTask.status
    ? cached.stopAssessment
    : "上一次运行在服务重启或异常后未拿到退出确认，已暂时锁定本对话的新发送，避免两个进程同时改文件。系统不会仅凭失联假定进程停止。";
  const escText = escapeHtml;
  bar.innerHTML = '<div class="chat-recovery-banner-head"><strong>上次运行状态待确认 · 对话暂时不能发新消息</strong><span class="chat-recovery-tag">' + (latestTask.status === "unknown" ? "状态未知" : "正在停止") + '</span></div>'
    + '<p class="chat-recovery-note">' + escText(assessment) + '</p>'
    + '<p class="chat-recovery-sub">处理完成后无需刷新页面即可继续发送；未投递的旧消息不会重放。</p>'
    + '<div class="chat-recovery-actions">'
    + '<button type="button" class="primary-button" data-chat-rec="verify" data-task-id="' + escText(latestTask.id) + '">核实状态</button>'
    + '<button type="button" class="outline-button" data-chat-rec="stop" data-task-id="' + escText(latestTask.id) + '">确认已停止并解锁对话</button>'
    + '<button type="button" class="outline-button" data-chat-rec="retry" data-task-id="' + escText(latestTask.id) + '">重试本轮</button>'
    + '<button type="button" class="outline-button" data-chat-rec="abandon" data-task-id="' + escText(latestTask.id) + '">放弃本轮</button>'
    + '<button type="button" class="text-action" data-chat-rec="board" data-task-id="' + escText(latestTask.id) + '">去任务看板处理</button>'
    + '</div>';
  if (bar.dataset.taskId !== latestTask.id) {
    bar.dataset.taskId = latestTask.id;
    void refreshChatAssessment(latestTask.id);
  }
}
async function runChatRecovery(kind, taskId) {
  const latest = data.tasks.find(item => item.id === taskId);
  if (!latest) return toast("找不到对应任务");
  if (kind === "board") {
    document.dispatchEvent(new CustomEvent("apix:board-select-task", {detail: {taskId, projectId: latest.project_id}}));
    return;
  }
  if (kind !== "verify") {
    const msg = kind === "stop"
      ? "请先人工确认原进程已不再运行（系统不会仅凭失联假定停止，也不会按 PID 强杀）。确认后任务安全结束并退入历史，对话立即解锁。"
      : kind === "retry"
        ? "重试将按当前权限与工作区检查创建接续任务。若原进程状态未知，确认即表示你已确认原进程已停止。"
        : "放弃后本轮标记为已取消并移入历史归档，关联提醒同步消退。若原进程状态未知，确认即表示已核实原进程已停止。";
    const ok = await confirmAction(kind === "stop" ? "确认已停止并解锁" : kind === "retry" ? "确认重试本轮" : "确认放弃本轮", msg);
    if (!ok) return;
  }
  const action = kind === "stop" ? "confirm-stopped" : kind;
  try {
    const result = await api("/api/tasks/" + encodeURIComponent(taskId) + "/recovery-action", {
      action,
      ...(kind !== "verify" ? {confirmedStopped: true} : {}),
    });
    chatRecoveryAssess.delete(taskId);
    document.dispatchEvent(new CustomEvent("apix:decision-gates-changed"));
    toast(result.message || "已处理");
    await refresh();
    if (kind === "stop" || result.conversationId) {
      if (result.conversationId && result.conversationId !== selectedConversationId) selectConversation(result.conversationId);
      $("#chat-input")?.focus();
    }
  } catch (error) {
    toast(error.message || String(error));
    renderConversations();
  }
}
document.addEventListener("click", async event => {
  const btn = event.target?.closest?.("[data-chat-rec]");
  if (btn?.dataset.chatRec) { void runChatRecovery(btn.dataset.chatRec, btn.dataset.taskId); return; }
  const dialogBtn = event.target?.closest?.("[data-task-dialog-board]");
  if (dialogBtn?.dataset.taskDialogBoard) {
    if (!await selectProject(dialogBtn.dataset.projectId)) return;
    $("#task-details-dialog")?.close();
    document.dispatchEvent(new CustomEvent("apix:board-select-task", {detail: {taskId: dialogBtn.dataset.taskDialogBoard, projectId: dialogBtn.dataset.projectId}}));
  }
});

function renderConversations() {
  if (directChat) return directChat.renderSidebar();
  return renderLegacyConversations();
}
function renderLegacyConversations() {
  const conversations = data.conversations.filter(item=>item.project_id === selectedProjectId);
  const latest = new Map();
  for (const item of data.tasks) if (item.conversation_id && !latest.has(item.conversation_id)) latest.set(item.conversation_id,item);
  $("#conversation-name").textContent = conversations.find(item=>item.id === selectedConversationId)?.title ?? "新会话";
  $("#conversation-list").innerHTML = conversations.map(item=>{
    const recent = latest.get(item.id);
    return html`<div class="conversation-pill ${item.id === selectedConversationId ? "selected" : ""}"><button data-select-conversation="${item.id}" aria-pressed="${item.id === selectedConversationId}"><strong>${item.title}</strong><span>${recent ? `${recent.employee_name ?? recent.runtime} · ${labels[recent.status] ?? recent.status}` : "尚未提交"} · ${item.task_count} 轮</span></button><button class="text-action" data-rename-conversation="${item.id}" aria-label="重命名 ${item.title}">编辑</button></div>`;
  }).join("");
  const recent = latest.get(selectedConversationId);
  const select = $("#session-agent");
  const bound = data.agentConnections.find(agent=>agent.id === recent?.employee_id);
  const candidates = recent ? (bound ? [bound] : []) : data.agentConnections.filter(canStartSession);
  const options = recent && !bound ? html`<option value="">${recent.employee_name ?? recent.runtime}</option>` : (!recent ? html`<option value="">${candidates.length ? "选择外部 Agent" : "暂无可用的外部 Agent，请检查接入"}</option>` : "") + candidates.map(agent=>html`<option value="${agent.id}">${agent.name}</option>`).join("");
  const sameProject = select.dataset.project === selectedProjectId;
  if (!sameProject || select.innerHTML !== options) {
    const previous = sameProject ? select.value : '';
    select.dataset.project = selectedProjectId ?? '';
    select.innerHTML = options;
    if (!recent && candidates.some(agent=>agent.id === previous)) select.value = previous;
  }
  select.disabled = !!recent || !selectedProjectId || !candidates.length;
  const imported = recent && data.taskImports.some(entry=>entry.task_id === recent.id);
  const access = sessionAccess(data,selectedProjectId,select.value);
  const unavailable = recent && (!bound?.available || (bound.backend === "acp" && !imported));
  const status = $("#session-agent-status");
  const latestTurnTask = selectedConversationId ? data.tasks.find(item => item.project_id === selectedProjectId && item.conversation_id === selectedConversationId) : null;
  const lockedByPrevious = latestTurnTask && (latestTurnTask.status === "unknown" || latestTurnTask.status === "stopping");
  status.textContent = !selectedProjectId ? "请先选择项目" : lockedByPrevious ? (latestTurnTask.status === "unknown" ? "上次运行状态未知 · 请先在下方恢复卡确认已停止（暂不能发送新消息）" : "上一轮正在停止确认中 · 请稍候或处理恢复卡") : unavailable ? "此连接当前无法直接提交新一轮" : access.label;
  renderChatRecoveryBanner(latestTurnTask);
  if (imported) {
    const badge = document.createElement('span');
    badge.textContent = '已导入 ACP 会话';
    status.prepend(badge, ' · ');
  }
  const submit = $("#chat-form .send-button");
  submit.disabled = !selectedProjectId || !!unavailable || !access.enabled || !!lockedByPrevious || $("#chat-form").getAttribute('aria-busy')==='true';
}
const decisionsPanel=mountProjectDecisions($('#project-decisions'),api,()=>selectedProjectId);
function renderMemory() {
  decisionsPanel(currentPage==='memory');
  const current = project();
  $("#memory-project-name").textContent = current ? `${current.name} · 统一项目记忆，候选内容确认后才默认召回。` : "请先选择项目。";
  const profile = data.profiles.find((item) => item.project_id === selectedProjectId);
  if (profileLoadedProjectId !== selectedProjectId) {
    const form = $("#profile-form");
    for (const key of ["summary", "goals", "constraints", "decisions"]) form.elements[key].value = profile?.[key] ?? "";
    profileLoadedProjectId = selectedProjectId;
  }
  $("#profile-version").textContent = `版本 ${profile?.version ?? 0}`;
  const select = $("#memory-task-select");
  const previousTask = select.value;
  const tasks = data.tasks.filter((item) => item.project_id === selectedProjectId);
  select.innerHTML = html`<option value="">选择来源任务</option>` + tasks.map((item) => html`<option value="${item.id}">${item.prompt.slice(0, 80)}</option>`).join("");
  if (tasks.some((item) => item.id === previousTask)) select.value = previousTask;
  const records = (memoryResults === null ? data.memories.filter((item) => item.project_id === selectedProjectId) : memoryResults).filter(n=>(!$('#memory-updated-filter').value||n.updated_at.slice(0,10)>=$('#memory-updated-filter').value)&&['status','source','scope'].every(key=>!$('#memory-'+key+'-filter').value||n[key]===$('#memory-'+key+'-filter').value));
  $("#memory-list").innerHTML = records.map((item) => html`<article class="memory-card"><div class="memory-card-top"><span class="type-label">${item.scope === "task" ? "任务" : "项目"} · ${item.category}</span><span>${time(item.updated_at)}</span></div><h3>${item.title}</h3><small>${item.source} · ${item.status} · v${item.version}</small><p>${item.content}</p>` + (item.source === "director" ? html`<small>来源：ApiX 主对话 · ${data.directorMessages.find((message) => message.id === item.source_message_id)?.content.slice(0, 120) ?? "用户原话"}</small>` : "") + (item.task_id ? html`<small>来源任务：${tasks.find((task) => task.id === item.task_id)?.prompt.slice(0, 100) ?? item.task_id}</small>` : "") + html`<div class="memory-actions"><button class="text-action" data-memory-state="${item.id}" data-disabled="${item.status==='active'}">${item.status==='candidate'?'确认记忆':item.status==='active'?'停用':'启用'}</button><button class="text-action" data-edit-memory="${item.id}">编辑</button><button class="text-action danger" data-delete-memory="${item.id}">删除</button></div></article>`).join("") || html`<div class="empty-card">${memoryResults === null ? "当前项目还没有记忆。" : "没有匹配的记忆。"}</div>`;
}
function renderWorkspace() {
  if (directChat) return directChat.renderMain();
  return renderLegacyWorkspace();
}
function renderLegacyWorkspace() {
  const selected = task();
  const events = selected && selectedDetails?.task.id === selected.id ? [...selectedDetails.events].reverse() : [];
  const tasks = selectedConversationId ? data.tasks.filter(item=>item.project_id === selectedProjectId && item.conversation_id === selectedConversationId).reverse() : [];
  const scroll = $("#chat-scroll");
  const isNewConversationView = selectedConversationId !== lastRenderedConversationId;
  const nearBottom = scroll.scrollHeight - scroll.scrollTop - scroll.clientHeight < 100 || isNewConversationView;
  $("#message-count").textContent = String(tasks.length);
  $("#activity-count").textContent = String(events.length).padStart(2, "0");
  $("#chat-list").innerHTML = tasks.length ? renderSessionRows(tasks) : html`<div class="chat-empty"><h3>新会话</h3><p>${selectedProjectId ? "选择外部 Agent，提交第一轮任务。" : "先在侧栏选择或添加项目。"}</p></div>`;
  $("#activity-list").innerHTML = events.map((item) => html`<div class="activity-item"><span class="activity-icon tool">` + (icon(item.kind.includes("tool") ? "terminal" : "clock")) + html`</span><div class="activity-main"><div class="activity-title-line"><strong>${item.kind}</strong><time>${time(item.created_at)}</time></div><p>${summary(item)}</p><div class="activity-file">${item.source}</div></div></div>`).join("") || html`<div class="activity-empty">当前任务暂无 运行事件。</div>`;
  if (selectedProjectId && selectedConversationId && tasks.length && externalScrollRestoredFor !== `${selectedProjectId}:${selectedConversationId}`) {
    const savedTop = workspaceStateStore.getScroll(selectedProjectId, `external:${selectedConversationId}`);
    if (savedTop > 0) scroll.scrollTop = Math.min(savedTop, Math.max(0, scroll.scrollHeight - scroll.clientHeight));
    else if (nearBottom) scroll.scrollTop = scroll.scrollHeight;
    externalScrollRestoredFor = `${selectedProjectId}:${selectedConversationId}`;
  } else if (nearBottom) scroll.scrollTop = scroll.scrollHeight;
  lastRenderedConversationId = selectedConversationId;
}
function renderSessionRows(tasks) {
  return tasks.map((item) => {
    const run = runFor(item.id);
    const approval = data.approvals.find((entry) => entry.task_id === item.id && entry.status === "pending");
    const response = item.result || (item.status === "awaiting_approval" ? "等待你审批启动。" : item.status === "queued" ? (item.queue_reason || "已入队，等待调度。") : item.status === "running" ? "外部 Agent 正在运行，结果将由本地服务记录。" : "暂无交付内容。");
    return html`<article class="chat-row user"><div class="message-body"><div class="message-head"><strong>任务指令</strong><span>${time(item.created_at)}</span></div><div class="message-bubble">${item.prompt}</div></div><span class="message-avatar user-avatar">你</span></article><article class="chat-row assistant"><span class="message-avatar">` + icon("spark") + html`</span><div class="message-body"><div class="message-head"><strong>${item.employee_name ?? names[item.runtime] ?? item.runtime}</strong><span>${labels[item.status] ?? item.status}</span></div><div class="message-bubble">${response}</div><div class="message-footer"><button class="text-action" data-view-task="${item.id}">查看事件</button>`
      + (approval ? html`<button class="text-action" data-approve="${approval.id}">批准启动</button><button class="text-action" data-reject="${approval.id}">拒绝</button>` : "")
      + (run?.status === "running" ? html`<button class="text-action" data-stop="${run.id}">停止运行</button>` : "")
      + (item.status === "completed" ? html`<button class="text-action" data-accept="${item.id}">验收通过</button><button class="text-action" data-revise="${item.id}">需要修改</button>` : "")
      + html`</div></div></article>`;
  }).join("");
}
function summary(event) {
  const value = event.payload;
  return value.text ?? value.message ?? value.toolName ?? value.error ?? (value.status ? `状态：${value.status}` : JSON.stringify(value).slice(0, 160));
}
function renderSettings() {
  $("#top-model-name").textContent = "供应商中心";
  $("#skill-tab-count").textContent = String(settings.skills.length);

  $("#skill-grid").innerHTML = settings.skills.map((item) => html`<article class="resource-card"><div class="item-card-top"><span class="item-icon skill">` + (icon("spark")) + html`</span><button class="toggle ${item.enabled ? "on" : ""}" data-toggle-skill="${item.id}" role="switch" aria-checked="${item.enabled}"></button></div><h3 class="item-card-title">${item.name}</h3><p class="item-card-description">${item.description}</p><div class="item-card-bottom"><span class="type-label">本地配置 · 未注入运行时</span><button class="text-action danger" data-remove-skill="${item.id}">移除</button></div></article>`).join("") || html`<div class="empty-card">暂无 Skill 配置。</div>`;

}
function openEditor(kind, id = null) {
  editing = { kind, id };
  $("#dialog-kicker").textContent = "创建配置";
  if (kind === "plan-task") {
    const item = data.tasks.find((entry) => entry.id === id);
    $("#dialog-kicker").textContent = "执行前调整";
    $("#dialog-title").textContent = "修改计划步骤";
    $("#dialog-fields").innerHTML = html`<p class="form-note">修改后原启动审批失效，需要重新审批。已运行的步骤不能在此修改。</p><label>任务内容<textarea name="prompt" required maxlength="20000">${item.prompt}</textarea></label><label>执行角色<select name="employeeId" required>` + (data.employees.filter((employee) => employee.enabled).map((employee) => html`<option value="${employee.id}" ${employee.id === item.employee_id ? "selected" : ""}>${employee.name} · ${employee.role}</option>`).join("")) + html`</select></label>`;
    $("#editor-dialog").showModal();
    return;
  }
  const existing = kind === "department" ? data.departments.find((item) => item.id === id) : kind === "resume" ? data.tasks.find((item) => item.id === id) : kind === "memory" ? data.memories.find((item) => item.id === id) : kind === "conversation" ? data.conversations.find((item) => item.id === id) : data.projects.find((item) => item.id === id);
  if (existing) { $("#dialog-kicker").textContent = "编辑配置"; $("#dialog-title").textContent = { department: "更换部门经理", resume: "继续未完成任务", project: "编辑项目", memory: "编辑记忆", conversation: "重命名对话" }[kind]; }
  else $("#dialog-title").textContent = { project: "添加项目", skill: "添加 Skill", mcp: "添加 MCP 服务" }[kind];
  const field = (label, name, placeholder = "", value = "") => html`<label>${label}<input name="${name}" required maxlength="500" placeholder="${placeholder}" value="${value}" /></label>`;
  $("#dialog-fields").innerHTML = kind === "project" ? field("项目名称", "name", "ApiX 开发", existing?.name) + field("项目文件夹绝对路径", "path", "E:\\Projects\\ApiX", existing?.path) + html`<button type="button" class="outline-button" data-choose-project-folder>选择文件夹</button>` + (existing ? "" : '<label><input type="checkbox" name="createDirectory">目录不存在时创建目录</label>') + html`<p id="project-editor-error" role="alert"></p><label>描述<input name="description" maxlength="500" value="${existing?.description}" /></label>` : kind === "department" ? field("部门名称", "name", "例如：研发部", existing?.name) + html`<label>经理角色<select name="managerId" required>` + (data.employees.filter((item) => item.enabled).map((item) => html`<option value="${item.id}" ${item.id === existing.manager_id ? "selected" : ""}>${item.name}</option>`).join("")) + html`</select></label>` : kind === "resume" ? html`<p class="form-note">旧进程可能仍有副作用。继续操作会创建一条新的待审批任务，请先核对项目当前状态。</p><label>执行角色<select name="employeeId" required>` + (data.employees.filter((item) => item.enabled).map((item) => html`<option value="${item.id}" ${item.id === existing.employee_id ? "selected" : ""}>${item.name}</option>`).join("")) + html`</select></label><label>补充要求<textarea name="instruction" maxlength="4000" placeholder="例如：先检查已修改文件和测试结果，再继续"></textarea></label>` : kind === "memory" ? field("标题", "title", "", existing?.title) + html`<label>内容<textarea name="content" required maxlength="10000">${existing?.content}</textarea></label>` : kind === "conversation" ? field("对话标题", "title", "", existing?.title) : kind === "skill" ? field("Skill 名称", "name") + field("用途描述", "description") + html`<label>简要指令<textarea name="instructions" maxlength="1000"></textarea></label>` : field("服务名称", "name") + field("用途描述", "description") + html`<label>传输<select name="transport"><option>stdio</option><option>http</option></select></label>` + field("命令或 URL", "target");
  $("#editor-dialog").showModal();
}
async function mutate(path, body) { try { await api(path, body); await refresh(); } catch (error) { toast(error.message); } }
function selectResourceTab(name, focus = false) {
  const selected = $$(".resource-tab").find(item => item.dataset.resourceTab === name);
  if (!selected) return;
  for (const item of $$(".resource-tab")) {
    const active = item === selected;
    item.classList.toggle("active", active);
    item.setAttribute("aria-selected", String(active));
    item.tabIndex = active ? 0 : -1;
  }
  $("#skills-panel").classList.toggle("hidden", name !== "skills");
  $("#mcp-panel").classList.toggle("hidden", name !== "mcp");
  if (focus) selected.focus();
}
$(".resource-tabs").addEventListener("keydown", event => {
  if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
  const tabs = $$(".resource-tab");
  const current = tabs.indexOf(event.target.closest(".resource-tab"));
  if (current < 0) return;
  event.preventDefault();
  const index = event.key === "Home" ? 0 : event.key === "End" ? tabs.length - 1 : (current + (event.key === "ArrowRight" ? 1 : -1) + tabs.length) % tabs.length;
  selectResourceTab(tabs[index].dataset.resourceTab, true);
});

document.addEventListener("click", async (event) => {
  const target = event.target.closest("[data-page-target],[data-select-project],[data-edit-project],[data-open-employee],[data-delete-employee],[data-open-task],[data-view-task],[data-select-conversation],[data-rename-conversation],[data-resume-task],[data-edit-memory],[data-delete-memory],[data-edit-department],[data-edit-plan-task],[data-approve-plan],[data-cancel-plan],[data-plan-approve],[data-approve],[data-reject],[data-stop],[data-accept],[data-revise],[data-toggle-skill],[data-toggle-mcp],[data-remove-skill],[data-remove-mcp],[data-resource-tab],[data-apply-integration]");
  if (!target) return;
  const d = target.dataset;
  if (d.pageTarget) go(d.pageTarget);
  else if (d.applyIntegration) {
    const review = data.integrations.find((item) => item.id === d.applyIntegration);
    const report = review && JSON.parse(review.report);
    if (review && await confirmAction("应用集成结果", `目标仓库：${review.repository_path}\n变更文件：${report.changedFiles.join(", ")}\n\n确认后会把已审查的差异写入该仓库工作区。`)) await mutate(`/api/integrations/${review.id}/apply`, {});
  }
  else if (d.selectProject) {
    if (!await selectProject(d.selectProject)) return;
    if (document.body.dataset.workspaceView === "A" && !["workspace", "missions", "coordinator"].includes(currentPage)) go("assistant");
    else if (document.body.hasAttribute("data-navigation-open")) setNavigation(false, true);
  }
  else if (d.editProject) openEditor("project", d.editProject);
  else if (d.openEmployee) { go('employee'); document.dispatchEvent(new CustomEvent('apix:open-employee',{detail:d.openEmployee})); }
  else if (d.deleteEmployee) { const employee = data.employees.find((item) => item.id === d.deleteEmployee); if (employee && await confirmAction("删除角色", `删除 ${employee.name} 后，历史任务和运行审计仍保留姓名。若该角色是部门经理或有活动任务，请先处理。`)) { await mutate(`/api/employees/${employee.id}/delete`, {}); } }
  else if (d.selectConversation) { selectConversation(d.selectConversation); go("workspace"); await refresh(); }
  else if (d.renameConversation) openEditor("conversation", d.renameConversation);
  else if (d.openTask || d.viewTask) await openTask(d.openTask ?? d.viewTask, !!d.viewTask);
  else if (d.resumeTask) openEditor("resume", d.resumeTask);
  else if (d.editMemory) openEditor("memory", d.editMemory);
  else if (d.deleteMemory) { const memory = data.memories.find((item) => item.id === d.deleteMemory); if (memory && await confirmAction("删除记忆", `确认永久删除“${memory.title}”？该记忆将停止召回，审计修订仍保留。`)) { memoryResults = null; await mutate(`/api/memories/${memory.id}/delete`, { version: memory.version }); } }
  else if (d.editDepartment) openEditor("department", d.editDepartment);
  else if (d.editPlanTask) openEditor("plan-task", d.editPlanTask);
  else if (d.approvePlan) {
    const plan = data.plans.find((item) => item.id === d.approvePlan);
    const tasks = data.tasks.filter((item) => item.plan_id === plan?.id && item.kind === "work");
    const destination = data.projects.find((item) => item.id === plan?.project_id);
    if (plan && destination && await confirmAction("批准整份协作计划", `项目：${destination.name}\n目录：${destination.path}\n\n${tasks.map((item, index) => `${index + 1}. ${item.employee_name}：${item.prompt.slice(0, 100)}`).join("\n")}\n\n确认后 ApiX 将按依赖自动启动这些已批准的任务。各 外部 Agent 仍可能访问本机其他资源。`)) {
      try { const result = await api(`/api/director/plans/${plan.id}/approve`, { version: plan.updated_at }); await refresh(); toast(result.failed.length ? `${result.approved} 步已批准，${result.failed.length} 步启动失败，请查看任务` : "计划已批准，ApiX 正在按依赖调度"); } catch (error) { toast(error.message); }
    }
  }
  else if (d.cancelPlan) {
    const plan = data.plans.find((item) => item.id === d.cancelPlan);
    if (plan && await confirmAction("取消未启动步骤", `计划：${plan.goal.slice(0, 180)}\n\n待审批、排队和已阻塞的步骤会取消；运行中的 外部 Agent 不受此操作影响，需要单独请求停止。`)) await mutate(`/api/director/plans/${plan.id}/cancel-pending`, {});
  }
  else if (d.planApprove) {
    const approval = data.approvals.find((item) => item.id === d.planApprove);
    const selected = approval && data.tasks.find((item) => item.id === approval.task_id);
    const destination = selected && data.projects.find((item) => item.id === selected.project_id);
    if (approval && selected && destination) {
      const confirmed = await confirmAction("审批计划步骤", `角色：${selected.employee_name ?? names[selected.runtime]}（${names[selected.runtime]}）\n工作目录：计划任务将创建独立 Git worktree\n项目：${destination.path}\n\n前置任务完成后才会启动此步骤。`);
      if (confirmed) await mutate(`/api/approvals/${approval.id}`, { approved: true });
    }
  } else if (d.approve) {
    const approval = data.approvals.find((item) => item.id === d.approve);
    const selected = data.tasks.find((item) => item.id === approval?.task_id);
    const destination = data.projects.find((item) => item.id === selected?.project_id);
    if (!selected || !destination) return;
    if (!(await confirmAction("审批启动外部 Agent", `外部 Agent：${selected.employee_name ?? names[selected.runtime] ?? selected.runtime}\n项目目录：${destination.path}\n任务：${selected.prompt.slice(0, 180)}\n\nAgent 将按项目和运行时的授权读取或修改文件。`))) return;
    await mutate(`/api/approvals/${d.approve}`, { approved: true });
  } else if (d.reject) await mutate(`/api/approvals/${d.reject}`, { approved: false });
  else if (d.stop) await mutate(`/api/runs/${d.stop}/stop`, {});
  else if (d.accept || d.revise) await mutate(`/api/tasks/${d.accept ?? d.revise}/review`, { accepted: !!d.accept });
  else if (d.toggleSkill || d.toggleMcp) { const collection = d.toggleSkill ? settings.skills : settings.mcps; const item = collection.find((entry) => entry.id === (d.toggleSkill ?? d.toggleMcp)); if (item) item.enabled = !item.enabled; saveSettings(); renderSettings(); }
  else if (d.removeSkill || d.removeMcp) { const key = d.removeSkill ? "skills" : "mcps"; settings[key] = settings[key].filter((item) => item.id !== (d.removeSkill ?? d.removeMcp)); saveSettings(); renderSettings(); }
  else if (d.resourceTab) selectResourceTab(d.resourceTab);
});
onBusySubmit("#chat-form", async () => {
  if (directChat?.mode === "direct") return directChat.submit();
  const projectId = selectedProjectId, conversationId = selectedConversationId;
  if (!projectId) { toast("请先选择项目"); return; }
  const input = $("#chat-input"), draft = input.value, prompt = draft.trim();
  const agentId = $("#session-agent").value;
  const access = sessionAccess(data,projectId,agentId);
  if (!access.enabled) return toast(access.label);
  if (!prompt) return;
  try {
    const created = await api("/api/agent-sessions/turns", {projectId, conversationId, agentId, prompt});
    draftStore.clear("external", projectId, externalDraftId(agentId, "legacy:" + conversationId), draft);
    await refresh();
    if (selectedProjectId === projectId && selectedConversationId === conversationId) {
      selectedConversationId = created.conversationId;
      selectedTaskId = created.taskId;
      localStorage.setItem("apix.selectedConversation", selectedConversationId);
      workspaceStateStore.patch(projectId, {externalConversationId: selectedConversationId});
      await refresh();
    }
    toast('本轮'+turnMessage(created));
  } catch (error) { if (error.code === "TASK_PREVIOUS_UNKNOWN" || error.code === "TASK_PREVIOUS_STOPPING") renderConversations(); toast(error.message); }
});
$("#director-form").addEventListener("submit", (event) => {
  event.preventDefault();
  void withFormBusy(event.currentTarget, async () => {
    if (!selectedProjectId) { toast("请先添加并选择项目"); go("projects"); return; }
    const goal = $("#director-goal").value.trim();
    if (!goal) return;
    try { await api("/api/director/plans", { projectId: selectedProjectId, goal }); $("#director-goal").value = ""; await refresh(); toast("Director 已生成计划，请逐项审查批准"); } catch (error) { toast(error.message); }
  });
});
$("#chat-scroll").addEventListener("scroll", (event) => {
  if (selectedProjectId && selectedConversationId && externalScrollRestoredFor === `${selectedProjectId}:${selectedConversationId}`) {
    workspaceStateStore.saveScroll(selectedProjectId, `external:${selectedConversationId}`, event.currentTarget.scrollTop);
  }
}, {passive: true});
$("#chat-input").addEventListener("keydown", (event) => { if (event.key === "Enter" && !event.shiftKey && !event.isComposing) { event.preventDefault(); $("#chat-form").requestSubmit(); } });
async function submitAcpResume() {
  if (!selectedProjectId) { toast("请先添加并选择项目"); go("projects"); return; }
  const dialog = $("#acp-resume-dialog"), form = $("#acp-resume-form"), status = $("#acp-resume-status");
  form.reset();
  form.elements.project.value = project()?.name ?? selectedProjectId;
  status.textContent = "";
  $("#acp-resume-query").disabled = false;
  $("#acp-resume-submit").disabled = true;
  dialog.showModal();
  let options;
  try { options = await api(`/api/projects/${encodeURIComponent(selectedProjectId)}/acp-employees`); } catch (error) { status.textContent = error.message; return; }
  if (!options.employees.length) { status.textContent = "没有可以续接的 ACP 会话。请先配置 ACP 连接，再为本项目授予完全访问权限。"; return; }
  form.elements.employeeId.innerHTML = options.employees.map((e) => html`<option value="${e.id}">${e.name}</option>`).join("");
  form.elements.sessionId.innerHTML = html`<option value="">先点「查询会话」</option>`;
  if (options.employees.length === 1) $("#acp-resume-query").focus();
}
async function queryAcpSessions() {
  const form = $("#acp-resume-form"), status = $("#acp-resume-status"), select = form.elements.sessionId;
  const employeeId = form.elements.employeeId.value;
  if (!employeeId) { status.textContent = "请先选择 ACP 连接。"; return; }
  status.textContent = "正在由宿主查询会话…";
  $("#acp-resume-submit").disabled = true;
  let listed;
  try { listed = await api(`/api/projects/${encodeURIComponent(selectedProjectId)}/acp-sessions?employeeId=${encodeURIComponent(employeeId)}`); }
  catch (error) { status.textContent = error.message; select.innerHTML = html`<option value="">查询失败</option>`; return; }
  if (!listed.loadSession) { status.textContent = "该 ACP 代理不支持加载会话，不能续跑历史。"; select.innerHTML = html`<option value="">不支持会话加载</option>`; return; }
  if (!listed.sessions.length) { status.textContent = "当前项目目录下没有可续跑的 ACP 会话。"; select.innerHTML = html`<option value="">没有可用会话</option>`; return; }
  select.innerHTML = listed.sessions.map((s) => html`<option value="${s.sessionId}">${s.title || "（无标题）"} · ${s.sessionId.slice(0, 8)} · ${s.updatedAt ?? "无更新时间"}</option>`).join("");
  status.textContent = `会话目录：${listed.cwd}。启动仍需单独审批。`;
  $("#acp-resume-submit").disabled = false;
}
$("#acp-resume").addEventListener("click", () => void submitAcpResume());
$("#acp-resume-query").addEventListener("click", () => void queryAcpSessions());
$("#acp-resume-close").addEventListener("click", () => $("#acp-resume-dialog").close());
$("#acp-resume-cancel").addEventListener("click", () => $("#acp-resume-dialog").close());
$("#acp-resume-form").addEventListener("submit", (event) => {
  event.preventDefault();
  const form = event.currentTarget, status = $("#acp-resume-status");
  const employeeId = form.elements.employeeId.value, prompt = form.elements.prompt.value.trim(), sessionId = form.elements.sessionId.value;
  if (!employeeId || !prompt || !sessionId) { status.textContent = "请选择 ACP 连接与历史会话，并填写任务内容。"; return; }
  if ($("#acp-resume-submit").disabled) return;
  void (async () => {
    const button = $("#acp-resume-submit");
    const projectId = selectedProjectId;
    button.disabled = true;
    try {
      const created = await api(`/api/projects/${encodeURIComponent(projectId)}/acp-session-tasks`, { employeeId, prompt, sessionId });
      $("#acp-resume-dialog").close();
      await refresh();
      if (projectId === selectedProjectId) await openTask(created.taskId);
      toast("已导入 ACP 会话，等待启动审批");
    } catch (error) { status.textContent = error.message; button.disabled = false; }
  })();
});
$("#editor-form").addEventListener("submit", (event) => {
  event.preventDefault();
  const form = event.currentTarget;
  void withFormBusy(form, async () => {
  const values = Object.fromEntries(new FormData(form));
  if (editing.kind === "project") {
    const from = selectedProjectId;
    values.createDirectory = values.createDirectory === "on";
    values.path = values.path.trim();
    $("#project-editor-error").textContent = "";
    try {
      const created = await api(editing.id ? `/api/projects/${editing.id}` : "/api/projects", values);
      snapshotETag = '';
      if (created.id && from === selectedProjectId) await selectProject(created.id, true);
      else await refresh();
      toast('项目已保存');
    } catch (error) { $("#project-editor-error").textContent = error.message; return; }
  }
  else if (editing.kind === "department") { try { await api(`/api/departments/${editing.id}`, values); await refresh(); } catch (error) { toast(error.message); return; } }
  else if (editing.kind === "plan-task") { try { await api(`/api/tasks/${editing.id}/revise`, values); await refresh(); toast("步骤已修改，请重新审批"); } catch (error) { toast(error.message); return; } }
  else if (editing.kind === "conversation") { try { await api(`/api/conversations/${editing.id}`, values); await refresh(); } catch (error) { toast(error.message); return; } }
  else if (editing.kind === "memory") { try { const current = data.memories.find((item) => item.id === editing.id); await api(`/api/memories/${editing.id}`, { ...values, version: current.version }); memoryResults = null; await refresh(); } catch (error) { toast(error.message); return; } }
  else if (editing.kind === "resume") {
    try {
      const task = data.tasks.find(item => item.id === editing.id);
      if (!task || !await selectProject(task.project_id)) return;
      const created = await api(`/api/tasks/${task.id}/resume`, values);
      if (selectedProjectId === task.project_id) {
        selectConversation(created.conversationId);
        selectedTaskId = created.taskId;
        go("workspace");
      }
      await refresh();
      toast("续接任务已创建，请审查启动审批");
    } catch (error) { toast(error.message); return; }
  }
  else { settings[editing.kind === "skill" ? "skills" : "mcps"].push({ id: crypto.randomUUID(), ...values, enabled: false }); saveSettings(); renderSettings(); toast("配置已保存；尚未连接 外部 Agent 运行时"); }
  $("#editor-dialog").close();
  });
});
$("#sidebar-add-project").addEventListener("click", event => {
  event.preventDefault();
  openEditor("project");
});
$("#add-project").addEventListener("click", () => openEditor("project"));
$("#add-skill").addEventListener("click", () => openEditor("skill"));
$("#add-mcp").addEventListener("click", () => document.dispatchEvent(new CustomEvent("apix:configure-mcp")));
async function scanAgents() {
  await api("/api/runtimes/scan", {});
  if (!await refresh()) throw new Error("扫描后无法更新连接列表");
}
$("#scan-agents").addEventListener("click", async () => { try { await scanAgents(); toast("已重新扫描本机 CLI"); } catch (error) { toast(error.message); } });
$("#dialog-close").addEventListener("click", () => $("#editor-dialog").close());
$("#task-details-close").addEventListener("click", () => $("#task-details-dialog").close());
$("#dialog-cancel").addEventListener("click", () => $("#editor-dialog").close());
$("#brand-home").addEventListener("click", () => go("assistant"));
$("#top-model-button").addEventListener("click", () => { go("settings"); document.dispatchEvent(new Event("apix:manager-settings")); });
$("#session-agent").addEventListener("change", renderConversations);
$("#workspace-project").addEventListener("change", event => {
  const id = event.currentTarget.value;
  event.currentTarget.value = selectedProjectId ?? "";
  void selectProject(id);
});
$("#new-conversation").addEventListener("click", () => {
  if (directChat) { go("workspace"); directChat.newDraft(); return; }
  if ($("#chat-form").getAttribute("aria-busy") === "true") return;
  selectConversation(null);
  $("#session-agent").value = "";
  renderConversations();
  $("#chat-input").focus();
});
mountAboutDialog({
  openButton: $("#open-about"),
  onOpenUpdates: () => {
    go("settings");
    const updates = $("#settings-app-updates");
    updates?.scrollIntoView?.({block: "center"});
    updates?.querySelector("button:not([disabled])")?.focus();
  },
});
$("#director-chat-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const form = event.currentTarget;
  if (directorSending) return;
  if (!selectedProjectId) { toast("请先选择项目"); go("projects"); return; }
  const content = $("#director-chat-input").value.trim();
  if (!content) return;
  directorSending = true;
  setFormBusy(form, true);
  try { $("#director-chat-input").value = ""; const pending = api("/api/director/messages", { projectId: selectedProjectId, content }); await refresh(); const result = await pending; renderedProposalKey = null; await refresh(); toast(result.mode === "pi" ? result.proposalId ? "ApiX 已生成可编辑提案" : "ApiX 已回复" : "规则草案已生成，请检查 Pi 配置"); }
  catch (error) { $("#director-chat-input").value = content; toast(error.message); }
  finally { directorSending = false; setFormBusy(form, false); }
});
document.addEventListener("submit", (event) => {
  if (event.target.id !== "director-proposal-form") return;
  event.preventDefault();
  void withFormBusy(event.target, async () => {
    try { const { id, ...values } = directorProposalValues(); const created = await api(`/api/director/proposals/${id}/approve`, values); renderedProposalKey = null; await refresh(); toast(`协作计划 ${created.planId.slice(0, 8)} 已创建，请逐项审批`); } catch (error) { toast(error.message); }
  });
});
document.addEventListener("click", (event) => {
  if (event.target.id !== "save-director-proposal") return;
  void withFormBusy(event.target.closest("form"), async () => {
    try { const { id, ...values } = directorProposalValues(); await api(`/api/director/proposals/${id}`, values); renderedProposalKey = null; await refresh(); toast("提案修改已保存"); } catch (error) { toast(error.message); }
  });
});
$("#profile-form").addEventListener("submit", (event) => { event.preventDefault(); const form = event.currentTarget; void withFormBusy(form, async () => { if (!selectedProjectId) { toast("请先选择项目"); return; } try { const profile = data.profiles.find((item) => item.project_id === selectedProjectId); await api(`/api/projects/${selectedProjectId}/profile`, { ...Object.fromEntries(new FormData(form)), version: profile?.version ?? 0 }); profileLoadedProjectId = null; await refresh(); toast("项目档案已保存"); } catch (error) { toast(error.message); } }); });
$("#memory-scope").addEventListener("change", (event) => { $("#memory-task-field").classList.toggle("hidden", event.target.value !== "task"); $("#memory-task-select").required = event.target.value === "task"; });
$("#memory-form").addEventListener("submit", (event) => { event.preventDefault(); const form = event.currentTarget; void withFormBusy(form, async () => { if (!selectedProjectId) { toast("请先选择项目"); return; } try { const values = Object.fromEntries(new FormData(form)); await api("/api/memories", { ...values, projectId: selectedProjectId, taskId: values.scope === "task" ? values.taskId : null }); form.reset(); $("#memory-task-field").classList.add("hidden"); $("#memory-task-select").required = false; memoryResults = null; await refresh(); toast("记忆已保存"); } catch (error) { toast(error.message); } }); });
$("#memory-search-form").addEventListener("submit", async (event) => { event.preventDefault(); if (!selectedProjectId) return; const query = $("#memory-search-input").value.trim(); if (!query) { memoryResults = null; renderMemory(); return; } try { memoryResults = await api(`/api/memories/search?projectId=${encodeURIComponent(selectedProjectId)}&q=${encodeURIComponent(query)}`); renderMemory(); } catch (error) { toast(error.message); } });
$("#memory-clear-search").addEventListener("click", () => { $("#memory-search-input").value = ""; memoryResults = null; renderMemory(); });

$("#page-director").insertAdjacentHTML("beforeend", html`<section class="section-block"><div class="block-header"><div><h2>团队与仓库</h2><p>经理是可追溯的团队岗位；每个计划步骤可指定部门与独立 Git 仓库。</p></div></div><div class="collab-grid"><form id="department-form" class="surface-card stacked-form"><h3>注册部门经理</h3><label>部门名称<input name="name" required maxlength="100" placeholder="例如：研发部"></label><label>经理角色<select name="managerId" id="manager-select" required></select></label><button class="primary-button">保存部门</button></form><form id="repository-form" class="surface-card stacked-form"><h3>添加关联仓库</h3><label>仓库名称<input name="name" required maxlength="100"></label><label>Git 根目录<input name="path" required placeholder="绝对路径"></label><button class="primary-button">添加到当前项目</button></form></div><div id="team-list" class="collab-list"></div></section>
<section class="section-block"><div class="block-header"><div><h2>Workflow Packs</h2><p>配置按版本保存；已创建的计划固定引用具体版本。</p></div></div><div class="collab-grid"><form id="pack-form" class="surface-card stacked-form"><h3>发布 Pack 版本</h3><label>标识<input name="id" required pattern="[a-z0-9-]{2,60}" placeholder="development"></label><label>名称<input name="name" required maxlength="100"></label><label>步骤 JSON<textarea name="steps" required placeholder='[{"prompt":"分析：{goal}","dependsOn":[]},{"prompt":"实现：{goal}","dependsOn":[0]}]'></textarea></label><button class="primary-button">保存新版本</button></form><div id="pack-list" class="surface-card"></div></div></section>
<section class="section-block"><div class="block-header"><div><h2>多角色协作计划</h2><p>选择 Pack 后，为每步指派角色和仓库。前序索引形成 DAG，无依赖步骤可以并行。</p></div></div><form id="collab-plan-form" class="surface-card stacked-form"><label>目标<textarea name="goal" required maxlength="20000"></textarea></label><label>Workflow Pack<select id="collab-pack-select" required></select></label><div id="pack-step-assignments" class="assignment-grid"></div><button class="primary-button">生成可审查协作计划</button></form></section>
<section class="section-block"><div class="block-header"><div><h2>评审会议与共享交付物</h2><p>两位以上角色分别执行评审任务；结果和来源保存在计划中。</p></div></div><form id="meeting-form" class="surface-card stacked-form"><label>计划<select id="meeting-plan-select" required></select></label><label>来源任务<select id="meeting-source-select" required></select></label><label>议题<input name="topic" required maxlength="500"></label><div id="meeting-reviewers" class="reviewer-list"></div><button class="primary-button">建立评审会议</button></form><div id="meeting-list" class="collab-list"></div></section>
<section class="section-block"><div class="block-header"><div><h2>Worktree 集成审查</h2><p>先在独立工作区应用每个已验收任务的差异，检测冲突；明确批准后才写入源仓库工作区。</p></div></div><form id="integration-form" class="surface-card stacked-form"><label>计划<select id="integration-plan-select" required></select></label><label>仓库<select id="integration-repository-select"></select></label><button class="primary-button">生成集成预检</button></form><div id="integration-list" class="collab-list"></div></section>`);
$("#page-director").insertAdjacentHTML("beforeend", html`<section class="section-block"><div class="block-header"><div><h2>经理验收</h2><p>由部门经理读取本部门已验收的共享交付物，形成独立审查记录。</p></div></div><form id="manager-review-form" class="surface-card stacked-form"><label>计划<select id="manager-plan-select" required></select></label><label>部门<select id="manager-department-select" required></select></label><button class="primary-button">创建经理审查任务</button></form></section>`);

const packCache = new Map();
let lastAssignmentProjectId = null;
let reviewerSignature = null;
function setSelect(selector, items, placeholder, valueOf, labelOf) {
  const select = $(selector); const old = select.value;
  const markup = html`<option value="">${placeholder}</option>` + items.map((item) => html`<option value="${valueOf(item)}">${labelOf(item)}</option>`).join("");
  if (select.innerHTML !== markup) select.innerHTML = markup;
  if (items.some((item) => String(valueOf(item)) === old)) select.value = old;
}
async function showPackSteps() {
  const id = $("#collab-pack-select").value;
  if (!id) { $("#pack-step-assignments").innerHTML = ""; return; }
  try {
    if (!packCache.has(id)) packCache.set(id, await api(`/api/packs/${id}`));
    const pack = packCache.get(id);
    const employees = data.employees.filter((item) => item.enabled && data.runtimes.some((runtime) => runtime.id === item.runtime && runtime.available));
    $("#pack-step-assignments").innerHTML = pack.definition.steps.map((step, index) => html`<div class="assignment-row"><strong>${index + 1}. ${step.prompt}</strong><small>依赖：${step.dependsOn.length ? step.dependsOn.map((value) => value + 1).join("、") : "无，可并行"}</small><label>角色<select data-step-employee="${index}" required>` + (employees.map((employee) => html`<option value="${employee.id}">${employee.name} · ${employee.role}</option>`).join("")) + html`</select></label><label>部门<select data-step-department="${index}"><option value="">未指定</option>` + (data.departments.map((department) => html`<option value="${department.id}">${department.name}</option>`).join("")) + html`</select></label><label>仓库<select data-step-repository="${index}"><option value="">项目主仓库</option>` + (data.repositories.filter((repository) => repository.project_id === selectedProjectId).map((repository) => html`<option value="${repository.id}">${repository.name}</option>`).join("")) + html`</select></label></div>`).join("");
  } catch (error) { toast(error.message); }
}
function renderCollaboration() {
  setSelect("#manager-select", data.employees.filter((item) => item.enabled), "选择经理角色", (item) => item.id, (item) => `${item.name} · ${item.role}`);
  const projectRepositories = data.repositories.filter((item) => item.project_id === selectedProjectId);
  $("#team-list").innerHTML = [...data.departments.map((item) => html`<div class="collab-line"><strong>${item.name}</strong><span>经理：${item.manager_name}</span><button class="text-action" data-edit-department="${item.id}">更换经理</button></div>`), ...projectRepositories.map((item) => html`<div class="collab-line"><strong>${item.name}</strong><span>${item.path}</span></div>`)].join("") || html`<div class="empty-card">暂无部门或附加仓库。</div>`;
  $("#pack-list").innerHTML = html`<h3>已发布版本</h3>` + (data.packs.map((item) => html`<div class="collab-line"><strong>${item.name}</strong><span>${item.id} · v${item.version}</span></div>`).join("") || html`<p>暂无 Pack。</p>`);
  const latestPacks = data.packs.filter((item, index, all) => all.findIndex((candidate) => candidate.id === item.id) === index);
  const previousPack = $("#collab-pack-select").value;
  setSelect("#collab-pack-select", latestPacks, "选择 Pack", (item) => item.id, (item) => `${item.name} · v${item.version}`);
  if (!$("#collab-pack-select").value && latestPacks.length) $("#collab-pack-select").value = latestPacks[0].id;
  if ($("#collab-pack-select").value !== previousPack || selectedProjectId !== lastAssignmentProjectId || !$("#pack-step-assignments").children.length) { lastAssignmentProjectId = selectedProjectId; showPackSteps(); }
  const planItems = data.plans.filter((item) => item.project_id === selectedProjectId);
  setSelect("#meeting-plan-select", planItems, "选择计划", (item) => item.id, (item) => item.goal.slice(0, 70));
  setSelect("#integration-plan-select", planItems, "选择计划", (item) => item.id, (item) => item.goal.slice(0, 70));
  setSelect("#manager-plan-select", planItems, "选择计划", (item) => item.id, (item) => item.goal.slice(0, 70));
  setSelect("#manager-department-select", data.departments, "选择部门", (item) => item.id, (item) => item.name);
  const sourcePlan = $("#meeting-plan-select").value;
  setSelect("#meeting-source-select", data.tasks.filter((item) => item.plan_id === sourcePlan && !data.meetingItems.some((entry) => entry.task_id === item.id)), "选择来源任务", (item) => item.id, (item) => item.prompt.slice(0, 80));
  const availableReviewers = data.employees.filter((item) => item.enabled);
  const nextReviewerSignature = availableReviewers.map((item) => `${item.id}:${item.name}:${item.role}`).join("|");
  if (nextReviewerSignature !== reviewerSignature) {
    const checked = new Set($$("#meeting-reviewers input:checked").map((item) => item.value));
    $("#meeting-reviewers").innerHTML = html`<strong>评审角色（至少两位）</strong>` + availableReviewers.map((item) => html`<label><input type="checkbox" value="${item.id}" ${checked.has(item.id) ? "checked" : ""}>${item.name} · ${item.role}</label>`).join("");
    reviewerSignature = nextReviewerSignature;
  }
  setSelect("#integration-repository-select", projectRepositories, "项目主仓库", (item) => item.id, (item) => item.name);
  const expandedArtifacts = new Set($$("#meeting-list details[open]").map((item) => item.dataset.artifactTask));
  $("#meeting-list").innerHTML = data.meetings.filter((item) => planItems.some((plan) => plan.id === item.plan_id)).map((item) => {
    const tasks = data.meetingItems.filter((entry) => entry.meeting_id === item.id).map((entry) => data.tasks.find((task) => task.id === entry.task_id)).filter(Boolean);
    return html`<div class="collab-line"><strong>${item.topic}</strong><span>${labels[item.derived_status] ?? item.derived_status} · ${tasks.map((task) => `${task.employee_name??""}：${labels[task.status] ?? task.status}`).join(" · ")}</span>` + (tasks.map((task) => { const artifact = data.sharedArtifacts.find((entry) => entry.task_id === task.id); return artifact ? html`<details class="mission-result" data-artifact-task="${task.id}" ${expandedArtifacts.has(task.id) ? "open" : ""}><summary>${task.employee_name} 的评审成果</summary><pre>${artifact.content}</pre></details>` : ""; }).join("")) + html`</div>`;
  }).join("") || html`<div class="empty-card">尚无评审会议。</div>`;
  $("#integration-list").innerHTML = data.integrations.filter((item) => planItems.some((plan) => plan.id === item.plan_id)).map((item) => { const report = JSON.parse(item.report); return html`<div class="collab-line"><strong>${item.repository_path}</strong><span>${item.status} · ${report.changedFiles.join("、") || "无文件变更"}</span>` + (report.conflicts.map((conflict) => html`<p class="conflict">任务 ${conflict.taskId.slice(0, 8)}：${conflict.reason}</p>`).join("")) + (item.status === "ready" ? html`<button class="primary-button" data-apply-integration="${item.id}">批准写入源仓库</button>` : "") + html`</div>`; }).join("") || html`<div class="empty-card">尚无集成预检。</div>`;
}
$("#collab-pack-select").addEventListener("change", showPackSteps);
$("#meeting-plan-select").addEventListener("change", renderCollaboration);
onBusySubmit("#department-form", async form => { await mutate("/api/departments", Object.fromEntries(new FormData(form))); form.reset(); });
onBusySubmit("#repository-form", async form => { await mutate("/api/repositories", { ...Object.fromEntries(new FormData(form)), projectId: selectedProjectId }); form.reset(); });
onBusySubmit("#pack-form", async form => { try { const values = Object.fromEntries(new FormData(form)); await api("/api/packs", { id: values.id, name: values.name, steps: JSON.parse(values.steps) }); packCache.delete(values.id); form.reset(); await refresh(); if ($("#collab-pack-select").value === values.id) await showPackSteps(); toast("Pack 新版本已发布"); } catch (error) { toast(error.message); } });
onBusySubmit("#collab-plan-form", async form => { try { if (!selectedProjectId) throw new Error("请先选择项目"); const packId = $("#collab-pack-select").value; const pack = packCache.get(packId); if (!pack) throw new Error("请先选择 Pack"); const steps = pack.definition.steps.map((step, index) => ({ ...step, employeeId: $(`[data-step-employee="${index}"]`).value, departmentId: $(`[data-step-department="${index}"]`).value || null, repositoryId: $(`[data-step-repository="${index}"]`).value || null })); await api("/api/collaboration/plans", { projectId: selectedProjectId, goal: form.elements.goal.value, packId, packVersion: pack.version, steps }); form.elements.goal.value = ""; await refresh(); toast("协作计划已创建，请逐项审批"); } catch (error) { toast(error.message); } });
onBusySubmit("#meeting-form", async form => { try { const reviewerIds = $$("#meeting-reviewers input:checked").map((item) => item.value); await api("/api/meetings", { planId: $("#meeting-plan-select").value, sourceTaskId: $("#meeting-source-select").value, topic: form.elements.topic.value, reviewerIds }); form.elements.topic.value = ""; await refresh(); toast("评审任务已创建，请审批启动"); } catch (error) { toast(error.message); } });
onBusySubmit("#integration-form", async () => { try { const result = await api("/api/integrations", { planId: $("#integration-plan-select").value, repositoryId: $("#integration-repository-select").value || null }); await refresh(); toast(result.status === "conflict" ? "发现冲突，请查看报告" : "集成预检已生成"); } catch (error) { toast(error.message); } });
onBusySubmit("#manager-review-form", async () => { try { await api("/api/manager-reviews", { planId: $("#manager-plan-select").value, departmentId: $("#manager-department-select").value }); await refresh(); toast("经理审查任务已创建，请审批启动"); } catch (error) { toast(error.message); } });
$("#page-missions").insertAdjacentHTML("beforeend", html`<section class="section-block"><div class="block-header"><div><h2>角色消息监督</h2><p>Director 可查看消息、关联交付物、超时重试与拦截记录。</p></div><span id="mailbox-summary" class="count-label"></span></div><div id="agent-message-list" class="collab-list"></div></section><section class="section-block"><div class="block-header"><div><h2>资源锁</h2><p>锁使用租约，到期后可重新获取；请核对仍在运行的 外部 Agent。</p></div></div><div id="agent-lock-list" class="collab-list"></div></section>`);
document.addEventListener("click", async (event) => {
  const rejected = event.target.closest("[data-reject-message]");
  if (rejected) { if (await confirmAction("拦截角色消息", "该消息将停止投递，并记录 Director 的拦截决定。")) await mutate(`/api/messages/${rejected.dataset.rejectMessage}/reject`, { agentId: "apix-director", reason: "Director 手动拦截" }); return; }
  const released = event.target.closest("[data-release-lock]");
  if (released && await confirmAction("释放资源锁", "先确认持有该锁的 外部 Agent 不再使用该资源。")) await mutate(`/api/locks/${released.dataset.releaseLock}/release`, { agentId: "apix-director" });
});
// The real model configuration lives in the provider center on the settings page.
$('#page-resources .page-intro p').textContent='Skills 按需加载项目和用户技能；MCP 按项目保存到本地服务，明确启用后可发现工具，并由 ApiX 在对话中调用。';
directChat = mountDirectChat({
  api, labels, sessionAccess, canStartSession, draftStore, toast, openTask, refresh,
  goWorkspace: () => go("workspace"),
  selectLegacy: id => selectConversation(id),
  state: () => ({data, projectId: selectedProjectId, selectedConversationId, currentPage}),
  legacy: {renderConversations: renderLegacyConversations, renderWorkspace: renderLegacyWorkspace},
});
go("assistant");
refresh();
setInterval(refresh, 1500);

function selectConversation(id, projectId = selectedProjectId) {
  if (directChat) directChat.beforeLegacySelect(id);
  selectedProjectId = projectId;
  selectedConversationId = id;
  selectedTaskId = null;
  selectedDetails = null;
  externalScrollRestoredFor = null;
  if (id) localStorage.setItem("apix.selectedConversation", id);
  else localStorage.removeItem("apix.selectedConversation");
  if (projectId) workspaceStateStore.patch(projectId, {externalConversationId: id ?? ""});
  renderConversations();
  renderWorkspace();
}
const selectProject = createProjectSelection({
  files: filesController, current: () => selectedProjectId,
  available: id => data.projects.some(item => item.id === id),
  refresh, choose: askToLeave, toast,
  apply(id) {
    const savedConv = workspaceStateStore.get(id).externalConversationId;
    selectConversation(savedConv || null, id);
    localStorage.setItem("apix.selectedProject", id);
    profileLoadedProjectId = null;
    renderedProposalKey = null;
    memoryResults = null;
    $("#memory-search-input").value = "";
    $("#run-filter").value = "";
    publishSnapshot();
    document.dispatchEvent(new CustomEvent("apix:project-selected", {detail:id}));
  },
});
mountProjectOrganizer(() => ({projects:data.projects, current:selectedProjectId}), api, selectProject, renderProjects);
mountSessionTools({
  state: () => ({data, project: project(), conversationId: selectedConversationId}),
  rows: renderSessionRows, refresh, confirm: confirmAction,
  submit: body => api('/api/agent-sessions/turns', body),
  select: selectConversation, toast
});
mountActivity(() => ({projects:data?.projects ?? [],selectedProjectId}), labels, openDestination, dismissNavigation);
// 在 showModal 记录返回焦点前关闭抽屉，使关闭和 Esc 均返回可见入口。
$('#agent-center-open').addEventListener('click', dismissNavigation, {capture: true});
mountTeamRoles({api, refresh, state:()=>({project:project(),runtimes:data.runtimes})});
mountExternalAgents({
  api, scanAgents, canStartSession,
  state: () => ({...data, selectedProjectId}),
  start(id) {
    if ($("#chat-form").getAttribute("aria-busy") === "true") return toast("请等待当前提交完成");
    go("workspace");
    $("#new-conversation").click();
    $("#session-agent").value = id;
    renderConversations();
  },
  configure(id) {
    go("employee");
    document.dispatchEvent(new CustomEvent("apix:open-employee", {detail:id}));
  },
  adapter() {
    go("missions");
    $("#adapter-form").scrollIntoView({block:"center"});
    $("#adapter-form input").focus();
  }
});
mountAgentCenter(labels, refresh, api, openDestination);
async function openDestination(project, target) {
  if (!await selectProject(project)) return;
  if (target.taskId && !target.runId) return openTask(target.taskId);
  if (target.runId) {
    document.dispatchEvent(new CustomEvent("apix:open-agent-run", {detail:target}));
  } else if (target.goal) {
    document.dispatchEvent(new CustomEvent("apix:open-goal", {detail:target.goal}));
  } else if (target.assistant) {
    go("assistant");
    document.dispatchEvent(new CustomEvent("apix:open-assistant", {detail:target.assistant}));
  } else go(target.page);
}
mountAgentNavigator(() => data, labels, async entry => {
  if (!await selectProject(entry.project_id)) return false;
  if (entry.kind === "workspace") {
    if (!data.conversations.some(c => c.id === entry.id && c.project_id === entry.project_id)) {
      toast("该 外部直聊已不可用。");
      return false;
    }
    selectConversation(entry.id);
    go("workspace");
    await refresh();
  } else if (entry.kind === "assistant") {
    go("assistant");
    document.dispatchEvent(new CustomEvent("apix:open-assistant", {detail:entry.id}));
  } else {
    document.dispatchEvent(new CustomEvent("apix:open-goal", {detail:entry.id}));
  }
  return true;
}, {
  currentProjectId: () => selectedProjectId ?? "",
  selectProject: id => selectProject(id),
  goPage: page => go(page),
  setView: view => {
    dismissNavigation();
    const target = view === 'B'
      ? document.querySelector('.workspace-toolbar [data-task-path="progress"]')
      : document.querySelector(`.workspace-view-switch [data-workspace-view-target="${view}"]`);
    target?.click();
  },
  openPanel: panel => {
    dismissNavigation();
    if (panel === "terminal") {
      $("#ws-terminal-dock-toggle")?.click();
      return;
    }
    document.querySelector(`.workspace-view-switch [data-workspace-view-target="A"]`)?.click();
    const map = { files: "#assistant-files-toggle", git: "#assistant-git-toggle", process: "#assistant-details" };
    const toggle = $(map[panel]);
    if (toggle && !toggle.hidden) toggle.click();
  },
});
async function openTask(id, showDetails = false) {
  if (!data.tasks.some(item=>item.id === id)) await refresh();
  const selected = data.tasks.find(item=>item.id === id);
  if (!selected) { toast("找不到该任务"); return; }
  if (!showDetails && selected.conversation_id) {
    if (!await selectProject(selected.project_id)) return;
    selectConversation(selected.conversation_id);
    selectedTaskId = id;
    go("workspace");
    await refresh();
    return;
  }
  try {
    const details = await api(`/api/tasks/${id}/details`);
    showTaskEvents($("#task-details-content"),selected,details.events,labels[selected.status]??selected.status,details.runs);
    const dlg = $("#task-details-dialog");
    let bar = dlg.querySelector("#task-details-recovery-bar");
    if (!bar) { bar = document.createElement("div"); bar.id = "task-details-recovery-bar"; bar.className = "task-details-recovery-bar"; dlg.querySelector(".dialog-top").after(bar); }
    if (["unknown","stopping","failed","blocked","needs_revision"].includes(selected.status)) {
      bar.hidden = false;
      bar.innerHTML = '<span>当前状态为「' + escapeHtml(labels[selected.status] ?? selected.status) + '」· 可前往看板核实、解锁或重试，无需反复重发。</span><button type="button" class="primary-button" data-task-dialog-board="' + escapeHtml(selected.id) + '" data-project-id="' + escapeHtml(selected.project_id) + '">去任务看板处理此任务</button>';
    } else { bar.hidden = true; bar.innerHTML = ""; }
    dlg.showModal();
  } catch (error) { toast(error.message); }
}
document.addEventListener("apix:open-external-conversation", async (event) => {
  const { projectId, conversationId } = event.detail;
  if (projectId !== selectedProjectId || !conversationId) return;
  selectConversation(conversationId);
  go('workspace');
  await refresh();
});
document.addEventListener("apix:open-direct-chat-thread", async (event) => {
  const { projectId, threadId } = event.detail ?? {};
  if (!projectId || !threadId) return;
  if (projectId !== selectedProjectId && !await selectProject(projectId)) return;
  if (selectedConversationId) selectConversation(null, projectId);
  go('workspace');
  if (directChat) await directChat.selectThread(threadId);
});
document.addEventListener("apix:select-project", event => {
  for (const select of $$("#settings-project, #coord-project, #overview-project")) select.value = selectedProjectId ?? "";
  const request = event.detail;
  if (typeof request === "string") void selectProject(request);
  else void selectProject(request.id).then(request.resolve);
});
document.addEventListener("apix:bind-agent-project", (event) => {
  const { projectId, agentId, prompt } = event.detail ?? {};
  if (!projectId) return;
  void (async () => {
    if (!await selectProject(projectId)) return;
    if (!agentId || agentId === "assistant") {
      go("assistant");
      if (typeof prompt === "string" && prompt) {
        const input = $("#assistant-input");
        const recipient = $("#assistant-agent-select");
        if (recipient.disabled) return toast("请等待当前提交完成");
        recipient.value = "builtin";
        recipient.dispatchEvent(new Event("change"));
        if (input) { input.value += (input.value ? "\n" : "") + prompt; input.dispatchEvent(new Event("input", { bubbles: true })); }
      }
      return;
    }
    if ($("#chat-form").getAttribute("aria-busy") === "true") {
      toast("请等待当前提交完成");
      return;
    }
    go("workspace");
    $("#new-conversation").click();
    $("#session-agent").value = agentId;
    renderConversations();
    if ($("#session-agent").value !== agentId) return toast("目标接收方不可用，请重新选择");
    if (typeof prompt === "string" && prompt) {
      const input = $("#chat-input") || $("#task-prompt");
      if (input) { input.value += (input.value ? "\n" : "") + prompt; input.dispatchEvent(new Event("input", { bubbles: true })); }
    }
  })();
});
window.apixDesktop?.onWorkerRequest(async ({projectId, sessionId, interactionId}) => {
  if (!await selectProject(projectId)) return;
  go("assistant");
  document.dispatchEvent(new CustomEvent("apix:open-assistant", {detail:{id:sessionId,interactionId}}));
});

$('#memory-updated-filter').addEventListener('change',renderMemory);
for(const key of ['status','source','scope'])$('#memory-'+key+'-filter').addEventListener('change',renderMemory);
let memoryStateProject='',memoryState=null;
async function renderMemoryControls(){if(!selectedProjectId)return;const id=selectedProjectId;$('#memory-feedback').textContent='正在读取…';try{const value=await api('/api/projects/'+id+'/memory-state');if(id!==selectedProjectId)return;memoryState=value;memoryStateProject=id;const c=value.settings;$('#memory-controls').innerHTML=html`<form id="memory-settings-form" class="stacked-form"><label><input name="enabled" type="checkbox" ${c.enabled?'checked':''}>启用本项目自动记忆</label><label><input name="autoConfirm" type="checkbox" ${c.autoConfirm?'checked':''}>自动确认 自动记忆候选（仍禁止覆盖用户确认内容）</label><label>压缩阈值 (%)<input type="number" min="50" max="90" name="threshold" value="${c.threshold*100}" required></label><details><summary>私有指令文件（仅当前项目使用）</summary><label>用户级文件<input name="userFile" value="${c.userFile}" maxlength="1000"></label><label>管理级文件<input name="managedFile" value="${c.managedFile}" maxlength="1000"></label><p>填写完整路径即明确选择该文件用于当前项目；文件内的外部导入另行确认。</p></details><button type="submit" class="outline-button">保存记忆设置</button></form><details><summary>指令来源与层级 (${value.instructions.length})</summary><label>层级<select id="memory-layer-filter"><option value="">全部层级</option>` + ([...new Set(value.instructions.map(f=>f.layer))].map(layer=>html`<option value="${layer}">${layer}</option>`).join('')) + html`</select></label>` + (value.instructions.map(f=>html`<p data-instruction-layer="${f.layer}">${f.path} · ${f.layer} · ${f.bytes} B · 版本 ${f.version?.slice(0,12)} · ${time(f.updatedAt)} · ${f.lines} 行${f.lines>200?'（建议精简至 200 行内）':''} · ${f.truncated?'已截断':'未截断'} ${f.blocked??''}` + (f.approval?html`<button class="outline-button" data-import-approval="${f.approval}">确认加载此版本</button>`:'') + html`</p>`).join('')) + html`</details><details><summary>会话使用记录 (${value.usage.length})</summary>` + (value.usage.map(u=>html`<p>${u.agent} · 会话 ${u.session_id} · 记录 ${u.note_id} · v${u.version} · ${time(u.used_at)}</p>`).join('')) + html`</details>`;$('#memory-feedback').textContent=value.instructionError|| (c.enabled?(c.autoConfirm?'自动确认模式已启用':'安全模式：候选需要用户确认'):'自动记忆已停用');}catch(e){$('#memory-feedback').textContent=e.message;}}
$('#memory-state-refresh').addEventListener('click',renderMemoryControls);
$('#memory-controls').addEventListener('submit',async event=>{event.preventDefault();if(memoryStateProject!==selectedProjectId)return;const form=event.target,button=form.querySelector('button[type="submit"]');button.disabled=true;$('#memory-feedback').textContent='正在保存…';try{const values=Object.fromEntries(new FormData(form));await api('/api/projects/'+selectedProjectId+'/memory-settings',{version:memoryState.settings.version,enabled:values.enabled==='on',autoConfirm:values.autoConfirm==='on',threshold:Number(values.threshold)/100,userFile:values.userFile,managedFile:values.managedFile});await renderMemoryControls();}catch(e){$('#memory-feedback').textContent=e.message;}finally{button.disabled=false;}});
$('#page-memory').addEventListener('click',async event=>{const button=event.target.closest('button');if(!button)return;try{if(button.dataset.memoryState){const n=data.memories.find(n=>n.id===button.dataset.memoryState&&n.project_id===selectedProjectId);if(!n)return;await api('/api/memories/'+n.id,{version:n.version,disabled:button.dataset.disabled==='true'});await refresh();}if(button.dataset.importApproval&&memoryStateProject===selectedProjectId){await api('/api/projects/'+selectedProjectId+'/memory-settings',{version:memoryState.settings.version,externalApproval:button.dataset.importApproval});await renderMemoryControls();}}catch(e){$('#memory-feedback').textContent=e.message;}});
document.addEventListener('apix:snapshot',()=>{if(memoryStateProject!==selectedProjectId){$('#memory-controls').textContent='';$('#memory-feedback').textContent='';memoryState=null;memoryStateProject='';}});

$('#memory-controls').addEventListener('change',event=>{if(event.target.id==='memory-layer-filter')for(const node of $$('#memory-controls [data-instruction-layer]'))node.hidden=!!event.target.value&&node.dataset.instructionLayer!==event.target.value;});

document.addEventListener('apix:open-task',event=>void openTask(event.detail));

$("#sidebar-quick-search")?.addEventListener("click", () => {
  const history = $("#sidebar-history");
  $('#sidebar-projects-section').open = true;
  history.hidden = false;
  history.open = true;
  const input = $("#assistant-history-search");
  if (input) { input.scrollIntoView({ block: "nearest" }); input.focus(); }
});
$("#sidebar-quick-new")?.addEventListener("click", () => {
  go("assistant");
  $("#assistant-new")?.click();
});
for (const btn of $$("[data-mode-jump]")) {
  btn.addEventListener("click", () => {
    const target = btn.dataset.modeJump;
    if (target) go(target);
  });
}
// 侧栏常显「设置」入口：不复用 [data-page-target]，避免与「更多」气泡内的同名入口重复命中，
// 也让 `document.querySelector('[data-page-target="settings"]')` 仍只解析到原来的那一个节点。
$("#sidebar-settings-entry")?.addEventListener("click", () => go("settings"));

// 左下角「...」气泡菜单与「已归档」气泡菜单：侧边栏模式切换、互斥打开、外部点击/Esc 关闭
const sidebarNav = $("#main-navigation");
const sidebarHistory = $("#sidebar-history");
const sidebarPopover = $("#sidebar-more-popover");
const archivedPopover = $("#sidebar-archived-popover");
function positionSidebarHistory() {
  const mode = sidebarNav.dataset.sidebarMode;
  const selected = $("#sidebar-projects .selected");
  const anchor = selected && (mode === "inline" || mode === "all") ? selected : $("#sidebar-projects-section");
  if (anchor.nextElementSibling !== sidebarHistory) anchor.after(sidebarHistory);
}
// 旧版每次启动都会写入布局，必须在首次写入前读取迁移标记。
const legacyNavigation = localStorage.getItem('apix.sidebarMode') !== null || !!selectedProjectId;
function applySidebarMode(mode) {
  const normalized = ["compact", "projects", "inline", "all"].includes(mode) ? mode : "projects";
  sidebarNav.dataset.sidebarMode = normalized;
  positionSidebarHistory();
  for (const btn of $$("button[data-sidebar-mode]")) {
    const active = btn.dataset.sidebarMode === normalized;
    btn.classList.toggle("is-active", active);
    btn.setAttribute("aria-pressed", String(active));
  }
  try { localStorage.setItem("apix.sidebarMode", normalized); } catch { /* ignore */ }
}
try { applySidebarMode(localStorage.getItem("apix.sidebarMode") || "projects"); } catch { applySidebarMode("projects"); }
for (const btn of $$("button[data-sidebar-mode]")) {
  btn.addEventListener("click", () => applySidebarMode(btn.dataset.sidebarMode));
}
sidebarPopover?.addEventListener("toggle", () => {
  if (sidebarPopover.open && archivedPopover?.open) archivedPopover.open = false;
});
archivedPopover?.addEventListener("toggle", () => {
  if (archivedPopover.open && sidebarPopover?.open) sidebarPopover.open = false;
});
for (const btn of $$("[data-history-jump]")) {
  btn.addEventListener("click", () => {
    const targetView = btn.dataset.historyJump;
    const filter = $("#assistant-thread-list select");
    const historyDetails = $("#sidebar-history");
    $('#sidebar-projects-section').open = true;
    if (historyDetails) historyDetails.hidden = false;
    if (historyDetails && !historyDetails.open) historyDetails.open = true;
    if (filter && targetView) {
      filter.value = targetView;
      filter.dispatchEvent(new Event("change", { bubbles: true }));
    }
    if (sidebarPopover) sidebarPopover.open = false;
    $("#sidebar-history")?.scrollIntoView({ block: "nearest" });
  });
}
$("#sidebar-project-pill")?.addEventListener("click", () => go("projects"));
document.addEventListener("click", (event) => {
  if (sidebarPopover && sidebarPopover.open && !sidebarPopover.contains(event.target)) {
    sidebarPopover.open = false;
  }
  if (archivedPopover && archivedPopover.open && !archivedPopover.contains(event.target)) {
    archivedPopover.open = false;
  }
});
document.addEventListener("keydown", (event) => {
  if (event.key !== "Escape" || document.querySelector("dialog[open]")) return;
  if (sidebarPopover && sidebarPopover.open) {
    sidebarPopover.open = false;
    sidebarPopover.querySelector("summary")?.focus();
  }
  if (archivedPopover && archivedPopover.open) {
    archivedPopover.open = false;
    archivedPopover.querySelector("summary")?.focus();
  }
});

// 工作台外壳：三视图切换、导航轨、右侧面板入口与外观入口接线。
window.apixWorkspaceShell = mountWorkspaceShell(go, legacyNavigation, dismissNavigation);
mountTaskFeedback({
  getCurrentProjectId: () => selectedProjectId ?? '',
  selectProject: (projectId) => selectProject(projectId),
  go,
  openTask: (taskId, showDetails = false) => openTask(taskId, showDetails),
});
