import {summarizeTeamRuns, teamStage, type TeamRun} from './team-progress-summary.js';

let runs: TeamRun[] = [];
let current = '';
let overviewSignature = '';
let unmount: (() => void) | undefined;

export function openTeamAutonomy(tab:'runs'|'create'|'run', projectId = '', teamRunId = '') {
  window.dispatchEvent(new CustomEvent('apix:open-team-autonomy', {detail:{tab,
    ...(projectId && {projectId}), ...(teamRunId && {teamRunId})}}));
}

async function readRuns(projectId:string, signal:AbortSignal):Promise<TeamRun[]> {
  try {
    const response = await fetch(`/api/projects/${encodeURIComponent(projectId)}/team-runs`, {signal});
    if (!response.ok) return [];
    const payload = await response.json();
    const rows = Array.isArray(payload) ? payload : payload?.runs ?? payload?.teamRuns;
    if (!Array.isArray(rows)) return [];
    return rows.flatMap(row => {
      const id = row?.id ?? row?.teamRunId;
      if (typeof id !== 'string' || !id || typeof row.status !== 'string' ||
          (row.projectId ?? row.project_id ?? projectId) !== projectId) return [];
      return [{id, projectId, status:row.status, goal:row.goal, updatedAt:row.updatedAt ?? row.updated_at,
        members:Array.isArray(row.members) ? row.members.filter(Boolean) : [],
        steps:Array.isArray(row.steps) ? row.steps.filter(Boolean) : [],
        taskIds:Array.isArray(row.taskIds) ? row.taskIds : []}];
    });
  } catch { return []; }
}

function renderOverview() {
  const root = document.querySelector<HTMLElement>('[data-team-overview]');
  if (!root) return;
  const {selected,counts:c,next} = summarizeTeamRuns(runs,current);
  const signature = JSON.stringify([current,selected]);
  if (overviewSignature === signature) return;
  overviewSignature = signature;
  const heading = document.createElement('strong');
  heading.textContent = '自主团队运行';
  const open = document.createElement('button');
  open.className = 'outline-button';
  open.textContent = '打开自主开发';
  open.onclick = () => openTeamAutonomy('runs',current);
  root.replaceChildren(heading,open);
  if (!current || !selected.length) return;
  const summary = document.createElement('span');
  summary.textContent = [`进行中 ${c.active}`,`待确认 ${c.confirmation}`,`待仲裁 ${c.decision}`,`待交付 ${c.delivery}`,`已停止 ${c.stopped}`,
    c.draft && `草稿 ${c.draft}`,c.paused && `已暂停 ${c.paused}`,c.other && `其他 ${c.other}`].filter(Boolean).join(' · ');
  root.append(summary);
  if (next) {
    const hint = document.createElement('strong');
    hint.textContent = next;
    root.append(hint);
  }
  const list = document.createElement('div');
  list.className = 'team-hub-list';
  for (const run of selected) {
    if (run.status === 'stopped') continue;
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'text-action';
    const steps = run.steps ?? [];
    const done = steps.filter(s => ['completed','done','succeeded'].includes(s.status ?? '')).length;
    const phase = document.createElement('span');
    phase.textContent = teamStage(run.status) + (steps.length ? ` · ${done}/${steps.length}` : '');
    if (run.status.startsWith('awaiting_')) phase.className = 'team-hub-pending';
    button.append(phase, String(run.goal || run.id).slice(0,100));
    button.onclick = () => openTeamAutonomy('run',run.projectId,run.id);
    list.append(button);
  }
  if (list.childElementCount) root.append(list);
}

export function renderTeamRoles() {
  const {roles} = summarizeTeamRuns(runs);
  for (const el of document.querySelectorAll<HTMLElement>('[data-team-role]')) {
    const count = roles.get(el.dataset.teamRole!);
    el.hidden = !count;
    el.textContent = count ? `跨项目参与 ${count} 个自主任务` : '';
  }
}

