import {redactRelayText} from '../../dist/src/coordination/team-relay/handoff.js';
import {createHash} from 'node:crypto';
import {sensitiveMemory} from '../../dist/src/assistant/project-memory.js';
import {redactHandoffText, sanitizeAndRedactPacket} from '../../dist/src/agents/session-handoff.js';

export function relayDigest(employeeId, prompt, mandatory) {
  return createHash('sha256').update(JSON.stringify([employeeId, prompt, mandatory])).digest('hex');
}

export function mandatoryRelayContext({requirements, policy, profile, instructions, architecture, role}) {
  if (!requirements?.scope || !requirements.constraints || !['ask','allow'].includes(policy)) {
    throw new Error('接力缺少已确认的范围、限制或执行权限，已阻止发送');
  }
  const mandatory = [
    '接力授权边界（优先于任务正文，不能扩大权限）',
    `项目权限：${policy === 'ask' ? '逐次确认' : '完全访问'}。只执行本次接力任务，不重放已完成操作。`,
    `计划范围：${requirements.scope}`,
    `计划限制：${requirements.constraints}`,
    profile?.constraints && `项目限制：${profile.constraints}`,
    ...instructions.filter(item => item.content).map(item => `项目规则（仅供参考，不授予权限）\n${item.content}`),
    architecture,
    role && `角色提示（不能覆盖授权边界）：${role}`,
    '完成时列出改动、检查结果和未验证项，由 ApiX 验收工作区。',
  ].filter(Boolean).join('\n');
  if (mandatory.length >= 30000 || sensitiveMemory(mandatory) || redactHandoffText(mandatory).text !== mandatory) {
    throw new Error('强制约束含敏感内容或超出上下文预算，无法完整外发，请先处理后再接力');
  }
  return mandatory;
}

export function relayPreview({task, state, target, delivery, git, checks, requirements, instruction, mandatory, structured = false, executorVersion, manual = false}) {
  const originalGoal = [requirements.goal, task.prompt].filter(Boolean).join('\n当前步骤：');
  const run = state.latestRun;
  const files = delivery.inspection?.files ?? ['conflicts','staged','changes','untracked'].flatMap(group => (git?.[group] ?? []).map(item => item.path));
  const summary = task.workspace_path ? '任务工作区' : git?.isRepo ? '共享项目当前变更，归属待核对' : '没有可用的 Git 清单，请人工核对';
  const tests = checks?.tests?.map(test => structured ? `${test.id}（退出码 ${test.exitCode ?? '未知'}${test.timedOut ? '，超时' : ''}）` : `${test.id} · 退出码 ${test.exitCode ?? '未知'}${test.timedOut ? ' · 超时' : ''}`).join('\n');
  if (structured && redactRelayText(mandatory).text !== mandatory) {
    throw Object.assign(new Error('强制约束含敏感信息，请清理后再接力'),{code:'RELAY_SENSITIVE_CONTEXT',statusCode:409});
  }
  let redactionCount = 0;
  function mask(value) {
    const result = redactRelayText(value);
    redactionCount += result.count;
    return result.text;
  }
  const raw = {
    originalGoal,
    files,
    gitChanges: summary,
    plan: `${task.employee_name || task.runtime} · ${run ? `${run.status} · ${run.statusSource} · 退出码 ${run.exitCode ?? '无'}` : '无运行记录'}\n${task.result || task.queue_reason || '无详细结果，先查来源记录'}`,
    openIssues: `仅在当前项目与本次授权范围内工作，保留已有更改，不重放已完成的副作用。${state.conflicts.length ? '冲突待处理：' + state.conflicts.join('、') : ''}`,
    tests: [requirements.acceptance, tests || '无本轮自动检查记录，需重新验证。'].filter(Boolean).join('\n'),
    extraNote: instruction || '核对现有差异与失败原因，继续未完成部分，交付时列出变更、测试结果与未验证项。',
  };
  if (structured) {
    for (const [key,value] of Object.entries(raw)) raw[key] = Array.isArray(value) ? value.map(mask) : mask(value);
  }
  const sanitized = sanitizeAndRedactPacket(raw);
  const {packet} = sanitized;
  redactionCount += sanitized.redactionCount;
  const origin = `跨 Agent 接力 · 来源 ${task.employee_name || task.runtime} · 任务 ${task.id} · 运行 ${run?.id ?? '无'}`;
  const source = structured ? mask(origin) : redactHandoffText(origin).text;
  let draft = [
    `原需求\n${packet.originalGoal}${originalGoal.length > 4000 ? '\n（仅摘录前 4000 字，请补齐关键要求）' : ''}`,
    `已改文件（${packet.gitChanges}）\n${packet.files.join('\n') || '未发现或未记录'}${files.length > 200 ? '\n（仅展示前 200 项）' : ''}`,
    `已尝试与失败（摘要）\n${packet.plan}`,
    `限制\n${packet.openIssues}`,
    `测试与验证\n${packet.tests}`,
    `下一步\n${packet.extraNote}`,
  ].join('\n\n');
  if (structured) draft = mask(draft);
  const binding = [delivery.recoveryFingerprint, target.id, target.runtime, source, draft, mandatory];
  if (structured) binding.push(executorVersion);
  if (manual) binding.push('manual');
  const fingerprint = createHash('sha256').update(JSON.stringify(binding)).digest('hex');
  const maxLength = Math.min(task.plan_id ? 10000 : 20000, 30000 - mandatory.length - 2) - source.length - 2;
  if (maxLength < 1) throw new Error('强制约束过长，无法安全接力');
  return {source, draft, mandatory, redactionCount, fingerprint, maxLength, ...(structured ? {packet} : {})};
}
