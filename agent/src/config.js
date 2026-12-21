// @ts-check
import { readFileSync, existsSync } from 'node:fs';
import { join, resolve, dirname } from 'node:path';

export const AGENT_VERSION = '1.0.0';

/**
 * @typedef {object} AgentConfig
 * @property {string} dataDir           Folder for the DB, keys, token and cert (admin/SYSTEM only ACL).
 * @property {string | null} subnet     LAN subnet in CIDR form, e.g. "192.168.1.0/24". The API binds to
 *                                      this machine's address inside it and only accepts clients from it.
 * @property {number} apiPort           HTTPS API port (LAN).
 * @property {number} ingestPort        Loopback-only port the native host posts events to.
 * @property {number} registryServicePort Loopback port of the elevated registry service.
 * @property {number} retentionDays     Events older than this are purged. 0 disables purging.
 * @property {boolean} devLoopback      Development only: bind the API to 127.0.0.1 instead of the LAN.
 */

/** @type {AgentConfig} */
const DEFAULTS = {
  dataDir: 'C:\\ProgramData\\LanUrlReview',
  subnet: null,
  apiPort: 47810,
  ingestPort: 47811,
  registryServicePort: 47812,
  retentionDays: 90,
  devLoopback: false,
};

/** @param {string[]} argv */
export function loadConfig(argv) {
  const i = argv.indexOf('--config');
  const path = i >= 0 && argv[i + 1]
    ? resolve(argv[i + 1])
    : process.env.LUR_CONFIG || join(DEFAULTS.dataDir, 'agent.json');
  /** @type {Partial<AgentConfig>} */
  let fromFile = {};
  if (existsSync(path)) fromFile = JSON.parse(readFileSync(path, 'utf8'));
  const cfg = { ...DEFAULTS, ...fromFile };
  // A relative dataDir is relative to the config file.
  cfg.dataDir = resolve(dirname(path), cfg.dataDir);
  for (const k of /** @type {const} */ (['apiPort', 'ingestPort', 'registryServicePort'])) {
    if (!Number.isInteger(cfg[k]) || cfg[k] < 1 || cfg[k] > 65535) throw new Error(`config: invalid ${k}`);
  }
  if (!Number.isInteger(cfg.retentionDays) || cfg.retentionDays < 0) throw new Error('config: invalid retentionDays');
  return { config: cfg, path };
}

/** @param {AgentConfig} cfg */
export function dataPaths(cfg) {
  return {
    db: join(cfg.dataDir, 'events.db'),
    dbKey: join(cfg.dataDir, 'db.key.dpapi'),
    apiToken: join(cfg.dataDir, 'api-token'),
    serviceSecret: join(cfg.dataDir, 'service-secret'),
    tlsPfx: join(cfg.dataDir, 'tls.pfx'),
    tlsPass: join(cfg.dataDir, 'tls.pass'),
    log: join(cfg.dataDir, 'agent.log'),
  };
}
