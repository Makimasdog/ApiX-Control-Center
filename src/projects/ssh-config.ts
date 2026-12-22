/**
 * OpenSSH 本地配置与 known_hosts 解析器（纯只读、零网络探测）
 *
 * 安全约束：
 *   - 仅读取本机 OpenSSH config 与 known_hosts 文件的元数据（别名、主机、用户、端口、密钥路径、指纹）。
 *   - 绝不读取私钥内容，绝不存储密码，绝不发起任何网络连接或主机探测。
 *   - Include 指令限制在 config 所在目录内或显式绝对路径，并防范循环包含。
 */
import {createHash} from 'node:crypto';
import {existsSync, readFileSync, realpathSync, statSync} from 'node:fs';
import {homedir} from 'node:os';
import {dirname, isAbsolute, join, resolve} from 'node:path';

export interface SshHostEntry {
  alias: string;
  hostName: string;
  user?: string;
  port: number;
  identityFile?: string;
  proxyJump?: string;
  forwardAgent: boolean;
  sourceFile: string;
}

export interface KnownHostRecord {
  hosts: string[];
  keyType: string;
  fingerprint: string;
  hashed: boolean;
}

export interface HostIdentityCheck {
  status: 'trusted' | 'unknown' | 'mismatch';
  keyType?: string;
  fingerprint?: string;
  source: string;
  detail: string;
}

export interface SshHostWithIdentity extends SshHostEntry {
  identity: HostIdentityCheck;
}

const MAX_CONFIG_BYTES = 256 * 1024;
const MAX_INCLUDE_DEPTH = 4;
const MAX_HOSTS = 200;

export function defaultSshConfigPath(): string {
  return process.env.APIX_SSH_CONFIG_PATH?.trim() || join(homedir(), '.ssh', 'config');
}

export function defaultKnownHostsPath(): string {
  return process.env.APIX_SSH_KNOWN_HOSTS_PATH?.trim() || join(homedir(), '.ssh', 'known_hosts');
}

function unquote(value: string): string {
  const trimmed = value.trim();
  if (trimmed.length >= 2 && ((trimmed.startsWith('"') && trimmed.endsWith('"')) || (trimmed.startsWith("'") && trimmed.endsWith("'")))) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

function splitDirective(rawLine: string): {key: string; value: string} | null {
  const line = rawLine.trim();
  if (!line || line.startsWith('#')) return null;
  const match = /^([A-Za-z][A-Za-z0-9]*)(?:\s*=\s*|\s+)(.+)$/.exec(line);
  if (!match) return null;
  return {key: match[1]!.toLowerCase(), value: match[2]!.trim()};
}

function parseHostPatterns(value: string): string[] {
  return value.split(/\s+/).map(unquote).filter(Boolean);
}

function isConcreteAlias(pattern: string): boolean {
  if (!pattern || pattern.startsWith('!')) return false;
  if (/[*?]/.test(pattern)) return false;
  if (!/^[A-Za-z0-9._-]+$/.test(pattern)) return false;
  return true;
}

function safeReadText(filePath: string): string | null {
  try {
    if (!existsSync(filePath)) return null;
    const st = statSync(filePath);
    if (!st.isFile() || st.size > MAX_CONFIG_BYTES) return null;
    return readFileSync(filePath, 'utf8');
  } catch {
    return null;
  }
}

interface MutableHost {
  aliases: string[];
  hostName?: string;
  user?: string;
  port?: number;
  identityFile?: string;
  proxyJump?: string;
  forwardAgent: boolean;
  sourceFile: string;
}

function resolveIncludePaths(includeValue: string, baseDir: string): string[] {
  const raw = unquote(includeValue);
  if (!raw || /[*?[\]]/.test(raw) || raw.includes('\0')) return [];
  const candidate = raw.startsWith('~/')
    ? join(homedir(), raw.slice(2))
    : isAbsolute(raw) ? raw : resolve(baseDir, raw);
  return existsSync(candidate) ? [candidate] : [];
}

function collectConfigBlocks(
  filePath: string,
  visited: Set<string>,
  depth: number,
  blocks: MutableHost[],
): void {
  if (depth > MAX_INCLUDE_DEPTH || blocks.length >= MAX_HOSTS) return;
  let realPath: string;
  try {
    realPath = realpathSync.native(filePath);
  } catch {
    return;
  }
  if (visited.has(realPath)) return;
  visited.add(realPath);

  const text = safeReadText(realPath);
  if (!text) return;

  const baseDir = dirname(realPath);
  let current: MutableHost | null = null;
  let inMatch = false;

  for (const rawLine of text.split(/\r?\n/)) {
    const directive = splitDirective(rawLine);
    if (!directive) continue;
    const {key, value} = directive;

    if (key === 'include') {
      for (const inc of resolveIncludePaths(value, baseDir)) {
        collectConfigBlocks(inc, visited, depth + 1, blocks);
      }
      continue;
    }

    if (key === 'match') {
      current = null;
      inMatch = true;
      continue;
    }

    if (key === 'host') {
      inMatch = false;
      const aliases = parseHostPatterns(value).filter(isConcreteAlias);
      if (aliases.length === 0) {
        current = null;
        continue;
      }
      current = {aliases, forwardAgent: false, sourceFile: realPath};
      blocks.push(current);
      if (blocks.length >= MAX_HOSTS) return;
      continue;
    }

    if (inMatch || !current) continue;

    if (key === 'hostname') {
      current.hostName = unquote(value);
    } else if (key === 'user') {
      current.user = unquote(value);
    } else if (key === 'port') {
      const parsed = Number.parseInt(unquote(value), 10);
      if (Number.isInteger(parsed) && parsed >= 1 && parsed <= 65535) {
        current.port = parsed;
      }
    } else if (key === 'identityfile' && !current.identityFile) {
      // 仅记录路径字符串，绝不读取私钥文件内容
      current.identityFile = unquote(value);
    } else if (key === 'proxyjump') {
      current.proxyJump = unquote(value);
    } else if (key === 'forwardagent') {
      current.forwardAgent = unquote(value).toLowerCase() === 'yes';
    }
  }
}

export function parseOpenSshConfig(configPath = defaultSshConfigPath()): {configPath: string; exists: boolean; hosts: SshHostEntry[]} {
  const exists = existsSync(configPath);
  if (!exists) return {configPath, exists: false, hosts: []};
  const blocks: MutableHost[] = [];
  collectConfigBlocks(configPath, new Set(), 0, blocks);
  const seen = new Set<string>();
  const hosts: SshHostEntry[] = [];
  for (const block of blocks) {
    for (const alias of block.aliases) {
      const key = alias.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      hosts.push({
        alias,
        hostName: block.hostName || alias,
        ...(block.user ? {user: block.user} : {}),
        port: block.port ?? 22,
        ...(block.identityFile ? {identityFile: block.identityFile} : {}),
        ...(block.proxyJump ? {proxyJump: block.proxyJump} : {}),
        forwardAgent: block.forwardAgent,
        sourceFile: block.sourceFile,
      });
      if (hosts.length >= MAX_HOSTS) break;
    }
  }
  hosts.sort((a, b) => a.alias.localeCompare(b.alias));
  return {configPath, exists: true, hosts};
}

export function computeKeyFingerprint(base64Key: string): string {
  const buf = Buffer.from(base64Key, 'base64');
  const digest = createHash('sha256').update(buf).digest('base64').replace(/=+$/, '');
  return `SHA256:${digest}`;
}

export function parseKnownHosts(knownHostsPath = defaultKnownHostsPath()): {path: string; exists: boolean; records: KnownHostRecord[]} {
  const text = safeReadText(knownHostsPath);
  if (text === null) return {path: knownHostsPath, exists: existsSync(knownHostsPath), records: []};
  const records: KnownHostRecord[] = [];
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#') || line.startsWith('@revoked')) continue;
    const parts = line.split(/\s+/);
    const offset = parts[0]?.startsWith('@') ? 1 : 0;
    const hostsField = parts[offset];
    const keyType = parts[offset + 1];
    const keyData = parts[offset + 2];
    if (!hostsField || !keyType || !keyData) continue;
    const hashed = hostsField.startsWith('|1|');
    const hosts = hostsField.split(',').map(h => h.trim().toLowerCase()).filter(Boolean);
    let fingerprint = '';
    try {
      fingerprint = computeKeyFingerprint(keyData);
    } catch {
      continue;
    }
    records.push({hosts, keyType, fingerprint, hashed});
  }
  return {path: knownHostsPath, exists: true, records};
}

