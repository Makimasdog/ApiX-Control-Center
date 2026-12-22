import assert from 'node:assert/strict';
import {mkdir, mkdtemp, readFile, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {isAbsolute, join, resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {git} from '../../src/projects/git.mjs';
import {startDeliveryFixture} from '../../test/delivery-fixture.mjs';

const moduleName = process.env.APIX_PLAYWRIGHT_MODULE ?? 'playwright';
const {chromium} = await import(isAbsolute(moduleName) ? pathToFileURL(moduleName).href : moduleName);

const output = resolve('.tmp/verification/ssh-workspace');
await mkdir(output, {recursive: true});

const sshDir = await mkdtemp(join(tmpdir(), 'apix-ssh-browser-cfg-'));
const remoteRootDir = await mkdtemp(join(tmpdir(), 'apix-ssh-browser-remote-'));
const stateRootDir = await mkdtemp(join(tmpdir(), 'apix-ssh-browser-state-'));
const cliBinDir = await mkdtemp(join(tmpdir(), 'apix-ssh-browser-cli-'));
await writeFile(join(cliBinDir, 'codex.mjs'), `
const prompt = process.argv.slice(2).join(' ');
console.log('BROWSER_FAKE_CODEX_STARTED ' + prompt);
const timer = setInterval(() => console.log('BROWSER_FAKE_CODEX_TICK'), 400);
setTimeout(() => { clearInterval(timer); console.log('BROWSER_FAKE_CODEX_DONE'); process.exit(0); }, 30000);
process.on('SIGTERM', () => { clearInterval(timer); process.exit(143); });
`, 'utf8');
await mkdir(join(remoteRootDir, 'src'), {recursive: true});
await writeFile(join(remoteRootDir, 'README.md'), '# SSH Browser Test\ninitial\n', 'utf8');
await writeFile(join(remoteRootDir, 'src', 'index.js'), 'console.log("hi");\n', 'utf8');
await git(remoteRootDir, ['init', '-b', 'main']);
await git(remoteRootDir, ['config', 'user.name', 'SSH Browser']);
await git(remoteRootDir, ['config', 'user.email', 'ssh-browser@example.invalid']);
await git(remoteRootDir, ['add', '--', 'README.md', 'src/index.js']);
await git(remoteRootDir, ['commit', '-m', 'initial remote baseline']);

const fakeKey = Buffer.from('ssh-ed25519-browser-fixture-key-blob').toString('base64');
const configPath = join(sshDir, 'config');
const knownHostsPath = join(sshDir, 'known_hosts');
await writeFile(configPath, `
Host lab-isolated
  HostName 192.0.2.42
  User tester
  Port 22
`, 'utf8');
await writeFile(knownHostsPath, `192.0.2.42 ssh-ed25519 ${fakeKey}\n`, 'utf8');

const h = await startDeliveryFixture({
  startupMs: 30000,
  serverEnv: {
    APIX_SSH_TEST_FIXTURE: '1',
    APIX_SSH_TEST_ROOT: remoteRootDir,
    APIX_SSH_TEST_REMOTE_ROOT: '/workspace/project',
    APIX_SSH_TEST_STATE_ROOT: stateRootDir,
    APIX_SSH_TEST_CLI_BIN_DIR: cliBinDir,
    APIX_SSH_CONFIG_PATH: configPath,
    APIX_SSH_KNOWN_HOSTS_PATH: knownHostsPath,
  },
});

let browser;
async function acceptConfirm(page) {
  const dlg = page.locator('#confirm-dialog[open]');
  await dlg.waitFor({state: 'visible'});
  await dlg.locator('#confirm-accept').click();
}

async function runViewport(width) {
  const context = await browser.newContext({viewport: {width, height: 900}});
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', err => errors.push(err.message));
  page.setDefaultTimeout(15000);

  try {
    await page.addInitScript(id => {
      localStorage.setItem('apix.selectedProject', id);
    }, h.projectId);
    await h.authorize(page);
    await page.goto(h.origin);

    const openBtn = page.locator('#ws-ssh-open');
    await openBtn.waitFor({state: 'visible'});
    await openBtn.click();

    const dialog = page.locator('#ssh-workspace-dialog[open]');
    await dialog.waitFor({state: 'visible'});
    await dialog.getByText('隔离本地测试传输模式').waitFor();
    await dialog.locator('[data-ssh-select-host="lab-isolated"]').waitFor();
    await dialog.getByText('已信任').first().waitFor();

    // 确认无横向溢出（打开连接页）
    assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 2), `connect overflow at ${width}`);
    await page.screenshot({path: join(output, `ssh-connect-${width}.png`), animations: 'disabled'});

    if (width === 1440) {
      // 连接
      await dialog.locator('[data-ssh-connect]').click();
      await acceptConfirm(page);
      await dialog.locator('[data-ssh-open-path="README.md"]').waitFor();

      // 编辑并保存远程文件
      await dialog.locator('[data-ssh-open-path="README.md"]').click();
      const editor = dialog.locator('[data-ssh-editor]');
      await editor.waitFor();
      await editor.fill('# SSH Browser Test\nupdated-by-browser\n');
      await dialog.locator('[data-ssh-save-file]').click();
      await acceptConfirm(page);
      await dialog.getByText('已保存 README.md').waitFor();
      const diskContent = await readFile(join(remoteRootDir, 'README.md'), 'utf8');
      assert.match(diskContent, /updated-by-browser/);

      // Git 暂存与提交
      await dialog.locator('[data-ssh-tab="git"]').click();
      await dialog.locator('[data-ssh-git-stage="README.md"]').waitFor();
      await dialog.locator('[data-ssh-git-stage="README.md"]').click();
      await dialog.locator('[data-ssh-commit-msg]').fill('browser ssh commit');
      await dialog.locator('[data-ssh-git-commit]').click();
      await acceptConfirm(page);
      await dialog.getByText('browser ssh commit').waitFor();
      await page.screenshot({path: join(output, `ssh-git-${width}.png`), animations: 'disabled'});

      // 终端命令执行
      await dialog.locator('[data-ssh-tab="terminal"]').click();
      await dialog.locator('[data-ssh-term-cmd]').fill('echo browser-term-ok');
      await dialog.locator('[data-ssh-term-form] button[type="submit"]').click();
      await dialog.getByText('browser-term-ok').first().waitFor();

      // 监控：远端只读巡检 + 已安装正式 CLI（隔离 fake CLI）异步执行 + 断线未知 + 重连刷新 + 确切停止
      await dialog.locator('[data-ssh-tab="monitor"]').click();
      await dialog.getByText('核').waitFor();
      await dialog.getByText('远端只读巡检（零费用快照）').waitFor();
      await dialog.locator('[data-ssh-inspect-input]').fill('巡检当前远程项目');
      await dialog.locator('[data-ssh-run-inspect]').click();
      await acceptConfirm(page);
      await dialog.getByText('远端只读巡检已完成').waitFor();

      // 费用风险提示与异步启动 fake codex CLI
      await dialog.getByText('费用风险提示').waitFor();
      await dialog.locator('[data-ssh-agent-cli]').selectOption('codex');
      await dialog.locator('[data-ssh-agent-cost-ack]').check();
      await dialog.locator('[data-ssh-agent-cli-input]').fill('BROWSER_ASYNC_AGENT_CHECK');
      await dialog.locator('[data-ssh-run-agent-cli]').click();
      await acceptConfirm(page);
      await dialog.getByText('运行中').first().waitFor();
      await page.waitForTimeout(700);
      await dialog.locator('[data-ssh-refresh-tasks]').click();
      await dialog.getByText('BROWSER_FAKE_CODEX_STARTED').first().waitFor();
      await page.screenshot({path: join(output, `ssh-monitor-${width}.png`), animations: 'disabled'});

      // 断线后任务标未知，重连后自动刷新真实日志并确认停止
      await dialog.locator('[data-ssh-tab="connect"]').click();
      await dialog.locator('[data-ssh-sim-disconnect]').click();
      await dialog.getByText('已断开').waitFor();
      await dialog.locator('[data-ssh-tab="monitor"]').click();
      await dialog.getByText('未知').first().waitFor();
      await dialog.locator('[data-ssh-tab="connect"]').click();
      await dialog.locator('[data-ssh-reconnect]').first().click();
      await acceptConfirm(page);
      await dialog.getByText('已重新连接（第 1 次重连）').waitFor();
      await dialog.locator('[data-ssh-tab="monitor"]').click();
      await dialog.getByText('BROWSER_FAKE_CODEX_STARTED').first().waitFor();
      await dialog.locator('[data-ssh-stop-task]').first().click();
      await acceptConfirm(page);
      await dialog.getByText('已停止（已确认）').first().waitFor();
      await dialog.getByText('终止证据：').first().waitFor();
    } else {
      // 390px 下验证无横向溢出与标签可切换
      await dialog.locator('[data-ssh-tab="files"]').click();
      await page.screenshot({path: join(output, `ssh-mobile-${width}.png`), animations: 'disabled'});
    }

    assert.equal(errors.length, 0, `page errors: ${errors.join('; ')}`);
  } finally {
    await context.close();
  }
}

try {
  // 校验未授权访问被拒绝
  const unauth = await fetch(`${h.origin}/api/projects/${h.projectId}/ssh/hosts`);
  assert.equal(unauth.status, 401);

  const executablePath = process.env.APIX_BROWSER_EXECUTABLE?.trim() || undefined;
  browser = await chromium.launch(executablePath ? {executablePath} : {});
  await runViewport(1440);
  await runViewport(390);
} finally {
  await browser?.close();
  await h.close();
  await rm(sshDir, {recursive: true, force: true});
  await rm(remoteRootDir, {recursive: true, force: true});
  await rm(stateRootDir, {recursive: true, force: true});
  await rm(cliBinDir, {recursive: true, force: true});
}
