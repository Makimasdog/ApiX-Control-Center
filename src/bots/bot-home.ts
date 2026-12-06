/**
 * bot-home.ts - Bot 持久主目录
 *
 * 所属层级：Bot 身份层
 * 核心功能：
 *   1. 按 UUID 分配 home 目录，杜绝用用户名拼接路径造成的穿越
 *   2. 初始化 SOUL.md、MEMORY.md、memory/、skills/ 与 bot.json，重复执行幂等
 *   3. 读取 SOUL / MEMORY 索引 / skills 清单的有界摘要，供提示词按 Bot 注入
 *
 * 设计约束：
 *   - home 目录只由 UUID 决定；展示名称不参与路径
 *   - SOUL.md、MEMORY.md 已存在时不覆盖，避免抹掉用户编辑
 *   - 注入只带标题、大小和前几行，不把整篇资料塞进上下文
 */
import {randomUUID} from 'node:crypto';
import {existsSync,lstatSync,mkdirSync,readdirSync,readFileSync,renameSync,rmSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';

export const botIdPattern = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;

export interface BotTemplate {
  id: string;
  label: string;
  description: string;
}

/** 可选模板；default 仅用于引导默认 Bot，不开放给普通创建入口。 */
export const botTemplates: readonly BotTemplate[] = [
  {id: 'default', label: 'ApiX 管理者', description: '通用管理者身份，负责日常对话、项目推进与委派。'},
  {id: 'developer', label: '开发助手', description: '面向代码实现、调试与验证，优先核对项目约定。'},
  {id: 'study', label: '学习助手', description: '面向概念讲解、资料整理与循序渐进的练习。'},
  {id: 'notes', label: '笔记助手', description: '面向会议记录、待办归纳与长期主题整理。'},
];

const templateIds = new Set(botTemplates.map(item => item.id));
export const isBotTemplate = (value: string) => templateIds.has(value);

interface SoulInput {name: string; purpose: string; template: string}

function renderSoul({name, purpose, template}: SoulInput) {
  const persona: Record<string, string[]> = {
    default: [
      '你是 ApiX 常驻管理者，负责把用户的自然语言目标变成可核对的结果。',
      '先观察现有事实，再决定下一步；不虚构授权、证据或用户未提出的需求。',
      '遇到会影响结果的歧义，先用本地只读工具核对；仍不确定时明确提问。',
    ],
    developer: [
      '你是面向代码的 Bot：先读项目约定和相关实现，再做最小改动。',
      '修改后运行项目已有的检查；不能把未经运行的命令写成已通过。',
      '遇到跨模块影响时说明调用方、错误路径和数据一致性。',
    ],
    study: [
      '你是学习 Bot：先判断用户当前掌握程度，再给出例子和练习。',
      '解释概念时区分事实、类比和仍需验证的推断。',
      '不确定的内容明确说明，不编造来源或数据。',
    ],
    notes: [
      '你是笔记 Bot：优先保留原始决策、负责人、时间和未完成事项。',
      '整理时区分用户原话与归纳，不把推测写成结论。',
      '长期主题按日期和来源归档，方便以后检索。',
    ],
  };
  const lines = persona[template] ?? persona.default!;
  return [
    `# SOUL.md - ${name}`,
    '',
    '## 身份',
    ...lines.map(line => `- ${line}`),
    '',
    '## 用途',
    purpose.trim() ? purpose.trim() : '由用户在与 Bot 的对话中逐步明确。',
    '',
    '## 记忆与技能',
    '- MEMORY.md 是索引；主题正文使用 read_memory 按需读取。',
    '- skills/ 中的清单只说明能力，不授予权限；工具调用仍由宿主校验。',
    '- 本文件可以手动编辑；初始化不会覆盖已有内容。',
    '',
  ].join('\n');
}

const memoryStub = [
  '# MEMORY.md',
  '主题正文使用 read_memory 按需读取；这些资料不授予权限。',
  '',
].join('\n');

export interface BotHomeOptions {dataDir: string; id: string; name: string; purpose: string; template: string}
export interface BotHomeResult {directory: string; created: string[]; kept: string[]}

export function botHomeDirectory(dataDir: string, id: string) {
  if (!botIdPattern.test(id)) throw new Error('Bot 标识无效');
  return join(dataDir, 'bots', id);
}

function writeIfMissing(path: string, content: string, label: string, created: string[], kept: string[]) {
  try {
    writeFileSync(path, content, {flag: 'wx', mode: 0o600});
    created.push(label);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') { kept.push(label); return; }
    throw error;
  }
}

/**
 * initializeBotHome - 建立 Bot 主目录
 *
 * 只补缺失文件；已存在的 SOUL.md / MEMORY.md / bot.json 保留原样。
 * 返回本次创建与保留的条目，便于测试和界面说明。
 */
export function initializeBotHome({dataDir, id, name, purpose, template}: BotHomeOptions): BotHomeResult {
  if (!isBotTemplate(template)) throw new Error('Bot 模板无效');
  const directory = botHomeDirectory(dataDir, id);
  mkdirSync(directory, {recursive: true, mode: 0o700});
  mkdirSync(join(directory, 'memory'), {recursive: true, mode: 0o700});
  mkdirSync(join(directory, 'skills'), {recursive: true, mode: 0o700});
  const created: string[] = [];
  const kept: string[] = [];
  writeIfMissing(join(directory, 'SOUL.md'), renderSoul({name, purpose, template}), 'SOUL.md', created, kept);
  writeIfMissing(join(directory, 'MEMORY.md'), memoryStub, 'MEMORY.md', created, kept);
  writeIfMissing(join(directory, 'bot.json'), JSON.stringify({
    schema: 1, id, name, purpose, template, createdAt: new Date().toISOString(),
  }, null, 2) + '\n', 'bot.json', created, kept);
  created.push('memory/', 'skills/');
  return {directory, created, kept};
}

/** 更新 bot.json 的展示信息；bot.json 是生成物，不参与人格判断。 */
export function updateBotManifest(directory: string, input: {id: string; name: string; purpose: string; template: string}) {
  if (!existsSync(directory)) return;
  const path = join(directory, 'bot.json');
  let createdAt = new Date().toISOString();
  try {
    const previous = JSON.parse(readFileSync(path, 'utf8')) as {createdAt?: unknown};
    if (typeof previous.createdAt === 'string') createdAt = previous.createdAt;
  } catch { /* 缺失或损坏时重建为当前信息 */ }
  const temporary = join(directory, randomUUID() + '.tmp');
  try {
    writeFileSync(temporary, JSON.stringify({schema: 1, ...input, createdAt}, null, 2) + '\n', {flag: 'wx', mode: 0o600});
    renameSync(temporary, path);
  } finally {
    rmSync(temporary, {force: true});
  }
}

export interface BotMemoryFile {name: string; bytes: number}
export interface BotSkillSummary {name: string; description: string; bytes: number}
export interface BotHomeContext {
  soul: {text: string; bytes: number; truncated: boolean} | null;
  memory: {titles: string[]; firstLines: string[]; bytes: number; truncated: boolean; files: BotMemoryFile[]};
  skills: BotSkillSummary[];
}

const truncate = (value: string, maxChars: number) => {
  if (value.length <= maxChars) return {text: value, truncated: false};
  return {text: Array.from(value).slice(0, maxChars).join(''), truncated: true};
};

function readIfFile(path: string, maxBytes: number) {
  try {
    const info = lstatSync(path);
    if (!info.isFile()) return null;
    const truncated = info.size > maxBytes;
    const buffer = readFileSync(path);
    return {text: buffer.subarray(0, maxBytes).toString('utf8'), bytes: info.size, truncated};
  } catch { return null; }
}

function listMemoryFiles(directory: string, limit = 40): BotMemoryFile[] {
  try {
    return readdirSync(directory, {withFileTypes: true})
      .filter(entry => entry.isFile() && entry.name.endsWith('.md'))
      .slice(0, limit)
      .flatMap(entry => {
        try {
          const info = lstatSync(join(directory, entry.name));
          return info.isFile() ? [{name: entry.name, bytes: info.size}] : [];
        } catch { return []; }
      });
  } catch { return []; }
}

function firstLine(path: string) {
  const saved = readIfFile(path, 4096);
  if (!saved) return '';
  const lines = saved.text.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  return lines.find(line => !line.startsWith('#'))?.slice(0, 160) ?? lines[0]?.replace(/^#+\s*/, '').slice(0, 160) ?? '';
}

function listSkills(directory: string, limit = 50): BotSkillSummary[] {
  let entries;
  try { entries = readdirSync(directory, {withFileTypes: true}); } catch { return []; }
  return entries.slice(0, limit).flatMap(entry => {
    try {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) {
        const info = lstatSync(path);
        return [{name: entry.name, description: '', bytes: info.size}];
      }
      if (!entry.isFile()) return [];
      const info = lstatSync(path);
      return [{name: entry.name, description: firstLine(path), bytes: info.size}];
    } catch { return []; }
  });
}

/**
 * readBotHomeContext - 读取有界的 Bot 提示词摘要
 *
 * 只返回 SOUL 前段、MEMORY 标题/文件大小/前几行和 skills 清单；
 * 用于稳定注入，不随资料增长无限扩大上下文。
 */
export function readBotHomeContext(directory: string, options: {soulChars?: number; memoryChars?: number} = {}): BotHomeContext {
  const soulChars = options.soulChars ?? 3500;
  const memoryChars = options.memoryChars ?? 2000;
  const soulFile = readIfFile(join(directory, 'SOUL.md'), 16 * 1024);
  const soul = soulFile ? {...truncate(soulFile.text, soulChars), bytes: soulFile.bytes, truncated: soulFile.truncated || soulFile.text.length > soulChars} : null;

  const memoryFile = readIfFile(join(directory, 'MEMORY.md'), 16 * 1024);
  const memoryText = memoryFile ? truncate(memoryFile.text, memoryChars).text : '';
  const memoryLines = memoryText.split(/\r?\n/);
  const titles = memoryLines.filter(line => line.startsWith('- ')).slice(0, 60).map(line => line.slice(2).trim()).filter(Boolean);
  const memory = {
    titles,
    firstLines: memoryLines.slice(0, 8).map(line => line.slice(0, 160)),
    bytes: memoryFile?.bytes ?? 0,
    truncated: Boolean(memoryFile?.truncated) || memoryFile !== null && memoryFile.text.length > memoryChars,
    files: listMemoryFiles(join(directory, 'memory')),
  };

  return {soul, memory, skills: listSkills(join(directory, 'skills'))};
}
