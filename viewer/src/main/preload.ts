// Exposes a narrow API to the page. The page never gets Node or raw IPC.
import { contextBridge, ipcRenderer } from 'electron';

type Result<T> = { ok: true; value: T } | { ok: false; error: string };

async function invoke<T>(channel: string, ...args: unknown[]): Promise<T> {
  const r = (await ipcRenderer.invoke(channel, ...args)) as Result<T>;
  if (!r.ok) throw new Error(r.error);
  return r.value;
}

contextBridge.exposeInMainWorld('lur', {
  listAgents: () => invoke('agents:list'),
  addAgent: (a: unknown) => invoke('agents:add', a),
  removeAgent: (id: string) => invoke('agents:remove', id),
  info: (id: string) => invoke('api:info', id),
  users: (id: string) => invoke('api:users', id),
  events: (id: string, user: string, from: number, to: number) => invoke('api:events', id, user, from, to),
  getIncognito: (id: string, user: string, scope: string) => invoke('api:incognito:get', id, user, scope),
  setIncognito: (id: string, user: string, scope: string, disabled: boolean) => invoke('api:incognito:set', id, user, scope, disabled),
  openLive: (url: string, force: boolean) => invoke('live:open', url, force),
  clearLive: () => invoke('live:clear'),
  setLiveBounds: (rect: unknown) => invoke('live:bounds', rect),
  setLiveVisible: (v: boolean) => invoke('live:visible', v),
  openExternal: (url: string) => invoke('live:external', url),
  aiSettings: () => invoke('ai:settings'),
  aiSetModel: (model: string) => invoke('ai:set-model', model),
  aiScan: (items: unknown, context: unknown) => invoke('ai:scan', items, context),
  aiCancel: () => invoke('ai:cancel'),
  onAiProgress: (cb: (p: { done: number; total: number; auto: boolean }) => void) => {
    ipcRenderer.on('ai:progress', (_e, p) => cb(p));
  },
  onLiveNavigated: (cb: (info: { url: string; title: string }) => void) => {
    ipcRenderer.on('live:navigated', (_e, info) => cb(info));
  },
  onLiveError: (cb: (info: { url: string; message: string }) => void) => {
    ipcRenderer.on('live:error', (_e, info) => cb(info));
  },
});
