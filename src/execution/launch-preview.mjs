import {createHash} from 'node:crypto';
import {join} from 'node:path';
import {realpathSync} from 'node:fs';

const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');

export function createLaunchPreview({row,rows}, {brake,dataDir,permissions,executorPolicy,settings,commandFor,acpProviders,profile,provider,flowContext}) {
  function targets(path,body) {
    const [, ,group,id,section,key,action] = path.split('/').map(decodeURIComponent);
    if (group==='projects' && section==='direct-chat') {
      if (key==='messages') {
        const agent = body.threadId ? row('SELECT agent_id FROM external_chat_threads WHERE project_id=? AND id=?',id,body.threadId)?.agent_id : body.agentId;
        return [{project_id:id,employee_id:agent}];
      }
      return rows('SELECT *,agent_id AS employee_id FROM external_chat_turns WHERE project_id=? AND id=?',id,action);
    }
    if (section==='arenas' && action==='synthesize') return rows('SELECT id AS arena_id,project_id,base_sha,? AS id,? AS employee_id FROM arenas WHERE project_id=? AND id=?',body.slotId,body.employeeId,id,key);
    if (group==='projects' && section==='arenas') return rows('SELECT s.*,a.project_id,a.base_sha,a.budget_currency FROM arena_slots s JOIN arenas a ON s.arena_id=a.id WHERE a.project_id=? AND s.arena_id=? ORDER BY ordinal',id,key);
    if (group==='decision-gates') return rows('SELECT t.* FROM tasks t JOIN decision_gates g ON g.task_id=t.id WHERE g.id=?',id);
    if (group==='projects' && section==='flow-runs') return rows('SELECT t.* FROM tasks t JOIN flow_runs f ON f.plan_id=t.plan_id WHERE f.project_id=? AND f.id=? AND t.kind<>\'gate\' ORDER BY t.rowid',id,key);
    if (group==='approvals') return rows('SELECT t.*,a.prompt_hash,a.target_path FROM tasks t JOIN approvals a ON a.task_id=t.id WHERE a.id=?',id);
    if (group==='handoffs') return rows('SELECT *,target_agent_id AS employee_id FROM session_handoffs WHERE id=? AND project_id=?',id,body.projectId);
    if (group==='coordination' || group==='director') {
      const plan = group==='director' ? section : row('SELECT plan_id FROM coordination_sessions WHERE id=?',section)?.plan_id;
      return plan ? rows('SELECT * FROM tasks WHERE plan_id=? ORDER BY rowid',plan) : [];
    }
    if (group==='tasks' && id) {
      const task = row('SELECT * FROM tasks WHERE id=?',id);
      return task ? [{...task,employee_id:body.employeeId || task.employee_id,runtime:body.employeeId?null:task.runtime}] : [];
    }
    const previous = body.conversationId && row('SELECT employee_id FROM tasks WHERE conversation_id=? AND project_id=? ORDER BY rowid DESC LIMIT 1',body.conversationId,body.projectId);
    return [{project_id:group==='projects'?id:body.projectId,employee_id:previous?.employee_id || body.agentId || body.employeeId}];
  }
  function describe(task,limits) {
    const {project_id:project,employee_id:agent} = task;
    const employee = agent && row('SELECT name,runtime,enabled,deleted_at FROM employees WHERE id=?',agent);
    const source = task.repository_id ? row('SELECT path FROM project_repositories WHERE id=? AND project_id=?',task.repository_id,project) : project && row('SELECT path FROM projects WHERE id=?',project);
    if (!employee?.enabled || employee.deleted_at || !source) throw new Error('执行目标已失效，请重新选择项目和执行器');
    const runtime = task.runtime || employee.runtime;
    const config = settings(agent);
    const command = config.backend==='acp' ? acpProviders.get(agent) : commandFor(runtime);
    const route = provider(agent,runtime);
    const person = profile(agent);
    const root = realpathSync.native(source.path);
    const cwd = task.arena_id ? join(dataDir,'arena-worktrees',task.arena_id,task.id) : task.plan_id ? task.workspace_path || join(dataDir,'workspaces',task.id) : root;
    const flow = task.plan_id && flowContext({...task,runtime});
    const decision = flow?.effectivePermission ?? permissions.decision(project,agent);
    const access = executorPolicy.describe(project,{id:agent,name:employee.name,runtime:employee.runtime});
    const stored = task.source_session_id
      ? row("SELECT json_extract(body,'$.taskLimits') AS limits FROM assistant_events WHERE session_id=? AND kind='task_started' ORDER BY id DESC LIMIT 1",task.source_session_id)?.limits
      : task.task_limits_json ?? task.task_limits;
    const taskLimits = limits ?? (typeof stored==='string' ? JSON.parse(stored) : stored);
    const view = {authorized:access.authorized && access.available && runtime===employee.runtime,taskLimits:taskLimits && {files:taskLimits.files,network:taskLimits.network,commands:taskLimits.commands},name:employee.name,agent,runtime,backend:config.backend,model:flow?.effectiveModel || route?.model || person.model || '运行时默认',cwd,root,decision,
      cost:task.estimate_minor != null ? `${task.estimate_minor} ${task.budget_currency}（最小货币单位，估算）` : '费用未知，可能按用量收费'};
    return {view,signature:digest([task,employee,access,view,config,command,route,person,permissions.get(project),permissions.get(project,agent)])};
  }
  return function preview(path,body) {
    brake.assertOpen();
    const list = targets(path,body).map(task=>describe(task,body.taskLimits));
    if (!list.length) throw new Error('找不到可预览的执行目标，请刷新');
    return {targets:list.map(item=>item.view),fingerprint:digest([brake.state().revision,path,body,list.map(item=>item.signature)])};
  };
}
