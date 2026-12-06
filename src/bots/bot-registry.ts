/**
 * bot-registry.ts - Bot 身份注册表
 *
 * 所属层级：Bot 身份层
 * 核心功能：
 *   1. Bot 增删改查；默认 Bot「ApiX」首次启动自动引导
 *   2. 创建时初始化 home 目录，删除只归档、不销毁用户文件
 *   3. 旧会话（bot_id 为空）在启动时归入默认 Bot，重复执行幂等
 *   4. 按会话所属 Bot 读取 SOUL / MEMORY / skills 摘要
 *
 * 数据边界：
 *   bots 表保存身份与 home 目录；会话只保存 bot_id。
 *   删除 Bot 不删除会话与记忆，避免误伤历史证据；界面只隐藏已归档 Bot。
 */
import {randomUUID} from 'node:crypto';
import {rmSync} from 'node:fs';
import type {Store} from '../coordination/contracts.js';
import {ensureModuleSchema} from '../infrastructure/schema.js';
import {botHomeDirectory, botIdPattern, initializeBotHome, isBotTemplate, readBotHomeContext, updateBotManifest, type BotHomeContext} from './bot-home.js';

export interface BotRecord {
  id: string;
  name: string;
  purpose: string;
  template: string;
  home_dir: string;
  status: string;
  model_binding: string | null;
  created_at: string;
  updated_at: string;
}

export interface BotIdentity {
  id: string;
  name: string;
  purpose: string;
  template: string;
  modelBinding: string | null;
}

export interface SessionBotContext extends BotHomeContext {
  bot: BotIdentity;
}

interface BotRegistryOptions {dataDir: string; defaultName?: string; defaultPurpose?: string}
interface SessionLike {id: string; bot_id?: string | null}

const defaultPurpose = '通用管理者身份，负责日常对话、项目推进与委派。';

function cleanName(value: unknown) {
  if (typeof value !== 'string') throw new Error('Bot 名称应为文本');
  const name = value.trim();
  if (!name || name.length > 40 || /[\u0000-\u001f\u007f]/.test(name)) throw new Error('Bot 名称应为 1–40 个可见字符');
  return name;
}

function cleanPurpose(value: unknown) {
  if (value === undefined) return '';
  if (typeof value !== 'string' || value.trim().length > 200) throw new Error('Bot 用途应为 0–200 个字符');
  return value.trim();
}

function cleanModelBinding(value: unknown): string | null {
  if (value === undefined || value === null || value === '') return null;
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  if (typeof text !== 'string' || text.length > 4000) throw new Error('Bot 模型绑定无效');
  try { JSON.parse(text); } catch { throw new Error('Bot 模型绑定应为 JSON'); }
  return text;
}

