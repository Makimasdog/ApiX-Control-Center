import {spawn} from 'node:child_process';
import {mkdtemp, mkdir, writeFile, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {dirname, join, resolve} from 'node:path';
import {createServer} from 'node:net';
import {execFileSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {serviceDiagnostics, waitServiceReady, stopService} from './service-diagnostics.mjs';
import {fetch} from './local-fetch.mjs';
import {startModelFixture} from './fake-model-http.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const delay = ms => new Promise(done => setTimeout(done, ms));

/** 轮询直到条件成立；服务端定时器（5s 队列复核）驱动的推进也靠它等待。 */
async function until(check, timeoutMs = 120000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const result = await check();
    if (result) return result;
    await delay(80);
  }
  throw new Error('ACP delegation fixture deadline');
}

async function freePort() {
  return new Promise(resolvePort => {
    const server = createServer();
    server.listen(0, '127.0.0.1', () => { const port = server.address().port; server.close(() => resolvePort(port)); });
  });
}

/**
 * 受控委托的端到端夹具：真实 server.mjs 入口 + 真实 ACP stdio 子进程 + 真实 MCP stdio 桥。
 * 父员工是 ACP 夹具代理（声明 acceptsMcp），子员工用本机 CLI 夹具实现子任务。
 * 模型推理全部走本地假模型，不访问真实供应商或用户凭据。
 */
export async function startDelegationFixture() {
  const dir = await mkdtemp(join(tmpdir(), 'apix-delegation-'));
  const project = join(dir, 'project');
  await mkdir(join(project, 'src'), {recursive: true});
  await writeFile(join(project, 'verify.mjs'), "import assert from 'node:assert/strict';import {readFileSync} from 'node:fs';assert.equal(readFileSync('a.txt','utf8'),'good');console.log('delegation child check passed');");
  execFileSync('git', ['-c', 'core.autocrlf=false', 'init', project], {stdio: 'ignore'});
  execFileSync('git', ['-c', 'core.autocrlf=false', 'add', '.'], {cwd: project});
  execFileSync('git', ['-c', 'core.autocrlf=false', '-c', 'user.name=ApiX Test', '-c', 'user.email=test@example.invalid', 'commit', '-m', 'delegation fixture'], {cwd: project, stdio: 'ignore'});
  const model = await startModelFixture();
  const port = await freePort();
  const origin = 'http://127.0.0.1:' + port;
  let child, failure;
  let stderr = '';
  const env = {
    ...process.env, PORT: String(port), APIX_DATA_DIR: join(dir, 'data'), APIX_LEGACY_API: '0',
    APIX_PI_ENTRY: join(root, 'test/fake-pi.mjs'), APIX_CODEX_ENTRY: join(root, 'test/fake-codex.mjs'), APIX_CLAUDE_ENTRY: join(root, 'test/fake-claude.mjs'),
    APIX_SUPERVISION_TICK_MS: '1000',
  };
  const start = async () => {
    child = spawn(process.execPath, [join(root, 'server.mjs')], {cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true});
    child.stderr.on('data', chunk => { stderr += String(chunk); });
    await waitServiceReady(serviceDiagnostics(child, env), origin + '/api/manager/providers', {timeoutMs: 30000});
  };
  const request = async (path, body, expected = 200) => {
    if (failure) throw failure;
    const response = await fetch(origin + path, body === undefined ? {signal: AbortSignal.timeout(30000)} : {method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify(body), signal: AbortSignal.timeout(30000)});
    const value = await response.json();
    if (response.status !== expected) throw new Error(`${path} → ${response.status} ${JSON.stringify(value)}\n${stderr.slice(-2000)}`);
    return value;
  };
  const close = async () => {
    try { await stopService(child); } finally { await model.close(); await rm(dir, {recursive: true, force: true, maxRetries: 10, retryDelay: 100}); }
  };
  try {
    await start();
    await request('/api/manager/settings', {baseUrl: model.baseUrl, model: 'fixture-model', apiType: 'openai-completions', apiKeyEnv: ''});
    return {origin, dir, project, request, close, stderr: () => stderr, model};
  } catch (error) {
    failure = error;
    await close();
    throw error;
  }
}

/**
 * 准备一个可委托的项目：两个员工（ACP 父 / CLI 子）、完全授权、自动协作与自主交付、
 * 父协调会话的需求确认与派发。返回派发后的会话与两个员工 ID。
 */
export async function prepareDelegationProject(h, {acceptsMcp = true} = {}) {
  const projectId = (await h.request('/api/projects', {name: '委托夹具', path: h.project})).id;
  const parent = (await h.request('/api/employees', {name: 'ACP 父代理', runtime: 'codex', role: '实现'})).id;
  const child = (await h.request('/api/employees', {name: 'CLI 子员工', runtime: 'codex', role: '实现'})).id;
  await h.request('/api/employees/' + parent + '/acp-provider', {name: '本地 ACP 夹具', command: process.execPath, args: [resolve('test/fake-acp-agent.mjs')], capabilities: acceptsMcp ? {acceptsMcp: true} : {}});
  await h.request('/api/employees/' + parent + '/runtime-settings', {expectedVersion: 0, backend: 'acp', acknowledgeExperimental: true});
  // 项目管理者权限必须先到 full_access：workflow.save 开启时会校验 managerVersion。
  await h.request('/api/permissions', {projectId, subject: 'apix', mode: 'full_access', version: 0});
  for (const id of [parent, child]) {
    // 运行方式变更会递增能力档案版本，按当前版本保存，避免乐观锁冲突。
    const current = await h.request('/api/employees/' + id + '/capabilities');
    await h.request('/api/employees/' + id + '/capabilities', {version: current.version, model: 'fixture-model', reasoningLevel: 3, tags: [], tools: [], languages: [], projectIds: [], contextTokens: 32000});
    await h.request('/api/permissions', {projectId, subject: id, mode: 'full_access', version: 0});
  }
  const manager = await h.request('/api/permissions?projectId=' + projectId + '&subject=apix');
  const employees = [];
  for (const id of [parent, child]) employees.push({id, version: (await h.request('/api/permissions?projectId=' + projectId + '&subject=' + id)).version});
  await h.request('/api/projects/' + projectId + '/workflow', {version: 0, enabled: true, approved: true, managerVersion: manager.version, employees});
  await h.request('/api/projects/' + projectId + '/autonomy', {version: 0, enabled: true, approved: true, maxRepairs: 0, maxMinutes: 10, maxRunMinutes: 5, checkpointMinutes: 4, autoReassign: false, taskCapMinor: null, checks: [{id: 'tests', args: ['verify.mjs'], timeoutMs: 5000}]});
  let s = await h.request('/api/coordination/sessions', {projectId, goal: '父代理执行主任务并委托子任务'});
  for (const [field, value] of Object.entries({scope: '仅处理 a.txt', constraints: '保持 verify.mjs 不变', deliverable: 'a.txt 内容为 good', acceptance: '实际执行 verify.mjs'})) s = await h.request(`/api/coordination/sessions/${s.id}/answers`, {revision: s.revision, field, value});
  s = await h.request(`/api/coordination/sessions/${s.id}/confirm`, {revision: s.revision});
  // 自主交付 + 自动协作全绿时，confirm 会按策略自动派发；只有仍在 plan_review 才需要显式派发。
  if (s.status === 'plan_review' && s.planVersion) s = await h.request(`/api/coordination/sessions/${s.id}/dispatch`, {planVersion: s.planVersion});
  return {projectId, parent, child, session: s};
}
