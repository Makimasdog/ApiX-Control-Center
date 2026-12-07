/**
 * bot-items.ts - Bot 工作项面板
 *
 * 所属层级：Web 界面
 * 核心功能：
 *   1. 按状态分组展示一个 Bot 的工作项
 *   2. 从工作项直接开 worker、评论、回答提问和推进状态
 * 交互约束：只用按钮和表单，键盘可达；操作结果用文本状态说明，不依赖颜色。
 */
import {html} from './html.js';
import {closeDialog,emptyState,errorState,installDialogMotion,retryButton,skeletonList,toast} from './ui.js';

type BotItemStatus = 'planned' | 'in-progress' | 'needs-you' | 'waiting' | 'done' | 'canceled';
interface BotItemAsk {id: string; question: string; options: string[]; answer: string | null; answered_at: string | null}
interface BotItemComment {id: string; author: string; body: string; created_at: string}
interface BotItemLink {kind: string; ref: string}
interface BotItem {
  id: string;
  bot_id: string;
  title: string;
  description: string;
  done_means: string;
  status: BotItemStatus;
  version: number;
  updated_at: string;
  comments: BotItemComment[];
  asks: BotItemAsk[];
  links: BotItemLink[];
}

const statusLabels: Record<string, string> = {
  planned: '计划中', 'in-progress': '进行中', 'needs-you': '需要你', waiting: '等待', done: '已完成', canceled: '已取消',
};
const tabs: {id: BotItemStatus | 'all'; label: string}[] = [
  {id: 'in-progress', label: '进行中'},
  {id: 'needs-you', label: '需要你'},
  {id: 'waiting', label: '等待'},
  {id: 'done', label: '已完成'},
  {id: 'planned', label: '计划中'},
  {id: 'all', label: '全部'},
];

