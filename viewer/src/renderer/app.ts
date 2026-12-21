// Viewer page logic. All network access goes through window.lur (main process).

interface AgentSummary { id: string; name: string; host: string; port: number; fingerprint: string }
interface UserEntry { name: string; eventCount: number; lastSeen: number | null; hasProfile: boolean | null; hiveLoaded: boolean | null }
interface EventRow {
  id: number; user: string; browser: string; tabId: number;
  url: string | null; title: string | null;
  openedAt: number; closedAt: number | null; closeReason: 'closed' | 'navigated' | 'browser_quit' | null;
}
interface IncognitoState {
  scope: 'user' | 'machine';
  disabled: boolean;
  effectiveDisabled: boolean;
  machineOverrides?: boolean;
  machinePolicy: { disabled: boolean };
}
interface LurApi {
  listAgents(): Promise<AgentSummary[]>;
  addAgent(a: Record<string, unknown>): Promise<AgentSummary>;
  removeAgent(id: string): Promise<void>;
  users(id: string): Promise<{ users: UserEntry[]; registryAvailable: boolean }>;
  events(id: string, user: string, from: number, to: number): Promise<{ events: EventRow[]; truncated: boolean }>;
  getIncognito(id: string, user: string, scope: string): Promise<IncognitoState>;
  setIncognito(id: string, user: string, scope: string, disabled: boolean): Promise<IncognitoState>;
  openLive(url: string, force: boolean): Promise<{ loaded: boolean; reason: string | null }>;
  clearLive(): Promise<void>;
  setLiveBounds(rect: { x: number; y: number; width: number; height: number } | null): Promise<void>;
  setLiveVisible(v: boolean): Promise<void>;
  openExternal(url: string): Promise<void>;
  onLiveNavigated(cb: (info: { url: string; title: string }) => void): void;
  onLiveError(cb: (info: { url: string; message: string }) => void): void;
  aiSettings(): Promise<{ ollamaUrl: string; model: string; models: string[]; error: string | null }>;
  aiSetModel(model: string): Promise<unknown>;
  aiScan(items: { id: number; url: string; title?: string | null }[], context: { machine?: string; user?: string; auto?: boolean }): Promise<{ results: Record<number, Verdict>; cancelled: boolean }>;
  aiCancel(): Promise<void>;
  onAiProgress(cb: (p: { done: number; total: number; auto: boolean }) => void): void;
}
interface Verdict { verdict: 'unsafe' | 'safe' | 'unknown'; category: string; reason: string; source: 'rules' | 'ai' | 'none' }
declare global { interface Window { lur: LurApi } }

const api = window.lur;
const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;

const machineSel = $<HTMLSelectElement>('machine');
const userSel = $<HTMLSelectElement>('user');
const fromInput = $<HTMLInputElement>('from');
const toInput = $<HTMLInputElement>('to');
const applyBtn = $<HTMLButtonElement>('apply');
const rowsBody = $<HTMLTableSectionElement>('rows');
const emptyEl = $<HTMLDivElement>('empty');
const statusEl = $<HTMLElement>('status');
const scopeSel = $<HTMLSelectElement>('scope');
const incognitoBox = $<HTMLInputElement>('incognito');
const incognitoLabel = $<HTMLSpanElement>('incognito-label');
const incognitoState = $<HTMLSpanElement>('incognito-state');
const liveUrl = $<HTMLInputElement>('liveurl');
const liveHost = $<HTMLDivElement>('livehost');
const placeholder = $<HTMLDivElement>('liveplaceholder');
const guard = $<HTMLDivElement>('actionguard');
const externalBtn = $<HTMLButtonElement>('external');
const dialog = $<HTMLDialogElement>('machines');
const liveBox = $<HTMLInputElement>('live');
const refreshBtn = $<HTMLButtonElement>('refresh');
const aiBtn = $<HTMLButtonElement>('aiscan');
const aiModelSel = $<HTMLSelectElement>('aimodel');
const aiAlert = $<HTMLDivElement>('aialert');
const listEl = document.querySelector('.list') as HTMLElement;

let agents: AgentSummary[] = [];
let events: EventRow[] = [];
let sortKey: 'url' | 'openedAt' | 'closedAt' = 'openedAt';
let sortDir: 1 | -1 = -1;
let selectedId: number | null = null;
let pendingActionUrl: string | null = null;

