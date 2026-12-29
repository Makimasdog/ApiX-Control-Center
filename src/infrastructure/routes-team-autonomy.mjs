import {get,post,messageLimit} from './route-definition.mjs';
import {deliveryReport} from '../../dist/src/coordination/team/delivery-report.js';
export function createTeamRoutes({repository,orchestrator,capabilities,row,executorPolicy,redact,permissions}){
 const owner={strictOwner:true};
 function project(id){if(!row('SELECT id FROM projects WHERE id=?',id))throw Object.assign(new Error('项目不存在'),{statusCode:404});return id;}
 function run(ctx){
  const item=repository.get(ctx.m[1]);project(item.projectId);
  const requested=ctx.body?.projectId??ctx.query?.get('projectId');
  if(requested&&requested!==item.projectId)throw Object.assign(new Error('项目不匹配'),{statusCode:403});
  return item;
 }
 function ready(){if(!capabilities.available)throw Object.assign(new Error('自主开发模块未就绪，请检查能力列表'),{statusCode:409});}
 return [
  post(/^\/api\/team-runs\/([^/]+)\/relay-preview$/,async ctx=>{
   ready();const item=run(ctx);
   try{return await orchestrator.previewRelay(item.id,ctx.body.employeeId);}
   catch(error){throw Object.assign(new Error(error.teamReason||'无法预览接力，请核实原运行、权限及 Git 状态'),{statusCode:409});}
  },messageLimit,owner),
  get(/^\/api\/team-autonomy\/capabilities$/,({query})=>{
   const id=query?.get('projectId');if(!id)return capabilities;
   const employees=executorPolicy.list(project(id)).filter(a=>a.available&&a.authorized&&a.backend!=='acp'&&permissions.decision(id,a.id)!=='deny').map(({id,name})=>({id,name}));
   return {...capabilities,employees};
  },owner),
  get(/^\/api\/projects\/([^/]+)\/team-runs$/,({m})=>repository.list(project(m[1])).map(r=>({...r,status:r.phase,goal:r.scope.goal,updatedAt:new Date(r.updatedAt).toISOString(),members:r.scope.employeeIds,
   steps:r.steps.map(s=>({...s,status:s.passed?'completed':s.taskId?'assigned':'pending'})),taskIds:repository.db.prepare('SELECT task_id FROM team_steps WHERE run_id=? ORDER BY rowid').all(r.id).map(s=>s.task_id)})),owner),
  post(/^\/api\/projects\/([^/]+)\/team-runs\/preview$/,({m,body})=>{ready();return orchestrator.preview(project(m[1]),body);},messageLimit,owner),
  post(/^\/api\/projects\/([^/]+)\/team-runs$/,({m,body})=>{ready();return orchestrator.create(project(m[1]),body);},messageLimit,owner),
  get(/^\/api\/team-runs\/([^/]+)$/,ctx=>{const item=run(ctx);return {...item,pending:repository.pending(item.id)};},owner),
  get(/^\/api\/team-runs\/([^/]+)\/events$/,ctx=>redact(repository.events(run(ctx).id),false),owner),
  get(/^\/api\/team-runs\/([^/]+)\/report$/,ctx=>redact(deliveryReport(repository,run(ctx).id),false),owner),
  post(/^\/api\/team-runs\/([^/]+)\/(confirm|pause|resume|stop|reassign|revise|decide)$/,ctx=>{
   const type=ctx.m[2];if(!['pause','stop'].includes(type))ready();
   return orchestrator.advance(run(ctx).id,{...ctx.body,type});
  },messageLimit,owner),
 ];
}
