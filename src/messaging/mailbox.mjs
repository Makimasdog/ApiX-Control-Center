/**
 * 消息持久化 - Agent 邮箱的消息存储、检索、状态管理与资源租约服务
 *
 * 所属层级：消息层（src/messaging/）
 * 核心功能：
 *   1. 消息生命周期管理：发送、接收、确认、拒绝、重试、过期
 *   2. 幂等投递：通过 idempotencyKey 防止重复消息
 *   3. Director 拦截网关：正则匹配并拦截员工的高风险执行请求
 *   4. 资源租约锁：TTL + 续租 + 过期接管，类似 etcd lease
 *   5. 消息事件流：记录所有状态变更事件，支持 SSE 实时推送
 * 依赖关系：
 *   - 依赖 coordination/contracts.ts 的 Store 接口
 *   - 被 src/ 各层调用以支持 Agent 间异步通信
 *   - 与 agent-mailbox.ts 互补：本文件负责消息存储，agent-mailbox 负责凭据
 */
import { createHash, randomUUID } from "node:crypto";

/**
 * createMailboxService - 创建完整的邮箱消息服务
 * @param deps - 依赖注入：数据库、时间戳函数、事件回调等
 * @returns 包含消息 CRUD、租约锁、事件查询等方法的完整服务
 */
