/**
 * task-recovery-model.ts - 看板六列归类、需我处理判定与异常原因自然语言文案（纯函数）
 *
 * 约束：不碰 DOM / fetch；取消（cancelled）与拒绝（rejected）以及已被接续任务替代的旧任务统一退入 history，
 * 不占主看板六列、不进入「需我处理」。
 */
export type BoardColumnId = 'todo' | 'doing' | 'waiting' | 'confirm' | 'review' | 'done';

export interface BoardTaskLike {
  id: string;
  status: string;
  queue_reason?: string | null;
  plan_id?: string | null;
  conversation_id?: string | null;
  resumes_task_id?: string | null;
}

export interface BoardRunLike {
  status: string;
  runtime_phase?: string | null;
  pending_interactions?: number;
}

export const BOARD_COLUMNS: {id: BoardColumnId; name: string; mark: string; hint: string}[] = [
  {id: 'todo', name: '待办', mark: '--text-muted', hint: '已计划或排队中，等待调度执行'},
  {id: 'doing', name: '进行中', mark: '--warning', hint: '正在运行或正在执行停止指令'},
  {id: 'waiting', name: '等待中', mark: '--accent', hint: '等待启动审批，或运行中等待你回答/确认交互'},
  {id: 'confirm', name: '待确认', mark: '--danger', hint: '状态未知、失败、阻塞或验收未通过，需要你就地处理'},
  {id: 'review', name: '待验收', mark: '--success', hint: '执行完成，等待你验收交付结果'},
  {id: 'done', name: '已结束', mark: '--border', hint: '已验收完成的任务'},
];

export const HISTORY_STATUSES = new Set(['cancelled', 'rejected']);

export function buildSupersededSet(tasks: {id: string; resumes_task_id?: string | null}[]): Set<string> {
  const set = new Set<string>();
  for (const task of tasks) if (task.resumes_task_id) set.add(task.resumes_task_id);
  return set;
}

export function isHistoryTask(task: BoardTaskLike, superseded?: Set<string>): boolean {
  return HISTORY_STATUSES.has(task.status) || Boolean(superseded?.has(task.id));
}

export function classifyBoardColumn(task: BoardTaskLike, run?: BoardRunLike | null, superseded?: Set<string>): BoardColumnId | 'history' {
  if (isHistoryTask(task, superseded)) return 'history';
  switch (task.status) {
    case 'accepted': return 'done';
    case 'completed': return 'review';
    case 'awaiting_approval': return 'waiting';
    case 'unknown':
    case 'failed':
    case 'blocked':
    case 'needs_revision': return 'confirm';
    case 'running': {
      const phase = run?.runtime_phase ?? '';
      if ((Number(run?.pending_interactions) || 0) > 0 || phase === 'waiting_input' || phase === 'waiting_approval') return 'waiting';
      return 'doing';
    }
    case 'stopping': return 'doing';
    default: return 'todo';
  }
}

export function isTaskNeedsMine(task: BoardTaskLike, run?: BoardRunLike | null, superseded?: Set<string>): boolean {
  if (isHistoryTask(task, superseded)) return false;
  if (task.status === 'awaiting_approval' || task.status === 'completed') return true;
  if (['unknown', 'failed', 'blocked', 'needs_revision'].includes(task.status)) return true;
  return task.status === 'running' && ((Number(run?.pending_interactions) || 0) > 0 || run?.runtime_phase === 'waiting_input' || run?.runtime_phase === 'waiting_approval');
}

const RAW_STATUS_CN: Record<string, string> = {
  planned: '已生成计划', queued: '排队等待中', blocked: '已阻塞', awaiting_approval: '等待批准启动',
  running: '执行中', stopping: '正在停止', completed: '待验收', accepted: '已验收', cancelled: '已取消',
  failed: '执行失败', unknown: '状态未知', rejected: '已拒绝', needs_revision: '验收未通过',
};

export function taskStatusLabel(status: string): string { return RAW_STATUS_CN[status] ?? status; }

