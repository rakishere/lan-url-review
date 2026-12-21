// @ts-check
// SQLite log store (Node's built-in node:sqlite, so there is no native npm module to
// build for ARM64). All times are UTC epoch milliseconds.
//
// events: one row per page visit in a tab.
//   opened_at  when the tab committed the URL
//   closed_at  first of: tab closed, tab navigated to another URL, browser quit (NULL = still open)
// sessions: last time each browser session was seen alive (native host heartbeat). When a
//   browser dies without a clean shutdown, its open rows are closed at this time.
import { DatabaseSync } from 'node:sqlite';
import { encrypt, decrypt, urlHash } from './keystore.js';

const SCHEMA = `
PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;
CREATE TABLE IF NOT EXISTS events (
  id            INTEGER PRIMARY KEY,
  windows_user  TEXT    NOT NULL COLLATE NOCASE,
  browser       TEXT    NOT NULL,
  profile_id    TEXT    NOT NULL,
  session_id    TEXT    NOT NULL,
  tab_id        INTEGER NOT NULL,
  url           BLOB    NOT NULL,           -- AES-256-GCM
  url_hash      TEXT    NOT NULL,           -- HMAC-SHA256, for comparisons without decrypting
  title         BLOB,                       -- AES-256-GCM, nullable
  opened_at     INTEGER NOT NULL,
  closed_at     INTEGER,
  close_reason  TEXT CHECK (close_reason IN ('closed', 'navigated', 'browser_quit'))
);
CREATE INDEX IF NOT EXISTS ix_events_user_opened ON events (windows_user, opened_at);
CREATE INDEX IF NOT EXISTS ix_events_open_tab ON events (windows_user, browser, profile_id, session_id, tab_id) WHERE closed_at IS NULL;
CREATE INDEX IF NOT EXISTS ix_events_open_profile ON events (windows_user, browser, profile_id) WHERE closed_at IS NULL;
CREATE TABLE IF NOT EXISTS sessions (
  windows_user  TEXT    NOT NULL COLLATE NOCASE,
  browser       TEXT    NOT NULL,
  profile_id    TEXT    NOT NULL,
  session_id    TEXT    NOT NULL,
  last_seen_at  INTEGER NOT NULL,
  PRIMARY KEY (windows_user, browser, profile_id, session_id)
);
`;

/**
 * @typedef {object} IncomingEvent  (already validated by ingest)
 * @property {'hello'|'open'|'title'|'close'|'heartbeat'|'browser_quit'} type
 * @property {string} browser
 * @property {string} profileId
 * @property {string} sessionId
 * @property {number} ts
 * @property {number} [tabId]
 * @property {string} [url]
 * @property {string} [title]
 * @property {'closed'|'navigated'|'browser_quit'} [reason]
 * @property {number[]} [openTabIds]
 */

export class LogStore {
  /**
   * @param {string} path
   * @param {import('./keystore.js').Keys} keys
   */
  constructor(path, keys) {
    this.keys = keys;
    this.db = new DatabaseSync(path);
    this.db.exec(SCHEMA);
    const db = this.db;
    this.q = {
      touchSession: db.prepare(`INSERT INTO sessions (windows_user, browser, profile_id, session_id, last_seen_at)
        VALUES (?, ?, ?, ?, ?)
        ON CONFLICT DO UPDATE SET last_seen_at = MAX(last_seen_at, excluded.last_seen_at)`),
      openRowForTab: db.prepare(`SELECT id, url_hash, title IS NULL AS no_title FROM events
        WHERE windows_user = ? AND browser = ? AND profile_id = ? AND session_id = ? AND tab_id = ? AND closed_at IS NULL
        ORDER BY opened_at DESC`),
      closeRow: db.prepare(`UPDATE events SET closed_at = MAX(?, opened_at), close_reason = ? WHERE id = ? AND closed_at IS NULL`),
      insert: db.prepare(`INSERT INTO events (windows_user, browser, profile_id, session_id, tab_id, url, url_hash, title, opened_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`),
      setTitle: db.prepare('UPDATE events SET title = ? WHERE id = ?'),
      openRowsForProfile: db.prepare(`SELECT e.id, e.session_id, e.tab_id, s.last_seen_at FROM events e
        LEFT JOIN sessions s ON s.windows_user = e.windows_user AND s.browser = e.browser
          AND s.profile_id = e.profile_id AND s.session_id = e.session_id
        WHERE e.windows_user = ? AND e.browser = ? AND e.profile_id = ? AND e.closed_at IS NULL`),
      openRowsForSession: db.prepare(`SELECT id FROM events
        WHERE windows_user = ? AND browser = ? AND profile_id = ? AND session_id = ? AND closed_at IS NULL`),
      users: db.prepare(`SELECT windows_user AS name, COUNT(*) AS eventCount, MIN(opened_at) AS firstSeen, MAX(opened_at) AS lastSeen
        FROM events GROUP BY windows_user ORDER BY windows_user`),
      query: db.prepare(`SELECT id, windows_user, browser, tab_id, url, title, opened_at, closed_at, close_reason FROM events
        WHERE windows_user = ? AND opened_at >= ? AND opened_at <= ?
        ORDER BY opened_at DESC LIMIT ?`),
      purgeEvents: db.prepare('DELETE FROM events WHERE opened_at < ?'),
      purgeSessions: db.prepare('DELETE FROM sessions WHERE last_seen_at < ?'),
    };
  }

