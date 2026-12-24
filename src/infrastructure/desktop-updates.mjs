import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createWriteStream, readFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { promisify } from 'node:util';
import { executableOnPath } from './executable.mjs';
import { OFFICIAL_REPOSITORY, OFFICIAL_RELEASES_URL, compareSemver, ghChildEnv, isOfficialInstaller, pickCandidate } from './app-updates.mjs';

const releases = `https://api.github.com/repos/${OFFICIAL_REPOSITORY}/releases`;
const cdns = new Set(['release-assets.githubusercontent.com', 'objects.githubusercontent.com']);
class UpdateError extends Error {}

async function ghToken() {
  const bin = executableOnPath('gh');
  if (!bin?.toLowerCase().endsWith('.exe')) throw new Error();
  const { stdout } = await promisify(execFile)(bin, ['auth', 'token', '--hostname', 'github.com'], {
    env: ghChildEnv(process.env), windowsHide: true, timeout: 10000, maxBuffer: 4096,
  });
  if (!/^\S+$/.test(stdout.trim())) throw new Error();
  return stdout.trim();
}

function officialAsset(payload, channel, version) {
  const { release } = pickCandidate(payload, channel) ?? {};
  const tag = `v${version}`;
  const name = `ApiX-Setup-${version}-x64.exe`;
  const matches = release?.assets?.filter(asset => asset.name === name);
  const asset = matches?.[0];
  if (release?.tag_name !== tag || release.draft !== false || release.prerelease !== (channel === 'beta') ||
      release.html_url !== `${OFFICIAL_RELEASES_URL}/tag/${tag}` || matches?.length !== 1 ||
      !isOfficialInstaller(asset, version) ||
      !Number.isSafeInteger(asset.id) || asset.id <= 0 || asset.url !== `${releases}/assets/${asset.id}` ||
      !Number.isSafeInteger(asset.size) || asset.size <= 0 || asset.size > 1024 ** 3) {
    throw new UpdateError('官方版本或安装包信息已变更，请重新检查更新。');
  }
  if (typeof asset.digest !== 'string' || !/^sha256:[a-f0-9]{64}$/i.test(asset.digest)) {
    throw new UpdateError('缺少有效的 GitHub SHA-256 摘要，已阻止安装。');
  }
  return { name, url: asset.url, size: asset.size, sha: asset.digest.slice(7).toLowerCase() };
}

async function download(asset, file, headers, request, progress) {
  const options = { redirect: 'manual', signal: AbortSignal.timeout(600000) };
  let response = await request(asset.url, { ...options, headers: { ...headers, Accept: 'application/octet-stream' } });
  if (response.status === 302) {
    await response.body?.cancel();
    const target = new URL(response.headers.get('location'));
    if (target.protocol !== 'https:' || target.port || target.username || target.password || !cdns.has(target.hostname)) {
      throw new UpdateError('安装包重定向不可信，已阻止下载。');
    }
    // GitHub 的签名地址只允许一跳，不转发 API 凭据。
    response = await request(target.href, options);
  }
  if (response.status !== 200 || !response.body) throw new UpdateError('下载失败，请检查网络和仓库读取权限。');
  const hash = createHash('sha256');
  let bytes = 0, percent = -1;
  await pipeline(response.body, async function* (chunks) {
    for await (const chunk of chunks) {
      bytes += chunk.length;
      if (bytes > asset.size) throw new UpdateError('安装包大小异常。');
      hash.update(chunk);
      const next = Math.floor(bytes * 100 / asset.size);
      if (next !== percent) {
        percent = next;
        progress(`正在下载 ${percent}%`);
      }
      yield chunk;
    }
  }, createWriteStream(file, { flags: 'wx' }));
  progress('正在校验 SHA-256…');
  if (bytes !== asset.size || hash.digest('hex') !== asset.sha) throw new UpdateError('安装包不完整或 SHA-256 校验失败，已阻止安装。');
}

// 由 electron-builder 的 appId 和固定命名空间生成，测试与当前构建工具交叉核对。
export const installIds = { stable: '6b42102e-6cd4-5c3b-bef3-5abcb389f872', beta: '8edddbb9-6a64-587c-ab83-011dcfca620f' };

