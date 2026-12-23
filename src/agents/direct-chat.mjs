import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, realpathSync, statSync } from 'node:fs';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { ensureModuleSchema } from '../../dist/src/infrastructure/schema.js';

const RUNNING_TURNS = new Set(['running', 'stopping']);
const QUEUED_OR_RUNNING = new Set(['awaiting_approval', 'queued', 'running', 'stopping']);
const RETRYABLE_TURNS = new Set(['failed', 'cancelled', 'unknown']);
const TURN_COLUMNS = {
  status: 'status', queueReason: 'queue_reason', permissionMode: 'permission_mode',
  managerVersion: 'manager_version', employeeVersion: 'employee_version', approvedBy: 'approved_by',
  reservationId: 'reservation_id', pid: 'pid', exitCode: 'exit_code', stopEvidence: 'stop_evidence',
  error: 'error', inputTokens: 'input_tokens', outputTokens: 'output_tokens',
  startedAt: 'started_at', endedAt: 'ended_at',
};
const MESSAGE_COLUMNS = { content: 'content', thinking: 'thinking', toolsJson: 'tools_json', status: 'status', error: 'error' };

function fail(message, statusCode = 400) {
  const error = new Error(message);
  error.statusCode = statusCode;
  throw error;
}

export function createDirectChatService(deps) {
  const {
    db, row, rows, now, dataDir, permissions, scheduling, executionControl, agentProviders,
    commandFor, piShellEnvironment, runtimeAdapters, runBackendAvailable, runtimeSettings,
    gitRoot, managerApiKeys, openRuntime, redactText, projectFor,
  } = deps;

  ensureModuleSchema(db, 'agents-direct-chat');

  const activeHandles = new Map();
  const subscribers = new Map();
  const pumpRunning = new Set();
  const pumpAgain = new Set();

  // 服务重启后旧子进程无法被安全接管：保留为 unknown，绝不自动重放或伪造已停止。
  const staleTurns = rows("SELECT * FROM external_chat_turns WHERE status IN ('running','stopping')");
  if (staleTurns.length) {
    const stamp = now();
    db.exec('BEGIN');
    try {
      db.prepare("UPDATE external_chat_turns SET status='unknown',stop_evidence='unknown',error='服务重启，原进程无法重新接管，状态记为未知',ended_at=?,updated_at=?,version=version+1 WHERE status IN ('running','stopping')").run(stamp, stamp);
      db.prepare("UPDATE external_chat_messages SET status='unknown',error='服务重启，运行状态未知；不会自动重放',updated_at=?,version=version+1 WHERE role='assistant' AND status IN ('queued','running') AND id IN (SELECT assistant_message_id FROM external_chat_turns WHERE status='unknown' AND ended_at=?)").run(stamp, stamp);
      db.exec('COMMIT');
    } catch (error) { db.exec('ROLLBACK'); throw error; }
    for (const stale of staleTurns) {
      if (stale.reservation_id) { try { scheduling.settle(stale.reservation_id, null, false); } catch { /* 保留原始预留状态 */ } }
    }
  }

  function parseTools(value) {
    try { const parsed = JSON.parse(value || '[]'); return Array.isArray(parsed) ? parsed : []; } catch { return []; }
  }

  function publicThread(r) {
    if (!r) return null;
    return {
      id: r.id, projectId: r.project_id, agentId: r.agent_id, title: r.title,
      messageCount: Number(r.message_count ?? 0), latestTurnStatus: r.latest_turn_status ?? null,
      createdAt: r.created_at, updatedAt: r.updated_at,
    };
  }

  function publicMessage(r) {
    return {
      id: r.id, threadId: r.thread_id, role: r.role, content: r.content, thinking: r.thinking,
      tools: parseTools(r.tools_json), status: r.status, error: r.error, version: r.version,
      createdAt: r.created_at, updatedAt: r.updated_at,
    };
  }

  function publicTurn(r) {
    return {
      id: r.id, threadId: r.thread_id, projectId: r.project_id, agentId: r.agent_id, runtime: r.runtime,
      userMessageId: r.user_message_id, assistantMessageId: r.assistant_message_id, retryOf: r.retry_of,
      status: r.status, queueReason: r.queue_reason, permissionMode: r.permission_mode, approvedBy: r.approved_by,
      exitCode: r.exit_code, stopEvidence: r.stop_evidence, error: r.error,
      inputTokens: r.input_tokens, outputTokens: r.output_tokens, version: r.version,
      createdAt: r.created_at, startedAt: r.started_at, endedAt: r.ended_at, updatedAt: r.updated_at,
    };
  }

  function notify(threadId, kind, value) {
    const set = subscribers.get(threadId);
    if (!set) return;
    for (const listener of [...set]) {
      try { listener(kind, value); } catch { /* 单个订阅者异常不影响执行 */ }
    }
  }

  function touchThread(threadId, stamp = now()) {
    db.prepare('UPDATE external_chat_threads SET updated_at=? WHERE id=?').run(stamp, threadId);
  }

  function updateTurn(turnId, patch) {
    const sets = [], params = [];
    for (const [key, column] of Object.entries(TURN_COLUMNS)) {
      if (Object.hasOwn(patch, key)) { sets.push(`${column}=?`); params.push(patch[key]); }
    }
    sets.push('version=version+1', 'updated_at=?');
    params.push(now(), turnId);
    db.prepare(`UPDATE external_chat_turns SET ${sets.join(',')} WHERE id=?`).run(...params);
    const turn = publicTurn(row('SELECT * FROM external_chat_turns WHERE id=?', turnId));
    touchThread(turn.threadId);
    notify(turn.threadId, 'turn', turn);
    return turn;
  }

  function updateMessage(messageId, patch, broadcast = true) {
    const sets = [], params = [];
    for (const [key, column] of Object.entries(MESSAGE_COLUMNS)) {
      if (Object.hasOwn(patch, key)) { sets.push(`${column}=?`); params.push(patch[key]); }
    }
    sets.push('version=version+1', 'updated_at=?');
    params.push(now(), messageId);
    db.prepare(`UPDATE external_chat_messages SET ${sets.join(',')} WHERE id=?`).run(...params);
    const message = publicMessage(row('SELECT * FROM external_chat_messages WHERE id=?', messageId));
    if (broadcast) notify(message.threadId, 'message', message);
    return message;
  }

  const threadSelect = `SELECT t.*,(SELECT COUNT(*) FROM external_chat_messages m WHERE m.thread_id=t.id AND m.role='user') AS message_count,
    (SELECT tt.status FROM external_chat_turns tt WHERE tt.thread_id=t.id ORDER BY tt.rowid DESC LIMIT 1) AS latest_turn_status
    FROM external_chat_threads t`;

  function listThreads(projectId) {
    projectFor(projectId);
    return rows(`${threadSelect} WHERE t.project_id=? ORDER BY t.updated_at DESC,t.rowid DESC`, projectId).map(publicThread);
  }

  function getThread(projectId, threadId) {
    projectFor(projectId);
    const thread = row(`${threadSelect} WHERE t.id=? AND t.project_id=?`, threadId, projectId);
    if (!thread) fail('对话不属于当前项目或不存在', 404);
    const messages = rows('SELECT * FROM external_chat_messages WHERE thread_id=? ORDER BY rowid', threadId).map(publicMessage);
    const turns = rows('SELECT * FROM external_chat_turns WHERE thread_id=? ORDER BY rowid', threadId).map(publicTurn);
    return { thread: publicThread(thread), messages, turns };
  }

  function getTurnInProject(projectId, turnId) {
    const turn = row('SELECT * FROM external_chat_turns WHERE id=? AND project_id=?', turnId, projectId);
    if (!turn) fail('消息运行记录不属于当前项目或不存在', 404);
    return turn;
  }

  function assertAgentUsable(projectId, agentId) {
    if (typeof agentId !== 'string' || !agentId) fail('请选择外部 Agent');
    const agent = row('SELECT id,name,runtime FROM employees WHERE id=? AND enabled=1 AND deleted_at IS NULL', agentId);
    if (!agent) fail('所选外部 Agent 不存在或已停用');
    if (runtimeSettings(agent.id).backend !== 'cli') fail('该连接当前不是 CLI 运行方式；旧 ACP 会话请在旧任务会话中续接');
    const command = commandFor(agent.runtime);
    if (!command || !runBackendAvailable(agent.runtime, agent.id)) fail('所选外部 Agent 的 CLI 当前不可用');
    if (command.protocol === 'acp') fail('该适配器使用 ACP 协议，请通过旧任务会话或导入会话运行');
    const decision = permissions.decision(projectId, agent.id);
    if (decision === 'deny') fail('当前项目或 Agent 为只读权限，无法发送消息');
    if (decision === 'ask' && command.protocol === 'amp') fail('Amp 非交互模式不支持逐次确认，请调整权限或更换 Agent');
    return { agent, command, decision };
  }

  function safeText(value, limit = 1500) {
    let text = '';
    const extract = (v, depth = 0) => {
      if (depth > 6 || v == null) return;
      if (typeof v === 'string') { text += v; return; }
      if (Array.isArray(v)) {
        for (const item of v.slice(0, 80)) {
          if (item && typeof item === 'object' && typeof item.text === 'string' && (item.type === 'text' || !item.type)) text += (text && !text.endsWith('\n') ? '\n' : '') + item.text;
          else if (item && typeof item === 'object' && typeof item.thinking === 'string') text += (text && !text.endsWith('\n') ? '\n' : '') + item.thinking;
          else extract(item, depth + 1);
        }
        return;
      }
      if (typeof v === 'object') {
        if (typeof v.text === 'string') { text += v.text; return; }
        if (v.content !== undefined) { extract(v.content, depth + 1); if (text) return; }
        try { text += JSON.stringify(v); } catch { text += String(v); }
        return;
      }
      text += String(v);
    };
    extract(value);
    return redactText(text.slice(0, limit * 2)).slice(0, limit);
  }

  function messageText(message) {
    if (!message || typeof message !== 'object') return '';
    if (typeof message.content === 'string') return message.content;
    return safeText(message.content, 200000);
  }

  function messageThinking(message) {
    if (!message || !Array.isArray(message.content)) return '';
    const parts = message.content.filter(b => b && b.type === 'thinking' && typeof b.thinking === 'string').map(b => b.thinking);
    return parts.length ? safeText(parts.join('\n'), 50000) : '';
  }

  function toMessageStatus(turnStatus) {
    if (turnStatus === 'completed') return 'done';
    return turnStatus;
  }

  function contextPrompt(threadId, turn) {
    if (turn.runtime === 'pi') return turn.prompt;
    const previous = rows(`SELECT um.content AS user_text,am.content AS assistant_text FROM external_chat_turns t
      JOIN external_chat_messages um ON um.id=t.user_message_id
      JOIN external_chat_messages am ON am.id=t.assistant_message_id
      WHERE t.thread_id=? AND t.status='completed' AND t.id<>? ORDER BY t.rowid DESC LIMIT 6`, threadId, turn.id).reverse();
    if (!previous.length) return turn.prompt;
    const history = previous.map(item => `用户：${item.user_text.slice(0, 1500)}\n助手：${item.assistant_text.slice(0, 2500)}`).join('\n\n');
    return `以下是同一直聊中此前的对话记录，仅供上下文参考：\n${history}\n\n用户最新消息：\n${turn.prompt}`;
  }

  function pumpThread(threadId) {
    if (pumpRunning.has(threadId)) { pumpAgain.add(threadId); return Promise.resolve(); }
    pumpRunning.add(threadId);
    const run = (async () => {
      do {
        pumpAgain.delete(threadId);
        let continueLoop = true;
        while (continueLoop) {
          continueLoop = false;
          try {
            const next = row("SELECT id,status FROM external_chat_turns WHERE thread_id=? AND status IN ('awaiting_approval','queued','running','stopping') ORDER BY rowid LIMIT 1", threadId);
            if (!next || next.status !== 'queued') break;
            const started = await startTurn(next.id);
            if (!started) {
              const after = row('SELECT status FROM external_chat_turns WHERE id=?', next.id);
              if (after && ['failed', 'cancelled'].includes(after.status)) continueLoop = true;
              break;
            }
            break;
          } catch (error) {
            process.stderr.write(`直聊队列调度失败：${error?.message ?? error}\n`);
            break;
          }
        }
      } while (pumpAgain.has(threadId));
    })().finally(() => pumpRunning.delete(threadId));
    return run;
  }

  function schedulePump(threadId) {
    setImmediate(() => { void pumpThread(threadId).catch(error => process.stderr.write(`直聊调度异常：${error?.message ?? error}\n`)); });
  }

  async function startTurn(turnId) {
    const turn = row('SELECT * FROM external_chat_turns WHERE id=?', turnId);
    if (!turn || turn.status !== 'queued') return false;
    for (const active of activeHandles.values()) {
      if (active.threadId === turn.thread_id && active.handle.isActive()) return false;
    }
    const project = projectFor(turn.project_id);
    const thread = row('SELECT * FROM external_chat_threads WHERE id=?', turn.thread_id);
    if (!thread) fail('对话不存在');
    if (!existsSync(project.path) || !statSync(project.path).isDirectory()) {
      markUnstartedFailure(turn, '项目目录已不存在或不可访问');
      return false;
    }

    let usable;
    try { usable = assertAgentUsable(turn.project_id, turn.agent_id); }
    catch (error) {
      if (permissions.decision(turn.project_id, turn.agent_id) === 'deny') {
        updateTurn(turn.id, { status: 'cancelled', error: error.message, endedAt: now() });
        updateMessage(turn.assistant_message_id, { status: 'cancelled', error: error.message });
      } else updateTurn(turn.id, { queueReason: error.message });
      return false;
    }

    const managerVersion = permissions.get(turn.project_id).version;
    const employeeVersion = permissions.get(turn.project_id, turn.agent_id).version;
    if (usable.decision === 'ask' && turn.approved_by !== 'user') {
      updateTurn(turn.id, { status: 'awaiting_approval', permissionMode: 'ask', queueReason: '逐次确认模式需要批准本轮' });
      updateMessage(turn.assistant_message_id, { status: 'awaiting_approval' });
      return false;
    }
    if (turn.approved_by === 'user' && (managerVersion !== turn.manager_version || employeeVersion !== turn.employee_version)) {
      updateTurn(turn.id, { status: 'awaiting_approval', permissionMode: usable.decision, queueReason: '权限策略已变化，请重新批准本轮' });
      updateMessage(turn.assistant_message_id, { status: 'awaiting_approval' });
      return false;
    }

    const execPolicy = executionControl.get(turn.project_id);
    const pausedRuntime = execPolicy.runtimePauses.find(item => item.runtime === turn.runtime);
    if (execPolicy.paused) { updateTurn(turn.id, { queueReason: '项目已暂停新任务' }); return false; }
    if (pausedRuntime) { updateTurn(turn.id, { queueReason: `${turn.runtime} 已暂停：${pausedRuntime.reason}` }); return false; }

    const activeTaskRows = rows("SELECT employee_id FROM tasks WHERE project_id=? AND status IN ('running','stopping')", turn.project_id);
    const activeChatRows = rows("SELECT agent_id FROM external_chat_turns WHERE project_id=? AND status IN ('running','stopping') AND id<>?", turn.project_id, turn.id);
    const projectBusy = activeTaskRows.length + activeChatRows.length;
    const employeeBusy = activeTaskRows.filter(t => t.employee_id === turn.agent_id).length + activeChatRows.filter(t => t.agent_id === turn.agent_id).length;
    if (projectBusy >= execPolicy.projectLimit) { updateTurn(turn.id, { queueReason: `项目并发已满（${execPolicy.projectLimit}）` }); return false; }
    if (employeeBusy >= execPolicy.employeeLimit) { updateTurn(turn.id, { queueReason: `Agent 并发已满（${execPolicy.employeeLimit}）` }); return false; }

    const budgetReason = scheduling.admission({ id: `direct-chat:${turn.id}`, project_id: turn.project_id, employee_id: turn.agent_id });
    if (budgetReason) { updateTurn(turn.id, { queueReason: budgetReason }); return false; }

    const spec = scheduling.taskSpec(`direct-chat:${turn.id}`);
    const reservationId = `apix:direct-chat:${turn.id}`;
    try { scheduling.reserve(reservationId, turn.project_id, turn.agent_id, spec); }
    catch (error) { updateTurn(turn.id, { queueReason: error.message }); return false; }

    let handle = null;
    try {
      const skipGit = turn.runtime === 'codex' ? !(await gitRoot(project.path)) : false;
      if (row('SELECT status FROM external_chat_turns WHERE id=?', turn.id)?.status !== 'queued') {
        scheduling.settle(reservationId, null, true);
        return false;
      }
      const recheckDecision = permissions.decision(turn.project_id, turn.agent_id);
      if (recheckDecision === 'deny') {
        scheduling.settle(reservationId, null, true);
        updateTurn(turn.id, { status: 'cancelled', error: '准备期间权限已收紧为只读', endedAt: now() });
        updateMessage(turn.assistant_message_id, { status: 'cancelled', error: '准备期间权限已收紧为只读' });
        return false;
      }
      const providerConfig = agentProviders.prepare(turn.agent_id, turn.runtime, process.env, managerApiKeys());
      const profile = scheduling.profile(turn.agent_id);
      const baseArgs = turn.runtime === 'pi'
        ? ['--mode', 'rpc', '--session-id', thread.native_session_id, '--session-dir', thread.session_dir, '--no-extensions']
        : runtimeAdapters.args(turn.runtime, recheckDecision === 'allow', skipGit);
      const args = [...baseArgs, ...runtimeAdapters.modelArgs(turn.runtime, profile.model || ''), ...providerConfig.args];
      const cwd = realpathSync.native(project.path);
      const sessionDir = thread.session_dir;
      const relSession = relative(resolve(dataDir), resolve(sessionDir));
      if (isAbsolute(relSession) || relSession.startsWith('..' + sep) || relSession === '..') throw new Error('直聊会话目录非法');
      mkdirSync(sessionDir, { recursive: true });

      handle = openRuntime({
        command: usable.command, args, cwd, runtime: turn.runtime, format: runtimeAdapters.format(turn.runtime),
        prompt: contextPrompt(turn.thread_id, turn), runId: turn.id, fullAccess: recheckDecision === 'allow', readOnly: false,
        env: {
          ...(turn.runtime === 'pi' ? piShellEnvironment(providerConfig.env) : providerConfig.env),
          APIX_PROJECT_ID: turn.project_id, APIX_AGENT_ID: turn.agent_id, APIX_DIRECT_CHAT: '1',
        },
      });
      const active = {
        id: turn.id, threadId: turn.thread_id, projectId: turn.project_id, agentId: turn.agent_id, runtime: turn.runtime,
        handle, reservationId, content: '', thinking: '', tools: [], stderr: '',
        stopRequested: false, aborted: false, settled: false, gotAgentEnd: false,
        failed: false, failureText: '', lastStopReason: '', inputTokens: null, outputTokens: null,
        deltaSinceEnd: 0, thinkingSinceEnd: 0, afterMessageEnd: false, afterThinkingEnd: false,
        closed: false, flushTimer: null, stopTimer: null, agentEndTimer: null, watchdog: null,
        seenItems: new Set(), toolCounter: 0, firstTextFlushed: false,
      };
      activeHandles.set(turn.id, active);
      const stamp = now();
      updateTurn(turn.id, { status: 'running', queueReason: null, reservationId, pid: handle.pid ?? null, startedAt: stamp, stopEvidence: null });
      updateMessage(turn.assistant_message_id, { status: 'running', error: null });
      active.watchdog = setInterval(() => {
        try {
          if (active.closed || !active.handle.isActive()) return;
          const decision = permissions.decision(active.projectId, active.agentId);
          const versionsChanged = permissions.get(active.projectId).version !== managerVersion || permissions.get(active.projectId, active.agentId).version !== employeeVersion;
          if (decision === 'deny' || versionsChanged) {
            active.permissionStopped = true;
            requestActiveStop(active, '运行期间权限已收紧或变更，已请求停止');
          }
        } catch { /* 下一轮看门狗继续核对 */ }
      }, 1000);
      active.watchdog.unref?.();
      void consumeActive(active).catch(error => handleConsumerCrash(active, error));
      return true;
    } catch (error) {
      process.stderr.write(`直聊启动失败：${error?.stack ?? error}
`);
      try { if (handle) await handle.close(); } catch { /* 清理失败不覆盖启动错误 */ }
      activeHandles.delete(turn.id);
      try { scheduling.settle(reservationId, null, true); } catch { /* 保留原记录 */ }
      markUnstartedFailure(turn, redactText(String(error?.message ?? error)));
      return false;
    }
  }

  function markUnstartedFailure(turn, message) {
    updateTurn(turn.id, { status: 'failed', error: message, endedAt: now(), queueReason: null });
    updateMessage(turn.assistant_message_id, { status: 'failed', error: message });
    schedulePump(turn.thread_id);
  }

  function requestActiveStop(active, reason = '') {
    if (active.closed || active.stopRequested) return;
    active.stopRequested = true;
    updateTurn(active.id, { status: 'stopping' });
    try { active.handle.interrupt(); } catch { /* 超时看门狗兜底 */ }
    active.stopTimer = setTimeout(() => {
      if (active.closed) return;
      updateTurn(active.id, { status: 'unknown', stopEvidence: 'unknown', error: reason || '已请求停止，但尚未收到进程退出确认' });
      updateMessage(row('SELECT assistant_message_id AS id FROM external_chat_turns WHERE id=?', active.id)?.id, { status: 'unknown', error: '停止证据尚未确认，进程退出前不会启动同会话新进程' });
    }, 8000);
    active.stopTimer.unref?.();
  }

  function scheduleFlush(active) {
    if (active.flushTimer || active.closed) return;
    active.flushTimer = setTimeout(() => {
      active.flushTimer = null;
      flushActive(active);
    }, 35);
  }

  function flushActive(active) {
    if (active.closed) return;
    if (active.flushTimer) { clearTimeout(active.flushTimer); active.flushTimer = null; }
    const content = redactText(active.content).slice(0, 200000);
    const thinking = redactText(active.thinking).slice(0, 60000);
    updateMessage(row('SELECT assistant_message_id AS id FROM external_chat_turns WHERE id=?', active.id).id, {
      content, thinking, toolsJson: JSON.stringify(active.tools.slice(-60)), status: 'running', error: null,
    });
  }

  function appendText(active, field, delta) {
    if (typeof delta !== 'string' || !delta) return;
    if (active[field].length >= 200000) return;
    const separatorField = field === 'content' ? 'afterMessageEnd' : 'afterThinkingEnd';
    const separator = active[separatorField] && active[field].length ? '\n\n' : '';
    active[separatorField] = false;
    active[field] += separator + delta;
    if (field === 'content') { active.deltaSinceEnd += delta.length; } else { active.thinkingSinceEnd += delta.length; }
    const firstChunk = field === 'content' && !active.firstTextFlushed;
    if (firstChunk) {
      active.firstTextFlushed = true;
      flushActive(active);
    } else scheduleFlush(active);
  }

  function upsertTool(active, item, phase) {
    const externalId = item.toolCallId != null ? String(item.toolCallId) : (item.id != null ? String(item.id) : '');
    const name = String(item.toolName ?? item.name ?? 'tool').slice(0, 80);
    let tool = externalId ? active.tools.find(t => t.id === externalId) : null;
    if (!tool && !externalId && phase !== 'start') {
      tool = [...active.tools].reverse().find(t => t.name === name && t.status === 'running');
    }
    if (!tool) {
      tool = { id: externalId || `local-${++active.toolCounter}`, name, status: 'running', args: '', output: '' };
      active.tools.push(tool);
      if (active.tools.length > 60) active.tools.splice(0, active.tools.length - 60);
    }
    if (phase === 'start') {
      tool.status = 'running';
      tool.args = safeText(item.args ?? item.input, 1200);
    } else if (phase === 'update') {
      const partial = safeText(item.partialResult ?? item.result ?? item.output, 1500);
      if (partial) tool.output = partial;
    } else {
      tool.status = item.isError ? 'error' : 'done';
      const result = safeText(item.result ?? item.output, 1800);
      if (result) tool.output = result;
      tool.endedAt = now();
    }
    scheduleFlush(active);
    if (phase !== 'update') flushActive(active);
  }

  function consumeNative(active, item) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return;
    const type = typeof item.type === 'string' ? item.type : '';
    if (active.runtime === 'pi') {
      if (type === 'message_update') {
        const event = item.assistantMessageEvent;
        if (!event || typeof event !== 'object') return;
        if (event.type === 'text_delta') appendText(active, 'content', event.delta);
        else if (event.type === 'thinking_delta') appendText(active, 'thinking', event.delta);
        return;
      }
      if (type === 'message_end') {
        if (item.message && item.message.role && item.message.role !== 'assistant') return;
        active.lastStopReason = item.message?.stopReason ?? active.lastStopReason;
        if (item.message?.stopReason === 'error') {
          active.failed = true;
          active.failureText = safeText(item.message?.errorMessage ?? item.message?.error ?? messageText(item.message), 1000) || '模型返回错误';
        }
        if (active.deltaSinceEnd === 0) {
          const text = messageText(item.message);
          if (text) appendText(active, 'content', text);
        }
        if (active.thinkingSinceEnd === 0) {
          const thinking = messageThinking(item.message);
          if (thinking) appendText(active, 'thinking', thinking);
        }
        active.deltaSinceEnd = 0;
        active.thinkingSinceEnd = 0;
        active.afterMessageEnd = active.content.length > 0;
        active.afterThinkingEnd = active.thinking.length > 0;
        const usage = item.message?.usage;
        if (usage && typeof usage === 'object') {
          const input = Number(usage.input ?? usage.input_tokens ?? 0), output = Number(usage.output ?? usage.output_tokens ?? 0);
          if (Number.isFinite(input)) active.inputTokens = (active.inputTokens ?? 0) + input;
          if (Number.isFinite(output)) active.outputTokens = (active.outputTokens ?? 0) + output;
        }
        flushActive(active);
        if (active.handledCommand) { active.settled = true; active.handle.closeInput(); }
        return;
      }
      if (type === 'tool_execution_start') { upsertTool(active, item, 'start'); return; }
      if (type === 'tool_execution_update') { upsertTool(active, item, 'update'); return; }
      if (type === 'tool_execution_end') { upsertTool(active, item, 'end'); return; }
      if (type === 'response' && item.command === 'prompt' && item.success === false) {
        active.failed = true;
        active.failureText = safeText(item.error, 1000) || '消息被 CLI 拒绝';
        updateTurn(active.id, { queueReason: null });
        active.handle.closeInput();
        flushActive(active);
        return;
      }
      if (type === 'response' && item.command === 'prompt' && item.success === true && item.data?.disposition === 'handled') {
        active.handledCommand = true;
        clearTimeout(active.agentEndTimer);
        active.agentEndTimer = setTimeout(() => { if (!active.closed) active.handle.closeInput(); }, 3000);
        active.agentEndTimer.unref?.();
        return;
      }
      if (type === 'agent_settled') {
        active.settled = true;
        active.aborted = item.aborted === true;
        active.handle.closeInput();
        return;
      }
      if (type === 'agent_end') {
        active.gotAgentEnd = true;
        active.handle.closeInput();
        return;
      }
      return;
    }
    if (active.runtime === 'claude') {
      if (type === 'assistant' && item.message) {
        const text = messageText(item.message);
        if (text) { active.content = text; active.afterMessageEnd = true; flushActive(active); }
        return;
      }
      if (type === 'result') {
        if (item.is_error) { active.failed = true; active.failureText = safeText(item.result, 1000); }
        if (typeof item.result === 'string') { active.content = item.result; active.afterMessageEnd = true; flushActive(active); }
      }
      return;
    }
    if (active.runtime === 'codex') {
      if (type === 'thread.started' && typeof item.thread_id === 'string') return;
      if (type === 'item.completed' && item.item && typeof item.item === 'object') {
        const key = item.item.id ? `item:${item.item.id}` : `text:${type}:${item.item.text ?? ''}`;
        if (active.seenItems.has(key)) return;
        active.seenItems.add(key);
        if (item.item.type === 'agent_message' && typeof item.item.text === 'string') {
          appendText(active, 'content', item.item.text);
          active.afterMessageEnd = true;
        }
        if (['command_execution', 'file_change', 'mcp_tool_call', 'web_search'].includes(item.item.type)) {
          upsertTool(active, { toolCallId: item.item.id, toolName: item.item.type, args: item.item.command ?? item.item, result: item.item.aggregated_output ?? item.item, isError: item.item.exit_code != null && item.item.exit_code !== 0 }, 'end');
        }
        return;
      }
      if (type === 'turn.failed') { active.failed = true; active.failureText = safeText(item.error ?? item.message, 1000); }
      return;
    }
    // 其它 JSONL 或自定义适配器：只消费明确的文本事件，不抛出异常。
    if (typeof item.text === 'string' && ['message_end', 'text', 'output', 'response.completed'].includes(type)) {
      appendText(active, 'content', item.text);
    }
  }

  async function consumeActive(active) {
    for await (const item of active.handle.events) {
      if (active.closed) break;
      try {
        if (item.kind === 'batch' && Array.isArray(item.items)) {
          for (const child of item.items) {
            try { consumeItem(active, child); } catch { /* 单个事件结构异常不影响整轮 */ }
          }
        } else {
          consumeItem(active, item);
        }
      } catch {
        // 任何畸形事件只跳过，不能打断进程事件消费循环。
      }
    }
    if (!active.closed) finalizeActive(active, null, null, undefined, undefined);
  }

  function consumeItem(active, item) {
    if (!item || typeof item !== 'object') return;
    if (item.kind === 'output' && typeof item.text === 'string') appendText(active, 'content', item.text);
    else if (item.kind === 'stderr' && typeof item.text === 'string') active.stderr = (active.stderr + item.text).slice(-4000);
    else if (item.kind === 'native') consumeNative(active, item.item);
    else if (item.kind === 'runtime' && item.name === 'runtime.error') {
      active.failed = true;
      active.failureText = safeText(item.payload?.message ?? item.payload, 1000);
    } else if (item.kind === 'error' || item.kind === 'stdin_error') {
      active.stderr = (active.stderr + '\n' + String(item.message ?? '')).slice(-4000);
    } else if (item.kind === 'closed') {
      finalizeActive(active, item.code ?? null, item.signal ?? null, item.evidence, item.outcome);
    }
  }

  function handleConsumerCrash(active, error) {
    if (active.closed) return;
    try { active.handle.interrupt(); } catch { /* 进程可能已退出 */ }
    finalizeActive(active, null, null, 'unknown', undefined, `事件消费中断：${redactText(String(error?.message ?? error)).slice(0, 500)}`);
  }

  function finalizeActive(active, code, signal, evidence, outcome, crashError = '') {
    if (active.closed) return;
    active.closed = true;
    clearTimeout(active.flushTimer); active.flushTimer = null;
    clearTimeout(active.stopTimer); active.stopTimer = null;
    clearTimeout(active.agentEndTimer); active.agentEndTimer = null;
    clearInterval(active.watchdog); active.watchdog = null;

    let status;
    if (crashError || evidence === 'unknown') status = 'unknown';
    else if (active.stopRequested || outcome === 'cancelled' || active.aborted) status = 'cancelled';
    else if (active.failed || active.lastStopReason === 'error' || (code !== 0 && code !== null) || (active.runtime === 'pi' && !active.settled && !active.gotAgentEnd)) status = 'failed';
    else status = 'completed';

    const stopEvidence = code !== null || signal !== null || status === 'cancelled' ? (evidence && evidence !== 'unknown' ? evidence : 'root_exited') : (evidence ?? 'unknown');
    const errorText = status === 'failed'
      ? (crashError || active.failureText || active.stderr.trim().slice(-1000) || `运行异常结束（退出码 ${code ?? '未知'}）`)
      : status === 'unknown' ? (crashError || '进程退出证据不足，状态记为未知') : null;

    const turnRow = row('SELECT assistant_message_id FROM external_chat_turns WHERE id=?', active.id);
    if (turnRow) {
      updateMessage(turnRow.assistant_message_id, {
        content: redactText(active.content).slice(0, 200000),
        thinking: redactText(active.thinking).slice(0, 60000),
        toolsJson: JSON.stringify(active.tools.slice(-60)),
        status: toMessageStatus(status),
        error: errorText ? redactText(String(errorText)).slice(0, 1200) : null,
      });
    }
    updateTurn(active.id, {
      status, exitCode: code, stopEvidence,
      error: errorText ? redactText(String(errorText)).slice(0, 1200) : null,
      inputTokens: active.inputTokens, outputTokens: active.outputTokens,
      queueReason: null, endedAt: now(),
    });
    activeHandles.delete(active.id);
    try { scheduling.settle(active.reservationId, null, false); } catch { /* 结算异常保留预留供人工核对 */ }
    schedulePump(active.threadId);
  }

  function validatePrompt(prompt) {
    if (typeof prompt !== 'string' || !prompt.trim() || prompt.trim().length > 20000) fail('请输入 1–20000 字的消息内容');
    return prompt.trim();
  }

  async function sendMessage(projectId, body) {
    if (!body || typeof body !== 'object') fail('请求格式无效');
    const content = validatePrompt(body.content);
    const requestId = typeof body.requestId === 'string' && body.requestId.length <= 80 ? body.requestId : null;
    if (requestId) {
      const existing = row('SELECT * FROM external_chat_turns WHERE project_id=? AND request_id=?', projectId, requestId);
      if (existing) return { threadId: existing.thread_id, turnId: existing.id, userMessageId: existing.user_message_id, assistantMessageId: existing.assistant_message_id, status: existing.status, duplicate: true };
    }
    const project = projectFor(projectId);
    let thread = null;
    if (body.threadId != null) {
      if (typeof body.threadId !== 'string') fail('会话标识无效');
      thread = row('SELECT * FROM external_chat_threads WHERE id=? AND project_id=?', body.threadId, projectId);
      if (!thread) fail('对话不属于当前项目', 404);
      if (body.agentId && body.agentId !== thread.agent_id) fail('此对话已绑定其它外部 Agent，请新建对话切换');
    }
    const agentId = thread ? thread.agent_id : body.agentId;
    const { decision } = assertAgentUsable(projectId, agentId);

    const threadId = thread ? thread.id : randomUUID();
    const nativeSessionId = thread ? thread.native_session_id : randomUUID();
    const sessionDir = thread ? thread.session_dir : join(dataDir, 'direct-chat-sessions', threadId);
    const turnId = randomUUID(), userMessageId = randomUUID(), assistantMessageId = randomUUID();
    const stamp = now();
    const status = decision === 'allow' ? 'queued' : 'awaiting_approval';
    const managerVersion = permissions.get(projectId).version, employeeVersion = permissions.get(projectId, agentId).version;
    const promptHash = createHash('sha256').update(`${project.path}\n${agentId}\n${content}`).digest('hex');

    db.exec('BEGIN');
    try {
      if (!thread) {
        db.prepare('INSERT INTO external_chat_threads(id,project_id,agent_id,title,native_session_id,session_dir,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?)')
          .run(threadId, projectId, agentId, content.replace(/\s+/g, ' ').slice(0, 32), nativeSessionId, sessionDir, stamp, stamp);
      } else {
        touchThread(threadId, stamp);
      }
      db.prepare("INSERT INTO external_chat_messages(id,thread_id,role,content,status,created_at,updated_at) VALUES (?,?,'user',?,'done',?,?)").run(userMessageId, threadId, content, stamp, stamp);
      db.prepare("INSERT INTO external_chat_messages(id,thread_id,role,content,status,created_at,updated_at) VALUES (?,?,'assistant','',?,?,?)").run(assistantMessageId, threadId, status, stamp, stamp);
      db.prepare(`INSERT INTO external_chat_turns(id,thread_id,project_id,agent_id,runtime,prompt,user_message_id,assistant_message_id,request_id,status,permission_mode,manager_version,employee_version,prompt_hash,approved_by,created_at,updated_at)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
        turnId, threadId, projectId, agentId, row('SELECT runtime FROM employees WHERE id=?', agentId).runtime, content,
        userMessageId, assistantMessageId, requestId, status, decision, managerVersion, employeeVersion, promptHash,
        decision === 'allow' ? 'policy' : null, stamp, stamp,
      );
      db.exec('COMMIT');
    } catch (error) { db.exec('ROLLBACK'); throw error; }

    notify(threadId, 'message', publicMessage(row('SELECT * FROM external_chat_messages WHERE id=?', userMessageId)));
    notify(threadId, 'message', publicMessage(row('SELECT * FROM external_chat_messages WHERE id=?', assistantMessageId)));
    notify(threadId, 'turn', publicTurn(row('SELECT * FROM external_chat_turns WHERE id=?', turnId)));
    if (status === 'queued') schedulePump(threadId);
    return { threadId, turnId, userMessageId, assistantMessageId, status };
  }

  function approveTurn(projectId, turnId, approved) {
    const turn = getTurnInProject(projectId, turnId);
    if (turn.status !== 'awaiting_approval') fail('本轮不在等待审批状态');
    if (approved !== true) {
      updateTurn(turn.id, { status: 'cancelled', error: null, endedAt: now() });
      updateMessage(turn.assistant_message_id, { status: 'cancelled', error: null });
      schedulePump(turn.thread_id);
      return { turn: publicTurn(row('SELECT * FROM external_chat_turns WHERE id=?', turn.id)), status: 'cancelled' };
    }
    const { decision } = assertAgentUsable(projectId, turn.agent_id);
    const project = projectFor(projectId);
    const expectedHash = createHash('sha256').update(`${project.path}\n${turn.agent_id}\n${turn.prompt}`).digest('hex');
    if (expectedHash !== turn.prompt_hash) fail('消息内容或目录已变化，请重新发送');
    updateTurn(turn.id, {
      status: 'queued', queueReason: null, permissionMode: decision,
      managerVersion: permissions.get(projectId).version, employeeVersion: permissions.get(projectId, turn.agent_id).version,
      approvedBy: 'user',
    });
    updateMessage(turn.assistant_message_id, { status: 'queued', error: null });
    schedulePump(turn.thread_id);
    return { turn: publicTurn(row('SELECT * FROM external_chat_turns WHERE id=?', turn.id)), status: 'queued' };
  }

  function stopTurn(projectId, turnId) {
    const turn = getTurnInProject(projectId, turnId);
    if (turn.status === 'awaiting_approval' || turn.status === 'queued') {
      updateTurn(turn.id, { status: 'cancelled', queueReason: null, endedAt: now() });
      updateMessage(turn.assistant_message_id, { status: 'cancelled' });
      schedulePump(turn.thread_id);
      return { requested: true, status: 'cancelled' };
    }
    if (RUNNING_TURNS.has(turn.status)) {
      const active = activeHandles.get(turn.id);
      if (!active) {
        updateTurn(turn.id, { status: 'unknown', stopEvidence: 'unknown', error: '原进程句柄已丢失，无法确认停止结果', endedAt: now() });
        updateMessage(turn.assistant_message_id, { status: 'unknown', error: '原进程句柄已丢失，请核对后新建对话' });
        return { requested: false, status: 'unknown' };
      }
      requestActiveStop(active);
      return { requested: true, status: 'stopping' };
    }
    return { requested: false, status: turn.status };
  }

  function retryTurn(projectId, turnId) {
    const turn = getTurnInProject(projectId, turnId);
    if (!RETRYABLE_TURNS.has(turn.status)) fail('只有失败、已停止或状态未知的轮次可以重试');
    const active = activeHandles.get(turn.id);
    if (active && active.handle.isActive()) fail('原进程仍在运行，请先停止并等待退出确认后再重试', 409);
    if (active) { try { void active.handle.close(); } catch { /* 已退出 */ } activeHandles.delete(turn.id); }
    const { decision } = assertAgentUsable(projectId, turn.agent_id);
    const newTurnId = randomUUID(), assistantMessageId = randomUUID(), stamp = now();
    const status = decision === 'allow' ? 'queued' : 'awaiting_approval';
    const promptHash = createHash('sha256').update(`${projectFor(projectId).path}\n${turn.agent_id}\n${turn.prompt}`).digest('hex');
    db.exec('BEGIN');
    try {
      db.prepare("INSERT INTO external_chat_messages(id,thread_id,role,content,status,created_at,updated_at) VALUES (?,?,'assistant','',?,?,?)").run(assistantMessageId, turn.thread_id, status, stamp, stamp);
      db.prepare(`INSERT INTO external_chat_turns(id,thread_id,project_id,agent_id,runtime,prompt,user_message_id,assistant_message_id,retry_of,status,permission_mode,manager_version,employee_version,prompt_hash,approved_by,created_at,updated_at)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
        newTurnId, turn.thread_id, projectId, turn.agent_id, turn.runtime, turn.prompt, turn.user_message_id, assistantMessageId, turn.id,
        status, decision, permissions.get(projectId).version, permissions.get(projectId, turn.agent_id).version,
        promptHash, decision === 'allow' ? 'policy' : null, stamp, stamp,
      );
      touchThread(turn.thread_id, stamp);
      db.exec('COMMIT');
    } catch (error) { db.exec('ROLLBACK'); throw error; }
    notify(turn.thread_id, 'message', publicMessage(row('SELECT * FROM external_chat_messages WHERE id=?', assistantMessageId)));
    notify(turn.thread_id, 'turn', publicTurn(row('SELECT * FROM external_chat_turns WHERE id=?', newTurnId)));
    if (status === 'queued') schedulePump(turn.thread_id);
    return { threadId: turn.thread_id, turnId: newTurnId, assistantMessageId, status };
  }

  function streamThread(projectId, threadId, req, res) {
    getThread(projectId, threadId);
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache, no-store',
      Connection: 'keep-alive', 'X-Accel-Buffering': 'no',
    });
    let closed = false, waiting = false, timer = null;
    const pending = new Map();
    let unsubscribe = null;
    const writeRaw = text => {
      if (closed || res.destroyed) return false;
      return res.write(text);
    };
    const flush = () => {
      timer = null;
      if (closed || waiting) return;
      for (const [key, entry] of pending) {
        pending.delete(key);
        if (!writeRaw(`event: ${entry.kind}\ndata: ${JSON.stringify(entry.value)}\n\n`)) {
          waiting = true;
          res.once('drain', onDrain);
          return;
        }
      }
    };
    const onDrain = () => { waiting = false; flush(); };
    const scheduleFlush = () => { if (!timer && !closed && !waiting) timer = setTimeout(flush, 12); };
    const onEvent = (kind, value) => {
      pending.set(`${kind}:${value.id}`, { kind, value });
      scheduleFlush();
    };
    let set = subscribers.get(threadId);
    if (!set) { set = new Set(); subscribers.set(threadId, set); }
    set.add(onEvent);
    unsubscribe = () => {
      set.delete(onEvent);
      if (!set.size && subscribers.get(threadId) === set) subscribers.delete(threadId);
    };

    const cleanup = () => {
      if (closed) return;
      closed = true;
      if (timer) clearTimeout(timer);
      clearInterval(heartbeat);
      unsubscribe?.();
      res.off('drain', onDrain);
    };
    const heartbeat = setInterval(() => {
      if (!closed && !writeRaw(': keep-alive\n\n')) { waiting = true; res.once('drain', onDrain); }
    }, 10000);
    heartbeat.unref?.();
    req.on('close', cleanup);
    res.on('close', cleanup);
    res.on('error', cleanup);

    const snapshot = getThread(projectId, threadId);
    writeRaw(`event: state\ndata: ${JSON.stringify(snapshot)}\n\n`);
    scheduleFlush();
  }

  async function close() {
    const active = [...activeHandles.values()];
    for (const entry of active) {
      try { entry.stopRequested = true; entry.handle.interrupt(); } catch { /* 已退出 */ }
    }
    await Promise.allSettled(active.map(entry => entry.handle.close()));
    for (const entry of active) if (!entry.closed) finalizeActive(entry, null, null, 'unknown', 'cancelled');
  }

  return {
    listThreads, getThread, sendMessage, approveTurn, stopTurn, retryTurn, streamThread, close,
    isActive: turnId => activeHandles.get(turnId)?.handle.isActive() ?? false,
  };
}