const LIVE_INTERVAL_MS = 5000;
// In LIVE mode, "To" is now plus a margin, in case the monitored PC's clock runs a little ahead.
const LIVE_CLOCK_MARGIN_MS = 10 * 60 * 1000;
let liveTimer: ReturnType<typeof setInterval> | null = null;
let liveBusy = false;
let queried = false;               // a query has been applied for the current machine/user

// AI scan state. Colors stay until Refresh/Apply or a new machine/user clears them.
const verdicts = new Map<number, Verdict>();
let scanActive = false;            // user ran a scan: LIVE mode also scans new rows
let scanning = false;
let scanIsAuto = false;

// ------------------------------------------------------------------ helpers

function setStatus(msg: string, isError = false) {
  statusEl.textContent = msg;
  statusEl.classList.toggle('error', isError);
}

function errMsg(err: unknown) {
  return err instanceof Error ? err.message.replace(/^Error invoking remote method '[^']+': (Error: )?/, '') : String(err);
}

const pad = (n: number) => String(n).padStart(2, '0');
function toLocalInput(d: Date) {
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}
// Stored times are UTC epoch ms; everything shown is this viewer's local time.
const fmtDate = (ms: number) => { const d = new Date(ms); return `${pad(d.getMonth() + 1)}-${pad(d.getDate())}`; };
const fmtTime = (ms: number) => { const d = new Date(ms); return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`; };
const sameDay = (a: number, b: number) => new Date(a).toDateString() === new Date(b).toDateString();
const REASONS: Record<string, string> = { closed: 'tab closed', navigated: 'navigated away', browser_quit: 'browser quit' };

function currentAgent() { return machineSel.value || null; }
function currentUser() { return userSel.value || null; }

// ------------------------------------------------------------------ machines

async function loadAgents(selectId?: string) {
  agents = await api.listAgents();
  const prev = selectId ?? (machineSel.value || localStorage.getItem('lastMachine'));
  machineSel.replaceChildren(...agents.map((a) => new Option(a.name, a.id)));
  if (!agents.length) {
    machineSel.append(new Option('No machines yet', ''));
    userSel.replaceChildren();
    setStatus('Add a machine with "Machines..." to begin.');
    return;
  }
  if (prev && agents.some((a) => a.id === prev)) machineSel.value = prev;
  await loadUsers();
}

async function loadUsers(opts: { silent?: boolean } = {}) {
  const id = currentAgent();
  userSel.replaceChildren();
  if (!opts.silent) clearTable('Choose a user, then Apply.');
  if (!id) return;
  if (!opts.silent) setStatus('Loading users...');
  try {
    const { users, registryAvailable } = await api.users(id);
    userSel.replaceChildren(...users.map((u) => {
      const o = new Option(u.eventCount ? `${u.name} (${u.eventCount})` : u.name, u.name);
      return o;
    }));
    const firstWithLogs = users.find((u) => u.eventCount > 0);
    if (firstWithLogs) userSel.value = firstWithLogs.name;
    setStatus(registryAvailable ? `${users.length} user(s).` : `${users.length} user(s). Registry service not reachable: incognito control unavailable.`, !registryAvailable);
    await refreshIncognito();
    if (firstWithLogs) await applyFilters();
  } catch (err) {
    const name = agents.find((a) => a.id === id)?.name ?? 'this machine';
    clearTable(`Cannot load users from ${name}.`);
    setStatus(`${liveBox.checked ? 'LIVE: ' : ''}Cannot reach ${name}: ${errMsg(err)}${liveBox.checked ? ' Retrying every 5 seconds.' : ''}`, true);
  }
}

function renderMachineList() {
  const list = $<HTMLUListElement>('machinelist');
  list.replaceChildren(...agents.map((a) => {
    const li = document.createElement('li');
    const meta = document.createElement('div');
    meta.className = 'meta';
    meta.textContent = a.name;
    const small = document.createElement('small');
    small.textContent = `${a.host}:${a.port}  ${a.fingerprint}`;
    meta.append(small);
    const rm = document.createElement('button');
    rm.className = 'ghost';
    rm.textContent = 'Remove';
    rm.onclick = async () => {
      if (!confirm(`Remove ${a.name} from this viewer? (The agent itself is not changed.)`)) return;
      await api.removeAgent(a.id);
      await loadAgents();
      renderMachineList();
    };
    li.append(meta, rm);
    return li;
  }));
  if (!agents.length) {
    const li = document.createElement('li');
    li.textContent = 'No machines yet.';
    list.append(li);
  }
}

$<HTMLButtonElement>('manage').onclick = () => {
  renderMachineList();
  $<HTMLParagraphElement>('adderror').textContent = '';
  void api.setLiveVisible(false); // the native pane would draw over the dialog
  dialog.showModal();
};
$<HTMLButtonElement>('closemachines').onclick = () => dialog.close();
dialog.addEventListener('close', () => void api.setLiveVisible(guard.classList.contains('hidden')));

$<HTMLFormElement>('addform').addEventListener('submit', async (e) => {
  e.preventDefault();
  const form = e.target as HTMLFormElement;
  const data = Object.fromEntries(new FormData(form).entries());
  const btn = $<HTMLButtonElement>('addbtn');
  const errEl = $<HTMLParagraphElement>('adderror');
  btn.disabled = true;
  errEl.textContent = 'Checking certificate and token...';
  try {
    const added = await api.addAgent({ ...data, port: Number(data.port) });
    form.reset();
    (form.elements.namedItem('port') as HTMLInputElement).value = '47810';
    errEl.textContent = '';
    await loadAgents(added.id);
    renderMachineList();
  } catch (err) {
    errEl.textContent = errMsg(err);
  } finally {
    btn.disabled = false;
  }
});

// ------------------------------------------------------------------ events table

function clearTable(message: string) {
  events = [];
  queried = false;
  clearScan();
  rowsBody.replaceChildren();
  emptyEl.textContent = message;
  emptyEl.classList.remove('hidden');
}

/**
 * Loads the log for the current machine/user/window.
 * Apply and Refresh clear the AI colors; the LIVE timer keeps them (silent update).
 */
async function applyFilters(opts: { silent?: boolean } = {}) {
  const id = currentAgent();
  const user = currentUser();
  if (!id || !user) {
    if (!opts.silent) setStatus('Choose a machine and a user.', true);
    return;
  }
  const from = new Date(fromInput.value).getTime();
  const to = liveBox.checked ? Date.now() + LIVE_CLOCK_MARGIN_MS : new Date(toInput.value).getTime();
  if (!Number.isFinite(from) || !Number.isFinite(to) || from > to) return setStatus(liveBox.checked ? 'LIVE: "From" must be earlier than now.' : '"From" must be earlier than "To". Check the dates.', true);
  if (!opts.silent) {
    clearScan();
    applyBtn.disabled = refreshBtn.disabled = true;
    setStatus('Loading...');
  }
  try {
    const res = await api.events(id, user, from, to);
    if (id !== currentAgent() || user !== currentUser()) return; // selection changed meanwhile
    const before = new Set(events.map((e) => e.id));
    events = res.events;
    queried = true;
    renderRows();
    const added = events.filter((e) => !before.has(e.id)).length;
    const live = liveBox.checked ? ` LIVE, updated ${fmtTime(Date.now())}${opts.silent && added ? ` (+${added} new)` : ''}.` : '';
    if (!opts.silent || added || !scanning) {
      setStatus(`${events.length} page visit(s)${res.truncated ? ' (limit reached: narrow the time window to see all)' : ''}. Times shown in this PC's local time.${live}`);
    }
    if (opts.silent && scanActive && !scanning) void runScan(true);
  } catch (err) {
    setStatus(errMsg(err), true);
  } finally {
    if (!opts.silent) applyBtn.disabled = refreshBtn.disabled = false;
  }
}

