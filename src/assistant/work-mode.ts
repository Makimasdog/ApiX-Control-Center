export type WorkMode = 'solo' | 'manager' | 'hybrid';

const managerTools = new Set([
  'read_todos','write_todos','list_files','read_file','search_files','get_diff','load_skill','read_memory',
  'read_context','read_output','search_knowledge','read_knowledge','diagnose_project',
  'search_tools','inspect_agents','send_agent_message','delegate',
]);
const delegationTools = new Set([
  'configure_agents','delegate','delegate_subagent','send_agent_message','send_bot_message','reply_bot_message',
]);

// Bot messages can wake another loop. External tools and executable skills have opaque effects.
export function modeAllows(mode:WorkMode, name:string){
  if(mode==='manager')return managerTools.has(name);
  if(mode==='solo')return !delegationTools.has(name)&&!name.startsWith('mcp_')&&!name.startsWith('skill_');
  return mode==='hybrid';
}

// Direct CLI launches are also delegation. Arbitrary project scripts still run under the project command policy.
export function launchesAgent(args:Record<string,unknown>){
  const executable=String(args.executable??'').trim().split(/[\\/]/).pop()?.toLowerCase().replace(/\.(exe|cmd|bat|ps1|m?js)$/,'');
  return !!executable&&['codex','claude','gemini','opencode','kimi','pi','omp','amp','agy','antigravity'].includes(executable);
}

export const teamGuidance = '复杂任务按独立模块、可并行工作和依赖关系拆分，使用 delegate 一次提交完整目标与 requirements（scope、constraints、deliverable、acceptance），由协调器生成依赖计划。只使用项目已授权员工与验收命令。核对每项任务、验收和返工证据，区分隔离交付与已应用改动；遇阻明确原因和恢复步骤，不能虚报完成。';
