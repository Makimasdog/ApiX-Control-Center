/**
 * about-dialog.ts - 左下角「关于」信息弹窗
 *
 * 所属层级：Web 界面
 * 核心功能：
 *   1. 展示产品名、当前版本号（读取 /api/app-version）与本地存储说明
 *   2. 提供「版本与更新」入口，跳转到应用与协作设置对应的更新分区
 *   3. 提供「关闭」按钮与 Esc/遮罩关闭，保持与其它弹窗一致的焦点行为
 * 约束：所有动态文本经 html`` 转义；本模块不缓存业务数据，只负责呈现与跳转回调。
 */
import {html} from './html.js';
import {closeDialog, installDialogMotion} from './ui.js';

export interface AboutVersionInfo {
  currentVersion: string;
  mode: string;
}

export type AboutVersionLoader = () => Promise<AboutVersionInfo | null>;

export interface AboutDialogOptions {
  openButton: HTMLElement;
  /** 关闭弹窗后跳转到「版本与更新」分区。 */
  onOpenUpdates: () => void;
  fetchVersion?: AboutVersionLoader;
}

const MODE_LABELS: Record<string, string> = {
  desktop: '桌面安装包',
  'desktop-dev': '桌面开发版',
  source: '源码运行',
};

export const ABOUT_STORAGE_NOTE = '任务、会话、运行记录与检查点保存在本机 SQLite 与本地数据目录，不会自动上传云端。';

/** 版本号统一显示为 vX.Y.Z；读取失败时不冒充版本号。 */
export function aboutVersionLabel(version: unknown): string {
  const value = typeof version === 'string' ? version.trim() : '';
  if (!value) return '版本未知';
  return value.startsWith('v') ? value : `v${value}`;
}

/** 关于弹窗的完整内容；版本号与运行方式未知时给出明确说明而不是空白。 */
export function aboutDialogMarkup(version: unknown, mode?: unknown): string {
  const modeLabel = typeof mode === 'string' ? MODE_LABELS[mode] : undefined;
  const versionText = modeLabel
    ? `${aboutVersionLabel(version)} · ${modeLabel}`
    : aboutVersionLabel(version);
  return html`<div class="dialog-top"><div><span class="card-kicker">关于</span><h2 id="about-dialog-title">ApiX Control Center</h2></div><button type="button" class="icon-button" data-about-close aria-label="关闭关于弹窗"><svg class="icon" aria-hidden="true"><use href="#icon-close"/></svg></button></div>`
    + html`<p class="form-note" data-about-version>当前版本：${versionText}</p>`
    + html`<p class="form-note" data-about-storage>${ABOUT_STORAGE_NOTE}</p>`
    + html`<div class="dialog-actions"><button type="button" class="outline-button" data-about-updates>版本与更新</button><button type="button" class="primary-button" data-about-close>关闭</button></div>`;
}

async function defaultFetchVersion(): Promise<AboutVersionInfo> {
  const response = await fetch('/api/app-version', {headers: {Accept: 'application/json'}});
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  const info = await response.json() as {currentVersion?: unknown; mode?: unknown};
  return {
    currentVersion: typeof info.currentVersion === 'string' ? info.currentVersion : '',
    mode: typeof info.mode === 'string' ? info.mode : '',
  };
}

export function mountAboutDialog(options: AboutDialogOptions) {
  const dialog = document.createElement('dialog');
  dialog.id = 'about-dialog';
  dialog.className = 'editor-dialog about-dialog';
  dialog.setAttribute('aria-labelledby', 'about-dialog-title');
  document.body.append(dialog);
  installDialogMotion(dialog);

  const loadVersion = options.fetchVersion ?? defaultFetchVersion;
  let version: unknown = null;
  let mode: unknown = null;
  let requested = false;

  const render = () => {
    dialog.innerHTML = aboutDialogMarkup(version, mode);
  };

  const refreshVersion = async () => {
    if (requested) return;
    requested = true;
    try {
      const info = await loadVersion();
      if (!info) return;
      version = info.currentVersion;
      mode = info.mode;
      if (dialog.open) render();
    } catch {
      // 版本读取失败时保留「版本未知」，不阻断关于弹窗与更新入口。
    }
  };

  // 事件委托：重绘版本信息后按钮仍然有效。
  dialog.addEventListener('click', event => {
    const button = (event.target as Element | null)?.closest<HTMLElement>('button');
    if (!button) return;
    if (button.hasAttribute('data-about-updates')) {
      dialog.close();
      options.onOpenUpdates();
      return;
    }
    if (button.hasAttribute('data-about-close')) closeDialog(dialog);
  });

  render();

  const open = () => {
    render();
    if (!dialog.open) dialog.showModal();
    dialog.querySelector<HTMLElement>('[data-about-updates]')?.focus();
    void refreshVersion();
  };

  options.openButton.addEventListener('click', open);
  return {open, close: () => dialog.close()};
}