// ------------------------------------------------------------------ LIVE mode

/** One LIVE update. Says why when it cannot load, and keeps retrying. */
async function liveTick() {
  toInput.value = toLocalInput(new Date());
  if (liveBusy || dialog.open) return;
  liveBusy = true;
  try {
    if (!currentAgent()) return setStatus('LIVE: choose a machine (or add one with "Machines...").', true);
    if (!userSel.options.length) {
      await loadUsers({ silent: true }); // machine was unreachable: try again
      if (!userSel.options.length) return;
    }
    if (!currentUser()) return setStatus('LIVE: choose a user.', true);
    const from = new Date(fromInput.value).getTime();
    if (!Number.isFinite(from) || from > Date.now()) {
      return setStatus('LIVE: "From" is in the future, so there is nothing to show yet. Set From to an earlier time.', true);
    }
    await applyFilters({ silent: queried });
  } finally {
    liveBusy = false;
  }
}

function setLive(on: boolean) {
  toInput.disabled = on;
  if (liveTimer) clearInterval(liveTimer);
  liveTimer = null;
  if (on) {
    toInput.value = toLocalInput(new Date());
    liveTimer = setInterval(() => void liveTick(), LIVE_INTERVAL_MS);
    void liveTick();
  } else {
    const end = new Date();
    end.setHours(23, 59, 59, 0);
    toInput.value = toLocalInput(end);
  }
}