  close() {
    this.db.close();
  }

  /**
   * Applies a batch of events from one Windows user in a single transaction.
   * @param {string} user
   * @param {IncomingEvent[]} events
   */
  applyEvents(user, events) {
    this.db.exec('BEGIN');
    try {
      for (const e of events) this.#apply(user, e);
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  /**
   * @param {string} user
   * @param {IncomingEvent} e
   */
  #apply(user, e) {
    const key = [user, e.browser, e.profileId];
    if (e.type !== 'browser_quit') this.q.touchSession.run(...key, e.sessionId, e.ts);

    switch (e.type) {
      case 'heartbeat':
        return;

      case 'hello': {
        // Rows left open by an earlier browser session of this profile were never closed
        // cleanly (crash, shutdown): close them at that session's last heartbeat.
        // Rows of this session whose tab no longer exists closed while we were not connected.
        const open = new Set(e.openTabIds || []);
        for (const row of /** @type {any[]} */ (this.q.openRowsForProfile.all(...key))) {
          if (row.session_id !== e.sessionId) {
            this.q.closeRow.run(row.last_seen_at ?? e.ts, 'browser_quit', row.id);
          } else if (!open.has(row.tab_id)) {
            this.q.closeRow.run(row.last_seen_at ?? e.ts, 'closed', row.id);
          }
        }
        return;
      }

      case 'open': {
        const url = /** @type {string} */ (e.url);
        const hash = urlHash(this.keys, url);
        const rows = /** @type {any[]} */ (this.q.openRowForTab.all(...key, e.sessionId, e.tabId));
        const current = rows[0];
        if (current && current.url_hash === hash) {
          // Same page reported twice (reload, SPA event overlap): keep the first row.
          if (current.no_title && e.title) this.q.setTitle.run(encrypt(this.keys, e.title), current.id);
          for (const r of rows.slice(1)) this.q.closeRow.run(e.ts, 'navigated', r.id);
          return;
        }
        for (const r of rows) this.q.closeRow.run(e.ts, 'navigated', r.id);
        this.q.insert.run(...key, e.sessionId, /** @type {number} */ (e.tabId), encrypt(this.keys, url), hash,
          e.title ? encrypt(this.keys, e.title) : null, e.ts);
        return;
      }

      case 'title': {
        const hash = urlHash(this.keys, /** @type {string} */ (e.url));
        const rows = /** @type {any[]} */ (this.q.openRowForTab.all(...key, e.sessionId, e.tabId));
        const current = rows[0];
        if (current && current.url_hash === hash && e.title) this.q.setTitle.run(encrypt(this.keys, e.title), current.id);
        return;
      }

      case 'close': {
        for (const r of /** @type {any[]} */ (this.q.openRowForTab.all(...key, e.sessionId, e.tabId))) {
          this.q.closeRow.run(e.ts, e.reason || 'closed', r.id);
        }
        return;
      }

      case 'browser_quit': {
        // Sent by the native host when the browser closes its port (browser exit).
        for (const r of /** @type {any[]} */ (this.q.openRowsForSession.all(...key, e.sessionId))) {
          this.q.closeRow.run(e.ts, 'browser_quit', r.id);
        }
        this.q.touchSession.run(...key, e.sessionId, e.ts);
        return;
      }
    }
  }

  listUsers() {
    return /** @type {{name: string, eventCount: number, firstSeen: number, lastSeen: number}[]} */ (
      this.q.users.all().map((r) => ({ ...r })));
  }

  /**
   * @param {string} user
   * @param {number} from
   * @param {number} to
   * @param {number} limit
   */
  queryEvents(user, from, to, limit) {
    return this.q.query.all(user, from, to, limit).map((/** @type {any} */ r) => {
      let url = null;
      let title = null;
      try {
        url = decrypt(this.keys, r.url);
        title = decrypt(this.keys, r.title);
      } catch {
        // Row written with a different key (key file replaced). Leave it unreadable.
      }
      return {
        id: r.id,
        user: r.windows_user,
        browser: r.browser,
        tabId: r.tab_id,
        url,
        title,
        openedAt: r.opened_at,
        closedAt: r.closed_at,
        closeReason: r.close_reason,
      };
    });
  }

  /** @param {number} retentionDays */
  purge(retentionDays) {
    if (!retentionDays) return 0;
    const cutoff = Date.now() - retentionDays * 86400000;
    const res = this.q.purgeEvents.run(cutoff);
    this.q.purgeSessions.run(cutoff);
    return Number(res.changes);
  }
}
