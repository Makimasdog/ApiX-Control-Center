/**
 * bot-ops.ts - 智能体消息、等待回复与自动化面板
 *
 * 所属层级：Web 界面
 * 核心功能：
 *   1. 收件箱：当前智能体 收到的 question / handoff / reply，可按消息回复一次
 *   2. 等待回复：当前智能体 发出、尚未收到回复的消息链
 *   3. 自动化：新建、暂停/恢复、删除，并查看最近运行记录
 * 交互约束：原生 dialog + 按钮/表单，键盘可达；状态用文字，不依赖颜色；动态片段全部经 html`` 转义。
 */
import {html} from './html.js';
import {systemMessage} from './display-terms.js';
import {closeDialog,confirmAction,emptyState,errorState,installDialogMotion,retryButton,skeletonList,toast} from './ui.js';

type MessageType = 'question' | 'handoff' | 'reply';
interface BotMessage {
  id: string;
  from_bot_id: string;
  to_bot_id: string;
  chat_id: string;
  type: MessageType;
  body: string;
  item_id: string | null;
  state: string;
  reply_to_id: string | null;
  created_at: string;
  reply: BotMessage | null;
}
interface AutomationRun {occurrence: string; state: string; started_at: string; ended_at: string | null}
interface AutomationTrigger {kind: string; expression?: string; timeZone?: string; intervalSeconds?: number; path?: string; source?: string}
interface Automation {
  id: string;
  bot_id: string;
  name: string;
  trigger: AutomationTrigger;
  prompt: string;
  once: boolean;
  run_at: string | null;
  status: 'active' | 'paused' | 'done';
  next_at: number | null;
  last_error: string | null;
  last_run_at: string | null;
  runs: AutomationRun[];
}
interface BotRef {id: string; name: string}
type Tab = 'inbox' | 'waiting' | 'automations';

const typeLabels: Record<string, string> = {question: '提问', handoff: '工作交接', reply: '回复'};
const stateLabels: Record<string, string> = {pending: '待处理', delivered: '已送达', replied: '已回复', closed: '已关闭'};
const runStateLabels: Record<string, string> = {started: '已开始', delivered: '已投递', failed: '失败', skipped: '已跳过'};
const automationStatusLabels: Record<string, string> = {active: '运行中', paused: '已暂停', done: '已完成'};

function clockText(value: string | number | null | undefined) {
  if (value === null || value === undefined || value === '') return '—';
  const at = typeof value === 'number' ? new Date(value) : new Date(value);
  if (Number.isNaN(at.getTime())) return String(value);
  return at.toLocaleString('zh-CN', {hour12: false});
}