liveBox.addEventListener('change', () => setLive(liveBox.checked));
refreshBtn.addEventListener('click', () => void applyFilters());

// ------------------------------------------------------------------ AI scan

function clearScan() {
  if (scanning) void api.aiCancel();
  verdicts.clear();
  scanActive = false;
  showAlert(null);
  renderRows();
}

function showAlert(kind: 'bad' | 'good' | 'info' | null, text = '') {
  aiAlert.className = `aialert ${kind ?? 'hidden'}`;
  aiAlert.textContent = text;
  // Keep the sticky table header just below the banner.
  listEl.style.setProperty('--alert-h', kind ? `${aiAlert.offsetHeight}px` : '0px');
}

function setScanButton() {
  aiBtn.classList.toggle('running', scanning && !scanIsAuto);
  aiBtn.textContent = scanning && !scanIsAuto ? '\u25A0 Stop scan' : '\u{1F6E1} AI scan';
}

function summarize() {
  const rows = events.filter((e) => verdicts.has(e.id));
  const bad = rows.filter((e) => verdicts.get(e.id)!.verdict === 'unsafe');
  const unknown = rows.filter((e) => verdicts.get(e.id)!.verdict === 'unknown').length;
  if (!rows.length) return showAlert(null);
  if (bad.length) {
    const cats = [...new Set(bad.map((e) => verdicts.get(e.id)!.category).filter(Boolean))].slice(0, 4).join(', ');
    showAlert('bad', `\u26A0 ${bad.length} of ${rows.length} pages may be inappropriate for kids${cats ? ` (${cats})` : ''}. They are marked in red; hover a row to see why.${unknown ? ` ${unknown} could not be checked.` : ''}`);
  } else if (unknown) {
    showAlert('info', `No inappropriate pages found, but ${unknown} of ${rows.length} could not be checked (grey). Is Ollama running?`);
  } else {
    showAlert('good', `\u2714 All ${rows.length} pages look fine for kids.`);
  }
}

async function runScan(auto: boolean) {
  const todo = events.filter((e) => e.url && !verdicts.has(e.id)).map((e) => ({ id: e.id, url: e.url!, title: e.title }));
  if (!todo.length) {
    if (!auto) summarize();
    return;
  }
  scanning = true;
  scanIsAuto = auto;
  scanActive = true;
  setScanButton();
  if (!auto) showAlert('info', `AI scan: checking ${todo.length} page(s) on this PC...`);
  try {
    const machine = agents.find((a) => a.id === currentAgent())?.name;
    const { results } = await api.aiScan(todo, { machine, user: currentUser() ?? undefined, auto });
    if (!scanActive) return; // cleared (Refresh/Apply) while scanning
    for (const [id, v] of Object.entries(results)) verdicts.set(Number(id), v);
    renderRows();
    summarize();
  } catch (err) {
    showAlert('info', `AI scan failed: ${errMsg(err)}`);
  } finally {
    scanning = false;
    scanIsAuto = false;
    setScanButton();
  }
}

aiBtn.addEventListener('click', () => {
  if (scanning && !scanIsAuto) {
    void api.aiCancel();
    return;
  }
  if (!events.length) return setStatus('Load a log first (Apply), then run the AI scan.', true);
  void runScan(false);
});

