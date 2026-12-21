// Electron main process: window, IPC to agents (all network calls happen here, never in the
// page), and the live-visit pane (a WebContentsView, not an iframe, so framed-blocked sites load).
import { app, BrowserWindow, ipcMain, session, WebContentsView, shell, Menu, Notification } from 'electron';
import { join } from 'node:path';
import { writeFileSync, readFileSync, existsSync } from 'node:fs';
import { callAgent, normalizeFingerprint, probeCertificate } from './agent-client';
import { addAgent, endpointFor, listAgents, removeAgent } from './agent-store';
import { actionUrlReason } from './action-url';
import { scan, listModels, assertLocalEndpoint, type ScanItem } from './ai-scan';

const LIVE_PARTITION = 'persist:live-visit';

// Same ID as the Start Menu shortcut (tools/create-shortcut.js): Windows ties notifications to it.
app.setAppUserModelId('LanUrlReview.Viewer');

let win: BrowserWindow | null = null;
let live: WebContentsView | null = null;

function createWindow() {
  win = new BrowserWindow({
    width: 1440,
    height: 880,
    minWidth: 1000,
    minHeight: 600,
    title: 'URL Review',
    backgroundColor: '#0f1115',
    icon: join(__dirname, '..', '..', 'static', 'app.ico'),
    webPreferences: {
      preload: join(__dirname, 'preload.js'),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
    },
  });
  Menu.setApplicationMenu(null);
  win.loadFile(join(__dirname, '..', '..', 'static', 'index.html'));

  // The app page itself never navigates or opens windows.
  win.webContents.on('will-navigate', (e) => e.preventDefault());
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));

  live = new WebContentsView({
    webPreferences: {
      partition: LIVE_PARTITION,
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  live.setBackgroundColor('#ffffff');
  live.setVisible(false);
  win.contentView.addChildView(live);
  hardenLiveSession();

  const wc = live.webContents;
  wc.setWindowOpenHandler(({ url }) => {
    // Pop-ups open in the same pane instead of a new window.
    if (/^https?:/i.test(url)) wc.loadURL(url);
    return { action: 'deny' };
  });
  wc.on('will-navigate', (e, url) => {
    if (!/^https?:/i.test(url)) e.preventDefault();
  });
  const report = () => win?.webContents.send('live:navigated', { url: wc.getURL(), title: wc.getTitle() });
  wc.on('did-navigate', report);
  wc.on('did-navigate-in-page', report);
  wc.on('page-title-updated', report);
  wc.on('did-fail-load', (_e, code, desc, url, isMainFrame) => {
    if (isMainFrame && code !== -3) win?.webContents.send('live:error', { url, message: `${desc} (${code})` });
  });

  win.on('closed', () => {
    win = null;
    live = null;
  });

  // Development aid: LUR_SCREENSHOT=<file.png> saves a screenshot after load, then quits.
  // LUR_SCREENSHOT_CLICK=id1,id2 clicks those page elements first (3 s apart).
  const shot = process.env.LUR_SCREENSHOT;
  if (shot) {
    win.webContents.once('did-finish-load', () => setTimeout(async () => {
      try {
        win!.show();
        win!.focus();
        for (const id of (process.env.LUR_SCREENSHOT_CLICK || '').split(',').filter((s) => /^[a-z0-9-]+$/i.test(s))) {
          await win!.webContents.executeJavaScript(`document.getElementById('${id}')?.click()`);
          await new Promise((r) => setTimeout(r, 3000));
        }
        await new Promise((r) => setTimeout(r, 500));
        const img = await win!.webContents.capturePage();
        writeFileSync(shot, img.toPNG());
      } catch (err) {
        console.error('screenshot failed:', err);
      }
      app.quit();
    }, Number(process.env.LUR_SCREENSHOT_DELAY) || 6000));
  }
}

function hardenLiveSession() {
  const ses = session.fromPartition(LIVE_PARTITION);
  // A review pane does not need camera, mic, location, notifications, etc.
  ses.setPermissionRequestHandler((_wc, _perm, cb) => cb(false));
  ses.setPermissionCheckHandler(() => false);
  ses.on('will-download', (e) => e.preventDefault());
}

// ------------------------------------------------------------------ IPC: agents

type Handler = (...args: any[]) => unknown;
function handle(channel: string, fn: Handler) {
  ipcMain.handle(channel, async (event, ...args) => {
    if (!win || event.sender !== win.webContents) throw new Error('forbidden');
    try {
      return { ok: true, value: await fn(...args) };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  });
}

const str = (v: unknown, name: string, max = 512) => {
  if (typeof v !== 'string' || !v.trim() || v.length > max) throw new Error(`${name} is required.`);
  return v.trim();
};

handle('agents:list', () => listAgents());

handle('agents:add', async (input: any) => {
  const name = str(input?.name, 'Name', 80);
  const host = str(input?.host, 'Host', 253);
  const port = Number(input?.port);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Port must be 1-65535.');
  const token = str(input?.token, 'Token', 256);
  const expected = normalizeFingerprint(str(input?.fingerprint, 'Fingerprint', 200));
  const probe = await probeCertificate(host, port);
  if (probe.fingerprint !== expected) {
    throw new Error(`The certificate at ${host}:${port} has fingerprint\n${probe.fingerprint}\nwhich does not match the one you entered. Do not add this agent unless you know why.`);
  }
  const ep = { host, port, token, certPem: probe.pem, fingerprint: expected };
  await callAgent(ep, 'GET', '/api/v1/info'); // proves the token works before saving
  return addAgent({ name, ...ep });
});

handle('agents:remove', (id: string) => removeAgent(str(id, 'id')));

handle('api:info', async (id: string) => callAgent(await endpointFor(id), 'GET', '/api/v1/info'));

handle('api:users', async (id: string) => callAgent(await endpointFor(id), 'GET', '/api/v1/users'));

handle('api:events', async (id: string, user: string, from: number, to: number) => {
  if (!Number.isFinite(from) || !Number.isFinite(to)) throw new Error('Pick a From and To time.');
  const q = new URLSearchParams({ user: str(user, 'User'), from: String(Math.floor(from)), to: String(Math.floor(to)) });
  return callAgent(await endpointFor(id), 'GET', `/api/v1/events?${q}`);
});

handle('api:incognito:get', async (id: string, user: string, scope: string) => {
  const q = new URLSearchParams({ user: str(user, 'User'), scope: scope === 'machine' ? 'machine' : 'user' });
  return callAgent(await endpointFor(id), 'GET', `/api/v1/incognito?${q}`);
});

handle('api:incognito:set', async (id: string, user: string, scope: string, disabled: boolean) => {
  if (typeof disabled !== 'boolean') throw new Error('bad request');
  return callAgent(await endpointFor(id), 'PUT', '/api/v1/incognito', {
    user: str(user, 'User'),
    scope: scope === 'machine' ? 'machine' : 'user',
    disabled,
  });
});

// ------------------------------------------------------------------ IPC: live pane

handle('live:open', (url: string, force: boolean) => {
  if (!live) throw new Error('No live pane.');
  const target = str(url, 'URL', 8192);
  if (!/^https?:\/\//i.test(target)) throw new Error('Only http and https addresses can be opened.');
  const reason = actionUrlReason(target);
  if (reason && !force) return { loaded: false, reason };
  live.setVisible(true);
  live.webContents.loadURL(target).catch(() => { /* reported via did-fail-load */ });
  return { loaded: true, reason };
});

handle('live:clear', () => {
  if (!live) return;
  live.webContents.loadURL('about:blank').catch(() => {});
  live.setVisible(false);
});

handle('live:bounds', (rect: { x: number; y: number; width: number; height: number } | null) => {
  if (!live) return;
  if (!rect || rect.width <= 0 || rect.height <= 0) {
    live.setVisible(false);
    return;
  }
  live.setBounds({ x: Math.round(rect.x), y: Math.round(rect.y), width: Math.round(rect.width), height: Math.round(rect.height) });
});

handle('live:visible', (visible: boolean) => {
  if (live && live.webContents.getURL() && live.webContents.getURL() !== 'about:blank') live.setVisible(!!visible);
});

handle('live:external', (url: string) => {
  const target = str(url, 'URL', 8192);
  if (!/^https?:\/\//i.test(target)) throw new Error('Only http and https addresses can be opened.');
  return shell.openExternal(target);
});

// ------------------------------------------------------------------ IPC: AI kid-safety scan

interface AiSettings { ollamaUrl: string; model: string }
const AI_DEFAULTS: AiSettings = { ollamaUrl: 'http://127.0.0.1:11434', model: 'gemma4:e4b-it-qat' };
const aiSettingsFile = () => join(app.getPath('userData'), 'ai-settings.json');

function readAiSettings(): AiSettings {
  try {
    if (existsSync(aiSettingsFile())) return { ...AI_DEFAULTS, ...JSON.parse(readFileSync(aiSettingsFile(), 'utf8')) };
  } catch {
    // fall back to defaults
  }
  return { ...AI_DEFAULTS };
}

let scanAbort: AbortController | null = null;

handle('ai:settings', async () => {
  const s = readAiSettings();
  let models: string[] = [];
  let error: string | null = null;
  try {
    models = await listModels(s.ollamaUrl);
  } catch (err) {
    error = err instanceof Error ? err.message : String(err);
  }
  return { ...s, models, error };
});

handle('ai:set-model', (model: string) => {
  const s = { ...readAiSettings(), model: str(model, 'Model', 200) };
  writeFileSync(aiSettingsFile(), JSON.stringify(s, null, 2));
  return s;
});

handle('ai:set-url', (url: string) => {
  const ollamaUrl = str(url, 'AI server address', 200);
  assertLocalEndpoint(ollamaUrl);
  const s = { ...readAiSettings(), ollamaUrl };
  writeFileSync(aiSettingsFile(), JSON.stringify(s, null, 2));
  return s;
});

handle('ai:scan', async (items: ScanItem[], context: { machine?: string; user?: string; auto?: boolean }) => {
  if (!Array.isArray(items) || items.length > 20000) throw new Error('bad request');
  const clean = items.filter((i) => Number.isInteger(i?.id) && typeof i?.url === 'string' && i.url.length <= 8192);
  scanAbort?.abort();
  const abort = new AbortController();
  scanAbort = abort;
  const s = readAiSettings();
  try {
    const results = await scan(clean, {
      ...s,
      signal: abort.signal,
      onProgress: (done, total) => win?.webContents.send('ai:progress', { done, total, auto: !!context?.auto }),
    });
    const flagged = Object.values(results).filter((v) => v.verdict === 'unsafe').length;
    if (flagged && Notification.isSupported()) {
      const who = [context?.user, context?.machine].filter(Boolean).join(' on ');
      const n = new Notification({
        title: 'URL Review: possible inappropriate pages',
        body: `${flagged} page${flagged === 1 ? '' : 's'}${who ? ` for ${who}` : ''} may not be suitable for kids. Open the viewer to see the red rows.`,
      });
      n.on('click', () => { win?.show(); win?.focus(); });
      n.show();
    }
    return { results, cancelled: abort.signal.aborted };
  } finally {
    if (scanAbort === abort) scanAbort = null;
  }
});

handle('ai:cancel', () => {
  scanAbort?.abort();
  scanAbort = null;
});

// ------------------------------------------------------------------ app lifecycle

app.on('web-contents-created', (_e, contents) => {
  contents.on('will-attach-webview', (e) => e.preventDefault()); // no <webview> tags anywhere
});

app.whenReady().then(createWindow);
app.on('window-all-closed', () => app.quit());
