import {html} from './html.js';
import {toast} from './ui.js';

/* =========================================================
   真实工作台外观系统：八主题 · 跟随系统 · 强调色 · 密度 · 圆角
   · 界面/代码字体字号 · 独立代码配色 · JSON 导入导出与恢复。
   - 只改 <html> 上的内联 CSS 变量与 data-* 属性，不重建工作台 DOM，
     因此切换外观不会中断会话、草稿或正在进行的操作。
   - 偏好独立保存在本机 localStorage 的专属键里，不含任何业务数据。
   - 覆盖现有 --theme-* / 语义别名，同时提供原型同名变量。
   ========================================================= */

export type AppearanceTheme =
  | 'light' | 'graphite' | 'midnight' | 'matcha' | 'mocha' | 'sakura' | 'tokyo' | 'oled'
  | 'monochrome' | 'swiss' | 'native' | 'monodeck' | 'obsidian';
export type StylePresetId = 'monochrome' | 'swiss' | 'native' | 'monodeck' | 'obsidian';
export type AppearanceDensity = 'compact' | 'normal' | 'cozy';
export type AppearanceRadius = 'sharp' | 'small' | 'normal' | 'large';
export type AppearanceUiFont = 'system' | 'sans' | 'serif';
export type AppearanceCodeFont = 'system' | 'consolas' | 'cascadia';
export type AppearanceCodePalette = 'auto' | 'github' | 'one' | 'dracula' | 'solarized' | 'contrast';
export type AppearanceAccentMode = 'theme' | 'custom';

export interface AppearanceState {
  theme: AppearanceTheme;
  accentMode: AppearanceAccentMode;
  accent: string;
  followSystem: boolean;
  systemLight: AppearanceTheme;
  systemDark: AppearanceTheme;
  uiFont: AppearanceUiFont;
  uiFontSize: number;
  codeFont: AppearanceCodeFont;
  codeFontSize: number;
  density: AppearanceDensity;
  radius: AppearanceRadius;
  codePalette: AppearanceCodePalette;
}

export interface AppearanceController {
  open(): void;
  close(): void;
  getState(): AppearanceState;
  setState(patch: Partial<AppearanceState>): void;
}

interface ThemePalette {
  name: string;
  dark: boolean;
  bg: string;
  panel: string;
  panel2: string;
  panel3: string;
  border: string;
  border2: string;
  text: string;
  text2: string;
  text3: string;
  accent: string;
  ok: string;
  warn: string;
  danger: string;
  info: string;
}

export interface StylePreset {
  readonly id: StylePresetId;
  readonly name: string;
  readonly summary: string;
  readonly theme: AppearanceTheme;
  readonly accentMode: 'theme';
  readonly radius: AppearanceRadius;
  readonly density: AppearanceDensity;
  readonly uiFont: AppearanceUiFont;
  readonly codeFont: AppearanceCodeFont;
  readonly codePalette: AppearanceCodePalette;
}

export const APPEARANCE_STORAGE_KEY = 'apix.workspace.appearance.v1';
const LEGACY_THEME_KEY = 'apix.theme';
const HEX_RX = /^#[0-9a-fA-F]{6}$/;
const MAX_IMPORT_LENGTH = 20000;

export const THEMES: Record<AppearanceTheme, ThemePalette> = {
  light: {name: '极简白', dark: false, bg: '#e9ebef', panel: '#fbfbfc', panel2: '#f1f3f7', panel3: '#e3e8f0', border: '#d9dde5', border2: '#c6cdd8', text: '#24272e', text2: '#5c6370', text3: '#646c79', accent: '#2b66d2', ok: '#14785b', warn: '#9a6200', danger: '#c2373a', info: '#2b66d2'},
  graphite: {name: '石墨黑', dark: true, bg: '#15171c', panel: '#1b1e24', panel2: '#23272e', panel3: '#2b3039', border: '#2b3039', border2: '#404854', text: '#d4d8df', text2: '#a5adb9', text3: '#959ca8', accent: '#78aef2', ok: '#5fbfa0', warn: '#e2ba6a', danger: '#f07f7f', info: '#72a7ec'},
  midnight: {name: '午夜蓝', dark: true, bg: '#0a1220', panel: '#101a2c', panel2: '#152036', panel3: '#1b2842', border: '#22304a', border2: '#2e3f5d', text: '#e6eefb', text2: '#9fb0c9', text3: '#8294ae', accent: '#3163e0', ok: '#3fbd92', warn: '#dda94f', danger: '#e8697a', info: '#4f9cf0'},
  matcha: {name: '抹茶绿', dark: false, bg: '#f4f7f1', panel: '#ffffff', panel2: '#eef3e9', panel3: '#e4ecdd', border: '#e0e8d8', border2: '#cdd8c3', text: '#1b251a', text2: '#4f5c49', text3: '#66725e', accent: '#2c7a4e', ok: '#26774a', warn: '#8f6413', danger: '#bf4040', info: '#2f74b3'},
  mocha: {name: '暖咖', dark: false, bg: '#f8f3ec', panel: '#fffdfa', panel2: '#f3ebdf', panel3: '#ece1d2', border: '#e7dbca', border2: '#d8c8b2', text: '#2a2018', text2: '#6a5a4b', text3: '#786856', accent: '#a2561f', ok: '#4a7740', warn: '#855e12', danger: '#b8412f', info: '#2f6f97'},
  sakura: {name: '樱花粉', dark: false, bg: '#fbf4f7', panel: '#fffdfe', panel2: '#f8ebf0', panel3: '#f2dfe7', border: '#efdbe3', border2: '#e4c8d4', text: '#2a1c23', text2: '#6b4f5b', text3: '#7f6470', accent: '#bd3a71', ok: '#3a8360', warn: '#8f6218', danger: '#c33a4e', info: '#3f6cae'},
  tokyo: {name: 'Tokyo Night', dark: true, bg: '#1a1b26', panel: '#1f2335', panel2: '#24283b', panel3: '#2f3549', border: '#2f3549', border2: '#3b4261', text: '#c8d1f2', text2: '#9aa5ce', text3: '#828cb3', accent: '#4f6ee0', ok: '#5fd39a', warn: '#e2b45f', danger: '#f7768e', info: '#6c9bf5'},
  oled: {name: 'OLED 纯黑', dark: true, bg: '#000000', panel: '#08080a', panel2: '#101014', panel3: '#18181d', border: '#1e1e24', border2: '#2e2e38', text: '#f2f4f8', text2: '#a8b0bd', text3: '#8b93a1', accent: '#2f6be0', ok: '#33d18a', warn: '#f0b055', danger: '#ff6b6b', info: '#4f9bff'},
  monochrome: {name: '无界暗黑', dark: true, bg: '#000000', panel: '#08080a', panel2: '#111114', panel3: '#1a1a1f', border: '#1c1c21', border2: '#34343c', text: '#f5f5f7', text2: '#9a9aa6', text3: '#7a7a88', accent: '#f5f5f7', ok: '#4ade80', warn: '#eab308', danger: '#f87171', info: '#a1a1aa'},
  swiss: {name: '瑞士工业', dark: false, bg: '#ecebe4', panel: '#f7f6f2', panel2: '#e6e5dd', panel3: '#dcdbd1', border: '#d2d0c5', border2: '#b6b4a7', text: '#141412', text2: '#4d4c46', text3: '#68665e', accent: '#c93b14', ok: '#15803d', warn: '#a14d00', danger: '#c81e1e', info: '#1f5d8f'},
  native: {name: '温润原生', dark: false, bg: '#f5f4f0', panel: '#ffffff', panel2: '#f0efe9', panel3: '#e6e4dc', border: '#e2e0d8', border2: '#cbc8be', text: '#181a1f', text2: '#525763', text3: '#6a6f7c', accent: '#1c1f26', ok: '#168053', warn: '#9c5d05', danger: '#c53030', info: '#2563a6'},
  monodeck: {name: '极客终端', dark: true, bg: '#07090b', panel: '#0c1014', panel2: '#12181f', panel3: '#19222b', border: '#1d2732', border2: '#2e3f4f', text: '#e4eef2', text2: '#8ea5b3', text3: '#728a99', accent: '#34d399', ok: '#34d399', warn: '#f59e0b', danger: '#fb7185', info: '#38bdf8'},
  obsidian: {name: '深海曜石', dark: true, bg: '#0b0d12', panel: '#10141c', panel2: '#161b26', panel3: '#1e2534', border: '#202838', border2: '#313d54', text: '#eef2fa', text2: '#9aa6be', text3: '#7d8ba5', accent: '#2f6feb', ok: '#34d399', warn: '#f59e0b', danger: '#f87171', info: '#60a5fa'},
};
export const THEME_ORDER: readonly AppearanceTheme[] = [
  'light', 'graphite', 'midnight', 'matcha', 'mocha', 'sakura', 'tokyo', 'oled',
  'monochrome', 'swiss', 'native', 'monodeck', 'obsidian',
];
export const STYLE_PRESETS: readonly StylePreset[] = [
  {id: 'monochrome', name: '无界暗黑', summary: '纯黑白灰无界秩序，克制发丝描边', theme: 'monochrome', accentMode: 'theme', radius: 'normal', density: 'normal', uiFont: 'system', codeFont: 'cascadia', codePalette: 'auto'},
  {id: 'swiss', name: '瑞士工业', summary: '暖石灰精密仪器，小圆角与信号橙', theme: 'swiss', accentMode: 'theme', radius: 'small', density: 'normal', uiFont: 'sans', codeFont: 'system', codePalette: 'github'},
  {id: 'native', name: '温润原生', summary: '浅暖纸面与舒展圆角，原生桌面质感', theme: 'native', accentMode: 'theme', radius: 'large', density: 'cozy', uiFont: 'system', codeFont: 'system', codePalette: 'auto'},
  {id: 'monodeck', name: '极客终端', summary: '紧凑密度、等宽标尺与荧光绿遥测', theme: 'monodeck', accentMode: 'theme', radius: 'small', density: 'compact', uiFont: 'system', codeFont: 'cascadia', codePalette: 'contrast'},
  {id: 'obsidian', name: '深海曜石', summary: '深灰蓝工程驾驶舱与清晰钴蓝主色', theme: 'obsidian', accentMode: 'theme', radius: 'normal', density: 'normal', uiFont: 'system', codeFont: 'cascadia', codePalette: 'one'},
];
const PRESET_MAP = new Map<string, StylePreset>(STYLE_PRESETS.map(preset => [preset.id, preset]));

