import {ensureModuleSchema} from '../../dist/src/infrastructure/schema.js';
/**
 * 人工决策门 - 把「agent 停在等人」收敛成可枚举、可去重、可节流、可回答的队列
 *
 * 所属层级：协调层 - 工作流与恢复
 * 核心功能：
 *   1. open() - 开一张决策门；同一 (project, gateKey) 未关闭期间只允许一条
 *   2. answer() - 回答（CAS + 只认第一次），写入 answered_by 来源
 *   3. resolve()/expire() - 人工关闭与过期回收
 *   4. claimDue() - 退避重发：按 0/1/3/7/15/25/35/45/55 分钟投递，超窗放弃；
 *      补投时至少间隔 1 分钟，避免停机恢复后同分钟连投
 *   5. noteFailure() - 连续失败计数：第 3 次开卡，第 10 次关单并另开终局卡
 *   6. list() - 待办投影：审批类置顶且永不折叠，其余折叠上限 5；按策略决定是否静默
 * 依赖关系：
 *   - 被 control-plane.mjs 装配，定时 claimDue()/tick() 驱动
 *   - 依赖 schema.ts 的 coordination-decision-gates 块
 *   - 依赖注入的 record（事件账本）与 onAnswer（回答后恢复挂起任务）
 *
 * 设计原则：卡住不等于失败；「已提问」和「已回答」都是可审计事实，不能靠内存状态。
 */

/** 连续失败到第 3 次才打扰人，到第 10 次直接关单（避免无限重试噪音） */
const FAIL_ASK_THRESHOLD = 3;
const MAX_ATTEMPTS = 10;
/** 重发分钟表；窗口过后放弃投递，但门仍保持 open，等人工处理 */
const RESEND_AT_MINUTES = [0, 1, 3, 7, 15, 25, 35, 45, 55];
const RESEND_WINDOW_MS = 57 * 60_000;
/** 补投下限：同一张门两次投递之间至少隔 1 分钟 */
const MIN_RESEND_GAP_MS = 60_000;
/** 租约与离线阈值：运行中 5 分钟无活动算存疑，10 分钟无连接算离线 */
const LEASE_MS = 5 * 60_000;
const OFFLINE_MS = 10 * 60_000;
/** 待办区默认可见行数；审批行不参与折叠 */
const FOLD_CAP = 5;
const KINDS = ['approval', 'question', 'blocked', 'stalled', 'failure'];
const ANSWERERS = ['person', 'coordinator', 'auto', 'worker-ended', 'unknown'];
const TELL = ['always', 'needed', 'never'];
const DEFAULT_POLICY = {tell: 'needed', foldCap: FOLD_CAP, expiresMs: 24 * 60 * 60_000, version: 0};

const iso = value => (value instanceof Date ? value.toISOString() : String(value));
const ms = value => Date.parse(value);
const clamp = (value, min, max, fallback) => (Number.isFinite(value) ? Math.min(max, Math.max(min, Math.floor(value))) : fallback);
const AFFIRMATIVE = /^(allow|approve|approved|yes|ok|agree|同意|允许|批准|可以)$/iu;
const NEGATIVE = /^(deny|denied|reject|rejected|no|cancel|拒绝|不允许|取消|否)$/iu;

/**
 * 把人类回答映射成审批结论
 * 认不出的自由文本一律不下结论（返回 null），由调用方保留待办，避免把「再看看」当成拒绝
 */
export function gateAnswerAllows(answer) {
  const text = String(answer ?? '').trim();
  if (!text) return null;
  if (AFFIRMATIVE.test(text)) return true;
  if (NEGATIVE.test(text)) return false;
  return null;
}

