/**
 * 就绪检查 - 验证项目、模型、运行时和预算是否支持规划与委派
 *
 * 所属层级：项目层
 * 核心功能：
 *   - 检查项目目录是否存在且可用（Git 或快照模式）
 *   - 检查模型 API 配置和密钥是否就绪
 *   - 检查可托管运行时数量与状态
 *   - 检查预算账户额度是否充足
 *   - 检查权限策略（只读 / 完全访问）
 *   - 输出 canPlan（能否创建计划）和 canExecute（能否执行任务）两个综合判定
 * 依赖关系：
 *   - 被 ← control-plane.mjs / server.mjs 调用，用于前端展示就绪状态
 */
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {stat} from 'node:fs/promises';
const exec=promisify(execFile);
/**
 * projectReadiness - 执行全面的就绪状态检查
 * @param project - 当前项目对象（含 id、path）
 * @param runtimes - 运行时列表
 * @param settings - 模型设置（apiKeyEnv、model 等）
 * @param managerAvailable - 模型 API 是否可用
 * @param policy - 权限策略对象
 * @param budget - 预算对象（含 accounts、policy）
 * @param inspect - 自定义项目检查函数，默认检查目录和 Git 状态
 * @returns 就绪检查结果对象，包含 checks 数组、canPlan、canExecute 等
 */
export async function projectReadiness({project,runtimes,settings,managerAvailable,policy,budget,verification=null,passive=false,inspect=async path=>{
  // 默认检查函数：验证项目是目录，并尝试检测 Git 状态
  if(!(await stat(path)).isDirectory())throw new Error('项目不是目录');
  if(passive)return 'directory';
  try{await exec('git',['rev-parse','--verify','HEAD'],{cwd:path,timeout:5000,windowsHide:true});return 'git';}catch(error){if(['ENOENT','EACCES','EPERM'].includes(error.code) || error.killed)throw error;return 'snapshot';}
}}) {
  const checks=[];const add=(id,state,message,action)=>checks.push({id,state,message,action});
  // 检查 1：项目目录
  if(!project)add('project','missing','先添加或选择一个本机项目','projects');
  else{try{const kind=await inspect(project.path);add('project','ready',kind==='directory'?'项目目录可用，Git 状态未核实':kind==='snapshot'?'项目目录可用；执行时建立托管 Git 快照，原目录保持不变':'项目 Git 提交可用','projects');}catch{add('project','missing','项目目录或 Git 入口不可用，请检查路径及 Git 安装','projects');}}
  // 检查 2：模型 API 管理器
  add('manager',managerAvailable?'ready':'missing',managerAvailable?'ApiX 模型 API 配置可用，认证与模型仍需连接测试':'请配置 ApiX 的模型 API 地址、模型 ID 与密钥；Pi、Codex、Claude 仅为可选执行 Agent，无需安装 Pi 即可对话','model');
  // 检查 3：模型密钥与自动验证
  // 「入口可用」不等于「认证可用」：只有真实连接测试（会调用模型、有费用）通过才标 ready
  const keyMissing=settings.apiKeyEnv&&!process.env[settings.apiKeyEnv];
  const modelState=keyMissing?'missing':settings.model?(verification?.state==='verified'?'ready':'check'):'check';
  const modelMessage=keyMissing?'模型密钥环境变量未设置，请设置后重启服务'
    :!settings.model?'尚未配置模型 API，请先填写供应商资料'
    :verification?.state==='verified'?`已自动验证模型 ${settings.model}${verification.duration_ms?`（用时 ${Math.round(verification.duration_ms/1000)} 秒）`:''}`
    :verification?.state==='failed'?`模型 ${settings.model} 自动验证失败：${verification.reason??'原因未知'}；更新配置后会重试`
    :verification?.state==='running'?`已保存模型 ${settings.model}，正在自动验证…`
    :`已保存模型 ${settings.model}，尚无验证结果，可手动测试连接`;
  add('model',modelState,modelMessage,'model');
  const usable=runtimes.filter(runtime=>runtime.available&&runtime.managed);
  add('subagents',usable.length?'ready':'check',usable.length?`已发现 ${usable.length} 个可委派的本机子代理入口`:'安装并登录可托管 CLI 后即可委派，也可以直接与 ApiX 对话','missions');
  // 检查 5：预算账户
  const account=budget?.accounts.find(a=>a.id===budget.policy.managerAccountId);
  const strict=budget && (budget.policy.limitMinor!==null || budget.policy.requireFreshQuota);
  if(account?.pause || strict&&!account)add('budget','missing',account?.pause?'管理者账户已暂停，请核对额度后恢复':'严格策略需要配置管理者账户与费用上界','budget');
  else if(account?.quotaState==='insufficient' || budget?.policy.requireFreshQuota && account?.quotaState!=='known')add('budget','missing','管理者额度不足、未知或已过期，请更新额度快照','budget');
  else if(account && (budget.policy.limitMinor!==null || account.limitMinor!==null) && (account.type!=='api' || budget.policy.managerEstimateMinor===null || budget.policy.limitMinor!==null && account.currency!==budget.policy.currency))add('budget','missing','费用预算需要匹配币种的 API 账户及每次推理费用上界','budget');
  // 检查 6：权限策略
  if(policy)add('permission',policy.mode==='read_only'?'check':'ready',policy.mode==='full_access'?'工具已授权，成果仍需审查':policy.mode==='read_only'?'当前只读，委派不可用':'需要委派时在主对话确认本次操作','permissions');
  // canExecute 补充判断可托管运行时和项目权限，供委派就绪状态使用。
  return {projectId:project?.id??null,checkedAt:new Date().toISOString(),checks,canPlan:checks.filter(c=>['project','manager','model','budget'].includes(c.id)).every(c=>c.state!=='missing'),canExecute:usable.length>0&&policy?.mode!=='read_only'&&checks.every(c=>c.state!=='missing'),authenticationVerified:verification?.state==='verified'};
}
