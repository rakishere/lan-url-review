// @ts-check
// IPv4 helpers that keep the API on the home LAN.
import { networkInterfaces } from 'node:os';

/** @param {string} ip */
export function ipToInt(ip) {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(ip);
  if (!m) return null;
  const parts = m.slice(1).map(Number);
  if (parts.some((p) => p > 255)) return null;
  return ((parts[0] << 24) | (parts[1] << 16) | (parts[2] << 8) | parts[3]) >>> 0;
}

/** @param {string} cidr */
export function parseCidr(cidr) {
  const [ip, bitsText] = cidr.split('/');
  const base = ipToInt(ip);
  const bits = Number(bitsText);
  if (base === null || !Number.isInteger(bits) || bits < 8 || bits > 32) throw new Error(`invalid subnet "${cidr}"`);
  const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
  return { network: (base & mask) >>> 0, mask, bits };
}

/**
 * @param {string} ip  May be IPv4-mapped IPv6 ("::ffff:192.168.1.5").
 * @param {{network: number, mask: number}} net
 */
export function ipInSubnet(ip, net) {
  const n = ipToInt(ip.replace(/^::ffff:/i, ''));
  return n !== null && ((n & net.mask) >>> 0) === net.network;
}

/** RFC 1918 private ranges only. Never a public address. */
export function isPrivateSubnet(/** @type {{network: number, mask: number, bits: number}} */ net) {
  const inRange = (/** @type {string} */ base, /** @type {number} */ bits) => {
    const r = parseCidr(`${base}/${bits}`);
    return net.bits >= bits && ((net.network & r.mask) >>> 0) === r.network;
  };
  return inRange('10.0.0.0', 8) || inRange('172.16.0.0', 12) || inRange('192.168.0.0', 16);
}

/** @param {{network: number, mask: number}} net */
export function findLocalAddressInSubnet(net) {
  for (const addrs of Object.values(networkInterfaces())) {
    for (const a of addrs || []) {
      if (a.family === 'IPv4' && !a.internal && ipInSubnet(a.address, net)) return a.address;
    }
  }
  return null;
}

/** @param {string | undefined} ip */
export function isLoopback(ip) {
  return ip === '127.0.0.1' || ip === '::1' || ip === '::ffff:127.0.0.1';
}
