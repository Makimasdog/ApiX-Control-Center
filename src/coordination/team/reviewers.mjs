export const reviewerRuntimes=['pi','claude'];
// 交叉审查只从圈选执行器里排除作者后挑选：必须是已授权、可用、非 ACP 的 claude/pi 成员。
export function eligibleReviewers(agents,authorId,limit=Infinity){
 return agents.filter(a=>a.id!==authorId&&a.authorized&&a.available&&a.backend==='cli'&&reviewerRuntimes.includes(a.runtime)).slice(0,limit);
}
