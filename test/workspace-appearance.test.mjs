import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {
  APPEARANCE_DEFAULTS,
  STYLE_PRESETS,
  THEMES,
  THEME_ORDER,
  computeAppearance,
  matchStylePreset,
  validateAppearance,
} from '../dist/web/workspace-appearance.js';

function contrastRatio(hexA, hexB) {
  const lum = hex => {
    const channels = [hex.slice(1, 3), hex.slice(3, 5), hex.slice(5, 7)]
      .map(part => parseInt(part, 16) / 255)
      .map(v => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
    return 0.2126 * channels[0] + 0.7152 * channels[1] + 0.0722 * channels[2];
  };
  const la = lum(hexA);
  const lb = lum(hexB);
  return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
}

test('preset themes are registered in THEMES and THEME_ORDER with valid fields', () => {
  assert.equal(THEME_ORDER.length, 13);
  assert.equal(Object.keys(THEMES).length, 13);
  assert.equal(STYLE_PRESETS.length, 5);
  assert.deepEqual(
    STYLE_PRESETS.map(preset => preset.id),
    ['monochrome', 'swiss', 'native', 'monodeck', 'obsidian'],
  );

  for (const preset of STYLE_PRESETS) {
    assert.ok(Object.hasOwn(THEMES, preset.theme), `missing theme ${preset.theme}`);
    const checked = validateAppearance({
      version: 1,
      followSystem: false,
      theme: preset.theme,
      accentMode: preset.accentMode,
      radius: preset.radius,
      density: preset.density,
      uiFont: preset.uiFont,
      codeFont: preset.codeFont,
      codePalette: preset.codePalette,
    });
    assert.equal(checked.ok, true, `preset ${preset.id} failed validation`);
  }
});

test('validateAppearance enforces polarity for new light and dark themes', () => {
  assert.equal(validateAppearance({theme: 'monochrome', systemDark: 'monodeck', systemLight: 'swiss'}).ok, true);
  assert.equal(validateAppearance({theme: 'obsidian', systemDark: 'obsidian', systemLight: 'native'}).ok, true);
  assert.equal(validateAppearance({systemLight: 'monochrome'}).ok, false);
  assert.equal(validateAppearance({systemDark: 'swiss'}).ok, false);
  assert.equal(validateAppearance({systemDark: 'native'}).ok, false);
  assert.equal(validateAppearance({theme: 'unknown-theme'}).ok, false);
});

test('matchStylePreset identifies unmodified presets and clears on custom overrides', () => {
  assert.equal(matchStylePreset(APPEARANCE_DEFAULTS), null);
  for (const preset of STYLE_PRESETS) {
    const state = {
      ...APPEARANCE_DEFAULTS,
      followSystem: false,
      theme: preset.theme,
      accentMode: preset.accentMode,
      radius: preset.radius,
      density: preset.density,
      uiFont: preset.uiFont,
      codeFont: preset.codeFont,
      codePalette: preset.codePalette,
    };
    assert.equal(matchStylePreset(state), preset.id);
    assert.equal(matchStylePreset({...state, followSystem: true}), null);
    assert.equal(matchStylePreset({...state, accentMode: 'custom'}), null);
    assert.equal(matchStylePreset({...state, radius: preset.radius === 'sharp' ? 'large' : 'sharp'}), null);
  }
});

test('all 13 themes and 5 presets satisfy WCAG AA text and border contrast bounds', () => {
  const checks = [
    ...THEME_ORDER.map(theme => ({label: `theme:${theme}`, state: {...APPEARANCE_DEFAULTS, theme, accentMode: 'theme'}})),
    ...STYLE_PRESETS.map(preset => ({
      label: `preset:${preset.id}`,
      state: {
        ...APPEARANCE_DEFAULTS,
        followSystem: false,
        theme: preset.theme,
        accentMode: preset.accentMode,
        radius: preset.radius,
        density: preset.density,
        uiFont: preset.uiFont,
        codeFont: preset.codeFont,
        codePalette: preset.codePalette,
      },
    })),
  ];

  for (const {label, state} of checks) {
    const {vars} = computeAppearance(state);
    assert.ok(contrastRatio(vars['--text-primary'], vars['--panel']) >= 4.5, `${label} primary text`);
    assert.ok(contrastRatio(vars['--text-secondary'], vars['--panel']) >= 4.5, `${label} secondary text`);
    assert.ok(contrastRatio(vars['--text-muted'], vars['--panel']) >= 4.5, `${label} muted text`);
    assert.ok(contrastRatio(vars['--accent-ink'], vars['--panel']) >= 4.5, `${label} accent ink on panel`);
    assert.ok(contrastRatio(vars['--accent-ink'], vars['--accent-soft']) >= 4.5, `${label} accent ink on soft`);
    assert.ok(contrastRatio(vars['--accent-on'], vars['--accent']) >= 4.5, `${label} on-accent button text`);
    assert.ok(contrastRatio(vars['--accent-on'], vars['--accent-hover']) >= 4.5, `${label} on-accent hover`);
    assert.ok(contrastRatio(vars['--border-control'], vars['--panel']) >= 3.0, `${label} border-control`);
    assert.ok(contrastRatio(vars['--add-ink'], vars['--add-bg']) >= 4.5, `${label} diff add contrast`);
    assert.ok(contrastRatio(vars['--del-ink'], vars['--del-bg']) >= 4.5, `${label} diff del contrast`);
  }
});

test('workspace-appearance.css contains zero hardcoded hex colors', () => {
  const css = readFileSync(new URL('../web/styles/workspace-appearance.css', import.meta.url), 'utf8');
  assert.equal(/#[0-9a-fA-F]{3,8}\b/.test(css), false, 'workspace-appearance.css must not hardcode hex colors');
});