export function renderTeamBoard() {
  const entry = document.querySelector<HTMLButtonElement>('[data-team-board]');
  if (!entry) return;
  const project = entry.dataset.teamBoard!;
  entry.onclick = () => openTeamAutonomy('runs',project);
  const board = entry.closest('.wv-board-view')!;
  const links = new Map<string,TeamRun>();
  for (const run of runs) {
    if (run.projectId !== project) continue;
    for (const id of [...run.taskIds ?? [], ...run.steps?.map(s=>s.taskId) ?? []]) {
      if (id) links.set(id,run);
    }
  }
  for (const card of board.querySelectorAll<HTMLElement>('.wv-card[data-task-id]')) {
    const run = links.get(card.dataset.taskId!);
    const previous = card.nextElementSibling;
    const badge = previous instanceof HTMLButtonElement && previous.matches('.team-hub-badge') ? previous : null;
    if (!run) { badge?.remove(); continue; }
    const button = badge ?? document.createElement('button');
    button.className = 'team-hub-badge text-action';
    button.textContent = '自主';
    button.title = `查看自主任务 · ${run.goal || run.id}`;
    button.onclick = () => openTeamAutonomy('run',project,run.id);
    if (!badge) card.after(button);
  }
}

function renderCenter() {
  const entry = document.querySelector<HTMLButtonElement>('[data-team-center]');
  if (!entry) return;
  const project = document.querySelector<HTMLSelectElement>('[data-center-project]')!.value;
  const {counts:c,selected} = summarizeTeamRuns(runs,project);
  entry.textContent = selected.length ? `自主任务 · 待确认 ${c.confirmation} · 待仲裁 ${c.decision} · 待交付 ${c.delivery}` : '自主任务';
  entry.onclick = () => {
    entry.closest('dialog')?.close();
    openTeamAutonomy('runs',project);
  };
}

function render() {
  renderOverview();
  renderCenter();
  renderTeamRoles();
  renderTeamBoard();
}

export function mountTeamAutonomyHub() {
  if (unmount) return unmount;
  const events = new AbortController();
  const options = {signal:events.signal};
  let projects:string[] = [];
  let last = 0;
  let timer = 0;
  let request:AbortController | undefined;
  async function refresh() {
    request?.abort();
    const {signal} = request = new AbortController();
    last = Date.now();
    const lists = await Promise.all(projects.map(id => readRuns(id,signal)));
    if (signal.aborted) return;
    runs = lists.flat();
    render();
  }
  document.addEventListener('apix:snapshot', event => {
    const {projectId,data} = (event as CustomEvent<{projectId:string;data:{projects:{id:string}[]}}>).detail;
    const ids = data.projects.map(p=>p.id);
    const changed = JSON.stringify(ids) !== JSON.stringify(projects);
    if (changed || current !== projectId) {
      current = projectId;
      projects = ids;
      runs = runs.filter(run=>ids.includes(run.projectId));
      render();
    }
    if (changed || Date.now()-last > 15000) void refresh();
  },options);
  document.addEventListener('apix:snapshot-error', () => {
    request?.abort();
    projects = []; runs = []; current = '';
    render();
  },options);
  window.addEventListener('apix:team-runs-changed', () => {
    clearTimeout(timer);
    timer = window.setTimeout(refresh,300);
  },options);
  document.querySelector('[data-center-project]')?.addEventListener('change',renderCenter,options);
  render();
  unmount = () => {
    events.abort(); request?.abort(); clearTimeout(timer);
    runs = []; current = ''; unmount = undefined;
    document.querySelector('[data-team-overview]')?.replaceChildren();
    overviewSignature = '';
    document.querySelectorAll<HTMLButtonElement>('[data-team-center],[data-team-board]').forEach(button=>button.onclick=null);
    document.querySelectorAll('.team-hub-badge').forEach(button=>button.remove());
    renderTeamRoles();
  };
  return unmount;
}
