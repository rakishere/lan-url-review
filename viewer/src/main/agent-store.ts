// Saved agent endpoints, in the viewer's user-data folder. Tokens are encrypted with
// Electron safeStorage (Windows DPAPI for the signed-in user).
import { app, safeStorage } from 'electron';
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { AgentEndpoint } from './agent-client';

interface StoredAgent {
  id: string;
  name: string;
  host: string;
  port: number;
  tokenEnc: string;
  certPem: string;
  fingerprint: string;
}

export interface AgentSummary {
  id: string;
  name: string;
  host: string;
  port: number;
  fingerprint: string;
}

const file = () => join(app.getPath('userData'), 'agents.json');

function readAll(): StoredAgent[] {
  if (!existsSync(file())) return [];
  try {
    return JSON.parse(readFileSync(file(), 'utf8'));
  } catch {
    return [];
  }
}

function writeAll(agents: StoredAgent[]) {
  writeFileSync(file(), JSON.stringify(agents, null, 2), { mode: 0o600 });
}

export function listAgents(): AgentSummary[] {
  return readAll().map(({ id, name, host, port, fingerprint }) => ({ id, name, host, port, fingerprint }));
}

export async function addAgent(a: { name: string; host: string; port: number; token: string; certPem: string; fingerprint: string }): Promise<AgentSummary> {
  if (!(await safeStorage.isAsyncEncryptionAvailable())) throw new Error('Secure storage is not available on this machine; the token cannot be saved safely.');
  const stored: StoredAgent = {
    id: randomUUID(),
    name: a.name,
    host: a.host,
    port: a.port,
    tokenEnc: (await safeStorage.encryptStringAsync(a.token)).toString('base64'),
    certPem: a.certPem,
    fingerprint: a.fingerprint,
  };
  writeAll([...readAll(), stored]);
  return { id: stored.id, name: stored.name, host: stored.host, port: stored.port, fingerprint: stored.fingerprint };
}

export function removeAgent(id: string) {
  writeAll(readAll().filter((a) => a.id !== id));
}

export async function endpointFor(id: string): Promise<AgentEndpoint> {
  const all = readAll();
  const a = all.find((x) => x.id === id);
  if (!a) throw new Error('Unknown machine.');
  const { result: token, shouldReEncrypt } = await safeStorage.decryptStringAsync(Buffer.from(a.tokenEnc, 'base64'));
  if (shouldReEncrypt) {
    a.tokenEnc = (await safeStorage.encryptStringAsync(token)).toString('base64');
    writeAll(all);
  }
  return { host: a.host, port: a.port, token, certPem: a.certPem, fingerprint: a.fingerprint };
}
