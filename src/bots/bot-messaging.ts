/**
 * bot-messaging.ts - Bot 之间的消息与回复
 *
 * 所属层级：Bot 编排层
 * 核心功能：
 *   1. send：一个 Bot 向另一个 Bot 发 question 或 handoff（可挂已有工作项）
 *   2. reply：收件 Bot 按 message id 回复，回复回到原会话并唤醒原发送方
 *   3. 收件消息进入 bot_wakeups，由目标 Bot 主循环接管；跨 Bot 读取一律按不存在处理
 *
 * 防回环：
 *   - reply_to_id 上有部分唯一索引，每条消息最多被回复一次，重复投递直接返回已有回复
 *   - 类型为 reply 的消息不能再被回复；继续讨论要新建 question/handoff
 *   - 回复未附带新工作项或新问题时，唤醒内容明确要求接收方不要再次回复
 */
import {randomUUID} from 'node:crypto';
import type {Store} from '../coordination/contracts.js';
import {ensureModuleSchema} from '../infrastructure/schema.js';
import {BotError} from './bot-errors.js';

export type BotMessageType = 'question' | 'handoff' | 'reply';
export type BotMessageState = 'pending' | 'delivered' | 'replied' | 'closed';

export interface BotMessageRecord {
  id: string;
  from_bot_id: string;
  to_bot_id: string;
  chat_id: string;
  type: BotMessageType;
  body: string;
  item_id: string | null;
  state: BotMessageState;
  reply_to_id: string | null;
  created_at: string;
}

export interface BotMessageView extends BotMessageRecord {
  reply: BotMessageRecord | null;
}

const sendTypes: readonly BotMessageType[] = ['question', 'handoff'];
const boxNames = ['inbox', 'waiting', 'all'] as const;
export type BotMessageBox = typeof boxNames[number];

interface BotMessagingDeps {
  store: Store;
  /** 校验 Bot 存在且 active；返回记录用于校验归属和补展示名称。 */
  assertBot(botId: string): {id: string; name?: string; status?: string};
  /** 可选：传入 itemId 时校验工作项归属，返回 null 表示不存在。 */
  itemOwner?(itemId: string): {botId: string} | null;
  /** 收件消息进入目标 Bot 的唤醒队列。 */
  wake(input: {botId: string; itemId?: string | null; reason: string; payload: Record<string, unknown>}): unknown;
}

function bodyText(value: unknown, name: string, max: number) {
  if (typeof value !== 'string') throw new BotError('INVALID_ARGUMENTS', `${name}应为文本`, 400);
  const text = value.trim();
  if (!text || text.length > max) throw new BotError('INVALID_ARGUMENTS', `${name}应为 1–${max} 个字符`, 400);
  return text;
}

export type BotMessages = ReturnType<typeof createBotMessaging>;

