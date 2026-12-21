// @ts-check
// Agent entry point. In production it runs at boot as a SYSTEM scheduled task.
//   node src/service.js [--config <path to agent.json>]
import { readFileSync, mkdirSync } from 'node:fs';
import { loadConfig, dataPaths } from './config.js';
import { initLog, log, safeError } from './log.js';
import { loadOrCreateKeys } from './keystore.js';
import { LogStore } from './db.js';
import { startIngestServer } from './ingest-server.js';
import { startApiServer } from './api-server.js';
import { RegistryClient } from './registry-client.js';
import { parseCidr, isPrivateSubnet, findLocalAddressInSubnet } from './net.js';

const BIND_RETRY_MS = 30000;
const PURGE_INTERVAL_MS = 3600000;

const { config, path: configPath } = loadConfig(process.argv.slice(2));
const paths = dataPaths(config);
mkdirSync(config.dataDir, { recursive: true });
initLog(paths.log);
log('info', `agent starting (config ${configPath}, node ${process.version} ${process.arch})`);

const readSecret = (/** @type {string} */ p) => readFileSync(p, 'utf8').trim();

const keys = loadOrCreateKeys(paths.dbKey);
const store = new LogStore(paths.db, keys);
const registry = new RegistryClient(config.registryServicePort, readSecret(paths.serviceSecret));
const ingest = startIngestServer(store, config.ingestPort);

// ------------------------------------------------------------------ LAN API binding

/** @type {{network: number, mask: number, bits: number} | null} */
let subnet = null;
if (!config.devLoopback) {
  if (!config.subnet) {
    log('error', 'no "subnet" in config: the LAN API stays off. Set it (e.g. "192.168.1.0/24") and restart.');
  } else {
    subnet = parseCidr(config.subnet);
    if (!isPrivateSubnet(subnet)) {
      log('error', `subnet ${config.subnet} is not a private (RFC 1918) range: the LAN API stays off.`);
      subnet = null;
    }
  }
}

/** @type {import('node:https').Server | null} */
let api = null;

function tryStartApi() {
  if (api) return;
  let bindAddress;
  if (config.devLoopback) {
    bindAddress = '127.0.0.1';
  } else {
    if (!subnet) return;
    bindAddress = findLocalAddressInSubnet(subnet);
    if (!bindAddress) {
      log('warn', `no local address in ${config.subnet} yet; retrying in ${BIND_RETRY_MS / 1000}s`);
      setTimeout(tryStartApi, BIND_RETRY_MS);
      return;
    }
  }
  const server = startApiServer({
    store,
    registry,
    token: readSecret(paths.apiToken),
    pfx: readFileSync(paths.tlsPfx),
    passphrase: readSecret(paths.tlsPass),
    bindAddress,
    port: config.apiPort,
    subnet,
    retentionDays: config.retentionDays,
  });
  server.on('error', (err) => {
    log('error', `api server: ${safeError(err)}; retrying in ${BIND_RETRY_MS / 1000}s`);
    api = null;
    setTimeout(tryStartApi, BIND_RETRY_MS);
  });
  api = server;
}
tryStartApi();

// If the LAN address changes (DHCP), rebind to the new one.
if (!config.devLoopback && subnet) {
  setInterval(() => {
    if (!api || !subnet) return;
    const addr = api.address();
    const current = addr && typeof addr === 'object' ? addr.address : null;
    const now = findLocalAddressInSubnet(subnet);
    if (now && now !== current) {
      log('info', 'LAN address changed; rebinding API');
      api.close();
      api = null;
      tryStartApi();
    }
  }, 60000).unref();
}

// ------------------------------------------------------------------ retention

function purge() {
  try {
    const n = store.purge(config.retentionDays);
    if (n) log('info', `retention: purged ${n} event(s) older than ${config.retentionDays} days`);
  } catch (err) {
    log('error', `retention: ${safeError(err)}`);
  }
}
purge();
setInterval(purge, PURGE_INTERVAL_MS).unref();

// ------------------------------------------------------------------ shutdown

function shutdown() {
  log('info', 'agent stopping');
  ingest.close();
  api?.close();
  store.close();
  process.exit(0);
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
process.on('uncaughtException', (err) => {
  log('error', `uncaught: ${safeError(err)}`);
  process.exit(1);
});
