/**
 * bot-automations.ts - 归属具体 Bot 的定时与事件自动化
 *
 * 所属层级：Bot 编排层
 * 核心功能：
 *   1. cron / heartbeat / file / 事件触发沿用 assistant-core/gateway-triggers 的解析与时区处理
 *   2. 到点后按 prompt 向该 Bot 的唤醒队列投递事件，复用主循环接管与忙状态判断
 *   3. 一次性任务用 run_at（必须带时区的 ISO 8601）
 *   4. bot_automation_runs 以 (automation_id, occurrence) 为主键，重启或重复 tick 不重复触发
 *
 * 边界：
 *   - 文件触发以 Bot 主目录为根，不读取项目目录
 *   - 暂停的自动化不参与 tick，也不会被事件唤醒
 *   - 这里只入队唤醒，不直接启动模型或进程
 */
import {createHash, randomUUID} from 'node:crypto';
import {fileCheckpoint, nextOccurrence, readEvent, readTrigger, type GatewayTrigger} from '../assistant-core/gateway-triggers.js';
import type {Store} from '../coordination/contracts.js';
import {ensureModuleSchema} from '../infrastructure/schema.js';
import {BotError} from './bot-errors.js';

export type AutomationTrigger = GatewayTrigger | {kind: 'once'};
export type BotAutomationStatus = 'active' | 'paused' | 'done';
export type BotAutomationRunState = 'started' | 'delivered' | 'failed' | 'skipped';

export interface BotAutomationRun {
  automation_id: string;
  occurrence: string;
  state: BotAutomationRunState;
  started_at: string;
  ended_at: string | null;
}

