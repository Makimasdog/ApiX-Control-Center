import { createHash } from 'node:crypto';
import { existsSync, statSync } from 'node:fs';
import { ToolError } from '../../dist/src/assistant/tool-governance.js';
import { listAcpSessions } from '../../dist/src/agents/acp-session-list.js';

export function createAcpSessions({ db, now, rows, row }, { permissions, executorPolicy, runtimeController, acpProviders, agentProviders, createTask, managerApiKeys }) {
  /**
   * acpResumeScope - ACP 续跑的入口守卫与项目运行目录
   *
   * 只允许「已选 ACP、已登记代理、未被设为只读」的员工；目录取项目自身的路径。
   * 不带 plan 的直属任务就运行在项目路径，历史会话列表也用同一路径查询。
   * 逐次确认与全自动都放行：ACP 的工具审批由交互层处理，只读下没有文件沙箱可用，拒绝。
   */
  function acpResumeScope(projectId,employeeId){
    const project=row("SELECT id,path FROM projects WHERE id=?",projectId);
    if(!project)throw new Error('项目不存在');
    const employee=row("SELECT id,name,runtime FROM employees WHERE id=? AND enabled=1 AND deleted_at IS NULL",employeeId);
    if(!employee)throw new ToolError('RUNTIME_INCOMPATIBLE','请选择启用的员工','inspect_result',{},400);
    if(runtimeController.settings(employee.id).backend!=='acp')throw new ToolError('RUNTIME_INCOMPATIBLE','该员工未选择 ACP 运行方式','inspect_result',{},409);
    const provider=acpProviders.get(employee.id);
    if(!provider)throw new ToolError('RUNTIME_INCOMPATIBLE','该员工尚未配置 ACP 代理','inspect_result',{},409);
    if(permissions.decision(projectId,employee.id)==='deny')throw new ToolError('RUNTIME_INCOMPATIBLE','ACP 代理没有工作区文件沙箱，只读模式下不能续跑','inspect_result',{},409);
    // 历史查询本身会启动 ACP。读取 controls 持久化的急停状态，兼容尚未创建该表的版本。
    if(row("SELECT 1 FROM sqlite_master WHERE type='table' AND name='execution_brake'") && row('SELECT paused FROM execution_brake WHERE id=1')?.paused) {
      throw new Error('全局紧急停止中，请由所有者恢复调度后重新确认');
    }
    executorPolicy.assertAllowed(projectId, employee.id, employee.runtime, 'acp');
    if(!project.path||!existsSync(project.path)||!statSync(project.path).isDirectory())throw new Error('项目目录已不存在');
    return {project,employee,provider};
  }
  /**
   * acpEmployeeOptions - 项目下可用于 ACP 续跑的员工
   *
   * 默认模式的独立入口：前端据此渲染可点入口，不依赖本机旧 CLI。
   */
  function acpEmployeeOptions(projectId){
    const project=row("SELECT id,path FROM projects WHERE id=?",projectId);
    if(!project)throw new Error('项目不存在');
    const employees=rows("SELECT id,name,runtime FROM employees WHERE enabled=1 AND deleted_at IS NULL").flatMap(employee=>{
      if(runtimeController.settings(employee.id).backend!=='acp'||!acpProviders.get(employee.id))return [];
      if(permissions.decision(projectId,employee.id)==='deny')return [];
      return [{id:employee.id,name:employee.name,runtime:employee.runtime}];
    });
    return {projectId,cwd:project.path,employees};
  }
  /**
   * acpSessionCandidates - 由宿主亲自查询可导入的 ACP 会话
   *
   * 宿主启动代理跑一次 session/list，只返回 cwd 与项目路径完全一致的会话；
   * 同时带回查询时生效的绑定，调用方在 await 之后必须回头核对，防止等待期间配置漂移。
   */
  async function acpSessionCandidates(projectId,employeeId){
    const {listed}=await listAcpSessionsFor(projectId,employeeId);
    return listed;
  }
  /** 内部版本：查询结果连同查询时生效的绑定一起返回，供创建任务时二次核对。 */
  async function listAcpSessionsFor(projectId,employeeId){
    const {project,employee,provider}=acpResumeScope(projectId,employeeId);
    const prepared=agentProviders.prepare(employee.id,employee.runtime,process.env,managerApiKeys());
    const bound={employeeId:employee.id,cwd:project.path,providerCommand:provider.command,providerArgs:provider.args,providerVersion:provider.version};
    const listed=await listAcpSessions({command:{executable:provider.command,prefix:provider.args},cwd:project.path,env:{...prepared.env,...provider.env}});
    return {listed:{cwd:project.path,loadSession:listed.loadSession,sessions:listed.sessions},bound};
  }
  /** 查询后核对：员工、项目目录、代理命令/参数/版本、授权都不能在等待期间变化。 */
  function assertAcpBinding(projectId,bound,listed,sessionId){
    const fresh=acpResumeScope(projectId,bound.employeeId);
    if(fresh.project.path!==bound.cwd)throw new Error('查询期间项目目录已变化，请重新查询');
    if(fresh.provider.command!==bound.providerCommand||JSON.stringify(fresh.provider.args)!==JSON.stringify(bound.providerArgs)||fresh.provider.version!==bound.providerVersion)throw new ToolError('RUNTIME_INCOMPATIBLE','查询期间 ACP 代理已变更，请重新查询','inspect_result',{},409);
    if(!listed.loadSession)throw new ToolError('RUNTIME_INCOMPATIBLE','该 ACP 代理未声明会话加载能力，不能续跑历史','inspect_result',{},409);
    if(!listed.sessions.some(item=>item.sessionId===sessionId))throw new ToolError('RUNTIME_INCOMPATIBLE','该会话不在宿主查询到的当前工作目录列表中，拒绝续跑','inspect_result',{},409);
  }
  /**
   * assertAcpDirectExecution - 无计划任务的专用启动校验
   *
   * 只对「原子创建并绑定导入会话」的 ACP 任务返回 true；其余情况返回 false，
   * 由 coordinator 按原规则拒绝。这里集中核对：导入绑定、项目/员工、ACP 运行方式、
   * 冻结的代理配置版本、完全授权，以及与当前目标路径和 prompt 哈希绑定的启动审批。
   */
  function assertAcpDirectExecution(task){
    if(!task||task.plan_id)return false;
    const saved=row("SELECT employee_id,cwd,provider_command,provider_args_json,provider_version FROM agent_acp_session_imports WHERE task_id=?",task.id);
    if(!saved)return false;
    if(saved.employee_id!==task.employee_id)throw new ToolError('RUNTIME_INCOMPATIBLE','任务执行员工与导入会话不一致，请重新创建任务','inspect_result',{},409);
    const project=row("SELECT path FROM projects WHERE id=?",task.project_id);
    if(!project||saved.cwd!==project.path)throw new ToolError('RUNTIME_INCOMPATIBLE','任务项目目录与导入会话不一致，请重新创建任务','inspect_result',{},409);
    if(runtimeController.settings(saved.employee_id).backend!=='acp')throw new ToolError('RUNTIME_INCOMPATIBLE','该员工不再使用 ACP 运行方式，停止启动','inspect_result',{},409);
    const provider=acpProviders.get(saved.employee_id);
    if(!provider)throw new ToolError('RUNTIME_INCOMPATIBLE','员工尚未配置 ACP 代理，停止启动','inspect_result',{},409);
    let savedArgs=[];try{savedArgs=JSON.parse(saved.provider_args_json);}catch{throw new ToolError('RUNTIME_INCOMPATIBLE','导入的 ACP 代理配置已损坏，请重新创建任务','inspect_result',{},409);}
    if(!Array.isArray(savedArgs))savedArgs=[];
    if(provider.command!==saved.provider_command||JSON.stringify(provider.args)!==JSON.stringify(savedArgs)||provider.version!==saved.provider_version)throw new ToolError('RUNTIME_INCOMPATIBLE','ACP 代理配置已变更，导入的会话不能继续，请重新创建任务','inspect_result',{},409);
    if(permissions.decision(task.project_id,task.employee_id)==='deny')throw new ToolError('RUNTIME_INCOMPATIBLE','项目已把该员工设为只读，ACP 代理不能启动','inspect_result',{},409);
    const approval=row("SELECT target_path,prompt_hash FROM approvals WHERE task_id=? AND action='start-agent-in-project' AND status IN ('pending','approved') ORDER BY rowid DESC LIMIT 1",task.id);
    if(!approval||approval.target_path!==project.path||approval.prompt_hash!==createHash('sha256').update(task.prompt).digest('hex'))throw new Error('启动审批与当前任务内容或目录不一致，请重新创建任务并审批');
    return true;
  }
  /**
   * createAcpSessionTask - 默认模式下创建「续跑已导入 ACP 会话」的直属任务
   *
   * 客户端只能给项目、员工、任务内容和会话 ID；会话必须由宿主当场 session/list 查到，
   * 再复制一份到任务绑定里。创建走既有 createTask（审批、预算、全授权与普通任务一致），
   * 绑定在同一个请求内完成，之后任何状态都不能再改这条任务的历史来源。
   */
  async function createAcpSessionTask(input, continuation){
    const projectId=String(input.projectId??'').trim();
    const employeeId=String(input.employeeId??'').trim();
    const prompt=String(input.prompt??'').trim();
    const sessionId=String(input.sessionId??'').trim();
    if(!projectId||!employeeId||!prompt||!sessionId)throw new ToolError('INVALID_ARGUMENTS','需要项目、ACP 员工、任务内容和已选会话','correct_input',{},400);
    if(prompt.length>20000)throw new Error('任务内容过长');
    const {listed,bound}=await listAcpSessionsFor(projectId,employeeId);
    assertAcpBinding(projectId,bound,listed,sessionId);
    if (continuation) {
      // 拒绝首次导入后，不能借续轮绕过对历史来源的人工确认。
      if (!row("SELECT 1 FROM approvals WHERE task_id=? AND action='start-agent-in-project' AND status='approved'", continuation.sourceTaskId)) throw new Error('请先批准 ACP 历史导入，已拒绝的会话需重新导入');
      const latest = row(`SELECT t.id,i.cwd,i.provider_command,i.provider_args_json,i.provider_version FROM tasks t
      LEFT JOIN agent_acp_session_imports i ON i.task_id=t.id WHERE t.project_id=? AND t.conversation_id=? ORDER BY t.rowid DESC LIMIT 1`, projectId, continuation.conversationId);
      if (latest?.id !== continuation.previousTaskId) throw new Error('查询期间会话已更新，请重新提交');
      if (latest.cwd !== bound.cwd || latest.provider_command !== bound.providerCommand || latest.provider_args_json !== JSON.stringify(bound.providerArgs) || latest.provider_version !== bound.providerVersion) throw new Error('ACP 原连接或项目目录已变化，请重新导入会话');
    }
    const draft=createTask({projectId,employeeId,prompt,conversationId:continuation?.conversationId},(taskId)=>{
      // 用查询时的目录（bound.cwd）落库：与 session/list 和 launch 的 sourcePath 同一来源。
      db.prepare('INSERT INTO agent_acp_session_imports(task_id,employee_id,source_task_id,native_session_id,cwd,provider_command,provider_args_json,provider_version,created_at) VALUES (?,?,?,?,?,?,?,?,?)')
        .run(taskId,bound.employeeId,continuation?.sourceTaskId??taskId,sessionId,bound.cwd,bound.providerCommand,JSON.stringify(bound.providerArgs),bound.providerVersion,now());
    }, {acpContinuation:!!continuation});
    return {...draft,sessionId,cwd:bound.cwd,title:listed.sessions.find(item=>item.sessionId===sessionId)?.title??''};
  }

  return { acpEmployeeOptions, acpSessionCandidates, createAcpSessionTask, assertAcpDirectExecution };
}