export function createDecisionGates({db, row, rows, now, record = () => {}, onAnswer = () => {}, notify = () => {}}) {
  ensureModuleSchema(db, 'coordination-decision-gates');

  // ── 策略 ──────────────────────────────────────────────────────────────
  /** 读取项目的打扰策略；未配置时返回默认值（tell=needed、折叠 5 行） */
  function policy(projectId) {
    if (!row('SELECT id FROM projects WHERE id=?', projectId)) throw new Error('项目不存在');
    const saved = row('SELECT body FROM decision_gate_policies WHERE project_id=?', projectId);
    if (!saved) return {...DEFAULT_POLICY};
    try {
      return {...DEFAULT_POLICY, ...JSON.parse(saved.body)};
    } catch {
      return {...DEFAULT_POLICY};
    }
  }

  /**
   * 保存打扰策略（乐观锁）
   * tell：always=连已回答未确认的也摆出来；needed=只摆需要人拍板的；never=只记录不打扰
   */
  function savePolicy(projectId, input = {}) {
    if (!row('SELECT id FROM projects WHERE id=?', projectId)) throw new Error('项目不存在');
    const current = policy(projectId);
    if (input.version !== current.version) throw new Error('打扰策略已变化，请刷新后重试');
    const tell = String(input.tell ?? current.tell);
    if (!TELL.includes(tell)) throw new Error('打扰策略无效');
    const next = {
      tell,
      foldCap: clamp(input.foldCap, 1, 20, current.foldCap),
      expiresMs: clamp(input.expiresMs, 60_000, 7 * 24 * 60 * 60_000, current.expiresMs),
      version: current.version + 1,
    };
    db.prepare('INSERT INTO decision_gate_policies(project_id,body) VALUES (?,?) ON CONFLICT(project_id) DO UPDATE SET body=excluded.body').run(projectId, JSON.stringify(next));
    // 从静默切回其它策略时，把之前停投的门重新挂上，否则它们会永久失去提醒
    if (current.tell === 'never' && tell !== 'never') {
      db.prepare("UPDATE decision_gates SET next_notify_at=?,updated_at=? WHERE project_id=? AND state='open' AND next_notify_at IS NULL").run(now(), now(), projectId);
    }
    return next;
  }

  // ── 视图 ──────────────────────────────────────────────────────────────
  const parseBody = value => { try { return JSON.parse(value || '{}'); } catch { return {}; } };
  const view = gate => gate && {
    id: gate.id,
    projectId: gate.project_id,
    kind: gate.kind,
    source: gate.source,
    title: gate.title,
    body: parseBody(gate.body),
    readAt: parseBody(gate.body).readAt ?? null,
    options: JSON.parse(gate.options || '[]'),
    recommend: gate.recommend,
    taskId: gate.task_id,
    runId: gate.run_id,
    state: gate.state,
    attempts: gate.attempts,
    answer: gate.answer,
    answeredBy: gate.answered_by,
    answerNote: gate.answer_note,
    givenUp: gate.next_notify_at === null && gate.state === 'open',
    nextNotifyAt: gate.next_notify_at,
    expiresAt: gate.expires_at,
    version: gate.version,
    createdAt: gate.created_at,
    updatedAt: gate.updated_at,
    decidedAt: gate.decided_at,
  };

  const sortGates = gates => [...gates].sort((left, right) => {
    const approval = Number(right.kind === 'approval') - Number(left.kind === 'approval');
    return approval !== 0 ? approval : ms(left.created_at) - ms(right.created_at);
  });

  function activeByKey(projectId, gateKey) {
    return row("SELECT * FROM decision_gates WHERE project_id=? AND gate_key=? AND state='open'", projectId, gateKey);
  }

  // ── 开门与回答 ────────────────────────────────────────────────────────
  /**
   * 开一张决策门
   * @param {object} input - {projectId,key,kind,source,title,body,options,recommend,taskId,runId,expiresAt}
   * @returns {{gate:object|null,created:boolean,suppressed?:string}}
   * 同一 key 未关闭期间只开一次：重复调用返回已存在的那张，不刷新正文也不重置退避
   */
  function open(input) {
    const projectId = String(input.projectId ?? '');
    const gateKey = String(input.key ?? '');
    const kind = String(input.kind ?? 'question');
    if (!projectId || !row('SELECT id FROM projects WHERE id=?', projectId)) throw new Error('项目不存在');
    if (!gateKey || gateKey.length > 300) throw new Error('决策门标识无效');
    if (!KINDS.includes(kind)) throw new Error('决策门类型无效');
    const existing = activeByKey(projectId, gateKey);
    if (existing) return {gate: view(existing), created: false};
    const settings = policy(projectId);
    const at = now();
    const id = `gate_${Math.random().toString(36).slice(2, 10)}${Date.now().toString(36)}`;
    const expiresAt = input.expiresAt ? iso(input.expiresAt) : new Date(ms(at) + settings.expiresMs).toISOString();
    // notify_attempts=0 表示首次提醒尚未投递，next_notify_at 立即到期
    db.prepare(`INSERT INTO decision_gates(id,project_id,gate_key,kind,source,title,body,options,recommend,task_id,run_id,state,attempts,notify_attempts,next_notify_at,expires_at,version,created_at,updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,'open',1,0,?,?,1,?,?)`).run(
      id, projectId, gateKey, kind, String(input.source ?? 'system'), String(input.title ?? '').slice(0, 500),
      JSON.stringify(input.body ?? {}), JSON.stringify(Array.isArray(input.options) ? input.options.slice(0, 12) : []),
      input.recommend ? String(input.recommend).slice(0, 200) : null,
      input.taskId ? String(input.taskId) : null, input.runId ? String(input.runId) : null,
      at, expiresAt, at, at,
    );
    const gate = view(row('SELECT * FROM decision_gates WHERE id=?', id));
    record(projectId, gate.taskId, 'decision.gate.opened', {id, kind, key: gateKey, source: gate.source, suppressed: settings.tell === 'never'});
    return {gate, created: true, ...(settings.tell === 'never' ? {suppressed: 'never'} : {})};
  }

  /**
   * 回答问题（只认第一次）
   * @returns {{changed:boolean, gate:object|null, reason?:string}}
   * 幂等：门已经 answered/closed 时返回 changed:false 与当前视图，不覆盖既有答案
   */
  function answer(id, input = {}) {
    const current = row('SELECT * FROM decision_gates WHERE id=?', id);
    if (!current) return {changed: false, gate: null, reason: 'missing'};
    if (current.state !== 'open') return {changed: false, gate: view(current), reason: 'already-decided'};
    if (input.expectedVersion !== undefined && input.expectedVersion !== current.version) return {changed: false, gate: view(current), reason: 'stale'};
    const answeredBy = ANSWERERS.includes(String(input.answeredBy)) ? String(input.answeredBy) : 'unknown';
    const decision = input.decision === null || input.decision === undefined ? '' : String(input.decision).trim().slice(0, 2000);
    if (!decision) return {changed: false, gate: view(current), reason: 'empty-answer'};
    // 审批必须落成明确结论：认不出的自由文本保持 open，避免门被 answer 掉、审批却还挂着
    if (current.kind === 'approval' && gateAnswerAllows(decision) === null) {
      return {changed: false, gate: view(current), reason: 'unrecognized'};
    }
    const at = now();
    const changed = db.prepare("UPDATE decision_gates SET state='answered',answer=?,answered_by=?,answer_note=?,decided_at=?,version=version+1,updated_at=?,next_notify_at=NULL WHERE id=? AND state='open' AND version=?")
      .run(decision, answeredBy, input.note ? String(input.note).slice(0, 4000) : null, at, at, id, current.version);
    if (!changed.changes) return {changed: false, gate: view(row('SELECT * FROM decision_gates WHERE id=?', id)), reason: 'raced'};
    const gate = view(row('SELECT * FROM decision_gates WHERE id=?', id));
    record(current.project_id, gate.taskId, 'decision.gate.answered', {id, answeredBy, decision: decision.slice(0, 500)});
    // 回答落库是主事实；恢复挂起任务失败不能回滚答案，只记录
    try {
      onAnswer(gate);
    } catch (error) {
      record(current.project_id, gate.taskId, 'decision.gate.resume_failed', {id, error: String(error?.message ?? error).slice(0, 500)});
    }
    return {changed: true, gate};
  }

  /** 人工关闭（不产生回答，用于「已处理」「不再需要」） */
  function resolve(id, input = {}) {
    const current = row('SELECT * FROM decision_gates WHERE id=?', id);
    if (!current) return {changed: false, gate: null, reason: 'missing'};
    if (current.state !== 'open') return {changed: false, gate: view(current), reason: 'already-decided'};
    const at = now();
    const changed = db.prepare("UPDATE decision_gates SET state='closed',answered_by=?,answer_note=?,decided_at=?,version=version+1,updated_at=?,next_notify_at=NULL WHERE id=? AND state='open' AND version=?")
      .run(ANSWERERS.includes(String(input.answeredBy)) ? String(input.answeredBy) : 'person', input.note ? String(input.note).slice(0, 4000) : null, at, at, id, input.expectedVersion ?? current.version);
    if (!changed.changes) return {changed: false, gate: view(row('SELECT * FROM decision_gates WHERE id=?', id)), reason: 'raced'};
    const gate = view(row('SELECT * FROM decision_gates WHERE id=?', id));
    record(current.project_id, gate.taskId, 'decision.gate.closed', {id, reason: input.note ? String(input.note).slice(0, 500) : null});
    return {changed: true, gate};
  }

  // ── 投递与过期 ────────────────────────────────────────────────────────
  /**
   * 取一条到期需要投递的门，并推进退避
   * - tell=never 的项目不投递（只留审计记录）
   * - 下一次提醒取分钟表的下一格；越界或超出 57 分钟窗口就放弃
   * - 补投下限 1 分钟：停机很久后恢复，不会在同一分钟内连投
   */
  function claimDue(limit = 20) {
    const at = now();
    const due = rows("SELECT g.*,COALESCE(pol.body,'') AS policy_body FROM decision_gates g LEFT JOIN decision_gate_policies pol ON pol.project_id=g.project_id WHERE g.state='open' AND g.next_notify_at IS NOT NULL AND g.next_notify_at<=? ORDER BY g.next_notify_at LIMIT ?", at, limit);
    const out = [];
    for (const gate of due) {
      let tell = 'needed';
      try { tell = JSON.parse(gate.policy_body)?.tell ?? 'needed'; } catch { /* 策略损坏按默认处理 */ }
      if (tell === 'never') {
        db.prepare('UPDATE decision_gates SET next_notify_at=NULL,updated_at=? WHERE id=?').run(at, gate.id);
        continue;
      }
      const sent = gate.notify_attempts; // 已投递次数；本次对应 RESEND_AT_MINUTES[sent]
      if (sent >= RESEND_AT_MINUTES.length) {
        db.prepare('UPDATE decision_gates SET next_notify_at=NULL,updated_at=? WHERE id=?').run(at, gate.id);
        continue;
      }
      // 停机后补投：跳过错过的槽位，只取「下一个仍晚于现在且在 57 分钟窗口内」的提醒点，
      // 避免把整张表压成 1 分钟一发，也避免窗口外补发
      const createdAt = ms(gate.created_at);
      const nextIndex = RESEND_AT_MINUTES.findIndex((minutes, index) => index > sent && minutes * 60_000 <= RESEND_WINDOW_MS && createdAt + minutes * 60_000 > ms(at));
      const nextAt = nextIndex === -1
        ? null
        : new Date(Math.max(createdAt + RESEND_AT_MINUTES[nextIndex] * 60_000, ms(at) + MIN_RESEND_GAP_MS)).toISOString();
      db.prepare('UPDATE decision_gates SET notify_attempts=notify_attempts+1,next_notify_at=?,updated_at=? WHERE id=?')
        .run(nextAt, at, gate.id);
      const fresh = view(row('SELECT * FROM decision_gates WHERE id=?', gate.id));
      out.push(fresh);
      record(fresh.projectId, fresh.taskId, 'decision.gate.notified', {id: fresh.id, attempt: sent + 1});
      try {
        notify(fresh);
      } catch (error) {
        record(fresh.projectId, fresh.taskId, 'decision.gate.notify_failed', {id: fresh.id, error: String(error?.message ?? error).slice(0, 300)});
      }
    }
    return out;
  }

  /** 过期回收：expires_at 已过的 open → expired */
  function expire() {
    const at = now();
    const due = rows("SELECT * FROM decision_gates WHERE state='open' AND expires_at IS NOT NULL AND expires_at<=?", at);
    for (const gate of due) {
      const changed = db.prepare("UPDATE decision_gates SET state='expired',version=version+1,updated_at=?,next_notify_at=NULL WHERE id=? AND state='open'").run(at, gate.id);
      if (changed.changes) record(gate.project_id, gate.task_id, 'decision.gate.expired', {id: gate.id, kind: gate.kind});
    }
    return due.length;
  }

  /**
   * 失联检测：运行中的 run 超过租约/离线阈值各开一张门
   * 有 agent_health 记录时用 last_activity_at，否则退回 runs.started_at
   * key 带静默窗口编号：人关掉一张后，同一窗口不会 15 秒后又弹一张
   */
  function sweepStalls() {
    const at = now();
    const running = rows("SELECT r.id,r.task_id,r.started_at,t.project_id FROM runs r JOIN tasks t ON t.id=r.task_id JOIN projects p ON p.id=t.project_id WHERE r.status='running'");
    let opened = 0;
    for (const run of running) {
      const health = row('SELECT last_activity_at,state FROM agent_health WHERE run_id=?', run.id);
      const lastSeen = ms(health?.last_activity_at ?? run.started_at);
      const silent = ms(at) - lastSeen;
      const attempt = (kind, threshold) => {
        // 分桶按「这张运行已结掉多少张同类卡」：默认只有一张；回答过的不算结掉，
        // 只有人明确关闭或过期后才会再开下一张，避免答一次就再弹一次
        const closed = row("SELECT COUNT(*) AS n FROM decision_gates WHERE project_id=? AND gate_key LIKE ? AND state IN ('closed','expired')", run.project_id, `${kind}:${run.id}:%`)?.n ?? 0;
        const gate = open({
          projectId: run.project_id, key: `${kind}:${run.id}:${closed}`, kind: 'stalled', source: 'agent-health',
          title: `运行 ${run.id.slice(0, 12)} 已 ${Math.round(silent / 60_000)} 分钟无响应`,
          body: {runId: run.id, taskId: run.task_id, silentMs: silent, thresholdMs: threshold},
          taskId: run.task_id, runId: run.id,
        });
        if (gate.created) opened += 1;
      };
      if (silent >= OFFLINE_MS) attempt('stall', OFFLINE_MS);
      else if (silent >= LEASE_MS && health?.state === 'suspected') attempt('lease', LEASE_MS);
    }
    return opened;
  }

  // ── 失败计数 ──────────────────────────────────────────────────────────
  /**
   * 记录一次失败；第 3 次开卡，第 10 次关掉前三张卡并另开终局卡
   * @returns {{attempts:number, asked:boolean, cancelled:boolean, gate:object|null}}
   */
  function noteFailure(input = {}) {
    const taskId = String(input.taskId ?? '');
    const projectId = String(input.projectId ?? '');
    if (!taskId || !projectId) throw new Error('失败记录缺少任务或项目');
    const at = now();
    const current = row('SELECT attempts FROM decision_gate_failures WHERE task_id=?', taskId);
    const attempts = (current?.attempts ?? 0) + 1;
    const error = String(input.error ?? '').slice(0, 2000);
    db.prepare('INSERT INTO decision_gate_failures(task_id,project_id,attempts,last_error,updated_at) VALUES (?,?,?,?,?) ON CONFLICT(task_id) DO UPDATE SET attempts=excluded.attempts,last_error=excluded.last_error,updated_at=excluded.updated_at')
      .run(taskId, projectId, attempts, error, at);
    if (attempts >= MAX_ATTEMPTS) {
      // 终局：先关掉同一任务前面那张「第 3 次」的卡，再用独立 key 开终局卡，避免被去重吃掉
      for (const stale of rows("SELECT id FROM decision_gates WHERE project_id=? AND gate_key=? AND state='open'", projectId, `failure:${taskId}`)) {
        db.prepare("UPDATE decision_gates SET state='closed',answered_by='auto',answer_note=?,decided_at=?,version=version+1,updated_at=?,next_notify_at=NULL WHERE id=? AND state='open'").run('已被终局卡取代', at, at, stale.id);
      }
      const final = open({
        projectId, key: `failure:${taskId}:final`, kind: 'failure', source: String(input.source ?? 'scheduler'),
        title: `任务连续失败 ${attempts} 次，已停止自动重试`, body: {taskId, attempts, lastError: error.slice(0, 500), terminal: true},
        taskId, options: ['manually-retry', 'abandon'],
      });
      db.prepare('DELETE FROM decision_gate_failures WHERE task_id=?').run(taskId);
      return {attempts, asked: true, cancelled: true, gate: final.gate};
    }
    if (attempts === FAIL_ASK_THRESHOLD) {
      const gate = open({
        projectId, key: `failure:${taskId}`, kind: 'failure', source: String(input.source ?? 'scheduler'),
        title: `任务连续失败 ${attempts} 次，需要你决定怎么处理`, body: {taskId, attempts, lastError: error.slice(0, 500)},
        taskId, options: ['retry', 'change-approach', 'abandon'], recommend: 'change-approach',
      });
      return {attempts, asked: true, cancelled: false, gate: gate.gate};
    }
    return {attempts, asked: false, cancelled: false, gate: null};
  }

  /** 任务成功后清除失败计数（避免历史失败影响下一次判断） */
  function clearFailures(taskId) {
    db.prepare('DELETE FROM decision_gate_failures WHERE task_id=?').run(taskId);
  }

  // ── 待办投影 ──────────────────────────────────────────────────────────
  /**
   * 待办投影
   * 排序：审批类恒在最前，同类按创建时间升序
   * 折叠：审批类全部可见且不参与折叠；其余最多填充到 foldCap
   * tell=always 时把已回答未确认的门也摆出来；never 时整块静默
   */
  function list(projectId, input = {}) {
    if (!row('SELECT id FROM projects WHERE id=?', projectId)) throw new Error('项目不存在');
    const settings = policy(projectId);
    const states = input.includeClosed ? "('open','answered','closed','expired')" : "('open','answered')";
    const gates = rows(`SELECT * FROM decision_gates WHERE project_id=? AND state IN ${states} ORDER BY created_at`, projectId).map(view);
    const needAttention = gates.filter(gate => gate.state === 'open');
    const unreadCount = needAttention.filter(gate => !gate.readAt).length;
    const closedList = input.includeClosed ? gates.filter(gate => gate.state === 'closed' || gate.state === 'expired') : undefined;
    const extras = {...(input.includeClosed ? {closed: closedList, archivedCount: closedList.length} : {}), unreadCount};
    if (settings.tell === 'never') {
      // 静默策略只折叠 active 投影；total 保持原有 open+answered 口径
      const activeTotal = gates.filter(gate => gate.state === 'open' || gate.state === 'answered').length;
      return {attentionCount: 0, total: activeTotal, visible: [], hidden: [], folds: 0, policy: settings, muted: true, ...extras};
    }
    const approval = needAttention.filter(gate => gate.kind === 'approval');
    const others = needAttention.filter(gate => gate.kind !== 'approval');
    // always：已回答但还没关闭的门也要让人看见，标成「待确认」
    const confirm = settings.tell === 'always' ? gates.filter(gate => gate.state === 'answered') : [];
    const cap = clamp(input.foldCap, 1, 20, settings.foldCap);
    const budget = Math.max(0, cap - approval.length);
    const folded = others.slice(budget);
    const visible = sortGates([...approval, ...others.slice(0, budget), ...confirm]);
    return {
      attentionCount: needAttention.length,
      confirmCount: confirm.length,
      total: gates.filter(gate => gate.state === 'open' || gate.state === 'answered').length,
      visible,
      hidden: sortGates(folded),
      folds: folded.length,
      policy: settings,
      ...extras,
    };
  }

  /**
   * 批量标已读：只停止后续提醒投递并记录 readAt，不关闭门、不替人作答，也不递增 version 以免打断正在填写的回答。
   */
  function markRead(projectId, input = {}) {
    if (!row('SELECT id FROM projects WHERE id=?', projectId)) throw new Error('项目不存在');
    const ids = Array.isArray(input.ids) ? input.ids.map(String).filter(Boolean).slice(0, 200) : [];
    const targets = ids.length
      ? rows("SELECT * FROM decision_gates WHERE project_id=? AND state='open' AND id IN (" + ids.map(() => '?').join(',') + ") LIMIT 200", projectId, ...ids)
      : rows("SELECT * FROM decision_gates WHERE project_id=? AND state='open' ORDER BY created_at LIMIT 200", projectId);
    const at = now();
    const updatedIds = [];
    for (const gate of targets) {
      const body = parseBody(gate.body);
      if (body.readAt) continue;
      body.readAt = at;
      const updated = db.prepare("UPDATE decision_gates SET body=?,next_notify_at=NULL,updated_at=? WHERE id=? AND state='open'")
        .run(JSON.stringify(body), at, gate.id);
      if (updated.changes) updatedIds.push(gate.id);
    }
    if (updatedIds.length) record(projectId, null, 'decision.gates.read_batch', {count: updatedIds.length, ids: updatedIds.slice(0, 20)});
    return {changed: updatedIds.length, ids: updatedIds};
  }

  /**
   * 已处理项同步消退：任务已进入终态（验收/取消/拒绝）或审批已处理、失败已重跑时，自动关掉对应 open 门。
   * 仅处理 tasks 表中真实存在且状态明确满足条件的门，不碰自定义/独立问题门。
   */
  function reconcileTasks() {
    const stale = rows(
      "SELECT g.id,g.project_id,g.task_id,g.kind,t.status AS task_status FROM decision_gates g JOIN tasks t ON t.id=g.task_id WHERE g.state='open' AND (" +
      "t.status IN ('accepted','cancelled','rejected')" +
      " OR (g.kind='approval' AND t.status!='awaiting_approval')" +
      " OR (g.kind='failure' AND t.status IN ('queued','running','completed'))" +
      ") ORDER BY g.created_at LIMIT 100",
    );
    const at = now();
    let closed = 0;
    for (const item of stale) {
      const updated = db.prepare("UPDATE decision_gates SET state='closed',answered_by='auto',answer_note=?,decided_at=?,version=version+1,updated_at=?,next_notify_at=NULL WHERE id=? AND state='open'")
        .run('任务状态已变化（' + item.task_status + '），相关待办自动消退', at, at, item.id);
      if (updated.changes) {
        closed += 1;
        try { record(item.project_id, item.task_id, 'decision.gate.reconciled', {id: item.id, kind: item.kind, taskStatus: item.task_status}); } catch { /* 审计失败不回滚关闭 */ }
      }
    }
    return closed;
  }

  function details(id) {
    return view(row('SELECT * FROM decision_gates WHERE id=?', id));
  }

  /** 定时驱动：过期回收 + 失联检测，返回本轮新开的门数 */
  function tick() {
    expire();
    try { reconcileTasks(); } catch { /* 同步消退失败不影响失联检测与过期回收 */ }
    return sweepStalls();
  }

  return {open, answer, resolve, markRead, reconcileTasks, claimDue, expire, sweepStalls, noteFailure, clearFailures, list, details, policy, savePolicy, tick};
}

export const decisionGateConstants = {FAIL_ASK_THRESHOLD, MAX_ATTEMPTS, RESEND_AT_MINUTES, RESEND_WINDOW_MS, MIN_RESEND_GAP_MS, LEASE_MS, OFFLINE_MS, FOLD_CAP};
