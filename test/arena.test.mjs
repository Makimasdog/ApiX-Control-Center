import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { compareArenaSlots } from '../src/coordination/arena.mjs';
import { git } from '../src/projects/git.mjs';
import { startDeliveryFixture } from './delivery-fixture.mjs';

test('Arena 同币种比实付，未知或异币跳过费用，完全相同并列', () => {
  const a = { id: 'a', status: 'completed', testStatus: 'passed', diffFingerprint: 'a', reportedCurrency: 'USD', reportedCostMinor: 20, durationMs: 5, filesAdded: 1, filesModified: 0, filesDeleted: 0, linesAdded: 1, linesDeleted: 0 };
  const b = { ...a, id: 'b', reportedCostMinor: 0, durationMs: 10 };
  assert.deepEqual(compareArenaSlots([a, b]).slotIds, ['b']);
  assert.deepEqual(compareArenaSlots([a, { ...b, reportedCurrency: 'CNY' }]).slotIds, ['a']);
  assert.deepEqual(compareArenaSlots([a, { ...b, reportedCostMinor: null }]).slotIds, ['a']);
  assert.deepEqual(compareArenaSlots([a, { ...a, id: 'b' }]).slotIds, ['a', 'b']);
});

async function createArenaFakeClis(dir) {
  const codexFile = join(dir, 'arena-fake-codex.mjs');
  const piFile = join(dir, 'arena-fake-pi.mjs');
  await writeFile(codexFile, `
import { writeFileSync } from 'node:fs';
let prompt = '';
process.stdin.on('data', c => { prompt += c.toString(); });
process.stdin.on('end', () => {
  if (prompt.includes('等待取消')) { setTimeout(() => process.exit(1), 60000); return; }
  if (prompt.includes('综合方案 Agent')) {
    writeFileSync('solution.js', 'export const answer = 42; // synthesized\\n');
    writeFileSync('synth-proof.txt', 'from-codex-synth\\n');
  } else {
    writeFileSync('solution.js', 'export const answer = 42; // codex-pass\\n');
    writeFileSync('added-a.txt', 'scheme-a\\n');
  }
  process.stdout.write(JSON.stringify({ type: 'thread.started', thread_id: 'arena-codex' }) + '\\n');
  process.stdout.write(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'Codex arena done' } }) + '\\n');
  process.stdout.write(JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 100, output_tokens: 25 } }) + '\\n');
});
`);
  await writeFile(piFile, `
import { writeFileSync } from 'node:fs';
let buf = '';
process.stdin.on('data', chunk => {
  buf += chunk.toString();
  let idx;
  while ((idx = buf.indexOf('\\n')) !== -1) {
    const line = buf.slice(0, idx); buf = buf.slice(idx + 1);
    const cmd = JSON.parse(line);
    if (cmd.type !== 'prompt') continue;
    writeFileSync('solution.js', 'export const answer = 0; // pi-fail\\n');
    process.stdout.write(JSON.stringify({ id: cmd.id, type: 'response', command: 'prompt', success: true, data: { disposition: 'started' } }) + '\\n');
    process.stdout.write('{"type":"agent_start"}\\n');
    process.stdout.write(JSON.stringify({ type: 'message_end', message: { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: 'Pi arena done' }] } }) + '\\n');
    process.stdout.write('{"type":"agent_end"}\\n');
  }
});
`);
  return { codexFile, piFile };
}

