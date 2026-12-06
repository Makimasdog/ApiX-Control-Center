/**
 * 验收指令解析 - 正则匹配中文"确认验收"命令，解析任务验收请求
 *
 * 所属层级：协调层 - 工作流与恢复
 * 核心功能：
 *   1. 解析用户输入的中文验收指令（如"确认验收"、"验收通过 任务 1"等）
 *   2. 仅匹配明确的确认命令，疑问句、引用、否定句不会触发状态变更
 *   3. 支持可选的任务编号（1-999），不指定时表示验收全部任务
 * 依赖关系：
 *   - 被协调层主循环调用以判断用户是否发出了验收指令
 *   - 不依赖其他 coordination 模块
 */
// 仅明确命令可授权验收；疑问句、引号和否定句不得变更任务状态
export function taskAcceptanceRequest(content:string):{taskNumber?:number}|null {
  const value=content.trim();
  // 正则匹配两种验收指令格式：
  // 格式一：[请]确认验收通过|确认验收|验收通过|通过验收 [任务 N]
  // 格式二：[请]确认|通过 任务 N [的]验收
  const match=/^(?:请)?(?:确认验收通过|确认验收|验收通过|通过验收)(?:\s*(?:任务\s*)?([1-9]\d{0,2}))?[。！!]?$/.exec(value)
    ?? /^(?:请)?(?:确认|通过)\s*任务\s*([1-9]\d{0,2})\s*(?:的)?验收[。！!]?$/.exec(value);
  // 匹配成功返回任务编号（若有），否则返回 null 表示非验收指令
  return match?{...(match[1]?{taskNumber:Number(match[1])}:{})}:null;
}

/**
 * workerItemOutcome - 把 worker 终态映射成 Bot 工作项状态
 *
 * 完成不直接算 done：交回 needs-you 让 owner 核对；失败/中断停在 waiting 等待处理。
 * 执行中只用于启动后的状态对齐，不单独产生完成评论。
 */
export function workerItemOutcome(status:string):{state:'in-progress'|'needs-you'|'waiting';label:string}|null {
  if(['completed','accepted'].includes(status))return {state:'needs-you',label:'worker 已完成，等待你核对'};
  if(['failed','blocked','unknown','cancelled','rejected','needs_revision'].includes(status))return {state:'waiting',label:'worker 未完成，等待处理'};
  if(['running','queued','awaiting_approval'].includes(status))return {state:'in-progress',label:'worker 正在执行'};
  return null;
}
