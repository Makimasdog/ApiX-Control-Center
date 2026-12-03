/**
 * 待办计数的模块级发布/订阅
 *
 * 为什么不是每个组件自己拉接口：协作页面板和侧边栏徽标看的是同一个数，
 * 各拉一次既浪费又会短暂不一致。这里让面板作为发布者写入，徽标作为订阅者读，
 * 没有发布者时返回 null，调用方自己回退（例如页面还没打开）。
 *
 * 每个发布者一个 token：多个挂载面同时发布同一个项目时互不覆盖。
 */
type Listener = () => void;

const publishers = new Map<string, Map<symbol, number>>();
const listeners = new Set<Listener>();

function emit() {
  for (const listener of [...listeners]) {
    try {
      listener();
    } catch {
      // 单个订阅者出错不影响其它订阅者
    }
  }
}

/** 发布某个项目的待办数；count 为 null 表示这个发布者退场 */
export function publishGateCount(projectId: string, token: symbol, count: number | null) {
  if (!projectId) return;
  const slots = publishers.get(projectId);
  if (count === null || !Number.isFinite(count)) {
    if (!slots?.delete(token)) return;
    if (!slots.size) publishers.delete(projectId);
    emit();
    return;
  }
  const next = slots ?? new Map<symbol, number>();
  if (next.get(token) === count && publishers.has(projectId)) return;
  next.set(token, count);
  publishers.set(projectId, next);
  emit();
}

/** 读当前发布的计数；没有任何发布者时返回 null，由调用方回退 */
export function readGateCount(projectId: string): number | null {
  const slots = publishers.get(projectId);
  if (!slots?.size) return null;
  for (const value of slots.values()) return value;
  return null;
}

export function subscribeGateCount(listener: Listener): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

/** 测试用：清空发布者与订阅者 */
export function resetGateCounts() {
  publishers.clear();
  listeners.clear();
}