interface AutomationRow {
  id: string;
  bot_id: string;
  name: string;
  trigger_json: string;
  prompt: string;
  once: number;
  run_at: string | null;
  status: BotAutomationStatus;
  next_at: number | null;
  checkpoint: string | null;
  last_error: string | null;
  last_run_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface BotAutomationView {
  id: string;
  bot_id: string;
  name: string;
  trigger: AutomationTrigger;
  prompt: string;
  once: boolean;
  run_at: string | null;
  status: BotAutomationStatus;
  next_at: number | null;
  last_error: string | null;
  last_run_at: string | null;
  created_at: string;
  updated_at: string;
  runs: BotAutomationRun[];
}

interface BotAutomationDeps {
  store: Store;
  assertBot(botId: string): {id: string; name?: string; status?: string};
  /** 文件触发的根目录，通常是 Bot 主目录。 */
  root(botId: string): string;
  wake(input: {botId: string; itemId?: string | null; reason: string; payload: Record<string, unknown>}): unknown;
}

// 本地时间字符串在不同机器上含义不同；只接受带 Z 或显式偏移的 ISO 8601。
const zonedIso = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2})?(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;

function text(value: unknown, name: string, max: number) {
  if (typeof value !== 'string') throw new BotError('INVALID_ARGUMENTS', `${name}应为文本`, 400);
  const result = value.trim();
  if (!result || result.length > max) throw new BotError('INVALID_ARGUMENTS', `${name}应为 1–${max} 个字符`, 400);
  return result;
}

function runAtIso(value: unknown) {
  if (typeof value !== 'string' || !zonedIso.test(value.trim()) || !Number.isFinite(Date.parse(value))) {
    throw new BotError('AUTOMATION_RUN_AT_INVALID', '一次性时间需为带时区的 ISO 8601，例如 2026-12-07T09:00:00+08:00', 400);
  }
  return value.trim();
}

export type BotAutomations = ReturnType<typeof createBotAutomations>;

export function createBotAutomations({store, assertBot, root, wake}: BotAutomationDeps) {
  const {db, row, rows, now} = store;
  ensureModuleSchema(db, 'bots-bot-automations');
  const clock = () => Date.parse(now());

  function bot(botId: unknown) {
    if (typeof botId !== 'string' || !botId.trim()) throw new BotError('INVALID_ARGUMENTS', '缺少 Bot 标识', 400);
    return assertBot(botId.trim());
  }

  function raw(botId: string, automationId: string) {
    const saved = row<AutomationRow>('SELECT * FROM bot_automations WHERE id=? AND bot_id=?', automationId, bot(botId).id);
    if (!saved) throw new BotError('AUTOMATION_NOT_FOUND', '自动化不存在', 404);
    return saved;
  }

  function runsFor(automationId: string) {
    return rows<BotAutomationRun>('SELECT * FROM bot_automation_runs WHERE automation_id=? ORDER BY started_at DESC,occurrence DESC LIMIT 20', automationId);
  }

  function view(saved: AutomationRow): BotAutomationView {
    let trigger: AutomationTrigger;
    try { trigger = JSON.parse(saved.trigger_json) as AutomationTrigger; }
    catch { trigger = {kind: 'once'}; }
    return {...saved, trigger, once: Boolean(saved.once), runs: runsFor(saved.id)};
  }

  function nextAtFor(trigger: AutomationTrigger, at: number) {
    if (trigger.kind === 'once') return null;
    try { return nextOccurrence(trigger, at); }
    catch { throw new BotError('AUTOMATION_TRIGGER_INVALID', 'Cron 表达式无效或没有可运行日期', 400); }
  }

  function checkpointFor(botId: string, trigger: AutomationTrigger) {
    if (trigger.kind !== 'file') return null;
    try { return fileCheckpoint(root(botId), trigger.path); }
    catch { throw new BotError('AUTOMATION_PATH_INVALID', '文件触发路径必须位于 Bot 主目录内', 400); }
  }

  function createAutomation(botId: string, input: Record<string, unknown>) {
    const id = bot(botId).id;
    const name = text(input.name, '自动化名称', 120);
    const prompt = text(input.prompt, '提示词', 7500);
    const once = input.once === true || input.once === 1;
    let trigger: AutomationTrigger;
    let runAt: string | null = null;
    let nextAt: number | null;
    let checkpoint: string | null = null;
    if (once) {
      runAt = runAtIso(input.runAt ?? input.run_at);
      trigger = {kind: 'once'};
      nextAt = Date.parse(runAt);
    } else {
      trigger = readTrigger(input.trigger);
      nextAt = nextAtFor(trigger, clock());
      checkpoint = checkpointFor(id, trigger);
    }
    const automationId = randomUUID();
    const timestamp = now();
    db.prepare(`INSERT INTO bot_automations(id,bot_id,name,trigger_json,prompt,once,run_at,status,next_at,checkpoint,created_at,updated_at)
      VALUES (?,?,?,?,?,?,?,'active',?,?,?,?)`)
      .run(automationId, id, name, JSON.stringify(trigger), prompt, once ? 1 : 0, runAt, nextAt, checkpoint, timestamp, timestamp);
    return view(raw(id, automationId));
  }

  function list(botId: string) {
    const id = bot(botId).id;
    return rows<AutomationRow>('SELECT * FROM bot_automations WHERE bot_id=? ORDER BY created_at DESC,id DESC LIMIT 100', id).map(view);
  }

  function get(botId: string, automationId: string) {
    return view(raw(botId, automationId));
  }

  function update(botId: string, automationId: string, input: Record<string, unknown>) {
    const saved = raw(botId, automationId);
    if (saved.status === 'done') throw new BotError('AUTOMATION_FINISHED', '一次性自动化已结束，请新建', 409);
    const name = input.name === undefined ? saved.name : text(input.name, '自动化名称', 120);
    const prompt = input.prompt === undefined ? saved.prompt : text(input.prompt, '提示词', 7500);
    let status = saved.status;
    if (input.status !== undefined) {
      status = String(input.status) as 'active' | 'paused';
      if (!['active', 'paused'].includes(status)) throw new BotError('INVALID_ARGUMENTS', '自动化状态应为 active 或 paused', 400);
    }
    const trigger = JSON.parse(saved.trigger_json) as AutomationTrigger;
    // 从暂停恢复时按当前时间重算下一次，避免把停机期间错过的时点一次性补发。
    const nextAt = status === 'active' && saved.status === 'paused' && trigger.kind !== 'once'
      ? nextAtFor(trigger, clock())
      : saved.next_at;
    db.prepare('UPDATE bot_automations SET name=?,prompt=?,status=?,next_at=?,updated_at=? WHERE id=? AND bot_id=?')
      .run(name, prompt, status, nextAt, now(), saved.id, saved.bot_id);
    return view(raw(botId, saved.id));
  }

  function remove(botId: string, automationId: string) {
    const saved = raw(botId, automationId);
    db.prepare('DELETE FROM bot_automations WHERE id=? AND bot_id=?').run(saved.id, saved.bot_id);
    return {deleted: true};
  }

  function claim(automationId: string, occurrence: string, at: number) {
    const startedAt = new Date(at).toISOString();
    return db.prepare("INSERT OR IGNORE INTO bot_automation_runs(automation_id,occurrence,state,started_at) VALUES (?,?,'started',?)")
      .run(automationId, occurrence, startedAt).changes > 0;
  }

  function finishRun(automationId: string, occurrence: string, state: BotAutomationRunState) {
    db.prepare('UPDATE bot_automation_runs SET state=?,ended_at=? WHERE automation_id=? AND occurrence=?')
      .run(state, new Date(clock()).toISOString(), automationId, occurrence);
  }

  function advance(saved: AutomationRow, nextAt: number | null, checkpoint: string | null, lastError: string | null) {
    db.prepare(`UPDATE bot_automations SET next_at=?,checkpoint=?,last_error=?,updated_at=?
      WHERE id=? AND status='active' AND next_at=?`)
      .run(nextAt, checkpoint, lastError, now(), saved.id, saved.next_at);
  }

  /** 到点处理一条自动化；返回是否真正投递了唤醒。 */
  function runDue(saved: AutomationRow, at: number) {
    const trigger = JSON.parse(saved.trigger_json) as AutomationTrigger;
    const occurrence = saved.once ? `run:${saved.run_at}` : `due:${saved.next_at}`;
    let fire = true;
    let checkpoint = saved.checkpoint;
    let lastError: string | null = null;

    if (trigger.kind === 'file') {
      try {
        const current = fileCheckpoint(root(saved.bot_id), trigger.path);
        fire = saved.checkpoint !== null && current !== saved.checkpoint;
        checkpoint = current;
      } catch {
        fire = false;
        lastError = '文件检查失败，请核对 Bot 主目录与访问权限。';
      }
    }

    const nextAt = saved.once ? null : nextAtFor(trigger, at);

    if (!fire) {
      advance(saved, nextAt, checkpoint, lastError);
      return false;
    }
    // 同一 occurrence 已记录过（重启、并发 tick、重复事件）时只推进时间，不再唤醒。
    if (!claim(saved.id, occurrence, at)) {
      if (saved.once) db.prepare("UPDATE bot_automations SET status='done',next_at=NULL,updated_at=? WHERE id=? AND status='active'").run(now(), saved.id);
      else advance(saved, nextAt, checkpoint, lastError);
      return false;
    }

    let state: BotAutomationRunState = 'delivered';
    try {
      wake({botId: saved.bot_id, reason: 'automation', payload: {automationId: saved.id, name: saved.name}});
    } catch (error) {
      state = 'failed';
      lastError = error instanceof Error ? error.message : String(error);
    }
    finishRun(saved.id, occurrence, state);

    if (saved.once) {
      db.prepare(`UPDATE bot_automations SET status='done',next_at=NULL,checkpoint=?,last_error=?,last_run_at=?,updated_at=?
        WHERE id=? AND status='active' AND next_at=?`)
        .run(checkpoint, lastError, new Date(at).toISOString(), now(), saved.id, saved.next_at);
    } else {
      advance(saved, nextAt, checkpoint, lastError);
      db.prepare('UPDATE bot_automations SET last_run_at=? WHERE id=?').run(new Date(at).toISOString(), saved.id);
    }
    return state === 'delivered';
  }

  function tick() {
    const at = clock();
    const due = rows<AutomationRow>("SELECT * FROM bot_automations WHERE status='active' AND next_at IS NOT NULL AND next_at<=? ORDER BY next_at,id LIMIT 50", at);
    for (const saved of due) {
      try { runDue(saved, at); }
      catch (error) {
        db.prepare('UPDATE bot_automations SET last_error=?,updated_at=? WHERE id=?')
          .run(error instanceof Error ? error.message.slice(0, 500) : '自动化执行失败', now(), saved.id);
      }
    }
    return due.length;
  }

  /** 事件触发：按 (automation, 事件指纹) 去重，同一事件重复投递只唤醒一次。 */
  function ingestEvent(input: Record<string, unknown>) {
    const event = readEvent(input);
    const at = clock();
    const occurrence = 'event:' + createHash('sha256').update(JSON.stringify([event.kind, event.source, event.eventId])).digest('hex');
    const matching = rows<AutomationRow>(`SELECT * FROM bot_automations WHERE status='active'
      AND json_extract(trigger_json,'$.kind')=? AND json_extract(trigger_json,'$.source')=?`, event.kind, event.source);
    let delivered = 0;
    for (const saved of matching) {
      if (!claim(saved.id, occurrence, at)) continue;
      let state: BotAutomationRunState = 'delivered';
      try {
        wake({botId: saved.bot_id, reason: 'automation', payload: {automationId: saved.id, name: saved.name, eventId: event.eventId, summary: event.summary}});
      } catch {
        state = 'failed';
      }
      finishRun(saved.id, occurrence, state);
      db.prepare('UPDATE bot_automations SET last_run_at=?,last_error=?,updated_at=? WHERE id=?')
        .run(new Date(at).toISOString(), state === 'delivered' ? null : '唤醒入队失败', now(), saved.id);
      if (state === 'delivered') delivered++;
    }
    return {delivered, duplicate: matching.length > 0 && delivered === 0};
  }

  let timer: ReturnType<typeof setInterval> | undefined;
  function start() {
    if (timer) return;
    const poll = () => { try { tick(); } catch { /* 单条失败已在 tick 内记录，调度继续 */ } };
    poll();
    timer = setInterval(poll, 1000).unref();
  }
  function stop() {
    clearInterval(timer);
    timer = undefined;
  }

  return {create: createAutomation, list, get, update, remove, tick, ingestEvent, start, stop};
}
