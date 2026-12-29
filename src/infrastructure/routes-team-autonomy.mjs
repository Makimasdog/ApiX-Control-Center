import {get,post,messageLimit} from './route-definition.mjs';
import {deliveryReport} from '../../dist/src/coordination/team/delivery-report.js';
export function createTeamRoutes({repository,orchestrator,capabilities,row,executorPolicy,redact,permissions,workspaceChanges=async()=>null}){
 const owner={strictOwner:true};
 function requested(...values){
  const ids=[...new Set(values.filter(value=>typeof value==='string'&&value.trim()))];
  if(ids.length>1)throw Object.assign(new Error('项目参数不一致'),{statusCode:400});
  return ids[0];
 }
 function project(id){if(!row('SELECT id FROM projects WHERE id=?',id))throw Object.assign(new Error('项目不存在'),{statusCode:404});return id;}
 function scoped(ctx){return project(requested(ctx.m[1],ctx.body?.projectId,ctx.query?.get('projectId')));}
 function run(ctx){
  const item=repository.get(ctx.m[1]);project(item.projectId);
  const requestedId=requested(ctx.body?.projectId,ctx.query?.get('projectId'));
  if(requestedId&&requestedId!==item.projectId)throw Object.assign(new Error('项目不匹配'),{statusCode:403});
  return item;
 }
 function ready(){if(!capabilities.available)throw Object.assign(new Error('自主开发模块未就绪，请检查能力列表'),{statusCode:409});}
 return [
  post(/^\/api\/team-runs\/([^/]+)\/relay-preview$/,async ctx=>{
   ready();const item=run(ctx);
   try{return await orchestrator.previewRelay(item.id,ctx.body.employeeId,ctx.body.stepId);}
   catch(error){throw Object.assign(new Error(error.teamReason||error.message||'无法预览接力，请核实原运行、权限及 Git 状态'),{statusCode:409});}
  },messageLimit,owner),
  get(/^\/api\/team-autonomy\/capabilities$/,({query})=>{
   const id=query?.get('projectId');if(!id)return capabilities;
   const employees=executorPolicy.list(project(id)).filter(a=>a.available&&a.authorized&&a.backend!=='acp'&&permissions.decision(id,a.id)!=='deny').map(({id,name})=>({id,name}));
   return {...capabilities,employees};
  },owner),
  get(/^\/api\/projects\/([^/]+)\/team-runs$/,ctx=>repository.list(scoped(ctx)).map(r=>({...r,status:r.phase,goal:r.scope.goal,updatedAt:new Date(r.updatedAt).toISOString(),members:r.scope.employeeIds,
   steps:r.steps.map(s=>({...s,status:s.passed?'completed':s.taskId?'assigned':'pending'})),taskIds:repository.db.prepare('SELECT task_id FROM team_steps WHERE run_id=? ORDER BY rowid').all(r.id).map(s=>s.task_id)})),owner),
  post(/^\/api\/projects\/([^/]+)\/team-runs\/preview$/,async ctx=>{ready();const plan=await orchestrator.preview(scoped(ctx),ctx.body);return {...plan,workspace:await workspaceChanges(ctx.m[1])};},messageLimit,owner),
  post(/^\/api\/projects\/([^/]+)\/team-runs$/,ctx=>{ready();return orchestrator.create(scoped(ctx),ctx.body);},messageLimit,owner),
  get(/^\/api\/team-runs\/([^/]+)$/,ctx=>{const item=run(ctx);return {...item,pending:repository.pending(item.id)};},owner),
  get(/^\/api\/team-runs\/([^/]+)\/events$/,ctx=>redact(repository.events(run(ctx).id),false),owner),
  get(/^\/api\/team-runs\/([^/]+)\/report$/,ctx=>redact(deliveryReport(repository,run(ctx).id),false),owner),
  post(/^\/api\/team-runs\/([^/]+)\/(confirm|pause|resume|stop|reassign|revise|decide)$/,ctx=>{
   const type=ctx.m[2];if(!['pause','stop'].includes(type))ready();
   return orchestrator.advance(run(ctx).id,{...ctx.body,type});
  },messageLimit,owner),
 ];
}
