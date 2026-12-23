import { execFile } from 'node:child_process';
import { readFileSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { isAbsolute, join } from 'node:path';
import { promisify } from 'node:util';
import { executableOnPath } from './executable.mjs';

const execFileAsync = promisify(execFile);

export const OFFICIAL_REPOSITORY = 'Makimasdog/ApiX-Control-Center';
export const OFFICIAL_RELEASES_URL = `https://github.com/${OFFICIAL_REPOSITORY}/releases`;
const OFFICIAL_RELEASES_PATH = `/${OFFICIAL_REPOSITORY}/releases`;
const OFFICIAL_DOWNLOAD_PREFIX = `https://github.com/${OFFICIAL_REPOSITORY}/releases/download/`;
const DEFAULT_API_BASE_URL = 'https://api.github.com';
const DEFAULT_TIMEOUT_MS = 10000;
// 固定官方仓库与只读 GET 端点：不接受页面传入的仓库或 URL，避免 gh 授权被引向第三方。
const GH_RELEASES_API_PATH = `repos/${OFFICIAL_REPOSITORY}/releases?per_page=20`;

const ROOT_DIR = fileURLToPath(new URL('../../', import.meta.url));
const SEMVER_PATTERN = /^v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;

export function isTrustedReleaseUrl(value) {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  if (!trimmed || /[\s\u0000-\u001f\u007f]/.test(trimmed)) return false;
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'https:') return false;
  if (parsed.hostname.toLowerCase() !== 'github.com') return false;
  if (parsed.port || parsed.username || parsed.password) return false;
  const pathname = parsed.pathname;
  if (pathname === OFFICIAL_RELEASES_PATH) return true;
  if (!pathname.startsWith(`${OFFICIAL_RELEASES_PATH}/`)) return false;
  if (pathname.includes('..') || pathname.includes('\\')) return false;
  return true;
}

function isTrustedDownloadUrl(value) {
  return isTrustedReleaseUrl(value) && value.trim().startsWith(OFFICIAL_DOWNLOAD_PREFIX);
}

export function parseSemver(value) {
  if (typeof value !== 'string') return null;
  const match = SEMVER_PATTERN.exec(value.trim());
  if (!match) return null;
  return {
    raw: value.trim().replace(/^v/, ''),
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease: match[4] ? match[4].split('.') : [],
  };
}

function comparePrereleaseId(a, b) {
  const aNum = /^\d+$/.test(a);
  const bNum = /^\d+$/.test(b);
  if (aNum && bNum) return Number(a) - Number(b);
  if (aNum) return -1;
  if (bNum) return 1;
  return a < b ? -1 : a > b ? 1 : 0;
}

export function compareSemver(a, b) {
  const left = typeof a === 'string' ? parseSemver(a) : a;
  const right = typeof b === 'string' ? parseSemver(b) : b;
  if (!left || !right) return 0;
  for (const field of ['major', 'minor', 'patch']) {
    if (left[field] !== right[field]) return left[field] - right[field];
  }
  if (left.prerelease.length === 0 && right.prerelease.length === 0) return 0;
  if (left.prerelease.length === 0) return 1;
  if (right.prerelease.length === 0) return -1;
  const length = Math.min(left.prerelease.length, right.prerelease.length);
  for (let i = 0; i < length; i++) {
    const diff = comparePrereleaseId(left.prerelease[i], right.prerelease[i]);
    if (diff !== 0) return diff;
  }
  return left.prerelease.length - right.prerelease.length;
}

function resolveMode(env = process.env) {
  if (env.APIX_APP_MODE === 'desktop') return 'desktop';
  if (env.APIX_APP_MODE === 'desktop-dev') return 'desktop-dev';
  return 'source';
}

function readPackageVersion(packageJsonPath = join(ROOT_DIR, 'package.json')) {
  try {
    const pkg = JSON.parse(readFileSync(packageJsonPath, 'utf8'));
    return typeof pkg.version === 'string' && pkg.version.trim() ? pkg.version.trim() : '0.0.0';
  } catch {
    return '0.0.0';
  }
}

