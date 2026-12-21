// @ts-check
// LAN API: HTTPS, bearer token, bound to this machine's address inside the configured
// private subnet, and accepting clients from that subnet only.
//
// GET  /api/v1/info
// GET  /api/v1/users
// GET  /api/v1/events?user=&from=&to=&limit=     from/to: UTC epoch ms
// GET  /api/v1/incognito?user=&scope=user|machine
// PUT  /api/v1/incognito   {user, scope, disabled}
import { createServer } from 'node:https';
import { hostname } from 'node:os';
import { readJson, sendJson, secretEquals } from './http-util.js';
import { ipInSubnet, isLoopback } from './net.js';
import { validUser } from './validate.js';
import { log, safeError } from './log.js';
import { AGENT_VERSION } from './config.js';

const MAX_LIMIT = 10000;
const DEFAULT_LIMIT = 5000;
const FAIL_WINDOW_MS = 60000;
const MAX_FAILS = 10;

/**
 * @param {object} opts
 * @param {import('./db.js').LogStore} opts.store
 * @param {import('./registry-client.js').RegistryClient} opts.registry
 * @param {string} opts.token
 * @param {Buffer} opts.pfx
 * @param {string} opts.passphrase
 * @param {string} opts.bindAddress
 * @param {number} opts.port
 * @param {{network: number, mask: number} | null} opts.subnet   null only in dev loopback mode
 * @param {number} opts.retentionDays
 */
export function startApiServer(opts) {
  /** @type {Map<string, {count: number, resetAt: number}>} */
  const failures = new Map();

  const clientAllowed = (/** @type {string | undefined} */ ip) =>
    !!ip && (opts.subnet ? ipInSubnet(ip, opts.subnet) : isLoopback(ip));

  const server = createServer({ pfx: opts.pfx, passphrase: opts.passphrase, minVersion: 'TLSv1.2' }, async (req, res) => {
    const ip = req.socket.remoteAddress;
    try {
      if (!clientAllowed(ip)) {
        req.socket.destroy();
        return;
      }
      const ipKey = String(ip);
      const f = failures.get(ipKey);
      if (f && f.resetAt > Date.now() && f.count >= MAX_FAILS) return sendJson(res, 429, { error: 'too many failed attempts' });

      const auth = String(req.headers.authorization || '');
      const presented = auth.startsWith('Bearer ') ? auth.slice(7).trim() : '';
      if (!presented || !secretEquals(presented, opts.token)) {
        const entry = f && f.resetAt > Date.now() ? f : { count: 0, resetAt: Date.now() + FAIL_WINDOW_MS };
        entry.count++;
        failures.set(ipKey, entry);
        log('warn', `api: rejected unauthenticated request from ${ipKey}`);
        return sendJson(res, 401, { error: 'unauthorized' });
      }
      failures.delete(ipKey);

      const url = new URL(req.url || '/', 'https://agent');
      const route = `${req.method} ${url.pathname}`;
      switch (route) {
        case 'GET /api/v1/info':
          return sendJson(res, 200, {
            machine: hostname(),
            agentVersion: AGENT_VERSION,
            retentionDays: opts.retentionDays,
            serverTime: Date.now(),
          });

        case 'GET /api/v1/users': {
          const logged = opts.store.listUsers();
          /** @type {Map<string, any>} */
          const byName = new Map(logged.map((u) => [u.name.toLowerCase(), { ...u, hasProfile: null, hiveLoaded: null }]));
          let registryAvailable = true;
          try {
            const { users } = await opts.registry.users();
            for (const p of users) {
              const k = String(p.name).toLowerCase();
              const existing = byName.get(k);
              if (existing) Object.assign(existing, { hasProfile: true, hiveLoaded: p.hiveLoaded });
              else byName.set(k, { name: p.name, eventCount: 0, firstSeen: null, lastSeen: null, hasProfile: true, hiveLoaded: p.hiveLoaded });
            }
          } catch {
            registryAvailable = false;
          }
          const users = [...byName.values()].sort((a, b) => a.name.localeCompare(b.name));
          return sendJson(res, 200, { users, registryAvailable });
        }

        case 'GET /api/v1/events': {
          const user = url.searchParams.get('user');
          const from = Number(url.searchParams.get('from'));
          const to = Number(url.searchParams.get('to'));
          const limit = Math.min(Number(url.searchParams.get('limit')) || DEFAULT_LIMIT, MAX_LIMIT);
          if (!validUser(user) || !Number.isFinite(from) || !Number.isFinite(to) || from > to || limit < 1) {
            return sendJson(res, 400, { error: 'need user, from and to (UTC epoch ms), from <= to' });
          }
          const events = opts.store.queryEvents(/** @type {string} */ (user), from, to, limit);
          return sendJson(res, 200, { events, truncated: events.length === limit });
        }

        case 'GET /api/v1/incognito': {
          const user = url.searchParams.get('user');
          const scope = url.searchParams.get('scope') || 'user';
          if (!validUser(user) || (scope !== 'user' && scope !== 'machine')) return sendJson(res, 400, { error: 'bad request' });
          return sendJson(res, 200, await opts.registry.getIncognito(/** @type {string} */ (user), scope));
        }

        case 'PUT /api/v1/incognito': {
          const body = await readJson(req, 4096);
          if (!body || !validUser(body.user) || (body.scope !== 'user' && body.scope !== 'machine') || typeof body.disabled !== 'boolean') {
            return sendJson(res, 400, { error: 'need user, scope (user|machine) and disabled (boolean)' });
          }
          const state = await opts.registry.setIncognito(body.user, body.scope, body.disabled);
          log('info', `api: incognito ${body.disabled ? 'disabled' : 'enabled'} scope=${body.scope} user=${body.user} by ${ipKey}`);
          return sendJson(res, 200, state);
        }

        default:
          return sendJson(res, 404, { error: 'not found' });
      }
    } catch (err) {
      const status = /** @type {any} */ (err).status || 500;
      if (status >= 500) log('error', `api: ${safeError(err)}`);
      if (!res.headersSent) sendJson(res, status, { error: status === 500 ? 'internal error' : safeError(err) });
    }
  });

  server.headersTimeout = 10000;
  server.requestTimeout = 30000;
  server.on('tlsClientError', () => { /* bad handshakes are expected noise */ });
  server.listen(opts.port, opts.bindAddress, () => log('info', `api listening on https://${opts.bindAddress}:${opts.port}`));
  return server;
}
