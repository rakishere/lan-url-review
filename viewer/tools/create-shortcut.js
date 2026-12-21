// Creates a "URL Review" shortcut that starts the viewer with no console window.
// Run through Electron (it uses Electron's shortcut API, which also sets the Windows app ID
// that desktop notifications need):
//   npm run shortcut                 Start Menu shortcut
//   npm run shortcut -- --desktop    also a Desktop shortcut
const { app, shell } = require('electron');
const { join, resolve } = require('node:path');
const { readFileSync, writeFileSync, mkdirSync, readdirSync, unlinkSync } = require('node:fs');
const { createHash } = require('node:crypto');

const APP_ID = 'LanUrlReview.Viewer';
const viewerDir = resolve(__dirname, '..');
const electronExe = join(viewerDir, 'node_modules', 'electron', 'dist', 'electron.exe');
const iconPath = join(viewerDir, 'static', 'app.ico');

/** Builds an .ico from the extension's PNG icons (PNG-in-ICO, supported since Windows Vista). */
function writeIcon() {
  const sizes = [16, 32, 48, 128];
  const pngs = sizes.map((s) => readFileSync(join(viewerDir, '..', 'extension', 'icons', `icon${s}.png`)));
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0);
  header.writeUInt16LE(1, 2);
  header.writeUInt16LE(sizes.length, 4);
  let offset = 6 + 16 * sizes.length;
  const entries = sizes.map((s, i) => {
    const e = Buffer.alloc(16);
    e[0] = s; e[1] = s; e[2] = 0; e[3] = 0;
    e.writeUInt16LE(1, 4);
    e.writeUInt16LE(32, 6);
    e.writeUInt32LE(pngs[i].length, 8);
    e.writeUInt32LE(offset, 12);
    offset += pngs[i].length;
    return e;
  });
  const ico = Buffer.concat([header, ...entries, ...pngs]);
  writeFileSync(iconPath, ico); // window icon
  // The shortcut gets a copy named after its content: Windows caches shortcut icons by path,
  // so a new name makes a changed logo show up right away.
  const name = `app-${createHash('sha256').update(ico).digest('hex').slice(0, 8)}.ico`;
  for (const f of readdirSync(join(viewerDir, 'static'))) {
    if (/^app-[0-9a-f]{8}\.ico$/.test(f) && f !== name) unlinkSync(join(viewerDir, 'static', f));
  }
  writeFileSync(join(viewerDir, 'static', name), ico);
  return join(viewerDir, 'static', name);
}

app.whenReady().then(() => {
  const shortcutIcon = writeIcon();
  const options = {
    target: electronExe,
    args: `"${viewerDir}"`,
    cwd: viewerDir,
    description: 'LAN URL Review viewer',
    icon: shortcutIcon,
    iconIndex: 0,
    appUserModelId: APP_ID,
  };
  const places = [join(app.getPath('appData'), 'Microsoft', 'Windows', 'Start Menu', 'Programs')];
  if (process.argv.includes('--desktop')) places.push(app.getPath('desktop'));
  for (const dir of places) {
    mkdirSync(dir, { recursive: true });
    const link = join(dir, 'URL Review.lnk');
    const ok = shell.writeShortcutLink(link, 'replace', options) || shell.writeShortcutLink(link, 'create', options);
    console.log(ok ? `Created ${link}` : `Could not create ${link}`);
  }
  app.quit();
});
