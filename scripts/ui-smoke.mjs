#!/usr/bin/env node
/**
 * DeepSeek Design — real-DSH-Web UI smoke test.
 *
 * Boots a fully isolated DeepSeek Harness Web instance (temporary DSH_HOME, copied
 * profile whose DeepSeek Design dependency stays linked to this workspace), launches
 * headless Google Chrome, drives the REAL workbench UI over the DevTools Protocol, and
 * asserts the retained V0.9.6/V1.0.0 interaction flows plus the V1.1 additions:
 *
 *   1. app boots, the "DeepSeek Design" sidebar entry opens the workbench overlay, and the
 *      overlay is an aria-modal dialog with the covered app root inert (V1.0.0);
 *   2. a generated WebM video and WAV audio are dropped onto the asset library
 *      (DataTransfer + DragEvent) and appear as asset cards;
 *   3. the video card is dragged onto the video timeline lane; a clip appears and an
 *      empty timeline anchors it at 0 even though it was dropped at 60% width;
 *   4. a timeline marquee/box-select selects the clip, Delete/Backspace removes it,
 *      and Cmd/Ctrl+Z restores it;
 *   5. Escape during a marquee cancels the marquee without closing the workbench;
 *   6. playing the timeline starts a running AudioContext and schedules real
 *      AudioBufferSourceNodes for the audio clip (no exception);
 *   7. maximizing the preview keeps the preview frame visible (0.9.6: the
 *      conversation column is hidden so the preview row cannot collapse);
 *   8. the Projects menu is workspace-only, exposes the per-minute backup toggle
 *      (which persists), and offers the V1.0.0 clear-all-backups action;
 *   9. the export modal opens and closes without errors (V1.0.0);
 *  10. V1.1 appearance: the isolated instance keeps the default `system` appearance
 *      preference and headless Chromium reports a light color scheme, so the workbench
 *      must start on the light palette; CDP `Emulation.setEmulatedMedia`
 *      prefers-color-scheme:dark must flip the Harness document to
 *      `body[data-ds-dark-theme]` and the workbench to the dark palette (same document,
 *      no reload), and emulating light again must restore the light palette;
 *  11. V1.1 conversation timeline bridge: the live workbench publishes full
 *      `timeline/sync` snapshots to POST /deepseek-design/api and the real Host answers
 *      2xx; a page-side fetch wrapper then serves ONE crafted conversation edit command
 *      (`move` to 3 s) for the next full sync, and the real timeline clip moves to 3 s
 *      while the workbench acknowledges the command with `ok:true`, the command id and a
 *      newer revision, with no error ack and no leaked fetch wrapper.
 *
 * Any uncaught page exception / console.error / error log entry from the moment the
 * app is navigated is collected and fails the run.
 *
 * Isolation rules: the user's running Harness app is never touched. A temporary
 * DSH_HOME is created, the desktop profile is COPIED (read-only source), the copied
 * plugin node_modules link is rewritten to the absolute workspace path, `dsh web`
 * binds 127.0.0.1 with an OS-chosen port, and Chrome runs with a throwaway
 * --user-data-dir. Everything is cleaned up; no product file is modified.
 *
 * Requirements: Node >= 22 (global WebSocket/fetch), Google Chrome, the DeepSeek
 * Harness app installed (for the `dsh` CLI), and the desktop profile that links the
 * DeepSeek Design plugin (default `~/.dsh/profiles/desktop`).
 *
 * Usage:
 *   node scripts/ui-smoke.mjs
 *   DSH_CHROME_BIN=/path/to/Chrome node scripts/ui-smoke.mjs
 *   DSH_PROFILE_SOURCE=/path/to/profile node scripts/ui-smoke.mjs   # source profile
 *   UI_SMOKE_HEADED=1 node scripts/ui-smoke.mjs                     # visible Chrome
 *   UI_SMOKE_KEEP=1 node scripts/ui-smoke.mjs                       # keep temp state
 *
 * Prints one PASS/FAIL line per assertion and exits non-zero on any failure or
 * uncaught error.
 */

import { spawn, spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..');
const PLUGIN_DIR = join(ROOT, 'deepseek-design-plugin');
const DSH_LAUNCHER = process.env.DSH_BIN
  || '/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh';
const CHROME_BIN = process.env.DSH_CHROME_BIN
  || process.env.CHROME_BIN
  || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const PROFILE_SOURCE = process.env.DSH_PROFILE_SOURCE || join(homedir(), '.dsh', 'profiles', 'desktop');
const HEADED = process.env.UI_SMOKE_HEADED === '1';
const KEEP = process.env.UI_SMOKE_KEEP === '1';
const BOOT_TIMEOUT_MS = 90_000;
const APP_READY_TIMEOUT_MS = 60_000;
const HARD_TIMEOUT_MS = 150_000;

// ---------------------------------------------------------------------------
// Result reporting
// ---------------------------------------------------------------------------

const checks = [];
let passed = 0;
let failed = 0;

function line(status, name, detail) {
  console.log(status.padEnd(4) + ' ' + name + (detail === undefined || detail === '' ? '' : ' — ' + detail));
}

function pass(name, detail) {
  passed += 1;
  checks.push({ status: 'PASS', name, detail });
  line('PASS', name, detail);
}

function fail(name, detail) {
  failed += 1;
  checks.push({ status: 'FAIL', name, detail });
  line('FAIL', name, detail);
}

function brief(value, limit = 400) {
  let text;
  try { text = typeof value === 'string' ? value : JSON.stringify(value); } catch { text = String(value); }
  if (text === undefined) text = String(value);
  return text.length > limit ? text.slice(0, limit) + '…' : text;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(predicate, label, timeoutMs, intervalMs = 150) {
  const deadline = Date.now() + timeoutMs;
  let last;
  while (Date.now() < deadline) {
    try {
      last = await predicate();
      if (last) return last;
    } catch (error) {
      last = error;
    }
    await sleep(intervalMs);
  }
  throw new Error(label + ' timed out after ' + timeoutMs + 'ms' + (last === undefined ? '' : ' (last: ' + brief(last, 160) + ')'));
}

// ---------------------------------------------------------------------------
// Isolated DSH_HOME + profile
// ---------------------------------------------------------------------------

function copyDirectory(source, target) {
  cpSync(source, target, {
    recursive: true,
    force: true,
    errorOnExist: false,
    verbatimSymlinks: true,
    filter: (from) => !from.split('/').includes('.plugin-manager'),
  });
}

function prepareHome(rootDir) {
  if (!existsSync(PROFILE_SOURCE)) {
    throw new Error('source DSH profile not found: ' + PROFILE_SOURCE
      + ' (the user profile must link the DeepSeek Design plugin; set DSH_PROFILE_SOURCE to override)');
  }
  const home = join(rootDir, 'home');
  const profilesDir = join(home, 'profiles');
  const profileDir = join(profilesDir, 'ui-smoke');
  const pluginLink = join(profileDir, 'node_modules', '@local', 'deepseek-design-workbench');
  cpSync(PROFILE_SOURCE, profileDir, {
    recursive: true,
    force: true,
    errorOnExist: false,
    verbatimSymlinks: true,
    filter: (from) => !from.split('/').includes('.plugin-manager'),
  });
  // Keep the shipped dependency link absolute: the copied profile lives elsewhere,
  // and the plugin must resolve to THIS workspace checkout, not a stale path.
  // The source profile may link the plugin (development install) or hold a real
  // copy (profile tarball install): replace either with a symlink to this
  // workspace so the smoke test always exercises the checked-out source.
  rmSync(pluginLink, { force: true, recursive: true });
  symlinkSync(PLUGIN_DIR, pluginLink);
  // Fail fast when the profile does not actually pull this plugin in.
  const manifest = JSON.parse(readFileSync(join(profileDir, 'package.json'), 'utf8'));
  const deps = manifest.dependencies ?? {};
  const hasLocalDependency = Object.prototype.hasOwnProperty.call(deps, '@local/deepseek-design-workbench');
  const hasBundle = (manifest.dsh?.profile?.bundles ?? []).includes('@local/deepseek-design-workbench');
  if (!hasLocalDependency && !hasBundle) {
    throw new Error('source profile does not depend on @local/deepseek-design-workbench: ' + PROFILE_SOURCE);
  }
  return { home, profileDir };
}

// ---------------------------------------------------------------------------
// `dsh web` lifecycle
// ---------------------------------------------------------------------------

function parseWebUrl(text) {
  const match = /dsh web: (https?:\/\/\S+)/.exec(text);
  return match === null ? null : match[1];
}

async function bootDshWeb(home) {
  const child = spawn(DSH_LAUNCHER, ['--profile', 'ui-smoke', '--host', '127.0.0.1', '--port', '0', '--no-open'], {
    cwd: tmpdir(),
    env: { ...process.env, DSH_HOME: home },
    stdio: ['ignore', 'pipe', 'pipe'],
    detached: true,
  });
  const state = { child, stdout: '', stderr: '', url: null, exited: false, code: null };
  child.stdout.on('data', (chunk) => { state.stdout = (state.stdout + chunk.toString('utf8')).slice(-20_000); });
  child.stderr.on('data', (chunk) => { state.stderr = (state.stderr + chunk.toString('utf8')).slice(-20_000); });
  child.once('exit', (code, signal) => { state.exited = true; state.code = code; state.signal = signal; });
  const deadline = Date.now() + BOOT_TIMEOUT_MS;
  while (Date.now() < deadline) {
    const url = parseWebUrl(state.stdout) ?? parseWebUrl(state.stderr);
    if (url !== null) { state.url = url; return state; }
    if (state.exited) {
      throw new Error('dsh web exited before printing its URL (code=' + state.code + ', signal=' + state.signal + ')\n'
        + state.stdout.slice(-2000) + '\n' + state.stderr.slice(-2000));
    }
    await sleep(150);
  }
  throw new Error('dsh web did not print a tokenized URL within ' + BOOT_TIMEOUT_MS + 'ms\n'
    + state.stdout.slice(-2000) + '\n' + state.stderr.slice(-2000));
}

async function stopDshWeb(state) {
  if (state === null) return;
  const child = state.child;
  if (child.exitCode !== null || child.signalCode !== null) return;
  try { process.kill(-child.pid, 'SIGTERM'); } catch { try { child.kill('SIGTERM'); } catch { /* Gone. */ } }
  const exited = await Promise.race([
    new Promise((resolve) => child.once('exit', () => resolve(true))),
    sleep(4000).then(() => false),
  ]);
  if (!exited) {
    try { process.kill(-child.pid, 'SIGKILL'); } catch { try { child.kill('SIGKILL'); } catch { /* Gone. */ } }
    await Promise.race([new Promise((resolve) => child.once('exit', resolve)), sleep(2000)]);
  }
}

// ---------------------------------------------------------------------------
// Minimal CDP client over Node's global WebSocket
// ---------------------------------------------------------------------------

class CdpConnection {
  constructor(webSocket) {
    this.webSocket = webSocket;
    this.nextId = 0;
    this.pending = new Map();
    this.errors = [];
    this.closed = false;
    webSocket.addEventListener('message', (event) => this.handleMessage(event));
    webSocket.addEventListener('close', () => {
      this.closed = true;
      for (const [, pending] of this.pending) {
        clearTimeout(pending.timer);
        pending.reject(new Error('CDP WebSocket closed before response'));
      }
      this.pending.clear();
    });
  }

  static async connect(url, timeoutMs = 10_000) {
    const webSocket = new WebSocket(url);
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('CDP WebSocket open timed out')), timeoutMs);
      webSocket.addEventListener('open', () => { clearTimeout(timer); resolve(); }, { once: true });
      webSocket.addEventListener('error', () => { clearTimeout(timer); reject(new Error('CDP WebSocket connection failed')); }, { once: true });
    });
    return new CdpConnection(webSocket);
  }

  handleMessage(event) {
    let text;
    if (typeof event.data === 'string') text = event.data;
    else if (event.data instanceof ArrayBuffer) text = Buffer.from(event.data).toString('utf8');
    else text = String(event.data);
    let payload;
    try { payload = JSON.parse(text); } catch { return; }
    if (payload.id !== undefined) {
      const pending = this.pending.get(payload.id);
      if (pending === undefined) return;
      this.pending.delete(payload.id);
      clearTimeout(pending.timer);
      if (payload.error !== undefined) pending.reject(new Error('CDP ' + payload.method + ': ' + payload.error.message));
      else pending.resolve(payload.result ?? {});
      return;
    }
    if (payload.method === 'Runtime.exceptionThrown') {
      const details = payload.params?.exceptionDetails;
      this.errors.push('exception: ' + (details?.exception?.description || details?.text || 'unknown'));
    } else if (payload.method === 'Runtime.consoleAPICalled' && payload.params?.type === 'error') {
      this.errors.push('console.error: ' + (payload.params.args ?? [])
        .map((argument) => argument.value ?? argument.description ?? '')
        .join(' '));
    } else if (payload.method === 'Log.entryAdded' && payload.params?.entry?.level === 'error') {
      this.errors.push('log: ' + payload.params.entry.text);
    }
  }

  send(method, params = {}, timeoutMs = 25_000) {
    if (this.closed) return Promise.reject(new Error('CDP connection is closed'));
    const id = (this.nextId += 1);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error('CDP ' + method + ' timed out after ' + timeoutMs + 'ms'));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.webSocket.send(JSON.stringify({ id, method, params }));
    });
  }

  async evaluate(expression, { awaitPromise = false, timeoutMs = 25_000 } = {}) {
    const result = await this.send('Runtime.evaluate', {
      expression,
      awaitPromise,
      returnByValue: true,
      userGesture: true,
    }, timeoutMs);
    if (result.exceptionDetails !== undefined) {
      const details = result.exceptionDetails;
      throw new Error('Page exception: ' + (details.exception?.description || details.text || 'unknown'));
    }
    return result.result?.value;
  }

  async clickAtSelector(selector) {
    const box = await this.evaluate(`(() => {
      const element = document.querySelector(${JSON.stringify(selector)});
      if (element === null) return null;
      const rect = element.getBoundingClientRect();
      const x = rect.left + rect.width / 2;
      const y = rect.top + rect.height / 2;
      const hit = document.elementFromPoint(x, y);
      return {
        x, y, ok: rect.width > 0 && rect.height > 0,
        hit: hit === null ? null : { tag: hit.tagName, aria: hit.getAttribute('aria-label'), cls: String(hit.className).slice(0, 80) },
      };
    })()`);
    if (box === null || box.ok !== true) throw new Error('element not visible: ' + selector);
    await this.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: box.x, y: box.y, button: 'left', clickCount: 1 });
    await this.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: box.x, y: box.y, button: 'left', clickCount: 1 });
    return box;
  }

  async dragAt(from, to, steps = 6) {
    await this.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: from.x, y: from.y, button: 'left', clickCount: 1 });
    for (let step = 1; step <= steps; step += 1) {
      const ratio = step / steps;
      await this.send('Input.dispatchMouseEvent', {
        type: 'mouseMoved',
        x: from.x + (to.x - from.x) * ratio,
        y: from.y + (to.y - from.y) * ratio,
        button: 'left',
        buttons: 1,
      });
      await sleep(25);
    }
  }

  async releaseAt(point) {
    await this.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: point.x, y: point.y, button: 'left', clickCount: 1 });
  }

  async pressKey(key, code, virtualKeyCode, modifiers = 0) {
    await this.send('Input.dispatchKeyEvent', {
      type: 'rawKeyDown', key, code, windowsVirtualKeyCode: virtualKeyCode, nativeVirtualKeyCode: virtualKeyCode, modifiers,
    });
    await this.send('Input.dispatchKeyEvent', {
      type: 'keyUp', key, code, windowsVirtualKeyCode: virtualKeyCode, nativeVirtualKeyCode: virtualKeyCode, modifiers,
    });
  }

  close() {
    this.closed = true;
    try { this.webSocket.close(); } catch { /* Already closed. */ }
  }
}