api.onAiProgress(({ done, total, auto }) => {
  if (!auto && scanning) showAlert('info', `AI scan: ${done} of ${total} pages checked...`);
});

aiModelSel.addEventListener('change', () => {
  void api.aiSetModel(aiModelSel.value).then(() => setStatus(`AI scan model: ${aiModelSel.value}`));
});

async function loadAiSettings() {
  try {
    const s = await api.aiSettings();
    const models = s.models.includes(s.model) ? s.models : [s.model, ...s.models];
    aiModelSel.replaceChildren(...models.map((m) => new Option(m, m)));
    aiModelSel.value = s.model;
    if (s.error) aiBtn.title = s.error;
  } catch {
    // The scan reports its own error if Ollama is missing.
  }
}

function renderRows() {
  const sorted = [...events].sort((a, b) => {
    const av = a[sortKey] ?? (sortKey === 'closedAt' ? Number.MAX_SAFE_INTEGER : '');
    const bv = b[sortKey] ?? (sortKey === 'closedAt' ? Number.MAX_SAFE_INTEGER : '');
    return (av < bv ? -1 : av > bv ? 1 : 0) * sortDir;
  });
  document.querySelectorAll<HTMLTableCellElement>('thead th').forEach((th, i) => {
    const active = th.dataset.sort === sortKey && (sortKey !== 'openedAt' || i === 2);
    th.classList.toggle('sorted-asc', active && sortDir === 1);
    th.classList.toggle('sorted-desc', active && sortDir === -1);
  });
  rowsBody.replaceChildren(...sorted.map((ev) => {
    const tr = document.createElement('tr');
    tr.dataset.id = String(ev.id);
    if (ev.id === selectedId) tr.classList.add('selected');
    const v = verdicts.get(ev.id);
    if (v) tr.classList.add(`v-${v.verdict}`);
    const url = document.createElement('td');
    url.className = 'url';
    if (v?.verdict === 'unsafe') {
      const chip = document.createElement('span');
      chip.className = 'chip';
      chip.textContent = v.category || 'flagged';
      url.append(chip);
    }
    url.append(ev.url ?? '(unreadable)');
    const verdictLine = v ? `AI check: ${v.verdict === 'unsafe' ? 'NOT suitable for kids' : v.verdict === 'safe' ? 'looks fine' : 'not checked'}${v.reason ? ` - ${v.reason}` : ''}${v.source === 'rules' ? ' (rule)' : ''}` : '';
    url.title = [verdictLine, ev.title, ev.url, `${ev.browser}`].filter(Boolean).join('\n');
    const date = document.createElement('td');
    date.textContent = fmtDate(ev.openedAt);
    const opened = document.createElement('td');
    opened.textContent = fmtTime(ev.openedAt);
    const closed = document.createElement('td');
    if (ev.closedAt == null) {
      closed.textContent = 'still open';
      closed.className = 'open';
    } else {
      closed.textContent = sameDay(ev.openedAt, ev.closedAt) ? fmtTime(ev.closedAt) : `${fmtDate(ev.closedAt)} ${fmtTime(ev.closedAt)}`;
      closed.title = ev.closeReason ? REASONS[ev.closeReason] : '';
    }
    tr.append(url, date, opened, closed);
    tr.onclick = () => selectRow(ev);
    return tr;
  }));
  emptyEl.classList.toggle('hidden', sorted.length > 0);
  if (!sorted.length) emptyEl.textContent = 'No page visits for this user in this time window.';
}

document.querySelectorAll<HTMLTableCellElement>('thead th').forEach((th) => {
  th.onclick = () => {
    const key = th.dataset.sort as typeof sortKey;
    if (key === sortKey) sortDir = sortDir === 1 ? -1 : 1;
    else { sortKey = key; sortDir = key === 'url' ? 1 : -1; }
    renderRows();
  };
});

// ------------------------------------------------------------------ live pane

async function selectRow(ev: EventRow) {
  selectedId = ev.id;
  rowsBody.querySelectorAll('tr').forEach((tr) => tr.classList.toggle('selected', tr.dataset.id === String(ev.id)));
  if (!ev.url) return;
  await openLive(ev.url, false);
}