export function knownHostTargets(hostName: string, port: number): string[] {
  const lower = hostName.trim().toLowerCase();
  const targets = [lower];
  if (port !== 22) targets.unshift(`[${lower}]:${port}`);
  return targets;
}

export function verifyHostAgainstKnownHosts(
  host: Pick<SshHostEntry, 'alias' | 'hostName' | 'port'>,
  knownHostsPath = defaultKnownHostsPath(),
  expectedFingerprint?: string,
): HostIdentityCheck {
  const {path, exists, records} = parseKnownHosts(knownHostsPath);
  if (!exists) {
    return {
      status: 'unknown',
      source: path,
      detail: '未找到 known_hosts 文件，无法本地校验主机身份指纹。',
    };
  }
  const candidates = new Set([
    ...knownHostTargets(host.hostName, host.port),
    ...knownHostTargets(host.alias, host.port),
  ]);
  const matched = records.filter(r => !r.hashed && r.hosts.some(h => candidates.has(h)));
  if (matched.length === 0) {
    const hasHashed = records.some(r => r.hashed);
    return {
      status: 'unknown',
      source: path,
      detail: hasHashed
        ? 'known_hosts 中存在哈希条目，未找到明文匹配；请确认主机指纹后再连接。'
        : 'known_hosts 中尚无该主机记录；首次连接前请先通过可信渠道确认指纹。',
    };
  }
  const first = matched[0]!;
  if (expectedFingerprint && expectedFingerprint.trim()) {
    const expected = expectedFingerprint.trim();
    const ok = matched.some(m => m.fingerprint === expected);
    if (!ok) {
      return {
        status: 'mismatch',
        keyType: first.keyType,
        fingerprint: first.fingerprint,
        source: path,
        detail: `主机指纹不匹配：expected=${expected}，actual=${first.fingerprint}。已拒绝连接。`,
      };
    }
  }
  return {
    status: 'trusted',
    keyType: first.keyType,
    fingerprint: first.fingerprint,
    source: path,
    detail: `已在 known_hosts 中匹配（${first.keyType}）。`,
  };
}

export function listConfiguredSshHosts(
  configPath = defaultSshConfigPath(),
  knownHostsPath = defaultKnownHostsPath(),
): {configPath: string; knownHostsPath: string; configExists: boolean; hosts: SshHostWithIdentity[]} {
  const parsed = parseOpenSshConfig(configPath);
  const hosts: SshHostWithIdentity[] = parsed.hosts.map(entry => ({
    ...entry,
    identity: verifyHostAgainstKnownHosts(entry, knownHostsPath),
  }));
  return {configPath: parsed.configPath, knownHostsPath, configExists: parsed.exists, hosts};
}
