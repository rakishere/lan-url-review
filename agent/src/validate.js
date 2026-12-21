// @ts-check
// Strict validation of events coming from the native host. Anything unexpected is dropped.

const BROWSERS = new Set(['edge', 'chrome', 'chromium']);
const TYPES = new Set(['hello', 'open', 'title', 'close', 'heartbeat', 'browser_quit']);
const REASONS = new Set(['closed', 'navigated', 'browser_quit']);
const ID_RE = /^[0-9a-f]{32}$/;
// Windows user names cannot contain these characters.
const USER_RE = /^[^\\/"[\]:|<>+=;,?*\x00-\x1f]{1,104}$/;
const MAX_URL = 8192;
const MAX_TITLE = 1024;
const MAX_FUTURE_MS = 24 * 3600 * 1000;
const MIN_TS = Date.UTC(2020, 0, 1);

/** @param {unknown} u */
export function validUser(u) {
  return typeof u === 'string' && USER_RE.test(u) && u.trim() === u;
}

/** @param {unknown} n */
const isTabId = (n) => Number.isInteger(n) && /** @type {number} */ (n) >= 0 && /** @type {number} */ (n) < 2 ** 31;

/** @param {unknown} url */
function validUrl(url) {
  if (typeof url !== 'string' || url.length > MAX_URL) return false;
  try {
    const u = new URL(url);
    return u.protocol === 'http:' || u.protocol === 'https:';
  } catch {
    return false;
  }
}

/**
 * @param {any} e
 * @returns {import('./db.js').IncomingEvent | null}
 */
export function validateEvent(e) {
  if (!e || typeof e !== 'object' || e.v !== 1) return null;
  if (!TYPES.has(e.type) || !BROWSERS.has(e.browser)) return null;
  if (typeof e.profileId !== 'string' || !ID_RE.test(e.profileId)) return null;
  if (typeof e.sessionId !== 'string' || !ID_RE.test(e.sessionId)) return null;
  if (!Number.isFinite(e.ts) || e.ts < MIN_TS || e.ts > Date.now() + MAX_FUTURE_MS) return null;

  /** @type {import('./db.js').IncomingEvent} */
  const out = { type: e.type, browser: e.browser, profileId: e.profileId, sessionId: e.sessionId, ts: Math.round(e.ts) };
  const title = typeof e.title === 'string' && e.title.length ? e.title.slice(0, MAX_TITLE) : undefined;

  switch (e.type) {
    case 'hello':
      if (!Array.isArray(e.openTabIds) || e.openTabIds.length > 10000 || !e.openTabIds.every(isTabId)) return null;
      out.openTabIds = e.openTabIds;
      break;
    case 'open':
      if (!isTabId(e.tabId) || !validUrl(e.url)) return null;
      Object.assign(out, { tabId: e.tabId, url: e.url, title });
      break;
    case 'title':
      if (!isTabId(e.tabId) || !validUrl(e.url) || !title) return null;
      Object.assign(out, { tabId: e.tabId, url: e.url, title });
      break;
    case 'close':
      if (!isTabId(e.tabId) || (e.reason !== undefined && !REASONS.has(e.reason))) return null;
      Object.assign(out, { tabId: e.tabId, reason: e.reason || 'closed' });
      break;
  }
  return out;
}