export function readAppVersionInfo({ packageJsonPath, env = process.env } = {}) {
  const mode = resolveMode(env);
  return {
    currentVersion: readPackageVersion(packageJsonPath),
    mode,
    repository: OFFICIAL_REPOSITORY,
    releasesUrl: OFFICIAL_RELEASES_URL,
    autoCheck: false,
    silentDownload: false,
  };
}

function resolveApiBaseUrl(explicitBaseUrl, env = process.env) {
  if (explicitBaseUrl) return explicitBaseUrl;
  const testBase = env.APIX_UPDATE_CHECK_TEST_URL;
  if (!testBase) return DEFAULT_API_BASE_URL;
  try {
    const parsed = new URL(testBase);
    if (parsed.protocol === 'http:' && (parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost')) {
      return parsed.origin;
    }
  } catch {
    // Ignore malformed test override and keep the official endpoint.
  }
  return DEFAULT_API_BASE_URL;
}

function sourceNoticeForMode(mode) {
  if (mode === 'source') {
    return '当前为源码运行版本，请通过 Git 或前往官方 Release 页面手动下载安装包更新；本页面不会静默下载或执行安装。';
  }
  if (mode === 'desktop-dev') {
    return '当前为桌面开发模式，更新请通过 Git 同步源码后重新运行开发启动命令；本页面不会静默下载或执行安装。';
  }
  return null;
}

function selectWindowsInstaller(assets) {
  if (!Array.isArray(assets)) return { installer: null, untrustedAssetBlocked: false };
  let untrustedAssetBlocked = false;
  for (const asset of assets) {
    if (!asset || typeof asset.name !== 'string') continue;
    if (!/-x64\.exe$/i.test(asset.name)) continue;
    if (isTrustedDownloadUrl(asset.browser_download_url)) {
      return {
        installer: {
          name: asset.name,
          url: asset.browser_download_url.trim(),
          size: typeof asset.size === 'number' && asset.size >= 0 ? asset.size : null,
        },
        untrustedAssetBlocked,
      };
    }
    untrustedAssetBlocked = true;
  }
  return { installer: null, untrustedAssetBlocked };
}

function pickCandidate(releases, channel) {
  const candidates = [];
  for (const release of releases) {
    if (!release || release.draft === true) continue;
    const isPrerelease = release.prerelease === true;
    if (channel === 'stable' && isPrerelease) continue;
    if (channel === 'beta' && !isPrerelease) continue;
    const parsed = parseSemver(release.tag_name);
    if (!parsed) continue;
    if (channel === 'stable' && parsed.prerelease.length > 0) continue;
    if (channel === 'beta' && parsed.prerelease.length === 0) continue;
    candidates.push({ release, parsed });
  }
  candidates.sort((a, b) => compareSemver(b.parsed, a.parsed));
  return candidates[0] ?? null;
}

function baseResult({ channel, currentVersion, mode, authMode }) {
  return {
    channel,
    currentVersion,
    mode,
    authMode,
    repository: OFFICIAL_REPOSITORY,
    releasesPageUrl: OFFICIAL_RELEASES_URL,
    checkedAt: new Date().toISOString(),
    sourceNotice: sourceNoticeForMode(mode),
    silentDownload: false,
  };
}

function failureResult(base, { status, error, httpStatus = null, reasonCode = null, detail = '' }) {
  return {
    ...base,
    status,
    latestVersion: null,
    releaseUrl: null,
    windowsInstaller: null,
    httpStatus,
    reasonCode,
    error,
    ...(detail ? { detail } : {}),
  };
}

function classifyHttpFailure(base, status, { rateLimited = false } = {}) {
  if (status === 401) {
    return failureResult(base, {
      status: 'access_denied',
      httpStatus: status,
      reasonCode: base.authMode === 'gh' ? 'gh_unauthorized' : 'unauthorized',
      error: base.authMode === 'gh'
        ? 'gh 登录凭证无效或已过期（HTTP 401），请在本机执行 gh auth login 重新登录后再试；本次结果不代表“已是最新”。'
        : '官方 Release 接口要求身份验证（HTTP 401），匿名身份无权读取版本信息，本次结果不代表“已是最新”。',
    });
  }
  if ((status === 403 && rateLimited) || status === 429) {
    return failureResult(base, {
      status: 'network_error',
      httpStatus: status,
      reasonCode: 'rate_limited',
      error: `GitHub Release 接口触发请求速率限制（HTTP ${status}），请稍后重试，或勾选使用本机 gh 授权后再检查。`,
    });
  }
  if (status === 403) {
    return failureResult(base, {
      status: 'access_denied',
      httpStatus: status,
      reasonCode: base.authMode === 'gh' ? 'gh_forbidden' : 'forbidden',
      error: base.authMode === 'gh'
        ? '当前 gh 登录身份无权读取官方 Release（HTTP 403），请确认该账号已被授予仓库访问权限；本次结果不代表“已是最新”。'
        : '官方 Release 接口拒绝匿名访问（HTTP 403），当前身份无权限查看版本；本次结果不代表“已是最新”。',
    });
  }
  if (status === 404) {
    return failureResult(base, {
      status: 'access_denied',
      httpStatus: 404,
      reasonCode: base.authMode === 'gh' ? 'gh_repo_not_visible' : 'anonymous_repo_not_visible',
      error: base.authMode === 'gh'
        ? '当前 gh 登录身份仍无法查看官方仓库 Release（HTTP 404）：该 GitHub 账号可能未被加入仓库协作者或缺少读取权限。404 不代表“已是最新”。'
        : '官方仓库对匿名访问返回 HTTP 404：官方仓库为私有仓库时匿名接口不可见（也不排除地址变更）。404 不代表“已是最新”，也不是普通网络故障。',
    });
  }
  return failureResult(base, {
    status: 'network_error',
    httpStatus: status,
    error: `官方 Release 接口返回 HTTP ${status}，请稍后重试或直接打开官方页面查看。`,
  });
}

function resolveGhBin(env, ghCommand) {
  const explicit = ghCommand ?? env.APIX_GH_COMMAND;
  if (explicit !== undefined) {
    if (typeof explicit !== 'string' || !explicit.trim()) return null;
    const candidate = explicit.trim();
    return isAbsolute(candidate) ? candidate : null;
  }
  return executableOnPath('gh', env);
}

function ghChildEnv(env) {
  const clean = {};
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) continue;
    if (/^(APIX_|OPENAI_|ANTHROPIC_|GEMINI_|GOOGLE_API|AZURE_OPENAI|COHERE_|DEEPSEEK_|OPENROUTER_|MISTRAL_)/i.test(key)) continue;
    clean[key] = value;
  }
  clean.GH_HOST = 'github.com';
  clean.GH_PROMPT_DISABLED = '1';
  clean.GH_PAGER = 'cat';
  clean.PAGER = 'cat';
  clean.NO_COLOR = '1';
  clean.GIT_TERMINAL_PROMPT = '0';
  return clean;
}

