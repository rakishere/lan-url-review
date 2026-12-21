// Builds every icon from the logo artwork in the repository root, icon.png (square, any size):
//   extension/icons/icon{16,32,48,128}.png   extension icons
//   extension/store-assets/logo-300.png       store listing logo
// The near-white area around the rounded tile becomes transparent. The viewer's .ico is made
// from the extension icons by viewer/tools/create-shortcut.js (npm run shortcut).
// No dependencies: PNG decode/encode with node:zlib, area-average downscaling.
// Run: node tools/make-icons.mjs
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { deflateSync, inflateSync } from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const source = join(here, '..', '..', 'icon.png');
const iconsDir = join(here, '..', 'icons');
const storeDir = join(here, '..', 'store-assets');

// ------------------------------------------------------------------ PNG decode (8-bit, non-interlaced)

function decodePng(buf) {
  let o = 8, w = 0, h = 0, depth = 0, type = 0, interlace = 0;
  const idat = [];
  while (o < buf.length) {
    const len = buf.readUInt32BE(o);
    const t = buf.toString('ascii', o + 4, o + 8);
    const d = buf.subarray(o + 8, o + 8 + len);
    if (t === 'IHDR') { w = d.readUInt32BE(0); h = d.readUInt32BE(4); depth = d[8]; type = d[9]; interlace = d[12]; }
    if (t === 'IDAT') idat.push(d);
    o += 12 + len;
  }
  const channels = { 2: 3, 6: 4, 0: 1, 4: 2 }[type];
  if (depth !== 8 || !channels || interlace) throw new Error('icon.png must be an 8-bit, non-interlaced RGB/RGBA/grey PNG');
  const raw = inflateSync(Buffer.concat(idat));
  const stride = w * channels;
  const px = Buffer.alloc(h * stride);
  for (let y = 0; y < h; y++) {
    const f = raw[y * (stride + 1)];
    const line = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
    for (let x = 0; x < stride; x++) {
      const a = x >= channels ? px[y * stride + x - channels] : 0;
      const b = y > 0 ? px[(y - 1) * stride + x] : 0;
      const c = x >= channels && y > 0 ? px[(y - 1) * stride + x - channels] : 0;
      let v = line[x];
      if (f === 1) v += a;
      else if (f === 2) v += b;
      else if (f === 3) v += (a + b) >> 1;
      else if (f === 4) { const p = a + b - c, pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c); v += pa <= pb && pa <= pc ? a : pb <= pc ? b : c; }
      px[y * stride + x] = v & 255;
    }
  }
  const rgba = new Float32Array(w * h * 4);
  for (let i = 0; i < w * h; i++) {
    const s = i * channels;
    const [r, g, b, al] = channels === 4 ? [px[s], px[s + 1], px[s + 2], px[s + 3]]
      : channels === 3 ? [px[s], px[s + 1], px[s + 2], 255]
      : channels === 2 ? [px[s], px[s], px[s], px[s + 1]] : [px[s], px[s], px[s], 255];
    rgba[i * 4] = r; rgba[i * 4 + 1] = g; rgba[i * 4 + 2] = b; rgba[i * 4 + 3] = al;
  }
  return { w, h, rgba };
}

// ------------------------------------------------------------------ background removal

/** Flood-fills near-white pixels from the image edges and makes them transparent (soft edge). */
function removeBackground({ w, h, rgba }) {
  const whiteness = (i) => Math.min(rgba[i * 4], rgba[i * 4 + 1], rgba[i * 4 + 2]);
  const seen = new Uint8Array(w * h);
  const stack = [];
  for (let x = 0; x < w; x++) stack.push(x, (h - 1) * w + x);
  for (let y = 0; y < h; y++) stack.push(y * w, y * w + w - 1);
  while (stack.length) {
    const i = stack.pop();
    if (seen[i] || whiteness(i) < 200) continue;
    seen[i] = 1;
    // Near-white (>= 235) -> fully transparent; 200..235 -> soft anti-aliased edge of the tile.
    const alpha = Math.max(0, Math.min(1, (235 - whiteness(i)) / 35));
    rgba[i * 4 + 3] = Math.min(rgba[i * 4 + 3], alpha * 255);
    const x = i % w, y = (i - x) / w;
    if (x > 0) stack.push(i - 1);
    if (x < w - 1) stack.push(i + 1);
    if (y > 0) stack.push(i - w);
    if (y < h - 1) stack.push(i + w);
  }
}

// ------------------------------------------------------------------ resize (area average, premultiplied)

function resize({ w, h, rgba }, size) {
  const out = Buffer.alloc(size * size * 4);
  const sx = w / size, sy = h / size;
  for (let oy = 0; oy < size; oy++) {
    for (let ox = 0; ox < size; ox++) {
      let r = 0, g = 0, b = 0, a = 0, area = 0;
      const x0 = ox * sx, x1 = x0 + sx, y0 = oy * sy, y1 = y0 + sy;
      for (let y = Math.floor(y0); y < Math.ceil(y1); y++) {
        const wy = Math.min(y + 1, y1) - Math.max(y, y0);
        for (let x = Math.floor(x0); x < Math.ceil(x1); x++) {
          const wx = Math.min(x + 1, x1) - Math.max(x, x0);
          const k = wx * wy, i = (y * w + x) * 4, al = rgba[i + 3] / 255;
          r += rgba[i] * al * k; g += rgba[i + 1] * al * k; b += rgba[i + 2] * al * k; a += al * k; area += k;
        }
      }
      const o = (oy * size + ox) * 4;
      out[o] = a ? Math.round(r / a) : 0;
      out[o + 1] = a ? Math.round(g / a) : 0;
      out[o + 2] = a ? Math.round(b / a) : 0;
      out[o + 3] = Math.round((a / area) * 255);
    }
  }
  return out;
}

// ------------------------------------------------------------------ PNG encode

const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
const crc32 = (buf) => {
  let c = 0xffffffff;
  for (const b of buf) c = CRC_TABLE[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
};
const chunk = (type, data) => {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(td));
  return Buffer.concat([len, td, crc]);
};

function encodePng(pixels, size) {
  const raw = Buffer.alloc(size * (size * 4 + 1));
  for (let y = 0; y < size; y++) pixels.copy(raw, y * (size * 4 + 1) + 1, y * size * 4, (y + 1) * size * 4);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; ihdr[9] = 6;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

// ------------------------------------------------------------------ main

const img = decodePng(readFileSync(source));
if (img.w !== img.h) throw new Error(`icon.png must be square (it is ${img.w}x${img.h})`);
removeBackground(img);
mkdirSync(iconsDir, { recursive: true });
mkdirSync(storeDir, { recursive: true });
for (const size of [16, 32, 48, 128]) writeFileSync(join(iconsDir, `icon${size}.png`), encodePng(resize(img, size), size));
writeFileSync(join(storeDir, 'logo-300.png'), encodePng(resize(img, 300), 300));
console.log(`Icons built from ${source} (${img.w}x${img.h}) into ${iconsDir} and ${storeDir}`);
