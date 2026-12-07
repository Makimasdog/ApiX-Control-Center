/**
 * ui.ts - 共享交互基元
 *
 * 所属层级：Web 界面
 * 核心功能：
 *   1. 对话框进出场与关闭（入场 200ms，出场 130ms = 入场 × 0.65）
 *   2. 破坏性操作二次确认，复用页面里已有的 #confirm-dialog
 *   3. 轻提示、加载骨架、空态、错误态与用量条的统一结构
 * 约束：所有动态文本经 html`` 转义；本模块不读业务数据，只负责呈现。
 */
import {html} from './html.js';

let toastTimer: ReturnType<typeof setTimeout> | undefined;

export function toast(message: string): void {
  let element = document.querySelector<HTMLElement>('#toast');
  if (!element) {
    element = document.createElement('div');
    element.id = 'toast';
    element.className = 'toast';
    element.setAttribute('role', 'status');
    element.setAttribute('aria-live', 'polite');
    document.body.append(element);
  }
  element.textContent = message;
  element.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => element?.classList.remove('show'), 3500);
}

export interface ConfirmRequest {
  title: string;
  message: string;
  confirmLabel: string;
  danger?: boolean;
}

/** 用现有确认对话框做二次确认；默认焦点落在“取消”。 */
export function confirmAction(request: ConfirmRequest): Promise<boolean> {
  const dialog = document.querySelector<HTMLDialogElement>('#confirm-dialog');
  const title = document.querySelector<HTMLElement>('#confirm-title');
  const message = document.querySelector<HTMLElement>('#confirm-message');
  const accept = document.querySelector<HTMLButtonElement>('#confirm-accept');
  const cancel = document.querySelector<HTMLButtonElement>('#confirm-cancel');
  const close = document.querySelector<HTMLButtonElement>('#confirm-close');
  if (!dialog || !title || !message || !accept || !cancel || !close) {
    return Promise.resolve(window.confirm(`${request.title}\n\n${request.message}`));
  }
  title.textContent = request.title;
  message.textContent = request.message;
  accept.textContent = request.confirmLabel;
  accept.className = request.danger ? 'danger-button' : 'primary-button';
  dialog.classList.toggle('is-danger', Boolean(request.danger));
  installDialogMotion(dialog);
  return new Promise(resolve => {
    let settled = false;
    const cleanup = () => {
      accept.removeEventListener('click', onAccept);
      cancel.removeEventListener('click', onCancel);
      close.removeEventListener('click', onCancel);
      dialog.removeEventListener('close', onClose);
    };
    const finish = (confirmed: boolean) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (dialog.open) dialog.close();
      resolve(confirmed);
    };
    const onAccept = () => finish(true);
    const onCancel = () => finish(false);
    // Esc 交给 installDialogMotion 播出场动画，这里只等 close 事件收尾。
    const onClose = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(false);
    };
    accept.addEventListener('click', onAccept);
    cancel.addEventListener('click', onCancel);
    close.addEventListener('click', onCancel);
    dialog.addEventListener('close', onClose);
    dialog.showModal();
    cancel.focus();
  });
}

/** 关闭时先播出场动画；prefers-reduced-motion 下直接关闭。 */
export function closeDialog(dialog: HTMLDialogElement): void {
  if (!dialog.open || dialog.classList.contains('is-closing')) return;
  if (matchMedia('(prefers-reduced-motion: reduce)').matches) {
    dialog.close();
    return;
  }
  dialog.classList.add('is-closing');
  let finished = false;
  const finish = () => {
    if (finished) return;
    finished = true;
    dialog.classList.remove('is-closing');
    dialog.removeEventListener('animationend', onEnd);
    if (dialog.open) dialog.close();
  };
  // 只认出在 dialog 自身上的出场动画，子元素动画结束不算。
  const onEnd = (event: AnimationEvent) => { if (event.target === dialog) finish(); };
  dialog.addEventListener('animationend', onEnd);
  setTimeout(finish, 240);
}

