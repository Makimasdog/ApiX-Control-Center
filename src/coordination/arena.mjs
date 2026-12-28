/**
 * arena.mjs - Arena 并行多方案比较服务
 *
 * 核心能力：
 *   1. 草稿与预检（createArena）：针对同一需求为多个 Agent 生成隔离方案草稿，展示各自预估费用/未知项与总上限，不提前启动。
 *   2. 明确授权并行执行（authorizeAndStart）：校验确认标记、快照哈希与项目权限，为每个方案创建独立 Git worktree 并复用原任务调度/启动链路。
 *   3. 真实指标同步（syncArena）：从 tasks/runs/apix_run_usage/scheduling_reservations 与隔离工作树临时索引读取真实状态、耗时、Token、已报告费用、文件增删与 Diff 指纹，绝不伪造数据。
 *   4. 统一测试（runUnifiedTests）：在各方案隔离工作树中以相同安全命令执行测试，记录真实退出码、耗时与输出摘要。
 *   5. 预览与冲突保护应用（previewApply / applySlot）：只读检查脏工作区、分支漂移与 patch 冲突，经确认与预览哈希校验后应用到当前分支。
 *   6. 方案综合（synthesize）：允许指定 Agent 在新隔离工作树中基于所选方案真实 Diff 与测试结果生成综合方案。
 */
