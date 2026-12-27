import {createHash} from 'node:crypto';
import {redactHandoffText, sanitizeAndRedactPacket} from '../../dist/src/agents/session-handoff.js';

export function relayPreview({task, state, target, delivery, git, checks, requirements, instruction}) {
  const originalGoal = [requirements.goal, task.prompt].filter(Boolean).join('\n当前步骤：');
  const run = state.latestRun;
  const files = delivery.inspection?.files ?? ['conflicts','staged','unstaged','untracked'].flatMap(group => (git?.[group] ?? []).map(item => item.path));
  const summary = task.workspace_path ? '任务工作区' : git?.isRepo ? '共享项目当前变更，归属待核对' : '没有可用的 Git 清单，请人工核对';
  const tests = checks?.tests?.map(test => `${test.id} · 退出码 ${test.exitCode ?? '未知'}${test.timedOut ? ' · 超时' : ''}`).join('\n');
  const {packet, redactionCount} = sanitizeAndRedactPacket({
    originalGoal,
    files,
    gitChanges: summary,
    plan: `${task.employee_name || task.runtime} · ${run ? `${run.status} · ${run.statusSource} · 退出码 ${run.exitCode ?? '无'}` : '无运行记录'}\n${task.result || task.queue_reason || '无详细结果，先查来源记录'}`,
    openIssues: `${[requirements.scope, requirements.constraints].filter(Boolean).join(" · ")}\n仅在当前项目与本次授权范围内工作，保留已有更改，不重放已完成的副作用。${state.conflicts.length ? '冲突待处理：' + state.conflicts.join('、') : ''}`,
    tests: [requirements.acceptance, tests || '无本轮自动检查记录，需重新验证。'].filter(Boolean).join('\n'),
    extraNote: instruction || '核对现有差异与失败原因，继续未完成部分，交付时列出变更、测试结果与未验证项。',
  });
  const source = redactHandoffText(`跨 Agent 接力 · 来源 ${task.employee_name || task.runtime} · 任务 ${task.id} · 运行 ${run?.id ?? '无'}`).text;
  const draft = [
    `原需求\n${packet.originalGoal}${originalGoal.length > 4000 ? '\n（仅摘录前 4000 字，请补齐关键要求）' : ''}`,
    `已改文件（${packet.gitChanges}）\n${packet.files.join('\n') || '未发现或未记录'}${files.length > 200 ? '\n（仅展示前 200 项）' : ''}`,
    `已尝试与失败（摘要）\n${packet.plan}`,
    `限制\n${packet.openIssues}`,
    `测试与验证\n${packet.tests}`,
    `下一步\n${packet.extraNote}`,
  ].join('\n\n');
  const fingerprint = createHash('sha256').update(JSON.stringify([delivery.recoveryFingerprint, target.id, target.runtime, source, draft])).digest('hex');
  return {source, draft, redactionCount, fingerprint, maxLength: (task.plan_id ? 10000 : 20000) - source.length - 2};
}
