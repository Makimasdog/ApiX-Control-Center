import {createHash} from 'node:crypto';
import {join} from 'node:path';
import {realpathSync} from 'node:fs';
import {eligibleReviewers} from '../coordination/team/reviewers.mjs';

const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
// 预算按最小单位存储；展示时同时给出主单位两位小数与最小单位，避免把「分」误读成主币种金额。
export function formatBudgetMinor(minor,currency){
  const major=(minor/100).toFixed(2);
  return currency==='CNY'?`¥${major}（${minor} 分）`:`${major} ${currency}（${minor} ${currency} 最小单位）`;
}

export function createLaunchPreview({row,rows}, {brake,dataDir,permissions,executorPolicy,settings,commandFor,acpProviders,profile,provider,flowContext,assistantModel}) {
  function reviseScope(body) {
    const scope=body?.plan?.scope;
    if(!scope||typeof scope!=='object'||Array.isArray(scope)||!Array.isArray(scope.employeeIds))throw Object.assign(new Error('请重新提交完整的团队计划参数'),{statusCode:400});
    return scope;
  }
  function targets(path,body) {
    const [, ,group,id,section,key,action] = path.split('/').map(decodeURIComponent);
    if(group==='team-runs'){
      const record=row('SELECT body FROM team_runs WHERE id=?',id);
      if(!record)return [];
      const run=JSON.parse(record.body),scope=section==='revise'?reviseScope(body):run.scope;
      if(!Array.isArray(scope.employeeIds)||scope.employeeIds.some(employee=>typeof employee!=='string'||!employee.trim()))throw Object.assign(new Error('请重新提交完整的团队计划参数'),{statusCode:400});
      const base={project_id:run.projectId,team:run.fingerprint,revision:run.revision,phase:run.phase,budget:scope.budget,unknownCostAccepted:scope.unknownCostAccepted===true};
      if(section==='review'||(section==='decide'&&body?.action==='review')){
        const author=run.steps?.find(step=>step.id===run.current)?.employeeId??run.steps?.find(step=>!step.passed)?.employeeId;
        const agents=executorPolicy.list(run.projectId).filter(agent=>scope.employeeIds.includes(agent.id));
        const modelOf=agent=>provider(agent.id,agent.runtime)?.model||profile(agent.id)?.model||undefined;
        const authorModel=agents.find(agent=>agent.id===author)?modelOf(agents.find(agent=>agent.id===author)):undefined;
        const selected=eligibleReviewers(agents,author,Array.isArray(run.scope?.roles)?run.scope.roles.length:undefined,{authorModel,modelOf});
        if(selected.length<2)return [{...base,teamNotice:`独立审查者不足：少于 2 名独立审查者，交叉审查将停在待决定；当前圈选执行器中排除作者、同模型及重复模型后仅有 ${selected.length} 名可用的 claude/pi 已授权审查成员，请重新规划勾选`}];
        return selected.map(agent=>({...base,employee_id:agent.id}));
      }
      const target=section==='reassign'||section==='decide'?body?.employeeId:undefined;
      if(typeof target==='string'&&target.trim())return [{...base,employee_id:target}];
      return scope.employeeIds.map(employee_id=>({...base,employee_id}));
    }
    if (group==='assistant') {
      const session=row('SELECT id,project_id,version,status,work_mode FROM assistant_sessions WHERE id=? AND archived_at IS NULL AND deleted_at IS NULL',section);
      return session?[{...session,assistant:true,review:key==='delivery-review'}]:[];
    }
    if (key==='planning-meetings') {
      const session=row('SELECT project_id,plan_id,revision,status FROM coordination_sessions WHERE id=?',section);
      if (!session || !Array.isArray(body.participants) || !body.meetingId) throw new Error('请重新选择本次规划会议参与者');
      return body.participants.map((p,index)=>({...session,employee_id:p.employeeId,consultation:`${body.meetingId}-${index}`,estimate_minor:p.estimateMinor}));
    }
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
    if (group==='approvals') return rows('SELECT t.*,a.prompt_hash,a.target_path,substr(t.prompt,1,180) AS approval_summary FROM tasks t JOIN approvals a ON a.task_id=t.id WHERE a.id=?',id);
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
  function describe(task,body) {
    const limits=body.taskLimits;
    const {project_id:project,employee_id:agent} = task;
    if (task.teamNotice) {
      const view={name:'独立审查者不足',agent:'无可用审查者',runtime:'-',backend:'-',model:'-',cwd:'-',root:'-',decision:'review',cost:task.teamNotice};
      return {view,signature:digest([task,view])};
    }
    if (task.assistant) {
      const config=assistantModel(task.id);
      const root=realpathSync.native(row('SELECT path FROM projects WHERE id=?',project).path);
      const policy=permissions.get(project);
      const view={name:task.review?'独立审查':'主助手',agent:'apix',runtime:config.settings.apiType,backend:'会话模型',
        model:task.review?body.reviewer:config.settings.model,root,cwd:root,taskLimits:limits,
        decision:task.review?'review':permissions.decision(project,'apix'),
        cost:task.review?`费用未知，最多 ${body.callBudget} 次调用，至多 ${body.maxRepairs} 次由 ${config.settings.model} 返工，可能写入项目`:'费用未知，可能按用量收费'};
      return {view,signature:digest([task,view,policy,config.version,config.settings])};
    }
    const employee = agent && row('SELECT name,runtime,enabled,deleted_at FROM employees WHERE id=?',agent);
    const source = task.repository_id ? row('SELECT path FROM project_repositories WHERE id=? AND project_id=?',task.repository_id,project) : project && row('SELECT path FROM projects WHERE id=?',project);
    if (!employee?.enabled || employee.deleted_at || !source) throw new Error('执行目标已失效，请重新选择项目和执行器');
    const runtime = task.runtime || employee.runtime;
    const config = task.consultation ? {backend:'cli'} : settings(agent);
    const command = config.backend==='acp' ? acpProviders.get(agent) : commandFor(runtime);
    const route = provider(agent,runtime);
    const person = profile(agent);
    let root;
    try{root=realpathSync.native(source.path);}catch(error){throw Object.assign(new Error('项目目录不可用，请重新选择'),{statusCode:409,code:error?.code});}
    const access = executorPolicy.describe(project,{id:agent,name:employee.name,runtime:employee.runtime});
    const authorized = access.authorized && access.available && runtime===employee.runtime && access.backend===config.backend;
    if (task.consultation) {
      const view={authorized,name:employee.name,agent,runtime,backend:'无工具规划 CLI',root,cwd:join(dataDir,'consultations',task.consultation),
        model:(runtime==='pi'?route?.model:null)||person.model||'运行时默认',decision:'meeting',
        cost:task.estimate_minor==null?'费用未知，可能按用量收费':`估算 ${task.estimate_minor}（最小货币单位），实际费用未知`};
      return {view,signature:digest([task,access,view,command,route,person,permissions.get(project),permissions.get(project,agent)])};
    }
    const cwd = task.arena_id ? join(dataDir,'arena-worktrees',task.arena_id,task.id) : task.plan_id ? task.workspace_path || join(dataDir,'workspaces',task.id) : root;
    const flow = task.plan_id && flowContext({...task,runtime});
    const decision = flow?.effectivePermission ?? permissions.decision(project,agent);
    const stored = task.source_session_id
      ? row("SELECT json_extract(body,'$.taskLimits') AS limits FROM assistant_events WHERE session_id=? AND kind='task_started' ORDER BY id DESC LIMIT 1",task.source_session_id)?.limits
      : task.task_limits_json ?? task.task_limits;
    const taskLimits = limits ?? (typeof stored==='string' ? JSON.parse(stored) : stored);
    const view = {authorized,taskSummary:task.approval_summary,taskLimits:taskLimits && {files:taskLimits.files,network:taskLimits.network,commands:taskLimits.commands},name:employee.name,agent,runtime,backend:config.backend,model:flow?.effectiveModel || route?.model || person.model || '运行时默认',cwd,root,decision,
      cost:task.estimate_minor != null ? `${task.estimate_minor} ${task.budget_currency}（最小货币单位，估算）` : '费用未知，可能按用量收费'};
    if(task.budget)view.cost+=' · '+(task.budget.capMinor==null?'无硬金额上限':'上限 '+formatBudgetMinor(task.budget.capMinor,task.budget.currency))+' · 最多 '+task.budget.maxCalls+' 次';
    // 团队确认弹窗据此提前说明「费用未知会在调用前停下」。
    if(task.team)Object.assign(view,{capMinor:task.budget?.capMinor??null,unknownCostAccepted:task.unknownCostAccepted===true});
    if (flow?.costLimitMinor!=null) view.cost+=` · 节点费用上限（${flow.currency} 最小货币单位）${flow.costLimitMinor}`;
    return {view,signature:digest([task,employee,access,view,config,command,route,person,permissions.get(project),permissions.get(project,agent)])};
  }
  preview.identity=(project_id,employee_id)=>describe({project_id,employee_id},{}).signature;
  return preview;
  function preview(path,body) {
    brake.assertOpen();
    const list = targets(path,body).map(task=>describe(task,body));
    if (!list.length) throw new Error('找不到可预览的执行目标，请刷新');
    return {targets:list.map(item=>item.view),fingerprint:digest([brake.state().revision,path,body,list.map(item=>item.signature)])};
  };
}
