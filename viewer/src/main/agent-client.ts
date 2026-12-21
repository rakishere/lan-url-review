// HTTPS client for an agent's LAN API, with certificate pinning.
//
// Agents use self-signed certificates. Instead of trusting them system-wide, the viewer pins
// each agent's certificate: when you add an agent you type the SHA-256 fingerprint the
// installer printed; the viewer fetches the certificate (sending nothing), checks the
// fingerprint, and stores the certificate. Every later request trusts only that certificate,
// so the bearer token is never sent to anything else.
import { connect } from 'node:tls';
import { request } from 'node:https';
import type { PeerCertificate } from 'node:tls';

export interface AgentEndpoint {
  host: string;
  port: number;
  token: string;
  certPem: string;
  fingerprint: string;
}

export function normalizeFingerprint(fp: string): string {
  const hex = fp.replace(/[^0-9a-f]/gi, '').toUpperCase();
  if (hex.length !== 64) throw new Error('Fingerprint must be a SHA-256 fingerprint (64 hex digits).');
  return hex.match(/.{2}/g)!.join(':');
}

/** Fetches the agent's certificate without sending any request data. */
export function probeCertificate(host: string, port: number): Promise<{ fingerprint: string; pem: string }> {
  return new Promise((resolve, reject) => {
    const socket = connect({ host, port, rejectUnauthorized: false, timeout: 8000, servername: isIp(host) ? undefined : host }, () => {
      const cert: PeerCertificate = socket.getPeerCertificate();
      socket.end();
      if (!cert || !cert.raw) return reject(new Error('The agent did not present a certificate.'));
      const b64 = cert.raw.toString('base64').match(/.{1,64}/g)!.join('\n');
      resolve({ fingerprint: cert.fingerprint256, pem: `-----BEGIN CERTIFICATE-----\n${b64}\n-----END CERTIFICATE-----\n` });
    });
    socket.on('timeout', () => socket.destroy(new Error('Connection timed out.')));
    socket.on('error', (err) => reject(friendly(err)));
  });
}

export function callAgent<T>(ep: AgentEndpoint, method: 'GET' | 'PUT', path: string, body?: unknown): Promise<T> {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? undefined : JSON.stringify(body);
    const req = request({
      host: ep.host,
      port: ep.port,
      method,
      path,
      ca: ep.certPem,
      servername: isIp(ep.host) ? undefined : ep.host,
      // The pinned certificate is the only trust anchor; also require the exact fingerprint
      // (host names and IPs on a home LAN change, so the name is not checked).
      checkServerIdentity: (_host, cert) =>
        cert.fingerprint256 === ep.fingerprint ? undefined : new Error('Agent certificate does not match the pinned fingerprint.'),
      headers: {
        Authorization: `Bearer ${ep.token}`,
        Accept: 'application/json',
        ...(payload ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } : {}),
      },
      timeout: 20000,
    }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () => {
        let data: any = null;
        try {
          data = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : null;
        } catch {
          return reject(new Error(`Agent returned an unreadable response (HTTP ${res.statusCode}).`));
        }
        if (res.statusCode && res.statusCode >= 200 && res.statusCode < 300) resolve(data as T);
        else if (res.statusCode === 401) reject(new Error('The agent rejected the token (401). Check the token for this machine.'));
        else reject(new Error(data?.error ? `Agent: ${data.error}` : `Agent error HTTP ${res.statusCode}.`));
      });
    });
    req.on('timeout', () => req.destroy(new Error('The agent did not answer in time.')));
    req.on('error', (err) => reject(friendly(err)));
    req.end(payload);
  });
}

function isIp(host: string) {
  return /^\d{1,3}(\.\d{1,3}){3}$/.test(host) || host.includes(':');
}

function friendly(err: Error & { code?: string }): Error {
  switch (err.code) {
    case 'ECONNREFUSED': return new Error('Connection refused: the agent is not running or the port is wrong.');
    case 'ETIMEDOUT':
    case 'EHOSTUNREACH':
    case 'ENETUNREACH': return new Error('Cannot reach the agent on the network (is the machine on, and the firewall rule in place?).');
    case 'ENOTFOUND': return new Error('Host name not found on the network.');
    case 'ECONNRESET': return new Error('The agent closed the connection (is this viewer inside the agent\'s LAN subnet?).');
    default: return new Error(err.message);
  }
}
