import {createTeamRepository,conflict} from '../../../dist/src/coordination/team/repository.js';
import {createTeamOrchestrator} from '../../../dist/src/coordination/team/orchestrator.js';
import {createTeamExecution} from './execution-adapter.mjs';
import {loadDefaultPorts} from './default-ports.mjs';
import {createTeamRoutes} from '../../infrastructure/routes-team-autonomy.mjs';
export async function registerTeamAutonomy(deps){
 const repository=createTeamRepository(deps.db),execution=deps.execution??createTeamExecution(deps);
 let loaded;
 try{loaded=deps.ports?{ports:deps.ports,modules:{plan:true,relay:true,review:true,recovery:true},routes:[]}:await loadDefaultPorts(deps);}
 catch(error){if(!error.modules)throw error;loaded={modules:error.modules,routes:[]};}
 const {ports,modules}=loaded;
 const orchestrator=createTeamOrchestrator({repository,execution,ports,context:deps.context??deps,globalStop:deps.globalStop});
 orchestrator.reconcile();
 const service={...deps,repository,orchestrator,workspaceChanges:id=>workspaceChanges(deps,id),capabilities:{modules,available:!!ports,mode:'local_rules'}};
 const routes=[...createTeamRoutes(service),...loaded.routes.flatMap(factory=>factory(deps)),...(deps.extraRoutes??[])];
 function pauseAll(){
  for(const run of repository.list())void orchestrator.advance(run.id,{type:'pause'}).catch(()=>console.error('团队暂停未完成，请核实进程'));
 }
 function tick(){
  if(deps.globalStop.paused()){pauseAll();return;}
  if(ports)for(const run of repository.list())void orchestrator.advance(run.id,{type:'tick'}).catch(()=>console.error('团队推进中断，请核实任务'));
 }
 function assertTask(task){
  const link=deps.row('SELECT * FROM team_steps WHERE task_id=?',task.id);
  if(!link)return;
  const run=repository.get(link.run_id);
  if(!ports||run.phase!=='running'||run.revision!==link.revision||run.projectId!==task.project_id||task.employee_id!==link.employee_id||run.stopRevision!==deps.globalStop.state().revision||!run.steps.some(s=>s.taskId===task.id&&!s.passed)||run.scope.budget.deadlineAt&&Date.parse(run.scope.budget.deadlineAt)<=Date.now())conflict('团队派工已失效');
  orchestrator.verify(run);
 }
 function assertUnmanaged(id){
  if(deps.row("SELECT 1 FROM team_steps s JOIN team_runs r ON r.id=s.run_id WHERE s.task_id=? AND r.phase NOT IN ('stopped','awaiting_delivery')",id))conflict('此任务由自主开发控制台接管，请在团队运行内决定');
 }
 return {routes,repository,orchestrator,tick,pauseAll,assertTask,assertUnmanaged};
}
const sensitivePath=/(^|[\\/])(?:\.env(?:\.|rc|$)|id_(?:rsa|ed25519|ecdsa|dsa)(?:$|[.])|.*\.(?:key|pem|pfx)$)/i;
// 只展示项目内相对路径，敏感文件不进入提示清单。
async function workspaceChanges(deps,projectId){
 if(!deps.projectGit)return null;
 let git=null;
 try{git=await deps.projectGit.getStatus(projectId);}catch{return null;}
 if(!git?.isRepo||git.probeFailed)return null;
 const paths=[...new Set([...(git.staged??[]),...(git.changes??[]),...(git.untracked??[])].map(item=>item?.path))]
  .filter(path=>typeof path==='string'&&path&&!path.startsWith('/')&&!path.startsWith('\\')&&!/^[A-Za-z]:/.test(path)&&!sensitivePath.test(path));
 return {count:paths.length,files:paths.slice(0,50),truncated:paths.length>50||!!git.truncated};
}
