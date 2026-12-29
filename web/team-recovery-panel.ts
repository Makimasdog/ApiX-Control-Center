import type { Attempt } from '../src/recovery/team/types.js';

type RecoveryEvent = { id: number; at: string; reason: string; attempt: Attempt };
interface PanelOptions {
  projectId: string; teamRunId?: string; taskId?: string;
  load?: (url: string) => Promise<RecoveryEvent[]>;
}
const labels = { retry: '退避重试', narrow: '缩小范围', relay: '请求接力', manual: '等待人工决定', stop: '终止恢复' };
const statuses = { planned: '待领取', executed: '已领取', cancelled: '不再执行', expired: '已过期' };

export function mountTeamRecoveryPanel(container: HTMLElement, options: PanelOptions) {
  const title = document.createElement('h3');
  title.textContent = '异常与恢复记录';
  const list = document.createElement('ol');
  const message = document.createElement('p');
  message.setAttribute('role', 'status');
  const more = document.createElement('button');
  more.type = 'button';
  more.textContent = '加载更早记录';
  container.replaceChildren(title, list, message, more);
  const load = options.load ?? (async (url: string) => {
    const response = await fetch(url);
    if (!response.ok) throw new Error('读取失败');
    return response.json() as Promise<RecoveryEvent[]>;
  });
  let before: number | undefined;
  async function page() {
    more.disabled = true;
    message.textContent = '正在读取恢复记录…';
    const query = new URLSearchParams({ limit: '20' });
    if (options.taskId) query.set('taskId', options.taskId);
    if (options.teamRunId) query.set('teamRunId', options.teamRunId);
    if (before) query.set('before', String(before));
    try {
      const rows = await load('/api/projects/' + encodeURIComponent(options.projectId) + '/team-recovery/timeline?' + query);
      for (const { at, reason, attempt } of rows) {
        const { incident, counters, decision, policy, status, scheduledAt } = attempt;
        const item = document.createElement('li');
        const heading = document.createElement('strong');
        heading.textContent = incident.summary + ' · ' + labels[decision.kind] + ' · ' + statuses[status];
        const details = document.createElement('p');
        details.textContent = [new Date(at).toLocaleString(), incident.evidence.join('，'), reason,
          '决策前已用 ' + counters.recoveriesUsed + '/' + policy.maxRecoveries,
          decision.kind === 'retry' ? '退避至 ' + new Date(scheduledAt).toLocaleString() : '',
          decision.kind === 'narrow' ? decision.scope.join('，') : ''].filter(Boolean).join(' · ');
        item.append(heading, details);
        list.append(item);
      }
      before = rows.at(-1)?.id;
      message.textContent = list.childElementCount ? '' : '暂无恢复记录';
      more.hidden = rows.length < 20;
    } catch {
      message.textContent = '恢复记录读取失败';
      more.textContent = '重新读取';
    } finally {
      more.disabled = false;
    }
  }
  more.onclick = page;
  return page();
}