function sanitizeGhDetail(value) {
  return String(value ?? '')
    .replace(/\b(gh[pousr]_[A-Za-z0-9_]{10,}|github_pat_[A-Za-z0-9_]{10,})\b/g, '[已隐藏凭证]')
    .replace(/(Bearer\s+)[A-Za-z0-9._~+/-]+=*/gi, '$1[已隐藏]')
    .replace(/([a-zA-Z][a-zA-Z0-9+.-]*:\/\/)([^/@\s]+)@/g, '$1***@')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 200);
}

async function fetchReleaseListViaGh(base, { env, ghCommand, timeoutMs }) {
  const bin = resolveGhBin(env, ghCommand);
  let binExists = false;
  if (bin) {
    try {
      binExists = statSync(bin).isFile();
    } catch {
      binExists = false;
    }
  }
  if (!bin || !binExists) {
    return {
      ok: false,
      result: failureResult(base, {
        status: 'gh_unavailable',
        reasonCode: 'gh_not_installed',
        error: '未检测到本机 gh CLI（或 APIX_GH_COMMAND 配置的不是绝对路径）。请先安装 GitHub CLI 并执行 gh auth login，或取消勾选改用手动获取路径。',
      }),
    };
  }
  const args = ['api', '--hostname', 'github.com', '--method', 'GET', GH_RELEASES_API_PATH];
  const isNodeScript = /\.(?:mjs|cjs|js)$/i.test(bin);
  const file = isNodeScript ? process.execPath : bin;
  const execArgs = isNodeScript ? [bin, ...args] : args;
  try {
    const { stdout } = await execFileAsync(file, execArgs, {
      cwd: ROOT_DIR,
      env: ghChildEnv(env),
      timeout: timeoutMs,
      maxBuffer: 4 * 1024 * 1024,
      windowsHide: true,
      shell: false,
      encoding: 'utf8',
    });
    let payload;
    try {
      payload = JSON.parse(stdout);
    } catch {
      return {
        ok: false,
        result: failureResult(base, { status: 'network_error', error: 'gh 返回了无法解析的 Release 数据，请直接打开官方页面查看。' }),
      };
    }
    if (!Array.isArray(payload)) {
      return {
        ok: false,
        result: failureResult(base, { status: 'network_error', error: 'gh 返回的 Release 数据格式异常，请直接打开官方页面查看。' }),
      };
    }
    return { ok: true, payload };
  } catch (error) {
    const rawStderr = String(error?.stderr ?? '');
    const rawStdout = String(error?.stdout ?? '');
    const combined = `${rawStderr}\n${rawStdout}`;
    if (error?.code === 'ENOENT') {
      return {
        ok: false,
        result: failureResult(base, {
          status: 'gh_unavailable',
          reasonCode: 'gh_not_installed',
          error: '本机 gh CLI 无法启动（文件不存在或不可执行），请重新安装 GitHub CLI 或取消勾选改用手动获取路径。',
        }),
      };
    }
    const timedOut = error?.killed || error?.signal === 'SIGTERM' || error?.code === 'ETIMEDOUT';
    if (timedOut) {
      return {
        ok: false,
        result: failureResult(base, { status: 'network_error', reasonCode: 'timeout', error: 'gh 查询官方 Release 超时，请检查网络连接后重试或改用手动获取路径。' }),
      };
    }
    const httpMatch = /HTTP\s+(\d{3})/i.exec(combined);
    if (httpMatch) {
      const status = Number(httpMatch[1]);
      const result = classifyHttpFailure(base, status, { rateLimited: status === 403 && /rate limit/i.test(combined) });
      return { ok: false, result: { ...result, detail: sanitizeGhDetail(rawStderr || rawStdout) } };
    }
    if (/auth login|not logged in|authentication|logged into any|bad credentials/i.test(combined)) {
      return {
        ok: false,
        result: failureResult(base, {
          status: 'access_denied',
          reasonCode: 'gh_not_logged_in',
          error: '本机 gh 尚未登录或登录已失效，请先在终端执行 gh auth login（并确保该账号拥有官方仓库访问权限）。本次结果不代表“已是最新”。',
        }),
      };
    }
    return {
      ok: false,
      result: failureResult(base, {
        status: 'network_error',
        error: 'gh 查询官方 Release 失败，请检查网络连接后重试，或取消勾选改用手动获取路径。',
        detail: sanitizeGhDetail(rawStderr || rawStdout || error?.message),
      }),
    };
  }
}

