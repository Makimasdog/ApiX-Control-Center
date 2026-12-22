import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createRequire } from 'node:module';
import {
  OFFICIAL_RELEASES_URL,
  isTrustedReleaseUrl,
  parseSemver,
  compareSemver,
  readAppVersionInfo,
  checkForAppUpdates,
} from '../src/infrastructure/app-updates.mjs';
import { startDeliveryFixture } from './delivery-fixture.mjs';

const { isTrustedReleaseUrl: isDesktopTrustedReleaseUrl } = createRequire(import.meta.url)('../desktop/release-url.cjs');

async function withMockReleasesServer(handler, work) {
  const server = http.createServer(handler);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  const baseUrl = `http://127.0.0.1:${address.port}`;
  try {
    await work(baseUrl);
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
}

test('trusted release URL validation matches both backend and desktop main process rules', () => {
  const allowed = [
    OFFICIAL_RELEASES_URL,
    `${OFFICIAL_RELEASES_URL}/tag/v0.5.0`,
    `${OFFICIAL_RELEASES_URL}/download/v0.6.0/ApiX-Setup-0.6.0-x64.exe`,
  ];
  const denied = [
    '',
    null,
    'http://github.com/Makimasdog/ApiX-Control-Center/releases',
    'https://evil.example/Makimasdog/ApiX-Control-Center/releases/tag/v1.0.0',
    'https://github.com.evil.example/Makimasdog/ApiX-Control-Center/releases',
    'https://user:pass@github.com/Makimasdog/ApiX-Control-Center/releases',
    'https://github.com:444/Makimasdog/ApiX-Control-Center/releases',
    'https://github.com/Makimasdog/ApiX-Control-Center',
    'https://github.com/OtherOwner/ApiX-Control-Center/releases',
    'https://github.com/Makimasdog/ApiX-Control-Center/releases/../settings',
    'javascript:alert(1)',
  ];
  for (const url of allowed) {
    assert.equal(isTrustedReleaseUrl(url), true, `should allow ${url}`);
    assert.equal(isDesktopTrustedReleaseUrl(url), true, `desktop should allow ${url}`);
  }
  for (const url of denied) {
    assert.equal(isTrustedReleaseUrl(url), false, `should deny ${url}`);
    assert.equal(isDesktopTrustedReleaseUrl(url), false, `desktop should deny ${url}`);
  }
});

test('semver parser and comparator order stable and prerelease tags properly', () => {
  assert.deepEqual(parseSemver('v0.5.0')?.raw, '0.5.0');
  assert.deepEqual(parseSemver('0.6.0-beta.2')?.prerelease, ['beta', '2']);
  assert.equal(parseSemver('latest'), null);
  assert.equal(parseSemver('1.2'), null);
  assert(compareSemver('0.6.0', '0.5.0') > 0);
  assert(compareSemver('0.6.0', '0.6.0-beta.9') > 0);
  assert(compareSemver('0.6.0-beta.10', '0.6.0-beta.2') > 0);
  assert.equal(compareSemver('v0.5.0', '0.5.0'), 0);
});

test('checkForAppUpdates handles stable update, up-to-date, no-beta, untrusted link filtering, and network errors', async () => {
  let responseSpec = { status: 200, body: [] };
  await withMockReleasesServer((req, res) => {
    assert.equal(req.url, '/repos/Makimasdog/ApiX-Control-Center/releases?per_page=20');
    res.writeHead(responseSpec.status, { 'Content-Type': 'application/json', ...(responseSpec.headers ?? {}) });
    res.end(typeof responseSpec.body === 'string' ? responseSpec.body : JSON.stringify(responseSpec.body));
  }, async baseUrl => {
    // Stable update available with trusted link and asset
    responseSpec = {
      status: 200,
      body: [
        {
          tag_name: 'v0.6.0',
          prerelease: false,
          draft: false,
          html_url: 'https://github.com/Makimasdog/ApiX-Control-Center/releases/tag/v0.6.0',
          published_at: '2026-12-22T00:00:00Z',
          assets: [
            {
              name: 'ApiX-Setup-0.6.0-x64.exe',
              size: 123456789,
              browser_download_url: 'https://github.com/Makimasdog/ApiX-Control-Center/releases/download/v0.6.0/ApiX-Setup-0.6.0-x64.exe',
            },
          ],
        },
        {
          tag_name: 'v0.7.0',
          prerelease: false,
          draft: true,
          html_url: 'https://github.com/Makimasdog/ApiX-Control-Center/releases/tag/v0.7.0',
          assets: [],
        },
      ],
    };
    const stableUpdate = await checkForAppUpdates({ channel: 'stable', currentVersion: '0.5.0', mode: 'desktop', apiBaseUrl: baseUrl });
    assert.equal(stableUpdate.status, 'update_available');
    assert.equal(stableUpdate.latestVersion, '0.6.0');
    assert.equal(stableUpdate.releaseUrl, 'https://github.com/Makimasdog/ApiX-Control-Center/releases/tag/v0.6.0');
    assert.equal(stableUpdate.windowsInstaller?.name, 'ApiX-Setup-0.6.0-x64.exe');
    assert.equal(stableUpdate.untrustedLinkBlocked, false);
    assert.equal(stableUpdate.sourceNotice, null);
    assert.equal(stableUpdate.silentDownload, false);

    // Beta channel when only stable exists -> no_beta (never fabricates beta)
    const noBeta = await checkForAppUpdates({ channel: 'beta', currentVersion: '0.5.0', mode: 'source', apiBaseUrl: baseUrl });
    assert.equal(noBeta.status, 'no_beta');
    assert.equal(noBeta.latestVersion, null);
    assert.equal(noBeta.releaseUrl, null);
    assert.match(noBeta.sourceNotice ?? '', /源码运行版本/);

    // Up to date stable
    const upToDate = await checkForAppUpdates({ channel: 'stable', currentVersion: '0.6.0', mode: 'desktop', apiBaseUrl: baseUrl });
    assert.equal(upToDate.status, 'up_to_date');

    // Untrusted release URL & asset URL must be blocked
    responseSpec = {
      status: 200,
      body: [
        {
          tag_name: 'v0.6.1-beta.1',
          prerelease: true,
          draft: false,
          html_url: 'https://phishing.example/releases/v0.6.1-beta.1',
          assets: [
            {
              name: 'ApiX-Setup-0.6.1-beta.1-x64.exe',
              size: 1000,
              browser_download_url: 'https://phishing.example/ApiX-Setup-0.6.1-beta.1-x64.exe',
            },
          ],
        },
      ],
    };
    const betaUntrusted = await checkForAppUpdates({ channel: 'beta', currentVersion: '0.5.0', mode: 'desktop', apiBaseUrl: baseUrl });
    assert.equal(betaUntrusted.status, 'update_available');
    assert.equal(betaUntrusted.releaseUrl, null);
    assert.equal(betaUntrusted.windowsInstaller, null);
    assert.equal(betaUntrusted.untrustedLinkBlocked, true);
    assert.equal(betaUntrusted.releasesPageUrl, OFFICIAL_RELEASES_URL);

    // Network/HTTP errors
    responseSpec = { status: 503, body: { message: 'unavailable' } };
    const httpError = await checkForAppUpdates({ channel: 'stable', currentVersion: '0.5.0', mode: 'desktop', apiBaseUrl: baseUrl });
    assert.equal(httpError.status, 'network_error');
    assert.equal(httpError.httpStatus, 503);

    responseSpec = { status: 302, headers: { Location: 'https://evil.example/' }, body: '' };
    const redirectError = await checkForAppUpdates({ channel: 'stable', currentVersion: '0.5.0', mode: 'desktop', apiBaseUrl: baseUrl });
    assert.equal(redirectError.status, 'network_error');

    responseSpec = { status: 200, body: 'not-json' };
    const parseError = await checkForAppUpdates({ channel: 'stable', currentVersion: '0.5.0', mode: 'desktop', apiBaseUrl: baseUrl });
    assert.equal(parseError.status, 'network_error');
  });

  // Unreachable connection error
  const unreachable = await checkForAppUpdates({
    channel: 'stable',
    currentVersion: '0.5.0',
    mode: 'desktop',
    fetchImpl: async () => { throw new Error('ECONNREFUSED'); },
  });
  assert.equal(unreachable.status, 'network_error');
  assert.match(unreachable.error ?? '', /无法连接/);

  assert.equal(readAppVersionInfo({ env: { APIX_APP_MODE: 'desktop' } }).mode, 'desktop');
  assert.equal(readAppVersionInfo({ env: { APIX_APP_MODE: 'desktop-dev' } }).mode, 'desktop-dev');
  assert.equal(readAppVersionInfo({ env: {} }).mode, 'source');
});

test('HTTP routes /api/app-version and /api/app-updates return isolated mock results and stay authenticated', async () => {
  await withMockReleasesServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify([
      {
        tag_name: 'v0.5.0',
        prerelease: false,
        draft: false,
        html_url: 'https://github.com/Makimasdog/ApiX-Control-Center/releases/tag/v0.5.0',
        assets: [],
      },
    ]));
  }, async baseUrl => {
    const previous = process.env.APIX_UPDATE_CHECK_TEST_URL;
    process.env.APIX_UPDATE_CHECK_TEST_URL = baseUrl;
    const fixture = await startDeliveryFixture({ startupMs: 20000 });
    try {
      const version = await fixture.request('/api/app-version');
      assert.equal(version.mode, 'source');
      assert.equal(version.autoCheck, false);
      assert.equal(version.silentDownload, false);
      assert.equal(version.releasesUrl, OFFICIAL_RELEASES_URL);

      const stable = await fixture.request('/api/app-updates?channel=stable');
      assert.equal(stable.status, 'up_to_date');
      assert.equal(stable.releaseUrl, 'https://github.com/Makimasdog/ApiX-Control-Center/releases/tag/v0.5.0');

      const beta = await fixture.request('/api/app-updates?channel=beta');
      assert.equal(beta.status, 'no_beta');
    } finally {
      await fixture.close();
      if (previous === undefined) delete process.env.APIX_UPDATE_CHECK_TEST_URL;
      else process.env.APIX_UPDATE_CHECK_TEST_URL = previous;
    }
  });
});