/** 让 Esc 也走 closeDialog；原生 dialog 之外再补一圈 Tab 环绕，保证焦点不出弹窗。 */
export function installDialogMotion(dialog: HTMLDialogElement): void {
  if (dialog.dataset.motionInstalled === 'true') return;
  dialog.dataset.motionInstalled = 'true';
  dialog.addEventListener('cancel', event => {
    if (dialog.classList.contains('is-closing')) {
      event.preventDefault();
      return;
    }
    if (matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    event.preventDefault();
    closeDialog(dialog);
  });
  dialog.addEventListener('close', () => dialog.classList.remove('is-closing'));
  dialog.addEventListener('keydown', event => {
    if (event.key !== 'Tab') return;
    const focusable = [...dialog.querySelectorAll<HTMLElement>('a[href],button:not([disabled]),input:not([disabled]):not([type="hidden"]),select:not([disabled]),textarea:not([disabled]),[tabindex]:not([tabindex="-1"])')]
      .filter(element => element.checkVisibility({visibilityProperty: true}));
    if (!focusable.length) {
      event.preventDefault();
      return;
    }
    const first = focusable[0]!;
    const last = focusable[focusable.length - 1]!;
    const active = document.activeElement as HTMLElement | null;
    const inside = active ? dialog.contains(active) : false;
    if (event.shiftKey && (!inside || active === first)) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && (!inside || active === last)) {
      event.preventDefault();
      first.focus();
    }
  });
}

const installExistingDialogs = () => document.querySelectorAll<HTMLDialogElement>('dialog').forEach(installDialogMotion);
// Node 里导入本模块（例如 dist/web/*.js 的单测）没有 document，只有浏览器才自动安装。
// 别删这段：页面加载时给已有 dialog 装动效仍由它完成。
if (typeof document !== 'undefined') {
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', installExistingDialogs, {once: true});
  else installExistingDialogs();
}

export function skeletonList(rows = 3, label = '正在读取'): string {
  const rowMarkup = Array.from({length: rows}, () => html`<span class="apix-skeleton apix-skeleton-row" aria-hidden="true"></span>`).join('');
  return html`<div class="apix-skeleton-list" role="status" aria-label="${label}"><span class="sr-only">${label}</span>` + rowMarkup + html`</div>`;
}

export function emptyState(title: string, description: string, action = ''): string {
  return html`<div class="apix-state apix-state--empty"><strong>${title}</strong><p>${description}</p>` + action + html`</div>`;
}

export function errorState(title: string, description: string, action = ''): string {
  return html`<div class="apix-state apix-state--error" role="alert"><strong>${title}</strong><p>${description}</p>` + action + html`</div>`;
}

export function retryButton(label = '重试', attribute = 'data-retry'): string {
  return html`<button type="button" class="outline-button" ${attribute}>${label}</button>`;
}

export interface UsageBarOptions {
  label: string;
  used: number | null;
  max: number | null;
  detail?: string;
  unit?: string;
}

/** 共享用量条：role=progressbar + 可访问名称；未知数值不冒充 0。 */
export function usageBar(options: UsageBarOptions): string {
  const {label, used, max, detail, unit = ''} = options;
  const known = typeof used === 'number' && Number.isFinite(used) && typeof max === 'number' && Number.isFinite(max) && max > 0;
  const percent = known ? Math.max(0, Math.min(100, Math.round((used / max) * 100))) : 0;
  const level = known && used > max ? 'over' : known && used / max >= 0.8 ? 'near' : 'normal';
  const valueText = known
    ? `${label}：已用 ${used.toLocaleString()}${unit}，上限 ${max.toLocaleString()}${unit}，${percent}%`
    : `${label}：未知`;
  const text = detail ?? (known ? `${used.toLocaleString()} / ${max.toLocaleString()}${unit}` : '未知');
  const track = known
    ? html`<div class="apix-usage__track" role="progressbar" aria-label="${label}" aria-valuemin="0" aria-valuemax="${max}" aria-valuenow="${used}" aria-valuetext="${valueText}"><span class="apix-usage__fill" style="width:${percent}%"></span></div>`
    : html`<div class="apix-usage__track" role="progressbar" aria-label="${label}" aria-valuetext="${valueText}"><span class="apix-usage__fill" style="width:0%"></span></div>`;
  return html`<div class="apix-usage" data-level="${level}">` + track + html`<span class="apix-usage__value">${text}</span></div>`;
}
