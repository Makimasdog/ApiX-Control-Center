/**
 * worker-start.ts - 从工作项启动一个子 Agent
 *
 * 所属层级：Bot 编排层
 * 核心功能：
 *   1. 校验 Bot、工作项和员工，拒绝给已结束的工作项或已有活跃 worker 的工作项重复开工
 *   2. 把工作项内容整理成任务说明，交给已有的任务创建与调度路径
 *   3. 回写 worker/task/run 关联，并把工作项切到 in-progress
 *
 * 边界：
 *   - 这里不直接启动进程，也不另建调度；任务创建、审批、worktree 和 runtime 由注入的
 *     现有实现负责，worker-start 只做工作项侧的编排与一致性校验。
 */
import {BotItemError, type BotItems, type BotItemRecord} from './item-store.js';

export interface WorkerEmployee {id: string; name?: string; runtime: string}
export interface StartedWorker {item: BotItemRecord; taskId: string; employeeId: string}

interface WorkerStartDeps {
  items: BotItems;
  assertBot(botId: string): {id: string; status?: string};
  /** 选择员工：优先用户指定，其次由调用方按现有调度候选挑选。 */
  pickEmployee(projectId: string, employeeId?: string): WorkerEmployee | null;
  /** 复用现有任务创建（含审批记录、计划、worktree 上下文）。 */
  createTask(input: {projectId: string; employeeId: string; prompt: string; title: string; botId: string; itemId: string}): {taskId: string};
  /** 复用现有队列推进；不在这里直接调用 launch。 */
  start(taskId: string): void | Promise<void>;
  /** 判断任务是否仍在执行，用于阻止同一工作项重复开工。 */
  activeTask(taskId: string): boolean;
}

function workerPrompt(item: BotItemRecord) {
  return [
    `工作项：${item.title}`,
    item.description ? `说明：${item.description}` : '',
    item.done_means ? `完成标准：${item.done_means}` : '',
    `来源工作项：${item.id}。完成后在最终回复列出改动和已有检查结果；需要 owner 决定时明确说明卡点与可选项。`,
  ].filter(Boolean).join('\n\n').slice(0, 20000);
}

export type BotWorkerStart = ReturnType<typeof createBotWorkerStart>;

export function createBotWorkerStart(deps: WorkerStartDeps) {
  function startWorker(botId: string, itemId: string, input: Record<string, unknown>): StartedWorker {
    if (!itemId) throw new BotItemError('INVALID_ARGUMENTS', '缺少工作项标识', 400);
    const item = deps.items.get(botId, itemId);
    if (['done', 'canceled'].includes(item.status)) throw new BotItemError('ITEM_TERMINAL', '已结束的工作项不能再启动 worker', 409);
    const existing = item.links.filter(link => link.kind === 'task' && deps.activeTask(link.ref));
    if (existing.length) throw new BotItemError('ITEM_WORKER_ACTIVE', '该工作项已有执行中的 worker', 409, {taskId: existing[0]!.ref});
    const projectId = String(input.projectId ?? '').trim();
    if (!projectId) throw new BotItemError('INVALID_ARGUMENTS', '缺少项目标识', 400);
    const employee = deps.pickEmployee(projectId, typeof input.employeeId === 'string' ? input.employeeId : undefined);
    if (!employee) throw new BotItemError('ITEM_NO_WORKER', '没有满足当前权限、额度与能力约束的员工', 409);
    const {taskId} = deps.createTask({projectId, employeeId: employee.id, prompt: workerPrompt(item), title: item.title, botId: item.bot_id, itemId: item.id});
    deps.items.link(item.bot_id, item.id, {kind: 'worker', ref: employee.id});
    deps.items.link(item.bot_id, item.id, {kind: 'task', ref: taskId});
    deps.items.comment(item.bot_id, item.id, {author: 'apix', body: `已启动 worker ${employee.name ?? employee.id}，任务 ${taskId}。`}, `worker-start:${taskId}`);
    const current = deps.items.get(item.bot_id, item.id);
    if (current.status !== 'in-progress') deps.items.transition(item.bot_id, item.id, {status: 'in-progress', version: current.version});
    void Promise.resolve(deps.start(taskId)).catch(() => undefined);
    return {item: deps.items.get(item.bot_id, item.id), taskId, employeeId: employee.id};
  }

  /** workers - 每个工作项当前的 worker/task/run 关联；供 Bot 工作项面板读取。 */
  function workers(botId: string) {
    deps.assertBot(botId);
    return deps.items.list(botId).map(item => ({
      id: item.id,
      title: item.title,
      status: item.status,
      version: item.version,
      workers: item.links.filter(link => link.kind === 'worker').map(link => link.ref),
      tasks: item.links.filter(link => link.kind === 'task').map(link => ({id: link.ref, active: deps.activeTask(link.ref)})),
      runs: item.links.filter(link => link.kind === 'run').map(link => link.ref),
    }));
  }

  return {startWorker, workers};
}
