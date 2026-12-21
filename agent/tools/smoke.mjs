// End-to-end smoke test for the agent (needs `npm run dev:setup` first, for the dev cert/token).
// Starts the agent on spare loopback ports with a temporary DB, drives the native host with
// fake extension messages, then checks the API: auth, pinned TLS, and opened/closed rows.
import { spawn } from 'node:child_process';
import { copyFileSync, mkdtempSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir, userInfo } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { connect } from 'node:tls';
import { request } from 'node:https';
import { request as httpRequest } from 'node:http';
import assert from 'node:assert/strict';

const agentDir = join(dirname(fileURLToPath(import.meta.url)), '..');
const dev = join(agentDir, '.devdata');
const tmp = mkdtempSync(join(tmpdir(), 'lur-smoke-'));
for (const f of ['api-token', 'service-secret', 'tls.pfx', 'tls.pass']) copyFileSync(join(dev, f), join(tmp, f));
const API_PORT = 57810, INGEST_PORT = 57811;
writeFileSync(join(tmp, 'agent.json'), JSON.stringify({ dataDir: '.', devLoopback: true, apiPort: API_PORT, ingestPort: INGEST_PORT, registryServicePort: 57812 }));
const token = readFileSync(join(dev, 'api-token'), 'utf8').trim();
const expectedFp = readFileSync(join(dev, 'tls.fingerprint'), 'utf8').trim();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const agent = spawn(process.execPath, [join(agentDir, 'src', 'service.js'), '--config', join(tmp, 'agent.json')], { stdio: 'inherit' });
let ok = false;
try {
  await sleep(2500);

  // ---- drive the native host like the browser does
  const host = spawn(process.execPath, [join(agentDir, 'native-host', 'host.js')], {
    env: { ...process.env, LUR_INGEST_PORT: String(INGEST_PORT), LOCALAPPDATA: tmp },
    stdio: ['pipe', 'pipe', 'inherit'],
  });
  const id = { v: 1, browser: 'edge', profileId: 'a'.repeat(32), sessionId: 'b'.repeat(32) };
  const send = (m) => {
    const body = Buffer.from(JSON.stringify({ ...id, ...m }));
    const len = Buffer.alloc(4);
    len.writeUInt32LE(body.length);
    host.stdin.write(Buffer.concat([len, body]));
  };
  const t0 = Date.now() - 60000;
  send({ type: 'hello', ts: t0, openTabIds: [1, 2] });
  send({ type: 'open', tabId: 1, url: 'https://example.com/a?token=secret', ts: t0 + 1000 });
  send({ type: 'open', tabId: 1, url: 'https://example.com/a?token=secret', ts: t0 + 1500 }); // duplicate: ignored
  send({ type: 'title', tabId: 1, url: 'https://example.com/a?token=secret', title: 'Page A', ts: t0 + 1600 });
  send({ type: 'open', tabId: 1, url: 'https://example.com/b', ts: t0 + 5000 });            // closes A as navigated
  send({ type: 'open', tabId: 2, url: 'https://example.org/c', ts: t0 + 6000 });
  send({ type: 'close', tabId: 2, reason: 'closed', ts: t0 + 9000 });                        // closes C
  send({ type: 'open', tabId: 3, url: 'javascript:alert(1)', ts: t0 + 9500 });               // invalid: dropped
  await sleep(800);
  host.stdin.end();                                                                          // browser quit: closes B
  await new Promise((r) => host.on('exit', r));

  // ---- probe the cert without sending anything, then pin it (what the viewer does)
  const pem = await new Promise((resolve, reject) => {
    const s = connect({ host: '127.0.0.1', port: API_PORT, rejectUnauthorized: false }, () => {
      const c = s.getPeerCertificate();
      s.end();
      assert.equal(c.fingerprint256, expectedFp, 'fingerprint matches dev-setup output');
      resolve(`-----BEGIN CERTIFICATE-----\n${c.raw.toString('base64').match(/.{1,64}/g).join('\n')}\n-----END CERTIFICATE-----\n`);
    });
    s.on('error', reject);
  });
  const api = (path, auth = true) => new Promise((resolve, reject) => {
    const req = request({
      host: '127.0.0.1', port: API_PORT, path, ca: pem,
      checkServerIdentity: (_h, cert) => (cert.fingerprint256 === expectedFp ? undefined : new Error('pin mismatch')),
      headers: auth ? { Authorization: `Bearer ${token}` } : {},
    }, (res) => {
      let d = '';
      res.on('data', (c) => (d += c));
      res.on('end', () => resolve({ status: res.statusCode, body: d ? JSON.parse(d) : null }));
    });
    req.on('error', reject);
    req.end();
  });

  assert.equal((await api('/api/v1/info', false)).status, 401, 'no token -> 401');
  const info = await api('/api/v1/info');
  assert.equal(info.status, 200);

  const users = await api('/api/v1/users');
  const me = userInfo().username;
  assert.ok(users.body.users.some((u) => u.name === me), 'user listed');
  assert.equal(users.body.registryAvailable, false, 'registry service not running in smoke test');

  const ev = await api(`/api/v1/events?user=${encodeURIComponent(me)}&from=${t0 - 1000}&to=${Date.now()}`);
  assert.equal(ev.status, 200);
  const rows = ev.body.events.sort((a, b) => a.openedAt - b.openedAt);
  console.table(rows.map((r) => ({ url: r.url, title: r.title, opened: r.openedAt - t0, closed: r.closedAt && r.closedAt - t0, reason: r.closeReason })));
  assert.equal(rows.length, 3);
  assert.deepEqual([rows[0].url, rows[0].title, rows[0].closedAt - t0, rows[0].closeReason], ['https://example.com/a?token=secret', 'Page A', 5000, 'navigated']);
  assert.deepEqual([rows[1].url, rows[1].closeReason], ['https://example.com/b', 'browser_quit']);
  assert.deepEqual([rows[2].url, rows[2].closedAt - t0, rows[2].closeReason], ['https://example.org/c', 9000, 'closed']);

  // ---- URLs are encrypted at rest
  const raw = readFileSync(join(tmp, 'events.db'));
  const wal = (() => { try { return readFileSync(join(tmp, 'events.db-wal')); } catch { return Buffer.alloc(0); } })();
  assert.ok(!raw.includes('example.com') && !wal.includes('example.com'), 'no plaintext URL in DB files');

  // ---- ingest refuses browser-originated requests
  const status = await new Promise((resolve) => {
    const req = httpRequest({ host: '127.0.0.1', port: INGEST_PORT, path: '/v1/events', method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-LUR-Ingest': '1', Origin: 'https://evil.example' } }, (res) => { res.resume(); resolve(res.statusCode); });
    req.end('{}');
  });
  assert.equal(status, 403, 'ingest rejects Origin header');

  ok = true;
  console.log('\nSMOKE TEST PASSED');
} finally {
  agent.kill();
  await sleep(500);
  rmSync(tmp, { recursive: true, force: true });
  if (!ok) process.exitCode = 1;
}
