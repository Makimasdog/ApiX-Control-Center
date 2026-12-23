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


function releaseFixture(overrides) {
  return {
    prerelease: false,
    draft: false,
    assets: [],
    published_at: '2026-12-22T00:00:00Z',
    ...overrides,
    html_url: overrides.html_url ?? `https://github.com/Makimasdog/ApiX-Control-Center/releases/tag/${overrides.tag_name}`,
  };
}

test('anonymous 404 maps to access_denied (never latest/no_release), rate-limit and no_release stay distinct, and Beta never downgrades to Stable', async () => {
  let spec = { status: 404, body: { message: 'Not Found' } };
  let seenHeaders = null;
  await withMockReleasesServer((req, res) => {
    res.writeHead(spec.status, { 'Content-Type': 'application/json', ...(spec.headers ?? {}) });
    res.end(JSON.stringify(spec.body));
  }, async baseUrl => {
    const spyFetch = async (url, init) => {
      seenHeaders = init.headers;
      return globalThis.fetch(url, init);
    };
    const controlledEnv = { GH_TOKEN: 'env-token-must-not-be-sent', GITHUB_TOKEN: 'env-token-must-not-be-sent' };

    const denied = await checkForAppUpdates({
      channel: 'stable',
      currentVersion: '0.6.0-beta.1',
      apiBaseUrl: baseUrl,
      env: controlledEnv,
      fetchImpl: spyFetch,
    });
    assert.equal(denied.status, 'access_denied');
    assert.equal(denied.httpStatus, 404);
    assert.equal(denied.authMode, 'anonymous');
    assert.equal(denied.latestVersion, null);
    assert.equal(denied.releaseUrl, null);
    assert.equal(denied.windowsInstaller, null);
    assert.match(denied.error, /不代表“已是最新”/);
    for (const [k, v] of Object.entries(seenHeaders)) {
      assert.notEqual(k.toLowerCase(), 'authorization');
      assert.notEqual(v, controlledEnv.GH_TOKEN);
    }

    spec = { status: 403, headers: { 'x-ratelimit-remaining': '0' }, body: { message: 'API rate limit exceeded' } };
    const rateLimited = await checkForAppUpdates({ channel: 'stable', currentVersion: '0.6.0-beta.1', apiBaseUrl: baseUrl, env: {} });
    assert.equal(rateLimited.status, 'network_error');
    assert.equal(rateLimited.reasonCode, 'rate_limited');
    assert.equal(rateLimited.httpStatus, 403);

    spec = { status: 403, body: { message: 'Forbidden' } };
    const forbidden = await checkForAppUpdates({ channel: 'stable', currentVersion: '0.6.0-beta.1', apiBaseUrl: baseUrl, env: {} });
    assert.equal(forbidden.status, 'access_denied');
    assert.equal(forbidden.reasonCode, 'forbidden');

    // Accessible repository with ONLY a prerelease: stable channel -> no_release + beta suggestion (not 404/network_error)
    spec = { status: 200, body: [releaseFixture({ tag_name: 'v0.6.0-beta.1', prerelease: true })] };
    const onlyBeta = await checkForAppUpdates({ channel: 'stable', currentVersion: '0.6.0-beta.1', apiBaseUrl: baseUrl, env: {} });
    assert.equal(onlyBeta.status, 'no_release');
    assert.equal(onlyBeta.suggestedChannel, 'beta');
    assert.equal(onlyBeta.suggestedVersion, '0.6.0-beta.1');

    // Room scenario: private repo accessible with stable 0.5.0 + prerelease 0.6.0-beta.1, running 0.6.0-beta.1
    spec = {
      status: 200,
      body: [
        releaseFixture({
          tag_name: 'v0.5.0',
          assets: [{ name: 'ApiX-Setup-0.5.0-x64.exe', size: 100, browser_download_url: 'https://github.com/Makimasdog/ApiX-Control-Center/releases/download/v0.5.0/ApiX-Setup-0.5.0-x64.exe' }],
        }),
        releaseFixture({ tag_name: 'v0.6.0-beta.1', prerelease: true }),
      ],
    };
    const betaOnStable = await checkForAppUpdates({ channel: 'stable', currentVersion: '0.6.0-beta.1', apiBaseUrl: baseUrl, env: {} });
    assert.equal(betaOnStable.status, 'up_to_date');
    assert.equal(betaOnStable.aheadOfChannel, true);
    assert.equal(betaOnStable.latestVersion, '0.5.0');

    const betaOnBeta = await checkForAppUpdates({ channel: 'beta', currentVersion: '0.6.0-beta.1', apiBaseUrl: baseUrl, env: {} });
    assert.equal(betaOnBeta.status, 'up_to_date');
    assert.equal(betaOnBeta.aheadOfChannel, false);
    assert.equal(betaOnBeta.latestVersion, '0.6.0-beta.1');

    const stableToBeta = await checkForAppUpdates({ channel: 'beta', currentVersion: '0.5.0', apiBaseUrl: baseUrl, env: {} });
    assert.equal(stableToBeta.status, 'update_available');
    assert.equal(stableToBeta.latestVersion, '0.6.0-beta.1');

    // Official stable 0.6.0 supersedes 0.6.0-beta.1 (upgrade path preserved)
    spec.body.push(releaseFixture({ tag_name: 'v0.6.0' }));
    const betaToOfficial = await checkForAppUpdates({ channel: 'stable', currentVersion: '0.6.0-beta.1', apiBaseUrl: baseUrl, env: {} });
    assert.equal(betaToOfficial.status, 'update_available');
    assert.equal(betaToOfficial.latestVersion, '0.6.0');
  });
});

