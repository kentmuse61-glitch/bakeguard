'use strict';
// BakeGuard SQL layer — SQLite via better-sqlite3 (prebuilt binary, no build step on
// modern Linux/Node). The full app state is stored as a single ACID document in the
// `kv` table (authoritative, crash-safe), and every inbound/outbound message + every
// alert is mirrored into real relational tables for robust, queryable history
// ("advanced robust stuff"). All writes are idempotent (INSERT OR IGNORE by id) so a
// re-save never duplicates rows.
const Database = require('better-sqlite3');
const fs = require('fs');
const path = require('path');

function pickDataDir() {
  if (process.env.BAKEGUARD_DATA_DIR) {
    const d = process.env.BAKEGUARD_DATA_DIR;
    try { fs.mkdirSync(d, { recursive: true }); } catch (e) { /* best effort */ }
    return d;
  }
  if (fs.existsSync('/var/data')) return '/var/data'; // Render persistent disk mount
  return path.join(__dirname, '..', 'data');
}
const DATA_DIR = pickDataDir();
fs.mkdirSync(DATA_DIR, { recursive: true });
const DB_PATH = process.env.BAKEGUARD_DB || path.join(DATA_DIR, 'bakeguard.db');

const db = new Database(DB_PATH);
db.pragma('journal_mode = WAL');
db.pragma('synchronous = NORMAL');

db.exec(`
  CREATE TABLE IF NOT EXISTS kv (
    key   TEXT PRIMARY KEY,
    value TEXT
  );
  CREATE TABLE IF NOT EXISTS messages (
    id         TEXT PRIMARY KEY,
    ts         TEXT,
    direction  TEXT,          -- 'inbound' | 'outbound'
    from_num   TEXT,
    to_num     TEXT,
    text       TEXT,
    kind       TEXT,          -- 'log' | 'reply' | 'webhook-reject' | 'scheduler' | ...
    site       TEXT
  );
  CREATE TABLE IF NOT EXISTS alerts (
    id       TEXT PRIMARY KEY,
    ts       TEXT,
    level    TEXT,            -- 'critical' | 'warn'
    type     TEXT,            -- 'variance' | 'driver' | 'stock' | 'debt' | 'cash' | 'reconcile'
    title    TEXT,
    site     TEXT,
    session  TEXT,
    driver   TEXT,
    resolved INTEGER DEFAULT 0
  );
  CREATE INDEX IF NOT EXISTS idx_messages_ts ON messages(ts DESC);
  CREATE INDEX IF NOT EXISTS idx_alerts_ts   ON alerts(ts DESC);
  CREATE INDEX IF NOT EXISTS idx_messages_site ON messages(site);
`);

function getStateDoc() {
  const row = db.prepare('SELECT value FROM kv WHERE key=?').get('state');
  return row ? row.value : null;
}
function setStateDoc(json) {
  db.prepare('INSERT INTO kv(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run('state', json);
}

function siteOf(text, state) {
  if (!text || !state) return null;
  const up = String(text).toUpperCase();
  for (const code of Object.keys(state.params ? state.params.sites || {} : {})) {
    if (up.includes(code)) return code;
  }
  return null;
}

function syncMessages(log, state) {
  if (!log || !log.length) return;
  const ins = db.prepare(
    'INSERT OR IGNORE INTO messages(id,ts,direction,from_num,to_num,text,kind,site) VALUES(@id,@ts,@direction,@from_num,@to_num,@text,@kind,@site)'
  );
  const rows = [];
  for (const e of log) {
    const site = siteOf(e.text || e.reply, state) || siteOf(e.from, state);
    rows.push({
      id: String(e.id) + '_in', ts: e.ts, direction: 'inbound',
      from_num: e.from || '', to_num: '', text: e.text || '', kind: e.kind || 'log', site,
    });
    if (e.reply) {
      rows.push({
        id: String(e.id) + '_out', ts: e.ts, direction: 'outbound',
        from_num: 'BakeGuard', to_num: e.from || '', text: e.reply, kind: 'reply', site,
      });
    }
  }
  const tx = db.transaction(rs => { for (const r of rs) ins.run(r); });
  tx(rows);
}

function syncAlerts(alerts) {
  if (!alerts || !alerts.length) return;
  const ins = db.prepare(
    'INSERT OR IGNORE INTO alerts(id,ts,level,type,title,site,session,driver,resolved) VALUES(@id,@ts,@level,@type,@title,@site,@session,@driver,@resolved)'
  );
  const rows = alerts.map(a => ({
    id: String(a.id), ts: a.ts, level: a.level, type: a.type,
    title: a.title, site: a.site || null, session: a.session || null,
    driver: a.driver || null, resolved: a.resolved ? 1 : 0,
  }));
  const tx = db.transaction(rs => { for (const r of rs) ins.run(r); });
  tx(rows);
}

function getMessages(limit = 50) {
  return db.prepare('SELECT id,ts,direction,from_num,to_num,text,kind,site FROM messages ORDER BY ts DESC LIMIT ?').all(limit);
}
function getAlerts(limit = 50) {
  return db.prepare('SELECT id,ts,level,type,title,site,session,driver,resolved FROM alerts ORDER BY ts DESC LIMIT ?').all(limit);
}
function stats() {
  const count = q => db.prepare(`SELECT COUNT(*) c FROM ${q}`).get().c;
  return {
    dbPath: DB_PATH,
    messages: count('messages'),
    inbound: db.prepare("SELECT COUNT(*) c FROM messages WHERE direction='inbound'").get().c,
    outbound: db.prepare("SELECT COUNT(*) c FROM messages WHERE direction='outbound'").get().c,
    alerts: count('alerts'),
  };
}

module.exports = { db, DB_PATH, getStateDoc, setStateDoc, syncMessages, syncAlerts, getMessages, getAlerts, stats };