// Project-scoped message state, permissions, delivery and resource leases.
// notify:事件落库后回调(P11 事件驱动 SSE),由注入方连接进程内 changeBus;缺省为空操作。
export function createMailboxService({ db, row, rows, now, recordEvent = () => {}, notify = () => {}, scopedActor = () => false }) {
  // 消息大小与重试的常量限制
  const MESSAGE_MAX_BYTES = 24000;
  const MESSAGE_DEFAULT_TIMEOUT_MS = 120000;
  const MESSAGE_MAX_TIMEOUT_MS = 24 * 60 * 60 * 1000;
  const MESSAGE_MAX_RETRIES = 8;
  // Agent 消息链跳数上限：与 contracts.ts 的 MAX_MESSAGE_HOP 保持一致（.mjs 不能直接引用 TS 产物，改值须两处同步）
  const MAX_HOP = 8;
  const MESSAGE_ROLES = new Set(["director", "employee", "reviewer", "system", "user"]);
  // 初始化：为所有项目创建 Director 和 System 邮箱，并为每个员工创建对应角色的邮箱
  for (const project of db.prepare("SELECT id FROM projects").all()) {
    db.prepare("INSERT OR IGNORE INTO agent_mailboxes(project_id,agent_id,role,created_at) VALUES (?,?,?,?)").run(project.id, "apix-director", "director", now());
    db.prepare("INSERT OR IGNORE INTO agent_mailboxes(project_id,agent_id,role,created_at) VALUES (?,?,?,?)").run(project.id, "system", "system", now());
    for (const employee of db.prepare("SELECT id,role FROM employees WHERE deleted_at IS NULL").all()) db.prepare("INSERT OR IGNORE INTO agent_mailboxes(project_id,agent_id,role,created_at) VALUES (?,?,?,?)").run(project.id, employee.id, /review|审查|评审/i.test(employee.role) ? "reviewer" : "employee", now());
  }

  /** messagePayload - 将消息内容转换为字符串格式 */
  function messagePayload(value) {
    if (typeof value === "string") return value;
    try { return JSON.stringify(value ?? {}); } catch { throw new Error("消息 payload 必须可序列化"); }
  }
  /** messageBytes - 计算字符串的 UTF-8 字节长度 */
  function messageBytes(value) { return Buffer.byteLength(value, "utf8"); }

  /**
   * agentRole - 根据 Agent ID 推断其角色
   * @returns 'director' | 'system' | 'user' | 'employee' | 'reviewer' | null
   */
  function agentRole(projectId, agentId) {
    if (agentId === "apix-director" || agentId === "director") return "director";
    if (agentId === "system") return "system";
    if (agentId === "user") return "user";
    const employee = row("SELECT role FROM employees WHERE id=? AND deleted_at IS NULL", agentId);
    if (!employee) return scopedActor(projectId, agentId) ? "employee" : null;
    return /review|审查|评审|reviewer/i.test(employee.role) ? "reviewer" : "employee";
  }
  /** ensureMailbox - 确保邮箱存在，不存在则自动创建 */
  function ensureMailbox(projectId, agentId, role = agentRole(projectId, agentId)) {
    if (!projectId || !agentId || !role || !MESSAGE_ROLES.has(role)) throw new Error("Agent mailbox 身份无效");
    db.prepare("INSERT OR IGNORE INTO agent_mailboxes(project_id,agent_id,role,created_at) VALUES (?,?,?,?)").run(projectId, agentId, role, now());
    return row("SELECT * FROM agent_mailboxes WHERE project_id=? AND agent_id=?", projectId, agentId);
  }
  /**
   * expireMessages - 惰性过期扫描：将超时消息标记为 expired
   * 无独立定时器，仅在 receive/ack/nack 等入口顺带执行
   * @param projectId - 可选，限定项目范围
   * @returns 过期消息数量
   */
  function expireMessages(projectId = null) {
    const condition = projectId ? "project_id=? AND " : "";
    const params = projectId ? [projectId, now()] : [now()];
    const expired = rows(`SELECT id,project_id,to_agent FROM agent_messages WHERE ${condition} status IN ('queued','delivered','processing') AND expires_at<=?`, ...params);
    for (const message of expired) {
      db.prepare("UPDATE agent_messages SET status='expired',error='message timeout',completed_at=? WHERE id=? AND status IN ('queued','delivered','processing')").run(now(), message.id);
      appendMessageEvent(message.project_id, message.id, "message.expired", "system", { toAgent: message.to_agent });
    }
    return expired.length;
  }
  /** appendMessageEvent - 追加消息事件到事件日志，并触发 SSE 通知 */
  function appendMessageEvent(projectId, messageId, eventType, actorAgent, payload = {}) {
    const createdAt = now();
    const result = db.prepare("INSERT INTO agent_message_events(message_id,project_id,event_type,actor_agent,payload,created_at) VALUES (?,?,?,?,?,?)").run(messageId, projectId, eventType, actorAgent ?? null, JSON.stringify(payload), createdAt);
    recordEvent(projectId, messageId ?? projectId, eventType, payload, actorAgent ?? 'system');
    notify({ projectId });
    return { id: Number(result.lastInsertRowid), messageId, projectId, eventType, actorAgent: actorAgent ?? null, payload, createdAt };
  }
  /** assertProject - 验证项目存在性 */
  function assertProject(projectId) {
    if (!row("SELECT id FROM projects WHERE id=?", projectId)) throw new Error("项目不存在");
  }
  /** assertActor - 验证 Agent 在该项目的身份与权限 */
  function assertActor(projectId, agentId, allowedRoles = null) {
    const mailbox = row("SELECT * FROM agent_mailboxes WHERE project_id=? AND agent_id=? AND enabled=1", projectId, agentId);
    if (!mailbox) throw new Error("Agent 未注册到该项目的 mailbox");
    if (["employee", "reviewer"].includes(mailbox.role) && !scopedActor(projectId, agentId) && !row("SELECT id FROM employees WHERE id=? AND enabled=1 AND deleted_at IS NULL", agentId)) throw new Error("员工已停用或删除");
    if (allowedRoles && !allowedRoles.includes(mailbox.role)) throw new Error("Agent 没有执行该操作的权限");
    return mailbox;
  }
  /** ensureMessageAccess - 检查 Agent 是否有权操作该消息（读/确认/完成） */
  function ensureMessageAccess(message, agentId, action) {
    const actor = assertActor(message.project_id, agentId);
    if (action === "read" && actor.agent_id !== message.to_agent && actor.agent_id !== message.from_agent && !["director", "system"].includes(actor.role)) throw new Error("只能读取自己收发的消息");
    if (["ack", "nack", "complete"].includes(action) && actor.agent_id !== message.to_agent && !["director", "system"].includes(actor.role)) throw new Error("只能处理 mailbox 中发给自己的消息");
    return actor;
  }
  /**
   * blockedByDirector - Director 拦截网关：检查员工消息是否包含高风险执行请求
   * @returns 拦截原因字符串，null 表示放行
   */
  function blockedByDirector(input, fromRole, payload) {
    if (!["employee", "reviewer"].includes(fromRole)) return null;
    if (input.type === "request" && /(?:"action"\s*:\s*"(?:execute|launch|start_agent|write_file|delete_file)"|启动其他 agent|执行任务|删除文件)/i.test(payload)) return "员工执行请求必须由 Director 创建任务并经过审批";
    if (input.to === "apix-director" || input.to === "director") {
      if (/(delete|remove|rm\s|-rf|credential|secret|token|启动其他 agent|start another agent|shell)/i.test(payload)) return "员工不能直接向 Director 提交高风险执行请求";
    }
    if (input.toProjectId && input.toProjectId !== input.projectId) return "跨项目消息默认拒绝";
    return null;
  }
  /** publicMessage - 将消息转换为公开视图（自动解析 payload JSON） */
  function publicMessage(message) {
    if (!message) return null;
    return { ...message, payload: (() => { try { return JSON.parse(message.payload); } catch { return message.payload; } })() };
  }

  /** registerMailbox - 注册新的 Agent 邮箱 */
  function registerMailbox(input) {
    assertProject(input.projectId);
    const role = agentRole(input.projectId, input.agentId);
    if (input.role && input.role !== role) throw new Error("mailbox 角色由 ApiX 根据 Agent 身份确定");
    return ensureMailbox(input.projectId, String(input.agentId ?? "").trim(), role);
  }
  /** listMailboxes - 列出项目下所有邮箱 */
  function listMailboxes(projectId) {
    assertProject(projectId);
    return rows("SELECT * FROM agent_mailboxes WHERE project_id=? ORDER BY created_at", projectId);
  }
  /**
   * sendMessage - 发送消息，支持幂等投递、Director 拦截、任务关联
   * 消息状态流转：queued → delivered → processing → completed/rejected/failed/expired
   */
  function sendMessage(input) {
    assertProject(input.projectId);
    const from = String(input.from ?? input.fromAgent ?? "").trim();
    const to = String(input.to ?? input.toAgent ?? "").trim();
    const idempotencyKey = String(input.idempotencyKey ?? "").trim();
    if (!from || !to || !idempotencyKey) throw new Error("消息必须包含 from、to 和 idempotencyKey");
    const fromMailbox = assertActor(input.projectId, from);
    const toMailbox = assertActor(input.projectId, to);
    if (!toMailbox.enabled) throw new Error("目标 Agent mailbox 已停用");
    const payload = messagePayload(input.payload);
    const bytes = messageBytes(payload);
    const maxContextChars = Math.max(1000, Math.min(100000, Number(input.maxContextChars ?? MESSAGE_MAX_BYTES)));
    if (bytes > maxContextChars || bytes > MESSAGE_MAX_BYTES) throw new Error(`消息超过上下文预算（最多 ${Math.min(maxContextChars, MESSAGE_MAX_BYTES)} 字节）`);
    const type = ["request", "response", "event", "artifact_ref", "cancel"].includes(input.type) ? input.type : "request";
    const task = input.taskId ? row('SELECT * FROM tasks WHERE id=? AND project_id=?',input.taskId,input.projectId) : null;
    if (input.taskId && !task) throw new Error('任务不属于当前项目');
    const targetTaskId = input.targetTaskId ?? (task?.employee_id === to ? task.id : null);
    const targetTask = targetTaskId ? row('SELECT * FROM tasks WHERE id=? AND project_id=?',targetTaskId,input.projectId) : null;
    if (targetTaskId && (!targetTask || !['apix-director','director'].includes(to) && targetTask.employee_id !== to)) throw new Error('目标任务与收件员工不匹配');
    const targetRunId = input.targetRunId ?? (targetTaskId ? row("SELECT id FROM runs WHERE task_id=? AND status IN ('starting','running') ORDER BY rowid DESC LIMIT 1",targetTaskId)?.id ?? null : null);
    if (targetRunId && !row("SELECT id FROM runs WHERE id=? AND task_id=? AND status IN ('starting','running')",targetRunId,targetTaskId)) throw new Error('目标运行不属于任务或已结束');
    if (input.sourceRunId && !row("SELECT r.id FROM runs r JOIN tasks t ON t.id=r.task_id WHERE r.id=? AND r.task_id=? AND t.employee_id=? AND t.project_id=?",input.sourceRunId,input.taskId,from,input.projectId)) throw new Error('来源运行不属于发件任务');
    // 消息链：从父消息继承 hop 与 root_task_id（存库推导，不依赖内存状态）；无父则 hop=0、root=当前任务
    const parentMessageId = input.parentMessageId ?? null;
    let hop = 0;
    let rootTaskId = input.taskId ?? null;
    if (parentMessageId) {
      const parent = row("SELECT hop,root_task_id,task_id FROM agent_messages WHERE id=? AND project_id=?", parentMessageId, input.projectId);
      if (!parent) throw new Error("父消息不存在或不属于当前项目");
      hop = Number(parent.hop ?? 0) + 1;
      rootTaskId = parent.root_task_id ?? parent.task_id ?? input.taskId ?? null;
    }
    // 投递前熔断：hop 超上限的消息不投递（落库为 rejected，永不进入 queued/delivered）
    const capped = hop > MAX_HOP;
    const existing = row("SELECT * FROM agent_messages WHERE project_id=? AND idempotency_key=?", input.projectId, idempotencyKey);
    if (existing) {
      if (existing.from_agent !== from || existing.to_agent !== to || existing.type !== type || existing.payload !== payload || existing.reply_to !== (input.replyTo ?? null) || existing.task_id !== (input.taskId ?? null) || existing.target_task_id !== targetTaskId || existing.target_run_id !== targetRunId || existing.source_run_id !== (input.sourceRunId ?? null) || existing.parent_message_id !== parentMessageId) throw new Error('幂等键已被不同消息使用');
      return { ...publicMessage(existing), duplicate: true };
    }
    const blockedReason = blockedByDirector({ ...input, from, to, type }, fromMailbox.role, payload);
    let replyTo = input.replyTo ?? null;
    let correlationId = input.correlationId ?? null;
    if (type === "response") {
      const request = replyTo && row("SELECT * FROM agent_messages WHERE id=? AND project_id=?", replyTo, input.projectId);
      if (!request || request.to_agent !== from || request.from_agent !== to) throw new Error("回复必须关联一条发给当前 Agent 的请求");
      correlationId ||= request.correlation_id ?? request.id;
    }
    if (input.taskId && !row("SELECT id FROM tasks WHERE id=? AND project_id=?", input.taskId, input.projectId)) throw new Error("任务不属于当前项目");
    if (input.conversationId && !row("SELECT id FROM conversations WHERE id=? AND project_id=?", input.conversationId, input.projectId)) throw new Error("对话不属于当前项目");
    const timeoutMs = Math.max(1000, Math.min(MESSAGE_MAX_TIMEOUT_MS, Number(input.timeoutMs ?? MESSAGE_DEFAULT_TIMEOUT_MS)));
    const maxRetries = Math.max(0, Math.min(MESSAGE_MAX_RETRIES, Number(input.maxRetries ?? 3)));
    const createdAt = now();
    const id = randomUUID();
    correlationId ||= type === "response" ? replyTo : id;
    const expiresAt = new Date(Date.now() + timeoutMs).toISOString();
    const rejectionError = capped ? `消息链已达 ${hop} 跳（上限 ${MAX_HOP}），已拦截投递` : blockedReason;
    const status = rejectionError ? "rejected" : "queued";
    db.prepare(`INSERT INTO agent_messages(id,idempotency_key,correlation_id,reply_to,project_id,task_id,conversation_id,from_agent,to_agent,type,status,priority,payload,payload_bytes,context_tokens,timeout_ms,expires_at,max_retries,error,created_at,target_task_id,target_run_id,source_run_id,root_task_id,parent_message_id,hop)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(id, idempotencyKey, correlationId, replyTo, input.projectId, input.taskId ?? null, input.conversationId ?? null, from, to, type, status, input.priority === "high" ? "high" : "normal", payload, bytes, Number.isFinite(Number(input.contextTokens)) ? Number(input.contextTokens) : null, timeoutMs, expiresAt, maxRetries, rejectionError, createdAt,targetTaskId,targetRunId,input.sourceRunId ?? null,rootTaskId,parentMessageId,hop);
    if (rejectionError) db.prepare("UPDATE agent_messages SET completed_at=? WHERE id=?").run(now(), id);
    appendMessageEvent(input.projectId, id, capped ? "chain.capped" : blockedReason ? "director.intercepted" : "message.created", "apix-director", capped ? { rootTaskId, hop, from, to, taskId: input.taskId ?? null, messageId: id, reason: rejectionError } : { reason: blockedReason, from, to, type });
    const saved = publicMessage(row("SELECT * FROM agent_messages WHERE id=?", id));
    return capped ? { ...saved, chainCapped: true } : saved;
  }
  /**
   * receiveMessages - 拉取发给指定 Agent 的待处理消息
   * 将 queued 状态消息标记为 delivered，并返回完整消息列表
   */
  function receiveMessages(input) {
    const projectId = input.projectId;
    const agentId = input.agentId;
    assertProject(projectId);
    assertActor(projectId, agentId);
    expireMessages(projectId);
    const limit = Math.max(1, Math.min(100, Number(input.limit ?? 20)));
    const scope = input.targetTaskId ? ' AND target_task_id=? AND target_run_id=?' : '';
    const params = input.targetTaskId ? [input.targetTaskId,input.targetRunId] : [];
    const messages = rows(`SELECT * FROM agent_messages WHERE project_id=? AND to_agent=? AND status IN ('queued','delivered') AND (next_retry_at IS NULL OR next_retry_at<=?)${scope} ORDER BY CASE priority WHEN 'high' THEN 0 ELSE 1 END,created_at,id LIMIT ?`, projectId, agentId, now(), ...params, limit);
    for (const message of messages) {
      if (message.status === 'delivered') continue;
      db.prepare("UPDATE agent_messages SET status='delivered',delivered_at=? WHERE id=? AND status='queued'").run(now(), message.id);
      appendMessageEvent(projectId, message.id, "message.delivered", agentId, {});
    }
    // Re-deliver unacknowledged messages; only mark the returned batch as delivered.
    return messages.map(message => publicMessage(row("SELECT * FROM agent_messages WHERE id=?", message.id)));
  }
  /** ackMessage - 确认收到消息，将状态从 delivered 转为 processing */
  function ackMessage(id, input) {
    expireMessages();
    const message = row("SELECT * FROM agent_messages WHERE id=?", id);
    if (!message) throw new Error("消息不存在");
    ensureMessageAccess(message, input.agentId, "ack");
    if (!["delivered", "queued"].includes(message.status)) return publicMessage(message);
    if (message.next_retry_at && message.next_retry_at > now()) throw new Error('尚未到达重试时间');
    // ack 即续租：超时从"领取时刻"重新起算，而不是从投递时刻固定不变。
    // 否则一个已经领取、正在处理的长任务会在处理途中被判定过期，
    // 完成确认随即被 expireMessages 吞掉。
    const renewedAt = new Date(Date.now() + Math.max(1000, Number(message.timeout_ms) || MESSAGE_DEFAULT_TIMEOUT_MS)).toISOString();
    db.prepare("UPDATE agent_messages SET status='processing',acknowledged_at=?,expires_at=? WHERE id=? AND status IN ('delivered','queued')").run(now(), renewedAt, id);
    const attemptNo = message.retry_count + 1;
    db.prepare("INSERT OR IGNORE INTO agent_message_attempts(id,message_id,attempt_no,status,created_at) VALUES (?,?,?,?,?)").run(randomUUID(), id, attemptNo, "processing", now());
    appendMessageEvent(message.project_id, id, "message.acknowledged", input.agentId, { attemptNo });
    return publicMessage(row("SELECT * FROM agent_messages WHERE id=?", id));
  }
  /** completeMessage - 标记消息处理完成 */
  function completeMessage(id, input) {
    expireMessages();
    const message = row("SELECT * FROM agent_messages WHERE id=?", id);
    if (!message) throw new Error("消息不存在");
    ensureMessageAccess(message, input.agentId, "complete");
    // 已完成的重复确认是幂等的，直接返回原状态。
    // 但过期/失败/拒绝不能被当成"确认成功"：此前这里静默返回，
    // 员工以为交付已记录，宿主却从未收到完成事件。
    if (message.status === "expired") throw new Error("消息已超时，完成确认未记录；请重新发送或向 ApiX 报告");
    if (["failed", "rejected"].includes(message.status)) throw new Error("消息已终止，不能确认完成");
    if (!["processing", "delivered", "queued"].includes(message.status)) return publicMessage(message);
    db.prepare("UPDATE agent_messages SET status='completed',completed_at=?,error=NULL WHERE id=? AND status IN ('processing','delivered','queued')").run(now(), id);
    db.prepare("UPDATE agent_message_attempts SET status='completed' WHERE message_id=? AND status='processing'").run(id);
    appendMessageEvent(message.project_id, id, "message.completed", input.agentId, {});
    return publicMessage(row("SELECT * FROM agent_messages WHERE id=?", id));
  }
  /**
   * nackMessage - 拒绝消息，支持指数退避重试
   * 重试间隔 = min(60s, 2^retryCount)，超过最大重试次数则标记为 failed
   */
  function nackMessage(id, input) {
    expireMessages();
    const message = row("SELECT * FROM agent_messages WHERE id=?", id);
    if (!message) throw new Error("消息不存在");
    ensureMessageAccess(message, input.agentId, "ack");
    if (!["queued", "delivered", "processing"].includes(message.status)) return publicMessage(message);
    const retryable = input.retryable !== false && message.retry_count < message.max_retries;
    const retryCount = message.retry_count + (retryable ? 1 : 0);
    const status = retryable ? "queued" : "failed";
    const nextRetryAt = retryable ? new Date(Date.now() + Math.min(60000, 1000 * 2 ** message.retry_count)).toISOString() : null;
    db.prepare("UPDATE agent_messages SET status=?,retry_count=?,next_retry_at=?,error=?,completed_at=CASE WHEN ?='failed' THEN ? ELSE completed_at END WHERE id=?").run(status, retryCount, nextRetryAt, String(input.error ?? "message rejected").slice(0, 1000), status, now(), id);
    db.prepare("UPDATE agent_message_attempts SET status='failed',error=? WHERE message_id=? AND status='processing'").run(String(input.error ?? "message rejected").slice(0, 1000), id);
    appendMessageEvent(message.project_id, id, retryable ? "message.retry_scheduled" : "message.failed", input.agentId, { retryCount, nextRetryAt, error: input.error ?? null });
    return publicMessage(row("SELECT * FROM agent_messages WHERE id=?", id));
  }
  /** rejectMessage - Director 或 System 强制拒绝消息 */
  function rejectMessage(id, input) {
    const message = row("SELECT * FROM agent_messages WHERE id=?", id);
    if (!message) throw new Error("消息不存在");
    assertActor(message.project_id, input.agentId, ["director", "system"]);
    const result = db.prepare("UPDATE agent_messages SET status='rejected',error=?,completed_at=? WHERE id=? AND status IN ('queued','delivered','processing')").run(String(input.reason ?? "Director rejected").slice(0, 1000), now(), id);
    if (!result.changes) return publicMessage(message);
    appendMessageEvent(message.project_id, id, "director.intercepted", input.agentId, { reason: input.reason ?? "Director rejected" });
    return publicMessage(row("SELECT * FROM agent_messages WHERE id=?", id));
  }
  /** messageDetails - 获取消息详情，包含尝试记录、事件日志和关联交付物 */
  function messageDetails(id, agentId) {
    const message = row("SELECT * FROM agent_messages WHERE id=?", id);
    if (!message) throw new Error("消息不存在");
    ensureMessageAccess(message, agentId, "read");
    return { message: publicMessage(message), attempts: rows("SELECT * FROM agent_message_attempts WHERE message_id=? ORDER BY attempt_no", id), events: rows("SELECT * FROM agent_message_events WHERE message_id=? ORDER BY id", id).map((item) => ({ ...item, payload: JSON.parse(item.payload) })), artifacts: rows("SELECT * FROM agent_message_artifacts WHERE message_id=?", id) };
  }
  /** messageThread - 获取同一 correlationId 下的消息线程 */
  function messageThread(projectId, correlationId, agentId) {
    assertActor(projectId, agentId);
    if (!correlationId) throw new Error("缺少 correlationId");
    return rows("SELECT * FROM agent_messages WHERE project_id=? AND correlation_id=? AND (from_agent=? OR to_agent=? OR ? IN ('apix-director','system')) ORDER BY created_at,id", projectId, correlationId, agentId, agentId, agentId).map(publicMessage);
  }
  /** messageEventsSince - 获取指定 ID 之后的消息事件（用于 SSE 增量同步） */
  function messageEventsSince(projectId, agentId, afterId = 0) {
    const mailbox = assertActor(projectId, agentId);
    expireMessages(projectId);
    const events = rows("SELECT e.* FROM agent_message_events e LEFT JOIN agent_messages m ON m.id=e.message_id WHERE e.project_id=? AND e.id>? AND (m.to_agent=? OR m.from_agent=? OR ? IN ('director','system')) ORDER BY e.id LIMIT 200", projectId, Number(afterId) || 0, agentId, agentId, mailbox.role).map((item) => ({ ...item, payload: JSON.parse(item.payload) }));
    return events;
  }
  /**
   * acquireLock - 获取资源租约锁
   * TTL 范围：1 秒 ~ 1 小时，同一资源只允许一个活跃锁
   */
  function acquireLock(input) {
    assertProject(input.projectId);
    assertActor(input.projectId, input.agentId);
    const resourceType = String(input.resourceType ?? "resource").trim();
    const resourceKey = String(input.resourceKey ?? "").trim();
    if (!["file", "directory", "repository", "worktree", "resource"].includes(resourceType) || !resourceKey) throw new Error("锁资源无效");
    if (input.taskId && !row("SELECT id FROM tasks WHERE id=? AND project_id=?", input.taskId, input.projectId)) throw new Error("锁关联的任务不属于当前项目");
    const ttlMs = Math.max(1000, Math.min(60 * 60 * 1000, Number(input.ttlMs ?? 60000)));
    const active = row("SELECT * FROM agent_locks WHERE project_id=? AND resource_type=? AND resource_key=? AND released_at IS NULL", input.projectId, resourceType, resourceKey);
    if (active && new Date(active.expires_at).getTime() > Date.now() && active.owner_agent_id !== input.agentId) throw new Error("资源已被其他 Agent 锁定");
    if (active) db.prepare("UPDATE agent_locks SET released_at=? WHERE id=?").run(now(), active.id);
    const lock = { id: randomUUID(), projectId: input.projectId, resourceType, resourceKey, ownerAgentId: input.agentId, taskId: input.taskId ?? null, leaseId: randomUUID(), expiresAt: new Date(Date.now() + ttlMs).toISOString(), createdAt: now() };
    db.prepare("INSERT INTO agent_locks(id,project_id,resource_type,resource_key,owner_agent_id,task_id,lease_id,expires_at,created_at) VALUES (?,?,?,?,?,?,?,?,?)").run(lock.id, lock.projectId, lock.resourceType, lock.resourceKey, lock.ownerAgentId, lock.taskId, lock.leaseId, lock.expiresAt, lock.createdAt);
    appendMessageEvent(input.projectId, null, "lock.acquired", input.agentId, { lockId: lock.id, resourceType, resourceKey });
    return lock;
  }
  /** renewLock - 续租锁，只能续租自己持有的未过期锁 */
  function renewLock(id, input) {
    const lock = row("SELECT * FROM agent_locks WHERE id=? AND released_at IS NULL", id);
    if (!lock || lock.owner_agent_id !== input.agentId) throw new Error("只能续租自己持有的锁");
    if (new Date(lock.expires_at).getTime() <= Date.now()) throw new Error("锁租约已过期");
    const expiresAt = new Date(Date.now() + Math.max(1000, Math.min(60 * 60 * 1000, Number(input.ttlMs ?? 60000)))).toISOString();
    db.prepare("UPDATE agent_locks SET expires_at=? WHERE id=?").run(expiresAt, id);
    return { ...lock, expiresAt };
  }
  /** releaseLock - 释放锁，只有持有者或 Director 可以释放 */
  function releaseLock(id, input) {
    const lock = row("SELECT * FROM agent_locks WHERE id=? AND released_at IS NULL", id);
    if (!lock) throw new Error("锁不存在或已释放");
    const actor = assertActor(lock.project_id, input.agentId);
    if (lock.owner_agent_id !== input.agentId && !["director", "system"].includes(actor.role)) throw new Error("只有锁持有者或 Director 可以释放锁");
    db.prepare("UPDATE agent_locks SET released_at=? WHERE id=?").run(now(), id);
    appendMessageEvent(lock.project_id, null, "lock.released", input.agentId, { lockId: id, resourceType: lock.resource_type, resourceKey: lock.resource_key });
    return { released: true };
  }
  /** listLocks - 列出项目下的锁，可选包含已释放的 */
  function listLocks(projectId, includeReleased = false) {
    assertProject(projectId);
    db.prepare("UPDATE agent_locks SET released_at=? WHERE released_at IS NULL AND expires_at<=?").run(now(), now());
    return rows(`SELECT * FROM agent_locks WHERE project_id=? ${includeReleased ? "" : "AND released_at IS NULL"} ORDER BY created_at DESC`, projectId);
  }
  /** attachMessageArtifact - 将交付物关联到消息，用于消息结果追溯 */
  function attachMessageArtifact(messageId, input) {
    const message = row("SELECT * FROM agent_messages WHERE id=?", messageId);
    if (!message) throw new Error("消息不存在");
    const actor = assertActor(message.project_id, input.agentId);
    if (actor.agent_id !== message.from_agent && !["director", "system"].includes(actor.role)) throw new Error("只有消息发送者或 Director 可以附加交付物");
    const artifact = row("SELECT a.*,t.project_id FROM artifacts a JOIN runs r ON r.id=a.run_id JOIN tasks t ON t.id=r.task_id WHERE a.id=?", input.artifactId);
    if (!artifact || artifact.project_id !== message.project_id) throw new Error("交付物不存在或不属于当前项目");
    const digest = createHash("sha256").update(artifact.content).digest("hex");
    if (input.digest && input.digest !== digest) throw new Error("交付物摘要不匹配");
    db.prepare("INSERT OR REPLACE INTO agent_message_artifacts(message_id,artifact_id,kind,digest,excerpt,source_task_id,created_at) VALUES (?,?,?,?,?,?,?)").run(messageId, artifact.id, input.kind ?? artifact.kind, digest, String(input.excerpt ?? artifact.content.slice(0, 1000)), artifact.run_id ? row("SELECT task_id FROM runs WHERE id=?", artifact.run_id)?.task_id : null, now());
    appendMessageEvent(message.project_id, message.id, "message.artifact_attached", input.agentId, { artifactId: artifact.id, digest });
    return rows("SELECT * FROM agent_message_artifacts WHERE message_id=?", messageId);
  }
  return { ensureMailbox, appendMessageEvent, publicMessage, registerMailbox, listMailboxes, sendMessage, receiveMessages, ackMessage, nackMessage, completeMessage, rejectMessage, messageDetails, messageThread, messageEventsSince, acquireLock, renewLock, releaseLock, listLocks, attachMessageArtifact };
}