export function matchStylePreset(source: AppearanceState): StylePresetId | null {
  if (source.followSystem) return null;
  const matched = STYLE_PRESETS.find(preset =>
    source.theme === preset.theme
    && source.accentMode === preset.accentMode
    && source.radius === preset.radius
    && source.density === preset.density
    && source.uiFont === preset.uiFont
    && source.codeFont === preset.codeFont
    && source.codePalette === preset.codePalette,
  );
  return matched ? matched.id : null;
}

const UI_FONTS = {
  system: {name: '系统默认', stack: '-apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Hiragino Sans GB","Microsoft YaHei",sans-serif'},
  sans: {name: '无衬线', stack: '"Segoe UI",Roboto,"Helvetica Neue",Arial,"PingFang SC","Microsoft YaHei",sans-serif'},
  serif: {name: '宋体衬线', stack: 'Georgia,"Times New Roman","Songti SC","SimSun",serif'},
} as const satisfies Record<AppearanceUiFont, {name: string; stack: string}>;

const CODE_FONTS = {
  system: {name: '系统等宽', stack: 'ui-monospace,SFMono-Regular,"JetBrains Mono",Consolas,"Liberation Mono",monospace'},
  consolas: {name: 'Consolas', stack: 'Consolas,"Courier New",monospace'},
  cascadia: {name: 'Cascadia Mono', stack: '"Cascadia Mono","Cascadia Code","JetBrains Mono",Consolas,monospace'},
} as const satisfies Record<AppearanceCodeFont, {name: string; stack: string}>;

const UI_SIZES = [
  {px: 12.5, label: '小 · 12.5px'},
  {px: 13.5, label: '标准 · 13.5px'},
  {px: 15, label: '大 · 15px'},
] as const;
const CODE_SIZES = [
  {px: 11, label: '小 · 11px'},
  {px: 12, label: '标准 · 12px'},
  {px: 13, label: '大 · 13px'},
] as const;
export const DENSITIES: Record<AppearanceDensity, string> = {compact: '紧凑', normal: '标准', cozy: '宽松'};
export const RADIUS_MODES: Record<AppearanceRadius, {name: string; scale: number}> = {
  sharp: {name: '直角', scale: 0},
  small: {name: '小', scale: 0.6},
  normal: {name: '标准', scale: 1},
  large: {name: '大', scale: 1.5},
};
interface CodePalette {name: string; add?: string; del?: string; key?: string; str?: string; num?: string; comment?: string; fn?: string}
const CODE_PALETTES: Record<AppearanceCodePalette, CodePalette> = {
  auto: {name: '跟随主题'},
  github: {name: 'GitHub', add: '#1a7f37', del: '#cf222e', key: '#8250df', str: '#0a3069', num: '#0550ae', comment: '#6e7781', fn: '#8250df'},
  one: {name: 'One Dark', add: '#7ee787', del: '#ff7b72', key: '#c792ea', str: '#c3e88d', num: '#f78c6c', comment: '#5c6370', fn: '#82aaff'},
  dracula: {name: 'Dracula', add: '#50fa7b', del: '#ff5555', key: '#ff79c6', str: '#f1fa8c', num: '#bd93f9', comment: '#6272a4', fn: '#8be9fd'},
  solarized: {name: 'Solarized', add: '#859900', del: '#dc322f', key: '#268bd2', str: '#2aa198', num: '#d33682', comment: '#93a1a1', fn: '#6c71c4'},
  contrast: {name: '高对比', add: '#00e08a', del: '#ff4d4d', key: '#9d7bff', str: '#ffd166', num: '#ff9f43', comment: '#a9b0bd', fn: '#61d7ff'},
};
const ACCENT_PRESETS = [
  {hex: '#655cf0', name: '蓝紫'},
  {hex: '#3b62f0', name: '星蓝'},
  {hex: '#3163e0', name: '深海'},
  {hex: '#8b5cf6', name: '紫罗兰'},
  {hex: '#bd3a71', name: '樱红'},
  {hex: '#a2561f', name: '暖咖'},
  {hex: '#2c7a4e', name: '松绿'},
  {hex: '#1f8f8f', name: '青碧'},
];

/* 首次默认：石墨黑 + 蓝紫强调色（不含原型 A/B/C 布局参数） */
export const APPEARANCE_DEFAULTS: AppearanceState = {
  theme: 'graphite',
  accentMode: 'theme',
  accent: '#655cf0',
  followSystem: false,
  systemLight: 'light',
  systemDark: 'graphite',
  uiFont: 'system',
  uiFontSize: 13.5,
  codeFont: 'system',
  codeFontSize: 12,
  density: 'normal',
  radius: 'normal',
  codePalette: 'auto',
};

const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value));
const hexToRgb = (hex: string) => [parseInt(hex.slice(1, 3), 16), parseInt(hex.slice(3, 5), 16), parseInt(hex.slice(5, 7), 16)] as const;
const rgbToHex = (rgb: readonly number[]) => '#' + rgb.map(value => Math.round(clamp(value, 0, 255)).toString(16).padStart(2, '0')).join('');
const mixHex = (a: string, b: string, weight: number) => {
  const x = hexToRgb(a);
  const y = hexToRgb(b);
  return rgbToHex(x.map((value, index) => value * weight + y[index]! * (1 - weight)));
};
const channelLum = (channel: number) => {
  const value = channel / 255;
  return value <= 0.04045 ? value / 12.92 : Math.pow((value + 0.055) / 1.055, 2.4);
};
const luminance = (hex: string) => {
  const [r, g, b] = hexToRgb(hex);
  return 0.2126 * channelLum(r) + 0.7152 * channelLum(g) + 0.0722 * channelLum(b);
};
const contrastRatio = (a: string, b: string) => {
  const la = luminance(a);
  const lb = luminance(b);
  return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
};
function fitContrast(color: string, anchor: string, backgrounds: readonly string[], min: number): string {
  for (let weight = 1; weight >= 0; weight -= 0.05) {
    const candidate = mixHex(color, anchor, weight);
    if (backgrounds.every(bg => contrastRatio(candidate, bg) >= min)) return candidate;
  }
  return anchor;
}
/* 强调色底上的字色：白或纯黑，取对比更高的一方（任意 sRGB 至少 4.58:1） */
const inkOn = (color: string) => contrastRatio('#ffffff', color) >= contrastRatio('#000000', color) ? '#ffffff' : '#000000';
const numberInRange = (value: unknown, min: number, max: number): number | null => {
  const n = typeof value === 'string' ? Number(value) : value;
  return typeof n === 'number' && Number.isFinite(n) && n >= min && n <= max ? n : null;
};
const keyIn = <T extends object>(record: T, value: unknown): keyof T | null =>
  typeof value === 'string' && Object.hasOwn(record, value) ? value as keyof T : null;
const themeIn = (value: unknown, dark?: boolean): AppearanceTheme | null => {
  const key = keyIn(THEMES, value);
  if (!key) return null;
  if (dark !== undefined && THEMES[key].dark !== dark) return null;
  return key;
};

/* 白名单字段：导入、存储读取都先走这里，未知字段直接拒绝 */
const APPEARANCE_FIELDS = {
  theme: (value: unknown) => themeIn(value),
  accentMode: (value: unknown) => keyIn({theme: 1, custom: 1} as const, value),
  accent: (value: unknown) => typeof value === 'string' && HEX_RX.test(value) ? value.toLowerCase() : null,
  followSystem: (value: unknown) => typeof value === 'boolean' ? value : null,
  systemLight: (value: unknown) => themeIn(value, false),
  systemDark: (value: unknown) => themeIn(value, true),
  uiFont: (value: unknown) => keyIn(UI_FONTS, value),
  uiFontSize: (value: unknown) => numberInRange(value, 11, 17),
  codeFont: (value: unknown) => keyIn(CODE_FONTS, value),
  codeFontSize: (value: unknown) => numberInRange(value, 9, 16),
  density: (value: unknown) => keyIn(DENSITIES, value),
  radius: (value: unknown) => keyIn(RADIUS_MODES, value),
  codePalette: (value: unknown) => keyIn(CODE_PALETTES, value),
} satisfies {[K in keyof AppearanceState]: (value: unknown) => AppearanceState[K] | null};

