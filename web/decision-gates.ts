import {decisionGatesView, type DecisionGateList} from './decision-gate-view.js';

/**
 * 决策门面板 - 协作进度页的「待你拍板」区块
 *
 * 数据来自 /api/projects/:id/decision-gates（计数 + 折叠 + 策略）。
 * 项目来源优先取协作页自己的项目选择器，其次是上次选择，最后取快照里的第一个项目，
 * 避免复制协作页的内部状态。
 */
const panel = document.createElement('section');
panel.id = 'decision-gate-panel';
panel.className = 'decision-gates';
panel.setAttribute('aria-label', '待你拍板');
panel.hidden = true;

let mounted = false;
let projectId = '';
let busy = false;
let lastSignature = '';

function pageActive() {
  return document.querySelector<HTMLElement>('#page-coordinator')?.classList.contains('active-page') === true;
}

function pickProject(): string {
  const selected = document.querySelector<HTMLSelectElement>('#coord-project')?.value;
  if (selected) return selected;
  return localStorage.getItem('apix.decision-gate.project') ?? '';
}

async function resolveProject(): Promise<string> {
  const direct = pickProject();
  if (direct) return direct;
  // 快照的 projects 按创建时间倒序，取最新的一个作为默认
  const response = await fetch('/api/snapshot');
  if (!response.ok) return '';
  const data = await response.json() as {projects?: {id: string}[]};
  return data.projects?.[0]?.id ?? '';
}

async function request(path: string, body?: unknown) {
  const response = await fetch(path, body === undefined ? undefined : {
    method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify(body),
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error((data as {error?: string}).error ?? `HTTP ${response.status}`);
  return data;
}

function renderError(message: string) {
  panel.innerHTML = `<div class="decision-gates-head"><h2>待你拍板</h2></div><p class="decision-gates-error" role="status"></p>`;
  const target = panel.querySelector('.decision-gates-error');
  if (target) target.textContent = message;
}

async function refresh(force = false) {
  // 用户操作触发的刷新（force）要能穿过 busy：answer() 里正持有 busy
  if (busy && !force) return;
  const next = await resolveProject();
  if (!next) { panel.hidden = true; return; }
  if (!force && next === projectId && !pageActive()) return;
  projectId = next;
  localStorage.setItem('apix.decision-gate.project', projectId);
  try {
    const view = await request(`/api/projects/${encodeURIComponent(projectId)}/decision-gates`) as DecisionGateList;
    const signature = JSON.stringify([view.attentionCount, view.folds, view.visible.map(gate => [gate.id, gate.state, gate.version])]);
    // 用户正在面板里输入时不重绘，避免打断
    if (!force && signature === lastSignature && panel.contains(document.activeElement)) return;
    lastSignature = signature;
    panel.hidden = false;
    panel.innerHTML = decisionGatesView(view);
  } catch (error) {
    panel.hidden = false;
    renderError(error instanceof Error ? error.message : String(error));
  }
}

async function answer(id: string, decision: string) {
  busy = true;
  panel.classList.add('is-busy');
  try {
    await request(`/api/decision-gates/${encodeURIComponent(id)}/answer`, {decision, answeredBy: 'person'});
    lastSignature = '';
    await refresh(true);
  } catch (error) {
    renderError(error instanceof Error ? error.message : String(error));
  } finally {
    busy = false;
    panel.classList.remove('is-busy');
  }
}

async function resolveGate(id: string) {
  busy = true;
  try {
    await request(`/api/decision-gates/${encodeURIComponent(id)}/resolve`, {answeredBy: 'person', note: '已处理'});
    lastSignature = '';
    await refresh(true);
  } catch (error) {
    renderError(error instanceof Error ? error.message : String(error));
  } finally {
    busy = false;
  }
}

panel.addEventListener('click', event => {
  const target = event.target as Element;
  const answerButton = target.closest<HTMLElement>('[data-gate-answer]');
  if (answerButton?.dataset.gateAnswer && answerButton.dataset.gateValue) {
    void answer(answerButton.dataset.gateAnswer, answerButton.dataset.gateValue);
    return;
  }
  const resolveButton = target.closest<HTMLElement>('[data-gate-resolve]');
  if (resolveButton?.dataset.gateResolve) void resolveGate(resolveButton.dataset.gateResolve);
});
panel.addEventListener('submit', event => {
  const form = event.target as HTMLFormElement;
  if (!form.dataset.gateFree) return;
  event.preventDefault();
  const value = String(new FormData(form).get('answer') ?? '').trim();
  if (!value) return;
  void answer(form.dataset.gateFree, value);
});

function mount() {
  if (mounted) return;
  const root = document.querySelector<HTMLElement>('#page-coordinator');
  if (!root) return;
  const anchor = root.querySelector('#coord-empty');
  if (anchor) anchor.before(panel); else root.prepend(panel);
  mounted = true;
  document.addEventListener('apix:select-project', event => {
    const selected = String((event as CustomEvent).detail ?? '');
    if (!selected) return;
    projectId = selected;
    localStorage.setItem('apix.decision-gate.project', projectId);
    lastSignature = '';
    void refresh(true);
  });
  document.addEventListener('apix:history-changed', () => { lastSignature = ''; void refresh(true); });
  document.querySelector('#coord-project')?.addEventListener('change', () => { lastSignature = ''; void refresh(true); });
  document.addEventListener('click', event => {
    if ((event.target as Element).closest('[data-page-target="coordinator"]')) { lastSignature = ''; void refresh(true); }
  });
  window.setInterval(() => { if (pageActive()) void refresh(); }, 15000);
}

mount();
if (!mounted) document.addEventListener('DOMContentLoaded', mount, {once: true});
void refresh(true);