export function mountBotItems(
  root: HTMLElement,
  api: <T>(path: string, body?: unknown) => Promise<T>,
  getBotId: () => string | undefined,
  botName: (id: string) => string,
  getProjectId: () => string,
) {
  const dialog = document.createElement('dialog');
  dialog.id = 'bot-items-dialog';
  dialog.className = 'assistant-dialog bot-items-dialog';
  dialog.setAttribute('aria-labelledby', 'bot-items-title');
  dialog.innerHTML = html`
    <form method="dialog" class="bot-items-head"><h2 id="bot-items-title">Bot 工作项</h2><button type="button" class="text-action" data-close>关闭</button></form>
    <p id="bot-items-bot" class="bot-items-bot"></p>
    <nav id="bot-items-tabs" class="bot-items-tabs" aria-label="按状态筛选工作项"></nav>
    <p id="bot-items-status" class="bot-items-status" role="status" aria-live="polite"></p>
    <div id="bot-items-list" class="bot-items-list" aria-busy="false"></div>
    <form id="bot-items-create" class="stacked-form">
      <h3>新建工作项</h3>
      <label>标题<input name="title" maxlength="120" required autocomplete="off"></label>
      <label>说明<textarea name="description" maxlength="4000" rows="2" placeholder="要完成什么"></textarea></label>
      <label>完成标准<textarea name="doneMeans" maxlength="2000" rows="2" placeholder="owner 如何判断已经完成"></textarea></label>
      <button type="submit" class="outline-button">创建工作项</button>
    </form>`;
  root.append(dialog);
  installDialogMotion(dialog);
  dialog.querySelector('[data-close]')!.addEventListener('click', () => closeDialog(dialog));

  const $ = <T extends HTMLElement>(selector: string) => dialog.querySelector<T>(selector)!;
  let botId = '';
  let items: BotItem[] = [];
  let filter: BotItemStatus | 'all' = 'in-progress';
  let loading = false;
  let loadError = '';

  function renderTabs() {
    const counts = new Map<string, number>();
    for (const item of items) counts.set(item.status, (counts.get(item.status) ?? 0) + 1);
    $('#bot-items-tabs').innerHTML = tabs.map(tab => {
      const count = tab.id === 'all' ? items.length : counts.get(tab.id) ?? 0;
      return html`<button type="button" data-status="${tab.id}" aria-pressed="${tab.id === filter}" class="${tab.id === filter ? 'is-current' : ''}">${tab.label}<small>${count}</small></button>`;
    }).join('');
  }

  function statusActions(item: BotItem) {
    const actions: {status: BotItemStatus; label: string}[] = [];
    if (item.status === 'planned') actions.push({status: 'in-progress', label: '开始'});
    if (['needs-you', 'waiting'].includes(item.status)) actions.push({status: 'in-progress', label: '继续'});
    if (['in-progress', 'needs-you', 'waiting'].includes(item.status)) {
      actions.push({status: 'done', label: '标记完成'});
      actions.push({status: 'canceled', label: '取消'});
    }
    return actions.map(action => html`<button type="button" class="outline-button" data-action="transition" data-id="${item.id}" data-version="${item.version}" data-status="${action.status}">${action.label}</button>`).join('');
  }

  // html`` 会转义插值，拼装好的片段只能串联，不能再塞进另一个 html``。
  function askBlock(item: BotItem) {
    const open = item.asks.filter(ask => ask.answer === null);
    if (!open.length) return '';
    return open.map(ask => html`<form class="bot-item-ask" data-action="answer" data-id="${item.id}" data-ask="${ask.id}" data-version="${item.version}">
        <strong>需要你拍板：</strong><span>${ask.question}</span>
        <div class="bot-item-options">` + ask.options.map(option => html`<button type="submit" class="outline-button" name="answer" value="${option}">${option}</button>`).join('') + html`</div>
        <label>其他回答<input name="answer" maxlength="4000" autocomplete="off"></label>
        <button type="submit" class="outline-button">提交回答</button>
      </form>`).join('');
  }

  function itemCard(item: BotItem) {
    const worker = item.links.find(link => link.kind === 'worker');
    const task = item.links.find(link => link.kind === 'task');
    const run = item.links.find(link => link.kind === 'run');
    const comments = item.comments.slice(-3).reverse();
    const startButton = item.status !== 'done' && item.status !== 'canceled'
      ? html`<button type="button" class="outline-button" data-action="start" data-id="${item.id}">开 worker</button>`
      : '';
    const commentList = comments.length
      ? html`<ul class="bot-item-comments">` + comments.map(comment => html`<li><strong>${comment.author}</strong>：${comment.body}</li>`).join('') + html`</ul>`
      : '';
    return html`<article class="bot-item apix-list-enter" data-item="${item.id}">
        <header class="bot-item-head"><h3>${item.title}</h3><span class="bot-item-status" data-status="${item.status}">${statusLabels[item.status] ?? item.status}</span></header>`
      + (item.description ? html`<p>${item.description}</p>` : '')
      + (item.done_means ? html`<p class="bot-item-done"><strong>完成标准：</strong>${item.done_means}</p>` : '')
      + html`<p class="bot-item-links">${worker ? `worker ${worker.ref}` : '未开 worker'}${task ? ` · 任务 ${task.ref}` : ''}${run ? ` · 运行 ${run.ref}` : ''}</p>`
      + askBlock(item)
      + html`<div class="bot-item-actions">` + startButton + statusActions(item) + html`</div>`
      + commentList
      + html`<details class="bot-item-comment"><summary>评论</summary><form data-action="comment" data-id="${item.id}"><label>内容<textarea name="body" maxlength="8000" rows="2" required></textarea></label><button type="submit" class="outline-button">发表评论</button></form></details>
      </article>`;
  }

  function render() {
    if (!botId) {
      $('#bot-items-list').innerHTML = emptyState('先选择一个 Bot','打开 Bot 面板选择或新建 Bot 后再查看工作项。');
      $('#bot-items-bot').textContent = '';
      renderTabs();
      return;
    }
    $('#bot-items-bot').textContent = `当前 Bot：${botName(botId)}`;
    renderTabs();
    const visible = filter === 'all' ? items : items.filter(item => item.status === filter);
    const list = $('#bot-items-list');
    list.setAttribute('aria-busy', String(loading));
    if (loading) { list.innerHTML = skeletonList(3, '正在读取工作项'); return; }
    if (loadError) { list.innerHTML = errorState('读取工作项失败', loadError, retryButton('重新读取')); return; }
    if (!items.length) { list.innerHTML = emptyState('这个 Bot 还没有工作项','用下方表单创建第一项，或先向 Bot 描述目标。'); return; }
    if (!visible.length) { list.innerHTML = emptyState(`「${statusLabels[filter] ?? filter}」下没有工作项`,'切换到其他状态，或新建工作项。'); return; }
    list.innerHTML = visible.map(itemCard).join('');
  }

  async function load(message = '') {
    if (!botId || loading) return;
    loading = true;
    loadError = '';
    $('#bot-items-list').setAttribute('aria-busy', 'true');
    $('#bot-items-status').textContent = message;
    render();
    try {
      const value = await api<{botId: string; items: BotItem[]}>(`/api/bot-items?botId=${encodeURIComponent(botId)}`);
      items = value.items;
      $('#bot-items-status').textContent = message;
    } catch (error) {
      items = [];
      loadError = error instanceof Error ? error.message : String(error);
      $('#bot-items-status').textContent = '读取工作项失败：' + loadError;
    } finally {
      loading = false;
      render();
    }
  }

  function open(id?: string) {
    const next = id || getBotId() || '';
    const changed = next !== botId;
    botId = next;
    if (changed) items = [];
    if (!dialog.open) dialog.showModal();
    render();
    void load();
  }

  $('#bot-items-tabs').addEventListener('click', event => {
    const button = (event.target as Element).closest<HTMLElement>('[data-status]');
    if (!button?.dataset.status) return;
    filter = button.dataset.status as BotItemStatus | 'all';
    render();
  });

  $('#bot-items-list').addEventListener('click', event => {
    if ((event.target as Element).closest('[data-retry]')) void load();
  });

  $('#bot-items-create').addEventListener('submit', event => {
    event.preventDefault();
    if (!botId) return;
    const form = event.currentTarget as HTMLFormElement;
    const data = new FormData(form);
    const title = String(data.get('title') ?? '').trim();
    if (!title) { $('#bot-items-status').textContent = '请填写工作项标题'; return; }
    const submit = form.querySelector<HTMLButtonElement>('button[type=submit]')!;
    submit.disabled = true;
    form.setAttribute('aria-busy', 'true');
    $('#bot-items-status').textContent = '正在创建…';
    void api<BotItem>('/api/bot-items', {
      botId,
      title,
      description: String(data.get('description') ?? '').trim(),
      doneMeans: String(data.get('doneMeans') ?? '').trim(),
    }).then(() => { form.reset(); filter = 'all'; toast('工作项已创建'); return load('工作项已创建。'); })
      .catch(error => { $('#bot-items-status').textContent = '创建失败：' + (error instanceof Error ? error.message : String(error)); })
      .finally(() => { submit.disabled = false; form.removeAttribute('aria-busy'); });
  });

  $('#bot-items-list').addEventListener('submit', event => {
    const form = event.target as HTMLFormElement;
    const action = form.dataset.action;
    if (!action) return;
    event.preventDefault();
    const id = form.dataset.id ?? '';
    const data = new FormData(form);
    if (action === 'comment') {
      const body = String(data.get('body') ?? '').trim();
      if (!body) return;
      const submit = form.querySelector<HTMLButtonElement>('button[type=submit]');
      if (submit) submit.disabled = true;
      form.setAttribute('aria-busy', 'true');
      void api(`/api/bot-items/${encodeURIComponent(id)}/comments`, {author: 'owner', body})
        .then(() => { toast('评论已发表'); return load('评论已发表。'); })
        .catch(error => { $('#bot-items-status').textContent = '评论失败：' + (error instanceof Error ? error.message : String(error)); })
        .finally(() => { if (submit) submit.disabled = false; form.removeAttribute('aria-busy'); });
      return;
    }
    if (action === 'answer') {
      // 候选项是 submit 按钮，new FormData 默认不带按钮值，需要从 submitter 取。
      const submitter = event.submitter as HTMLButtonElement | null;
      const picked = submitter?.name === 'answer' ? submitter.value : '';
      const answer = (picked || String(data.get('answer') ?? '')).trim();
      if (!answer) { $('#bot-items-status').textContent = '请选择或填写回答'; return; }
      const submit = form.querySelector<HTMLButtonElement>('button[type=submit]');
      if (submit) submit.disabled = true;
      form.setAttribute('aria-busy', 'true');
      void api(`/api/bot-items/${encodeURIComponent(id)}/asks/${encodeURIComponent(form.dataset.ask ?? '')}/answer`, {answer, version: Number(form.dataset.version)})
        .then(() => { toast('回答已提交'); return load('回答已提交，工作项回到进行中。'); })
        .catch(error => { void load('回答失败：' + (error instanceof Error ? error.message : String(error))); })
        .finally(() => { if (submit) submit.disabled = false; form.removeAttribute('aria-busy'); });
    }
  });

  $('#bot-items-list').addEventListener('click', event => {
    const button = (event.target as Element).closest<HTMLButtonElement>('button[data-action="start"],button[data-action="transition"]');
    if (!button) return;
    const id = button.dataset.id ?? '';
    if (button.dataset.action === 'start') {
      const projectId = getProjectId();
      if (!projectId) { $('#bot-items-status').textContent = '请先选择项目，再开 worker。'; return; }
      button.disabled = true;
      $('#bot-items-status').textContent = '正在启动 worker…';
      void api(`/api/bots/${encodeURIComponent(botId)}/workers`, {itemId: id, projectId})
        .then(() => { toast('worker 已进入任务队列'); return load('worker 已进入任务队列。'); })
        .catch(error => { $('#bot-items-status').textContent = '启动失败：' + (error instanceof Error ? error.message : String(error)); })
        .finally(() => { button.disabled = false; });
      return;
    }
    button.disabled = true;
    void api(`/api/bot-items/${encodeURIComponent(id)}/transition`, {status: button.dataset.status, version: Number(button.dataset.version)})
      .then(() => { toast('状态已更新'); return load('状态已更新。'); })
      .catch(error => { void load('更新失败：' + (error instanceof Error ? error.message : String(error))); })
      .finally(() => { button.disabled = false; });
  });

  return {open, refresh: () => load()};
}
