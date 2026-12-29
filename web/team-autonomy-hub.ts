import {summarizeTeamRuns, teamStage, type TeamRun} from './team-progress-summary.js';

let runs: TeamRun[] = [];
let current = '';
let overviewSignature = '';
let mounted = false;
let unmount: (() => void) | undefined;

export function openTeamAutonomy(tab:'runs'|'create'|'run', projectId = '', teamRunId = '') {
  window.dispatchEvent(new CustomEvent('apix:open-team-autonomy', {detail:{tab,
    ...(projectId && {projectId}), ...(teamRunId && {teamRunId})}}));
}

async function readRuns(projectId:string, signal:AbortSignal):Promise<TeamRun[] | null> {
  try {
    const response = await fetch(`/api/projects/${encodeURIComponent(projectId)}/team-runs`, {signal});
    if (!response.ok) return null;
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
  } catch { return null; }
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

export function renderTeamCenter() {
  if (!mounted) return;
  const entry = document.querySelector<HTMLButtonElement>('[data-team-center]');
  if (!entry) return;
  const project = document.querySelector<HTMLSelectElement>('[data-center-project]')!.value;
  const {counts:c,selected} = summarizeTeamRuns(runs,project);
  entry.textContent = selected.length ? `自主任务 · 待确认 ${c.confirmation} · 待仲裁 ${c.decision} · 待交付 ${c.delivery}` : '自主任务';
  entry.onclick = () => {
    const selectedId = document.querySelector<HTMLSelectElement>('[data-center-project]')?.value;
    entry.closest('dialog')?.close();
    openTeamAutonomy('runs',selectedId);
  };
}

function render() {
  renderOverview();
  renderTeamCenter();
  renderTeamRoles();
  renderTeamBoard();
}

export function mountTeamAutonomyHub() {
  if (unmount) return unmount;
  mounted = true;
  const events = new AbortController();
  const options = {signal:events.signal};
  type ProjectState = {request?: AbortController; next: number; delay: number; timer: number};
  const projects = new Map<string,ProjectState>();
  function remove(id:string, state:ProjectState) {
    state.request?.abort();
    clearTimeout(state.timer);
    projects.delete(id);
  }
  async function refresh(id:string, state:ProjectState) {
    state.request?.abort();
    const request = state.request = new AbortController();
    const signal = AbortSignal.any([request.signal,AbortSignal.timeout(8000)]);
    const rows = await readRuns(id,signal);
    // 被替换或已移除的请求不参与退避，只有实际超时算读取失败。
    if (request.signal.aborted) return;
    delete state.request;
    state.delay = rows === null ? Math.min(120000,(state.delay || 15000)*2) : 0;
    state.next = Date.now() + (state.delay || 15000);
    runs = runs.filter(run=>run.projectId!==id).concat(rows ?? []);
    render();
  }
  document.addEventListener('apix:snapshot', event => {
    const {projectId,data} = (event as CustomEvent<{projectId:string;data:{projects:{id:string}[]}}>).detail;
    const ids = new Set(data.projects.map(p=>p.id));
    let changed = current !== projectId;
    current = projectId;
    for (const [id,state] of projects) {
      if (!ids.has(id)) {
        remove(id,state);
        changed = true;
      }
    }
    if (changed) {
      runs = runs.filter(run=>ids.has(run.projectId));
      render();
    }
    for (const id of ids) {
      const state:ProjectState = projects.get(id) ?? {next:0,delay:0,timer:0};
      projects.set(id,state);
      if (!state.request && !state.timer && Date.now() >= state.next) void refresh(id,state);
    }
  },options);
  document.addEventListener('apix:snapshot-error', () => {
    for (const [id,state] of projects) remove(id,state);
    runs = []; current = '';
    render();
  },options);
  window.addEventListener('apix:team-runs-changed', event => {
    const projectId = (event as CustomEvent<{projectId?:string}>).detail?.projectId;
    for (const [id,state] of projects) {
      if (projectId && projectId!==id) continue;
      clearTimeout(state.timer);
      state.timer = window.setTimeout(()=>{
        state.timer = 0;
        void refresh(id,state);
      },300);
    }
  },options);
  window.addEventListener('apix:open-team-autonomy', event => {
    const projectId = (event as CustomEvent<{projectId?:string}>).detail?.projectId;
    for (const [id,state] of projects) {
      if ((!projectId || projectId===id) && state.delay && !state.request) {
        clearTimeout(state.timer);
        state.timer = 0;
        void refresh(id,state);
      }
    }
  },options);
  render();
  unmount = () => {
    mounted = false;
    events.abort();
    for (const [id,state] of projects) remove(id,state);
    runs = []; current = ''; unmount = undefined;
    document.querySelector('[data-team-overview]')?.replaceChildren();
    overviewSignature = '';
    document.querySelectorAll<HTMLButtonElement>('[data-team-center],[data-team-board]').forEach(button=>button.onclick=null);
    document.querySelectorAll('.team-hub-badge').forEach(button=>button.remove());
    renderTeamRoles();
  };
  return unmount;
}