test('gh auth mode uses real child process read-only GET on github.com and maps gh errors without leaking credentials', async () => {
  const { mkdtempSync, readFileSync, writeFileSync, rmSync, existsSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join, resolve } = await import('node:path');
  const dir = mkdtempSync(join(tmpdir(), 'apix-gh-update-test-'));
  const fakeGhBin = resolve('test/fixtures/fake-gh.mjs');
  const specFile = join(dir, 'spec.json');
  const logFile = join(dir, 'calls.log');
  const env = {
    PATH: process.env.PATH ?? '',
    FAKE_GH_SPEC_FILE: specFile,
    FAKE_GH_LOG: logFile,
    OPENAI_API_KEY: 'sk-test-should-be-stripped-from-gh-child',
    GH_TOKEN: 'ghp_SecretTokenShouldNeverBeLogged12345',
    APIX_UPDATE_CHECK_TEST_URL: 'http://127.0.0.1:1',
  };
  const writeSpec = s => writeFileSync(specFile, JSON.stringify(s), 'utf8');
  const readLogs = () => (existsSync(logFile) ? readFileSync(logFile, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l)) : []);

  try {
    writeSpec({ status: 200, body: [releaseFixture({ tag_name: 'v0.6.0-beta.1', prerelease: true })] });
    const res = await checkForAppUpdates({ channel: 'beta', currentVersion: '0.5.0', authMode: 'gh', env, ghCommand: fakeGhBin });
    assert.equal(res.status, 'update_available');
    assert.equal(res.authMode, 'gh');
    assert.equal(res.latestVersion, '0.6.0-beta.1');
    const logs = readLogs();
    assert.equal(logs.length, 1);
    assert.deepEqual(logs[0].argv, ['api', '--hostname', 'github.com', '--method', 'GET', 'repos/Makimasdog/ApiX-Control-Center/releases?per_page=20']);
    assert.equal(logs[0].ghHost, 'github.com');
    assert.equal(logs[0].promptDisabled, '1');
    assert.equal(logs[0].hasOpenAiKey, false);
    assert.ok(!JSON.stringify(logs).includes('ghp_SecretToken'), 'token 不得写入任何日志输出');

    // Anonymous mode with the same env must NOT spawn gh at all (no silent credential use)
    await withMockReleasesServer((_req, r) => {
      r.writeHead(404, { 'Content-Type': 'application/json' });
      r.end(JSON.stringify({ message: 'Not Found' }));
    }, async baseUrl => {
      const anon = await checkForAppUpdates({ channel: 'beta', authMode: 'anonymous', env, apiBaseUrl: baseUrl });
      assert.equal(anon.status, 'access_denied');
    });
    assert.equal(readLogs().length, 1, '匿名模式不得调用 gh');

    // gh returns HTTP 404 -> access_denied (not latest, not no_release)
    writeSpec({ status: 404, message: 'Not Found' });
    const gh404 = await checkForAppUpdates({ channel: 'stable', authMode: 'gh', env, ghCommand: fakeGhBin });
    assert.equal(gh404.status, 'access_denied');
    assert.equal(gh404.httpStatus, 404);
    assert.equal(gh404.reasonCode, 'gh_repo_not_visible');
    assert.equal(gh404.latestVersion, null);

    // gh 401 -> gh_unauthorized
    writeSpec({ status: 401, message: 'Bad credentials' });
    const gh401 = await checkForAppUpdates({ channel: 'stable', authMode: 'gh', env, ghCommand: fakeGhBin });
    assert.equal(gh401.status, 'access_denied');
    assert.equal(gh401.reasonCode, 'gh_unauthorized');

    // gh not logged in (no HTTP status line)
    writeSpec({ exitCode: 1, stderr: 'To get started with GitHub CLI, please run: gh auth login\n' });
    const ghAuth = await checkForAppUpdates({ channel: 'stable', authMode: 'gh', env, ghCommand: fakeGhBin });
    assert.equal(ghAuth.status, 'access_denied');
    assert.equal(ghAuth.reasonCode, 'gh_not_logged_in');

    // gh network failure -> network_error, token redacted in detail
    writeSpec({ exitCode: 1, stderr: 'dial tcp failed; also echoed ghp_SecretTokenShouldNeverBeLogged12345 in output' });
    const ghNet = await checkForAppUpdates({ channel: 'stable', authMode: 'gh', env, ghCommand: fakeGhBin });
    assert.equal(ghNet.status, 'network_error');
    assert.ok(!(ghNet.detail ?? '').includes('ghp_SecretToken'), 'detail 中的 token 必须脱敏');
    assert.match(ghNet.detail ?? '', /\[已隐藏凭证\]/);

    // gh timeout via real timeout kill -> network_error timeout
    writeSpec({ sleepMs: 5000, status: 200, body: [] });
    const ghTimeout = await checkForAppUpdates({ channel: 'stable', authMode: 'gh', env, ghCommand: fakeGhBin, timeoutMs: 150 });
    assert.equal(ghTimeout.status, 'network_error');
    assert.equal(ghTimeout.reasonCode, 'timeout');

    // gh binary missing / non-absolute command -> gh_unavailable
    const missing = await checkForAppUpdates({ channel: 'stable', authMode: 'gh', env, ghCommand: join(dir, 'no-such-gh.mjs') });
    assert.equal(missing.status, 'gh_unavailable');
    const nonAbs = await checkForAppUpdates({ channel: 'stable', authMode: 'gh', env: { PATH: '' }, ghCommand: 'gh' });
    assert.equal(nonAbs.status, 'gh_unavailable');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('HTTP route only uses gh when query auth=gh is explicitly requested, never automatically', async () => {
  const { mkdtempSync, readFileSync, writeFileSync, rmSync, existsSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join, resolve } = await import('node:path');
  const dir = mkdtempSync(join(tmpdir(), 'apix-gh-route-test-'));
  const specFile = join(dir, 'spec.json');
  const logFile = join(dir, 'calls.log');
  writeFileSync(specFile, JSON.stringify({
    status: 200,
    body: [
      releaseFixture({ tag_name: 'v0.5.0' }),
      releaseFixture({ tag_name: 'v0.6.0-beta.1', prerelease: true }),
    ],
  }), 'utf8');
  const fakeGhBin = resolve('test/fixtures/fake-gh.mjs');
  const logCount = () => (existsSync(logFile) ? readFileSync(logFile, 'utf8').trim().split('\n').filter(Boolean).length : 0);

  await withMockReleasesServer((_req, res) => {
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ message: 'Not Found' }));
  }, async baseUrl => {
    const fixture = await startDeliveryFixture({
      startupMs: 20000,
      serverEnv: {
        APIX_UPDATE_CHECK_TEST_URL: baseUrl,
        APIX_GH_COMMAND: fakeGhBin,
        FAKE_GH_SPEC_FILE: specFile,
        FAKE_GH_LOG: logFile,
      },
    });
    try {
      const anon = await fixture.request('/api/app-updates?channel=stable');
      assert.equal(anon.status, 'access_denied');
      assert.equal(anon.httpStatus, 404);
      assert.equal(anon.authMode, 'anonymous');
      assert.equal(logCount(), 0, '匿名请求不得触发 gh 子进程');

      const nonGhValue = await fixture.request('/api/app-updates?channel=stable&auth=true');
      assert.equal(nonGhValue.authMode, 'anonymous');
      assert.equal(logCount(), 0, '非精确 auth=gh 参数不得触发 gh');

      const viaGh = await fixture.request('/api/app-updates?channel=stable&auth=gh');
      assert.equal(viaGh.authMode, 'gh');
      assert.equal(viaGh.status, 'up_to_date');
      assert.equal(viaGh.aheadOfChannel, true);
      assert.equal(viaGh.latestVersion, '0.5.0');
      assert.equal(logCount(), 1);
    } finally {
      await fixture.close();
    }
  });
  rmSync(dir, { recursive: true, force: true });
});
