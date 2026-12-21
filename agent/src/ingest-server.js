// @ts-check
// Loopback-only endpoint that receives events from the native messaging host.
//
// It listens on 127.0.0.1 only, and rejects anything that looks like a browser request
// (an Origin header, or a missing custom header, which a web page cannot send without a
// CORS preflight that this server never approves). Web pages therefore cannot inject events.
import { createServer } from 'node:http';
import { isLoopback } from './net.js';
import { readJson, sendJson } from './http-util.js';
import { validateEvent, validUser } from './validate.js';
import { log, safeError } from './log.js';

const MAX_BODY = 1024 * 1024;
const MAX_EVENTS = 500;

/**
 * @param {import('./db.js').LogStore} store
 * @param {number} port
 */
export function startIngestServer(store, port) {
  const server = createServer(async (req, res) => {
    try {
      if (!isLoopback(req.socket.remoteAddress)) return sendJson(res, 403, { error: 'forbidden' });
      if (req.headers.origin || req.headers['x-lur-ingest'] !== '1') return sendJson(res, 403, { error: 'forbidden' });
      if (req.method !== 'POST' || req.url !== '/v1/events') return sendJson(res, 404, { error: 'not found' });
      if (!String(req.headers['content-type'] || '').startsWith('application/json')) return sendJson(res, 415, { error: 'json only' });

      const body = await readJson(req, MAX_BODY);
      if (!body || !validUser(body.user) || !Array.isArray(body.events) || body.events.length > MAX_EVENTS) {
        return sendJson(res, 400, { error: 'bad request' });
      }
      const events = body.events.map(validateEvent).filter((e) => e !== null);
      const dropped = body.events.length - events.length;
      if (events.length) store.applyEvents(body.user, events);
      if (dropped) log('warn', `ingest: dropped ${dropped} invalid event(s)`);
      sendJson(res, 200, { accepted: events.length, dropped });
    } catch (err) {
      const status = /** @type {any} */ (err).status || 500;
      if (status === 500) log('error', `ingest: ${safeError(err)}`);
      if (!res.headersSent) sendJson(res, status, { error: status === 500 ? 'internal error' : safeError(err) });
    }
  });
  server.headersTimeout = 10000;
  server.requestTimeout = 15000;
  const listen = () => server.listen(port, '127.0.0.1', () => log('info', `ingest listening on 127.0.0.1:${port}`));
  server.on('error', (err) => {
    // Port taken (for example, another agent instance): keep retrying instead of giving up.
    log('error', `ingest server: ${safeError(err)}; retrying in 30s`);
    setTimeout(listen, 30000).unref();
  });
  listen();
  return server;
}