async function openLive(url: string, force: boolean) {
  liveUrl.value = url;
  externalBtn.disabled = false;
  try {
    const res = await api.openLive(url, force);
    if (!res.loaded) {
      pendingActionUrl = url;
      $<HTMLSpanElement>('actionreason').textContent = res.reason ?? 'action link';
      $<HTMLParagraphElement>('actionurl').textContent = url;
      guard.classList.remove('hidden');
      placeholder.classList.add('hidden');
      await api.setLiveVisible(false);
      return;
    }
    pendingActionUrl = null;
    guard.classList.add('hidden');
    placeholder.classList.add('hidden');
    syncLiveBounds();
  } catch (err) {
    setStatus(errMsg(err), true);
  }
}

$<HTMLButtonElement>('loadanyway').onclick = () => {
  if (pendingActionUrl) void openLive(pendingActionUrl, true);
};
externalBtn.onclick = () => { if (liveUrl.value) void api.openExternal(liveUrl.value); };

api.onLiveNavigated(({ url }) => { if (url && url !== 'about:blank') liveUrl.value = url; });
api.onLiveError(({ message }) => setStatus(`Live pane: page failed to load: ${message}`, true));

function syncLiveBounds() {
  const r = liveHost.getBoundingClientRect();
  void api.setLiveBounds({ x: r.left, y: r.top, width: r.width, height: r.height });
}
new ResizeObserver(syncLiveBounds).observe(liveHost);
window.addEventListener('resize', syncLiveBounds);

// ------------------------------------------------------------------ incognito toggle

async function refreshIncognito() {
  const id = currentAgent();
  const user = currentUser();
  const scope = scopeSel.value;
  incognitoLabel.textContent = scope === 'machine' ? 'Incognito (all users)' : `Incognito (${user ?? '-'})`;
  incognitoBox.disabled = true;
  incognitoState.textContent = '...';
  if (!id || !user) { incognitoState.textContent = '-'; return; }
  try {
    showIncognito(await api.getIncognito(id, user, scope));
  } catch (err) {
    incognitoState.textContent = 'unavailable';
    incognitoBox.title = errMsg(err);
  }
}

// Checked = incognito/InPrivate allowed. Unchecked = blocked by policy.
function showIncognito(s: IncognitoState) {
  incognitoBox.checked = !s.disabled;
  incognitoBox.disabled = false;
  incognitoBox.title = '';
  if (s.machineOverrides) {
    incognitoState.textContent = 'Blocked (machine)';
    incognitoBox.title = 'Blocked for everyone by the whole-machine policy, which overrides this user setting.';
  } else {
    incognitoState.textContent = s.disabled ? 'Blocked' : 'Allowed';
  }
}

incognitoBox.addEventListener('change', async () => {
  const id = currentAgent();
  const user = currentUser();
  if (!id || !user) return;
  const disable = !incognitoBox.checked;
  const scope = scopeSel.value;
  const who = scope === 'machine' ? 'every user on this machine' : user;
  incognitoBox.disabled = true;
  incognitoState.textContent = 'Saving...';
  try {
    const s = await api.setIncognito(id, user, scope, disable);
    showIncognito(s);
    setStatus(`Incognito/InPrivate ${s.disabled ? 'blocked' : 'allowed'} for ${who}. Takes effect when the browser restarts or reloads policies.`);
  } catch (err) {
    setStatus(errMsg(err), true);
    await refreshIncognito();
  }
});

// ------------------------------------------------------------------ wiring

machineSel.addEventListener('change', () => {
  localStorage.setItem('lastMachine', machineSel.value);
  void loadUsers();
});
userSel.addEventListener('change', () => {
  clearTable('Press Apply to load this user\'s log.');
  void refreshIncognito();
  if (liveBox.checked) void liveTick();
});
scopeSel.addEventListener('change', () => void refreshIncognito());
applyBtn.addEventListener('click', () => void applyFilters());

(function init() {
  const now = new Date();
  const start = new Date(now);
  start.setDate(start.getDate() - 1);
  start.setHours(0, 0, 0, 0);
  const end = new Date(now);
  end.setHours(23, 59, 59, 0);
  fromInput.value = toLocalInput(start);
  toInput.value = toLocalInput(end);
  void loadAiSettings();
  void loadAgents().catch((err) => setStatus(errMsg(err), true));
})();

export {};