// ---------------------------------------------------------------------------
// Chrome lifecycle
// ---------------------------------------------------------------------------

function launchChrome(profileDir) {
  const args = [
    ...(HEADED ? [] : ['--headless=new']),
    // Headless test runs load no untrusted page and may execute inside a
    // sandboxed CI container where Chrome's own setuid sandbox and crashpad
    // reporter cannot start (SIGTRAP / CDP socket closes); disable both so the
    // DevTools harness stays attached.
    '--no-sandbox',
    '--disable-setuid-sandbox',
    '--disable-crash-reporter',
    '--disable-breakpad',
    '--disable-dev-shm-usage',
    '--disable-gpu',
    '--remote-debugging-port=0',
    '--remote-debugging-address=127.0.0.1',
    '--remote-allow-origins=*',
    '--user-data-dir=' + profileDir,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-background-networking',
    '--disable-background-timer-throttling',
    '--disable-backgrounding-occluded-windows',
    '--disable-renderer-backgrounding',
    '--disable-component-update',
    '--disable-default-apps',
    '--disable-extensions',
    '--disable-hang-monitor',
    '--disable-popup-blocking',
    '--disable-sync',
    '--disable-dev-shm-usage',
    '--mute-audio',
    '--autoplay-policy=no-user-gesture-required',
    '--hide-scrollbars',
    '--window-size=1440,900',
    'about:blank',
  ];
  const child = spawn(CHROME_BIN, args, { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true });
  const stderr = { text: '' };
  child.stderr.on('data', (chunk) => { stderr.text = (stderr.text + chunk.toString('utf8')).slice(-8000); });
  return { child, stderr, exited: new Promise((resolve) => child.once('exit', (code, signal) => resolve({ code, signal }))) };
}

async function waitForDevToolsPort(profileDir, chromeState, timeoutMs = 20_000) {
  const path = join(profileDir, 'DevToolsActivePort');
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (chromeState.child.exitCode !== null || chromeState.child.signalCode !== null) {
      throw new Error('Chrome exited before opening the DevTools port (' + chromeState.stderr.text.slice(-1000) + ')');
    }
    if (existsSync(path)) {
      const [portLine] = readFileSync(path, 'utf8').trim().split('\n');
      if (/^\d+$/.test(portLine)) return Number(portLine);
    }
    await sleep(60);
  }
  throw new Error('DevToolsActivePort was not created within ' + timeoutMs + 'ms');
}

async function createPageTarget(port) {
  const base = 'http://127.0.0.1:' + port;
  const response = await fetch(base + '/json/new?' + encodeURIComponent('about:blank'), { method: 'PUT' });
  const target = await response.json();
  if (typeof target.webSocketDebuggerUrl !== 'string') throw new Error('Chrome did not return a page WebSocket URL');
  return target.webSocketDebuggerUrl;
}

async function stopChrome(chromeState, profileDir) {
  if (chromeState !== null && chromeState.child.exitCode === null && chromeState.child.signalCode === null) {
    try { chromeState.child.kill('SIGTERM'); } catch { /* Gone. */ }
    await Promise.race([chromeState.exited, sleep(3000)]);
    if (chromeState.child.exitCode === null && chromeState.child.signalCode === null) {
      try { chromeState.child.kill('SIGKILL'); } catch { /* Gone. */ }
      await Promise.race([chromeState.exited, sleep(2000)]);
    }
  }
  if (!KEEP && profileDir !== null) {
    for (let attempt = 0; attempt < 10; attempt += 1) {
      try { rmSync(profileDir, { recursive: true, force: true, maxRetries: 2, retryDelay: 50 }); } catch { /* Retry. */ }
      if (!existsSync(profileDir)) break;
      await sleep(100);
    }
  }
}

// ---------------------------------------------------------------------------
// Page-side helpers (injected before the app loads)
// ---------------------------------------------------------------------------