export function mountBotOps(
  root: HTMLElement,
  api: <T>(path: string, body?: unknown) => Promise<T>,
  getBotId: () => string | undefined,
  botName: (id: string) => string,
  bots: () => BotRef[],
) {
  const dialog = document.createElement('dialog');
  dialog.id = 'bot-ops-dialog';
  dialog.className = 'assistant-dialog bot-ops-dialog';
  dialog.setAttribute('aria-labelledby', 'bot-ops-title');
  dialog.innerHTML = html`
    <form method="dialog" class="bot-ops-head"><h2 id="bot-ops-title">智能体消息与自动化</h2><button type="button" class="text-action" data-close>关闭</button></form>
    <p id="bot-ops-bot" class="bot-ops-bot"></p>
    <nav id="bot-ops-tabs" class="bot-ops-tabs" aria-label="消息与自动化视图"></nav>
    <p id="bot-ops-status" class="bot-ops-status" role="status" aria-live="polite"></p>
    <section id="bot-ops-inbox-panel">
      <div id="bot-ops-inbox-list" class="bot-ops-list" aria-busy="false"></div>
      <form id="bot-ops-send" class="stacked-form">
        <h3>发消息给其他智能体</h3>
        <label>收件智能体<select name="toBotId" required></select></label>
        <label>类型<select name="type"><option value="question">提问</option><option value="handoff">工作交接</option></select></label>
        <label>内容<textarea name="body" maxlength="8000" rows="3" required placeholder="对方需要知道什么"></textarea></label>
        <label>关联工作项 ID（可选）<input name="itemId" maxlength="200" autocomplete="off"></label>
        <button type="submit" class="outline-button">发送消息</button>
      </form>
    </section>
    <section id="bot-ops-waiting-panel" hidden>
      <div id="bot-ops-waiting-list" class="bot-ops-list" aria-busy="false"></div>
    </section>
    <section id="bot-ops-automations-panel" hidden>
      <div id="bot-ops-automation-list" class="bot-ops-list" aria-busy="false"></div>
      <form id="bot-ops-automation-create" class="stacked-form">
        <h3>新建自动化</h3>
        <label>名称<input name="name" maxlength="120" required autocomplete="off"></label>
        <label>唤醒时执行的提示词<textarea name="prompt" maxlength="7500" rows="4" required placeholder="到点后希望这个智能体做什么"></textarea></label>
        <label>触发方式<select name="kind">
          <option value="cron">Cron 计划</option><option value="heartbeat">固定间隔</option>
          <option value="file">智能体主目录文件变化</option><option value="git.push">Git 推送事件</option>
          <option value="mail.received">邮件到达事件</option><option value="once">一次性时间点</option>
        </select></label>
        <label data-field="expression">Cron 表达式<input name="expression" value="0 8 * * *" maxlength="120"></label>
        <label data-field="timeZone">IANA 时区<input name="timeZone" maxlength="80"></label>
        <label data-field="intervalSeconds">检查间隔（秒，60–86400）<input name="intervalSeconds" type="number" min="2" max="86400" value="300"></label>
        <label data-field="path">智能体主目录内相对路径<input name="path" maxlength="1000"></label>
        <label data-field="source">事件来源<input name="source" maxlength="120"></label>
        <label data-field="runAt">一次性时间<input name="runAt" type="datetime-local"></label>
        <button type="submit" class="outline-button">创建自动化</button>
      </form>
    </section>`;
  root.append(dialog);
  installDialogMotion(dialog);
  dialog.querySelector('[data-close]')!.addEventListener('click', () => closeDialog(dialog));

  const $ = <T extends HTMLElement>(selector: string) => dialog.querySelector<T>(selector)!;
  let botId = '';
  let tab: Tab = 'inbox';
  let inbox: BotMessage[] = [];
  let waiting: BotMessage[] = [];
  let automations: Automation[] = [];
  let loading = false;
  let loadError = '';

  const status = (text: string) => { $('#bot-ops-status').textContent = text; };
  const localZone = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';

  function renderTabs() {
    const counts: Record<Tab, number> = {inbox: inbox.length, waiting: waiting.length, automations: automations.length};
    const labels: Record<Tab, string> = {inbox: '收件箱', waiting: '等待回复', automations: '自动化'};
    $('#bot-ops-tabs').innerHTML = (Object.keys(labels) as Tab[]).map(id =>
      html`<button type="button" data-tab="${id}" aria-pressed="${id === tab}" class="${id === tab ? 'is-current' : ''}">${labels[id]}<small>${counts[id]}</small></button>`).join('');
  }

  function renderSendOptions() {
    const select = $('#bot-ops-send').querySelector<HTMLSelectElement>('select[name=toBotId]')!;
    const options = bots().filter(bot => bot.id !== botId);
    select.innerHTML = options.length
      ? options.map(bot => html`<option value="${bot.id}">${botName(bot.id)}</option>`).join('')
      : html`<option value="">没有其他可用智能体</option>`;
    select.disabled = !options.length;
  }

  function replyForm(message: BotMessage) {
    return html`<form class="bot-ops-reply" data-action="reply" data-id="${message.id}">
      <label>回复内容<textarea name="body" maxlength="8000" rows="2" required></textarea></label>
      <label>附带新问题（可选）<input name="question" maxlength="2000" autocomplete="off"></label>
      <button type="submit" class="outline-button">回复这条消息</button>
    </form>`;
  }

  function replyBlock(message: BotMessage) {
    if (!message.reply) return '';
    return html`<div class="bot-ops-thread"><strong>${botName(message.reply.from_bot_id)} 的回复：</strong><p>${message.reply.body}</p><small>${clockText(message.reply.created_at)} · ${stateLabels[message.reply.state] ?? message.reply.state}</small></div>`;
  }

  function incomeCard(message: BotMessage) {
    const canReply = message.type !== 'reply' && !message.reply;
    return html`<article class="bot-ops-message apix-list-enter" data-message="${message.id}">
      <header><strong>${botName(message.from_bot_id)}</strong><span class="bot-ops-badge">${typeLabels[message.type] ?? message.type}</span><span class="bot-ops-badge">${stateLabels[message.state] ?? message.state}</span></header>
      <p>${message.body}</p>
      <p class="bot-ops-meta">${clockText(message.created_at)}${message.item_id ? ` · 工作项 ${message.item_id}` : ''}</p>`
      + replyBlock(message)
      + (canReply ? replyForm(message) : html`<p class="bot-ops-meta">${message.type === 'reply' ? '回复消息不能再回复；继续讨论请新建提问或交接。' : '这条消息已有回复。'}</p>`)
      + html`</article>`;
  }

  function outgoingCard(message: BotMessage) {
    return html`<article class="bot-ops-message apix-list-enter" data-message="${message.id}">
      <header><strong>发给 ${botName(message.to_bot_id)}</strong><span class="bot-ops-badge">${typeLabels[message.type] ?? message.type}</span><span class="bot-ops-badge">等待回复</span></header>
      <p>${message.body}</p>
      <p class="bot-ops-meta">${clockText(message.created_at)}${message.item_id ? ` · 工作项 ${message.item_id}` : ''}</p>
    </article>`;
  }

  function triggerSummary(automation: Automation) {
    const trigger = automation.trigger;
    if (automation.once) return `一次性 · ${clockText(automation.run_at)}`;
    if (trigger.kind === 'cron') return `Cron ${trigger.expression ?? ''}（${trigger.timeZone ?? 'UTC'}）`;
    if (trigger.kind === 'heartbeat') return `每 ${trigger.intervalSeconds ?? '?'} 秒`;
    if (trigger.kind === 'file') return `文件 ${trigger.path ?? ''} 变化（每 ${trigger.intervalSeconds ?? '?'} 秒检查）`;
    if (trigger.kind === 'git.push' || trigger.kind === 'mail.received') return `${trigger.kind} · ${trigger.source ?? ''}`;
    return trigger.kind;
  }

  function automationCard(automation: Automation) {
    const runs = automation.runs.slice(0, 5);
    const runsList = runs.length
      ? html`<ul class="bot-ops-runs">` + runs.map(run => html`<li>${clockText(run.started_at)} · ${runStateLabels[run.state] ?? run.state} · ${run.occurrence}</li>`).join('') + html`</ul>`
      : html`<p class="bot-ops-meta">还没有运行记录。</p>`;
    const toggle = automation.status === 'done'
      ? ''
      : html`<button type="button" class="outline-button" data-action="toggle" data-id="${automation.id}" data-status="${automation.status === 'active' ? 'paused' : 'active'}">${automation.status === 'active' ? '暂停' : '恢复'}</button>`;
    const remove = html`<button type="button" class="text-action" data-action="remove" data-id="${automation.id}">删除</button>`;
    const failure = automation.last_error ? html`<p class="bot-ops-error" role="alert">${systemMessage(automation.last_error)}</p>` : '';
    // 嵌套片段必须用字符串拼接，不能作为插值交给 html``，否则会被转义成文本。
    return html`<article class="bot-ops-automation apix-list-enter" data-automation="${automation.id}">
      <header><h3>${automation.name}</h3><span class="bot-ops-badge">${automationStatusLabels[automation.status] ?? automation.status}</span></header>
      <p>${triggerSummary(automation)}</p>
      <p class="bot-ops-meta">下次：${automation.next_at ? clockText(automation.next_at) : '—'} · 上次：${clockText(automation.last_run_at)}</p>` +
      failure +
      html`<p class="bot-ops-prompt">${automation.prompt}</p>
      <div class="bot-ops-actions">` + toggle + remove + html`</div>
      <details class="bot-ops-run-details"><summary>最近运行记录</summary>` + runsList + html`</details>
    </article>`;
  }

  function fillList(list: HTMLElement, content: string, emptyTitle: string, emptyText: string) {
    list.setAttribute('aria-busy', String(loading));
    if (loadError) { list.innerHTML = errorState('读取失败', loadError, retryButton('重新读取')); return; }
    if (loading) { list.innerHTML = skeletonList(2, '正在读取'); return; }
    list.innerHTML = content || emptyState(emptyTitle, emptyText);
  }

  function render() {
    renderTabs();
    renderSendOptions();
    $('#bot-ops-inbox-panel').hidden = tab !== 'inbox';
    $('#bot-ops-waiting-panel').hidden = tab !== 'waiting';
    $('#bot-ops-automations-panel').hidden = tab !== 'automations';
    if (!botId) {
      $('#bot-ops-bot').textContent = '';
      for (const list of [$('#bot-ops-inbox-list'), $('#bot-ops-waiting-list'), $('#bot-ops-automation-list')]) {
        list.innerHTML = emptyState('先选择一个智能体','打开智能体面板选择或新建智能体后再查看消息与自动化。');
      }
      return;
    }
    $('#bot-ops-bot').textContent = `当前智能体：${botName(botId)}`;
    fillList($('#bot-ops-inbox-list'), inbox.map(incomeCard).join(''), '收件箱是空的', '其他智能体发来提问或交接后会出现在这里。');
    fillList($('#bot-ops-waiting-list'), waiting.map(outgoingCard).join(''), '没有等待回复的消息', '你发出的提问或交接收到回复后会自动离开这里。');
    fillList($('#bot-ops-automation-list'), automations.map(automationCard).join(''), '这个智能体还没有自动化', '用下方表单创建第一条；创建后会按触发方式运行。');
  }

  async function load(message = '') {
    if (!botId || loading) return;
    loading = true;
    loadError = '';
    status(message);
    render();
    try {
      const [inboxValue, waitingValue, automationValue] = await Promise.all([
        api<{messages: BotMessage[]}>(`/api/bot-messages?botId=${encodeURIComponent(botId)}&box=inbox`),
        api<{messages: BotMessage[]}>(`/api/bot-messages?botId=${encodeURIComponent(botId)}&box=waiting`),
        api<{automations: Automation[]}>(`/api/bot-automations?botId=${encodeURIComponent(botId)}`),
      ]);
      inbox = inboxValue.messages;
      waiting = waitingValue.messages;
      automations = automationValue.automations;
    } catch (error) {
      loadError = error instanceof Error ? error.message : String(error);
      status('读取失败：' + loadError);
    } finally {
      loading = false;
      render();
    }
  }

  function open(id?: string) {
    const next = id || getBotId() || '';
    if (next !== botId) { botId = next; inbox = []; waiting = []; automations = []; }
    if (!dialog.open) dialog.showModal();
    render();
    void load();
  }

  $('#bot-ops-tabs').addEventListener('click', event => {
    const button = (event.target as Element).closest<HTMLElement>('[data-tab]');
    if (!button?.dataset.tab) return;
    tab = button.dataset.tab as Tab;
    render();
  });

  for (const list of [$('#bot-ops-inbox-list'), $('#bot-ops-waiting-list'), $('#bot-ops-automation-list')]) {
    list.addEventListener('click', event => {
      if ((event.target as Element).closest('[data-retry]')) void load();
    });
  }

  // 按触发方式显示相关字段，避免一次把所有输入都摊开。
  const createForm = $('#bot-ops-automation-create') as HTMLFormElement;
  const kindField = createForm.elements.namedItem('kind') as HTMLSelectElement;
  const zoneField = createForm.elements.namedItem('timeZone') as HTMLInputElement;
  if (!zoneField.value) zoneField.value = localZone;
  function renderTriggerFields() {
    const visible: Record<string, string[]> = {
      cron: ['expression', 'timeZone'], heartbeat: ['intervalSeconds'], file: ['intervalSeconds', 'path'],
      'git.push': ['source'], 'mail.received': ['source'], once: ['runAt'],
    };
    for (const label of createForm.querySelectorAll<HTMLElement>('[data-field]')) {
      label.hidden = !(visible[kindField.value] ?? []).includes(label.dataset.field ?? '');
    }
  }
  kindField.addEventListener('change', renderTriggerFields);
  renderTriggerFields();

  $('#bot-ops-send').addEventListener('submit', event => {
    event.preventDefault();
    if (!botId) return;
    const form = event.currentTarget as HTMLFormElement;
    const data = new FormData(form);
    const toBotId = String(data.get('toBotId') ?? '');
    if (!toBotId) { status('没有可选的收件智能体'); return; }
    const submit = form.querySelector<HTMLButtonElement>('button[type=submit]')!;
    submit.disabled = true;
    form.setAttribute('aria-busy', 'true');
    status('正在发送…');
    void api('/api/bot-messages', {
      botId, toBotId, type: String(data.get('type') ?? 'question'),
      body: String(data.get('body') ?? '').trim(), itemId: String(data.get('itemId') ?? '').trim() || undefined,
    }).then(() => { form.reset(); tab = 'waiting'; toast('消息已发送'); return load('消息已发送，等待对方回复。'); })
      .catch(error => status('发送失败：' + (error instanceof Error ? error.message : String(error))))
      .finally(() => { submit.disabled = false; form.removeAttribute('aria-busy'); });
  });

  $('#bot-ops-inbox-list').addEventListener('submit', event => {
    const form = event.target as HTMLFormElement;
    if (form.dataset.action !== 'reply') return;
    event.preventDefault();
    const id = form.dataset.id ?? '';
    const data = new FormData(form);
    const body = String(data.get('body') ?? '').trim();
    if (!body) { status('请填写回复内容'); return; }
    const submit = form.querySelector<HTMLButtonElement>('button[type=submit]')!;
    submit.disabled = true;
    form.setAttribute('aria-busy', 'true');
    status('正在回复…');
    void api(`/api/bot-messages/${encodeURIComponent(id)}/reply`, {
      botId, body, question: String(data.get('question') ?? '').trim() || undefined,
    }).then(() => { toast('回复已发出'); return load('回复已发出。'); })
      .catch(error => { void load('回复失败：' + (error instanceof Error ? error.message : String(error))); })
      .finally(() => { submit.disabled = false; form.removeAttribute('aria-busy'); });
  });

  createForm.addEventListener('submit', event => {
    event.preventDefault();
    if (!botId) return;
    const data = new FormData(createForm);
    const kind = String(data.get('kind') ?? 'cron');
    const body: Record<string, unknown> = {botId, name: String(data.get('name') ?? '').trim(), prompt: String(data.get('prompt') ?? '').trim()};
    if (kind === 'once') {
      const value = String(data.get('runAt') ?? '').trim();
      if (!value) { status('请选择一次性时间'); return; }
      body.once = true;
      // datetime-local 是本地时间；转成带 Z 的 ISO，避免服务端解释歧义。
      body.runAt = new Date(value).toISOString();
    } else {
      if (kind === 'cron') body.trigger = {kind, expression: String(data.get('expression') ?? '').trim(), timeZone: String(data.get('timeZone') ?? '').trim()};
      else if (kind === 'heartbeat') body.trigger = {kind, intervalSeconds: Number(data.get('intervalSeconds'))};
      else if (kind === 'file') body.trigger = {kind, intervalSeconds: Number(data.get('intervalSeconds')), path: String(data.get('path') ?? '').trim()};
      else body.trigger = {kind, source: String(data.get('source') ?? '').trim()};
    }
    const submit = createForm.querySelector<HTMLButtonElement>('button[type=submit]')!;
    submit.disabled = true;
    createForm.setAttribute('aria-busy', 'true');
    status('正在创建自动化…');
    void api('/api/bot-automations', body).then(() => { createForm.reset(); zoneField.value = localZone; renderTriggerFields(); toast('自动化已创建'); return load('自动化已创建。'); })
      .catch(error => status('创建失败：' + (error instanceof Error ? error.message : String(error))))
      .finally(() => { submit.disabled = false; createForm.removeAttribute('aria-busy'); });
  });

  $('#bot-ops-automation-list').addEventListener('click', event => {
    const button = (event.target as Element).closest<HTMLButtonElement>('button[data-action]');
    if (!button) return;
    const id = button.dataset.id ?? '';
    if (button.dataset.action === 'toggle') {
      button.disabled = true;
      status(button.dataset.status === 'paused' ? '正在暂停…' : '正在恢复…');
      void api(`/api/bot-automations/${encodeURIComponent(id)}`, {botId, status: button.dataset.status})
        .then(() => { toast(button.dataset.status === 'paused' ? '自动化已暂停' : '自动化已恢复'); return load(button.dataset.status === 'paused' ? '自动化已暂停。' : '自动化已恢复。'); })
        .catch(error => { status('操作失败：' + (error instanceof Error ? error.message : String(error))); button.disabled = false; });
      return;
    }
    if (button.dataset.action === 'remove') {
      void confirmAction({title: '删除自动化', message: '删除这个自动化及其运行记录？删除后无法恢复。', confirmLabel: '删除自动化', danger: true}).then(async confirmed => {
        if (!confirmed) return;
        button.disabled = true;
        status('正在删除…');
        try {
          await api(`/api/bot-automations/${encodeURIComponent(id)}/delete`, {botId});
          toast('自动化已删除');
          await load('自动化已删除。');
        } catch (error) {
          status('删除失败：' + (error instanceof Error ? error.message : String(error)));
          button.disabled = false;
        }
      });
    }
  });

  return {open, refresh: () => load()};
}
