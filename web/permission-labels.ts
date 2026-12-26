// ISS-011：执行权限的中文显示集中在这里。主对话执行方式下拉、应用设置「项目执行方式」
// 与工作流编排「权限上限/生效权限/验收」共用同一套映射，任何一处都不再直接透出
// ask_approval / ask / allow / deny / none 等英文枚举。
export type PermissionMode='read_only'|'ask_approval'|'full_access';
export type PermissionIntent=PermissionMode|'inherit';
// 工作流运行态把权限折算成 allow / ask / deny 三档，与上面的模式一一对应。
export type PermissionDecision='allow'|'ask'|'deny';
export type AcceptanceStatus='none'|'accepted'|'rejected';

// 主术语在前、旧称括注在后，三处显示完全一致。
export const permissionLabels:Record<PermissionIntent,string>={
  inherit:'继承员工项目权限',
  full_access:'自动执行（完全访问）',
  ask_approval:'逐次确认（请求批准）',
  read_only:'只读（只读规划）',
};
// 紧凑位置（窄屏下拉、徽标、行内摘要）用的短标签。
export const permissionShortLabels:Record<PermissionIntent,string>={
  inherit:'继承员工权限',
  full_access:'自动执行',
  ask_approval:'逐次确认',
  read_only:'只读',
};
// 每档的真实后果，用于悬停说明与提升权限确认。
export const permissionNotes:Record<PermissionMode,string>={
  full_access:'可修改当前项目文件、运行命令与测试，可能产生模型费用。',
  ask_approval:'每次写入或运行命令前先等你批准，可能产生模型费用。',
  read_only:'禁止写入项目文件与运行命令，仍可发送消息（模型可能收费）。',
};
const decisionLabels:Record<PermissionDecision,string>={
  allow:'自动执行',
  ask:'逐次确认',
  deny:'只读',
};
const acceptanceLabels:Record<AcceptanceStatus,string>={
  none:'尚未验收',
  accepted:'已通过验收',
  rejected:'已退回修改',
};
// 三处共用的档位顺序：最宽的在前，只读在后。
export const PERMISSION_MODE_ORDER:readonly PermissionMode[]=['full_access','ask_approval','read_only'];

function known(table:Record<string,string>,value:unknown):value is string{
  return typeof value==='string'&&Object.prototype.hasOwnProperty.call(table,value);
}
export function isPermissionMode(value:unknown):value is PermissionMode{
  return known(permissionLabels,value)&&value!=='inherit';
}
// 未知值一律落到可读兜底文案，绝不原样回显英文枚举。
export function permissionLabel(value:string|null|undefined,fallback='未查询到'):string{
  return known(permissionLabels,value)?permissionLabels[value as PermissionIntent]:fallback;
}
export function permissionShortLabel(value:string|null|undefined,fallback='未查询到'):string{
  return known(permissionShortLabels,value)?permissionShortLabels[value as PermissionIntent]:fallback;
}
export function permissionDecisionLabel(value:string|null|undefined,fallback='未查询到'):string{
  return known(decisionLabels,value)?decisionLabels[value as PermissionDecision]:fallback;
}
export function acceptanceStatusLabel(value:string|null|undefined,fallback=acceptanceLabels.none):string{
  return known(acceptanceLabels,value)?acceptanceLabels[value as AcceptanceStatus]:fallback;
}
// 主对话执行方式下拉：窄屏下宽度有限，可见文本用紧凑短标签，完整术语与后果放悬停提示。
export function permissionOption(value:PermissionMode,selected:boolean,disabled=false,suffix=''):string{
  return `<option value="${value}"${selected?' selected':''}${disabled?' disabled':''} title="${permissionLabels[value]}：${permissionNotes[value]}">${permissionShortLabels[value]}${suffix}</option>`;
}
// 只有从受限档位切到「自动执行」才是提升权限，需要确认；降级与同级切换直接放行。
export function needsEscalationConfirm(from:string|null|undefined,to:string):boolean{
  return to==='full_access'&&(from==='read_only'||from==='ask_approval');
}
export function escalationConfirmMessage(from:string):string{
  const fromLabel=permissionLabel(from);
  return `把当前项目的执行方式从「${fromLabel}」提升为「${permissionLabels.full_access}」？\n\n`
    +`提升后 ApiX 可以在当前项目直接修改文件、运行命令和测试，并可能产生模型费用。`
    +`这是项目级授权：应用设置里的「项目执行方式」会同步变为同一档位。\n\n`
    +`选择「取消」将保持「${fromLabel}」，不会写入任何权限变更。`;
}
// 主对话悬停说明里明确作用范围。
export const projectScopeNote='此执行方式作用于当前项目，并与「应用与协作设置 → 执行与并发 → 项目执行方式」保持同一档位；切换后会在下次发送消息时写入项目授权，取消提升不会写入。';

export interface ModeChangeOutcome{
  /** 下拉框最终应显示的档位 */
  mode:string;
  /** 已确认档位：下一次提升确认的比较基准 */
  confirmed:string;
  /** 是否需要提交保存（false 时调用方不得发起任何权限写入） */
  dirty:boolean;
  /** 本次切换是否弹出了提升确认 */
  asked:boolean;
}
// 执行方式切换的完整决策：提升权限先确认，取消就原样回退且不标记待保存。
// 单独抽出来是为了让「取消后不写入」能被单测直接断言，而不必依赖浏览器。
export function resolveModeChange(
  confirmed:string|null|undefined,
  next:string,
  confirm:(message:string)=>boolean,
  previousDirty=false,
):ModeChangeOutcome{
  const current=typeof confirmed==='string'&&confirmed?confirmed:'';
  if(needsEscalationConfirm(current,next)){
    if(!confirm(escalationConfirmMessage(current))) return {mode:current,confirmed:current,dirty:previousDirty,asked:true};
    return {mode:next,confirmed:next,dirty:true,asked:true};
  }
  return {mode:next,confirmed:next,dirty:true,asked:false};
}