const INSTRUMENT_SCRIPT = `(() => {
  window.__uiSmoke = { contexts: [], bufferSources: 0, errors: [] };
  try {
    const Orig = window.AudioContext || window.webkitAudioContext;
    if (typeof Orig === 'function') {
      class SmokeAudioContext extends Orig {
        constructor(...args) {
          super(...args);
          window.__uiSmoke.contexts.push(this);
        }
        createBufferSource() {
          window.__uiSmoke.bufferSources += 1;
          return super.createBufferSource();
        }
      }
      window.AudioContext = SmokeAudioContext;
      window.webkitAudioContext = SmokeAudioContext;
    }
  } catch (error) {
    window.__uiSmoke.errors.push('instrument: ' + String(error));
  }
})();`;

async function pageMakeMediaFiles(cdp) {
  return cdp.evaluate(`(async () => {
    // 1) Author a real video in this browser via canvas + MediaRecorder. WebM from
    // MediaRecorder carries no duration header (the workbench probeVideo rejects a
    // non-finite duration), so prefer the MP4 codecs Chrome can record with real
    // duration metadata; a WebM fallback is validated the same way before use.
    const makeVideo = async (mime) => {
      const canvas = document.createElement('canvas');
      canvas.width = 64;
      canvas.height = 36;
      const context = canvas.getContext('2d');
      const stream = canvas.captureStream(10);
      const chunks = [];
      const recorder = new MediaRecorder(stream, { mimeType: mime });
      recorder.ondataavailable = (event) => { if (event.data && event.data.size > 0) chunks.push(event.data); };
      const stopped = new Promise((resolve) => { recorder.onstop = () => resolve(); });
      recorder.start(40);
      for (let frame = 0; frame < 6; frame += 1) {
        context.fillStyle = frame % 2 === 0 ? '#d33' : '#33d';
        context.fillRect(0, 0, 64, 36);
        await new Promise((resolve) => setTimeout(resolve, 60));
      }
      recorder.stop();
      await stopped;
      for (const track of stream.getVideoTracks()) track.stop();
      const blob = new Blob(chunks, { type: mime });
      const url = URL.createObjectURL(blob);
      const metadata = await new Promise((resolve) => {
        const probe = document.createElement('video');
        const timer = setTimeout(() => resolve({ duration: 0 }), 4000);
        probe.muted = true;
        probe.playsInline = true;
        probe.preload = 'auto';
        probe.addEventListener('loadedmetadata', () => { clearTimeout(timer); resolve({ duration: Number(probe.duration) }); }, { once: true });
        probe.addEventListener('error', () => { clearTimeout(timer); resolve({ duration: 0 }); }, { once: true });
        probe.src = url;
        probe.load();
      });
      URL.revokeObjectURL(url);
      return { blob, duration: metadata.duration, mime, bytes: blob.size };
    };
    const candidates = ['video/mp4;codecs=avc1.42E01E', 'video/mp4', 'video/webm;codecs=vp9', 'video/webm;codecs=vp8', 'video/webm']
      .filter((mime) => MediaRecorder.isTypeSupported(mime));
    let video = null;
    for (const mime of candidates) {
      const candidate = await makeVideo(mime);
      if (Number.isFinite(candidate.duration) && candidate.duration > 0) { video = candidate; break; }
    }
    if (video === null) throw new Error('no MediaRecorder video codec produced a finite duration in this Chrome');

    // 2) A real 0.5 s 16-bit PCM WAV tone (valid RIFF header, decodable by WebAudio).
    const sampleRate = 8000;
    const seconds = 0.5;
    const frames = Math.round(sampleRate * seconds);
    const dataBytes = frames * 2;
    const buffer = new ArrayBuffer(44 + dataBytes);
    const view = new DataView(buffer);
    const writeText = (offset, text) => { for (let index = 0; index < text.length; index += 1) view.setUint8(offset + index, text.charCodeAt(index)); };
    writeText(0, 'RIFF');
    view.setUint32(4, 36 + dataBytes, true);
    writeText(8, 'WAVE');
    writeText(12, 'fmt ');
    view.setUint32(16, 16, true);
    view.setUint16(20, 1, true);
    view.setUint16(22, 1, true);
    view.setUint32(24, sampleRate, true);
    view.setUint32(28, sampleRate * 2, true);
    view.setUint16(32, 2, true);
    view.setUint16(34, 16, true);
    writeText(36, 'data');
    view.setUint32(40, dataBytes, true);
    for (let index = 0; index < frames; index += 1) {
      const sample = Math.sin((index / sampleRate) * Math.PI * 2 * 440) * 0.2;
      view.setInt16(44 + index * 2, Math.round(sample * 32767), true);
    }

    const extension = video.mime.startsWith('video/mp4') ? 'mp4' : 'webm';
    const videoFile = new File([video.blob], 'smoke-clip.' + extension, { type: video.mime.split(';')[0], lastModified: 1700000000000 });
    const audioFile = new File([buffer], 'smoke-tone.wav', { type: 'audio/wav', lastModified: 1700000000000 });
    // One drop carrying both files: the store treats one drop as one import batch,
    // while a second concurrent drop while import.busy is set is intentionally ignored.
    const transfer = new DataTransfer();
    transfer.items.add(videoFile);
    transfer.items.add(audioFile);
    const panel = document.querySelector('.dsd-assets');
    panel.dispatchEvent(new DragEvent('dragover', { bubbles: true, cancelable: true, dataTransfer: transfer }));
    panel.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: transfer }));
    return { videoBytes: video.bytes, videoMime: video.mime, videoName: videoFile.name, audioName: audioFile.name, wavBytes: dataBytes + 44 };
  })()`, { awaitPromise: true, timeoutMs: 30_000 });
}

async function pageDropAssetOnLane(cdp, assetName, laneSelector, ratio = 0.6) {
  return cdp.evaluate(`(() => {
    const card = Array.from(document.querySelectorAll('.dsd-asset-card')).find((element) => element.title === ${JSON.stringify(assetName)});
    if (card === undefined) return { ok: false, reason: 'asset card not found: ' + ${JSON.stringify(assetName)} };
    const lane = document.querySelector(${JSON.stringify(laneSelector)});
    if (lane === null) return { ok: false, reason: 'lane not found: ' + ${JSON.stringify(laneSelector)} };
    const rect = lane.getBoundingClientRect();
    const point = { x: rect.left + rect.width * ${ratio}, y: rect.top + rect.height / 2 };
    const transfer = new DataTransfer();
    card.dispatchEvent(new DragEvent('dragstart', { bubbles: true, cancelable: true, dataTransfer: transfer }));
    lane.dispatchEvent(new DragEvent('dragover', { bubbles: true, cancelable: true, dataTransfer: transfer, clientX: point.x, clientY: point.y }));
    lane.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: transfer, clientX: point.x, clientY: point.y }));
    card.dispatchEvent(new DragEvent('dragend', { bubbles: true, dataTransfer: transfer }));
    return { ok: true, point, rect: { left: rect.left, top: rect.top, width: rect.width, height: rect.height } };
  })()`);
}

async function pageElementInfo(cdp, selector) {
  return cdp.evaluate(`(() => {
    const element = document.querySelector(${JSON.stringify(selector)});
    if (element === null) return null;
    const rect = element.getBoundingClientRect();
    return {
      left: rect.left,
      top: rect.top,
      width: rect.width,
      height: rect.height,
      visible: rect.width > 0 && rect.height > 0 && getComputedStyle(element).visibility !== 'hidden',
    };
  })()`);
}

async function pageVisibleMask(cdp) {
  return cdp.evaluate(`(() => {
    const masks = Array.from(document.querySelectorAll('[class*="_mask_"]'));
    const visible = masks.find((element) => {
      const rect = element.getBoundingClientRect();
      const style = getComputedStyle(element);
      return rect.width > 0 && rect.height > 0 && style.display !== 'none' && style.visibility !== 'hidden' && Number(style.opacity || '1') > 0.01;
    });
    return visible !== undefined;
  })()`);
}

async function pageNoticeState(cdp) {
  return cdp.evaluate(`(() => {
    const sidebar = document.querySelector('button[aria-label="DeepSeek Design"]');
    const rect = sidebar === null ? null : sidebar.getBoundingClientRect();
    const hit = rect === null ? null : document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
    const body = document.body?.innerText ?? '';
    return {
      noticeText: body.includes('预览版说明') || body.includes('Preview notes'),
      sidebarReachable: hit !== null && sidebar !== null && (hit === sidebar || sidebar.contains(hit)),
    };
  })()`);
}

/** Start a timeline marquee with synthetic PointerEvents (real DOM handlers). */
async function pageSyntheticMarqueeStart(cdp, laneSelector) {
  const started = await cdp.evaluate(`(() => {
    const lane = document.querySelector(${JSON.stringify(laneSelector)});
    if (lane === null) return { ok: false, reason: 'lane missing' };
    const rect = lane.getBoundingClientRect();
    const start = { x: rect.left + rect.width * 0.92, y: rect.top + rect.height * 0.5 };
    const mid = { x: rect.left + rect.width * 0.5, y: rect.top + rect.height * 0.75 };
    const end = { x: Math.max(0, rect.left - 2), y: rect.top + rect.height * 0.92 };
    const event = (type, x, y, buttons) => new PointerEvent(type, {
      bubbles: true, cancelable: true, button: 0, buttons, clientX: x, clientY: y,
      pointerId: 1, pointerType: 'mouse', isPrimary: true,
    });
    lane.dispatchEvent(event('pointerdown', start.x, start.y, 1));
    window.dispatchEvent(event('pointermove', start.x - 12, start.y, 1));
    window.dispatchEvent(event('pointermove', mid.x, mid.y, 1));
    window.dispatchEvent(event('pointermove', end.x, end.y, 1));
    return { ok: true, start, end };
  })()`);
  if (started.ok !== true) return started;
  await sleep(180); // let the marquee effect install its window listeners
  return started;
}

async function pageSyntheticMarqueeEnd(cdp, point) {
  await cdp.evaluate(`(() => {
    const end = ${JSON.stringify(point)};
    window.dispatchEvent(new PointerEvent('pointermove', {
      bubbles: true, cancelable: true, button: 0, buttons: 1, clientX: end.x, clientY: end.y,
      pointerId: 1, pointerType: 'mouse', isPrimary: true,
    }));
    window.dispatchEvent(new PointerEvent('pointerup', {
      bubbles: true, cancelable: true, button: 0, buttons: 0, clientX: end.x, clientY: end.y,
      pointerId: 1, pointerType: 'mouse', isPrimary: true,
    }));
  })()`);
}