export function createBotRegistry(store: Store, options: BotRegistryOptions) {
  const {db,row,rows,now} = store;
  const {dataDir, defaultName = 'ApiX', defaultPurpose: defaultPurposeText = defaultPurpose} = options;
  ensureModuleSchema(db, 'bots-bot-registry');
  let cachedDefault: BotRecord | null = null;

  const tableExists = (name: string) => Boolean(row("SELECT name FROM sqlite_master WHERE type='table' AND name=?", name));

  function get(id: string): BotRecord {
    if (!botIdPattern.test(id)) throw new Error('Bot 标识无效');
    const saved = row<BotRecord>('SELECT * FROM bots WHERE id=?', id);
    if (!saved) throw new Error('Bot 不存在');
    return saved;
  }

  function optional(id: unknown): BotRecord | null {
    if (typeof id !== 'string' || !botIdPattern.test(id)) return null;
    return row<BotRecord>('SELECT * FROM bots WHERE id=?', id) ?? null;
  }

  function list(includeArchived = false) {
    return includeArchived
      ? rows<BotRecord>("SELECT * FROM bots ORDER BY CASE WHEN template='default' THEN 0 ELSE 1 END, created_at")
      : rows<BotRecord>("SELECT * FROM bots WHERE status='active' ORDER BY CASE WHEN template='default' THEN 0 ELSE 1 END, created_at");
  }

  /** 旧会话没有 bot_id 时归入默认 Bot；只改空值，不覆盖已归属的会话。 */
  function migrateLegacySessions(botId: string) {
    if (!tableExists('assistant_sessions')) return 0;
    return db.prepare('UPDATE assistant_sessions SET bot_id=? WHERE bot_id IS NULL').run(botId).changes;
  }

  function insert(input: {id: string; name: string; purpose: string; template: string; modelBinding: string | null}) {
    const timestamp = now();
    const homeDir = `bots/${input.id}`;
    db.prepare(`INSERT INTO bots(id,name,purpose,template,home_dir,status,model_binding,created_at,updated_at)
      VALUES (?,?,?,?,?,'active',?,?,?)`).run(input.id, input.name, input.purpose, input.template, homeDir, input.modelBinding, timestamp, timestamp);
    return get(input.id);
  }

  /** 默认 Bot 必须始终存在；名字固定为 ApiX，template='default' 是唯一标识。 */
  function ensureDefault(): BotRecord {
    if (cachedDefault) {
      const saved = row<BotRecord>('SELECT * FROM bots WHERE id=?', cachedDefault.id);
      if (saved) { cachedDefault = saved; migrateLegacySessions(saved.id); return saved; }
    }
    let saved = row<BotRecord>("SELECT * FROM bots WHERE template='default'");
    if (!saved) {
      const named = row<BotRecord>('SELECT * FROM bots WHERE name=?', defaultName);
      if (named) {
        db.prepare("UPDATE bots SET template='default',updated_at=? WHERE id=?").run(now(), named.id);
        saved = get(named.id);
      } else {
        const id = randomUUID();
        initializeBotHome({dataDir, id, name: defaultName, purpose: defaultPurposeText, template: 'default'});
        saved = insert({id, name: defaultName, purpose: defaultPurposeText, template: 'default', modelBinding: null});
      }
    }
    cachedDefault = saved;
    migrateLegacySessions(saved.id);
    return saved;
  }

  function create(input: Record<string, unknown>) {
    const name = cleanName(input.name);
    const purpose = cleanPurpose(input.purpose);
    const template = String(input.template ?? 'developer');
    if (!isBotTemplate(template)) throw new Error('Bot 模板无效');
    if (template === 'default') throw new Error('默认 Bot 已存在，请选择其他模板');
    if (row('SELECT id FROM bots WHERE name=?', name)) throw new Error('Bot 名称已存在');
    const id = randomUUID();
    const home = initializeBotHome({dataDir, id, name, purpose, template});
    try {
      return insert({id, name, purpose, template, modelBinding: cleanModelBinding(input.modelBinding)});
    } catch (error) {
      rmSync(home.directory, {recursive: true, force: true});
      throw error;
    }
  }

  function update(id: string, input: Record<string, unknown>) {
    const previous = get(id);
    const name = input.name === undefined ? previous.name : cleanName(input.name);
    const purpose = input.purpose === undefined ? previous.purpose : cleanPurpose(input.purpose);
    const modelBinding = input.modelBinding === undefined ? previous.model_binding : cleanModelBinding(input.modelBinding);
    const status = input.status === undefined ? previous.status : String(input.status);
    if (!['active', 'archived'].includes(status)) throw new Error('Bot 状态无效');
    if (previous.template === 'default' && status === 'archived') throw new Error('默认 Bot 不能归档');
    if (name !== previous.name && row('SELECT id FROM bots WHERE name=? AND id<>?', name, id)) throw new Error('Bot 名称已存在');
    db.prepare('UPDATE bots SET name=?,purpose=?,status=?,model_binding=?,updated_at=? WHERE id=?')
      .run(name, purpose, status, modelBinding, now(), id);
    updateBotManifest(botHomeDirectory(dataDir, id), {id, name, purpose, template: previous.template});
    return get(id);
  }

  function remove(id: string) {
    const saved = get(id);
    if (saved.template === 'default') throw new Error('默认 Bot 不能删除');
    db.prepare("UPDATE bots SET status='archived',updated_at=? WHERE id=?").run(now(), id);
    return get(id);
  }

  function directoryFor(id: string) {
    return botHomeDirectory(dataDir, get(id).id);
  }

  /** 把 Bot 身份和 home 摘要合成一份有界上下文，供主循环按会话注入。 */
  function contextFor(id?: string | null): SessionBotContext | null {
    const saved = id ? optional(id) : null;
    const bot = saved ?? ensureDefault();
    const home = readBotHomeContext(directoryFor(bot.id));
    return {
      bot: {id: bot.id, name: bot.name, purpose: bot.purpose, template: bot.template, modelBinding: bot.model_binding},
      ...home,
    };
  }

  function contextForSession(session: SessionLike) {
    return contextFor(session.bot_id ?? null);
  }

  /** 会话列表按 Bot 隔离；默认 Bot 的历史空值已在 ensureDefault 中回填。 */
  function listSessions(botId: string) {
    get(botId);
    if (!tableExists('assistant_sessions')) return [];
    return rows('SELECT id,project_id,title,status,bot_id,updated_at FROM assistant_sessions WHERE bot_id=? AND archived_at IS NULL AND deleted_at IS NULL ORDER BY updated_at DESC LIMIT 100', botId);
  }

  return {
    ensureDefault,
    defaultBotId: () => ensureDefault().id,
    get,
    list,
    create,
    update,
    remove,
    directoryFor,
    contextFor,
    contextForSession,
    listSessions,
    migrateLegacySessions,
  };
}