export function prepareInstaller({ file, sha, channel, version }, launch = spawn) {
  const script = readFileSync(new URL('./install-update.ps1', import.meta.url), 'utf8');
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => /^(systemroot|windir|temp|tmp|path|appdata|localappdata|userprofile|programfiles|programfiles\(x86\)|programdata|comspec)$/i.test(key)));
  const child = launch(join(process.env.SystemRoot, 'System32/WindowsPowerShell/v1.0/powershell.exe'),
    ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')], {
      // Windows 的 detached 会丢失 PowerShell 握手管道。提交后关闭管道并 unref。
      windowsHide: true, cwd: dirname(dirname(file)), stdio: ['pipe', 'pipe', 'ignore'],
      env: { ...env, UPDATE_FILE: file, UPDATE_SHA: sha, UPDATE_PID: String(process.pid), UPDATE_GUID: installIds[channel],
        UPDATE_DIR: dirname(process.execPath), UPDATE_VERSION: version },
    });
  return new Promise((resolve, reject) => {
    const fail = () => {
      clearTimeout(timer);
      child.stdin.end();
      reject(new UpdateError('无法确认安装目录、文件校验或更新进程。请使用已安装的 Windows 版重试。'));
    };
    const timer = setTimeout(fail, 30000);
    child.once('error', fail);
    child.once('exit', fail);
    child.stdin.on('error', fail);
    child.stdout.once('data', data => {
      if (data.toString().trim() !== 'ready') return fail();
      clearTimeout(timer);
      resolve(async proceed => {
        await new Promise((done, failed) => child.stdin.end(proceed ? 'install\n' : '', error => error ? failed(error) : done()));
        child.stdout.destroy();
        child.unref();
      });
    });
  });
}

export function createDesktopUpdate({ currentVersion, temp, progress, activity, clean, confirm, quit,
  request = fetch, credential = ghToken, prepare = prepareInstaller }) {
  let busy = false;
  const channel = currentVersion.includes('-beta.') ? 'beta' : 'stable';
  async function guard() {
    const state = await activity();
    if (state.tasks !== false) throw new UpdateError('请等待任务和对话结束后重试。');
    if (state.terminals !== false) throw new UpdateError('请先关闭项目终端和 CLI 会话。');
    if (await clean() !== true) throw new UpdateError('请先保存文件和设置修改。');
  }
  return async (version, useGh) => {
    if (busy) return '更新正在进行中。';
    if (typeof useGh !== 'boolean' || typeof version !== 'string' || !/^\d+\.\d+\.\d+(-beta\.\d+)?$/.test(version) ||
        version.includes('-beta.') !== (channel === 'beta') || compareSemver(version, currentVersion) <= 0) return '只允许安装同通道的更高版本。';
    busy = true;
    let directory, release, committed = false;
    try {
      progress('正在核对官方版本…');
      const headers = { Accept: 'application/vnd.github+json', 'User-Agent': 'ApiX-Control-Center' };
      if (useGh) {
        try { headers.Authorization = `Bearer ${await credential()}`; }
        catch { throw new UpdateError('无法获取 gh 授权，请检查本机登录后重试。'); }
      }
      const response = await request(`${releases}?per_page=20`, { headers, redirect: 'error', signal: AbortSignal.timeout(15000) });
      if (!response.ok) throw new UpdateError('无法读取官方版本，请检查网络和仓库权限。');
      const asset = officialAsset(await response.json(), channel, version);
      directory = await mkdtemp(join(temp, 'apix-update-'));
      const file = join(directory, asset.name);
      await download(asset, file, headers, request, progress);
      await guard();
      if (!confirm(version)) return '已取消安装，当前版本未改变。';
      progress('正在复核安装目录和文件…');
      release = await prepare({ file, sha: asset.sha, channel, version });
      await guard();
      await release(true);
      committed = true;
      quit();
      return '';
    } catch (error) {
      return error instanceof UpdateError ? error.message : '更新失败，请检查网络、磁盘空间和应用状态后重试。';
    } finally {
      if (!committed) {
        await release?.(false).catch(() => {});
        if (directory) await rm(directory, { recursive: true, force: true, maxRetries: 5 }).catch(() => {});
        busy = false;
      }
    }
  };
}
