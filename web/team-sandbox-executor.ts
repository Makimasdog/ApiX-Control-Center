import {transition,judge,actionable,recoveryChoice} from '../src/coordination/team/state-machine.js';
import type {Action,TeamPhase,Review} from '../src/coordination/team/contracts.js';
export function subtotal(template:string,quantity:number){
 const match=/^subtotal = 12 × max\(([01]), quantity\)$/.exec(template);
 if(!match)throw new Error('规则模板错误');
 return 12*Math.max(Number(match[1]),quantity);
}
export function simulate(scene:string){
 const files=new Map<string,string>(),events:string[]=[],queue:Action[]=[];
 let revision=1,stopRevision=0,phase:TeamPhase='draft';
 function move(event:string,note:string){phase=transition(phase,event);events.push(phase+' · '+note);}
 move('preview','拆解购物车小计');move('ready','分配作者和两个审查视角');move('confirm','确认虚拟范围');
 const code='cart.rule',agents=['作者 A','作者 B'];let author=agents[0]!;
 if(scene==='limit'||scene==='stop'){
  const status=scene==='limit'?429:503;
  const candidate=agents.find(a=>a!==author);
  const kind=recoveryChoice({kind:status===429?'rate_limit':'unavailable',message:String(status)},{action:'retry'},true,candidate,1,1);
  move('failure',status+' · '+(kind==='relay'?'建议接力到 '+candidate:'退避 5 秒'));
  if(kind==='relay'){author=candidate!;move('dispatch','原执行结束，已接力到 '+author);}
  else{
   queue.push({kind:'retry',employeeId:author,revision,stopRevision,dueAt:5000,stepId:code,instruction:''});
   events.push('planned · retry @ 5000 ms');revision++;stopRevision++;move('pause','全局急停 · cancelled · 旧版本失效');
   return {phase,events,queue:'已取消 1 项 · 急停',resume(){move('resume','重新核对现场');const count=queue.filter(a=>actionable(a,revision,stopRevision,6000)).length;events.push('到期后重放 '+count+' 项');return phase;}};
  }
 }
 let last='';
 for(let round=0;round<2;round++){
  const min=scene==='repair'&&!last?1:0;
  files.set(code,'subtotal = 12 × max('+min+', quantity)');
  const rule=files.get(code)!;
  const checks=[[2,24],[0,0],[-1,0]].map(([q,want])=>({q,want,got:subtotal(rule,q!)}));
  const failed=checks.filter(c=>c.got!==c.want);
  const fingerprint=JSON.stringify([rule,checks]);
  move('complete',author+' · '+code+'\n'+(last?'- '+last+'\n':'')+'+ '+rule+'\n'+checks.map(c=>'数量 '+c.q+' → '+c.got+' / 预期 '+c.want).join(' · '));
  const roles=['正确性','测试'];
  const reviews:Review[]=roles.map(role=>({role,findings:failed.map(c=>'P1 数量 '+c.q),verdict:failed.length?'repair':role==='测试'&&scene==='dispute'?'arbitrate':'pass'}));
  const decision=judge(reviews,{action:failed.length?'repair':'pass',reason:failed.length?'P1 边界错误，修复数量下限':'两项审查通过'},roles,fingerprint!==last,1-round);
  if(decision.action==='arbitrate'){move('ask',decision.reason+'，等待仲裁');break;}
  move(decision.action,decision.reason);
  if(decision.action==='pass'){move('finish','尚未合并，等待你检查与决定');break;}
  last=rule;move('dispatch','原作者修复，重新冻结证据');
 }
 return {phase,events,queue:'无待执行动作'};
}