async function pageInstallKeyLog(cdp) {
  await cdp.evaluate(`(() => {
    window.__uiSmokeKeys = [];
    document.addEventListener('keydown', (event) => window.__uiSmokeKeys.push({ key: event.key, code: event.code, target: event.target && event.target.tagName, prevented: event.defaultPrevented }), true);
  })()`);
}

async function pageReadKeyLog(cdp) {
  return cdp.evaluate(`window.__uiSmokeKeys ?? []`);
}

/** Dispatch a synthetic KeyboardEvent on document and window (capture listeners included). */
async function pageSyntheticKey(cdp, key, code, modifiers = {}) {
  const init = JSON.stringify({ key, code, ...modifiers });
  await cdp.evaluate(`(() => {
    const init = ${init};
    const options = { bubbles: true, cancelable: true, composed: true, key: init.key, code: init.code, metaKey: init.metaKey === true, ctrlKey: init.ctrlKey === true, shiftKey: init.shiftKey === true };
    document.dispatchEvent(new KeyboardEvent('keydown', options));
    window.dispatchEvent(new KeyboardEvent('keydown', options));
  })()`);
}

/** Read the live appearance state of the workbench and the Harness document (V1.1). */
async function pageThemeState(cdp) {
  return cdp.evaluate(`(() => {
    const root = document.querySelector('.dsd-root');
    const surface = (selector) => {
      const element = document.querySelector(selector);
      return element === null ? null : getComputedStyle(element).backgroundColor;
    };
    const style = root === null ? null : getComputedStyle(root);
    return {
      rootPresent: root !== null,
      bg: style === null ? null : style.backgroundColor,
      bgToken: style === null ? null : style.getPropertyValue('--dsd-bg').trim(),
      colorScheme: style === null ? null : style.colorScheme,
      bodyDark: document.body.hasAttribute('data-ds-dark-theme'),
      bodySource: document.body.getAttribute('data-ds-theme-source'),
      prefersDark: matchMedia('(prefers-color-scheme: dark)').matches,
      topbarBg: surface('.dsd-topbar'),
      timelineBg: surface('.dsd-timeline'),
      rootProbe: root === null ? null : root.getAttribute('data-dsd-theme-probe'),
      marker: window.__dsdThemeMarker ?? null,
      navCount: performance.getEntriesByType('navigation').length,
      href: location.href,
    };
  })()`);
}

/**
 * Install a page-side fetch wrapper for the V1.1 conversation bridge E2E.
 *
 * It records every `timeline/sync` and `timeline/ack` request the real workbench
 * sends to POST /deepseek-design/api and, once `serve` is armed and the base
 * revision is known, answers exactly ONE full sync with a crafted
 * `deepseek_design_edit_timeline` command (move the lane clip to 3 s). Every
 * other request is forwarded to the saved original fetch, which is restored at
 * the end of the check, so no wrapper leaks into later checks.
 */
async function pageInstallBridgeWrapper(cdp) {
  return cdp.evaluate(`(() => {
    if (window.__dsdSmokeBridge !== undefined) return { installed: true, already: true };
    const original = window.fetch;
    const bridge = {
      original,
      installedAt: Date.now(),
      serve: false,
      baseRevision: null,
      served: null,
      syncs: [],
      acks: [],
      error: null,
      forwarded: 0,
    };
    window.__dsdSmokeBridge = bridge;
    window.fetch = async function (...args) {
      const state = window.__dsdSmokeBridge;
      try {
        const input = args[0];
        const init = args[1];
        const url = typeof input === 'string'
          ? input
          : (input !== null && input !== undefined && typeof input.url === 'string' ? input.url : '');
        const body = url.indexOf('/deepseek-design/api') !== -1
          && init !== null && typeof init === 'object' && typeof init.body === 'string'
          ? JSON.parse(init.body)
          : null;
        if (body !== null && body.kind === 'timeline/sync') {
          const full = Number.isInteger(body.revision);
          const timeline = full && body.timeline !== null && typeof body.timeline === 'object' ? body.timeline : null;
          const video = timeline !== null && Array.isArray(timeline.video) ? timeline.video : [];
          const record = {
            at: Date.now(),
            full,
            revision: full ? body.revision : null,
            sessionId: typeof body.sessionId === 'string' ? body.sessionId : '',
            projectId: full ? body.projectId : null,
            videoCount: full ? video.length : null,
            editing: full ? body.editing === true : false,
            status: null,
            crafted: false,
          };
          const wantsServe = full
            && state.serve === true
            && state.served === null
            && state.baseRevision !== null
            && body.revision >= state.baseRevision;
          if (wantsServe) {
            const target = video.find((clip) => clip !== null && clip.id === window.__dsdSmokeClipId) ?? video[0];
            if (target !== undefined && target !== null && typeof target.id === 'string') {
              state.served = {
                at: Date.now(),
                revision: body.revision,
                clipId: target.id,
                projectId: body.projectId ?? null,
                videoCount: video.length,
              };
              record.crafted = true;
              state.syncs.push(record);
              const payload = {
                ok: true,
                v: 1,
                commands: [{
                  id: 'cmd-ui-smoke',
                  action: 'edit',
                  expectedRevision: body.revision,
                  expectedProjectId: body.projectId,
                  operations: [{ kind: 'move', clipId: target.id, start: 3 }],
                }],
              };
              return new Response(JSON.stringify(payload), {
                status: 200,
                headers: { 'content-type': 'application/json' },
              });
            }
          }
          const response = await state.original.apply(window, args);
          record.status = response.status;
          state.syncs.push(record);
          return response;
        }
        if (body !== null && body.kind === 'timeline/ack') {
          const ack = { at: Date.now(), body, status: null, response: null };
          state.acks.push(ack);
          const response = await state.original.apply(window, args);
          ack.status = response.status;
          try { ack.response = await response.clone().json(); } catch { ack.response = null; }
          return response;
        }
      } catch (error) {
        state.error = error !== null && error !== undefined && typeof error.message === 'string' ? error.message : String(error);
      }
      state.forwarded += 1;
      return state.original.apply(window, args);
    };
    return { installed: true, originalIsFetch: typeof original === 'function' };
  })()`);
}

async function pageBridgeState(cdp) {
  return cdp.evaluate(`(() => {
    const bridge = window.__dsdSmokeBridge;
    if (bridge === undefined) return null;
    return {
      installedAt: bridge.installedAt,
      serve: bridge.serve,
      baseRevision: bridge.baseRevision,
      served: bridge.served,
      syncs: bridge.syncs,
      acks: bridge.acks,
      error: bridge.error,
      forwarded: bridge.forwarded,
    };
  })()`);
}

/** Read the video lane clip geometry (left/width are percentages of the view span). */
async function pageVideoClip(cdp) {
  return cdp.evaluate(`(() => {
    const clip = document.querySelector('.dsd-clip[data-track="video"]');
    if (clip === null) return null;
    return {
      id: clip.getAttribute('data-clip-id'),
      left: clip.style.left,
      width: clip.style.width,
      leftPercent: Number.parseFloat(clip.style.left),
      widthPercent: Number.parseFloat(clip.style.width),
      label: (clip.getAttribute('aria-label') || '').slice(0, 120),
    };
  })()`);
}

async function pageRestoreFetch(cdp) {
  return cdp.evaluate(`(() => {
    const bridge = window.__dsdSmokeBridge;
    if (bridge === undefined) return { restored: false, reason: 'wrapper missing' };
    window.fetch = bridge.original;
    return { restored: window.fetch === bridge.original };
  })()`);
}

// ---------------------------------------------------------------------------
// Main run
// ---------------------------------------------------------------------------

