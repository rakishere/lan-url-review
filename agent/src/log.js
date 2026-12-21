// @ts-check
// Minimal file logger. Rule: never log URLs, titles, tokens or request bodies.
import { appendFileSync, statSync, renameSync, existsSync } from 'node:fs';

const MAX_BYTES = 5 * 1024 * 1024;
/** @type {string | null} */
let logPath = null;

/** @param {string} path */
export function initLog(path) {
  logPath = path;
}

/**
 * @param {'info' | 'warn' | 'error'} level
 * @param {string} msg
 */
export function log(level, msg) {
  const line = `${new Date().toISOString()} ${level.toUpperCase()} ${msg}\n`;
  if (process.stdout.isTTY || !logPath) process.stderr.write(line);
  if (!logPath) return;
  try {
    if (existsSync(logPath) && statSync(logPath).size > MAX_BYTES) renameSync(logPath, logPath + '.1');
    appendFileSync(logPath, line);
  } catch {
    // Logging must never crash the agent.
  }
}

/**
 * Error text safe to log or return: drops anything that looks like a URL.
 * @param {unknown} err
 */
export function safeError(err) {
  const msg = err instanceof Error ? err.message : String(err);
  return msg.replace(/[a-z][a-z0-9+.-]*:\/\/\S+/gi, '<url>').slice(0, 300);
}