export type AppearanceValidation = {ok: true; value: Partial<AppearanceState>} | {ok: false; msg: string};

export function validateAppearance(raw: unknown): AppearanceValidation {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {ok: false, msg: '外观数据必须是一个 JSON 对象。'};
  const source = raw as Record<string, unknown>;
  if (Object.hasOwn(source, 'version') && source.version !== 1) return {ok: false, msg: '版本号不受支持，仅接受 version: 1。'};
  const unknown = Object.keys(source).filter(key => key !== 'version' && !Object.hasOwn(APPEARANCE_FIELDS, key));
  if (unknown.length) return {ok: false, msg: `含白名单外的字段：${unknown.slice(0, 4).join('、')}${unknown.length > 4 ? ' 等' : ''}。已拒绝导入。`};
  const value: Partial<AppearanceState> = {};
  for (const key of Object.keys(APPEARANCE_FIELDS) as (keyof AppearanceState)[]) {
    if (!Object.hasOwn(source, key)) continue;
    const cleaned = (APPEARANCE_FIELDS[key] as (input: unknown) => AppearanceState[typeof key] | null)(source[key]);
    if (cleaned === null) return {ok: false, msg: `字段 ${key} 的取值不在允许范围内。已拒绝导入。`};
    (value as Record<string, unknown>)[key] = cleaned;
  }
  if (!Object.keys(value).length) return {ok: false, msg: '请至少提供一项外观设置。'};
  return {ok: true, value};
}

/* ---------- 运行态 ---------- */
let state: AppearanceState = {...APPEARANCE_DEFAULTS};
let controller: AppearanceController | null = null;
let dialog: HTMLDialogElement | null = null;
let appearanceJson = '';
let message: {kind: '' | 'ok' | 'error'; text: string} = {kind: '', text: ''};
let expectedThemeAttr: 'dark' | 'light' = 'dark';

function exportAppearance() {
  return {version: 1 as const, ...state};
}

function readStoredAppearance(): Partial<AppearanceState> | null {
  try {
    const raw = localStorage.getItem(APPEARANCE_STORAGE_KEY);
    if (!raw) {
      const legacy = localStorage.getItem(LEGACY_THEME_KEY);
      if (legacy === 'system') return {followSystem: true};
      if (legacy === 'light') return {theme: 'light'};
      return null;
    }
    if (raw.length > MAX_IMPORT_LENGTH) return null;
    const checked = validateAppearance(JSON.parse(raw));
    return checked.ok ? checked.value : null;
  } catch {
    return null;
  }
}

function prefersDark(): boolean {
  try {
    return matchMedia('(prefers-color-scheme: dark)').matches;
  } catch {
    return false;
  }
}

function activeThemeId(source: AppearanceState = state): AppearanceTheme {
  return source.followSystem ? (prefersDark() ? source.systemDark : source.systemLight) : source.theme;
}

function activeAccent(theme: ThemePalette, source: AppearanceState = state): string {
  return source.accentMode === 'custom' ? source.accent : theme.accent;
}

export interface ComputedAppearance {
  theme: ThemePalette;
  themeId: AppearanceTheme;
  vars: Record<string, string>;
}

export function computeAppearance(source: AppearanceState): ComputedAppearance {
  const themeId = activeThemeId(source);
  const theme = THEMES[themeId];
  const accent = activeAccent(theme, source);
  const dark = theme.dark;
  const soft = (color: string) => mixHex(color, theme.panel, dark ? 0.2 : 0.12);
  const accentSoft = mixHex(accent, theme.panel, dark ? 0.22 : 0.14);
  const accentOn = inkOn(accent);
  const mutedInk = fitContrast(theme.text3, theme.text, [theme.bg, theme.panel, theme.panel2, theme.panel3, accentSoft], 4.6);
  const accentInk = fitContrast(accent, theme.text, [theme.bg, theme.panel, theme.panel2, theme.panel3, accentSoft], 4.6);
  // 纯白等高亮度主色（如无界暗黑）在悬停时向深色微调，避免悬停态与底色无法区分。
  const hoverAnchor = luminance(accent) > 0.7 ? '#000000' : accentOn === '#ffffff' ? '#000000' : '#ffffff';
  const accentHover = mixHex(accent, hoverAnchor, 0.84);
  const okSoft = soft(theme.ok);
  const warnSoft = soft(theme.warn);
  const dangerSoft = soft(theme.danger);
  const infoSoft = soft(theme.info);
  const ok = fitContrast(theme.ok, theme.text, [okSoft, theme.panel, theme.bg], 4.6);
  const warn = fitContrast(theme.warn, theme.text, [warnSoft, theme.panel, theme.bg], 4.6);
  const danger = fitContrast(theme.danger, theme.text, [dangerSoft, theme.panel, theme.bg], 4.6);
  const info = fitContrast(theme.info, theme.text, [infoSoft, theme.panel, theme.bg], 4.6);
  const borderControl = fitContrast(theme.border2, theme.text, [theme.panel, theme.bg], 3.2);
  const palette = CODE_PALETTES[source.codePalette];
  const auto = source.codePalette === 'auto';
  const cpAdd = auto ? ok : palette.add ?? ok;
  const cpDel = auto ? danger : palette.del ?? danger;
  const addBg = mixHex(cpAdd, theme.panel, dark ? 0.2 : 0.15);
  const delBg = mixHex(cpDel, theme.panel, dark ? 0.2 : 0.15);
  const codeBg = mixHex(theme.panel, theme.bg, 0.55);
  const codeBgList = [theme.panel, theme.panel2, codeBg];
  const navActive = mixHex(accent, theme.panel, dark ? 0.24 : 0.16);
  const shadow1 = dark ? '0 1px 2px rgba(0,0,0,.4)' : '0 1px 2px rgba(17,24,39,.06)';
  const shadow2 = dark ? '0 12px 32px -16px rgba(0,0,0,.8)' : '0 4px 16px -6px rgba(0,0,0,.08), 0 1px 2px rgba(0,0,0,.03)';
  const shadow3 = dark ? '0 22px 48px -22px rgba(0,0,0,.85)' : '0 22px 52px -26px rgba(9,12,18,.5)';
  const overlay = dark ? 'rgba(3,5,9,.62)' : 'rgba(12,16,22,.44)';
  const scale = RADIUS_MODES[source.radius].scale;
  const uiScale = source.uiFontSize / 13;
  const px = (base: number) => `${Math.round(base * uiScale * 100) / 100}px`;
  const radius = Math.round(8 * scale * 100) / 100;
  const vars: Record<string, string> = {
    '--font': UI_FONTS[source.uiFont].stack,
    '--mono': CODE_FONTS[source.codeFont].stack,
    '--ui-fs': `${source.uiFontSize}px`,
    '--code-fs': `${source.codeFontSize}px`,
    '--radius-scale': String(scale),
    '--r-1': `${5 * scale}px`,
    '--r-2': `${7 * scale}px`,
    '--r-3': `${8 * scale}px`,
    '--r-4': `${9 * scale}px`,
    '--r-5': `${10 * scale}px`,
    '--r-6': `${12 * scale}px`,
    '--r-7': `${14 * scale}px`,
    '--font-sans': UI_FONTS[source.uiFont].stack,
    '--font-mono': CODE_FONTS[source.codeFont].stack,
    '--fs-display': px(24), '--lh-display': px(30),
    '--fs-h1': px(19), '--lh-h1': px(26),
    '--fs-h2': px(15), '--lh-h2': px(22),
    '--fs-h3': px(14), '--lh-h3': px(20),
    '--fs-lead': px(14), '--lh-lead': px(22),
    '--fs-body': px(13), '--lh-body': px(20),
    '--fs-form': px(13), '--lh-form': px(20),
    '--fs-caption': px(12), '--lh-caption': px(18),
    '--fs-micro': px(12), '--lh-micro': px(16),
    '--radius': `${radius}px`,
    /* 现有设计令牌：主题角色 */
    '--theme-canvas': theme.bg,
    '--theme-sidebar': theme.panel,
    '--theme-surface': theme.panel,
    '--theme-border': theme.border,
    '--theme-text': theme.text,
    '--theme-text-2': theme.text2,
    '--theme-accent': accent,
    '--theme-on-accent': accentOn,
    '--theme-surface-raised': theme.panel2,
    '--theme-surface-hover': theme.panel3,
    '--theme-surface-inset': theme.bg,
    '--theme-control-bg': theme.panel,
    '--theme-nav-active': navActive,
    '--theme-border-control': borderControl,
    '--theme-surface-float': theme.panel,
    '--theme-text-muted': mutedInk,
    '--theme-accent-hover': accentHover,
    '--theme-accent-subtle': accentSoft,
    '--theme-accent-alt': info,
    '--theme-accent-alt-text': info,
    '--theme-focus-ring': accentInk,
    '--theme-chat-user-bg': accentSoft,
    '--theme-chat-user-fg': accentInk,
    '--theme-chat-agent-bg': theme.panel,
    '--theme-code-bg': codeBg,
    '--theme-code-fg': theme.text,
    '--theme-success': ok,
    '--theme-success-subtle': okSoft,
    '--theme-warning': warn,
    '--theme-warning-subtle': warnSoft,
    '--theme-danger': danger,
    '--theme-danger-subtle': dangerSoft,
    '--theme-overlay-backdrop': overlay,
    /* 现有语义别名（不依赖 tokens.css 顺序） */
    '--app-bg': theme.bg,
    '--sidebar-bg': theme.panel,
    '--surface': theme.panel,
    '--surface-hover': theme.panel3,
    '--surface-inset': theme.bg,
    '--surface-raised': theme.panel2,
    '--surface-float': theme.panel,
    '--control-bg': theme.panel,
    '--nav-active': navActive,
    '--text-primary': theme.text,
    '--text-secondary': theme.text2,
    '--text-muted': mutedInk,
    '--border': theme.border,
    '--border-control': borderControl,
    '--accent': accent,
    '--accent-hover': accentHover,
    '--accent-subtle': accentSoft,
    '--accent-alt': info,
    '--accent-alt-text': info,
    '--on-accent': accentOn,
    '--gradient-brand': accent,
    '--gradient-accent': accent,
    '--success': ok,
    '--success-subtle': okSoft,
    '--warning': warn,
    '--warning-subtle': warnSoft,
    '--danger': danger,
    '--danger-subtle': dangerSoft,
    '--chat-user-bg': accentSoft,
    '--chat-user-fg': accentInk,
    '--chat-agent-bg': theme.panel,
    '--code-bg': codeBg,
    '--code-fg': theme.text,
    '--focus-ring': accentInk,
    '--overlay-backdrop': overlay,
    '--shadow-1': shadow1,
    '--shadow-2': shadow2,
    '--shadow-3': shadow3,
    /* 原型同名变量：新工作台组件与外观弹层共用 */
    '--bg': theme.bg,
    '--panel': theme.panel,
    '--panel-2': theme.panel2,
    '--panel-3': theme.panel3,
    '--border-2': theme.border2,
    '--text': theme.text,
    '--text-2': theme.text2,
    '--text-3': mutedInk,
    '--accent-ink': accentInk,
    '--accent-soft': accentSoft,
    '--accent-on': accentOn,
    '--focus': accentInk,
    '--ok': ok,
    '--ok-soft': okSoft,
    '--ok-ink': fitContrast(ok, theme.text, [okSoft], 4.6),
    '--ok-on': inkOn(ok),
    '--warn': warn,
    '--warn-soft': warnSoft,
    '--warn-ink': fitContrast(warn, theme.text, [warnSoft], 4.6),
    '--danger-soft': dangerSoft,
    '--danger-ink': fitContrast(danger, theme.text, [dangerSoft], 4.6),
    '--info': info,
    '--info-soft': infoSoft,
    '--info-ink': fitContrast(info, theme.text, [infoSoft], 4.6),
    '--add-bg': addBg,
    '--add-ink': fitContrast(cpAdd, theme.text, [addBg], 4.6),
    '--del-bg': delBg,
    '--del-ink': fitContrast(cpDel, theme.text, [delBg], 4.6),
    '--cp-key': fitContrast(auto ? accent : palette.key ?? accent, theme.text, codeBgList, 4.5),
    '--cp-str': fitContrast(auto ? ok : palette.str ?? ok, theme.text, codeBgList, 4.5),
    '--cp-num': fitContrast(auto ? warn : palette.num ?? warn, theme.text, codeBgList, 4.5),
    '--cp-comment': fitContrast(auto ? theme.text3 : palette.comment ?? theme.text3, theme.text, codeBgList, 4),
    '--cp-fn': fitContrast(auto ? accentInk : palette.fn ?? accentInk, theme.text, codeBgList, 4.5),
    '--shadow': shadow1,
    '--shadow-lg': shadow3,
    '--overlay': overlay,
  };
  return {theme, themeId, vars};
}