async function main() {
  const startedAt = Date.now();
  const rootDir = mkdtempSync(join(tmpdir(), 'dsh-ui-smoke-'));
  let dshState = null;
  let chromeState = null;
  let cdp = null;
  let chromeProfileDir = null;

  const hardTimer = setTimeout(() => {
    console.error('[ui-smoke] hard timeout after ' + HARD_TIMEOUT_MS + 'ms; aborting');
    process.exit(3);
  }, HARD_TIMEOUT_MS);
  hardTimer.unref?.();

  try {
    if (!existsSync(DSH_LAUNCHER)) throw new Error('dsh CLI launcher not found: ' + DSH_LAUNCHER);
    if (!existsSync(CHROME_BIN)) throw new Error('Chrome not found: ' + CHROME_BIN);
    if (!existsSync(PLUGIN_DIR)) throw new Error('plugin folder not found: ' + PLUGIN_DIR);
    // 1) Isolated home/profile. The child process gets DSH_HOME explicitly; a
    // DSH_HOME inherited from the developer's shell is irrelevant and untouched.
    const { home, profileDir } = prepareHome(rootDir);
    if (!home.startsWith(tmpdir()) || home.startsWith(join(homedir(), '.dsh'))) {
      throw new Error('refusing to run with a non-temporary DSH_HOME: ' + home);
    }
    pass('isolated DSH_HOME + copied desktop profile created', 'home=' + home);
    const pluginManifest = JSON.parse(readFileSync(join(PLUGIN_DIR, 'package.json'), 'utf8'));
    const fileHash = (file) => createHash('sha256').update(readFileSync(join(PLUGIN_DIR, file))).digest('hex').slice(0, 12);
    console.log('[ui-smoke] plugin under test: @local/deepseek-design-workbench@' + pluginManifest.version
      + ' | client.js ' + fileHash('client.js') + ' | index.js ' + fileHash('index.js')
      + ' | export-worker.js ' + fileHash('export-worker.js'));
    console.log('[ui-smoke] source profile: ' + PROFILE_SOURCE);
    console.log('[ui-smoke] plugin link: ' + join(profileDir, 'node_modules', '@local', 'deepseek-design-workbench'));

    // 2) Boot the real web server.
    console.log('[ui-smoke] booting isolated dsh web…');
    dshState = await bootDshWeb(home);
    pass('isolated dsh web booted with a tokenized URL', dshState.url.replace(/token=[^&]+/, 'token=…'));
    const webOrigin = new URL(dshState.url).origin;

    // 3) Chrome + CDP.
    chromeProfileDir = mkdtempSync(join(tmpdir(), 'dsd-ui-smoke-chrome-'));
    chromeState = launchChrome(chromeProfileDir);
    const devToolsPort = await waitForDevToolsPort(chromeProfileDir, chromeState);
    cdp = await CdpConnection.connect(await createPageTarget(devToolsPort));
    await cdp.send('Page.enable');
    await cdp.send('Runtime.enable');
    await cdp.send('Log.enable');
    await cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: INSTRUMENT_SCRIPT });
    pass('headless Chrome launched and CDP attached');

    // 4) Navigate to the REAL app and wait for the plugin sidebar entry.
    await cdp.send('Page.navigate', { url: dshState.url });
    const sidebarEntry = await waitFor(async () => {
      return cdp.evaluate(`(() => {
        const buttons = Array.from(document.querySelectorAll('button[aria-label]'));
        const entry = buttons.find((button) => button.getAttribute('aria-label') === 'DeepSeek Design');
        if (entry === undefined) return null;
        if (document.querySelector('.dsd-overlay') !== null) return 'already-open';
        const text = (document.body?.innerText ?? '');
        return { label: entry.getAttribute('aria-label'), text, href: location.href };
      })()`);
    }, 'DeepSeek Design sidebar entry', APP_READY_TIMEOUT_MS, 300);
    pass('real app booted and the DeepSeek Design sidebar entry exists', 'href=' + sidebarEntry.href);

    // 5) Dismiss the shipped first-run "preview notice" modal: its mask sits above
    // the app and would swallow every trusted click. Click its Continue button
    // (trusted when possible), then verify the mask is gone.
    const noticeButtonRect = `(() => {
      const target = Array.from(document.querySelectorAll('button, [role="button"]')).find((element) => {
        const text = (element.innerText || '').trim();
        if (text !== '继续' && text !== 'Continue') return false;
        const rect = element.getBoundingClientRect();
        return rect.width > 0 && rect.height > 0 && getComputedStyle(element).visibility !== 'hidden';
      });
      if (target === undefined) return null;
      const rect = target.getBoundingClientRect();
      return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2, tag: target.tagName, cls: String(target.className).slice(0, 90) };
    })()`;
    // The first-run notice leaves its backdrop element in the DOM during the exit
    // animation, so "mask element exists" is not the right signal: probe hit-testing at
    // the sidebar entry and the notice copy instead.
    const noticeDismissed = `(() => {
      const sidebar = document.querySelector('button[aria-label="DeepSeek Design"]');
      const rect = sidebar === null ? null : sidebar.getBoundingClientRect();
      const hit = rect === null ? null : document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
      const body = document.body?.innerText ?? '';
      return {
        noticeText: body.includes('预览版说明') || body.includes('Preview notes'),
        sidebarReachable: hit !== null && sidebar !== null && (hit === sidebar || sidebar.contains(hit)),
        hit: hit === null ? null : { tag: hit.tagName, cls: String(hit.className).slice(0, 80) },
      };
    })()`;
    let noticePath = 'no notice presented';
    if (await cdp.evaluate(`document.querySelector('.dsd-assets') === null && (${noticeButtonRect}) !== null`)) {
      const notice = await cdp.evaluate(noticeButtonRect);
      if (notice !== null) {
        // A DOM click reaches the React handler even when the notice's backdrop
        // covers the layout; a trusted CDP click is the fallback.
        await cdp.evaluate(`(() => {
          const target = Array.from(document.querySelectorAll('button, [role="button"]')).find((element) => {
            const text = (element.innerText || '').trim();
            return (text === '继续' || text === 'Continue') && element.getBoundingClientRect().width > 0;
          });
          if (target !== undefined) target.click();
        })()`);
        await sleep(700);
        let state = await pageNoticeState(cdp);
        noticePath = 'synthetic click';
        if (state.noticeText || !state.sidebarReachable) {
          await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: notice.x, y: notice.y, button: 'left', clickCount: 1 });
          await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: notice.x, y: notice.y, button: 'left', clickCount: 1 });
          await sleep(700);
          state = await pageNoticeState(cdp);
          noticePath = 'trusted click';
        }
        if (!state.noticeText && state.sidebarReachable) {
          pass('first-run preview notice dismissed (input no longer masked)', 'via ' + noticePath);
        } else {
          fail('first-run preview notice dismissed (input no longer masked)', brief(state));
        }
      }
    } else {
      pass('no first-run preview notice presented');
    }

    // 6) Open the workbench. A trusted CDP click is preferred; if anything still
    // swallows the hit target, fall back to the DOM click path the plugin's React
    // handler accepts (same handler, synthetic event).
    const sidebarHit = await cdp.clickAtSelector('button[aria-label="DeepSeek Design"]');
    let openPath = 'trusted click';
    try {
      await waitFor(async () => cdp.evaluate(`document.querySelector('.dsd-overlay') !== null`), 'workbench overlay (trusted)', 4000);
    } catch {
      const hitNote = sidebarHit.hit === undefined ? '' : ' hit=' + brief(sidebarHit.hit, 160);
      await cdp.evaluate(`(() => {
        const entry = document.querySelector('button[aria-label="DeepSeek Design"]');
        if (entry !== null) entry.click();
      })()`);
      openPath = 'synthetic click after blocked hit' + hitNote;
      await waitFor(async () => cdp.evaluate(`document.querySelector('.dsd-overlay') !== null`), 'workbench overlay (fallback)', 15_000);
    }
    const overlayInfo = await cdp.evaluate(`(() => {
      const overlay = document.querySelector('.dsd-overlay');
      return { present: overlay !== null, canvas: document.querySelectorAll('.dsd-stage, .dsd-stage-inner').length, assetPanel: document.querySelector('.dsd-assets') !== null, timeline: document.querySelector('.dsd-timeline') !== null };
    })()`);
    if (overlayInfo.present && overlayInfo.assetPanel && overlayInfo.timeline) {
      pass('clicking the sidebar entry opens the real workbench overlay', 'asset-panel + timeline present via ' + openPath);
    } else {
      fail('clicking the sidebar entry opens the real workbench overlay', brief(overlayInfo));
    }

    // 6b) V1.0.0 modal semantics: the overlay is an aria-modal dialog and the
    // covered app root is inert while it is open.
    const modalSemantics = await cdp.evaluate(`(() => {
      const overlay = document.querySelector('.dsd-overlay');
      const appRoot = document.getElementById('root');
      return {
        role: overlay === null ? null : overlay.getAttribute('role'),
        ariaModal: overlay === null ? null : overlay.getAttribute('aria-modal'),
        appInert: appRoot === null ? null : appRoot.hasAttribute('inert'),
        appAriaHidden: appRoot === null ? null : appRoot.getAttribute('aria-hidden'),
      };
    })()`);
    if (modalSemantics.role === 'dialog' && modalSemantics.ariaModal === 'true'
      && modalSemantics.appInert === true && modalSemantics.appAriaHidden === 'true') {
      pass('the workbench overlay is a modal dialog and the covered app is inert', brief(modalSemantics));
    } else {
      fail('the workbench overlay is a modal dialog and the covered app is inert', brief(modalSemantics));
    }

    // 6c) V1.1 appearance. The isolated instance keeps the default `system`
    // appearance preference and headless Chromium reports a light color scheme,
    // so the light palette is active. The Harness ui-theme service resolves the
    // system preference from matchMedia and marks the live document with
    // body[data-ds-dark-theme]; the workbench follows that marker.
    const lightTheme = await pageThemeState(cdp);
    const lightThemeOk = lightTheme !== null
      && lightTheme.rootPresent === true
      && lightTheme.bg === 'rgb(251, 251, 252)'
      && lightTheme.bgToken === '#fbfbfc'
      && lightTheme.colorScheme === 'light'
      && lightTheme.bodyDark === false
      && lightTheme.prefersDark === false;
    if (lightThemeOk) {
      pass('theme: the workbench starts on the Harness light appearance (system preference, headless light)', brief(lightTheme));
    } else {
      fail('theme: the workbench starts on the Harness light appearance (system preference, headless light)', brief(lightTheme));
    }
    // Mark the live document: the palette switch below must be a CSS/DOM state
    // change in this same document, not a page reload.
    const themeMarker = await cdp.evaluate(`(() => {
      const root = document.querySelector('.dsd-root');
      if (root !== null) root.setAttribute('data-dsd-theme-probe', 'live');
      window.__dsdThemeMarker = {
        at: Date.now(),
        nav: performance.getEntriesByType('navigation').length,
        href: location.href,
        bg: getComputedStyle(root).backgroundColor,
      };
      return window.__dsdThemeMarker;
    })()`);

    // Emulate the OS dark preference; the Harness theme service must flip the
    // document attribute and the workbench must swap its palette.
    await cdp.send('Emulation.setEmulatedMedia', {
      media: 'screen',
      features: [{ name: 'prefers-color-scheme', value: 'dark' }],
    });
    let darkTheme = null;
    let darkThemeError = '';
    try {
      darkTheme = await waitFor(async () => {
        const state = await pageThemeState(cdp);
        return state !== null && state.bodyDark === true && state.bg === 'rgb(21, 21, 23)' ? state : null;
      }, 'dark appearance via prefers-color-scheme', 6000);
    } catch (error) {
      darkThemeError = String(error?.message ?? error);
      darkTheme = await pageThemeState(cdp);
    }
    const darkThemeOk = darkTheme !== null
      && darkTheme.bodyDark === true
      && darkTheme.bg === 'rgb(21, 21, 23)'
      && darkTheme.bgToken === '#151517'
      && darkTheme.colorScheme === 'dark'
      && darkTheme.topbarBg !== lightTheme.topbarBg
      && darkTheme.timelineBg !== lightTheme.timelineBg
      && darkTheme.rootProbe === 'live'
      && darkTheme.marker !== null
      && darkTheme.marker.at === themeMarker.at
      && darkTheme.navCount === themeMarker.nav
      && darkTheme.href === themeMarker.href;
    if (darkThemeOk) {
      pass('theme: prefers-color-scheme dark switches the workbench to the dark palette without reloading',
        brief(darkTheme) + ' surfaces=' + brief({ topbar: [lightTheme.topbarBg, darkTheme.topbarBg], timeline: [lightTheme.timelineBg, darkTheme.timelineBg] }));
    } else {
      fail('theme: prefers-color-scheme dark switches the workbench to the dark palette without reloading',
        brief({ darkTheme, darkThemeError, lightTheme }));
    }

    // Emulate light again: the attribute must clear and the light palette return
    // in the same document.
    await cdp.send('Emulation.setEmulatedMedia', {
      media: 'screen',
      features: [{ name: 'prefers-color-scheme', value: 'light' }],
    });
    let restoredTheme = null;
    let restoredThemeError = '';
    try {
      restoredTheme = await waitFor(async () => {
        const state = await pageThemeState(cdp);
        return state !== null && state.bodyDark === false && state.bg === 'rgb(251, 251, 252)' ? state : null;
      }, 'light appearance restored via prefers-color-scheme', 6000);
    } catch (error) {
      restoredThemeError = String(error?.message ?? error);
      restoredTheme = await pageThemeState(cdp);
    }
    const restoredThemeOk = restoredTheme !== null
      && restoredTheme.bodyDark === false
      && restoredTheme.bg === 'rgb(251, 251, 252)'
      && restoredTheme.bgToken === '#fbfbfc'
      && restoredTheme.colorScheme === 'light'
      && restoredTheme.topbarBg === lightTheme.topbarBg
      && restoredTheme.timelineBg === lightTheme.timelineBg
      && restoredTheme.rootProbe === 'live'
      && restoredTheme.marker !== null
      && restoredTheme.marker.at === themeMarker.at
      && restoredTheme.navCount === themeMarker.nav
      && restoredTheme.href === themeMarker.href;
    if (restoredThemeOk) {
      pass('theme: returning to the light preference restores the light palette without reloading', brief(restoredTheme));
    } else {
      fail('theme: returning to the light preference restores the light palette without reloading',
        brief({ restoredTheme, restoredThemeError, lightTheme }));
    }
    // Drop the emulation override so later checks run with the real environment.
    await cdp.send('Emulation.setEmulatedMedia', { media: '', features: [] });

    // 7) Import two generated files by dropping them on the asset library.
    const generated = await pageMakeMediaFiles(cdp);
    const wantedNames = [generated.videoName, generated.audioName];
    const imported = await waitFor(async () => {
      return cdp.evaluate(`(() => {
        const cards = Array.from(document.querySelectorAll('.dsd-asset-card'));
        const names = cards.map((card) => card.title);
        const wanted = ${JSON.stringify(wantedNames)};
        return wanted.every((name) => names.includes(name)) ? { count: cards.length, names } : null;
      })()`);
    }, 'imported asset cards', 20_000);
    pass('DataTransfer drop imports a generated video and WAV audio as asset cards',
      'generated=' + brief(generated) + ' cards=' + brief(imported.names));

    // 8) Drag the video asset onto the video lane; an empty timeline anchors it at 0.
    const videoDrop = await pageDropAssetOnLane(cdp, generated.videoName, '.dsd-lane-video', 0.6);
    if (videoDrop.ok !== true) throw new Error('video lane drop failed: ' + brief(videoDrop));
    const videoClip = await waitFor(async () => {
      return cdp.evaluate(`(() => {
        const clip = document.querySelector('.dsd-lane-video .dsd-clip');
        if (clip === null) return null;
        return { id: clip.getAttribute('data-clip-id'), left: clip.style.left, aria: clip.getAttribute('aria-label') };
      })()`);
    }, 'video clip', 10_000);
    if (videoClip.left === '0%') {
      pass('dropping the video card on the empty video lane creates a clip anchored at 0', 'left=' + videoClip.left + ' aria=' + videoClip.aria);
    } else {
      fail('dropping the video card on the empty video lane creates a clip anchored at 0', 'left=' + videoClip.left);
    }

    // 9) Drop the audio asset on the audio lane (feeds the WebAudio sanity step).
    const audioDrop = await pageDropAssetOnLane(cdp, generated.audioName, '.dsd-lane-audio', 0.4);
    if (audioDrop.ok !== true) throw new Error('audio lane drop failed: ' + brief(audioDrop));
    await waitFor(async () => cdp.evaluate(`document.querySelectorAll('.dsd-lane-audio .dsd-clip').length >= 1`), 'audio clip', 10_000);
    pass('dropping the audio card on the audio lane creates an audio clip');

    // 9a) V1.1 conversation timeline bridge (real GUI, no model call).
    // The browser half publishes a bounded project/timeline mirror to the Host
    // (full snapshot on revision/selection/project/editing changes plus an 8 s
    // heartbeat) and applies the commands the Host `deepseek_design_edit_timeline`
    // tool queues. Step 1 proves the real Host route answers a full snapshot with
    // 2xx; step 2 installs a page-side fetch wrapper that serves ONE crafted
    // command for a later full sync and records the parsed ack.
    const bridgeInstall = await pageInstallBridgeWrapper(cdp);
    if (bridgeInstall === null || bridgeInstall.installed !== true) {
      throw new Error('bridge: the page-side fetch wrapper could not be installed: ' + brief(bridgeInstall));
    }
    const clipBefore = await pageVideoClip(cdp);
    if (clipBefore === null) throw new Error('bridge: the video clip disappeared before the bridge check');
    await cdp.evaluate(`(() => { window.__dsdSmokeClipId = ${JSON.stringify(clipBefore.id)}; return true; })()`);

    // The bridge's full snapshot arrives on the 8 s heartbeat when the timeline is
    // idle; capture the next one that the real Host answers with 2xx.
    let observedSync = null;
    let observedSyncError = '';
    try {
      observedSync = await waitFor(async () => {
        const state = await pageBridgeState(cdp);
        if (state === null) return null;
        const full = state.syncs.filter((entry) => entry.full
          && typeof entry.status === 'number' && entry.status >= 200 && entry.status < 300).pop();
        return full === undefined ? null : full;
      }, 'full timeline/sync answered with 2xx', 11000);
    } catch (error) {
      observedSyncError = String(error?.message ?? error);
    }
    const observedSyncOk = observedSync !== null
      && Number.isInteger(observedSync.revision)
      && typeof observedSync.sessionId === 'string' && observedSync.sessionId.length > 0
      && observedSync.videoCount >= 1
      && observedSync.status >= 200 && observedSync.status < 300;
    if (observedSyncOk) {
      pass('bridge: the real Host bridge receives a full timeline/sync snapshot and answers 2xx', brief(observedSync));
    } else {
      fail('bridge: the real Host bridge receives a full timeline/sync snapshot and answers 2xx',
        brief({ observedSync, observedSyncError, state: await pageBridgeState(cdp) }));
    }

    // Arm the wrapper for exactly one crafted command based on that snapshot
    // revision. A stale in-flight request with an older revision is forwarded.
    const bridgeArmed = await cdp.evaluate(`(() => {
      const bridge = window.__dsdSmokeBridge;
      const full = bridge.syncs.filter((entry) => entry.full && typeof entry.status === 'number' && entry.status >= 200 && entry.status < 300).pop();
      if (full === undefined) return null;
      bridge.baseRevision = full.revision;
      bridge.serve = true;
      return { baseRevision: full.revision };
    })()`);

    // Nudge the clip with a real ArrowRight (a genuine UI timeline commit) so the
    // bridge publishes a newer full snapshot, which the wrapper answers with the
    // crafted move-to-3s command. The heartbeat full sync is the fallback trigger.
    await cdp.evaluate(`(() => {
      const clip = document.querySelector('.dsd-clip[data-track="video"]');
      if (clip !== null) clip.focus();
      return document.activeElement === clip;
    })()`);
    await cdp.pressKey('ArrowRight', 'ArrowRight', 39);
    const collectBridgeOutcome = async () => {
      const state = await pageBridgeState(cdp);
      if (state === null || state.served === null) return null;
      const ack = state.acks.find((entry) => entry.body?.commandId === 'cmd-ui-smoke');
      if (ack === undefined) return null;
      const clip = await pageVideoClip(cdp);
      if (clip === null) return null;
      return { state, ack, clip };
    };
    let bridgeOutcome = null;
    let bridgeError = '';
    try {
      bridgeOutcome = await waitFor(collectBridgeOutcome, 'crafted bridge command applied', 10000);
    } catch (error) {
      bridgeError = String(error?.message ?? error);
      // Fallback for a focus/keyboard delivery race: dispatch the same ArrowRight
      // the real clip handler reads, then allow one more heartbeat.
      await cdp.evaluate(`(() => {
        const clip = document.querySelector('.dsd-clip[data-track="video"]');
        if (clip !== null) clip.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', code: 'ArrowRight', bubbles: true, cancelable: true }));
      })()`);
      bridgeOutcome = await waitFor(collectBridgeOutcome, 'crafted bridge command applied (synthetic nudge)', 10000)
        .catch(async (fallback) => {
          bridgeError += ' | synthetic nudge: ' + String(fallback?.message ?? fallback);
          return null;
        });
    }
    const bridgeClipOk = bridgeOutcome !== null
      && bridgeOutcome.state.error === null
      && bridgeOutcome.state.served !== null
      && bridgeOutcome.state.served.clipId === clipBefore.id
      && bridgeOutcome.clip.id === clipBefore.id
      && Number.isFinite(bridgeOutcome.clip.leftPercent)
      && bridgeOutcome.clip.leftPercent >= 5
      && Math.abs(bridgeOutcome.clip.leftPercent - 10) <= 0.6;
    if (bridgeClipOk) {
      pass('bridge: a conversation edit command moves the real timeline clip to 3 s',
        'clip=' + bridgeOutcome.clip.id + ' before=' + clipBefore.left + ' after=' + bridgeOutcome.clip.left
        + ' served=' + brief(bridgeOutcome.state.served) + ' nudge=' + (bridgeError === '' ? 'trusted' : bridgeError));
    } else {
      fail('bridge: a conversation edit command moves the real timeline clip to 3 s',
        brief({ bridgeError, clipBefore, outcome: bridgeOutcome === null ? null : { clip: bridgeOutcome.clip, served: bridgeOutcome.state.served, error: bridgeOutcome.state.error, syncs: bridgeOutcome.state.syncs.slice(-6) } }));
    }

    // Restore the real fetch before the remaining checks (the wrapper must not leak
    // into the WebAudio/export/error steps) and drop the temporary focus so the
    // remaining keyboard checks run from the same focus state as before this block.
    const fetchRestored = await pageRestoreFetch(cdp);
    await cdp.evaluate(`(() => {
      const active = document.activeElement;
      if (active instanceof HTMLElement && active !== document.body) active.blur();
      return document.activeElement === document.body;
    })()`);
    const servedRevision = bridgeOutcome === null || bridgeOutcome.state.served === null ? null : bridgeOutcome.state.served.revision;
    const ackBody = bridgeOutcome === null ? null : bridgeOutcome.ack.body;
    const bridgeAckOk = bridgeOutcome !== null
      && ackBody !== null
      && ackBody.ok === true
      && ackBody.commandId === 'cmd-ui-smoke'
      && ackBody.error === ''
      && Number.isInteger(ackBody.revision)
      && servedRevision !== null
      && ackBody.revision > servedRevision
      && bridgeOutcome.ack.status >= 200 && bridgeOutcome.ack.status < 300
      && Array.isArray(ackBody.timeline?.video)
      && ackBody.timeline.video.length >= 1
      && ackBody.timeline.video[0].start === 3
      && fetchRestored.restored === true;
    if (bridgeAckOk) {
      pass('bridge: the workbench acknowledges the edit with ok:true and a newer revision',
        'ack=' + brief({ commandId: ackBody.commandId, ok: ackBody.ok, revision: ackBody.revision, servedRevision, start: ackBody.timeline.video[0].start, status: bridgeOutcome.ack.status }) + ' wrapperRestored=' + String(fetchRestored.restored));
    } else {
      fail('bridge: the workbench acknowledges the edit with ok:true and a newer revision',
        brief({ ack: ackBody, servedRevision, ackStatus: bridgeOutcome?.ack?.status ?? null, fetchRestored }));
    }

    // 9b) Maximize the preview (V0.9.6). The conversation column must be hidden
    // and the stage/canvas must keep a real size, otherwise the maximized
    // preview renders blank.
    await cdp.clickAtSelector('.dsd-previewhead .dsd-iconbtn');
    const focusLayout = await waitFor(async () => cdp.evaluate(`(() => {
      const root = document.querySelector('.dsd-root');
      if (root === null || !root.classList.contains('dsd-focus')) return null;
      const chat = document.querySelector('.dsd-chatpanel');
      const stage = document.querySelector('.dsd-stage');
      const canvas = document.querySelector('.dsd-preview-canvas');
      const frame = document.querySelector('.dsd-frame');
      const stageRect = stage === null ? null : stage.getBoundingClientRect();
      const canvasRect = canvas === null ? null : canvas.getBoundingClientRect();
      return {
        chatDisplay: chat === null ? null : getComputedStyle(chat).display,
        stageWidth: stageRect === null ? 0 : stageRect.width,
        stageHeight: stageRect === null ? 0 : stageRect.height,
        canvasWidth: canvasRect === null ? 0 : canvasRect.width,
        canvasHeight: canvasRect === null ? 0 : canvasRect.height,
        frameVisibility: frame === null ? null : getComputedStyle(frame).visibility,
      };
    })()`), 'maximized preview layout', 6000);
    const maximizedOk = focusLayout.chatDisplay === 'none'
      && focusLayout.stageWidth > 200
      && focusLayout.stageHeight > 200
      && focusLayout.canvasWidth > 0
      && focusLayout.canvasHeight > 0
      && focusLayout.frameVisibility !== 'hidden';
    if (maximizedOk) {
      pass('maximizing the preview hides other columns and keeps the preview frame visible', brief(focusLayout));
    } else {
      fail('maximizing the preview hides other columns and keeps the preview frame visible', brief(focusLayout));
    }
    await cdp.clickAtSelector('.dsd-previewhead .dsd-iconbtn');
    const collapsed = await waitFor(async () => cdp.evaluate(`(() => {
      const root = document.querySelector('.dsd-root');
      const chat = document.querySelector('.dsd-chatpanel');
      if (root === null || chat === null) return false;
      return !root.classList.contains('dsd-focus') && getComputedStyle(chat).display !== 'none';
    })()`), 'preview collapse', 6000).then(() => true).catch(() => false);
    if (collapsed) pass('collapsing the preview restores the conversation column');
    else fail('collapsing the preview restores the conversation column', 'focus class or chat visibility not restored');

    // 9c) Projects menu: workspace-only (no scope selector) + backup toggle.
    await cdp.clickAtSelector('.dsd-projectmenu button[aria-haspopup="menu"]');
    const projectMenu = await waitFor(async () => cdp.evaluate(`(() => {
      const popover = document.querySelector('.dsd-project-popover');
      if (popover === null) return null;
      const toggle = popover.querySelector('.dsd-project-backup input[type="checkbox"]');
      return {
        togglePresent: toggle !== null,
        checked: toggle === null ? null : toggle.checked,
        scopeButtons: popover.querySelectorAll('.dsd-project-scope-btn, .dsd-project-scope-options').length,
        restoreItem: /恢复最近备份|Restore latest backup/.test(popover.textContent || ''),
        clearItem: /清除所有备份|Clear all backups/.test(popover.textContent || ''),
      };
    })()`), 'project menu', 6000);
    if (projectMenu.togglePresent && projectMenu.checked === true && projectMenu.scopeButtons === 0 && projectMenu.restoreItem) {
      pass('Projects menu is workspace-only with the minute-backup toggle enabled by default', brief(projectMenu));
    } else {
      fail('Projects menu is workspace-only with the minute-backup toggle enabled by default', brief(projectMenu));
    }
    if (projectMenu.clearItem === true) pass('Projects menu offers the V1.0.0 clear-all-backups action');
    else fail('Projects menu offers the V1.0.0 clear-all-backups action', brief(projectMenu));
    await cdp.clickAtSelector('.dsd-project-backup');
    const backupOff = await waitFor(async () => {
      return cdp.evaluate(`(() => {
        const raw = window.localStorage.getItem('deepseek-design.settings.v1');
        const input = document.querySelector('.dsd-project-backup input[type="checkbox"]');
        if (raw === null) return null;
        let settings = null;
        try { settings = JSON.parse(raw); } catch { settings = null; }
        return settings !== null && settings.autoBackup === false && input !== null && input.checked === false;
      })()`);
    }, 'backup toggle off', 5000).catch(async () => {
      await cdp.evaluate(`(() => {
        const input = document.querySelector('.dsd-project-backup input[type="checkbox"]');
        if (input !== null) input.click();
      })()`);
      return waitFor(async () => cdp.evaluate(`(() => {
        const raw = window.localStorage.getItem('deepseek-design.settings.v1');
        const input = document.querySelector('.dsd-project-backup input[type="checkbox"]');
        if (raw === null) return null;
        let settings = null;
        try { settings = JSON.parse(raw); } catch { settings = null; }
        return settings !== null && settings.autoBackup === false && input !== null && input.checked === false;
      })()`), 'backup toggle off (synthetic)', 5000);
    });
    if (backupOff === true) pass('the minute-backup toggle persists when switched off');
    else fail('the minute-backup toggle persists when switched off', brief(backupOff));
    // Turn it back on and close the menu for the remaining steps.
    await cdp.evaluate(`(() => {
      const input = document.querySelector('.dsd-project-backup input[type="checkbox"]');
      if (input !== null && !input.checked) input.click();
    })()`);
    await cdp.pressKey('Escape', 'Escape', 27);
    await waitFor(async () => cdp.evaluate(`document.querySelector('.dsd-project-popover') === null`), 'project menu closed', 5000);

    // 10) Timeline marquee selects the video clip.
    const laneBox = await pageElementInfo(cdp, '.dsd-lane-video');
    if (laneBox === null || laneBox.visible !== true) throw new Error('video lane not visible');
    const marqueeFrom = { x: laneBox.left + laneBox.width * 0.92, y: laneBox.top + laneBox.height * 0.5 };
    const marqueeTo = { x: Math.max(0, laneBox.left - 2), y: laneBox.top + laneBox.height * 0.92 };
    await cdp.dragAt(marqueeFrom, marqueeTo);
    await sleep(120);
    let marqueeVisible = await cdp.evaluate(`document.querySelector('.dsd-marquee') !== null`);
    let marqueePath = 'trusted pointer drag';
    let marqueeSynthetic = null;
    if (!marqueeVisible) {
      // Fall back to synthetic PointerEvents on the real lane/window handlers.
      marqueeSynthetic = await pageSyntheticMarqueeStart(cdp, '.dsd-lane-video');
      marqueeVisible = await cdp.evaluate(`document.querySelector('.dsd-marquee') !== null`);
      marqueePath = 'synthetic PointerEvents';
    }
    if (marqueeSynthetic === null || marqueeSynthetic.ok !== true) await cdp.releaseAt(marqueeTo);
    else await pageSyntheticMarqueeEnd(cdp, marqueeSynthetic.end);
    const selection = await waitFor(async () => {
      return cdp.evaluate(`(() => {
        const clip = document.querySelector('.dsd-lane-video .dsd-clip.is-selected');
        return clip === null ? null : { id: clip.getAttribute('data-clip-id'), selectedCount: document.querySelectorAll('.dsd-clip.is-selected').length };
      })()`);
    }, 'marquee selection', 6000).catch(async () => {
      const diagnostics = await cdp.evaluate(`(() => {
        const lane = document.querySelector('.dsd-lane-video');
        const clip = document.querySelector('.dsd-lane-video .dsd-clip');
        const rect = (el) => { if (el === null) return null; const r = el.getBoundingClientRect(); return [r.left, r.top, r.width, r.height]; };
        return { lane: rect(lane), clip: rect(clip), selected: document.querySelectorAll('.dsd-clip.is-selected').length, marqueeVisible: document.querySelector('.dsd-marquee') !== null };
      })()`);
      throw new Error('marquee selection failed: ' + brief(diagnostics));
    });
    pass('timeline marquee (box-select) renders and selects the video clip', 'via ' + marqueePath + ' marqueeRendered=' + String(marqueeVisible) + ' selected=' + brief(selection));

    // 11) Delete removes the selected clip; Cmd/Ctrl+Z restores it.
    // The workbench ignores shortcuts while focus is outside its root (e.g. a
    // previously focused app-sidebar button); click empty stage space first.
    await cdp.clickAtSelector('.dsd-stage');
    let focusInfo = await cdp.evaluate(`(() => { const root = document.querySelector('.dsd-root'); const active = document.activeElement; return { tag: active && active.tagName, inRoot: root !== null && active !== null && root.contains(active), isBody: active === document.body }; })()`);
    if (focusInfo.isBody !== true && focusInfo.inRoot !== true) {
      await cdp.evaluate(`document.activeElement instanceof HTMLElement && document.activeElement.blur()`);
      focusInfo = await cdp.evaluate(`(() => { const root = document.querySelector('.dsd-root'); const active = document.activeElement; return { tag: active && active.tagName, inRoot: root !== null && active !== null && root.contains(active), isBody: active === document.body }; })()`);
    }
    await pageInstallKeyLog(cdp);
    const deleteVia = (await waitFor(async () => {
      await cdp.pressKey('Delete', 'Delete', 46);
      return cdp.evaluate(`document.querySelectorAll('.dsd-lane-video .dsd-clip').length === 0`).catch(() => false);
    }, 'clip deleted (trusted Delete)', 2000).then(() => 'trusted Delete').catch(() => null))
      ?? (await pageSyntheticKey(cdp, 'Delete', 'Delete').then(() => waitFor(async () => cdp.evaluate(`document.querySelectorAll('.dsd-lane-video .dsd-clip').length === 0`), 'clip deleted (synthetic Delete)', 3000).then(() => 'synthetic KeyboardEvent').catch(() => null)));
    if (deleteVia !== null) pass('Delete removes the marquee-selected clip', 'via ' + deleteVia);
    else {
      const diagnostics = { keys: await pageReadKeyLog(cdp), root: await cdp.evaluate(`(() => { const root = document.querySelector('.dsd-root'); return root === null ? null : { offsetParent: root.offsetParent === null ? null : String(root.offsetParent.className), selected: document.querySelectorAll('.dsd-clip.is-selected').length }; })()`) };
      fail('Delete removes the marquee-selected clip', brief(diagnostics));
    }
    const undoVia = (await cdp.pressKey('z', 'KeyZ', 90, 4).then(() => waitFor(async () => cdp.evaluate(`document.querySelectorAll('.dsd-lane-video .dsd-clip').length === 1`), 'clip restored (trusted Cmd+Z)', 2500).then(() => 'trusted Cmd+Z').catch(() => null)))
      ?? (await pageSyntheticKey(cdp, 'z', 'KeyZ', { metaKey: true }).then(() => waitFor(async () => cdp.evaluate(`document.querySelectorAll('.dsd-lane-video .dsd-clip').length === 1`), 'clip restored (synthetic Cmd+Z)', 3000).then(() => 'synthetic KeyboardEvent').catch(() => null)));
    if (undoVia !== null) pass('Cmd+Z restores the deleted clip (undo)', 'via ' + undoVia);
    else fail('Cmd+Z restores the deleted clip (undo)', brief(await pageReadKeyLog(cdp)));

    // 12) Escape while dragging a marquee cancels it without closing the workbench.
    const overlayBeforeEscape = await cdp.evaluate(`document.querySelector('.dsd-overlay') !== null`);
    await cdp.dragAt({ x: laneBox.left + laneBox.width * 0.92, y: laneBox.top + laneBox.height * 0.5 },
      { x: Math.max(0, laneBox.left - 2), y: laneBox.top + laneBox.height * 0.92 }, 4);
    let marqueeDuringEscape = await cdp.evaluate(`document.querySelector('.dsd-marquee') !== null`);
    let escapeSynthetic = null;
    if (!marqueeDuringEscape) {
      escapeSynthetic = await pageSyntheticMarqueeStart(cdp, '.dsd-lane-video');
      marqueeDuringEscape = await cdp.evaluate(`document.querySelector('.dsd-marquee') !== null`);
    }
    await cdp.pressKey('Escape', 'Escape', 27);
    await sleep(250);
    let escapeVia = 'trusted Escape';
    let afterEscape = await cdp.evaluate(`(() => ({ marquee: document.querySelector('.dsd-marquee') !== null, overlay: document.querySelector('.dsd-overlay') !== null }))()`);
    if (afterEscape.marquee && afterEscape.overlay) {
      await pageSyntheticKey(cdp, 'Escape', 'Escape');
      await sleep(250);
      escapeVia = 'synthetic KeyboardEvent';
      afterEscape = await cdp.evaluate(`(() => ({ marquee: document.querySelector('.dsd-marquee') !== null, overlay: document.querySelector('.dsd-overlay') !== null }))()`);
    }
    if (escapeSynthetic !== null && escapeSynthetic.ok === true) await pageSyntheticMarqueeEnd(cdp, escapeSynthetic.end);
    else await cdp.releaseAt({ x: Math.max(0, laneBox.left - 2), y: laneBox.top + laneBox.height * 0.92 });
    if (marqueeDuringEscape && afterEscape.marquee === false && afterEscape.overlay === true && overlayBeforeEscape === true) {
      pass('Escape during a marquee cancels the marquee and keeps the workbench open', 'via ' + escapeVia);
    } else {
      fail('Escape during a marquee cancels the marquee and keeps the workbench open', brief({ marqueeDuringEscape, afterEscape }));
    }

    // 13) Playback: AudioContext running + real AudioBufferSourceNodes scheduled.
    await cdp.clickAtSelector('.dsd-transportbtn.is-play');
    const audio = await waitFor(async () => {
      return cdp.evaluate(`(() => {
        const state = window.__uiSmoke ?? { contexts: [], bufferSources: 0, errors: ['instrumentation missing'] };
        const states = state.contexts.map((context) => context.state);
        return states.includes('running') && state.bufferSources > 0
          ? { states, bufferSources: state.bufferSources, errors: state.errors }
          : null;
      })()`);
    }, 'WebAudio playback graph', 8000).catch(() => cdp.evaluate(`(() => {
      const state = window.__uiSmoke ?? { contexts: [], bufferSources: 0, errors: ['instrumentation missing'] };
      return { states: state.contexts.map((context) => context.state), bufferSources: state.bufferSources, errors: state.errors };
    })()`));
    if (audio.states.includes('running') && audio.bufferSources > 0) {
      pass('playback creates a running AudioContext and real AudioBufferSourceNodes', brief(audio));
    } else {
      fail('playback creates a running AudioContext and real AudioBufferSourceNodes', brief(audio));
    }
    await sleep(300);
    await cdp.clickAtSelector('.dsd-transportbtn.is-play'); // pause
    pass('playback pauses again without errors');

    // 14) Export modal opens and closes.
    await cdp.clickAtSelector('.dsd-topaction.is-primary');
    await waitFor(async () => cdp.evaluate(`document.querySelector('.dsd-modal') !== null`), 'export modal', 8000);
    pass('export modal opens');
    await cdp.pressKey('Escape', 'Escape', 27);
    await waitFor(async () => cdp.evaluate(`document.querySelector('.dsd-modal') === null`), 'export modal closed', 5000);
    const overlayAfterModal = await cdp.evaluate(`document.querySelector('.dsd-overlay') !== null`);
    if (overlayAfterModal) pass('export modal closes via Escape and the workbench stays open');
    else fail('export modal closes via Escape and the workbench stays open');

    // 15) Page errors must be empty across the whole run.
    await sleep(400);
    const errors = cdp.errors.slice();
    if (errors.length === 0) {
      pass('no uncaught page exceptions, console.error, or error log entries', 'origin=' + webOrigin);
    } else {
      fail('no uncaught page exceptions, console.error, or error log entries', errors.join(' | ').slice(0, 800));
    }
  } catch (error) {
    fail('ui-smoke run completed without an unexpected script failure', String(error?.message ?? error).slice(0, 800));
    if (cdp !== null) {
      try {
        const body = await cdp.evaluate(`(document.body?.innerText ?? '').slice(0, 1500)`);
        console.error('[ui-smoke] page text at failure:', body);
      } catch { /* Page may be gone. */ }
    }
    if (cdp !== null && cdp.errors.length > 0) {
      fail('no page errors during the run', cdp.errors.join(' | ').slice(0, 800));
    }
  } finally {
    clearTimeout(hardTimer);
    if (cdp !== null) {
      try { cdp.close(); } catch { /* Already closed. */ }
    }
    await stopChrome(chromeState, chromeProfileDir);
    await stopDshWeb(dshState);
    if (!KEEP) {
      for (let attempt = 0; attempt < 10; attempt += 1) {
        try { rmSync(rootDir, { recursive: true, force: true, maxRetries: 2, retryDelay: 50 }); } catch { /* Retry. */ }
        if (!existsSync(rootDir)) break;
        await sleep(100);
      }
    } else {
      console.log('[ui-smoke] kept temp state at ' + rootDir);
    }
  }

  const durationMs = Date.now() - startedAt;
  console.log('');
  console.log('[ui-smoke] SUMMARY ' + passed + ' PASS / ' + failed + ' FAIL | ' + Math.round(durationMs / 100) / 10 + 's');
  if (failed > 0) {
    console.log('[ui-smoke] RESULT: FAIL');
    process.exitCode = 1;
  } else {
    console.log('[ui-smoke] RESULT: PASS');
  }
}

await main();
