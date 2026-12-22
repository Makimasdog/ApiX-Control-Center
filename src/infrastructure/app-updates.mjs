import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';

export const OFFICIAL_REPOSITORY = 'Makimasdog/ApiX-Control-Center';
export const OFFICIAL_RELEASES_URL = `https://github.com/${OFFICIAL_REPOSITORY}/releases`;
const OFFICIAL_RELEASES_PATH = `/${OFFICIAL_REPOSITORY}/releases`;
const OFFICIAL_DOWNLOAD_PREFIX = `https://github.com/${OFFICIAL_REPOSITORY}/releases/download/`;
const DEFAULT_API_BASE_URL = 'https://api.github.com';
const DEFAULT_TIMEOUT_MS = 10000;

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

function baseResult({ channel, currentVersion, mode }) {
  return {
    channel,
    currentVersion,
    mode,
    releasesPageUrl: OFFICIAL_RELEASES_URL,
    checkedAt: new Date().toISOString(),
    sourceNotice: sourceNoticeForMode(mode),
    silentDownload: false,
  };
}

export async function checkForAppUpdates({
  channel = 'stable',
  currentVersion,
  mode,
  env = process.env,
  fetchImpl = globalThis.fetch,
  apiBaseUrl,
  timeoutMs = DEFAULT_TIMEOUT_MS,
} = {}) {
  const normalizedChannel = channel === 'beta' ? 'beta' : 'stable';
  const info = readAppVersionInfo({ env });
  const version = currentVersion ?? info.currentVersion;
  const runMode = mode ?? info.mode;
  const base = baseResult({ channel: normalizedChannel, currentVersion: version, mode: runMode });
  const endpoint = `${resolveApiBaseUrl(apiBaseUrl, env).replace(/\/+$/, '')}/repos/${OFFICIAL_REPOSITORY}/releases?per_page=20`;

  let response;
  try {
    response = await fetchImpl(endpoint, {
      method: 'GET',
      headers: {
        Accept: 'application/vnd.github+json',
        'User-Agent': `ApiX-Control-Center/${version}`,
      },
      redirect: 'manual',
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    const timedOut = error?.name === 'TimeoutError' || error?.name === 'AbortError';
    return {
      ...base,
      status: 'network_error',
      error: timedOut ? '检查更新超时，请确认网络后重试或直接打开官方 Release 页面。' : '无法连接到官方 Release 接口，请检查网络或代理设置后重试。',
    };
  }

  if (response.status >= 300 && response.status < 400) {
    return {
      ...base,
      status: 'network_error',
      error: '官方 Release 接口返回异常重定向，已拒绝自动跳转；请直接打开下方官方页面查看。',
    };
  }
  if (!response.ok) {
    return {
      ...base,
      status: 'network_error',
      httpStatus: response.status,
      error: `官方 Release 接口返回 HTTP ${response.status}，请稍后重试或直接打开官方页面查看。`,
    };
  }

  let payload;
  try {
    payload = await response.json();
  } catch {
    return {
      ...base,
      status: 'network_error',
      error: '官方 Release 接口返回了无法解析的数据，请直接打开下方官方页面查看。',
    };
  }
  if (!Array.isArray(payload)) {
    return {
      ...base,
      status: 'network_error',
      error: '官方 Release 接口数据格式异常，请直接打开下方官方页面查看。',
    };
  }

  const candidate = pickCandidate(payload, normalizedChannel);
  if (!candidate) {
    return {
      ...base,
      status: normalizedChannel === 'beta' ? 'no_beta' : 'no_release',
      latestVersion: null,
      releaseUrl: null,
      windowsInstaller: null,
      untrustedLinkBlocked: false,
    };
  }

  const { release, parsed } = candidate;
  const trustedReleaseUrl = isTrustedReleaseUrl(release.html_url) ? release.html_url.trim() : null;
  const { installer, untrustedAssetBlocked } = selectWindowsInstaller(release.assets);
  const untrustedLinkBlocked = !trustedReleaseUrl || untrustedAssetBlocked;
  const comparison = compareSemver(parsed, version);

  return {
    ...base,
    status: comparison > 0 ? 'update_available' : 'up_to_date',
    latestVersion: parsed.raw,
    tagName: release.tag_name,
    publishedAt: typeof release.published_at === 'string' ? release.published_at : null,
    releaseUrl: trustedReleaseUrl,
    windowsInstaller: installer,
    untrustedLinkBlocked,
  };
}