export function createBotMessaging({store, assertBot, itemOwner, wake}: BotMessagingDeps) {
  const {db, row, rows, now} = store;
  ensureModuleSchema(db, 'bots-bot-messaging');

  function bot(botId: unknown) {
    if (typeof botId !== 'string' || !botId.trim()) throw new BotError('INVALID_ARGUMENTS', '缺少 Bot 标识', 400);
    return assertBot(botId.trim());
  }

  function message(messageId: string) {
    const saved = row<BotMessageRecord>('SELECT * FROM bot_messages WHERE id=?', messageId);
    if (!saved) throw new BotError('MESSAGE_NOT_FOUND', '消息不存在', 404);
    return saved;
  }

  /** 只有收发双方能读到消息；其他 Bot 一律当作不存在。 */
  function visible(botId: string, messageId: string) {
    const saved = message(messageId);
    if (saved.from_bot_id !== botId && saved.to_bot_id !== botId) throw new BotError('MESSAGE_NOT_FOUND', '消息不存在', 404);
    return saved;
  }

  function replyOf(messageId: string) {
    return row<BotMessageRecord>('SELECT * FROM bot_messages WHERE reply_to_id=?', messageId) ?? null;
  }

  function view(saved: BotMessageRecord): BotMessageView {
    return {...saved, reply: replyOf(saved.id)};
  }

  function optionalItem(botId: string, value: unknown) {
    if (value === undefined || value === null || value === '') return null;
    if (typeof value !== 'string' || value.length > 200) throw new BotError('INVALID_ARGUMENTS', '工作项标识无效', 400);
    if (!itemOwner) throw new BotError('INVALID_ARGUMENTS', '当前环境不能关联工作项', 400);
    const owner = itemOwner(value);
    if (!owner || owner.botId !== botId) throw new BotError('ITEM_NOT_FOUND', '工作项不存在或不属于当前 Bot', 404);
    return value;
  }

  function send(fromBotId: string, input: Record<string, unknown>) {
    const from = bot(fromBotId);
    const to = bot(input.toBotId ?? input.to_bot_id);
    if (from.id === to.id) throw new BotError('MESSAGE_SELF', '不能给同一个 Bot 发消息', 400);
    const type = String(input.type ?? '') as BotMessageType;
    if (!sendTypes.includes(type)) throw new BotError('INVALID_ARGUMENTS', '消息类型应为 question 或 handoff', 400);
    const body = bodyText(input.body, '消息内容', 8000);
    const itemId = optionalItem(from.id, input.itemId ?? input.item_id);
    const id = randomUUID();
    const chatId = randomUUID();
    db.prepare('INSERT INTO bot_messages(id,from_bot_id,to_bot_id,chat_id,type,body,item_id,state,created_at) VALUES (?,?,?,?,?,?,?,?,?)')
      .run(id, from.id, to.id, chatId, type, body, itemId, 'pending', now());
    wake({botId: to.id, reason: 'bot-message', payload: {messageId: id, chatId, fromBotId: from.id, fromBotName: from.name ?? from.id, type, itemId}});
    return view(message(id));
  }

  function reply(botId: string, messageId: string, input: Record<string, unknown>) {
    const replying = bot(botId);
    const original = visible(replying.id, messageId);
    if (original.to_bot_id !== replying.id) throw new BotError('MESSAGE_NOT_FOUND', '消息不存在', 404);
    if (original.type === 'reply') throw new BotError('MESSAGE_REPLY_TERMINAL', '回复消息不能再回复；请新建 question 或 handoff', 409);

    // 每条消息只回复一次：已有回复时原样返回，不再入队、不再唤醒。
    const existing = replyOf(original.id);
    if (existing) return {message: view(existing), duplicate: true};

    const body = bodyText(input.body, '回复内容', 8000);
    const itemId = optionalItem(replying.id, input.itemId ?? input.item_id);
    const question = typeof input.question === 'string' && input.question.trim() ? input.question.trim().slice(0, 2000) : '';
    const replyBody = (question ? `${body}\n\n新问题：${question}` : body).slice(0, 10000);
    const id = randomUUID();
    try {
      db.prepare('INSERT INTO bot_messages(id,from_bot_id,to_bot_id,chat_id,type,body,item_id,state,reply_to_id,created_at) VALUES (?,?,?,?,?,?,?,?,?,?)')
        .run(id, replying.id, original.from_bot_id, original.chat_id, 'reply', replyBody, itemId, 'pending', original.id, now());
    } catch (error) {
      // 并发重复回复时唯一索引会拒绝；按幂等语义返回先写入的那条。
      const raced = replyOf(original.id);
      if (raced) return {message: view(raced), duplicate: true};
      throw error;
    }
    db.prepare("UPDATE bot_messages SET state='replied' WHERE id=? AND state<>'replied'").run(original.id);
    wake({
      botId: original.from_bot_id,
      reason: 'bot-message-reply',
      payload: {messageId: id, chatId: original.chat_id, fromBotId: replying.id, fromBotName: replying.name ?? replying.id,
        replyToId: original.id, itemId, noAutoReply: !itemId && !question},
    });
    return {message: view(message(id)), duplicate: false};
  }

  function get(botId: string, messageId: string) {
    return view(visible(bot(botId).id, messageId));
  }

  function list(botId: string, options: {box?: string} = {}) {
    const id = bot(botId).id;
    const box = String(options.box ?? 'inbox') as BotMessageBox;
    if (!boxNames.includes(box)) throw new BotError('INVALID_ARGUMENTS', '消息视图应为 inbox、waiting 或 all', 400);
    if (box === 'inbox') {
      return rows<BotMessageRecord>('SELECT * FROM bot_messages WHERE to_bot_id=? ORDER BY created_at DESC,id DESC LIMIT 100', id).map(view);
    }
    if (box === 'waiting') {
      return rows<BotMessageRecord>("SELECT * FROM bot_messages WHERE from_bot_id=? AND type IN ('question','handoff') AND state NOT IN ('replied','closed') ORDER BY created_at DESC,id DESC LIMIT 100", id).map(view);
    }
    return rows<BotMessageRecord>('SELECT * FROM bot_messages WHERE from_bot_id=? OR to_bot_id=? ORDER BY created_at DESC,id DESC LIMIT 200', id, id).map(view);
  }

  /** 主循环真正接管唤醒后，把对应的收件消息标记为已送达。 */
  function markDelivered(messageId: string) {
    return db.prepare("UPDATE bot_messages SET state='delivered' WHERE id=? AND state='pending'").run(messageId).changes > 0;
  }

  return {send, reply, get, list, markDelivered};
}
