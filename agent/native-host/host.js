// @ts-check
// Native messaging host. Edge/Chrome start it (as the signed-in Windows user) when the
// extension connects. It reads length-prefixed JSON messages from stdin, adds the Windows
// user name, and forwards them to the agent's loopback ingest endpoint.
//
// - Heartbeat every 60 s while the browser is running, so the agent knows when a browser
//   died without a clean exit.
// - When the browser closes the pipe (browser exit), sends "browser_quit" and exits.
// - If the agent is unreachable, events are spooled to %LOCALAPPDATA%\LanUrlReview and
//   resent later. The spool belongs to the same user whose browsing it records.
//
// stdout is reserved for the native messaging protocol: nothing else may write to it.
import { userInfo } from 'node:os';
import { request } from 'node:http';
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, unlinkSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

console.log = console.error;

const here = dirname(fileURLToPath(import.meta.url));
const hostConfig = (() => {
  try {
    return JSON.parse(readFileSync(join(here, 'host-config.json'), 'utf8'));
  } catch {
    return {};
  }
})();
const INGEST_PORT = Number(process.env.LUR_INGEST_PORT) || Number(hostConfig.ingestPort) || 47811;
const MAX_MESSAGE = 1024 * 1024;
const BATCH_MS = 300;
const BATCH_MAX = 200;
const HEARTBEAT_MS = 60000;
const SPOOL_MAX_BYTES = 5 * 1024 * 1024;
const SPOOL_DIR = join(process.env.LOCALAPPDATA || here, 'LanUrlReview');
const SPOOL_FILE = join(SPOOL_DIR, `spool-${process.pid}.jsonl`);
const USER = userInfo().username;

/** @type {any[]} */
let pending = [];
/** @type {{v: number, browser: string, profileId: string, sessionId: string} | null} */
let identity = null;
let sending = false;
/** @type {ReturnType<typeof setTimeout> | null} */
let batchTimer = null;

// ------------------------------------------------------------------ stdin protocol

let buf = Buffer.alloc(0);
process.stdin.on('data', (chunk) => {
  buf = Buffer.concat([buf, chunk]);
  while (buf.length >= 4) {
    const len = buf.readUInt32LE(0);
    if (len > MAX_MESSAGE) {
      // Unreasonable size: the stream is out of sync. Exit and let the browser restart us.
      process.exit(1);
    }
    if (buf.length < 4 + len) break;
    const body = buf.subarray(4, 4 + len).toString('utf8');
    buf = buf.subarray(4 + len);
    try {
      onMessage(JSON.parse(body));
    } catch {
      // Ignore malformed message.
    }
  }
});

process.stdin.on('end', async () => {
  // The browser closed the pipe: it is exiting (or the extension was disabled/reloaded).
  if (identity) pending.push({ ...identity, type: 'browser_quit', ts: Date.now() });
  await flush(true);
  process.exit(0);
});

/** @param {any} msg */
function onMessage(msg) {
  if (!msg || typeof msg !== 'object') return;
  if (msg.type === 'hello') {
    identity = { v: msg.v, browser: msg.browser, profileId: msg.profileId, sessionId: msg.sessionId };
  }
  pending.push(msg);
  if (pending.length >= BATCH_MAX) void flush();
  else if (!batchTimer) batchTimer = setTimeout(() => void flush(), BATCH_MS);
}

setInterval(() => {
  if (identity) onMessage({ ...identity, type: 'heartbeat', ts: Date.now() });
}, HEARTBEAT_MS);

// ------------------------------------------------------------------ forwarding

/** @param {any[]} events */
function post(events) {
  return new Promise((resolve) => {
    const body = JSON.stringify({ user: USER, events });
    const req = request({
      host: '127.0.0.1',
      port: INGEST_PORT,
      path: '/v1/events',
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body), 'X-LUR-Ingest': '1' },
      timeout: 5000,
    }, (res) => {
      res.resume();
      // 4xx means the agent saw the request and rejected the data: do not retry it.
      resolve(res.statusCode !== undefined && res.statusCode < 500);
    });
    req.on('timeout', () => req.destroy());
    req.on('error', () => resolve(false));
    req.end(body);
  });
}

/** @param {boolean} [final] */
async function flush(final = false) {
  if (batchTimer) {
    clearTimeout(batchTimer);
    batchTimer = null;
  }
  if (sending && !final) return;
  sending = true;
  try {
    while (pending.length) {
      const batch = pending.slice(0, BATCH_MAX);
      if (await post(batch)) {
        pending = pending.slice(batch.length);
      } else {
        spool(pending);
        pending = [];
        return;
      }
    }
    await drainSpool();
  } finally {
    sending = false;
  }
}

/** @param {any[]} events */
function spool(events) {
  try {
    mkdirSync(SPOOL_DIR, { recursive: true });
    if (existsSync(SPOOL_FILE) && statSync(SPOOL_FILE).size > SPOOL_MAX_BYTES) return; // full: drop
    appendFileSync(SPOOL_FILE, events.map((e) => JSON.stringify(e)).join('\n') + '\n');
  } catch {
    // Nowhere to keep it.
  }
}

/** Sends spool files from this and earlier host processes (claims each by renaming it). */
async function drainSpool() {
  if (!existsSync(SPOOL_DIR)) return;
  for (const name of readdirSync(SPOOL_DIR)) {
    if (!/^spool-\d+\.jsonl$/.test(name)) continue;
    const src = join(SPOOL_DIR, name);
    const claimed = join(SPOOL_DIR, `claimed-${process.pid}-${name}`);
    try {
      renameSync(src, claimed);
    } catch {
      continue; // another host process owns it right now
    }
    const lines = readFileSync(claimed, 'utf8').split('\n').filter(Boolean);
    const events = lines.map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
    let ok = true;
    for (let i = 0; i < events.length && ok; i += BATCH_MAX) ok = await post(events.slice(i, i + BATCH_MAX));
    if (ok) unlinkSync(claimed);
    else renameSync(claimed, src);
    if (!ok) return;
  }
}

// Retry spooled events periodically, even when the browser is idle.
setInterval(() => { if (!sending) void flush(); }, 60000);
void flush();
