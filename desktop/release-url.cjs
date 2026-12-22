const OFFICIAL_REPOSITORY = 'Makimasdog/ApiX-Control-Center';
const OFFICIAL_RELEASES_URL = `https://github.com/${OFFICIAL_REPOSITORY}/releases`;
const OFFICIAL_RELEASES_PATH = `/${OFFICIAL_REPOSITORY}/releases`;

function isTrustedReleaseUrl(value) {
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

module.exports = {
  OFFICIAL_REPOSITORY,
  OFFICIAL_RELEASES_URL,
  OFFICIAL_RELEASES_PATH,
  isTrustedReleaseUrl,
};