export function boardReasonText(task: BoardTaskLike, run?: BoardRunLike | null, superseded?: Set<string>): string {
  if (superseded?.has(task.id)) return '该任务已由新的重试任务接续，保留此记录仅供历史追溯。';
  if (task.status === 'cancelled') return '任务已取消或确认原进程停止后安全结束，已退入历史归档，不再阻塞对话或占用提醒。';
  if (task.status === 'rejected') return '启动审批已被拒绝，任务未执行并已退入历史归档。';
  if (task.status === 'unknown') return '上一次运行中断或服务重启后没有拿到可靠的进程退出确认，系统无法确认原进程是否仍在写文件，因此暂时锁定了该对话的新发送。请先「核实状态」；系统只会在确认进程退出后才自动结束，否则需你人工「确认已停止并解锁」。';
  if (task.status === 'blocked') return task.queue_reason || '前置任务未完成或执行交接存在冲突，当前步骤暂时无法继续推进。可查看冲突文件、选择换 Agent 重试或放弃该任务。';
  if (task.status === 'failed') return '上一轮执行未成功结束。你可以核对下方真实失败信息后重试、换用其他 Agent 重试，或放弃该任务（不会自动重放旧副作用）。';
  if (task.status === 'needs_revision') return '上次验收未通过，需要按修改意见重新执行。可补充修改要求后直接重试，或放弃该任务。';
  if (task.status === 'awaiting_approval') return '任务已创建，按当前项目权限设置正在等待你批准启动。批准后才会调用外部 Agent 读取或修改项目。';
  if (task.status === 'completed') return '运行已结束并产出交付结果，等待你核对交付与代码变更后通过验收或要求修改。';
  if (task.status === 'running' && run && ((Number(run.pending_interactions) || 0) > 0 || run.runtime_phase === 'waiting_input')) return 'Agent 正在运行中，但有操作审批或问题正在等待你回答，回答后才会继续。';
  if (task.status === 'running') return '任务正在执行，你可以随时请求停止本轮运行。';
  if (task.status === 'stopping') return '已发出停止请求，正在等待原进程退出确认。若长时间无变化可先核实进程状态。';
  if (task.status === 'queued') return task.queue_reason ? '排队中：' + task.queue_reason : '任务已进入执行队列，将按并发与授权规则自动派发。';
  if (task.status === 'accepted') return '任务已通过验收，交付已冻结并归档为已结束。';
  return '任务当前状态为「' + (RAW_STATUS_CN[task.status] ?? task.status) + '」。';
}

const OPTION_LABELS: Record<string, string> = {
  allow: '批准执行', approve: '批准执行', approved: '批准执行', yes: '同意', ok: '同意',
  deny: '拒绝本次', reject: '拒绝本次', rejected: '拒绝本次', no: '不同意', cancel: '取消',
  'manually-retry': '人工重试', retry: '重试任务', 'change-approach': '换思路重试', abandon: '放弃任务',
};

export function gateOptionLabel(option: string): string {
  return OPTION_LABELS[option] ?? option;
}

export function gateReasonText(gate: {kind: string; body: Record<string, unknown>; source?: string}): string {
  const lastError = typeof gate.body.lastError === 'string' ? gate.body.lastError.trim() : '';
  switch (gate.kind) {
    case 'approval': return '外部 Agent 请求执行受权限约束的操作。只有你明确批准后才会继续；拒绝后本次任务标记为已拒绝并退入历史。';
    case 'question': return '角色或协调流程停在一个需要人工选择的问题上。可直接点击下方选项，或在自由输入框写明决定。';
    case 'blocked': return '任务被前置依赖、代码冲突或权限边界挡住。你可以跳到看板查看具体原因、定位冲突文件或换 Agent 重试。';
    case 'stalled': return '运行在租约时间内没有新的活动信号。注意：失联不等于进程已退出，请点击「核实状态」或人工确认停止后再结束/重试，切勿盲目并发重跑。' + (gate.body.silentMs ? '（已约 ' + Math.round(Number(gate.body.silentMs) / 60000) + ' 分钟无信号）' : '');
    case 'failure': return (gate.body.terminal ? '该任务连续失败已达上限，系统已停止自动重试。' : '该任务多次执行失败，需要你决定下一步。') + (lastError ? ' 最近错误：' + lastError.slice(0, 180) : '');
    default: return '来源 ' + (gate.source || '系统') + ' 发起了一条待人工确认事项。';
  }
}
