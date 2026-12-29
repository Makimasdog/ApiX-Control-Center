export type TeamRun = {
  id: string; projectId: string; status: string; goal?: string; updatedAt?: string;
  taskIds?: string[];
  members?: Participant[];
  steps?: (Participant & {taskId?: string; status?: string})[];
};
type Participant = {roleId?: string; employeeId?: string; executorId?: string};

const labels = new Map(Object.entries({
  draft:'草稿', planning:'规划中', awaiting_confirmation:'待确认', running:'执行中',
  reviewing:'交叉审查中', repairing:'修复中', recovering:'恢复中', awaiting_decision:'待仲裁 / 决策',
  paused:'已暂停', awaiting_delivery:'待交付', stopped:'已停止',
}));
export const teamStage = (status:string) => labels.get(status) ?? status;

export function summarizeTeamRuns(runs: TeamRun[], projectId = '') {
  const counts = {active:0, confirmation:0, decision:0, delivery:0, stopped:0, draft:0, paused:0, other:0};
  const projects = new Map<string,number>();
  const executors = new Map<string,number>();
  const roles = new Map<string,number>();
  let latest = '';
  const selected = runs.filter(run => !projectId || run.projectId === projectId);
  for (const run of selected) {
    projects.set(run.projectId,(projects.get(run.projectId) ?? 0)+1);
    if (run.updatedAt && Date.parse(run.updatedAt) > (latest ? Date.parse(latest) : -Infinity)) latest = run.updatedAt;
    switch (run.status) {
      case 'awaiting_confirmation': counts.confirmation++; break;
      case 'awaiting_decision': counts.decision++; break;
      case 'awaiting_delivery': counts.delivery++; break;
      case 'draft': counts.draft++; break;
      case 'paused': counts.paused++; break;
      case 'stopped': counts.stopped++; continue;
      case 'running': case 'planning': case 'reviewing': case 'repairing': case 'recovering': counts.active++; break;
      default: counts.other++;
    }
    const people = [...run.members ?? [], ...run.steps ?? []];
    for (const id of new Set(people.map(p => p.executorId ?? p.employeeId ?? p.roleId))) {
      if (id) executors.set(id,(executors.get(id) ?? 0)+1);
    }
    for (const id of new Set(people.map(p => p.roleId ?? p.employeeId))) {
      if (id) roles.set(id,(roles.get(id) ?? 0)+1);
    }
  }
  const next = counts.decision ? `${counts.decision} 个任务待仲裁或决策`
    : counts.confirmation ? `${counts.confirmation} 个任务待确认分工`
    : counts.delivery ? `${counts.delivery} 个成果待你验收（尚未合并）` : '';
  return {counts, projects, executors, roles, latest, next, selected};
}