async function fetchReleaseListAnonymous(base, { env, fetchImpl, apiBaseUrl, timeoutMs }) {
  const endpoint = `${resolveApiBaseUrl(apiBaseUrl, env).replace(/\/+$/, '')}/repos/${OFFICIAL_REPOSITORY}/releases?per_page=20`;
  let response;
  try {
    response = await fetchImpl(endpoint, {
      method: 'GET',
      headers: {
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
        'User-Agent': `ApiX-Control-Center/${base.currentVersion}`,
      },
      redirect: 'manual',
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    const timedOut = error?.name === 'TimeoutError' || error?.name === 'AbortError';
    return {
      ok: false,
      result: failureResult(base, {
        status: 'network_error',
        reasonCode: timedOut ? 'timeout' : 'network_unreachable',
        error: timedOut ? '检查更新超时，请确认网络后重试或直接打开官方 Release 页面。' : '无法连接到官方 Release 接口，请检查网络或代理设置后重试。',
      }),
    };
  }

  if (response.status >= 300 && response.status < 400) {
    return {
      ok: false,
      result: failureResult(base, { status: 'network_error', reasonCode: 'redirect_blocked', error: '官方 Release 接口返回异常重定向，已拒绝自动跳转；请直接打开下方官方页面查看。' }),
    };
  }
  if (!response.ok) {
    const rateLimited = response.status === 429 || (response.status === 403 && response.headers?.get?.('x-ratelimit-remaining') === '0');
    return { ok: false, result: classifyHttpFailure(base, response.status, { rateLimited }) };
  }

  let payload;
  try {
    payload = await response.json();
  } catch {
    return {
      ok: false,
      result: failureResult(base, { status: 'network_error', error: '官方 Release 接口返回了无法解析的数据，请直接打开下方官方页面查看。' }),
    };
  }
  if (!Array.isArray(payload)) {
    return {
      ok: false,
      result: failureResult(base, { status: 'network_error', error: '官方 Release 接口数据格式异常，请直接打开下方官方页面查看。' }),
    };
  }
  return { ok: true, payload };
}

function selectChannelResult(base, payload) {
  const { channel, currentVersion } = base;
  const candidate = pickCandidate(payload, channel);
  if (!candidate) {
    const otherChannel = channel === 'beta' ? 'stable' : 'beta';
    const other = pickCandidate(payload, otherChannel);
    return {
      ...base,
      status: channel === 'beta' ? 'no_beta' : 'no_release',
      latestVersion: null,
      releaseUrl: null,
      windowsInstaller: null,
      untrustedLinkBlocked: false,
      suggestedChannel: other ? otherChannel : null,
      suggestedVersion: other ? other.parsed.raw : null,
    };
  }

  const { release, parsed } = candidate;
  const trustedReleaseUrl = isTrustedReleaseUrl(release.html_url) ? release.html_url.trim() : null;
  const { installer, untrustedAssetBlocked } = selectWindowsInstaller(release.assets);
  const untrustedLinkBlocked = !trustedReleaseUrl || untrustedAssetBlocked;
  const comparison = compareSemver(parsed, currentVersion);

  return {
    ...base,
    status: comparison > 0 ? 'update_available' : 'up_to_date',
    // Beta 高于当前通道正式版时保持 up_to_date 并显式标记 aheadOfChannel，永不提示降级。
    aheadOfChannel: comparison < 0,
    latestVersion: parsed.raw,
    tagName: release.tag_name,
    publishedAt: typeof release.published_at === 'string' ? release.published_at : null,
    releaseUrl: trustedReleaseUrl,
    windowsInstaller: installer,
    untrustedLinkBlocked,
  };
}

export async function checkForAppUpdates({
  channel = 'stable',
  authMode = 'anonymous',
  currentVersion,
  mode,
  env = process.env,
  fetchImpl = globalThis.fetch,
  apiBaseUrl,
  ghCommand,
  timeoutMs = DEFAULT_TIMEOUT_MS,
} = {}) {
  const normalizedChannel = channel === 'beta' ? 'beta' : 'stable';
  const normalizedAuth = authMode === 'gh' ? 'gh' : 'anonymous';
  const info = readAppVersionInfo({ env });
  const version = currentVersion ?? info.currentVersion;
  const runMode = mode ?? info.mode;
  const base = baseResult({ channel: normalizedChannel, currentVersion: version, mode: runMode, authMode: normalizedAuth });

  // 只有在用户显式选择 gh 授权时才调用本机 gh；默认匿名查询绝不读取或外发登录凭证。
  const fetched = normalizedAuth === 'gh'
    ? await fetchReleaseListViaGh(base, { env, ghCommand, timeoutMs })
    : await fetchReleaseListAnonymous(base, { env, fetchImpl, apiBaseUrl, timeoutMs });
  if (!fetched.ok) return fetched.result;
  return selectChannelResult(base, fetched.payload);
}
