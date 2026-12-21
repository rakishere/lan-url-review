// @ts-check
// LAN URL Review - MV3 background service worker.
//
// Captures top-frame navigations and tab lifecycle, then sends each event to the
// native messaging host. This extension never hides itself: the toolbar badge,
// tooltip and popup always say that browsing is logged.
//
// Event model (the agent applies it, the extension only reports facts):
//   open  - a tab committed a new http(s) URL (closes that tab's previous row as "navigated")
//   title - the page title became known for the tab's current URL
//   close - the tab was removed (reason "closed") or replaced
//   hello - sent on every (re)connect with the open tab ids, so the agent can close
//           rows left open by a crash, shutdown or browser restart ("browser_quit")

const HOST_NAME = 'com.lanurlreview.host';
const PROTOCOL_VERSION = 1;
const MAX_QUEUE = 2000;
const MAX_URL_LENGTH = 8192;

/** @type {chrome.runtime.Port | null} */
let port = null;
/** @type {object[]} */
const queue = [];
let reconnectDelayMs = 1000;
/** @type {ReturnType<typeof setTimeout> | null} */
let reconnectTimer = null;
let connected = false;

/** @type {{browser: string, profileId: string, sessionId: string} | null} */
let identity = null;
const ready = loadIdentity();

// ---------------------------------------------------------------- identity

function detectBrowser() {
  /** @type {any} */
  const nav = navigator;
  const brands = (nav.userAgentData && nav.userAgentData.brands) || [];
  const names = brands.map((/** @type {{brand: string}} */ b) => b.brand);
  if (names.includes('Microsoft Edge')) return 'edge';
  if (names.includes('Google Chrome')) return 'chrome';
  if (/Edg\//.test(navigator.userAgent)) return 'edge';
  return 'chromium';
}

function randomId() {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

async function loadIdentity() {
  // profileId: stable per browser profile. sessionId: new per browser start
  // (storage.session is cleared when the browser exits, kept across worker restarts).
  const local = await chrome.storage.local.get('profileId');
  let profileId = local.profileId;
  if (!profileId) {
    profileId = randomId();
    await chrome.storage.local.set({ profileId });
  }
  const session = await chrome.storage.session.get('sessionId');
  let sessionId = session.sessionId;
  if (!sessionId) {
    sessionId = randomId();
    await chrome.storage.session.set({ sessionId });
  }
  identity = { browser: detectBrowser(), profileId, sessionId };
  await showLoggingBadge();
  connect();
}

// ---------------------------------------------------------------- transparency

async function showLoggingBadge() {
  await chrome.action.setBadgeText({ text: 'LOG' });
  await chrome.action.setBadgeBackgroundColor({ color: '#b45309' });
  await chrome.action.setTitle({ title: 'Browsing on this PC is logged' });
}

async function setStatus(/** @type {boolean} */ ok) {
  // The badge never disappears; it only signals whether the log host is reachable.
  await chrome.storage.session.set({ hostConnected: ok });
  await chrome.action.setBadgeBackgroundColor({ color: ok ? '#b45309' : '#6b7280' });
}

// ---------------------------------------------------------------- native port

function connect() {
  if (port || !identity) return;
  try {
    port = chrome.runtime.connectNative(HOST_NAME);
  } catch {
    port = null;
    scheduleReconnect();
    return;
  }
  port.onDisconnect.addListener(() => {
    // Reading lastError marks it handled. The message never contains URLs.
    const err = chrome.runtime.lastError;
    if (err) console.warn('[url-review] native host disconnected:', err.message);
    port = null;
    connected = false;
    void setStatus(false);
    scheduleReconnect();
  });
  connected = true;
  reconnectDelayMs = 1000;
  void setStatus(true);
  void sendHello();
}

function scheduleReconnect() {
  if (reconnectTimer) return;
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    connect();
  }, reconnectDelayMs);
  reconnectDelayMs = Math.min(reconnectDelayMs * 2, 60000);
}

async function sendHello() {
  const tabs = await chrome.tabs.query({});
  const openTabIds = tabs.map((t) => t.id).filter((id) => typeof id === 'number');
  // hello goes first so the agent learns the session before any queued events.
  post({ type: 'hello', ts: Date.now(), openTabIds }, true);
  flush();
}

/**
 * @param {Record<string, unknown>} event
 * @param {boolean} [front]
 */
function post(event, front = false) {
  if (!identity) return;
  const msg = { v: PROTOCOL_VERSION, ...identity, ...event };
  if (front) queue.unshift(msg);
  else queue.push(msg);
  if (queue.length > MAX_QUEUE) queue.splice(0, queue.length - MAX_QUEUE);
  flush();
}

function flush() {
  if (!port || !connected) {
    connect();
    return;
  }
  while (queue.length && port) {
    const msg = queue[0];
    try {
      port.postMessage(msg);
      queue.shift();
    } catch {
      port = null;
      connected = false;
      scheduleReconnect();
      return;
    }
  }
}

// ---------------------------------------------------------------- capture

/** @param {string | undefined} url */
function isLoggable(url) {
  return typeof url === 'string' && /^https?:\/\//i.test(url) && url.length <= MAX_URL_LENGTH;
}

/**
 * @param {number} tabId
 * @param {string} url
 * @param {number} ts
 */
async function reportOpen(tabId, url, ts) {
  await ready;
  let title;
  try {
    const tab = await chrome.tabs.get(tabId);
    if (tab.url === url && tab.title && tab.title !== url) title = tab.title;
  } catch {
    // Tab already gone; the open still counts.
  }
  post({ type: 'open', tabId, url, title, ts: Math.round(ts) });
}

// Full navigations (top frame only). Prerendered documents are not visible yet: skip
// them; their activation is reported by tabs.onUpdated below.
chrome.webNavigation.onCommitted.addListener((d) => {
  /** @type {any} */
  const details = d;
  if (d.frameId !== 0 || !isLoggable(d.url)) return;
  if (details.documentLifecycle && details.documentLifecycle !== 'active') return;
  void reportOpen(d.tabId, d.url, d.timeStamp);
});

// Single-page-app navigations (history.pushState). The agent ignores repeats of the
// same URL for the same tab, so overlap with onUpdated is harmless.
chrome.webNavigation.onHistoryStateUpdated.addListener((d) => {
  if (d.frameId !== 0 || !isLoggable(d.url)) return;
  void reportOpen(d.tabId, d.url, d.timeStamp);
});

chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  if (changeInfo.url && isLoggable(changeInfo.url)) {
    void reportOpen(tabId, changeInfo.url, Date.now());
  }
  if (changeInfo.title && isLoggable(tab.url) && changeInfo.title !== tab.url) {
    void ready.then(() => post({ type: 'title', tabId, url: tab.url, title: changeInfo.title, ts: Date.now() }));
  }
});

chrome.tabs.onRemoved.addListener((tabId) => {
  void ready.then(() => post({ type: 'close', tabId, reason: 'closed', ts: Date.now() }));
});

chrome.tabs.onReplaced.addListener((_addedTabId, removedTabId) => {
  void ready.then(() => post({ type: 'close', tabId: removedTabId, reason: 'navigated', ts: Date.now() }));
});

chrome.runtime.onStartup.addListener(() => void ready);
chrome.runtime.onInstalled.addListener(() => void ready);

// Popup asks for the connection state.
chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (message && message.type === 'status') {
    sendResponse({ connected, queued: queue.length });
  }
  return false;
});