import { createHash, randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, realpathSync, unlinkSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { git } from '../projects/git.mjs';

const MAX_PROMPT_LENGTH = 20000;
const MAX_SLOTS = 6;
const MAX_PATCH_BYTES = 120000;
const MAX_TEST_OUTPUT_BYTES = 16000;
const DEFAULT_TEST_TIMEOUT_MS = 60000;
const TERMINAL_TASK_STATUSES = new Set(['completed', 'accepted', 'failed', 'cancelled', 'rejected', 'unknown', 'needs_revision', 'blocked']);
const ALLOWED_TEST_EXECUTABLES = new Set(['node', 'npm', 'npx', 'pnpm', 'bun', 'python', 'python3']);
const SHELL_META_RX = /[;&|<>`$\r\n]/;

const real = realpathSync.native;
const cleanGitEnv = () => {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key)));
  return { ...env, GIT_TERMINAL_PROMPT: '0', GIT_ALLOW_PROTOCOL: '' };
};
const runGit = (cwd, args, options = {}) => git(
  cwd,
  ['--no-optional-locks', '-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null', ...args],
  { env: { ...cleanGitEnv(), ...(options.env ?? {}) }, timeout: options.timeout ?? 20000, input: options.input },
);

const parts = (value) => value.split('\0').filter(Boolean);
const sha256 = (value) => createHash('sha256').update(value).digest('hex');

function normalizeInteger(value, name, max = 1_000_000_000) {
  if (value === undefined || value === null || value === '') return null;
  const num = Number(value);
  if (!Number.isSafeInteger(num) || num < 0 || num > max) throw new Error(`${name} 必须为非负整数`);
  return num;
}

function normalizeCurrency(value) {
  if (value === undefined || value === null || value === '') return null;
  const code = String(value).trim().toUpperCase();
  if (!/^[A-Z]{3}$/.test(code)) throw new Error('币种必须为三位大写代码（如 USD、CNY）');
  return code;
}

function parseSafeTestCommand(raw) {
  if (raw === undefined || raw === null) return null;
  const text = String(raw).trim();
  if (!text) return null;
  if (text.length > 300 || SHELL_META_RX.test(text)) {
    throw new Error('统一测试命令不支持管道、重定向或链式符号');
  }
  const tokens = [];
  const regex = /"([^"]*)"|'([^']*)'|(\S+)/g;
  let match;
  while ((match = regex.exec(text)) !== null) {
    tokens.push(match[1] ?? match[2] ?? match[3]);
  }
  if (!tokens.length) return null;
  const executable = tokens[0].toLowerCase();
  if (!ALLOWED_TEST_EXECUTABLES.has(executable)) {
    throw new Error(`统一测试命令仅允许：${[...ALLOWED_TEST_EXECUTABLES].join(', ')}`);
  }
  return { raw: text, executable: tokens[0], args: tokens.slice(1) };
}

function executeTestCommand(parsed, cwd, timeoutMs = DEFAULT_TEST_TIMEOUT_MS) {
  return new Promise((resolvePromise) => {
    const start = Date.now();
    let executable = parsed.executable;
    if (executable.toLowerCase() === 'node') {
      executable = process.execPath;
    } else if (process.platform === 'win32' && ['npm', 'npx', 'pnpm'].includes(executable.toLowerCase())) {
      executable = `${executable}.cmd`;
    }
    try {
      execFile(
        executable,
        parsed.args,
        { cwd, encoding: 'utf8', timeout: timeoutMs, maxBuffer: 2 * 1024 * 1024, windowsHide: true, shell: false },
        (error, stdout = '', stderr = '') => {
          const durationMs = Date.now() - start;
          const combined = [stdout, stderr].filter(Boolean).join('\n').trim();
          const output = combined.length > MAX_TEST_OUTPUT_BYTES
            ? `${combined.slice(0, MAX_TEST_OUTPUT_BYTES)}\n...(已截断，共 ${combined.length} 字符)`
            : combined;
          if (!error) {
            resolvePromise({ status: 'passed', exitCode: 0, durationMs, output });
          } else if (typeof error.code === 'number') {
            resolvePromise({ status: 'failed', exitCode: error.code, durationMs, output: output || error.message });
          } else {
            resolvePromise({ status: 'error', exitCode: null, durationMs, output: output || error.message });
          }
        },
      );
    } catch (error) {
      resolvePromise({ status: 'error', exitCode: null, durationMs: Date.now() - start, output: error instanceof Error ? error.message : String(error) });
    }
  });
}

function safeSlug(text) {
  const cleaned = String(text ?? 'agent').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 20);
  return cleaned || 'agent';
}

function buildSnapshotHash(arena, slots) {
  return sha256(JSON.stringify({
    arenaId: arena.id,
    projectId: arena.project_id,
    prompt: arena.prompt,
    baseSha: arena.base_sha,
    testCommand: arena.test_command ?? null,
    checks: arena.checks,
    budgetCurrency: arena.budget_currency ?? null,
    budgetTotalLimitMinor: arena.budget_total_limit_minor ?? null,
    slots: slots.map((s) => ({
      id: s.id,
      employeeId: s.employee_id,
      role: s.role,
      estimateMinor: s.estimate_minor ?? null,
      currency: s.currency ?? null,
      costSource: s.cost_source,
    })),
  }));
}

function buildCostSummary(slots, budgetCurrency, budgetTotalLimitMinor) {
  const knownByCurrency = {};
  let unknownCount = 0;
  for (const slot of slots) {
    if (slot.estimate_minor === null || slot.estimate_minor === undefined || !slot.currency) {
      unknownCount++;
      continue;
    }
    knownByCurrency[slot.currency] = (knownByCurrency[slot.currency] ?? 0) + slot.estimate_minor;
  }
  const currencies = Object.keys(knownByCurrency);
  const matchingKnownTotal = budgetCurrency ? (knownByCurrency[budgetCurrency] ?? 0) : (currencies.length === 1 ? knownByCurrency[currencies[0]] : null);
  const exceedsBudget = budgetTotalLimitMinor !== null && matchingKnownTotal !== null && matchingKnownTotal > budgetTotalLimitMinor;
  const mixedCurrency = budgetCurrency
    ? currencies.some((c) => c !== budgetCurrency)
    : currencies.length > 1;
  return {
    knownByCurrency,
    unknownCount,
    totalSlots: slots.length,
    currency: budgetCurrency ?? (currencies.length === 1 ? currencies[0] : null),
    knownTotalMinor: matchingKnownTotal,
    totalLimitMinor: budgetTotalLimitMinor,
    exceedsBudget,
    mixedCurrency,
  };
}

export function compareArenaSlots(slots) {
  const candidates = slots.filter((s) => ['completed', 'applied'].includes(s.status));
  const abstain = (reason) => ({ slotIds: [], reason });
  if (slots.some((s) => ['queued', 'running', 'draft'].includes(s.status)) || candidates.length < 2) {
    return abstain('等待至少两个完成的方案，且本轮全部结束。');
  }
  if (candidates.some((s) => !s.diffFingerprint || !['passed', 'failed'].includes(s.testStatus))) {
    return abstain('检查缺失、已过期或执行异常，请核对工作树并重新运行统一检查。');
  }
  let best = candidates.filter((s) => s.testStatus === 'passed' && s.filesAdded + s.filesModified + s.filesDeleted > 0);
  if (!best.length) return abstain('没有同时满足全部检查通过且有文件改动的方案。');
  const reasons = [`${best.length}/${candidates.length} 个完成方案通过全部检查且有改动`];
  const sameCurrency = best.every((s) => s.reportedCurrency && s.reportedCurrency === best[0].reportedCurrency && s.reportedCostMinor != null);
  if (!sameCurrency) reasons.push('费用缺失或币种不同，跳过费用');
  const criteria = [
    ...(sameCurrency ? [['已报告费用（最小单位）', (s) => s.reportedCostMinor]] : []),
    ['运行耗时（ms）', (s) => s.durationMs],
    ['增删总行数', (s) => s.linesAdded + s.linesDeleted],
    ['涉及文件数', (s) => s.filesAdded + s.filesModified + s.filesDeleted],
  ];
  for (const [name, value] of criteria) {
    if (best.length === 1) break;
    const values = best.map(value);
    if (!values.every(Number.isFinite)) { reasons.push(`${name}缺失，跳过`); continue; }
    const minimum = Math.min(...values);
    best = best.filter((s) => value(s) === minimum);
    reasons.push(`${name}最低为 ${minimum}`);
  }
  return { slotIds: best.map((s) => s.id), reason: reasons.join('，') };
}

export function createArenaService(
  { db, row, rows, now },
  {
    globalStop,
    project,
    permissions,
    scheduling,
    executionControl,
    runBackendAvailable, executorPolicy,
    dataDir,
    launch,
    stopRun,
    pumpTasks,
    recordTask,
    recordEvent,
  },
) {
  const arenaWorktreeRoot = resolve(dataDir, 'arena-worktrees');
  const indexDir = resolve(dataDir, 'inspection-indexes');
  mkdirSync(arenaWorktreeRoot, { recursive: true });
  mkdirSync(indexDir, { recursive: true });

  function getEmployee(employeeId) {
    return row('SELECT id,name,runtime,role,enabled,deleted_at FROM employees WHERE id=? AND deleted_at IS NULL', employeeId);
  }

  async function requireGitRepo(projectPath) {
    try {
      const root = (await runGit(projectPath, ['rev-parse', '--show-toplevel'])).trim();
      if (real(root) !== real(projectPath)) throw new Error('项目必须是 Git 仓库根目录');
      const headSha = (await runGit(projectPath, ['rev-parse', 'HEAD'])).trim();
      const branch = (await runGit(projectPath, ['rev-parse', '--abbrev-ref', 'HEAD'])).trim();
      const commonDir = real(resolve(projectPath, (await runGit(projectPath, ['rev-parse', '--git-common-dir'])).trim()));
      return { root: real(root), headSha, branch: branch === 'HEAD' ? null : branch, commonDir };
    } catch (error) {
      throw new Error(`项目必须是已有至少一次提交的 Git 仓库根目录：${error instanceof Error ? error.message : String(error)}`);
    }
  }

  function assertArenaBelongs(projectId, arenaId) {
    project(projectId);
    const arena = row('SELECT * FROM arenas WHERE id=? AND project_id=?', arenaId, projectId);
    if (!arena) throw new Error('Arena 比较记录不存在或不属于当前项目');
    arena.checks = JSON.parse(row('SELECT commands_json FROM arena_checks WHERE arena_id=?', arena.id)?.commands_json ?? '[]');
    return arena;
  }

  function assertSlotBelongs(arenaId, slotId) {
    const slot = row('SELECT * FROM arena_slots WHERE id=? AND arena_id=?', slotId, arenaId);
    if (!slot) throw new Error('Arena 方案不存在');
    return slot;
  }

  function isArenaWorktree(task) {
    if (!task?.id || !task?.workspace_path) return false;
    const slot = row('SELECT worktree_path FROM arena_slots WHERE task_id=?', task.id);
    if (!slot?.worktree_path) return false;
    return resolve(slot.worktree_path) === resolve(task.workspace_path) && existsSync(slot.worktree_path);
  }

  function assertArenaExecution(task) {
    if (!task?.id || task.plan_id || !task.workspace_path) return false;
    const slot = row('SELECT s.worktree_path,a.project_id,a.authorized_at FROM arena_slots s JOIN arenas a ON a.id=s.arena_id WHERE s.task_id=?', task.id);
    if (!slot?.authorized_at || slot.project_id !== task.project_id || resolve(slot.worktree_path ?? '') !== resolve(task.workspace_path)) return false;
    const approval = row("SELECT target_path,prompt_hash FROM approvals WHERE task_id=? AND action='arena-start-agent' AND status='approved' ORDER BY rowid DESC LIMIT 1", task.id);
    if (!approval || resolve(approval.target_path ?? '') !== resolve(task.workspace_path) || approval.prompt_hash !== sha256(task.prompt)) return false;
    if (permissions.decision(task.project_id, task.employee_id) === 'deny') throw new Error('项目或 Agent 的授权已变为只读');
    return true;
  }

  async function computeWorktreeDiff(slot, { includePatch = true, file = '' } = {}) {
    if (!slot.worktree_path || !existsSync(slot.worktree_path)) {
      return { files: [], patch: '', truncated: false, fingerprint: null, headSha: slot.head_sha ?? null, filesAdded: 0, filesModified: 0, filesDeleted: 0, linesAdded: 0, linesDeleted: 0 };
    }
    const wt = real(slot.worktree_path);
    const headSha = (await runGit(wt, ['rev-parse', 'HEAD'])).trim();
    const indexPath = join(indexDir, `arena-${randomUUID()}`);
    const env = { GIT_INDEX_FILE: indexPath, GIT_LITERAL_PATHSPECS: '1' };
    try {
      await runGit(wt, ['read-tree', headSha], { env });
      const dirtyFiles = [...new Set([
        ...parts(await runGit(wt, ['ls-files', '-z', '--modified', '--deleted', '--others', '--exclude-standard'])),
        ...parts(await runGit(wt, ['diff', '--cached', '--name-only', '-z', headSha])),
      ])];
      if (dirtyFiles.length) {
        await runGit(wt, ['add', '--pathspec-from-file=-', '--pathspec-file-nul'], { env, input: `${dirtyFiles.join('\0')}\0` });
      }
      const tree = (await runGit(wt, ['write-tree'], { env })).trim();
      const fingerprint = sha256(`${slot.base_sha}:${tree}`);

      const nameStatusRaw = await runGit(wt, ['diff', '--name-status', '-z', slot.base_sha, tree]);
      const statusTokens = parts(nameStatusRaw);
      const statusMap = new Map();
      let filesAdded = 0;
      let filesModified = 0;
      let filesDeleted = 0;
      for (let i = 0; i < statusTokens.length; i++) {
        const code = statusTokens[i];
        const statusLetter = code[0];
        if (statusLetter === 'R' || statusLetter === 'C') {
          i += 1;
          const newPath = statusTokens[++i];
          if (newPath) statusMap.set(newPath, statusLetter);
          filesModified++;
        } else {
          const path = statusTokens[++i];
          if (!path) continue;
          statusMap.set(path, statusLetter);
          if (statusLetter === 'A') filesAdded++;
          else if (statusLetter === 'D') filesDeleted++;
          else filesModified++;
        }
      }

      const numstatRaw = await runGit(wt, ['diff', '--numstat', '-z', slot.base_sha, tree]);
      const numstatTokens = numstatRaw.split('\0').filter((t) => t.length > 0);
      const files = [];
      let linesAdded = 0;
      let linesDeleted = 0;
      for (let i = 0; i < numstatTokens.length; i++) {
        const match = numstatTokens[i].match(/^(\d+|-)\t(\d+|-)\t(.*)$/s);
        if (!match) continue;
        const added = match[1] === '-' ? 0 : Number(match[1]);
        const deleted = match[2] === '-' ? 0 : Number(match[2]);
        // --numstat -z 对重命名依次返回空路径、旧路径和新路径。
        const path = match[3] || numstatTokens[i += 2];
        linesAdded += added;
        linesDeleted += deleted;
        files.push({ path, status: statusMap.get(path) ?? 'M', added, deleted });
      }

      let patch = '';
      let truncated = false;
      if (includePatch) {
        const diffArgs = ['diff', '--binary', slot.base_sha, tree];
        if (file) diffArgs.push('--', file);
        const fullPatch = await runGit(wt, diffArgs);
        truncated = fullPatch.length > MAX_PATCH_BYTES;
        patch = truncated ? fullPatch.slice(0, MAX_PATCH_BYTES) : fullPatch;
      }

      return { files, patch, truncated, fingerprint, headSha, filesAdded, filesModified, filesDeleted, linesAdded, linesDeleted };
    } finally {
      for (const p of [indexPath, `${indexPath}.lock`]) {
        if (existsSync(p)) unlinkSync(p);
      }
    }
  }

  function hydrateSlot(slot) {
    const evidence = row('SELECT * FROM arena_check_results WHERE slot_id=?', slot.id);
    const stale = evidence ? evidence.fingerprint !== slot.diff_fingerprint : ['passed','failed','error'].includes(slot.test_status);
    const employee = getEmployee(slot.employee_id);
    const task = slot.task_id ? row('SELECT id,status,result,created_at,updated_at FROM tasks WHERE id=?', slot.task_id) : null;
    const latestRun = slot.task_id ? row('SELECT id,status,started_at,ended_at,exit_code FROM runs WHERE task_id=? ORDER BY rowid DESC LIMIT 1', slot.task_id) : null;
    const usage = latestRun ? row('SELECT input_tokens,output_tokens,cached_tokens,source FROM apix_run_usage WHERE run_id=?', latestRun.id) : null;
    const reservation = latestRun
      ? row('SELECT state,amount,actual,currency FROM scheduling_reservations WHERE id=?', latestRun.id)
      : null;
    const permDecision = permissions.decision(row('SELECT project_id FROM arenas WHERE id=?', slot.arena_id).project_id, slot.employee_id);
    const available = employee ? Boolean(employee.enabled && runBackendAvailable(employee.runtime, employee.id)) : false;
    return {
      id: slot.id,
      arenaId: slot.arena_id,
      ordinal: slot.ordinal,
      employeeId: slot.employee_id,
      employeeName: employee?.name ?? slot.employee_id,
      runtime: employee?.runtime ?? 'unknown',
      available,
      permissionDecision: permDecision,
      label: slot.label,
      role: slot.role,
      branchName: slot.branch_name,
      worktreePath: slot.worktree_path,
      baseSha: slot.base_sha,
      taskId: slot.task_id,
      runId: latestRun?.id ?? null,
      status: slot.status,
      taskStatus: task?.status ?? null,
      runStatus: latestRun?.status ?? null,
      estimateMinor: slot.estimate_minor,
      currency: slot.currency,
      costSource: slot.cost_source,
      reportedCostMinor: slot.reported_cost_minor ?? (reservation?.state === 'settled' ? reservation.actual : null),
      reportedCurrency: slot.reported_currency ?? (reservation?.currency ?? null),
      costReported: (slot.reported_cost_minor ?? (reservation?.state === 'settled' ? reservation.actual : null)) !== null,
      inputTokens: slot.input_tokens ?? usage?.input_tokens ?? null,
      outputTokens: slot.output_tokens ?? usage?.output_tokens ?? null,
      durationMs: slot.duration_ms,
      filesAdded: slot.files_added,
      filesModified: slot.files_modified,
      filesDeleted: slot.files_deleted,
      linesAdded: slot.lines_added,
      linesDeleted: slot.lines_deleted,
      testStatus: stale ? 'stale' : slot.test_status,
      testedAt: evidence?.tested_at ?? null,
      results: evidence ? JSON.parse(evidence.results_json) : [],
      testExitCode: slot.test_exit_code,
      testDurationMs: slot.test_duration_ms,
      testOutput: slot.test_output,
      headSha: slot.head_sha,
      diffFingerprint: slot.diff_fingerprint,
      error: slot.error,
      startedAt: slot.started_at,
      endedAt: slot.ended_at,
      createdAt: slot.created_at,
      updatedAt: slot.updated_at,
    };
  }

  function hydrateArena(arena, history = false) {
    const rawSlots = rows('SELECT * FROM arena_slots WHERE arena_id=? ORDER BY ordinal ASC', arena.id);
    const slots = rawSlots.map(hydrateSlot);
    const costSummary = buildCostSummary(rawSlots, arena.budget_currency, arena.budget_total_limit_minor);
    const snapshotHash = buildSnapshotHash(arena, rawSlots);
    const perm = permissions.get(arena.project_id);
    return {
      arena: {
        id: arena.id,
        projectId: arena.project_id,
        prompt: arena.prompt,
        baseSha: arena.base_sha,
        baseBranch: arena.base_branch,
        testCommand: arena.test_command,
        checks: arena.checks,
        budgetCurrency: arena.budget_currency,
        budgetTotalLimitMinor: arena.budget_total_limit_minor,
        status: arena.status,
        authorizedAt: arena.authorized_at,
        authorizedSnapshot: arena.authorized_snapshot_json ? JSON.parse(arena.authorized_snapshot_json) : null,
        selectedSlotId: arena.selected_slot_id,
        appliedCommit: arena.applied_commit,
        appliedAt: arena.applied_at,
        snapshotHash,
        createdAt: arena.created_at,
        updatedAt: arena.updated_at,
      },
      slots,
      recommendation: history ? { slotIds: [], reason: '历史快照，刷新核对工作树后再推荐。' } : compareArenaSlots(slots),
      costSummary,
      permissions: {
        mode: perm.mode,
        canWrite: perm.mode === 'full_access',
      },
    };
  }

  function resolveEstimate(employeeId, override, defaultCurrency) {
    const profile = scheduling.profile(employeeId);
    if (override && override.estimateMinor !== undefined && override.estimateMinor !== null && override.estimateMinor !== '') {
      return {
        estimateMinor: normalizeInteger(override.estimateMinor, '方案费用上限'),
        currency: normalizeCurrency(override.currency ?? defaultCurrency ?? profile.pricing?.currency ?? 'USD'),
        costSource: 'user_estimate',
      };
    }
    if (profile.pricing && profile.pricing.model === profile.model) {
      return {
        estimateMinor: null,
        currency: profile.pricing.currency,
        costSource: 'unknown',
      };
    }
    return { estimateMinor: null, currency: defaultCurrency ?? null, costSource: 'unknown' };
  }

  async function createArena(projectId, input = {}) {
    const proj = project(projectId);
    const prompt = String(input.prompt ?? '').trim();
    if (!prompt || prompt.length > MAX_PROMPT_LENGTH) {
      throw new Error(`请输入需求内容（1–${MAX_PROMPT_LENGTH} 字符）`);
    }
    const employeeIds = Array.isArray(input.employeeIds)
      ? [...new Set(input.employeeIds.map((id) => String(id).trim()).filter(Boolean))]
      : [];
    if (employeeIds.length < 2 || employeeIds.length > MAX_SLOTS) {
      throw new Error(`请选择 2–${MAX_SLOTS} 个不同的 Agent 方案`);
    }
    for (const empId of employeeIds) {
      const emp = getEmployee(empId);
      if (!emp || !emp.enabled) throw new Error(`员工不可用：${empId}`);
    }
    const parsedTest = parseSafeTestCommand(input.testCommand);
    const commands = input.checks ?? [];
    if (!Array.isArray(commands) || commands.length > 4) throw new Error('项目检查最多 4 条');
    const checks = commands.map((command) => {
      const parsed = typeof command === 'string' && parseSafeTestCommand(command);
      if (!parsed) throw new Error('检查命令不能为空');
      return parsed.raw;
    });
    if (new Set([parsedTest?.raw, ...checks]).size !== checks.length + 1) throw new Error('检查命令重复');
    const budgetCurrency = normalizeCurrency(input.currency);
    const budgetTotalLimitMinor = normalizeInteger(input.totalLimitMinor, '总费用上限');
    if (budgetTotalLimitMinor !== null && !budgetCurrency) {
      throw new Error('设置总费用上限时必须指定币种');
    }

    const repo = await requireGitRepo(proj.path);
    const arenaId = randomUUID();
    const shortId = arenaId.slice(0, 8);
    const stamp = now();
    const slotEstimates = (input.slotEstimates && typeof input.slotEstimates === 'object') ? input.slotEstimates : {};

    db.exec('BEGIN');
    try {
      db.prepare(`INSERT INTO arenas(id,project_id,prompt,base_sha,base_branch,test_command,budget_currency,budget_total_limit_minor,status,created_at,updated_at)
        VALUES (?,?,?,?,?,?,?,?,?,?,?)`).run(
        arenaId, projectId, prompt, repo.headSha, repo.branch, parsedTest?.raw ?? null,
        budgetCurrency, budgetTotalLimitMinor, 'draft', stamp, stamp,
      );
      db.prepare('INSERT INTO arena_checks(arena_id,commands_json) VALUES (?,?)').run(arenaId, JSON.stringify(checks));
      employeeIds.forEach((empId, index) => {
        const emp = getEmployee(empId);
        const ordinal = index + 1;
        const slotId = randomUUID();
        const label = `方案 ${String.fromCharCode(64 + ordinal)}`;
        const branchName = `apix/arena/${shortId}/${ordinal}-${safeSlug(emp.runtime)}`;
        const est = resolveEstimate(empId, slotEstimates[empId], budgetCurrency);
        db.prepare(`INSERT INTO arena_slots(id,arena_id,ordinal,employee_id,label,role,branch_name,base_sha,status,estimate_minor,currency,cost_source,test_status,created_at,updated_at)
          VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
          slotId, arenaId, ordinal, empId, label, 'candidate', branchName, repo.headSha,
          'draft', est.estimateMinor, est.currency, est.costSource, parsedTest || checks.length ? 'pending' : 'skipped', stamp, stamp,
        );
      });
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }

    const created = assertArenaBelongs(projectId, arenaId);
    return hydrateArena(created);
  }

  async function spawnSlotTask(arena, slot, promptText, repo, revision) {
    const emp = getEmployee(slot.employee_id);
    if (!emp || !emp.enabled || !runBackendAvailable(emp.runtime, emp.id)) {
      throw new Error(`员工 ${emp?.name ?? slot.employee_id} 当前不可用`);
    }
    const permDecision = permissions.decision(arena.project_id, emp.id);
    if (permDecision === 'deny') {
      throw new Error(`员工 ${emp.name} 在当前项目没有执行权限（只读）`);
    }

    const wtDir = join(arenaWorktreeRoot, arena.id, slot.id);
    mkdirSync(join(arenaWorktreeRoot, arena.id), { recursive: true });
    await runGit(repo.root, ['worktree', 'add', '-b', slot.branch_name, '--', wtDir, arena.base_sha]);

    if (globalStop?.state().revision !== revision) throw new Error('全局调度状态已改变，请重新确认');
    const taskId = randomUUID();
    const approvalId = randomUUID();
    const stamp = now();
    const promptHash = sha256(promptText);
    const waitingReason = executionControl.admission({
      id: taskId,
      project_id: arena.project_id,
      employee_id: emp.id,
      runtime: emp.runtime,
    });
    const initialStatus = waitingReason ? 'queued' : 'queued';

    db.exec('BEGIN');
    try {
      db.prepare(`INSERT INTO tasks(id,project_id,runtime,prompt,status,created_at,updated_at,employee_id,workspace_path,input_commit,queue_reason)
        VALUES (?,?,?,?,?,?,?,?,?,?,?)`).run(
        taskId, arena.project_id, emp.runtime, promptText, initialStatus, stamp, stamp,
        emp.id, wtDir, arena.base_sha, waitingReason ?? null,
      );
      db.prepare(`INSERT INTO approvals(id,task_id,action,status,created_at,resolved_at,target_path,prompt_hash)
        VALUES (?,?,?,?,?,?,?,?)`).run(
        approvalId, taskId, 'arena-start-agent', 'approved', stamp, stamp, wtDir, promptHash,
      );
      db.prepare(`INSERT INTO workspaces(id,task_id,path,kind,status,created_at,base_sha,common_dir)
        VALUES (?,?,?,?,?,?,?,?)`).run(
        randomUUID(), taskId, wtDir, 'git-worktree', 'ready', stamp, arena.base_sha, repo.commonDir,
      );
      db.prepare(`UPDATE arena_slots SET worktree_path=?,task_id=?,status=?,started_at=?,updated_at=?,error=NULL WHERE id=?`).run(
        wtDir, taskId, waitingReason ? 'queued' : 'running', stamp, stamp, slot.id,
      );
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }

    recordTask(taskId, 'task.status_changed', { status: 'queued', reason: 'arena-authorized', arenaId: arena.id, slotId: slot.id });

    if (!waitingReason) {
      try {
        const taskRow = row('SELECT * FROM tasks WHERE id=?', taskId);
        await launch(taskRow);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        db.prepare('UPDATE tasks SET status=?,result=?,updated_at=? WHERE id=?').run('failed', message, now(), taskId);
        db.prepare('UPDATE arena_slots SET status=?,error=?,ended_at=?,updated_at=? WHERE id=?').run('failed', message, now(), now(), slot.id);
        recordTask(taskId, 'task.launch_failed', { error: message, status: 'failed' });
      }
    }
  }

  async function authorizeAndStart(projectId, arenaId, input = {}) {
    globalStop?.assertOpen();
    const revision = globalStop?.state().revision;
    if (input.confirmed !== true) throw new Error('必须明确确认授权后才能并行启动 Arena 方案');
    const proj = project(projectId);
    const arena = assertArenaBelongs(projectId, arenaId);
    if (arena.status !== 'draft') throw new Error(`当前 Arena 状态为 ${arena.status}，无法重复启动`);
    const perm = permissions.get(projectId);
    if (perm.mode === 'read_only') throw new Error('当前项目为只读权限，无法启动 Arena 执行');

    const rawSlots = rows('SELECT * FROM arena_slots WHERE arena_id=? ORDER BY ordinal ASC', arenaId);
    for (const slot of rawSlots) executorPolicy.assertEmployee(projectId, slot.employee_id);
    const currentHash = buildSnapshotHash(arena, rawSlots);
    if (input.snapshotHash !== currentHash) {
      throw new Error('Arena 预检快照已变化，请刷新确认后再启动');
    }

    const repo = await requireGitRepo(proj.path);
    const costSummary = buildCostSummary(rawSlots, arena.budget_currency, arena.budget_total_limit_minor);
    if (costSummary.exceedsBudget) {
      throw new Error('已知方案费用总和超过预设总上限，请调整上限或方案后重试');
    }

    const stamp = now();
    const snapshot = {
      authorizedAt: stamp,
      baseSha: arena.base_sha,
      currentHeadSha: repo.headSha,
      testCommand: arena.test_command,
      checks: arena.checks,
      costSummary,
      slots: rawSlots.map((s) => ({
        id: s.id,
        label: s.label,
        employeeId: s.employee_id,
        estimateMinor: s.estimate_minor,
        currency: s.currency,
        costSource: s.cost_source,
      })),
    };

    db.prepare(`UPDATE arenas SET status='running',authorized_at=?,authorized_snapshot_json=?,updated_at=? WHERE id=?`).run(
      stamp, JSON.stringify(snapshot), stamp, arenaId,
    );
    recordEvent?.(projectId, 'arena.authorized', { arenaId, slotCount: rawSlots.length, costSummary });

    await Promise.allSettled(rawSlots.map(async (slot) => {
      try {
        await spawnSlotTask(arena, slot, arena.prompt, repo, revision);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        db.prepare('UPDATE arena_slots SET status=?,error=?,ended_at=?,updated_at=? WHERE id=?').run(
          'failed', message, now(), now(), slot.id,
        );
      }
    }));

    try { pumpTasks?.(); } catch { /* 调度器会在下轮继续检查队列 */ }
    return syncArena(projectId, arenaId);
  }

  async function syncArena(projectId, arenaId) {
    const arena = assertArenaBelongs(projectId, arenaId);
    const rawSlots = rows('SELECT * FROM arena_slots WHERE arena_id=? ORDER BY ordinal ASC', arenaId);
    let anyActive = false;
    let completedCount = 0;
    let failedCount = 0;

    for (const slot of rawSlots) {
      if (slot.status === 'draft') continue;
      const task = slot.task_id ? row('SELECT * FROM tasks WHERE id=?', slot.task_id) : null;
      const latestRun = slot.task_id ? row('SELECT * FROM runs WHERE task_id=? ORDER BY rowid DESC LIMIT 1', slot.task_id) : null;
      const usage = latestRun ? row('SELECT input_tokens,output_tokens FROM apix_run_usage WHERE run_id=?', latestRun.id) : null;
      const reservation = latestRun ? row('SELECT state,actual,currency FROM scheduling_reservations WHERE id=?', latestRun.id) : null;

      let nextStatus = slot.status;
      if (task && slot.status !== 'applied') {
        if (task.status === 'completed' || task.status === 'accepted') nextStatus = 'completed';
        else if (task.status === 'failed' || task.status === 'rejected' || task.status === 'blocked') nextStatus = 'failed';
        else if (task.status === 'cancelled') nextStatus = 'cancelled';
        else if (task.status === 'unknown') nextStatus = 'unknown';
        else if (task.status === 'queued') nextStatus = 'queued';
        else if (task.status === 'running' || task.status === 'stopping') nextStatus = 'running';
      }

      let durationMs = null;
      const startedAt = latestRun?.started_at ?? slot.started_at;
      const endedAt = latestRun?.ended_at ?? (TERMINAL_TASK_STATUSES.has(nextStatus) ? (slot.ended_at ?? now()) : null);
      if (latestRun?.started_at) {
        const end = latestRun.ended_at ? Date.parse(latestRun.ended_at) : nextStatus === 'running' ? Date.now() : NaN;
        const elapsed = end - Date.parse(latestRun.started_at);
        if (elapsed >= 0) durationMs = elapsed;
      }

      const inputTokens = usage?.input_tokens ?? null;
      const outputTokens = usage?.output_tokens ?? null;
      const reportedCostMinor = reservation?.state === 'settled' ? reservation.actual : null;
      const reportedCurrency = reservation?.state === 'settled' ? reservation.currency : null;
      const error = nextStatus === 'failed' ? (slot.error ?? task?.result?.slice(0, 500) ?? null) : slot.error;

      let diffMeta = {
        filesAdded: slot.files_added,
        filesModified: slot.files_modified,
        filesDeleted: slot.files_deleted,
        linesAdded: slot.lines_added,
        linesDeleted: slot.lines_deleted,
        headSha: slot.head_sha,
        fingerprint: null,
      };
      if (slot.worktree_path && existsSync(slot.worktree_path) && (TERMINAL_TASK_STATUSES.has(nextStatus) || ['running','applied'].includes(nextStatus))) {
        try {
          diffMeta = await computeWorktreeDiff(slot, { includePatch: false });
        } catch { /* 不能核实指纹时不采信历史成绩 */ }
      }

      db.prepare(`UPDATE arena_slots SET
        status=?,duration_ms=?,input_tokens=?,output_tokens=?,reported_cost_minor=?,reported_currency=?,
        files_added=?,files_modified=?,files_deleted=?,lines_added=?,lines_deleted=?,
        head_sha=?,diff_fingerprint=?,error=?,started_at=?,ended_at=?,updated_at=?
        WHERE id=?`).run(
        nextStatus, durationMs, inputTokens, outputTokens, reportedCostMinor, reportedCurrency,
        diffMeta.filesAdded, diffMeta.filesModified, diffMeta.filesDeleted, diffMeta.linesAdded, diffMeta.linesDeleted,
        diffMeta.headSha, diffMeta.fingerprint, error, startedAt, endedAt, now(), slot.id,
      );

      if (nextStatus === 'queued' || nextStatus === 'running') anyActive = true;
      else if (nextStatus === 'completed' || nextStatus === 'applied') completedCount++;
      else if (nextStatus === 'failed' || nextStatus === 'cancelled' || nextStatus === 'unknown') failedCount++;
    }

    if (arena.status !== 'draft' && arena.status !== 'applied') {
      const nextArenaStatus = anyActive
        ? (rawSlots.some((s) => s.role === 'synthesizer' && (s.status === 'queued' || s.status === 'running')) ? 'synthesizing' : 'running')
        : completedCount > 0 && failedCount === 0
          ? 'completed'
          : completedCount > 0
            ? 'partial'
            : failedCount > 0
              ? 'failed'
              : arena.status;
      if (nextArenaStatus !== arena.status) {
        db.prepare('UPDATE arenas SET status=?,updated_at=? WHERE id=?').run(nextArenaStatus, now(), arenaId);
      }
    }

    const updated = assertArenaBelongs(projectId, arenaId);
    return hydrateArena(updated);
  }

  async function listArenas(projectId) {
    project(projectId);
    const list = rows('SELECT * FROM arenas WHERE project_id=? ORDER BY created_at DESC LIMIT 50', projectId);
    const leaderboard = rows(`SELECT s.employee_id AS employeeId, e.name AS name, COUNT(*) AS entries,
      SUM(CASE WHEN a.selected_slot_id=s.id THEN 1 ELSE 0 END) AS wins
      FROM arenas a JOIN arena_slots s ON s.arena_id=a.id JOIN employees e ON e.id=s.employee_id
      WHERE a.project_id=? AND a.selected_slot_id IS NOT NULL AND s.task_id IS NOT NULL AND s.created_at<=a.applied_at
      GROUP BY s.employee_id ORDER BY wins DESC, entries DESC, e.name`, projectId);
    return { arenas: list.map((a) => hydrateArena(assertArenaBelongs(projectId, a.id), true)), leaderboard };
  }

  async function getArena(projectId, arenaId) {
    return syncArena(projectId, arenaId);
  }

  async function getSlotDiff(projectId, arenaId, slotId, { file = '' } = {}) {
    assertArenaBelongs(projectId, arenaId);
    const slot = assertSlotBelongs(arenaId, slotId);
    const diff = await computeWorktreeDiff(slot, { includePatch: true, file });
    return {
      slotId: slot.id,
      label: slot.label,
      branchName: slot.branch_name,
      baseSha: slot.base_sha,
      headSha: diff.headSha,
      fingerprint: diff.fingerprint,
      files: diff.files,
      patch: diff.patch,
      truncated: diff.truncated,
    };
  }

  async function runUnifiedTests(projectId, arenaId, input = {}) {
    const arena = assertArenaBelongs(projectId, arenaId);
    if (input.confirmed !== true || !arena.authorized_at) throw new Error('必须先授权 Arena 并明确确认运行检查');
    if (permissions.get(projectId).mode !== 'full_access') throw new Error('运行检查需要项目完全访问权限');
    const slots = rows('SELECT * FROM arena_slots WHERE arena_id=? ORDER BY ordinal ASC', arenaId);
    if (input.snapshotHash !== buildSnapshotHash(arena, slots) || input.testCommand !== undefined || input.checks !== undefined) {
      throw new Error('只能执行已确认的检查清单，请刷新后重试');
    }
    const commands = [arena.test_command, ...arena.checks].filter(Boolean).map(parseSafeTestCommand);
    if (!commands.length) throw new Error('当前 Arena 未配置检查命令');
    const skipped = [];
    const targets = slots.filter((slot) => {
      if (input.slotId !== undefined && slot.id !== input.slotId) return false;
      if (!['completed', 'failed', 'applied'].includes(slot.status)) {
        skipped.push({ slotId: slot.id, reason: slot.status });
      } else if (!slot.worktree_path || !existsSync(slot.worktree_path)) {
        skipped.push({ slotId: slot.id, reason: 'missing_worktree' });
      } else return true;
      return false;
    });
    if (!targets.length) throw new Error('请选择已结束且工作树可用的方案');
    if (targets.some((s) => permissions.decision(projectId, s.employee_id) === 'deny')) throw new Error('方案权限为只读');
    await Promise.all(targets.map(async (slot) => {
      const { fingerprint } = await computeWorktreeDiff(slot, { includePatch: false });
      const results = [];
      for (const command of commands) {
        const result = await executeTestCommand(command, real(slot.worktree_path));
        results.push({ command: command.raw, ...result });
      }
      const outcome = results.find((r) => r.status === 'error') ?? results.find((r) => r.status === 'failed') ?? results[0];
      const stamp = now();
      db.exec('BEGIN');
      try {
        db.prepare('INSERT OR REPLACE INTO arena_check_results(slot_id,fingerprint,results_json,tested_at) VALUES (?,?,?,?)')
          .run(slot.id, fingerprint, JSON.stringify(results), stamp);
        db.prepare('UPDATE arena_slots SET test_status=?,test_exit_code=?,test_duration_ms=?,test_output=?,updated_at=? WHERE id=?')
          .run(outcome.status, outcome.exitCode, results.reduce((sum, r) => sum + r.durationMs, 0), outcome.output, stamp, slot.id);
        db.exec('COMMIT');
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    }));

    return { ...await syncArena(projectId, arenaId), skipped };
  }

  async function previewApply(projectId, arenaId, slotId) {
    const proj = project(projectId);
    assertArenaBelongs(projectId, arenaId);
    const slot = assertSlotBelongs(arenaId, slotId);
    if (!slot.worktree_path || !existsSync(slot.worktree_path)) {
      throw new Error('该方案尚无隔离工作树可预览');
    }
    const repo = await requireGitRepo(proj.path);
    const dirtyRaw = await runGit(repo.root, ['status', '--porcelain=v1', '-z', '--untracked-files=normal']);
    const dirtyFiles = parts(dirtyRaw).map((entry) => entry.slice(3)).filter(Boolean);
    const workingTreeDirty = dirtyFiles.length > 0;
    const branchMoved = repo.headSha !== slot.base_sha;

    const diff = await computeWorktreeDiff(slot, { includePatch: true });
    const conflicts = [];
    let canApply = false;
    let checkError = null;

    if (!diff.files.length) {
      checkError = '该方案没有产生文件变更';
    } else if (diff.truncated) {
      checkError = '补丁体积超过预览上限（120KB），请直接在工作树分支内手工合并';
    } else {
      try {
        await runGit(repo.root, ['apply', '--check', '--whitespace=nowarn'], { input: diff.patch });
        canApply = !workingTreeDirty;
        if (workingTreeDirty) checkError = '当前工作区有未提交改动，已启用冲突保护阻止直接覆盖';
      } catch (error) {
        const stderr = String(error?.stderr ?? error?.message ?? '补丁冲突').trim();
        conflicts.push(...stderr.split(/\r?\n/).filter(Boolean).slice(0, 20));
        checkError = '检测到补丁冲突，无法直接应用到当前分支';
      }
    }

    const previewHash = sha256(JSON.stringify({
      arenaId,
      slotId,
      currentHead: repo.headSha,
      fingerprint: diff.fingerprint,
      workingTreeDirty,
      dirtyFiles,
    }));

    return {
      slotId: slot.id,
      label: slot.label,
      canApply,
      checkError,
      conflicts,
      workingTreeDirty,
      dirtyFiles,
      branchMoved,
      currentBranch: repo.branch,
      currentHead: repo.headSha,
      baseSha: slot.base_sha,
      files: diff.files,
      patch: diff.patch,
      truncated: diff.truncated,
      fingerprint: diff.fingerprint,
      previewHash,
    };
  }

  async function applySlot(projectId, arenaId, slotId, input = {}) {
    if (input.confirmed !== true) throw new Error('必须先预览并明确确认后才能应用到当前分支');
    const proj = project(projectId);
    if (permissions.get(projectId).mode !== 'full_access') {
      throw new Error('需要项目完全访问权限才能应用方案到当前分支');
    }
    const arena = assertArenaBelongs(projectId, arenaId);
    const slot = assertSlotBelongs(arenaId, slotId);

    const preview = await previewApply(projectId, arenaId, slotId);
    if (input.previewHash !== preview.previewHash) {
      throw new Error('工作区或方案已变化，请重新预览确认后再应用');
    }
    if (preview.workingTreeDirty) {
      throw new Error('当前工作区存在未提交改动，冲突保护已阻止应用');
    }
    if (!preview.canApply) {
      throw new Error(preview.checkError ?? '存在冲突，无法应用该方案');
    }

    const repo = await requireGitRepo(proj.path);
    await runGit(repo.root, ['apply', '--index', '--whitespace=nowarn'], { input: preview.patch });

    let appliedCommit = null;
    if (input.commit === true) {
      const msg = `feat(arena): 应用 ${slot.label}（${arena.prompt.slice(0, 48).replace(/\s+/g, ' ')}）`;
      await runGit(repo.root, ['-c', 'user.name=ApiX Arena', '-c', 'user.email=apix@local.invalid', 'commit', '-m', msg]);
      appliedCommit = (await runGit(repo.root, ['rev-parse', 'HEAD'])).trim();
    }

    const stamp = now();
    db.exec('BEGIN');
    try {
      db.prepare('UPDATE arena_slots SET status=?,updated_at=? WHERE id=?').run('applied', stamp, slot.id);
      db.prepare('UPDATE arenas SET status=?,selected_slot_id=?,applied_commit=?,applied_at=?,updated_at=? WHERE id=?').run(
        'applied', slot.id, appliedCommit, stamp, stamp, arena.id,
      );
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }

    recordEvent?.(projectId, 'arena.applied', { arenaId: arena.id, slotId: slot.id, appliedCommit, files: preview.files.length });
    return syncArena(projectId, arenaId);
  }

  async function synthesize(projectId, arenaId, input = {}) {
    globalStop?.assertOpen();
    const revision = globalStop?.state().revision;
    const slotId = input.slotId ?? randomUUID();
    if (typeof slotId !== 'string' || !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(slotId)) throw new Error('综合方案标识无效');
    if (input.confirmed !== true) throw new Error('必须明确确认授权后才能启动综合方案 Agent');
    const proj = project(projectId);
    if (permissions.get(projectId).mode === 'read_only') {
      throw new Error('当前项目为只读权限，无法启动综合方案');
    }
    const arena = assertArenaBelongs(projectId, arenaId);
    const employeeId = String(input.employeeId ?? '').trim();
    const emp = getEmployee(employeeId);
    if (!emp || !emp.enabled) throw new Error('请选择可用的综合 Agent');

    const allSlots = rows('SELECT * FROM arena_slots WHERE arena_id=? ORDER BY ordinal ASC', arenaId);
    const sourceIds = Array.isArray(input.sourceSlotIds) ? input.sourceSlotIds.map(String) : [];
    const sources = allSlots.filter((s) => sourceIds.includes(s.id) && s.worktree_path && existsSync(s.worktree_path));
    if (!sources.length) throw new Error('请至少选择一个已有工作树的源方案');

    const instruction = String(input.instruction ?? '').trim();
    const sections = [];
    for (const src of sources) {
      const diff = await computeWorktreeDiff(src, { includePatch: true });
      const evidence = row('SELECT fingerprint FROM arena_check_results WHERE slot_id=?', src.id);
      const verified = evidence && evidence.fingerprint === diff.fingerprint;
      const truncatedNote = diff.truncated ? '\n（Diff 已截断至 120KB）' : '';
      sections.push([
        `### ${src.label}（状态: ${src.status}, 测试: ${verified ? src.test_status : '未验证'}${verified && src.test_exit_code !== null ? `, 退出码 ${src.test_exit_code}` : ''}, 文件: +${diff.filesAdded}/~${diff.filesModified}/-${diff.filesDeleted}）`,
        diff.patch ? `\`\`\`diff\n${diff.patch.slice(0, 20000)}\n\`\`\`${truncatedNote}` : '（无代码差异）',
      ].join('\n'));
    }

    const synthPrompt = [
      '请作为综合方案 Agent，结合以下原始需求与候选方案的真实 Diff 和测试结果，在当前隔离工作树中实现最优综合方案。',
      `原始需求：\n${arena.prompt}`,
      instruction ? `综合要求：\n${instruction}` : '',
      '候选方案真实结果：',
      sections.join('\n\n'),
    ].filter(Boolean).join('\n\n');

    const repo = await requireGitRepo(proj.path);
    const ordinal = allSlots.length + 1;
    if (globalStop?.state().revision !== revision) throw new Error('全局调度状态已改变，请重新确认');
    const label = `综合方案 ${ordinal}`;
    const branchName = `apix/arena/${arena.id.slice(0, 8)}/synth-${ordinal}-${safeSlug(emp.runtime)}`;
    const est = resolveEstimate(employeeId, input.estimate, arena.budget_currency);
    const stamp = now();

    db.prepare(`INSERT INTO arena_slots(id,arena_id,ordinal,employee_id,label,role,branch_name,base_sha,status,estimate_minor,currency,cost_source,test_status,created_at,updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
      slotId, arena.id, ordinal, employeeId, label, 'synthesizer', branchName, arena.base_sha,
      'draft', est.estimateMinor, est.currency, est.costSource, arena.test_command || arena.checks.length ? 'pending' : 'skipped', stamp, stamp,
    );
    db.prepare('UPDATE arenas SET status=?,updated_at=? WHERE id=?').run('synthesizing', stamp, arena.id);

    const newSlot = assertSlotBelongs(arena.id, slotId);
    await spawnSlotTask(arena, newSlot, synthPrompt, repo, revision);
    try { pumpTasks?.(); } catch { /* 调度器继续处理 */ }
    return syncArena(projectId, arenaId);
  }

  async function cancelArena(projectId, arenaId) {
    assertArenaBelongs(projectId, arenaId);
    const slots = rows('SELECT * FROM arena_slots WHERE arena_id=?', arenaId);
    for (const slot of slots) {
      if (!slot.task_id) continue;
      const run = row("SELECT id FROM runs WHERE task_id=? AND status IN ('starting','running','stopping') ORDER BY rowid DESC LIMIT 1", slot.task_id);
      if (run) {
        try { stopRun(run.id, 'user'); } catch { /* 已退出 */ }
      } else {
        const task = row('SELECT status FROM tasks WHERE id=?', slot.task_id);
        if (task && ['queued', 'awaiting_approval'].includes(task.status)) {
          db.prepare('UPDATE tasks SET status=?,updated_at=? WHERE id=?').run('cancelled', now(), slot.task_id);
          db.prepare('UPDATE arena_slots SET status=?,ended_at=?,updated_at=? WHERE id=?').run('cancelled', now(), now(), slot.id);
        }
      }
    }
    return syncArena(projectId, arenaId);
  }

  return {
    isArenaWorktree,
    assertArenaExecution,
    listArenas,
    getArena,
    createArena,
    authorizeAndStart,
    syncArena,
    getSlotDiff,
    runUnifiedTests,
    previewApply,
    applySlot,
    synthesize,
    cancelArena,
  };
}
