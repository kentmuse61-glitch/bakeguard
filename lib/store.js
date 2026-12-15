'use strict';
const fs = require('fs');
const path = require('path');
const db = require('./db');
const { normalizePhone, phoneList, normalizeManagerMap, normalizeDriverSenders } = require('./whatsapp');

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
      network: { price: 8, debtDays: 3, debtEscalateDays: 7, remGap: 0.5, crateSize: 14, cratesPerPole: 10 },
      drivers: { '0037': 'MAM', 'DAA AKWESI': 'MAM' }, // { DRIVER: 'MAM' } — which site a driver loads/sells for (for price reconciliation)
      // Ingredients tracked for restock alerts (CEO gets low/critical notifications).
      // `key` is the command token (STOCK MAM SUGAR 5); reorder = warn level, critical = immediate alert.
      ingredients: [
        { key: 'flour', name: 'Flour', unit: 'bags', reorder: 20, critical: 10, pricePerUnit: null },
        { key: 'sugar', name: 'Sugar', unit: 'kg', reorder: 15, critical: 6, pricePerUnit: null },
        { key: 'yeast', name: 'Yeast', unit: 'kg', reorder: 5, critical: 2, pricePerUnit: null },
        { key: 'salt', name: 'Salt', unit: 'kg', reorder: 8, critical: 3, pricePerUnit: null },
        { key: 'oil', name: 'Vegetable oil', unit: 'L', reorder: 10, critical: 4, pricePerUnit: null },
        { key: 'packaging', name: 'Packaging (crates)', unit: 'crates', reorder: 30, critical: 12, pricePerUnit: null },
      ],
      sites: {
        // yield = loaves produced per bag of flour (HOPE standard: 144 loaves / bag).
        MAM: { name: 'Mampong', region: 'Ashanti', yield: 144, batch: 2, session: 40, price: 8, reorder: 20, coverTarget: 3, varMinor: 2, varCrit: 5, driverGap: 1 },
        NKZ: { name: 'Nkoranza', region: 'Bono East', yield: 144, batch: 2, session: 20, price: 8, reorder: 20, coverTarget: 3, varMinor: 2, varCrit: 5, driverGap: 1 },
        TCH: { name: 'Techiman', region: 'Bono East', yield: 144, batch: 2, session: 20, price: 8, reorder: 20, coverTarget: 3, varMinor: 2, varCrit: 5, driverGap: 1 },
      },
    },
    production: [],   // {id,date,site,session,bags,expected,actual,variance,variancePct,status,reason,reasonTs,ts}
    trips: [],        // {id,date,driver,trip,dispatched,cashLoaves,crLoaves,retLoaves,short,shortPct,status,ts}
    stockLog: [],     // {date,site,bags,ts} (flour history; live inventory also lives in `stock`)
    stock: {},        // { ingredientKey: { site: { qty, ts } } } — current inventory for restock alerts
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
        // Numbers stored as international digits (Ghana 0… → 233…) so Meta's
        // webhook allow-list and send targets match. Managers can be multi-number.
        // ceo is the receiving end; managers and driverSenders are inbound senders.
        managers: {
          MAM: ['233241824584', '233599055110'],
          NKZ: [], TCH: [],
        },
        driverSenders: [
          { phone: '233247590037', driver: '0037', site: 'MAM', name: 'Driver/Sales', role: 'driver-sales', truck: 'Truck 1' },
          { phone: '233208151675', driver: 'DAA AKWESI', site: 'MAM', name: 'Daa Akwesi', role: 'driver-sales', truck: 'Truck 2' },
        ],
        ceo: '233244248659',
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
  s.params.drivers = { ...(base.params.drivers || {}), ...(((raw.params || {}).drivers) || {}) };
  s.params.ingredients = ((raw.params || {}).ingredients && Array.isArray((raw.params || {}).ingredients) && (raw.params || {}).ingredients.length)
    ? (raw.params || {}).ingredients
    : base.params.ingredients;
  s.params.sites = { ...(base.params.sites), ...((raw.params || {}).sites || {}) };
  for (const k of Object.keys(s.params.sites)) {
    s.params.sites[k] = { ...(base.params.sites[k] || {}), ...s.params.sites[k] };
  }
  const rawWa = ((raw.config || {}).whatsapp) || {};
  s.config = { whatsapp: { ...base.config.whatsapp, ...rawWa } };
  s.config.whatsapp.ceo = normalizePhone(rawWa.ceo === undefined ? base.config.whatsapp.ceo : rawWa.ceo);
  s.config.whatsapp.managers = normalizeManagerMap(rawWa.managers, base.config.whatsapp.managers);
  s.config.whatsapp.driverSenders = normalizeDriverSenders(
    rawWa.driverSenders === undefined ? base.config.whatsapp.driverSenders : rawWa.driverSenders
  );
  s.migrations = { ...(raw.migrations || {}) };
  for (const k of ['production', 'trips', 'stockLog', 'kioskDebt', 'creditRefusals', 'remittances', 'nudges', 'delayedAcks', 'paramLog', 'alerts', 'log']) {
    if (!Array.isArray(s[k])) s[k] = [];
  }
  if (typeof s.stock !== 'object' || s.stock == null) s.stock = {};

  // One-time data migration: apply the Mampong WhatsApp roster even on Render's
  // existing persistent SQLite database (which is not replaced by a code deploy).
  if (!s.migrations.waMampongRoster20261215) {
    const wa = s.config.whatsapp;
    if (!wa.ceo) wa.ceo = '233244248659';
    wa.managers = normalizeManagerMap({
      ...wa.managers,
      MAM: phoneList([...(wa.managers.MAM || []), '0241824584', '0599055110']),
    });
    const driverPhone = '233247590037';
    wa.driverSenders = normalizeDriverSenders([
      ...wa.driverSenders.filter(row => row.phone !== driverPhone),
      { phone: driverPhone, driver: '0037', site: 'MAM', name: 'Driver/Sales', role: 'driver-sales', truck: 'Truck 1' },
    ]);
    s.params.drivers['0037'] = 'MAM';
    s.migrations.waMampongRoster20261215 = true;
    save(s);
  }
  // Separate additive migration for the second Mampong truck/driver, including
  // deployments that already ran the initial roster migration on persistent disk.
  if (!s.migrations.waMampongDaaAkwesi20261215) {
    const driverPhone = '233208151675';
    s.config.whatsapp.driverSenders = normalizeDriverSenders([
      ...s.config.whatsapp.driverSenders.filter(row => row.phone !== driverPhone),
      { phone: driverPhone, driver: 'DAA AKWESI', site: 'MAM', name: 'Daa Akwesi', role: 'driver-sales', truck: 'Truck 2' },
    ]);
    s.params.drivers['DAA AKWESI'] = 'MAM';
    s.migrations.waMampongDaaAkwesi20261215 = true;
    save(s);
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
