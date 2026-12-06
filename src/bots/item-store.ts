/**
 * item-store.ts - Bot 工作项的唯一写入口
 *
 * 所属层级：Bot 编排层
 * 核心功能：
 *   1. 工作项增删改查，强制属于一个 Bot，跨 Bot 读取一律视为不存在
 *   2. 状态机与乐观并发：版本号不匹配返回 409，非法流转直接拒绝
 *   3. 评论、提问与回答；评论和回答写入唤醒队列
 *   4. worker 结果按 task/run 幂等回写评论与状态
 *
 * 设计约束：
 *   - 状态只经这里修改，HTTP 层不旁路写库
 *   - 同一 task/run 的终态只写一条评论，重复回调不重复打扰 owner
 *   - 评论不递增工作项版本；版本只保护标题、说明、状态等编辑
 */
import {randomUUID} from 'node:crypto';
import type {Store} from '../coordination/contracts.js';
import {workerItemOutcome} from '../coordination/task-review.js';
import {ensureModuleSchema} from '../infrastructure/schema.js';

export type BotItemStatus = 'planned' | 'in-progress' | 'needs-you' | 'waiting' | 'done' | 'canceled';
export type BotItemLinkKind = 'worker' | 'task' | 'run' | 'pr' | 'session';

export const botItemStatuses: readonly BotItemStatus[] = ['planned', 'in-progress', 'needs-you', 'waiting', 'done', 'canceled'];
export const botItemLinkKinds: readonly BotItemLinkKind[] = ['worker', 'task', 'run', 'pr', 'session'];

/** 允许的流转；owner 可以从 needs-you 直接收口 done，避免强制多点一次“继续”。 */
const transitions: Record<BotItemStatus, readonly BotItemStatus[]> = {
  planned: ['in-progress', 'canceled'],
  'in-progress': ['needs-you', 'waiting', 'done', 'canceled'],
  'needs-you': ['in-progress', 'done', 'canceled'],
  waiting: ['in-progress', 'needs-you', 'done', 'canceled'],
  done: [],
  canceled: [],
};

export interface BotItemRecord {
  id: string;
  bot_id: string;
  title: string;
  description: string;
  done_means: string;
  status: BotItemStatus;
  version: number;
  created_at: string;
  updated_at: string;
}
export interface BotItemComment {id: string; item_id: string; author: string; body: string; dedupe_key: string | null; created_at: string}
export interface BotItemLink {item_id: string; kind: BotItemLinkKind; ref: string; created_at: string}
export interface BotItemAsk {id: string; item_id: string; question: string; options_json: string; options: string[]; answer: string | null; answered_at: string | null; created_at: string}

export class BotItemError extends Error {
  constructor(public code: string, message: string, public status = 409, public details: unknown = {}) {
    super(message);
    this.name = 'BotItemError';
  }
}

interface ItemStoreDeps {
  store: Store;
  /** 由调用方校验 Bot 存在与可用；这里不直接依赖 bot-registry，便于单独测试。 */
  assertBot(botId: string): {id: string};
  /** 评论或回答进入 Bot 主循环的唤醒队列。 */
  wake?(input: {botId: string; itemId: string; reason: string; payload: Record<string, unknown>}): unknown;
}

const title = (value: unknown) => {
  if (typeof value !== 'string') throw new BotItemError('INVALID_ARGUMENTS', '工作项标题应为文本', 400);
  const result = value.trim();
  if (!result || result.length > 120) throw new BotItemError('INVALID_ARGUMENTS', '工作项标题应为 1–120 个字符', 400);
  return result;
};
const bodyText = (value: unknown, name: string, max: number) => {
  if (typeof value !== 'string') throw new BotItemError('INVALID_ARGUMENTS', `${name}应为文本`, 400);
  const result = value.trim();
  if (!result || result.length > max) throw new BotItemError('INVALID_ARGUMENTS', `${name}应为 1–${max} 个字符`, 400);
  return result;
};
const optionalText = (value: unknown, name: string, max: number) => {
  if (value === undefined || value === null || value === '') return '';
  if (typeof value !== 'string' || value.trim().length > max) throw new BotItemError('INVALID_ARGUMENTS', `${name}应为 0–${max} 个字符`, 400);
  return value.trim();
};
const versionOf = (value: unknown) => {
  if (!Number.isSafeInteger(value) || Number(value) < 1) throw new BotItemError('INVALID_ARGUMENTS', '需要有效的工作项版本号', 400);
  return Number(value);
};
const statusOf = (value: unknown) => {
  const status = String(value ?? '') as BotItemStatus;
  if (!botItemStatuses.includes(status)) throw new BotItemError('INVALID_ARGUMENTS', '工作项状态无效', 400);
  return status;
};
const kindOf = (value: unknown) => {
  const kind = String(value ?? '') as BotItemLinkKind;
  if (!botItemLinkKinds.includes(kind)) throw new BotItemError('INVALID_ARGUMENTS', '工作项关联类型无效', 400);
  return kind;
};
const optionsOf = (value: unknown) => {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value) || value.length > 20 || value.some(item => typeof item !== 'string' || !item.trim() || item.trim().length > 200))
    throw new BotItemError('INVALID_ARGUMENTS', '候选项应为最多 20 项的非空文本', 400);
  return [...new Set(value.map(item => String(item).trim()))];
};