test('Arena 并行多方案隔离执行、费用预检、统一测试、Diff、冲突保护应用与方案综合', async (t) => {
  const cliDir = await mkdtemp(join(tmpdir(), 'apix-arena-cli-'));
  const { codexFile, piFile } = await createArenaFakeClis(cliDir);
  const h = await startDeliveryFixture({
    startupMs: 45000,
    requestMs: 30000,
    name: 'Arena 隔离仓测试',
    runtimeEntries: {
      APIX_CODEX_ENTRY: codexFile,
      APIX_PI_ENTRY: piFile,
      APIX_FIXTURE_MODERN_PI: '1',
    },
    serverEnv: { APIX_OWNER_TOKEN_REQUIRED: '0' },
  });
  t.after(async () => {
    await h.close();
    await rm(cliDir, { recursive: true, force: true });
  });

  // 准备隔离 Git 仓库与统一测试脚本
  await writeFile(join(h.project, 'solution.js'), 'export const answer = -1;\n');
  await writeFile(join(h.project, 'verify.mjs'), `
import { readFileSync } from 'node:fs';
const content = readFileSync('solution.js', 'utf8');
if (!content.includes('answer = 42')) {
  console.error('expected answer = 42');
  process.exit(1);
}
console.log('arena verify passed');
`);
  for (const args of [
    ['init', '-b', 'main'],
    ['config', 'user.name', 'Arena Test'],
    ['config', 'user.email', 'arena@example.invalid'],
    ['add', '.'],
    ['commit', '-m', 'init arena repo'],
  ]) {
    await git(h.project, args);
  }

  // 未授权请求必须返回 401
  const unauthRes = await fetch(`${h.origin}/api/projects/${h.projectId}/arenas`);
  assert.equal(unauthRes.status, 401);

  // 创建另一个隔离项目验证项目隔离
  const otherDir = join(h.dir, 'other-project');
  await mkdtemp(join(h.dir, 'other-'));
  const otherProject = await h.request('/api/projects', { name: '其他项目', path: otherDir }).catch(async () => {
    const { mkdir } = await import('node:fs/promises');
    await mkdir(otherDir, { recursive: true });
    return h.request('/api/projects', { name: '其他项目', path: otherDir });
  });

  // 读取或注册两个可用员工（codex 与 pi）
  const snapshot = await h.request('/api/snapshot');
  let codexEmp = snapshot.employees.find((e) => e.runtime === 'codex' && e.enabled && !e.deleted_at);
  let piEmp = snapshot.employees.find((e) => e.runtime === 'pi' && e.enabled && !e.deleted_at);
  if (!codexEmp) {
    const created = await h.request('/api/employees', { name: 'Arena Codex', runtime: 'codex', role: '实现' });
    codexEmp = { id: created.id, runtime: 'codex', name: 'Arena Codex' };
  }
  if (!piEmp) {
    const created = await h.request('/api/employees', { name: 'Arena Pi', runtime: 'pi', role: '实现' });
    piEmp = { id: created.id, runtime: 'pi', name: 'Arena Pi' };
  }

  const baseUrl = `/api/projects/${h.projectId}/arenas`;

  // 拒绝不安全的统一测试命令
  await h.request(baseUrl, {
    prompt: '实现 answer = 42',
    employeeIds: [codexEmp.id, piEmp.id],
    testCommand: 'node verify.mjs && rm -rf /',
  }, 400);

  await h.request(baseUrl, {
    prompt: '拒绝链式检查', employeeIds: [codexEmp.id, piEmp.id], checks: ['node verify.mjs && node other.js'],
  }, 400);

  // 1. 创建草稿（Codex 给预估上限 250 分，Pi 留空 -> 必须保持未知，不伪造为 0）
  const draft = await h.request(baseUrl, {
    prompt: '实现 solution.js 中的 answer = 42',
    employeeIds: [codexEmp.id, piEmp.id],
    testCommand: 'node verify.mjs',
    checks: ['node --check solution.js'],
    currency: 'USD',
    totalLimitMinor: 500,
    slotEstimates: {
      [codexEmp.id]: { estimateMinor: 250, currency: 'USD' },
    },
  });
  assert.equal(draft.arena.status, 'draft');
  assert.equal(draft.slots.length, 2);
  assert.equal(draft.costSummary.unknownCount, 1);
  assert.equal(draft.costSummary.knownTotalMinor, 250);
  assert.equal(draft.costSummary.totalLimitMinor, 500);
  assert.equal(draft.costSummary.exceedsBudget, false);
  const piDraftSlot = draft.slots.find((s) => s.employeeId === piEmp.id);
  assert.equal(piDraftSlot.estimateMinor, null);
  assert.equal(piDraftSlot.costSource, 'unknown');
  const launch=await h.request('/api/execution-control/preview',{
    path:`${baseUrl}/${draft.arena.id}/authorize`,body:{confirmed:true,snapshotHash:draft.arena.snapshotHash},
  });
  assert.equal(launch.targets.length,2);
  assert.equal(launch.targets.find(item=>item.agent===piEmp.id).cwd,join(h.dir,'data','arena-worktrees',draft.arena.id,piDraftSlot.id));
  assert.match(launch.targets.find(item=>item.agent===piEmp.id).cost,/未知/);
  assert.match(launch.targets.find(item=>item.agent===codexEmp.id).cost,/250 USD/);

  // 项目隔离：其他项目不能访问该 Arena
  await h.request(`/api/projects/${otherProject.id}/arenas/${draft.arena.id}`, undefined, 400);

  // 2. 未明确确认时禁止启动
  await h.request(`${baseUrl}/${draft.arena.id}/authorize`, { confirmed: false }, 400);

  // 只读权限下禁止启动
  await h.request('/api/permissions', { projectId: h.projectId, subject: 'apix', mode: 'read_only', version: 1 });
  await h.request(`${baseUrl}/${draft.arena.id}/authorize`, {
    confirmed: true,
    snapshotHash: draft.arena.snapshotHash,
  }, 400);
  await h.request('/api/permissions', { projectId: h.projectId, subject: 'apix', mode: 'full_access', version: 2 });

  const executors = `/api/projects/${h.projectId}/executors`;
  const pi = (await h.request(`/api/projects/${h.projectId}/workflow`)).executors.find(e=>e.id===piEmp.id);
  const revoked = await h.request(executors, {id:pi.id, version:pi.version, identity:pi.identity, authorized:false});
  const denied = await h.request(`${baseUrl}/${draft.arena.id}/authorize`, {confirmed:true, snapshotHash:draft.arena.snapshotHash}, 400);
  assert.match(denied.error, /执行器授权/);
  assert.equal((await h.request('/api/snapshot')).tasks.length, snapshot.tasks.length);
  await h.request(executors, {id:pi.id, version:revoked.version, identity:pi.identity, authorized:true});

  // 3. 明确授权并行启动
  await h.request(`${baseUrl}/${draft.arena.id}/authorize`, {
    confirmed: true,
    snapshotHash: draft.arena.snapshotHash,
  });

  // 等待两个方案执行完成
  let current;
  const deadline = Date.now() + 25000;
  while (Date.now() < deadline) {
    current = await h.request(`${baseUrl}/${draft.arena.id}`);
    if (current.slots.every((s) => !['draft', 'queued', 'running'].includes(s.status))) break;
    await new Promise((r) => setTimeout(r, 250));
  }
  assert.equal(current.slots.every((s) => s.status === 'completed'), true, JSON.stringify(current.slots.map((s) => ({ label: s.label, status: s.status, error: s.error }))));

  const codexSlot = current.slots.find((s) => s.employeeId === codexEmp.id);
  const piSlot = current.slots.find((s) => s.employeeId === piEmp.id);
  assert.notEqual(codexSlot.worktreePath, piSlot.worktreePath);
  assert.equal(codexSlot.filesAdded, 1);
  assert.equal(codexSlot.filesModified, 1);
  assert.equal(codexSlot.costReported, false); // 未报告费用保持未知
  assert.equal(piSlot.costReported, false);
  assert.equal(piSlot.inputTokens, null); // 未报告 token 保持未知

  // 主仓库此时不应被任何方案修改
  assert.equal(await readFile(join(h.project, 'solution.js'), 'utf8'), 'export const answer = -1;\n');

  // 4. 运行统一测试
  const testUrl = `${baseUrl}/${draft.arena.id}/test`;
  const permission = { confirmed: true, snapshotHash: current.arena.snapshotHash };
  assert.deepEqual(current.recommendation.slotIds, []);
  await h.request(testUrl, {}, 400);
  await h.request(testUrl, { ...permission, snapshotHash: 'wrong' }, 400);
  await h.request(testUrl, { ...permission, testCommand: 'node other.js' }, 400);
  await h.request(testUrl, { ...permission, slotId: 'foreign' }, 400);
  await h.request(`/api/projects/${otherProject.id}/arenas/${draft.arena.id}/test`, permission, 400);
  await h.request('/api/permissions', { projectId: h.projectId, subject: 'apix', mode: 'read_only', version: 3 });
  await h.request(testUrl, permission, 400);
  await h.request('/api/permissions', { projectId: h.projectId, subject: 'apix', mode: 'full_access', version: 4 });
  assert.ok((await h.request(`${baseUrl}/${draft.arena.id}`)).slots.every((s) => !s.results.length));
  const tested = await h.request(testUrl, permission);
  const testedCodex = tested.slots.find((s) => s.id === codexSlot.id);
  const testedPi = tested.slots.find((s) => s.id === piSlot.id);
  assert.equal(testedCodex.testStatus, 'passed');
  assert.equal(testedCodex.testExitCode, 0);
  assert.equal(testedPi.testStatus, 'failed');
  assert.equal(testedPi.testExitCode, 1);

  assert.deepEqual(tested.recommendation.slotIds, [codexSlot.id]);
  assert.deepEqual(testedPi.results.map((r) => r.exitCode), [1, 0]);
  assert.match(testedPi.results[0].output, /expected answer/);
  assert.ok(testedCodex.results.every((r) => Number.isFinite(r.durationMs)));
  await writeFile(join(piSlot.worktreePath, 'solution.js'), 'export const answer = 42;\n');
  const stale = await h.request(`${baseUrl}/${draft.arena.id}`);
  assert.equal(stale.slots[1].testStatus, 'stale');
  assert.deepEqual(stale.recommendation.slotIds, []);
  await writeFile(join(piSlot.worktreePath, 'solution.js'), 'export const answer = 0; // pi-fail\n');

  // 5. 获取真实 Diff
  const diffA = await h.request(`${baseUrl}/${draft.arena.id}/slots/${codexSlot.id}/diff`);
  assert.match(diffA.patch, /answer = 42/);
  const diffB = await h.request(`${baseUrl}/${draft.arena.id}/slots/${piSlot.id}/diff`);
  assert.match(diffB.patch, /answer = 0/);

  // 保留取消方案的真实工作树，另外两个方案仍能批量检查。
  const arenaUrl = baseUrl + '/' + draft.arena.id;
  const pending = await h.request(arenaUrl + '/synthesize', {
    employeeId: codexEmp.id, sourceSlotIds: [codexSlot.id], instruction: '等待取消', confirmed: true,
  });
  const cancelledId = pending.slots[2].id;
  let stopped = await h.request(arenaUrl + '/cancel', {});
  const stopDeadline = Date.now() + 20000;
  while (stopped.slots[2].status !== 'cancelled' && Date.now() < stopDeadline) {
    await new Promise((resolve) => setTimeout(resolve, 250));
    stopped = await h.request(arenaUrl);
  }
  assert.deepEqual(stopped.slots.map((s) => s.status), ['completed', 'completed', 'cancelled']);
  assert.ok(stopped.slots[2].worktreePath);
  const batch = { confirmed: true, snapshotHash: stopped.arena.snapshotHash };
  await h.request(testUrl, { ...batch, slotId: cancelledId }, 400);
  await h.request(testUrl, { ...batch, slotId: '' }, 400);
  const rerun = await h.request(testUrl, batch);
  assert.deepEqual(rerun.skipped, [{ slotId: cancelledId, reason: 'cancelled' }]);
  assert.deepEqual(rerun.slots.map((s) => s.results.length), [2, 2, 0]);
  assert.ok(rerun.slots.slice(0, 2).every((s, i) => s.testedAt !== tested.slots[i].testedAt));
  assert.deepEqual(rerun.recommendation.slotIds, [codexSlot.id]);

  // 6. 冲突保护：工作区脏时必须阻止应用
  await writeFile(join(h.project, 'dirty.txt'), 'uncommitted\n');
  const dirtyPreview = await h.request(`${baseUrl}/${draft.arena.id}/slots/${codexSlot.id}/preview-apply`, {});
  assert.equal(dirtyPreview.workingTreeDirty, true);
  assert.equal(dirtyPreview.canApply, false);
  await h.request(`${baseUrl}/${draft.arena.id}/slots/${codexSlot.id}/apply`, {
    confirmed: true,
    previewHash: dirtyPreview.previewHash,
  }, 400);
  await rm(join(h.project, 'dirty.txt'));

  // 7. 干净工作区预览并确认应用方案 A
  const cleanPreview = await h.request(`${baseUrl}/${draft.arena.id}/slots/${codexSlot.id}/preview-apply`, {});
  assert.equal(cleanPreview.canApply, true);
  await h.request(`${baseUrl}/${draft.arena.id}/slots/${codexSlot.id}/apply`, { confirmed: false }, 400);
  await h.request(`${baseUrl}/${draft.arena.id}/slots/${codexSlot.id}/apply`, { confirmed: true }, 400);
  const applied = await h.request(`${baseUrl}/${draft.arena.id}/slots/${codexSlot.id}/apply`, {
    confirmed: true,
    previewHash: cleanPreview.previewHash,
    commit: true,
  });
  assert.equal(applied.arena.status, 'applied');
  assert.ok(applied.arena.appliedCommit);
  const history = await h.request(baseUrl);
  assert.deepEqual(history.arenas[0].recommendation.slotIds, []);
  assert.equal(history.leaderboard[0].employeeId, codexEmp.id);
  assert.equal(history.leaderboard[0].wins, 1);
  assert.equal(history.arenas[0].slots[0].results.length, 2);
  assert.deepEqual((await h.request(`/api/projects/${otherProject.id}/arenas`)).leaderboard, []);
  assert.match(await readFile(join(h.project, 'solution.js'), 'utf8'), /codex-pass/);
  assert.equal((await readFile(join(h.project, 'added-a.txt'), 'utf8')).replace(/\r\n/g, '\n'), 'scheme-a\n');

  // 8. 让指定 Agent 综合方案 A 与 B
  const synthStarted = await h.request(`${baseUrl}/${draft.arena.id}/synthesize`, {
    employeeId: codexEmp.id,
    sourceSlotIds: [codexSlot.id, piSlot.id],
    instruction: '合并最优结果并写入 synth-proof.txt',
    confirmed: true,
  });
  const synthSlot = synthStarted.slots.find((s) => s.role === 'synthesizer' && s.id !== cancelledId);
  assert.ok(synthSlot);

  let synthDone;
  const synthDeadline = Date.now() + 20000;
  while (Date.now() < synthDeadline) {
    synthDone = await h.request(`${baseUrl}/${draft.arena.id}`);
    const s = synthDone.slots.find((item) => item.id === synthSlot.id);
    if (!['draft', 'queued', 'running'].includes(s.status)) break;
    await new Promise((r) => setTimeout(r, 250));
  }
  const finalSynth = synthDone.slots.find((item) => item.id === synthSlot.id);
  assert.equal(finalSynth.status, 'completed');
  const synthDiff = await h.request(`${baseUrl}/${draft.arena.id}/slots/${finalSynth.id}/diff`);
  assert.match(synthDiff.patch, /synthesized/);
  assert.match(synthDiff.patch, /from-codex-synth/);
});
