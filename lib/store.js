'use strict';
const fs = require('fs');
const path = require('path');
const db = require('./db');

// Data location: Render's persistent disk at /var/data when mounted (paid plan),
// otherwise ./data inside the project dir (writable at runtime; ephemeral on the
// free plan — re-seeded from data/state.seed.json on each cold start).
function pickDataDir() {
  if (process.env.BAKEGUARD_DATA_DIR) {
    const d = process.env.BAKEGUARD_DATA_DIR;
    try { fs.mkdirSync(d, { recursive: true }); } catch (e) { /* best effort */ }
    return d;
  }
  if (fs.existsSync('/var/data')) return '/var/data';
  return path.join(__dirname, '..', 'data');
}
const DATA_DIR = pickDataDir();
const FILE = path.join(DATA_DIR, 'state.json');
const SEED_FILE = path.join(__dirname, '..', 'data', 'state.seed.json');

function todayStr(d = new Date()) {
  return d.toISOString().slice(0, 10);
}

function defaultState() {
  return {
    params: {
      // crateSize = loaves per crate; cratesPerPole = crates per pole (HOPE packing).
      network: { price: null, debtDays: 3, debtEscalateDays: 7, remGap: 0.5, crateSize: 14, cratesPerPole: 10 },
      drivers: {}, // { DRIVER: 'MAM' } — which site a driver loads/sells for (for price reconciliation)
      sites: {
        // yield = loaves produced per bag of flour (HOPE standard: 144 loaves / bag).
        MAM: { name: 'Mampong', region: 'Ashanti', yield: 144, batch: 2, session: 40, price: null, reorder: 20, coverTarget: 3, varMinor: 2, varCrit: 5, driverGap: 1 },
        NKZ: { name: 'Nkoranza', region: 'Bono East', yield: 144, batch: 2, session: 20, price: null, reorder: 20, coverTarget: 3, varMinor: 2, varCrit: 5, driverGap: 1 },
        TCH: { name: 'Techiman', region: 'Bono East', yield: 144, batch: 2, session: 20, price: null, reorder: 20, coverTarget: 3, varMinor: 2, varCrit: 5, driverGap: 1 },
      },
    },
    production: [],   // {id,date,site,session,bags,expected,actual,variance,variancePct,status,reason,reasonTs,ts}
    trips: [],        // {id,date,driver,trip,dispatched,cashLoaves,crLoaves,retLoaves,short,shortPct,status,ts}
    stockLog: [],     // {date,site,bags,ts}
    kioskDebt: [],    // {kiosk,issued,outstanding,payments:[{amount,date}],ts}
    creditRefusals: [], // {id,date,ts,kiosk,by}
    remittances: [],     // {id,date,driver,expected,actual,gap,gapPct,status,ts}
    nudges: [],          // {id,date,site,ts,text,delivered}
    delayedAcks: [],     // {id,date,site,reason,ts}
    paramLog: [],        // audit trail: {ts,by,scope,field,old,new} — every parameter change, signed and time-stamped
    alerts: [],       // {id,date,ts,level,type,title,body,site?,session?,driver?,resolved,resolution?}
    log: [],          // {id,date,ts,from,text,reply,events:[titles],kind?}
    config: {
      whatsapp: {
        phone_number_id: '', token: '', verify_token: '',
        managers: {}, ceo: '',
        immediateAlerts: true,        // push CEO alerts the moment a flagged event is reported
        immediateManagerAlerts: true, // also notify the site Manager immediately
      },
    },
  };
}

function load() {
  const base = defaultState();
  let raw = null;
  // 1) Preferred: authoritative SQLite document.
  try {
    const doc = db.getStateDoc();
    if (doc) raw = JSON.parse(doc);
  } catch (e) { raw = null; }
  // 2) Fallback: JSON file mirror (e.g. fresh boot before first save).
  if (!raw) {
    try { raw = JSON.parse(fs.readFileSync(FILE, 'utf8')); } catch (e) { return base; }
  }
  const s = { ...base, ...raw };
  s.params = { ...(base.params), ...(raw.params || {}) };
  s.params.network = { ...(base.params.network), ...((raw.params || {}).network || {}) };
  s.params.drivers = { ...(((raw.params || {}).drivers) || {}) };
  s.params.sites = { ...(base.params.sites), ...((raw.params || {}).sites || {}) };
  for (const k of Object.keys(s.params.sites)) {
    s.params.sites[k] = { ...(base.params.sites[k] || {}), ...s.params.sites[k] };
  }
  s.config = { whatsapp: { ...(base.config.whatsapp), ...(((raw.config || {}).whatsapp) || {}) } };
  s.config.whatsapp.managers = { ...(((raw.config || {}).whatsapp || {}).managers) || {} };
  for (const k of ['production', 'trips', 'stockLog', 'kioskDebt', 'creditRefusals', 'remittances', 'nudges', 'delayedAcks', 'paramLog', 'alerts', 'log']) {
    if (!Array.isArray(s[k])) s[k] = [];
  }
  return s;
}

function save(state) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const json = JSON.stringify(state, null, 2);
  // SQLite is the authoritative, ACID, crash-safe store.
  try {
    db.setStateDoc(json);
    db.syncMessages(state.log, state);
    db.syncAlerts(state.alerts);
  } catch (e) {
    console.error('[db] save failed:', e && e.message);
  }
  // JSON file mirror — human-readable backup / easy inspection.
  try {
    const tmp = FILE + '.tmp';
    fs.writeFileSync(tmp, json);
    try { fs.chmodSync(tmp, 0o600); } catch (e) { /* best effort */ }
    fs.renameSync(tmp, FILE);
    try { fs.chmodSync(FILE, 0o600); } catch (e) { /* best effort */ }
  } catch (e) {
    console.warn('[file] mirror write failed:', e.message);
  }
}

module.exports = { load, save, todayStr, defaultState, FILE, SEED_FILE, DATA_DIR };