/* ---------- 应用与持久化 ---------- */
function saveAppearance(): boolean {
  try {
    localStorage.setItem(APPEARANCE_STORAGE_KEY, JSON.stringify(exportAppearance()));
    return true;
  } catch {
    setMessage('error', '本机存储不可用，外观仅在当前页面生效。');
    return false;
  }
}

function syncLegacyThemeControl(): void {
  const select = document.querySelector<HTMLSelectElement>('#settings-theme');
  if (!select) return;
  const mode = state.followSystem ? 'system' : THEMES[activeThemeId()].dark ? 'dark' : 'light';
  if (select.value !== mode) select.value = mode;
}

function applyAppearance(): void {
  if (typeof document === 'undefined') return;
  const root = document.documentElement;
  const computed = computeAppearance(state);
  for (const [name, value] of Object.entries(computed.vars)) root.style.setProperty(name, value);
  expectedThemeAttr = computed.theme.dark ? 'dark' : 'light';
  root.dataset.appearance = 'true';
  root.dataset.appearanceTheme = computed.themeId;
  root.dataset.theme = expectedThemeAttr;
  root.dataset.density = state.density;
  root.dataset.radius = state.radius;
  root.dataset.accentMode = state.accentMode;
  root.style.colorScheme = expectedThemeAttr;
  for (const meta of document.querySelectorAll<HTMLMetaElement>('meta[name="theme-color"]')) meta.content = computed.theme.bg;
  syncLegacyThemeControl();
}

/* 兼容原有主题开关（#settings-theme 与直接改 data-theme 的旧逻辑） */
function adoptExternalTheme(mode: 'light' | 'dark' | 'system', forceManual = false): void {
  if (mode === 'system') {
    if (state.followSystem && !forceManual) {
      applyAppearance();
      return;
    }
    state = {...state, followSystem: true};
  } else if (mode === 'dark') {
    if (!forceManual && !state.followSystem && THEMES[state.theme].dark) {
      applyAppearance();
      return;
    }
    const nextTheme = state.followSystem
      ? (THEMES[state.systemDark].dark ? state.systemDark : 'graphite')
      : (THEMES[state.theme].dark ? state.theme : state.systemDark);
    state = {...state, followSystem: false, theme: nextTheme};
  } else {
    if (!forceManual && !state.followSystem && !THEMES[state.theme].dark) {
      applyAppearance();
      return;
    }
    const nextTheme = state.followSystem
      ? (THEMES[state.systemLight].dark ? 'light' : state.systemLight)
      : (!THEMES[state.theme].dark ? state.theme : state.systemLight);
    state = {...state, followSystem: false, theme: nextTheme};
  }
  applyAppearance();
  saveAppearance();
  syncDialog();
}

function setAppearance(patch: Partial<AppearanceState>, toastMessage?: string): void {
  state = {...state, ...patch};
  applyAppearance();
  const saved = saveAppearance();
  syncDialog();
  if (saved && toastMessage) {
    if (dialog?.open) setMessage('ok', toastMessage);
    else toast(toastMessage);
  }
}

/* ---------- 图标（内联 SVG，弹层不依赖页面 sprite） ---------- */
type IconName = 'palette' | 'spark' | 'mode' | 'board' | 'diff' | 'file' | 'download' | 'copy' | 'upload' | 'refresh' | 'close' | 'check';
const ICON_PATHS: Record<IconName, string> = {
  palette: '<path d="M12 3.8a8.2 8.2 0 0 0 0 16.4c1.3 0 2.1-.8 2.1-1.9 0-1.3-1.1-1.5-1.1-2.6 0-.9.7-1.5 1.7-1.5h1.6A4.5 4.5 0 0 0 20.8 9c0-3.1-3.9-5.2-8.8-5.2z"/><circle cx="8.4" cy="10.4" r="1"/><circle cx="12" cy="8.2" r="1"/><circle cx="15.6" cy="10.4" r="1"/>',
  spark: '<path d="M11 3.5 13 9l5.5 2-5.5 2L11 18.5 9 13l-5.5-2L9 9z"/><path d="m18.5 15.5.8 2 2 .8-2 .8-.8 2-.8-2-2-.8 2-.8z"/>',
  mode: '<path d="M4.5 7h15M4.5 12h15M4.5 17h15"/><circle cx="9" cy="7" r="1.9"/><circle cx="15" cy="12" r="1.9"/><circle cx="10.5" cy="17" r="1.9"/>',
  board: '<path d="M4.2 5.4h4.6v13.2H4.2zM9.7 5.4h4.6v8.4H9.7zM15.2 5.4h4.6v10.8h-4.6z"/>',
  diff: '<path d="M4.6 8h6M7.6 5v6"/><path d="M13.4 8h6M13.4 16h6M4.6 16h6"/>',
  file: '<path d="M6.2 3.6h6.9l4.7 4.7v12a1.1 1.1 0 0 1-1.1 1.1H6.2a1.1 1.1 0 0 1-1.1-1.1V4.7a1.1 1.1 0 0 1 1.1-1.1z"/><path d="M13.1 3.6v4.7h4.7"/>',
  download: '<path d="M12 4.4v10.2M7.8 10.8 12 15l4.2-4.2M4.8 18.8h14.4"/>',
  copy: '<rect x="9" y="8" width="11" height="11" rx="2"/><path d="M15 8V6.6A1.6 1.6 0 0 0 13.4 5h-8A1.6 1.6 0 0 0 3.9 6.6v8A1.6 1.6 0 0 0 5.5 16.2H9"/>',
  upload: '<path d="M12 15.2V5M7.8 9.2 12 5l4.2 4.2M4.8 18.8h14.4"/>',
  refresh: '<path d="M19.4 12a7.4 7.4 0 1 1-2.6-5.6"/><path d="M19.7 4.7V9h-4.3"/>',
  close: '<path d="M6.2 6.2l11.6 11.6M17.8 6.2 6.2 17.8"/>',
  check: '<path d="M4.8 12.6l4.7 4.7L19.4 6.9"/>',
};
function icon(name: IconName): string {
  return `<svg class="wa-i" viewBox="0 0 24 24" aria-hidden="true">${ICON_PATHS[name]}</svg>`;
}