// worker 终态到工作项状态的映射统一放在 coordination/task-review，这里只做转发。
const itemOutcome = workerItemOutcome;

export type BotItems = ReturnType<typeof createBotItems>;

export function createBotItems({store, assertBot, wake}: ItemStoreDeps) {
  const {db, row, rows, now} = store;
  ensureModuleSchema(db, 'bots-item-store');

  function bot(botId: string) {
    if (typeof botId !== 'string' || !botId) throw new BotItemError('INVALID_ARGUMENTS', '缺少 Bot 标识', 400);
    return assertBot(botId).id;
  }

  /** 读取只在与 Bot 匹配时返回；其他 Bot 的 item 一律当作不存在。 */
  function raw(botId: string, itemId: string) {
    const item = row<BotItemRecord>('SELECT * FROM bot_items WHERE id=? AND bot_id=?', itemId, bot(botId));
    if (!item) throw new BotItemError('ITEM_NOT_FOUND', '工作项不存在', 404);
    return item;
  }

  function comments(itemId: string) {
    return rows<BotItemComment>('SELECT * FROM bot_item_comments WHERE item_id=? ORDER BY created_at,id', itemId);
  }
  function links(itemId: string) {
    return rows<BotItemLink>('SELECT * FROM bot_item_links WHERE item_id=? ORDER BY created_at,kind,ref', itemId);
  }
  function asks(itemId: string) {
    return rows<Omit<BotItemAsk, 'options'>>('SELECT * FROM bot_item_asks WHERE item_id=? ORDER BY created_at,id', itemId)
      .map(saved => ({...saved, options: parseOptions(saved.options_json)}));
  }
  function parseOptions(value: string) {
    try { const parsed = JSON.parse(value); return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === 'string') : []; }
    catch { return []; }
  }

  function view(item: BotItemRecord) {
    return {...item, comments: comments(item.id), links: links(item.id), asks: asks(item.id)};
  }

  function list(botId: string, options: {status?: string} = {}) {
    bot(botId);
    if (options.status !== undefined) statusOf(options.status);
    const items = options.status
      ? rows<BotItemRecord>('SELECT * FROM bot_items WHERE bot_id=? AND status=? ORDER BY updated_at DESC,id', botId, options.status)
      : rows<BotItemRecord>('SELECT * FROM bot_items WHERE bot_id=? ORDER BY updated_at DESC,id', botId);
    return items.map(view);
  }

  function get(botId: string, itemId: string) {
    return view(raw(botId, itemId));
  }

  function create(botId: string, input: Record<string, unknown>) {
    const id = bot(botId);
    const timestamp = now();
    const itemId = randomUUID();
    db.prepare('INSERT INTO bot_items(id,bot_id,title,description,done_means,status,version,created_at,updated_at) VALUES (?,?,?,?,?,?,1,?,?)')
      .run(itemId, id, title(input.title), optionalText(input.description, '工作项说明', 4000), optionalText(input.doneMeans ?? input.done_means, '完成标准', 2000), 'planned', timestamp, timestamp);
    return get(id, itemId);
  }

  function update(botId: string, itemId: string, input: Record<string, unknown>) {
    const item = raw(botId, itemId);
    if (versionOf(input.version) !== item.version) throw new BotItemError('ITEM_VERSION_CONFLICT', '工作项已变化，请刷新后重试', 409, {version: item.version});
    const next = {
      title: input.title === undefined ? item.title : title(input.title),
      description: input.description === undefined ? item.description : optionalText(input.description, '工作项说明', 4000),
      done_means: input.doneMeans === undefined && input.done_means === undefined ? item.done_means : optionalText(input.doneMeans ?? input.done_means, '完成标准', 2000),
    };
    db.prepare('UPDATE bot_items SET title=?,description=?,done_means=?,version=version+1,updated_at=? WHERE id=? AND bot_id=? AND version=?')
      .run(next.title, next.description, next.done_means, now(), itemId, item.bot_id, item.version);
    return get(botId, itemId);
  }

  /** transition - 状态机入口；version 缺省时仅供内部调用（启动 worker、回答提问）。 */
  function transition(botId: string, itemId: string, nextStatus: BotItemStatus, version?: number) {
    const item = raw(botId, itemId);
    if (version !== undefined && versionOf(version) !== item.version) throw new BotItemError('ITEM_VERSION_CONFLICT', '工作项已变化，请刷新后重试', 409, {version: item.version});
    if (nextStatus === item.status) return item;
    if (!transitions[item.status].includes(nextStatus))
      throw new BotItemError('ITEM_TRANSITION_INVALID', `工作项不能从 ${item.status} 直接变为 ${nextStatus}`, 409, {from: item.status, to: nextStatus});
    db.prepare('UPDATE bot_items SET status=?,version=version+1,updated_at=? WHERE id=? AND bot_id=? AND version=?')
      .run(nextStatus, now(), itemId, item.bot_id, item.version);
    return raw(botId, itemId);
  }

  function requireTransition(botId: string, itemId: string, input: Record<string, unknown>) {
    return transition(botId, itemId, statusOf(input.status), versionOf(input.version));
  }

  function comment(botId: string, itemId: string, input: Record<string, unknown>, dedupeKey?: string) {
    const item = raw(botId, itemId);
    const author = typeof input.author === 'string' && input.author.trim() ? input.author.trim().slice(0, 100) : 'owner';
    const body = bodyText(input.body, '评论', 8000);
    const id = randomUUID();
    const inserted = dedupeKey
      ? db.prepare('INSERT OR IGNORE INTO bot_item_comments(id,item_id,author,body,dedupe_key,created_at) VALUES (?,?,?,?,?,?)').run(id, item.id, author, body, dedupeKey, now()).changes
      : db.prepare('INSERT INTO bot_item_comments(id,item_id,author,body,dedupe_key,created_at) VALUES (?,?,?,?,?,?)').run(id, item.id, author, body, null, now()).changes;
    if (!inserted) return {comment: comments(item.id).find(saved => saved.dedupe_key === dedupeKey) ?? null, duplicate: true};
    db.prepare('UPDATE bot_items SET updated_at=? WHERE id=?').run(now(), item.id);
    const saved = row<BotItemComment>('SELECT * FROM bot_item_comments WHERE id=?', id)!;
    wake?.({botId: item.bot_id, itemId: item.id, reason: 'comment', payload: {commentId: id, author}});
    return {comment: saved, duplicate: false};
  }

  /** ask - 记录一个需要 owner 决定的提问，并把工作项切到 needs-you。 */
  function ask(botId: string, itemId: string, input: Record<string, unknown>) {
    const item = raw(botId, itemId);
    if (['done', 'canceled'].includes(item.status)) throw new BotItemError('ITEM_TRANSITION_INVALID', '已结束的工作项不能再提问', 409);
    // planned 不能直接到 needs-you；先拒绝，避免留下没有状态变化的孤儿提问。
    if (item.status === 'planned') throw new BotItemError('ITEM_TRANSITION_INVALID', '请先开始工作项再提问', 409);
    const askId = randomUUID();
    const question = bodyText(input.question, '提问', 2000);
    const options = optionsOf(input.options);
    db.prepare('INSERT INTO bot_item_asks(id,item_id,question,options_json,created_at) VALUES (?,?,?,?,?)').run(askId, item.id, question, JSON.stringify(options), now());
    const current = raw(item.bot_id, item.id);
    if (current.status !== 'needs-you') transition(item.bot_id, item.id, 'needs-you');
    return {ask: asks(item.id).find(saved => saved.id === askId)!, item: get(item.bot_id, item.id)};
  }

  /** answer - 回答后回到 in-progress 并唤醒 Bot 主循环。 */
  function answer(botId: string, itemId: string, askId: string, input: Record<string, unknown>) {
    const item = raw(botId, itemId);
    const ask = row<Omit<BotItemAsk, 'options'>>('SELECT * FROM bot_item_asks WHERE id=? AND item_id=?', askId, item.id);
    if (!ask) throw new BotItemError('ITEM_ASK_NOT_FOUND', '提问不存在', 404);
    if (ask.answer !== null) throw new BotItemError('ITEM_ASK_ANSWERED', '该提问已有人回答', 409);
    const answerText = bodyText(input.answer, '回答', 4000);
    const version = input.version === undefined ? undefined : versionOf(input.version);
    db.exec('SAVEPOINT item_answer');
    try {
      const changed = db.prepare('UPDATE bot_item_asks SET answer=?,answered_at=? WHERE id=? AND item_id=? AND answer IS NULL').run(answerText, now(), askId, item.id).changes;
      if (!changed) throw new BotItemError('ITEM_ASK_ANSWERED', '该提问已有人回答', 409);
      if (item.status === 'needs-you') transition(item.bot_id, item.id, 'in-progress', version);
      else if (version !== undefined && versionOf(version) !== item.version) throw new BotItemError('ITEM_VERSION_CONFLICT', '工作项已变化，请刷新后重试', 409, {version: item.version});
      db.prepare('INSERT OR IGNORE INTO bot_item_comments(id,item_id,author,body,dedupe_key,created_at) VALUES (?,?,?,?,?,?)')
        .run(randomUUID(), item.id, 'owner', `回答：${answerText}`, `answer:${askId}`, now());
      db.prepare('UPDATE bot_items SET updated_at=? WHERE id=?').run(now(), item.id);
      db.exec('RELEASE item_answer');
    } catch (error) { db.exec('ROLLBACK TO item_answer'); db.exec('RELEASE item_answer'); throw error; }
    wake?.({botId: item.bot_id, itemId: item.id, reason: 'answer', payload: {askId, answer: answerText}});
    return get(item.bot_id, item.id);
  }

  function link(botId: string, itemId: string, input: Record<string, unknown>) {
    const item = raw(botId, itemId);
    const kind = kindOf(input.kind);
    const ref = bodyText(input.ref, '关联标识', 200);
    db.prepare('INSERT OR IGNORE INTO bot_item_links(item_id,kind,ref,created_at) VALUES (?,?,?,?)').run(item.id, kind, ref, now());
    return links(item.id);
  }

  function itemsForTask(taskId: string) {
    return rows<BotItemRecord>(`SELECT i.* FROM bot_items i JOIN bot_item_links l ON l.item_id=i.id WHERE l.kind='task' AND l.ref=?`, taskId);
  }

  function itemsForRun(runId: string) {
    return rows<BotItemRecord>(`SELECT i.* FROM bot_items i JOIN bot_item_links l ON l.item_id=i.id WHERE l.kind='run' AND l.ref=?`, runId);
  }

  /** attachRun - 任务真正启动后补上 run 关联；重复调用幂等。 */
  function attachRun(taskId: string, runId: string, botId?: string) {
    for (const item of itemsForTask(taskId)) {
      if (botId && item.bot_id !== botId) continue;
      db.prepare("INSERT OR IGNORE INTO bot_item_links(item_id,kind,ref,created_at) VALUES (?,?,?,?)").run(item.id, 'run', runId, now());
    }
  }

  /**
   * applyWorkerOutcome - worker 终态回写，按 task/run 幂等
   * 只有评论真正插入时才改状态，重复回调不会重复打扰 owner。
   */
  function applyWorkerOutcome(input: {taskId: string; runId?: string | null; status: string; result?: string | null}) {
    const outcome = itemOutcome(input.status);
    if (!outcome) return [];
    const touched: BotItemRecord[] = [];
    for (const item of itemsForTask(input.taskId)) {
      if (['done', 'canceled'].includes(item.status)) continue;
      const detail = String(input.result ?? '').trim().slice(0, 1200);
      const written = comment(item.bot_id, item.id, {
        author: 'worker',
        body: `${outcome.label}${detail ? `：${detail}` : ''}`,
      }, `worker:${input.runId ?? input.taskId}:${input.status}`);
      if (written.duplicate) continue;
      const current = raw(item.bot_id, item.id);
      if (outcome.state !== current.status) {
        try { transition(item.bot_id, item.id, outcome.state); }
        catch (error) { if (!(error instanceof BotItemError)) throw error; }
      }
      touched.push(raw(item.bot_id, item.id));
    }
    return touched;
  }

  return {list, get, create, update, transition: requireTransition, comment, ask, answer, link, itemsForTask, itemsForRun, attachRun, applyWorkerOutcome};
}
