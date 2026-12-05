import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const CLIENT = readFileSync(join(ROOT, 'deepseek-design-plugin', 'client.js'), 'utf8');
const ICON = readFileSync(join(ROOT, 'deepseek-design-plugin', 'icon.png'));

test('sidebar panel glyph uses the bundled DeepSeekDesign icon', () => {
  const match = CLIENT.match(/const APP_ICON_DATA_URL = 'data:image\/png;base64,([A-Za-z0-9+/=]+)';/);
  assert.ok(match, 'sidebar icon data URL is missing');
  const bytes = Buffer.from(match[1], 'base64');
  const digest = createHash('sha256').update(bytes).digest('hex');
  assert.equal(digest, createHash('sha256').update(ICON).digest('hex'), 'sidebar icon must be byte-identical to icon.png');

  const glyph = CLIENT.match(/function PanelGlyph[\s\S]*?\n    \}/);
  assert.ok(glyph, 'PanelGlyph is missing');
  assert.match(glyph[0], /h\('img',/);
  assert.match(glyph[0], /src: APP_ICON_DATA_URL/);
  assert.match(glyph[0], /alt: ''/);
  assert.doesNotMatch(glyph[0], /h\('rect'/);
});

test('workbench embeds the native conversation in its right column and opens from a full-main overlay', () => {
  assert.doesNotMatch(CLIENT, /h\(ChatPanel, \{/, 'the workbench must not render its own chat');
  assert.doesNotMatch(CLIENT, /sidebarRightTabs|sidebarRight\.openTab/, 'the rightbar chat experiment must not return');
  assert.match(CLIENT, /name: 'shell\.overlay'/);
  assert.match(CLIENT, /\[DESIGN_CHAT_SLOT\]: \{ kind: 'single', scope: 'session' \}/);
  assert.match(CLIENT, /renderFactorySlot\('conversation\.content'/);
  assert.match(CLIENT, /function WorkbenchOverlay/);
  assert.match(CLIENT, /createPortal\(frame, document\.body\)/);
  assert.match(CLIENT, /function DesignConversationPanel/);
  assert.match(CLIENT, /function WorkbenchLauncher/);
  assert.match(CLIENT, /cx\('dsd-chatpanel', 'dsd-panel'/);
  assert.match(CLIENT, /onCloseWorkbench/);
  assert.match(CLIENT, /layout\.selectPanel\(null\)/);
  assert.match(CLIENT, /name: 'tool\.call\.toolview'/);
  assert.match(CLIENT, /key: EXPORT_VIDEO_TOOL/);
  assert.match(CLIENT, /function ExportVideoToolRow/);
  assert.match(CLIENT, /new Worker\(EXPORT_WORKER_PATH\)/);
  assert.match(CLIENT, /\/deepseek-design\/export-worker\.js/);
  assert.match(CLIENT, /tool\.ready/);
  assert.match(CLIENT, /tool\.openWorkbench/);
  assert.match(CLIENT, /const exportJobs = new Map\(\)/);
  assert.match(CLIENT, /setExportJob\(jobKey/);
});

test('asset library uses the approved title, default dropdown, and no empty module', () => {
  assert.match(CLIENT, /'assets\.title': '素材库'/);
  assert.match(CLIENT, /'assets\.filter\.all': '全部文件'/);
  assert.match(CLIENT, /className: 'dsd-filterbtn'/);
  assert.match(CLIENT, /const \[filter, setFilter\] = useState\('all'\)/);
  assert.doesNotMatch(CLIENT, /dsd-empty-assets/);
  assert.doesNotMatch(CLIENT, /dsd-categories/);
  assert.doesNotMatch(CLIENT, /assets\.empty/);
});

// ---- V1.1 theme: two palettes driven by the Harness appearance -------------

function cssSource() {
  const start = CLIENT.indexOf('const CSS_BASE = `');
  const end = CLIENT.indexOf('const CSS = [CSS_BASE');
  assert.ok(start >= 0 && end > start, 'the workbench style strings are missing');
  return CLIENT.slice(start, end)
    .replace(/^ *const CSS_[A-Z]+ = `$/gm, '')
    .replace(/^ *`;$/gm, '');
}

function paletteBlock(css, selector) {
  const start = css.indexOf(selector);
  assert.ok(start >= 0, `palette block is missing: ${selector}`);
  const bodyStart = css.indexOf('{', start) + 1;
  const bodyEnd = css.indexOf('\n      }', bodyStart);
  assert.ok(bodyEnd > bodyStart, `palette block is unterminated: ${selector}`);
  const body = css.slice(bodyStart, bodyEnd);
  const vars = {};
  for (const match of body.matchAll(/(--dsd-[\w-]+)\s*:\s*([^;]+);/g)) vars[match[1]] = match[2].trim();
  return { body, vars };
}

function stripPalettes(css) {
  const lightStart = css.indexOf('.dsd-root {');
  assert.ok(lightStart >= 0, 'the light palette block is missing');
  const lightEnd = css.indexOf('\n      }', lightStart) + '\n      }'.length;
  const darkStart = css.indexOf('body[data-ds-dark-theme] .dsd-root {', lightEnd);
  assert.ok(darkStart > lightEnd, 'the dark palette block is missing');
  const darkEnd = css.indexOf('\n      }', darkStart) + '\n      }'.length;
  return css.slice(0, lightStart) + css.slice(lightEnd, darkStart) + css.slice(darkEnd);
}

function parseCssColor(value) {
  const text = String(value).trim();
  const hex = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(text);
  if (hex !== null) {
    const digits = hex[1].length === 3 ? [...hex[1]].map((digit) => digit + digit).join('') : hex[1];
    return {
      r: parseInt(digits.slice(0, 2), 16),
      g: parseInt(digits.slice(2, 4), 16),
      b: parseInt(digits.slice(4, 6), 16),
      a: 1,
    };
  }
  const rgba = /^rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)\s*(?:,\s*([\d.]+)\s*)?\)$/i.exec(text);
  if (rgba !== null) {
    return {
      r: Number(rgba[1]),
      g: Number(rgba[2]),
      b: Number(rgba[3]),
      a: rgba[4] === undefined ? 1 : Number(rgba[4]),
    };
  }
  return null;
}

function rgbTriplet(value) {
  const match = /^\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)\s*$/.exec(String(value));
  assert.ok(match !== null, `not an rgb triplet: ${value}`);
  return { r: Number(match[1]), g: Number(match[2]), b: Number(match[3]), a: 1 };
}

function relativeLuminance(color) {
  const channel = (value) => {
    const c = value / 255;
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * channel(color.r) + 0.7152 * channel(color.g) + 0.0722 * channel(color.b);
}

function contrastRatio(a, b) {
  const first = relativeLuminance(a);
  const second = relativeLuminance(b);
  const high = Math.max(first, second);
  const low = Math.min(first, second);
  return (high + 0.05) / (low + 0.05);
}

function composite(fg, bg) {
  const alpha = fg.a ?? 1;
  return {
    r: Math.round(fg.r * alpha + bg.r * (1 - alpha)),
    g: Math.round(fg.g * alpha + bg.g * (1 - alpha)),
    b: Math.round(fg.b * alpha + bg.b * (1 - alpha)),
    a: 1,
  };
}

function alphaTokenOver(vars, token, baseToken) {
  const fg = parseCssColor(vars[token]);
  const bg = parseCssColor(vars[baseToken]);
  assert.ok(fg !== null && bg !== null, `cannot composite ${token} over ${baseToken}`);
  return composite(fg, bg);
}

const ORIGINAL_THEME_TOKENS = [
  ['--dsd-bg', '#fbfbfc', '#151517'],
  ['--dsd-bg-deep', '#f2f3f5', '#0f1115'],
  ['--dsd-panel', '#ffffff', '#1b1b1c'],
  ['--dsd-panel-2', '#f5f6f8', '#232324'],
  ['--dsd-raised', '#eceef1', '#2c2c2e'],
  ['--dsd-glass', 'rgba(255, 255, 255, 0.96)', 'rgba(35, 35, 36, 0.96)'],
  ['--dsd-line', 'rgba(0, 0, 0, 0.06)', 'rgba(255, 255, 255, 0.059)'],
  ['--dsd-line-strong', 'rgba(0, 0, 0, 0.15)', 'rgba(255, 255, 255, 0.16)'],
  ['--dsd-text', '#17191c', '#f9fafb'],
  ['--dsd-text-2', '#4b5057', '#cfd3d6'],
  ['--dsd-text-3', '#666c74', '#adb2b8'],
  ['--dsd-blue', '#3f6fe4', '#5686fe'],
  ['--dsd-blue-light', '#2f5fd8', '#7aaaff'],
  ['--dsd-blue-soft', 'color-mix(in srgb, var(--dsd-blue) 16%, transparent)', 'color-mix(in srgb, var(--dsd-blue) 16%, transparent)'],
  ['--dsd-green', '#13804a', '#22c55e'],
  ['--dsd-red', '#c8393f', '#f25a5a'],
  ['--dsd-warn', '#a05f07', '#f59e0b'],
  ['--dsd-radius-xl', '14px', '14px'],
  ['--dsd-radius-lg', '12px', '12px'],
  ['--dsd-radius-md', '10px', '10px'],
  ['--dsd-radius-sm', '8px', '8px'],
  ['--dsd-topbar-h', '56px', '56px'],
  ['--dsd-assets-w', 'clamp(220px, 17%, 280px)', 'clamp(220px, 17%, 280px)'],
  ['--dsd-chat-w', 'clamp(340px, 31%, 440px)', 'clamp(340px, 31%, 440px)'],
  ['--dsd-timeline-h', '292px', '292px'],
  ['--dsd-previewbar-h', '42px', '42px'],
  ['--dsd-previewbar-bg', '#f5f6f8', '#232324'],
];

// Semantic chrome tokens introduced by the light/dark split; both palettes must define each one.
const SEMANTIC_THEME_TOKENS = [
  '--dsd-ink-rgb',
  '--dsd-divider',
  '--dsd-blue-rgb',
  '--dsd-blue-light-rgb',
  '--dsd-green-rgb',
  '--dsd-red-rgb',
  '--dsd-warn-soft-rgb',
  '--dsd-scroll-thumb',
  '--dsd-scroll-thumb-hover',
  '--dsd-selection-ink',
  '--dsd-hover-ink',
  '--dsd-shadow-1',
  '--dsd-shadow-2',
  '--dsd-shadow-3',
  '--dsd-media-shadow',
  '--dsd-clip-label-shadow',
  '--dsd-primary-ink',
  '--dsd-primary-ink-soft',
  '--dsd-primary-ink-hover',
  '--dsd-primary-fill-a',
  '--dsd-primary-fill-b',
  '--dsd-primary-glow',
  '--dsd-danger-ink',
  '--dsd-danger-ink-soft',
  '--dsd-danger-icon',
  '--dsd-danger-icon-hover',
  '--dsd-success-ink',
  '--dsd-warn-ink',
  '--dsd-muted-ink',
  '--dsd-muted-ink-2',
  '--dsd-lane-icon',
  '--dsd-audio-ink',
  '--dsd-blue-ink-soft',
  '--dsd-blue-ink',
  '--dsd-blue-soft-ink',
  '--dsd-blue-soft-ink-hover',
  '--dsd-badge-ink',
  '--dsd-importbusy-ink',
  '--dsd-importbusy-bg',
  '--dsd-dropmask-ink',
  '--dsd-dropmask-bg',
  '--dsd-chat-dropmask-bg',
  '--dsd-missing-ink',
  '--dsd-thumb-bg',
  '--dsd-media-ink',
  '--dsd-media-ink-muted',
  '--dsd-media-ink-soft',
  '--dsd-media-badge-ink',
  '--dsd-media-badge-bg',
  '--dsd-media-chip-bg',
  '--dsd-media-control-bg',
  '--dsd-media-caption-bg',
  '--dsd-media-danger-bg',
  '--dsd-clip-bg',
  '--dsd-clip-video-bg',
  '--dsd-clip-thumb-bg',
  '--dsd-clip-ink',
  '--dsd-clip-duration-ink',
  '--dsd-clip-label-fade',
  '--dsd-clip-video-fade',
  '--dsd-clip-audio-bg',
  '--dsd-clip-linked-bg',
  '--dsd-clip-music-bg',
  '--dsd-clip-wave-audio',
  '--dsd-clip-wave-audio-linked',
  '--dsd-clip-wave-music',
  '--dsd-clip-selected-line',
  '--dsd-trim-handle',
  '--dsd-trim-handle-hover',
  '--dsd-trim-handle-ring',
  '--dsd-playhead',
  '--dsd-playhead-glow',
  '--dsd-playhead-ring',
  '--dsd-transport-bg',
  '--dsd-popover-bg',
  '--dsd-toast-bg',
  '--dsd-toast-ink',
  '--dsd-drawer-scrim',
  '--dsd-progress-a',
  '--dsd-progress-b',
  '--dsd-progress-glow',
  '--dsd-range-track',
  '--dsd-range-thumb-bg',
  '--dsd-range-thumb-line',
  '--dsd-toggle-track',
  '--dsd-toggle-knob',
  '--dsd-toggle-knob-on',
  '--dsd-wave-audio',
];

test('workbench follows the Harness appearance with light and dark palettes', () => {
  const css = cssSource();
  const light = paletteBlock(css, '.dsd-root {');
  const dark = paletteBlock(css, 'body[data-ds-dark-theme] .dsd-root {');
  assert.match(css, /body\[data-ds-dark-theme\] \.dsd-root \{/, 'the dark palette must be driven by the Host body attribute');
  assert.match(light.body, /color-scheme:\s*light;/, 'the default palette must advertise the light color-scheme');
  assert.match(dark.body, /color-scheme:\s*dark;/, 'the dark override must advertise the dark color-scheme');
  // The dark scheme may only come from the body attribute override: the bare .dsd-root block must stay light.
  assert.doesNotMatch(light.body, /color-scheme:\s*dark/, 'the bare .dsd-root block must not request the dark color-scheme');
  assert.doesNotMatch(dark.body, /color-scheme:\s*light/, 'the dark palette must not request the light color-scheme');
  assert.doesNotMatch(stripPalettes(css), /color-scheme:/, 'color-scheme must be declared only inside the two palette blocks');
  // CSS-only: the Harness Appearance setting (light/dark/system) is the single preference owner.
  assert.doesNotMatch(CLIENT, /prefers-color-scheme/);
  assert.doesNotMatch(CLIENT, /matchMedia/);
  assert.doesNotMatch(CLIENT, /data-dsd-theme/);
  assert.doesNotMatch(CLIENT, /var\(--dsw-[^)]+\)/);
  // Every one of the 27 original tokens exists in both palettes, with the exact V1.0.0 dark look preserved.
  for (const [name, lightValue, darkValue] of ORIGINAL_THEME_TOKENS) {
    assert.equal(light.vars[name], lightValue, `${name} light value`);
    assert.equal(dark.vars[name], darkValue, `${name} dark value`);
  }
  // Every semantic chrome token is defined in both palettes: no token can fall back to the light value in dark mode.
  assert.deepEqual(Object.keys(light.vars).sort(), Object.keys(dark.vars).sort(), 'both palettes must define the same token set');
  for (const name of SEMANTIC_THEME_TOKENS) {
    assert.ok(name in light.vars, `${name} missing from the light palette`);
    assert.ok(name in dark.vars, `${name} missing from the dark palette`);
  }
  const expectedTokens = ORIGINAL_THEME_TOKENS.length + SEMANTIC_THEME_TOKENS.length;
  assert.equal(Object.keys(light.vars).length, expectedTokens, 'palette token set drifted from the documented tables');
});

test('workbench chrome colours come from the two palettes, never from literals', () => {
  const css = cssSource();
  const chrome = stripPalettes(css);
  assert.ok(chrome.length > 2000, 'CSS extraction failed');
  assert.doesNotMatch(chrome, /#[0-9a-fA-F]{3,8}\b/, 'hardcoded hex colour outside the two palette blocks');
  assert.doesNotMatch(chrome, /\brgba?\(\s*\d/, 'hardcoded rgb()/rgba() colour outside the two palette blocks');
  // Canvas scene painting is generated artwork and must stay theme-independent.
  assert.match(CLIENT, /gradient\.addColorStop\(0, '#07090d'\)/, 'canvas content colours must not be themed');
  assert.match(CLIENT, /'#05070a'/, 'canvas content colours must not be themed');
  // Inline React styles must use tokens or currentColor too. BUG-12 (the timeline toolbar divider was an
  // rgba(255,255,255,.08) inline style, invisible in light mode) is the regression this check locks.
  assert.match(CLIENT, /background: 'var\(--dsd-divider\)'/, 'the timeline toolbar divider must use the divider token');
  assert.doesNotMatch(CLIENT,
    /(?:background|backgroundColor|border|borderColor|color|boxShadow|outline|fill|stroke)\s*:\s*'[^']*(?:rgba?\(\s*\d|#[0-9a-fA-F]{3,8})/,
    'inline style carries a literal chrome colour');
  assert.doesNotMatch(CLIENT, /style: \{[^\n]*rgba\(255,\s*255,\s*255/, 'inline style keeps a literal white overlay');
  // The Host-conversation tool rows render outside .dsd-root, so they follow currentColor instead of --dsd-* tokens.
  assert.doesNotMatch(CLIENT, /rgba\(127,\s*127,\s*127/, 'neutral tool-row borders must not stay literal');
  assert.match(CLIENT, /color-mix\(in srgb, currentColor 28%, transparent\)/, 'tool-row chrome must follow the surround theme');
  assert.match(CLIENT, /color-mix\(in srgb, currentColor 8%, transparent\)/, 'tool-row background must follow the surround theme');
});

test('both workbench palettes meet WCAG AA contrast for text and UI chrome', () => {
  const css = cssSource();
  const palettes = {
    light: paletteBlock(css, '.dsd-root {').vars,
    dark: paletteBlock(css, 'body[data-ds-dark-theme] .dsd-root {').vars,
  };
  const textPairs = [
    ['--dsd-text', '--dsd-bg'],
    ['--dsd-text', '--dsd-bg-deep'],
    ['--dsd-text', '--dsd-panel'],
    ['--dsd-text', '--dsd-panel-2'],
    ['--dsd-text', '--dsd-raised'],
    ['--dsd-text', '--dsd-previewbar-bg'],
    ['--dsd-text-2', '--dsd-bg'],
    ['--dsd-text-2', '--dsd-panel'],
    ['--dsd-text-2', '--dsd-panel-2'],
    ['--dsd-text-3', '--dsd-bg'],
    ['--dsd-text-3', '--dsd-bg-deep'],
    ['--dsd-text-3', '--dsd-panel'],
    ['--dsd-text-3', '--dsd-panel-2'],
    ['--dsd-blue-light', '--dsd-bg'],
    ['--dsd-blue-light', '--dsd-panel'],
    ['--dsd-blue-light', '--dsd-panel-2'],
    ['--dsd-green', '--dsd-bg'],
    ['--dsd-green', '--dsd-panel'],
    ['--dsd-green', '--dsd-panel-2'],
    ['--dsd-red', '--dsd-bg'],
    ['--dsd-red', '--dsd-panel'],
    ['--dsd-red', '--dsd-panel-2'],
    ['--dsd-warn', '--dsd-bg'],
    ['--dsd-warn', '--dsd-panel'],
    ['--dsd-warn', '--dsd-panel-2'],
    ['--dsd-primary-ink-soft', '--dsd-panel-2'],
    ['--dsd-primary-ink-hover', '--dsd-panel-2'],
    ['--dsd-danger-ink', '--dsd-panel-2'],
    ['--dsd-danger-ink-soft', '--dsd-panel-2'],
    ['--dsd-success-ink', '--dsd-panel-2'],
    ['--dsd-warn-ink', '--dsd-panel-2'],
    ['--dsd-muted-ink', '--dsd-panel'],
    ['--dsd-muted-ink-2', '--dsd-panel-2'],
    ['--dsd-blue-ink-soft', '--dsd-panel-2'],
    ['--dsd-blue-ink', '--dsd-panel-2'],
    ['--dsd-blue-soft-ink', '--dsd-panel-2'],
    ['--dsd-badge-ink', '--dsd-panel-2'],
    ['--dsd-audio-ink', '--dsd-panel-2'],
    ['--dsd-clip-ink', '--dsd-clip-bg'],
  ];
  const alphaTextPairs = [
    ['--dsd-importbusy-ink', '--dsd-importbusy-bg', '--dsd-panel'],
    ['--dsd-dropmask-ink', '--dsd-dropmask-bg', '--dsd-bg'],
    ['--dsd-toast-ink', '--dsd-toast-bg', '--dsd-bg'],
  ];
  const uiPairs = [
    ['--dsd-blue', '--dsd-bg'],
    ['--dsd-blue', '--dsd-panel'],
    ['--dsd-danger-icon', '--dsd-panel-2'],
    ['--dsd-lane-icon', '--dsd-panel-2'],
    ['--dsd-playhead', '--dsd-panel-2'],
  ];
  for (const [mode, vars] of Object.entries(palettes)) {
    for (const [fgToken, bgToken] of textPairs) {
      const fg = parseCssColor(vars[fgToken]);
      const bg = parseCssColor(vars[bgToken]);
      assert.ok(fg !== null && bg !== null, `${mode}: ${fgToken} or ${bgToken} is not a solid colour`);
      const ratio = contrastRatio(fg, bg);
      assert.ok(ratio >= 4.5, `${mode}: ${fgToken} on ${bgToken} is ${ratio.toFixed(2)}:1 (AA text needs 4.5:1)`);
    }
    for (const [fgToken, surfaceToken, baseToken] of alphaTextPairs) {
      const fg = parseCssColor(vars[fgToken]);
      assert.ok(fg !== null, `${mode}: ${fgToken} is not a solid colour`);
      const ratio = contrastRatio(fg, alphaTokenOver(vars, surfaceToken, baseToken));
      assert.ok(ratio >= 4.5, `${mode}: ${fgToken} on ${surfaceToken} is ${ratio.toFixed(2)}:1 (AA text needs 4.5:1)`);
    }
    for (const [fgToken, bgToken] of uiPairs) {
      const fg = parseCssColor(vars[fgToken]);
      const bg = parseCssColor(vars[bgToken]);
      assert.ok(fg !== null && bg !== null, `${mode}: ${fgToken} or ${bgToken} is not a solid colour`);
      const ratio = contrastRatio(fg, bg);
      assert.ok(ratio >= 3, `${mode}: ${fgToken} on ${bgToken} is ${ratio.toFixed(2)}:1 (UI accent needs 3:1)`);
    }
    const dangerFill = composite({ ...rgbTriplet(vars['--dsd-red-rgb']), a: 0.15 }, parseCssColor(vars['--dsd-panel-2']));
    const dangerHover = contrastRatio(parseCssColor(vars['--dsd-danger-ink']), dangerFill);
    assert.ok(dangerHover >= 4.5, `${mode}: danger hover ink is ${dangerHover.toFixed(2)}:1`);
    const selectionFill = composite({ ...rgbTriplet(vars['--dsd-blue-rgb']), a: 0.35 }, parseCssColor(vars['--dsd-bg']));
    const selection = contrastRatio(parseCssColor(vars['--dsd-selection-ink']), selectionFill);
    assert.ok(selection >= 3, `${mode}: selection ink is ${selection.toFixed(2)}:1`);
    const primary = contrastRatio(parseCssColor(vars['--dsd-primary-ink']), parseCssColor(vars['--dsd-primary-fill-b']));
    assert.ok(primary >= 3, `${mode}: primary button ink is ${primary.toFixed(2)}:1`);
    // Clip waveforms, trim handles and export progress are graphics that must stay
    // distinguishable from their own surfaces (WCAG non-text contrast, 3:1).
    for (const [waveToken, clipToken] of [
      ['--dsd-clip-wave-audio', '--dsd-clip-audio-bg'],
      ['--dsd-clip-wave-audio-linked', '--dsd-clip-linked-bg'],
      ['--dsd-clip-wave-music', '--dsd-clip-music-bg'],
    ]) {
      const clipSurface = alphaTokenOver(vars, clipToken, '--dsd-panel-2');
      const wave = composite(parseCssColor(vars[waveToken]), clipSurface);
      const ratio = contrastRatio(wave, clipSurface);
      assert.ok(ratio >= 3, `${mode}: ${waveToken} on ${clipToken} is ${ratio.toFixed(2)}:1 (waveform needs 3:1)`);
    }
    const trimSurface = parseCssColor(vars['--dsd-clip-video-bg']);
    const trim = contrastRatio(composite(parseCssColor(vars['--dsd-trim-handle']), trimSurface), trimSurface);
    assert.ok(trim >= 3, `${mode}: trim handle is ${trim.toFixed(2)}:1 (needs 3:1)`);
    const progressTrack = composite({ ...rgbTriplet(vars['--dsd-ink-rgb']), a: 0.08 }, parseCssColor(vars['--dsd-panel-2']));
    for (const progressToken of ['--dsd-progress-a', '--dsd-progress-b']) {
      const ratio = contrastRatio(parseCssColor(vars[progressToken]), progressTrack);
      assert.ok(ratio >= 3, `${mode}: ${progressToken} on the progress track is ${ratio.toFixed(2)}:1`);
    }
    const mediaFill = composite(parseCssColor(vars['--dsd-clip-video-fade']), { r: 255, g: 255, b: 255, a: 1 });
    const media = contrastRatio(parseCssColor(vars['--dsd-media-ink']), mediaFill);
    assert.ok(media >= 4.5, `${mode}: video clip label is ${media.toFixed(2)}:1 over a bright thumbnail`);
  }
});

test('conversation timeline editing is wired end to end', () => {
  assert.match(CLIENT, /const TIMELINE_TOOL_NAME = 'deepseek_design_edit_timeline';/);
  assert.match(CLIENT, /const API_PATH = '\/deepseek-design\/api';/);
  assert.match(CLIENT, /x-dsh-design-bridge/);
  assert.match(CLIENT, /key: TIMELINE_TOOL_NAME/);
  assert.match(CLIENT, /function TimelineToolRow/);
  assert.match(CLIENT, /data-tool': TIMELINE_TOOL_NAME/);
  assert.match(CLIENT, /applyTimelineOperations,/);
  assert.match(CLIENT, /beginTimelineInteraction/);
  assert.match(CLIENT, /endTimelineInteraction/);
  assert.match(CLIENT, /function applyTimelineOperations\(operations\)/);
  assert.match(CLIENT, /pushTimelineHistory\(\);[\s\S]*?commitTimeline\(next,/);
  assert.match(CLIENT, /timelineRevision \+= 1;/);
  // The bridge must only run in the real browser workbench, and never in a
  // document-less test context.
  assert.match(CLIENT, /document\.body === null \|\| document\.body === undefined/);
  // Timeline drags mark the store as busy so a conversation edit cannot land in
  // the middle of a pointer gesture (stale pointerup would overwrite it).
  assert.match(CLIENT, /store\.beginTimelineInteraction\(\)/);
  assert.match(CLIENT, /store\.endTimelineInteraction\(\)/);
  for (const key of ['tool.timelineTitle', 'tool.timelineEditing', 'tool.timelineReady', 'tool.timelineFailed']) {
    const zhCount = (CLIENT.match(new RegExp("'" + key.replace('.', '\\.') + "'", 'g')) ?? []).length;
    assert.ok(zhCount >= 2, key + ' must exist in both inline dictionaries');
  }
});

test('preview bars align with the conversation header at 42px and stay borderless', () => {
  assert.match(CLIENT, /--dsd-previewbar-h: 42px;/);
  assert.doesNotMatch(CLIENT, /\.dsd-projecttitle/, 'dead responsive project-title selector remains');
  assert.match(CLIENT, /useFocusReturn\(filterOpen, filterTriggerRef\)/);
  assert.match(CLIENT, /useFocusReturn\(projectMenuOpen, projectMenuTriggerRef\)/);
  assert.match(CLIENT, /\.dsd-chatpanelhead \{[^}]*height: var\(--dsd-previewbar-h\);/s);
  assert.match(CLIENT, /\.dsd-previewhead \{[^}]*height: var\(--dsd-previewbar-h\);[^}]*background: var\(--dsd-previewbar-bg\);/s);
  assert.match(CLIENT, /\.dsd-transportrow \{[^}]*height: var\(--dsd-previewbar-h\);[^}]*background: var\(--dsd-previewbar-bg\);/s);
  assert.doesNotMatch(CLIENT, /\.dsd-root\.dsd-focus \{ --dsd-previewbar-h: 56px; \}/);
  assert.match(CLIENT, /\.dsd-stage \{[\s\S]*?padding: 0;[\s\S]*?background: var\(--dsd-bg\);/);
  assert.match(CLIENT, /\.dsd-frame \{[^}]*border: 0;/s);
  assert.match(CLIENT, /frameFits\(stageSize\.width \|\| 800, stageSize\.height \|\| 450, aspectId, 0\)/);
});

test('maximized preview lays out the stage alone so its frame is visible', () => {
  // The focus grid only places "preview"; the conversation column must be
  // hidden too or it is auto-placed into an implicit row and collapses the
  // preview row to zero height (blank maximized preview).
  assert.match(CLIENT, /\.dsd-root\.dsd-focus \.dsd-main \{[^}]*grid-template-areas: "preview";/s);
  assert.match(CLIENT, /\.dsd-root\.dsd-focus \.dsd-assets,\s*\n\s*\.dsd-root\.dsd-focus \.dsd-timeline \{ display: none; \}/);
  assert.match(CLIENT, /\.dsd-root\.dsd-focus \.dsd-chatpanel \{ display: none; \}/);
  assert.match(CLIENT, /expanded && 'dsd-focus'/);
  assert.match(CLIENT, /setExpanded\(\(value\) => !value\)/);
});

test('project limits, asset deletion, video clips, and marquee selection are wired', () => {
  assert.match(CLIENT, /const MAX_PROJECT_IMPORT_BYTES = 1536 \* 1024 \* 1024;/);
  assert.match(CLIENT, /const MAX_ANIMATION_SECONDS = 600;/);
  assert.match(CLIENT, /const MAX_ANIMATION_CODE = 2_000_000;/);
  assert.match(CLIENT, /const MAX_VIDEO_BYTES = 4 \* 1024 \* 1024 \* 1024;/);
  assert.match(CLIENT, /project\.tooLarge/);
  assert.match(CLIENT, /embeddedChars > MAX_PROJECT_IMPORT_BYTES/);
  assert.match(CLIENT, /Number\(file\.size\) > MAX_PROJECT_IMPORT_BYTES/);
  const importStart = CLIENT.indexOf('async function importProjectFile');
  const stagedAt = CLIENT.indexOf('const staged = restoreProject', importStart);
  const mediaPutAt = CLIENT.indexOf('await mediaPut', importStart);
  assert.ok(importStart >= 0 && stagedAt > importStart && mediaPutAt > stagedAt, 'project validation must precede media writes');
  assert.match(CLIENT, /const blobId = uid\('media'\)/, 'imports must write import-scoped media keys');
  assert.match(CLIENT, /MAX_PROJECT_EXPORT_ENCODED_BYTES/);
  assert.match(CLIENT, /mediaDelete\(blobId\)/);
  assert.match(CLIENT, /withProjectLock/);
  assert.match(CLIENT, /projectOperationBusy/);
  assert.match(CLIENT, /PROJECT_INDEX_KEY = 'deepseek-design\.projects\.v2'/);
  assert.match(CLIENT, /PROJECT_DOC_PREFIX = 'deepseek-design\.project\.v2\.'/);
  assert.match(CLIENT, /function migrateLegacyProject/);
  assert.match(CLIENT, /function createProject/);
  assert.match(CLIENT, /function switchProject/);
  assert.match(CLIENT, /function deleteProject/);
  assert.doesNotMatch(CLIENT, /function setScopeMode/, 'the removable session scope API is gone');
  assert.match(CLIENT, /function adoptSessionProjects/, 'legacy session-scoped projects migrate on activation');
  assert.match(CLIENT, /projectScopeKey/);
  assert.match(CLIENT, /matchesInboxScope/);
  assert.match(CLIENT, /const liveById = new Map/);

  assert.match(CLIENT, /async function deleteAsset\(assetId, options = \{\}\)/);
  assert.match(CLIENT, /function removeEntries\(entries, options = \{\}\)/);
  assert.match(CLIENT, /clipsOfTimeline\(state\.timeline\)\.filter/);
  assert.match(CLIENT, /options\?\.force !== true/);
  assert.match(CLIENT, /className: 'dsd-asset-delete'/);
  assert.match(CLIENT, /const handleDeleteEntries = useCallback/);
  assert.match(CLIENT, /store\.deleteEntries\(refs, \{ force: true \}\)/);
  assert.match(CLIENT, /function deleteGeneration\(generationId, options = \{\}\)/);
  assert.match(CLIENT, /function deleteEntries\(entries, options = \{\}\)/);
  assert.match(CLIENT, /\.dsd-asset-cardwrap/);
  assert.match(CLIENT, /const openContextMenu = \(event, entry\) =>/);
  assert.match(CLIENT, /onContextMenu: \(event\) => openContextMenu\(event, entry\)/);
  assert.match(CLIENT, /className: 'dsd-contextmenu'/);
  assert.match(CLIENT, /assets\.deleteInUseConfirm/);
  assert.match(CLIENT, /function setAssetSelection\(refs, primary = null\)/);
  assert.match(CLIENT, /const \[marquee, setMarquee\] = useState\(null\)/);
  assert.match(CLIENT, /className: 'dsd-asset-marquee'/);
  assert.match(CLIENT, /data-entry-key/);
  assert.match(CLIENT, /assets\.deleteSelectionConfirm/);
  assert.match(CLIENT, /assets\.selectAll/);

  assert.match(CLIENT, /function addVideoAssetToTrack\(assetId, atStart/);
  assert.match(CLIENT, /kind: 'asset'/);
  assert.match(CLIENT, /function TimelineVideoLayer/);
  assert.match(CLIENT, /function renderExportFrame\(canvas, timeline, generations, assets/);
  assert.match(CLIENT, /function primeExportVideoElements/);

  assert.match(CLIENT, /function selectClips\(refs\)/);
  assert.match(CLIENT, /function deleteSelectedClips\(\)/);
  assert.match(CLIENT, /const startLaneGesture = \(event\) =>/);
  assert.match(CLIENT, /className: 'dsd-marquee'/);
  assert.match(CLIENT, /\.dsd-marquee \{/);
  assert.match(CLIENT, /onSelectClips/);
});

test('top bar uses four equal icon-and-text actions and moves project management to the right', () => {
  assert.match(CLIENT, /className: 'dsd-topaction'/);
  assert.match(CLIENT, /className: 'dsd-topaction is-primary'/);
  assert.match(CLIENT, /t\('project\.manage'\)/);
  assert.match(CLIENT, /t\('actions\.close'\)/);
  assert.match(CLIENT, /dsd-projectmenu/);
  const savedStatus = CLIENT.indexOf("'dsd-save-action'");
  const sessionButton = CLIENT.indexOf("t('session.open')");
  const exportButton = CLIENT.indexOf("t('actions.export')", sessionButton);
  const projectButton = CLIENT.indexOf("t('project.manage')", exportButton);
  const closeButton = CLIENT.indexOf("t('actions.close')", projectButton);
  assert.ok(savedStatus >= 0 && savedStatus < sessionButton, 'saved status must sit left of conversation');
  assert.ok(sessionButton >= 0 && exportButton > sessionButton && projectButton > exportButton && closeButton > projectButton,
    'action order must be conversation, export, project management, close');
  assert.match(CLIENT, /\.dsd-topaction \{[\s\S]*?height: 32px;[\s\S]*?min-width: 96px;[\s\S]*?gap: 6px;/s);
});

test('window chrome removes the top strip and offsets content beside traffic lights', () => {
  assert.doesNotMatch(CLIENT, /padding-top: var\(--dsh-frame-top-clearance/);
  assert.match(CLIENT, /html\[data-platform="darwin"\]:not\(\[data-fullscreen\]\) \.dsd-topbar \{ padding-left: 88px; \}/);
  assert.match(CLIENT, /html\[data-fullscreen\] \.dsd-topbar \{ padding-left: 16px; \}/);
  assert.match(CLIENT, /-webkit-app-region: drag/);
  assert.match(CLIENT, /-webkit-app-region: no-drag/);
});

test('export modal uses blur only around a solid Harness surface', () => {
  assert.match(CLIENT, /\.dsd-modal-backdrop \{[^}]*background: transparent;[^}]*backdrop-filter: blur\(10px\);/s);
  assert.doesNotMatch(CLIENT, /backdrop-filter: blur\(16px\) saturate\(125%\)/);
  assert.match(CLIENT, /\.dsd-modal \{[^}]*background: var\(--dsd-panel-2\);/s);
});

test('first timeline video sets aspect once, and video audio produces a linked audio lane', () => {
  assert.match(CLIENT, /function closestAspectFor\(width, height\)/);
  assert.match(CLIENT, /aspectInitialized: false/);
  assert.match(CLIENT, /aspectInitialized: true/);
  assert.match(CLIENT, /state\.project\.aspectInitialized !== true && state\.timeline\.video\.length === 0/);
  assert.match(CLIENT, /function linkedAudioClips\(timeline, assets\)/);
  assert.match(CLIENT, /kind: 'linked-audio'/);
  assert.match(CLIENT, /className: 'dsd-clip dsd-clip-audio dsd-clip-linked'/);
  assert.match(CLIENT, /collectAudioClips\(state\.timeline, state\.assets\)/);
  assert.match(CLIENT, /hasAudio/);
  assert.match(CLIENT, /function timelineIsEmpty\(timeline\)/);
  assert.match(CLIENT, /const desired = timelineIsEmpty\(state\.timeline\) \? 0/);
  assert.match(CLIENT, /toast\.videoAudioAdded/);
  assert.match(CLIENT, /readConversationFileDrag\(event\.dataTransfer\)/);
  assert.match(CLIENT, /payload\?\.type === 'conversation'/);
  assert.match(CLIENT, /store\.importConversationObject\(payload, localeId\)/);
  assert.match(CLIENT, /store\.addAssetToTimeline\(asset\.id, track, time, localeId\)/);
  assert.match(CLIENT, /getActiveConversationFileDrag\(\)/);
  assert.match(CLIENT, /getActiveAssetDrag\(\)/);
  assert.match(CLIENT, /payload = \{ type: 'asset', id: active\.id \}/);
});

test('conversation attachment auto-import is wired end to end', () => {
  assert.match(CLIENT, /const SESSION_MEDIA_PATH = '\/deepseek-design\/session-media'/);
  assert.match(CLIENT, /function setActiveSession\(sessionId\)/);
  assert.match(CLIENT, /store\.setActiveSession\(resolvedSessionId\)/);
  assert.match(CLIENT, /function syncSessionMedia\(\)/);
  assert.match(CLIENT, /originKey: key\.slice\(0, 220\)/);
  assert.match(CLIENT, /autoImportSkipped/);
  assert.match(CLIENT, /autoImportVersion: 3/);
  assert.match(CLIENT, /payload\?\.filtered !== true \|\| payload\?\.version !== 1/);
  assert.match(CLIENT, /if \(item\.kind !== 'video' && item\.kind !== 'audio'\) return false;/);
  assert.match(CLIENT, /assets\.autoImported/);
});

test('Chinese and English UI dictionaries stay in parity', () => {
  const zhStart = CLIENT.indexOf('    const zh = {');
  const enStart = CLIENT.indexOf('    const en = {');
  const enEnd = CLIENT.indexOf('    function tFor', enStart);
  assert.ok(zhStart >= 0 && enStart > zhStart && enEnd > enStart);
  const zh = CLIENT.slice(zhStart, enStart);
  const en = CLIENT.slice(enStart, enEnd);
  const zhKeys = [...zh.matchAll(/^\s+'([^']+)':/gm)].map((match) => match[1]);
  const enKeys = [...en.matchAll(/^\s+'([^']+)':/gm)].map((match) => match[1]);
  assert.equal(new Set(zhKeys).size, zhKeys.length, 'duplicate zh key');
  assert.equal(new Set(enKeys).size, enKeys.length, 'duplicate en key');
  assert.deepEqual([...new Set(zhKeys)].sort(), [...new Set(enKeys)].sort());
});

test('assets and conversation files are draggable both ways, and final exports enter the library', () => {
  assert.match(CLIENT, /CONVERSATION_FILE_MIME/);
  assert.match(CLIENT, /data-dsd-conversation-file/);
  assert.match(CLIENT, /function conversationFileRefForCard/);
  assert.match(CLIENT, /function conversationDeliverableRefForCard/);
  assert.match(CLIENT, /function decorateConversationFileCards/);
  assert.match(CLIENT, /onDragStart: canDrag/);
  assert.match(CLIENT, /beginAssetDrag/);
  assert.match(CLIENT, /onImportConversationObject/);
  assert.match(CLIENT, /data-composer-card/);
  assert.match(CLIENT, /\[class\*="_rail"\] \[class\*="_card"\]\[title\]/);
  assert.match(CLIENT, /new DataTransfer\(\)/);
  assert.match(CLIENT, /onAddExportedAsset/);
  assert.match(CLIENT, /addExportedVideo/);
  assert.match(CLIENT, /source: 'export'/);
  assert.match(CLIENT, /assets\.sourceExport/);
  assert.match(CLIENT, /SESSION_OBJECT_PATH/);
  assert.match(CLIENT, /SESSION_DELIVERABLE_PATH/);
  assert.match(CLIENT, /dsd-chat-dropmask/);
  assert.match(CLIENT, /application\/x-dsh-file/);
});

test('current conversation and DeepSeek Design labels replace the old workbench wording', () => {
  assert.match(CLIENT, /'session\.chatTitle': '当前会话'/);
  assert.match(CLIENT, /'session\.openWorkbench': 'DeepSeek Design'/);
  assert.doesNotMatch(CLIENT, /'session\.chatTitle': '设计会话'/);
  assert.doesNotMatch(CLIENT, /'session\.openWorkbench': '打开设计工作台'/);
  assert.match(CLIENT, /t\('session\.chatTitle'\)/);
  assert.match(CLIENT, /title: t\('session\.openWorkbench'\)/);
  assert.match(CLIENT, /aria-label': t\('session\.openWorkbench'\)/);
});

test('project menu exposes the per-minute backup toggle and restore action', () => {
  assert.match(CLIENT, /const PROJECT_BACKUP_INTERVAL_MS = 60_000;/);
  assert.match(CLIENT, /const MAX_PROJECT_BACKUPS = 5;/);
  assert.match(CLIENT, /const SETTINGS_KEY = 'deepseek-design\.settings\.v1';/);
  assert.match(CLIENT, /const BACKUP_KEY_PREFIX = 'deepseek-design\.backup\.v1\.'/);
  assert.match(CLIENT, /function backupNow\(\)/);
  assert.match(CLIENT, /function restoreProjectBackup\(\)/);
  assert.match(CLIENT, /function setAutoBackup\(enabled\)/);
  assert.match(CLIENT, /className: 'dsd-toggle dsd-project-backup'/);
  assert.match(CLIENT, /project\.backupAuto/);
  assert.match(CLIENT, /project\.backupLast/);
  assert.match(CLIENT, /project\.backupNone/);
  assert.match(CLIENT, /project\.backupRestore/);
  assert.match(CLIENT, /project\.backupRestoreConfirm/);
  assert.match(CLIENT, /onSetAutoBackup/);
  assert.match(CLIENT, /onRestoreBackup/);
  assert.match(CLIENT, /writeWorkbenchSettings/);
  assert.match(CLIENT, /removeProjectBackups\(entry\.id\)/);
  assert.match(CLIENT, /toast\.backupRestored/);
  assert.match(CLIENT, /toast\.backupFailed/);
});

test('project menu is workspace-only and keeps list, new project, import, and delete', () => {
  assert.match(CLIENT, /className: 'dsd-project-scope'/);
  assert.match(CLIENT, /className: 'dsd-project-scope-value'/);
  assert.doesNotMatch(CLIENT, /dsd-project-scope-options/, 'the scope selector is removed');
  assert.doesNotMatch(CLIENT, /project\.scope\.session/, 'the Session scope option is removed');
  assert.doesNotMatch(CLIENT, /project\.scope\.sessionHint/);
  assert.doesNotMatch(CLIENT, /project\.scopeChanged/);
  assert.match(CLIENT, /t\('project\.scopeHint'\)/);
  assert.match(CLIENT, /t\('project\.workspace'\)/);
  assert.match(CLIENT, /className: 'dsd-project-list'/);
  assert.match(CLIENT, /cx\('dsd-project-row'/);
  assert.match(CLIENT, /className: 'dsd-project-row-delete'/);
  assert.match(CLIENT, /t\('project\.new'\)/);
  assert.match(CLIENT, /t\('project\.deleteConfirm'\)/);
  assert.doesNotMatch(CLIENT, /onScopeMode/);
  assert.match(CLIENT, /onNewProject/);
  assert.match(CLIENT, /onSwitchProject/);
  assert.match(CLIENT, /onDeleteProject/);
  assert.match(CLIENT, /'project\.load': '导入为新项目…'/);
  assert.doesNotMatch(CLIENT, /project\.replaceConfirm/);
});

test('V1.0.0: the workbench overlay is a modal dialog with focus containment and inert background', () => {
  assert.match(CLIENT, /role: 'dialog'/);
  assert.match(CLIENT, /'aria-modal': 'true'/);
  assert.match(CLIENT, /appRoot\.setAttribute\('inert', ''\)/);
  assert.match(CLIENT, /appRoot\.removeAttribute\('inert'\)/);
  assert.match(CLIENT, /const focusableInRoot = useCallback/);
  assert.match(CLIENT, /previousFocusRef\.current = document\.activeElement/);
  assert.match(CLIENT, /previousFocus\.focus\(\{ preventScroll: true \}\)/);
  assert.match(CLIENT, /if \(event\.key === 'Tab'\)/);
  assert.match(CLIENT, /if \(event\.key === 'Escape'\)[\s\S]{0,120}onCloseWorkbench/);
});

test('V1.0.0: the conversation column becomes a drawer on narrow layouts', () => {
  assert.match(CLIENT, /const \[showChat, setShowChat\] = useState\(false\)/);
  assert.match(CLIENT, /showChat && 'dsd-chat-open'/);
  assert.match(CLIENT, /className: 'dsd-chat-backdrop'/);
  assert.match(CLIENT, /\.dsd-chat-open \.dsd-chatpanel \{/);
  assert.match(CLIENT, /\.dsd-chat-open \.dsd-chat-backdrop \{/);
  assert.match(CLIENT, /setShowChat\(true\);[\s\S]{0,600}requestAnimationFrame\(focusField\)/);
  assert.match(CLIENT, /if \(showChat\) \{[\s\S]{0,260}setShowChat\(false\);/);
});

test('V1.0.0: conversation-file drags never fall through to the browser default on the chat column', () => {
  const start = CLIENT.indexOf('const handleChatDragOver = useCallback');
  const end = CLIENT.indexOf('const focusChat = useCallback', start);
  assert.ok(start >= 0 && end > start, 'chat drag handlers are missing');
  const handler = CLIENT.slice(start, end);
  assert.match(handler, /types\.includes\(CONVERSATION_FILE_MIME\) \|\| getActiveConversationFileDrag\(\) !== null/);
  assert.match(handler, /event\.preventDefault\(\)/);
  assert.match(handler, /event\.stopPropagation\(\)/);
});

test('V1.0.0: the asset-preview volume control drives the media element through the DOM', () => {
  assert.match(CLIENT, /element\.volume = clamp\(Number\(volume\), 0, 1\)/);
  assert.match(CLIENT, /ref: mediaRef,[\s\S]{0,200}className: 'dsd-native-media'/);
  assert.match(CLIENT, /h\('audio', \{ ref: mediaRef,/);
  assert.match(CLIENT, /\[volume, muted, previewMode, selectedUpload\?\.objectUrl\]/);
});

test('V1.0.0: export summary and filename use the project name, and 0-byte recordings are rejected', () => {
  assert.match(CLIENT, /const projectLabel = typeof state\.project\.name === 'string'/);
  assert.match(CLIENT, /const recordedBytes = chunks\.reduce/);
  assert.match(CLIENT, /if \(recordedBytes <= 0\) throw new Error\(t\('export\.emptyRecording'\)\)/);
  assert.match(CLIENT, /className: 'dsd-export-name' \},\n              typeof state\.project\.name/);
});

test('V1.0.0: timeline interactions use the visible state (scrub gate, split gate, add-music time, ghost preview)', () => {
  assert.match(CLIENT, /const scrubPointerRef = useRef\(null\)/);
  assert.match(CLIENT, /if \(scrubPointerRef\.current !== event\.pointerId \|\| event\.buttons !== 1\) return/);
  assert.match(CLIENT, /disabled: !selectedClipExists \|\| previewMode !== 'timeline'/);
  assert.match(CLIENT, /if \(previewMode === 'timeline'\) handleSplit\(\)/);
  assert.match(CLIENT, /const handleAddBed = useCallback\(\(atTime\) =>/);
  assert.match(CLIENT, /const placed = placeMovedClip\(trackClipsNow, original\.id, desired, desired\)/);
});

test('V1.0.0: export frame rendering awaits seeks and pauses the previous decoder; Host tool errors win', () => {
  assert.match(CLIENT, /async function renderExportFrame\(/);
  assert.match(CLIENT, /await seekExportVideoElement\(element, local\)/);
  assert.match(CLIENT, /pauseExportVideoElementsExcept\(asset\.id\)/);
  assert.match(CLIENT, /if \(current !== null && current\.status === 'error'[\s\S]{0,120}return;/);
  assert.match(CLIENT, /if \(target\.closest\('\.dsd-modal'\) !== null\) return;/);
  assert.doesNotMatch(CLIENT, /tick\(\)\.catch\(\(\) => resolve\(\)\);\n            tick\(\);/, 'only one export render loop may start');
});

test('V1.0.0: backup restore keeps current content safe and the Projects menu can clear backups', () => {
  assert.match(CLIENT, /const preRestoreRaw = JSON\.stringify\(serializeProject\(state\)\)/);
  assert.match(CLIENT, /if \(preRestoreRaw\.length > MAX_BACKUP_DOC_BYTES\)/);
  assert.match(CLIENT, /if \(!writeProjectBackups\(projectId, \{ version: 1, projectId, snapshots: nextSnapshots \}\)\) \{[\s\S]{0,160}backupRestoreUnsafe/);
  assert.match(CLIENT, /if \(restored\) setPreviewMode\('timeline'\)/);
  assert.match(CLIENT, /t\('project\.backupClear'\)/);
  assert.match(CLIENT, /t\('project\.backupTooLarge'\)/);
  assert.match(CLIENT, /emergencyPruneBackups\(scope\.activeId\)/);
});

// ---- V1.1 audit fixes: UI contract (BUG-08/10/11/16/20) --------------------

function localeKeyCount(key) {
  const matches = CLIENT.match(new RegExp("'" + key.replace(/\./g, '\\.') + "'", 'g')) ?? [];
  return matches.length;
}

test('V1.1 fixes: split hint, dialog initial focus, a11y nesting, capture cleanup, missing-media export guard', () => {
  // BUG-08: a split outside the selected clip reports a localized hint instead
  // of silently doing nothing (the button and the `s` shortcut share this path).
  const splitStart = CLIENT.indexOf('const handleSplit = useCallback');
  const splitEnd = CLIENT.indexOf('const handleDelete = useCallback', splitStart);
  assert.ok(splitStart >= 0 && splitEnd > splitStart, 'handleSplit is missing');
  const handleSplit = CLIENT.slice(splitStart, splitEnd);
  assert.match(handleSplit, /store\.showToast\(t\('timeline\.splitOutside'\), 'error'\)/);
  assert.ok(localeKeyCount('timeline.splitOutside') >= 2, 'the split hint must exist in both dictionaries');

  // BUG-10: the workbench dialog moves initial focus into itself; the existing
  // focus return and Tab trap stay untouched.
  assert.match(CLIENT, /tabIndex: -1,\s*\n\s*'aria-label': t\('panel\.label'\)/);
  assert.match(CLIENT, /dialogRoot\.focus\(\{ preventScroll: true \}\)/);
  assert.match(CLIENT, /previousFocusRef\.current = document\.activeElement/);
  assert.match(CLIENT, /if \(event\.key === 'Tab'\)/);

  // BUG-11: the clip is a labelled group (never a button owning sliders) and the
  // asset delete control is a sibling of the card button, not nested inside it.
  const clipStart = CLIENT.indexOf('const renderClip = (clip, track) =>');
  const clipEnd = CLIENT.indexOf('const renderLinkedAudioClip', clipStart);
  assert.ok(clipStart >= 0 && clipEnd > clipStart, 'renderClip is missing');
  const renderClip = CLIENT.slice(clipStart, clipEnd);
  assert.match(renderClip, /role: 'group'/);
  assert.doesNotMatch(renderClip, /role: 'button'/);
  assert.match(renderClip, /role: 'slider'/);
  assert.match(renderClip, /className: 'dsd-trim dsd-trim-start'/);
  assert.match(renderClip, /className: 'dsd-trim dsd-trim-end'/);
  assert.match(CLIENT, /const renderDeleteButton = \(entry, label\) => h\('button', \{/);
  const cardStart = CLIENT.indexOf("cx('dsd-asset-card'");
  const siblingAt = CLIENT.indexOf('renderDeleteButton(entry,', cardStart);
  assert.ok(cardStart >= 0 && siblingAt > cardStart, 'the asset card is missing');
  assert.doesNotMatch(CLIENT.slice(cardStart, siblingAt), /className: 'dsd-asset-delete'/,
    'the delete button must be a sibling of the card button');
  assert.ok((CLIENT.match(/renderDeleteButton\(entry,/g) ?? []).length >= 2,
    'both the generation and asset cards use the sibling delete button');

  // BUG-16: the export canvas capture stream is stopped on completion/cancel and
  // the per-call job registry is bounded.
  assert.match(CLIENT, /captureStream = stream;/);
  assert.match(CLIENT, /for \(const track of captureStream\.getTracks\(\)\) track\.stop\(\)/);
  assert.match(CLIENT, /const EXPORT_JOB_LIMIT = 20;/);
  assert.match(CLIENT, /if \(exportJobs\.size > EXPORT_JOB_LIMIT\) \{/);
  assert.match(CLIENT, /for \(const track of stream\.getVideoTracks\(\)\) \{[\s\S]{0,120}track\.stop\(\)/);

  // BUG-20: clips with missing media block export instead of recording black
  // frames, and both dictionaries explain why.
  assert.match(CLIENT, /function missingTimelineMediaClips\(timeline, assets\)/);
  assert.match(CLIENT, /function missingTimelineVideoClips\(timeline, assets\)/);
  assert.match(CLIENT, /const missingVideoMedia = missingTimelineVideoClips\(state\.timeline, state\.assets\);/);
  assert.match(CLIENT, /const canExport = hasPicture && timelineDur > 0\.05 && missingVideoMedia\.length === 0;/);
  assert.match(CLIENT, /const exportMissingMedia = missingVideoMedia\.length > 0;/);
  assert.match(CLIENT, /disabled: !canExport && !exportMissingMedia,/);
  assert.match(CLIENT, /store\.showToast\(t\('export\.missingMedia'\), 'error'\)/);
  assert.match(CLIENT, /const canExportMedia = missingVideoMedia\.length === 0;/);
  assert.match(CLIENT, /setError\(t\('export\.missingMedia'\)\)/);
  assert.ok(localeKeyCount('export.missingMedia') >= 2, 'the missing-media reason must exist in both dictionaries');

  // BUG-15: a corrupt document surfaces a localized error.
  assert.match(CLIENT, /showToast\(pickText\(localeIdOf\(ctx\), 'toast\.projectCorrupt'\), 'error'\)/);
  assert.ok(localeKeyCount('toast.projectCorrupt') >= 2, 'the corrupt-document hint must exist in both dictionaries');
});
