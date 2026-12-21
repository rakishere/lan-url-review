// @ts-check
// At-rest encryption for the log store.
//
// A random 256-bit master key is wrapped with Windows DPAPI (CurrentUser scope of the
// account the agent runs as; in production that is SYSTEM, so only SYSTEM can unwrap it).
// The wrapped key sits in the data folder, whose ACL allows only SYSTEM and Administrators.
// URL and title columns are encrypted with AES-256-GCM. A separate HMAC key gives a
// keyed hash of the URL so the agent can compare URLs without decrypting them.
import { randomBytes, createCipheriv, createDecipheriv, createHmac, hkdfSync } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';

const POWERSHELL = join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');

/**
 * @param {'Protect' | 'Unprotect'} op
 * @param {Buffer} data
 */
function dpapi(op, data) {
  // Data goes through stdin, never the command line.
  const script = [
    'Add-Type -AssemblyName System.Security',
    '$in = [Convert]::FromBase64String([Console]::In.ReadToEnd().Trim())',
    `$out = [Security.Cryptography.ProtectedData]::${op}($in, $null, [Security.Cryptography.DataProtectionScope]::CurrentUser)`,
    '[Console]::Out.Write([Convert]::ToBase64String($out))',
  ].join('; ');
  const out = execFileSync(POWERSHELL, ['-NoProfile', '-NonInteractive', '-Command', script], {
    input: data.toString('base64'),
    windowsHide: true,
    maxBuffer: 1024 * 1024,
  });
  return Buffer.from(out.toString('utf8').trim(), 'base64');
}

/** @param {string} wrappedKeyPath */
export function loadOrCreateKeys(wrappedKeyPath) {
  let master;
  if (existsSync(wrappedKeyPath)) {
    master = dpapi('Unprotect', readFileSync(wrappedKeyPath));
  } else {
    master = randomBytes(32);
    writeFileSync(wrappedKeyPath, dpapi('Protect', master));
  }
  if (master.length !== 32) throw new Error('database key has the wrong length');
  const derive = (/** @type {string} */ info) => Buffer.from(hkdfSync('sha256', master, Buffer.alloc(0), info, 32));
  const keys = { enc: derive('lur-url-enc-v1'), mac: derive('lur-url-mac-v1') };
  master.fill(0);
  return keys;
}

/** @typedef {{enc: Buffer, mac: Buffer}} Keys */

/**
 * @param {Keys} keys
 * @param {string} text
 */
export function encrypt(keys, text) {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', keys.enc, iv);
  const ct = Buffer.concat([cipher.update(text, 'utf8'), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), ct]);
}

/**
 * @param {Keys} keys
 * @param {Uint8Array | null} blob
 */
export function decrypt(keys, blob) {
  if (!blob) return null;
  const b = Buffer.from(blob);
  const decipher = createDecipheriv('aes-256-gcm', keys.enc, b.subarray(0, 12));
  decipher.setAuthTag(b.subarray(12, 28));
  return Buffer.concat([decipher.update(b.subarray(28)), decipher.final()]).toString('utf8');
}

/**
 * @param {Keys} keys
 * @param {string} url
 */
export function urlHash(keys, url) {
  return createHmac('sha256', keys.mac).update(url).digest('base64url');
}
