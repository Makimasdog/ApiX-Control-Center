export const reviewerRuntimes=['pi','claude'];
// 交叉审查只从圈选执行器里排除作者、同模型及重复模型的成员后挑选：必须是已授权、可用、非 ACP 的 claude/pi 成员。
// 模型为空的员工无法证明模型独立，按员工维度保留，不按空模型互相去重。
export function eligibleReviewers(agents,authorId,limit=Infinity,{authorModel,modelOf}={}){
 const seenModels=new Set();
 const authorKey=typeof authorModel==='string'&&authorModel.trim()?authorModel.trim().toLowerCase():'';
 const modelFor=agent=>{const value=typeof modelOf==='function'?modelOf(agent):agent.model;return typeof value==='string'&&value.trim()?value.trim():''};
 return agents.filter(a=>{
  if(a.id===authorId||!a.authorized||!a.available||a.backend!=='cli'||!reviewerRuntimes.includes(a.runtime))return false;
  const model=modelFor(a),key=model.toLowerCase();
  if(model&&authorKey&&key===authorKey)return false;
  if(model){if(seenModels.has(key))return false;seenModels.add(key);}
  return true;
 }).slice(0,limit);
}
