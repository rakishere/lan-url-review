// Builds the extension into two outputs:
//   dist/dev    - unpacked, with a "key" so the dev extension ID is stable (load this in
//                 edge://extensions or chrome://extensions with Developer mode on)
//   dist/store.zip - for the Chrome Web Store / Edge Add-ons upload (no "key"; the
//                 store assigns the ID)
// The dev key lives in tools/key.pem (gitignored) and is created on first run.
//
// Run: node tools/build.mjs        Prints the dev extension ID.
import { createHash, generateKeyPairSync, createPrivateKey, createPublicKey } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { execFileSync } from 'node:child_process';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const keyPath = join(root, 'tools', 'key.pem');
const dist = join(root, 'dist');
const FILES = ['manifest.json', 'background.js', 'popup.html', 'popup.js', 'icons'];

if (!existsSync(keyPath)) {
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  writeFileSync(keyPath, privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 });
  console.log('Created dev signing key', keyPath);
}
const publicDer = createPublicKey(createPrivateKey(readFileSync(keyPath))).export({ type: 'spki', format: 'der' });

// Chromium extension ID: first 32 hex chars of SHA-256(public key DER), mapped 0-f -> a-p.
const extensionId = createHash('sha256').update(publicDer).digest('hex').slice(0, 32)
  .replace(/[0-9a-f]/g, (c) => String.fromCharCode('a'.charCodeAt(0) + parseInt(c, 16)));

rmSync(dist, { recursive: true, force: true });
const devDir = join(dist, 'dev');
const storeDir = join(dist, 'store');
for (const dir of [devDir, storeDir]) {
  mkdirSync(dir, { recursive: true });
  for (const f of FILES) cpSync(join(root, f), join(dir, f), { recursive: true });
}
const manifest = JSON.parse(readFileSync(join(root, 'manifest.json'), 'utf8'));
writeFileSync(join(devDir, 'manifest.json'), JSON.stringify({ ...manifest, key: publicDer.toString('base64') }, null, 2));

// Zip with the built-in Windows tar (bsdtar), which can write zip archives.
const zipPath = join(dist, 'store.zip');
// Use the Windows tar explicitly; Git's GNU tar on PATH cannot write zip.
const tar = join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe');
execFileSync(tar, ['-a', '-c', '-f', zipPath, '-C', storeDir, ...FILES], { stdio: 'inherit' });

writeFileSync(join(dist, 'dev-extension-id.txt'), extensionId + '\n');
console.log('Dev build:   ', devDir);
console.log('Store upload:', zipPath);
console.log('Dev extension ID:', extensionId);