/* ---------- 代码高亮预览 ---------- */
const KEY_WORDS = new Set(['const', 'let', 'var', 'function', 'return', 'if', 'else', 'for', 'while', 'export', 'import', 'from', 'class', 'new', 'await', 'async', 'typeof', 'default', 'null', 'true', 'false', 'this']);
function highlightCode(code: string): string {
  const out: string[] = [];
  const push = (cls: string, text: string) => {
    out.push(cls ? html`<span class="${cls}">${text}</span>` : html`${text}`);
  };
  const isLetter = (ch: string) => { const c = ch.charCodeAt(0); return (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || ch === '_' || ch === '$'; };
  const isDigit = (ch: string) => { const c = ch.charCodeAt(0); return c >= 48 && c <= 57; };
  const isWordChar = (ch: string) => isLetter(ch) || isDigit(ch);
  let index = 0;
  while (index < code.length) {
    const ch = code[index]!;
    if (ch === '/' && code[index + 1] === '/') {
      let stop = code.indexOf(String.fromCharCode(10), index);
      if (stop === -1) stop = code.length;
      push('tok-com', code.slice(index, stop)); index = stop; continue;
    }
    if (ch === "'" || ch === '"') {
      let stop = index + 1;
      while (stop < code.length) {
        const cc = code.charCodeAt(stop);
        if (cc === 92) { stop += 2; continue; }
        if (code[stop] === ch) { stop += 1; break; }
        stop += 1;
      }
      const clipped = Math.min(stop, code.length);
      push('tok-str', code.slice(index, clipped)); index = clipped; continue;
    }
    if (isDigit(ch)) {
      let stop = index + 1;
      while (stop < code.length && isDigit(code[stop]!)) stop += 1;
      if (code[stop] === '.') { stop += 1; while (stop < code.length && isDigit(code[stop]!)) stop += 1; }
      while (stop < code.length && isWordChar(code[stop]!)) stop += 1;
      push('tok-num', code.slice(index, stop)); index = stop; continue;
    }
    if (isLetter(ch)) {
      let stop = index + 1;
      while (stop < code.length && isWordChar(code[stop]!)) stop += 1;
      const word = code.slice(index, stop);
      let look = stop;
      while (look < code.length && code[look] === ' ') look += 1;
      const isCall = code[look] === '(';
      push(KEY_WORDS.has(word) ? 'tok-key' : isCall ? 'tok-fn' : '', word);
      index = stop; continue;
    }
    let stop = index + 1;
    while (stop < code.length) {
      const next = code[stop]!;
      if (next === '/' || next === "'" || next === '"' || isWordChar(next)) break;
      stop += 1;
    }
    push('', code.slice(index, stop)); index = stop;
  }
  return out.join('');
}

// 只装饰新出现的纯文本行，保留原始字符及行节点。换色时无需再解析代码。
function bindCodePreview() {
  const scope = document.querySelector('#main-content') ?? document.body;
  const selector = '.file-preview-text, .git-diff-line:not(.is-add,.is-del,.is-meta,.is-hunk), .wv-diff-row:not(.is-add,.is-del,.is-meta,.is-hunk) .wv-diff-text';
  function decorate(element: Element) {
    if (element.childElementCount) return;
    const code = element.textContent ?? '';
    if (code.length > 4096 || !code.trim()) return;
    const markup = highlightCode(code);
    if (markup.includes('<span')) element.innerHTML = markup;
  }
  function scan(element: Element) {
    if (element.matches(selector)) decorate(element);
    else if (element.childElementCount) element.querySelectorAll(selector).forEach(decorate);
  }
  scan(scope);
  new MutationObserver(records => {
    for (const record of records) {
      for (const node of record.addedNodes) if (node instanceof Element) scan(node);
    }
  }).observe(scope, {childList: true, subtree: true});
}

function palettePreviewRowsHtml(): string {
  const sample = [
    '// 代码高亮预览',
    'const total = changes.filter(isStaged).length + 2;',
    'format("文件", { width: 32 });',
    '+ const permission = mode.value;',
    '- send.disabled = draft.length === 0;',
  ];
  return sample.map((line, index) => {
    const cls = index === 3 ? 'pp-add' : index === 4 ? 'pp-del' : '';
    const content = index < 3 ? highlightCode(line) : html`${line}`;
    return `<div${cls ? ` class="${cls}"` : ''}>${content}</div>`;
  }).join('');
}

/* ---------- 弹层渲染 ---------- */
function themeHint(themeId: AppearanceTheme): string {
  const theme = THEMES[themeId];
  if (!state.followSystem) return `当前主题：${theme.name}（${theme.dark ? '深色' : '浅色'}）。打开「跟随系统深浅色」后，主题会随系统外观在浅色/深色主题之间自动切换。`;
  return `正在跟随系统：当前系统为${prefersDark() ? '深色' : '浅色'}，使用「${theme.name}」。选择同类主题会更新当前偏好，选择另一类会退出跟随。`;
}

function presetCardHtml(preset: StylePreset, active: boolean): string {
  const theme = THEMES[preset.theme];
  const tags = `${theme.dark ? '深色' : '浅色'} · ${DENSITIES[preset.density]} · ${RADIUS_MODES[preset.radius].name}圆角`;
  return html`<button type="button" class="wa-preset-card${active ? ' is-active' : ''}" id="preset-card-${preset.id}" data-wa-action="apply-preset" data-preset="${preset.id}" aria-pressed="${active}" title="${preset.name}：${preset.summary}" style="--pc-bg:${theme.bg};--pc-panel:${theme.panel};--pc-text2:${theme.text2};--pc-accent:${theme.accent};--pc-border:${theme.border2}">
    <span class="wa-preset-swatch" aria-hidden="true"><span class="wa-preset-side"></span><span class="wa-preset-stage"><i class="wa-preset-dot"></i><i class="wa-preset-cta"></i></span></span>
    <span class="wa-preset-copy">
      <span class="wa-preset-head"><strong>${preset.name}</strong><i class="wa-tc-tag">${tags}</i></span>
      <span class="wa-preset-desc">${preset.summary}</span>
    </span>
    <span class="wa-tc-check">` + icon('check') + `</span>
  </button>`;
}

function themeCardHtml(key: AppearanceTheme, active: boolean): string {
  const theme = THEMES[key];
  return html`<button type="button" class="wa-theme-card${active ? ' is-active' : ''}" id="theme-card-${key}" data-wa-action="pick-theme" data-theme="${key}" aria-pressed="${active}" title="${theme.name}" style="--pc-bg:${theme.bg};--pc-panel:${theme.panel};--pc-text2:${theme.text2};--pc-accent:${theme.accent};--pc-border:${theme.border2}">
    <span class="wa-tc-mock" aria-hidden="true"><span class="wa-tc-bar"><i class="wa-tc-dot"></i></span><span class="wa-tc-side"><i></i><i></i><i></i></span><span class="wa-tc-main"><i class="wa-tc-line"></i><i class="wa-tc-line is-short"></i><i class="wa-tc-pill"></i></span></span>
    <span class="wa-tc-name"><span>${theme.name}</span><i class="wa-tc-tag">${theme.dark ? '深色' : '浅色'}</i></span>
    <span class="wa-tc-check">` + icon('check') + `</span>
  </button>`;
}

function sizeOptionsHtml(list: readonly {px: number; label: string}[], current: number): string {
  const hasCurrent = list.some(item => item.px === current);
  const all: readonly {px: number; label: string}[] = hasCurrent ? list : [...list, {px: current, label: `自定义 · ${current}px`}];
  return all.map(item => html`<option value="${item.px}"${item.px === current ? ' selected' : ''}>${item.label}</option>`).join('');
}

function themeOptionsHtml(list: readonly AppearanceTheme[], current: AppearanceTheme): string {
  return list.map(key => html`<option value="${key}"${key === current ? ' selected' : ''}>${THEMES[key].name}</option>`).join('');
}

function buildAppearancePanelHtml(): string {
  const current = activeThemeId();
  const activePreset = matchStylePreset(state);
  const accent = activeAccent(THEMES[current]);
  const colorValue = HEX_RX.test(accent) ? accent : APPEARANCE_DEFAULTS.accent;
  const lightThemes = THEME_ORDER.filter(key => !THEMES[key].dark);
  const darkThemes = THEME_ORDER.filter(key => THEMES[key].dark);
  const accentDots = ACCENT_PRESETS.map(item => {
    const active = state.accentMode === 'custom' && state.accent === item.hex;
    return html`<button type="button" class="wa-accent-dot${active ? ' is-active' : ''}" id="accent-${item.hex.slice(1)}" style="--dot:${item.hex}" data-wa-action="pick-accent" data-accent="${item.hex}" aria-label="强调色 ${item.name}" aria-pressed="${active}" title="${item.name}"></button>`;
  }).join('');
  const presetCards = STYLE_PRESETS.map(preset => presetCardHtml(preset, preset.id === activePreset)).join('');
  const themeCards = THEME_ORDER.map(key => themeCardHtml(key, key === current)).join('');
  const followLabel = state.followSystem
    ? `<label class="wa-switch is-on"><input type="checkbox" id="follow-system" checked>跟随系统深浅色</label>`
    : `<label class="wa-switch"><input type="checkbox" id="follow-system">跟随系统深浅色</label>`;
  const uiFontOptions = Object.entries(UI_FONTS).map(([key, item]) => html`<option value="${key}"${state.uiFont === key ? ' selected' : ''}>${item.name}</option>`).join('');
  const codeFontOptions = Object.entries(CODE_FONTS).map(([key, item]) => html`<option value="${key}"${state.codeFont === key ? ' selected' : ''}>${item.name}</option>`).join('');
  const codePaletteOptions = Object.entries(CODE_PALETTES).map(([key, item]) => html`<option value="${key}"${state.codePalette === key ? ' selected' : ''}>${item.name}</option>`).join('');
  const densitySeg = Object.entries(DENSITIES).map(([id, label]) => html`<button type="button" id="density-${id}" class="${state.density === id ? 'is-active' : ''}" data-wa-action="pick-density" data-value="${id}" aria-pressed="${state.density === id}">${label}</button>`).join('');
  const radiusSeg = Object.entries(RADIUS_MODES).map(([id, item]) => html`<button type="button" id="radius-${id}" class="${state.radius === id ? 'is-active' : ''}" data-wa-action="pick-radius" data-value="${id}" aria-pressed="${state.radius === id}">${item.name}</button>`).join('');
  return [
    '<nav class="wa-jump" aria-label="外观设置分组">',
    '<a href="#wa-section-theme" data-wa-jump="theme">主题</a>',
    '<a href="#wa-section-accent" data-wa-jump="accent">强调色</a>',
    '<a href="#wa-section-font" data-wa-jump="font">字体</a>',
    '<a href="#wa-section-density" data-wa-jump="density">密度</a>',
    '<a href="#wa-section-highlight" data-wa-jump="highlight">代码高亮</a>',
    '</nav>',
    '<div class="wa-section" id="wa-section-theme">',
    `<h3 class="wa-title">${icon('spark')}精选组合预设</h3>`,
    '<div class="wa-preset-grid" role="group" aria-label="组合预设一键切换">', presetCards, '</div>',
    '<p class="wa-hint">一键同步配色、强调色、密度、圆角与代码高亮；下方各项仍可单独微调。</p>',
    '</div>',
    '<div class="wa-section" id="wa-section-colors">',
    `<h3 class="wa-title">${icon('palette')}主题色板</h3>`,
    '<div class="wa-theme-grid" role="group" aria-label="主题选择">', themeCards, '</div>',
    '<div class="wa-accent-row">', followLabel,
    '<label class="wa-pill-select" title="系统为浅色时使用的主题"><span>浅色</span><select id="system-light" aria-label="系统浅色主题">', themeOptionsHtml(lightThemes, state.systemLight), '</select></label>',
    '<label class="wa-pill-select" title="系统为深色时使用的主题"><span>深色</span><select id="system-dark" aria-label="系统深色主题">', themeOptionsHtml(darkThemes, state.systemDark), '</select></label>',
    '</div>',
    html`<p class="wa-hint" id="appearance-theme-hint">${themeHint(current)}</p>`,
    '</div>',
    '<div class="wa-section" id="wa-section-accent">',
    `<h3 class="wa-title">${icon('spark')}强调色</h3>`,
    '<div class="wa-accent-row">',
    html`<button type="button" class="wa-btn${state.accentMode === 'theme' ? ' wa-btn-primary' : ''}" id="accent-follow" data-wa-action="accent-follow" aria-pressed="${state.accentMode === 'theme'}">跟随主题</button>`,
    '</div>',
    '<div class="wa-accent-row">', accentDots,
    html`<label class="wa-color-pick" title="自定义强调色"><input type="color" id="accent-custom" value="${colorValue}" aria-label="自定义强调色"><span id="accent-hex">${accent.toUpperCase()}</span></label>`,
    '</div>',
    '<p class="wa-hint">强调色独立于界面主题；按钮、选中态、焦点圈与链接共用同一个颜色，字色按对比度自动选深或浅。</p>',
    '</div>',
    '<div class="wa-section" id="wa-section-font">',
    `<h3 class="wa-title">${icon('mode')}界面与代码字体字号</h3>`,
    '<div class="wa-field-grid">',
    '<label class="wa-field"><span>界面字体</span><select id="ui-font">', uiFontOptions, '</select></label>',
    '<label class="wa-field"><span>界面字号</span><select id="ui-font-size">', sizeOptionsHtml(UI_SIZES, state.uiFontSize), '</select></label>',
    '<label class="wa-field"><span>代码字体</span><select id="code-font">', codeFontOptions, '</select></label>',
    '<label class="wa-field"><span>代码字号</span><select id="code-font-size">', sizeOptionsHtml(CODE_SIZES, state.codeFontSize), '</select></label>',
    '</div>',
    '</div>',
    '<div class="wa-section" id="wa-section-density">',
    `<h3 class="wa-title">${icon('board')}密度与圆角</h3>`,
    '<div class="wa-accent-row">',
    '<div class="wa-seg" role="group" aria-label="界面密度">', densitySeg, '</div>',
    '<div class="wa-seg" role="group" aria-label="圆角大小">', radiusSeg, '</div>',
    '</div>',
    '<p class="wa-hint">密度只改留白与行高；圆角按倍数缩放卡片、控件与弹层。</p>',
    '</div>',
    '<div class="wa-section" id="wa-section-highlight">',
    `<h3 class="wa-title">${icon('diff')}代码高亮配色</h3>`,
    '<label class="wa-field"><span>配色方案（独立于界面主题）</span><select id="code-palette">', codePaletteOptions, '</select></label>',
    '<div class="wa-palette-preview" id="appearance-palette-preview" aria-label="代码高亮预览"></div>',
    '</div>',
    '<div class="wa-section">',
    `<h3 class="wa-title">${icon('file')}导入 / 导出与恢复默认</h3>`,
    '<label class="wa-field"><span>外观 JSON（只含外观偏好，不含会话、草稿或任务数据）</span><textarea class="wa-json" id="appearance-json" spellcheck="false" aria-label="外观 JSON" placeholder="点「导出 JSON」生成当前外观，或粘贴收到的外观 JSON 后点「应用导入」。"></textarea></label>',
    '<div class="wa-actions">',
    `<button type="button" class="wa-btn" id="btn-export-appearance" data-wa-action="export-appearance">${icon('download')}导出 JSON</button>`,
    `<button type="button" class="wa-btn" id="btn-copy-appearance" data-wa-action="copy-appearance">${icon('copy')}复制</button>`,
    `<button type="button" class="wa-btn" id="btn-download-appearance" data-wa-action="download-appearance">${icon('file')}下载 .json</button>`,
    `<button type="button" class="wa-btn wa-btn-primary" id="btn-import-appearance" data-wa-action="import-appearance">${icon('upload')}应用导入</button>`,
    `<button type="button" class="wa-btn wa-btn-ghost" id="btn-reset-appearance" data-wa-action="reset-appearance">${icon('refresh')}恢复默认外观</button>`,
    '</div>',
    '<p class="wa-msg" id="appearance-msg" role="status"></p>',
    '</div>',
  ].join('');
}

function buildDialogHtml(): string {
  return [
    '<div class="wa-dialog-head">',
    `<span class="wa-dialog-icon" aria-hidden="true">${icon('palette')}</span>`,
    '<h2 id="appearance-dialog-title">外观设置</h2>',
    '<span class="wa-grow"></span>',
    `<button type="button" class="wa-icon-btn" data-appearance-close aria-label="关闭外观设置" title="关闭">${icon('close')}</button>`,
    '</div>',
    '<div class="wa-dialog-body" id="appearance-panel">', buildAppearancePanelHtml(), '</div>',
    '<div class="wa-dialog-foot">',
    '<p class="wa-foot-note">外观偏好独立保存在本机；切换外观不会中断会话、草稿或任务。</p>',
    '<button type="button" class="wa-btn wa-btn-primary" data-appearance-close>完成</button>',
    '</div>',
  ].join('');
}

function setMessage(kind: '' | 'ok' | 'error', text: string): void {
  message = {kind, text};
  if (!dialog) return;
  const node = dialog.querySelector<HTMLElement>('#appearance-msg');
  if (node) {
    node.textContent = text;
    node.dataset.kind = kind;
  }
}

function setSelectValue(id: string, value: string): void {
  const select = dialog?.querySelector<HTMLSelectElement>(`#${id}`);
  if (!select) return;
  if (![...select.options].some(option => option.value === value)) {
    const option = document.createElement('option');
    option.value = value;
    option.textContent = value;
    select.append(option);
  }
  if (select.value !== value) select.value = value;
}

function syncDialog(): void {
  if (!dialog) return;
  const current = activeThemeId();
  const activePreset = matchStylePreset(state);
  for (const preset of STYLE_PRESETS) {
    const card = dialog.querySelector<HTMLButtonElement>(`#preset-card-${preset.id}`);
    if (!card) continue;
    const active = preset.id === activePreset;
    card.classList.toggle('is-active', active);
    card.setAttribute('aria-pressed', String(active));
  }
  for (const key of THEME_ORDER) {
    const card = dialog.querySelector<HTMLButtonElement>(`#theme-card-${key}`);
    if (!card) continue;
    const active = key === current;
    card.classList.toggle('is-active', active);
    card.setAttribute('aria-pressed', String(active));
  }
  const follow = dialog.querySelector<HTMLInputElement>('#follow-system');
  if (follow) {
    follow.checked = state.followSystem;
    follow.closest('.wa-switch')?.classList.toggle('is-on', state.followSystem);
  }
  setSelectValue('system-light', state.systemLight);
  setSelectValue('system-dark', state.systemDark);
  const hint = dialog.querySelector<HTMLElement>('#appearance-theme-hint');
  if (hint) hint.textContent = themeHint(current);
  const theme = THEMES[current];
  const accent = activeAccent(theme);
  for (const dot of dialog.querySelectorAll<HTMLButtonElement>('[data-wa-action="pick-accent"]')) {
    const active = state.accentMode === 'custom' && state.accent === dot.dataset.accent;
    dot.classList.toggle('is-active', active);
    dot.setAttribute('aria-pressed', String(active));
  }
  const accentFollow = dialog.querySelector<HTMLButtonElement>('#accent-follow');
  if (accentFollow) {
    accentFollow.classList.toggle('wa-btn-primary', state.accentMode === 'theme');
    accentFollow.setAttribute('aria-pressed', String(state.accentMode === 'theme'));
  }
  const custom = dialog.querySelector<HTMLInputElement>('#accent-custom');
  if (custom && custom !== document.activeElement) custom.value = HEX_RX.test(accent) ? accent : APPEARANCE_DEFAULTS.accent;
  const hex = dialog.querySelector<HTMLElement>('#accent-hex');
  if (hex) hex.textContent = accent.toUpperCase();
  setSelectValue('ui-font', state.uiFont);
  setSelectValue('ui-font-size', String(state.uiFontSize));
  setSelectValue('code-font', state.codeFont);
  setSelectValue('code-font-size', String(state.codeFontSize));
  setSelectValue('code-palette', state.codePalette);
  for (const id of Object.keys(DENSITIES)) {
    const button = dialog.querySelector<HTMLButtonElement>(`#density-${id}`);
    if (!button) continue;
    button.classList.toggle('is-active', state.density === id);
    button.setAttribute('aria-pressed', String(state.density === id));
  }
  for (const id of Object.keys(RADIUS_MODES)) {
    const button = dialog.querySelector<HTMLButtonElement>(`#radius-${id}`);
    if (!button) continue;
    button.classList.toggle('is-active', state.radius === id);
    button.setAttribute('aria-pressed', String(state.radius === id));
  }
  const preview = dialog.querySelector<HTMLElement>('#appearance-palette-preview');
  if (preview && !preview.childElementCount) preview.innerHTML = palettePreviewRowsHtml();
  const msg = dialog.querySelector<HTMLElement>('#appearance-msg');
  if (msg) {
    msg.textContent = message.text;
    msg.dataset.kind = message.kind;
  }
  const jsonBox = dialog.querySelector<HTMLTextAreaElement>('#appearance-json');
  if (jsonBox && jsonBox !== document.activeElement && jsonBox.value !== appearanceJson) jsonBox.value = appearanceJson;
}

/* ---------- 外观操作 ---------- */
function applyStylePreset(id: StylePresetId): void {
  const preset = PRESET_MAP.get(id);
  if (!preset) return;
  setAppearance({
    followSystem: false,
    theme: preset.theme,
    accentMode: preset.accentMode,
    radius: preset.radius,
    density: preset.density,
    uiFont: preset.uiFont,
    codeFont: preset.codeFont,
    codePalette: preset.codePalette,
  }, `已应用预设主题「${preset.name}」`);
}

function chooseTheme(key: AppearanceTheme): void {
  if (!THEMES[key]) return;
  if (!state.followSystem) {
    setAppearance({theme: key}, `主题已切换为「${THEMES[key].name}」`);
    return;
  }
  const dark = prefersDark();
  const matchesSlot = dark ? THEMES[key].dark : !THEMES[key].dark;
  if (matchesSlot) {
    const patch = dark ? {systemDark: key} : {systemLight: key};
    setAppearance(patch, `系统${dark ? '深色' : '浅色'}主题已设为「${THEMES[key].name}」`);
    return;
  }
  setAppearance({followSystem: false, theme: key}, `主题已切换为「${THEMES[key].name}」`);
}

function exportJsonText(): string {
  appearanceJson = JSON.stringify(exportAppearance(), null, 2);
  return appearanceJson;
}

function copyAppearanceJson(): void {
  const text = exportJsonText();
  const field = dialog?.querySelector<HTMLTextAreaElement>('#appearance-json');
  if (field) field.value = text;
  const fallback = () => {
    setMessage('ok', '浏览器不允许直接写剪贴板，已选中文本框，可按 Ctrl+C 复制。');
    const box = dialog?.querySelector<HTMLTextAreaElement>('#appearance-json');
    if (box) {
      box.value = text;
      box.focus();
      box.select();
    }
  };
  try {
    if (navigator.clipboard?.writeText) {
      navigator.clipboard.writeText(text).then(() => setMessage('ok', '外观 JSON 已复制到剪贴板。'), fallback);
    } else {
      fallback();
    }
  } catch {
    fallback();
  }
}

function downloadAppearanceJson(): void {
  const text = exportJsonText();
  const box = dialog?.querySelector<HTMLTextAreaElement>('#appearance-json');
  if (box) box.value = text;
  try {
    const url = URL.createObjectURL(new Blob([text], {type: 'application/json'}));
    const link = document.createElement('a');
    link.href = url;
    link.download = 'apix-workspace-appearance.json';
    document.body.append(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    setMessage('ok', '已导出 apix-workspace-appearance.json（仅外观偏好）。');
  } catch {
    setMessage('error', '当前环境不支持文件下载，请改用「复制」或手动复制文本框内容。');
  }
}

function importAppearanceJson(): void {
  const box = dialog?.querySelector<HTMLTextAreaElement>('#appearance-json');
  const text = (box?.value ?? appearanceJson).trim();
  if (!text) {
    setMessage('error', '文本框为空：先粘贴外观 JSON，或点「导出 JSON」。');
    box?.focus();
    return;
  }
  if (text.length > MAX_IMPORT_LENGTH) {
    setMessage('error', `内容过长（超过 ${MAX_IMPORT_LENGTH} 字符），已拒绝导入。`);
    return;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    setMessage('error', 'JSON 解析失败，请检查括号与引号是否完整。');
    return;
  }
  const checked = validateAppearance(parsed);
  if (!checked.ok) {
    setMessage('error', checked.msg);
    return;
  }
  appearanceJson = text;
  state = {...state, ...checked.value};
  applyAppearance();
  const saved = saveAppearance();
  syncDialog();
  if (saved) setMessage('ok', '外观已按导入内容应用，并保存到本机。');
  toast('已应用导入的外观');
}

function resetAppearance(): void {
  state = {...APPEARANCE_DEFAULTS};
  appearanceJson = '';
  const box = dialog?.querySelector<HTMLTextAreaElement>('#appearance-json');
  if (box) box.value = '';
  applyAppearance();
  const saved = saveAppearance();
  syncDialog();
  if (saved) setMessage('ok', `已恢复默认外观：${THEMES[state.theme].name} + 蓝紫强调色。`);
  toast('已恢复默认外观（会话与草稿未受影响）');
}

/* ---------- 弹层生命周期 ---------- */
function ensureDialog(): HTMLDialogElement {
  if (dialog) return dialog;
  const element = document.createElement('dialog');
  element.className = 'workspace-appearance-dialog';
  element.id = 'workspace-appearance-dialog';
  element.setAttribute('aria-labelledby', 'appearance-dialog-title');
  element.innerHTML = buildDialogHtml();
  document.body.append(element);
  dialog = element;
  element.addEventListener('click', onDialogClick);
  element.addEventListener('change', onDialogChange);
  element.addEventListener('input', onDialogInput);
  return element;
}

function openAppearance(): void {
  if (typeof document === 'undefined') return;
  const element = ensureDialog();
  syncDialog();
  if (element.open) return;
  if (typeof element.showModal === 'function') element.showModal();
  else element.setAttribute('open', '');
}

function closeAppearance(): void {
  if (!dialog || !dialog.open) return;
  if (typeof dialog.close === 'function') dialog.close();
  else dialog.removeAttribute('open');
}

function onDialogClick(event: MouseEvent): void {
  const target = event.target;
  if (!(target instanceof Element)) return;
  if (target === dialog) {
    closeAppearance();
    return;
  }
  if (target.closest('[data-appearance-close]')) {
    closeAppearance();
    return;
  }
  const actionEl = target.closest<HTMLElement>('[data-wa-action]');
  if (!actionEl || !dialog) return;
  if (['SELECT', 'OPTION', 'INPUT', 'TEXTAREA'].includes(actionEl.tagName)) return;
  switch (actionEl.dataset.waAction) {
    case 'apply-preset': {
      const id = actionEl.dataset.preset;
      if (id && PRESET_MAP.has(id)) applyStylePreset(id as StylePresetId);
      break;
    }
    case 'pick-theme': {
      const key = themeIn(actionEl.dataset.theme);
      if (key) chooseTheme(key);
      break;
    }
    case 'pick-accent': {
      const value = APPEARANCE_FIELDS.accent(actionEl.dataset.accent);
      if (value) setAppearance({accentMode: 'custom', accent: value}, '强调色已更新');
      break;
    }
    case 'accent-follow':
      setAppearance({accentMode: 'theme'}, '强调色已跟随主题');
      break;
    case 'pick-density': {
      const value = keyIn(DENSITIES, actionEl.dataset.value);
      if (value) setAppearance({density: value}, `密度已切换为「${DENSITIES[value]}」`);
      break;
    }
    case 'pick-radius': {
      const value = keyIn(RADIUS_MODES, actionEl.dataset.value);
      if (value) setAppearance({radius: value}, `圆角已切换为「${RADIUS_MODES[value].name}」`);
      break;
    }
    case 'export-appearance': {
      const text = exportJsonText();
      const box = dialog.querySelector<HTMLTextAreaElement>('#appearance-json');
      if (box) {
        box.value = text;
        box.focus();
        box.select();
      }
      setMessage('ok', '已生成当前外观 JSON，可直接复制或下载；里面只有外观偏好。');
      break;
    }
    case 'copy-appearance':
      copyAppearanceJson();
      break;
    case 'download-appearance':
      downloadAppearanceJson();
      break;
    case 'import-appearance':
      importAppearanceJson();
      break;
    case 'reset-appearance':
      resetAppearance();
      break;
    default:
      break;
  }
}

function onDialogChange(event: Event): void {
  const target = event.target;
  if (!(target instanceof HTMLInputElement || target instanceof HTMLSelectElement)) return;
  switch (target.id) {
    case 'follow-system': {
      if (!(target instanceof HTMLInputElement)) return;
      const patch = {followSystem: target.checked};
      const next = {...state, ...patch};
      setAppearance(patch, target.checked
        ? `已跟随系统深浅色：当前使用「${THEMES[activeThemeId(next)].name}」`
        : `已改为手动选择主题：${THEMES[next.theme].name}`);
      break;
    }
    case 'system-light': {
      const value = APPEARANCE_FIELDS.systemLight(target.value);
      if (value) setAppearance({systemLight: value}, `系统浅色主题已设为「${THEMES[value].name}」`);
      break;
    }
    case 'system-dark': {
      const value = APPEARANCE_FIELDS.systemDark(target.value);
      if (value) setAppearance({systemDark: value}, `系统深色主题已设为「${THEMES[value].name}」`);
      break;
    }
    case 'ui-font': {
      const value = APPEARANCE_FIELDS.uiFont(target.value);
      if (value) setAppearance({uiFont: value}, `界面字体已切换为「${UI_FONTS[value].name}」`);
      break;
    }
    case 'ui-font-size': {
      const value = APPEARANCE_FIELDS.uiFontSize(target.value);
      if (value !== null) setAppearance({uiFontSize: value}, `界面字号已设为 ${value}px`);
      break;
    }
    case 'code-font': {
      const value = APPEARANCE_FIELDS.codeFont(target.value);
      if (value) setAppearance({codeFont: value}, `代码字体已切换为「${CODE_FONTS[value].name}」`);
      break;
    }
    case 'code-font-size': {
      const value = APPEARANCE_FIELDS.codeFontSize(target.value);
      if (value !== null) setAppearance({codeFontSize: value}, `代码字号已设为 ${value}px`);
      break;
    }
    case 'code-palette': {
      const value = APPEARANCE_FIELDS.codePalette(target.value);
      if (value) setAppearance({codePalette: value}, `代码高亮已切换为「${CODE_PALETTES[value].name}」`);
      break;
    }
    case 'accent-custom': {
      const value = APPEARANCE_FIELDS.accent(target.value);
      if (value) setAppearance({accentMode: 'custom', accent: value}, '强调色已更新');
      break;
    }
    default:
      break;
  }
}

function onDialogInput(event: Event): void {
  const target = event.target;
  if (!(target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement)) return;
  if (target.id === 'appearance-json') {
    appearanceJson = target.value;
    return;
  }
  if (target.id === 'accent-custom') {
    /* 拖色盘时只更新变量，不整块重画，避免打断连续调色 */
    const value = APPEARANCE_FIELDS.accent(target.value);
    if (!value) return;
    state = {...state, accentMode: 'custom', accent: value};
    applyAppearance();
    saveAppearance();
    syncDialog();
  }
}

/* ---------- 初始化（幂等） ---------- */
export function mountAppearance(): AppearanceController {
  if (controller) return controller;
  if (typeof document === 'undefined') {
    controller = {open() {}, close() {}, getState: () => ({...state}), setState(patch) { state = {...state, ...patch}; }};
    return controller;
  }
  state = {...APPEARANCE_DEFAULTS, ...(readStoredAppearance() ?? {})};
  bindCodePreview();
  applyAppearance();
  saveAppearance();
  syncDialog();

  document.addEventListener('click', event => {
    const target = event.target;
    if (!(target instanceof Element)) return;
    const jump = target.closest<HTMLAnchorElement>('[data-wa-jump]');
    if (jump && dialog) {
      event.preventDefault();
      const sectionId = jump.dataset.waJump === 'theme' ? 'wa-section-colors' : `wa-section-${jump.dataset.waJump}`;
      dialog.querySelector<HTMLElement>(`#${sectionId}`)?.scrollIntoView({block: 'start'});
      return;
    }
    const trigger = target.closest<HTMLElement>('[data-open-appearance]');
    if (!trigger || trigger.hasAttribute('disabled') || trigger.getAttribute('aria-disabled') === 'true') return;
    event.preventDefault();
    openAppearance();
  });

  /* 旧设置页主题下拉仍可用：切换后映射到外观系统，旧 toast 与测试保持原样 */
  document.addEventListener('change', event => {
    const target = event.target;
    if (!(target instanceof HTMLSelectElement) || target.id !== 'settings-theme') return;
    const mode = target.value;
    if (mode === 'light' || mode === 'dark' || mode === 'system') adoptExternalTheme(mode, true);
  });

  window.addEventListener('storage', event => {
    if (event.key !== APPEARANCE_STORAGE_KEY) return;
    state = {...APPEARANCE_DEFAULTS, ...(readStoredAppearance() ?? {})};
    applyAppearance();
    syncDialog();
  });

  try {
    const query = matchMedia('(prefers-color-scheme: dark)');
    const onSchemeChange = () => {
      if (!state.followSystem) return;
      applyAppearance();
      saveAppearance();
      syncDialog();
      toast(`已跟随系统切换到「${THEMES[activeThemeId()].name}」`);
    };
    if (typeof query.addEventListener === 'function') query.addEventListener('change', onSchemeChange);
    else if (typeof query.addListener === 'function') query.addListener(onSchemeChange);
  } catch {
    /* 无媒体查询支持时忽略 */
  }

  /* 兼容直接写 documentElement.dataset.theme 的旧主题逻辑（设置页、旧验收脚本） */
  const observer = new MutationObserver(() => {
    const attr = document.documentElement.dataset.theme;
    // 旧设置页初始化会重新读 apix.theme 并重置下拉框。用户主动切换由 change 处理。
    const select = document.querySelector<HTMLSelectElement>('#settings-theme');
    const mode = state.followSystem ? 'system' : expectedThemeAttr;
    if (select?.dataset.themeBound && select.value !== mode) {
      applyAppearance();
      return;
    }
    if (attr === expectedThemeAttr) return;
    if (attr === 'light' || attr === 'dark') adoptExternalTheme(attr);
    else if (attr === undefined) adoptExternalTheme('system');
  });
  observer.observe(document.documentElement, {attributes: true, attributeFilter: ['data-theme']});

  window.addEventListener('apix:open-appearance', () => openAppearance());

  controller = {
    open: openAppearance,
    close: closeAppearance,
    getState: () => ({...state}),
    setState: patch => {
      const checked = validateAppearance(patch);
      if (checked.ok) setAppearance(checked.value);
    },
  };
  return controller;
}
