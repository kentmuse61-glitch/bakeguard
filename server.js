'use strict';
// BakeGuard Ops — Node server: dashboard + engine API + WhatsApp webhook (SQLite-backed).
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const { load, save, todayStr, defaultState } = require('./lib/store');
const { ingest, computeSummary, runDataGapNudge } = require('./lib/rules');
const { briefingText, weeklyReview, monthlyReview, yearlyReview } = require('./lib/reporter');
const { seedDemo } = require('./lib/seed');
const { radarAdvice } = require('./lib/market');
const {
  normalizePhone,
  phoneList,
  normalizeManagerMap,
  normalizeDriverSenders,
  allAllowedNumbers,
  driverSenderFor,
} = require('./lib/whatsapp');
const db = require('./lib/db');

const PORT = process.env.PORT || 3000;
const PUB = path.join(__dirname, 'public');
const MIME = { '.html': 'text/html', '.css': 'text/css', '.js': 'text/javascript', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon' };

// ---------- security: headers, same-origin, rate limit ----------
// CSP is set per-response (HTML pages carry a script nonce; see cspHeader).
const SEC_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
  'Strict-Transport-Security': 'max-age=31536000',
};
function cspHeader(nonce) {
  const script = nonce ? `script-src 'self' 'nonce-${nonce}'` : "script-src 'self'";
  return `default-src 'self'; ${script}; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'`;
}
function clientIP(req) {
  return String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || '?').split(',')[0].trim();
}
// simple in-memory sliding-window limiter (per IP+path, 60 s window)
const hits = new Map();
function rateLimited(req, p, limit) {
  const key = clientIP(req) + '|' + p;
  const now = Date.now();
  const w = (hits.get(key) || []).filter(t => now - t < 60000);
  if (w.length >= limit) return true;
  w.push(now);
  hits.set(key, w);
  if (hits.size > 5000) for (const k of hits.keys()) if (!(hits.get(k) || []).some(t => now - t < 60000)) hits.delete(k);
  return false;
}
function sameOriginOK(req, url) {
  const o = req.headers.origin;
  if (!o) return true; // non-browser clients (curl, WhatsApp, cron) send no Origin
  try { return new URL(o).host === url.host; } catch (e) { return false; }
}

// ---------- admin gate (public deployment safety) ----------
// Dashboard, CEO view, /admin and all write endpoints sit behind one password.
// Set BAKEGUARD_ADMIN_PASS in the environment. Sessions are random tokens
// (never the password itself), stored in memory with a 30-day expiry.
// Admin password: a fixed secret is strongly preferred. If none is set we generate a
// RANDOM one for the session (printed to the console) so the app is NEVER reachable
// with a known default like the old 'hope2026'.
const ADMIN_PASS = process.env.BAKEGUARD_ADMIN_PASS || (() => {
  const gen = crypto.randomBytes(18).toString('base64').replace(/[^A-Za-z0-9]/g, '').slice(0, 24);
  console.warn('\n[security] BAKEGUARD_ADMIN_PASS is not set — generated a RANDOM admin password for this session:\n           ' + gen + '\n           Set BAKEGUARD_ADMIN_PASS as an environment variable to keep it stable across restarts.\n');
  return gen;
})();
const ADMIN_PASS_SET = !!process.env.BAKEGUARD_ADMIN_PASS;
const sessions = new Map(); // token -> expiry (ms)
const SESSION_MS = 30 * 86400 * 1000;
function issueSession() {
  const now = Date.now();
  for (const [k, v] of sessions) if (v <= now) sessions.delete(k);
  if (sessions.size > 500) sessions.clear();
  const tok = crypto.randomBytes(24).toString('hex');
  sessions.set(tok, now + SESSION_MS);
  return tok;
}
function cookieToken(req) {
  const m = String(req.headers.cookie || '').match(/(?:^|;\s*)bg_admin=([^;]+)/);
  return m ? decodeURIComponent(m[1]) : null;
}
function constantTimeEq(a, b) {
  if (!a || !b) return false;
  const ha = crypto.createHash('sha256').update(String(a)).digest();
  const hb = crypto.createHash('sha256').update(String(b)).digest();
  return crypto.timingSafeEqual(ha, hb);
}
function adminAuthed(req, url) {
  const q = url.searchParams.get('pass');
  const h = req.headers['x-admin-pass'];
  const tok = cookieToken(req);
  if (tok && sessions.get(tok) > Date.now()) return true;
  if (q && constantTimeEq(q, ADMIN_PASS)) return true;
  if (h && constantTimeEq(h, ADMIN_PASS)) return true;
  return false;
}
function sendLogin(res, title = 'Admin', target = '/admin') {
  const sub = title === 'Admin' ? 'Engineer area. Enter the admin password to continue.' : 'Protected area. Enter the password to continue.';
  const nonce = crypto.randomBytes(16).toString('base64');
  const page = `<!doctype html><html><head><meta charset="utf-8"><title>${title} — HOPE Bakery by Badu</title>
<style>body{background:#1a0711;color:#fceef3;font:15px system-ui;display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0}
form{background:#2a0c1b;border:1px solid #46203a;border-radius:12px;padding:26px 28px;width:300px}
h2{margin:0 0 6px;font-size:18px}p{color:#cf9bb3;font-size:12px;margin:0 0 16px}
input{width:100%;box-sizing:border-box;background:#1a0711;border:1px solid #46203a;border-radius:8px;color:#fceef3;padding:10px 12px;font-size:15px}
button{width:100%;margin-top:12px;background:#b8531e;border:none;border-radius:8px;color:#fff;padding:10px;font-size:15px;cursor:pointer}</style></head>
<body><form id="login-form">
<h2>🍞 HOPE Bakery by Badu — ${title}</h2><p>${sub}</p>
<input name="p" type="password" placeholder="Password" autofocus>
<button type="submit">Unlock</button></form>
<script nonce="${nonce}">document.getElementById('login-form').addEventListener('submit', function (e) { e.preventDefault(); location = '${target}' + '?pass=' + encodeURIComponent(this.p.value); });<\/script></body></html>`;
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Content-Security-Policy': cspHeader(nonce) });
  res.end(page);
}

function sendJSON(res, code, obj) {
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(obj));
}
function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', c => { data += c; if (data.length > 1e6) { req.destroy(); reject(new Error('body too large')); } });
    req.on('end', () => { try { resolve(data ? JSON.parse(data) : {}); } catch (e) { reject(e); } });
    req.on('error', reject);
  });
}
// raw body (for HMAC signature verification — the exact bytes matter)
function readRaw(req) {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', c => { data += c; if (data.length > 1e6) { req.destroy(); reject(new Error('body too large')); } });
    req.on('end', () => resolve(data));
    req.on('error', reject);
  });
}
function serveStatic(req, res, p, nonce) {
  let file = path.join(PUB, p.replace(/^\/+/, ''));
  if (file !== PUB && !file.startsWith(PUB + path.sep)) { res.writeHead(403); return res.end('forbidden'); }
  if (!fs.existsSync(file) || !fs.statSync(file).isFile()) { res.writeHead(404); return res.end('not found'); }
  let body = fs.readFileSync(file);
  if (nonce && file.endsWith('.html')) {
    // per-response script nonce so inline scripts stay allowed without 'unsafe-inline'
    body = body.toString('utf8').replace(/<script(?![^>]*\bnonce=)/g, `<script nonce="${nonce}"`);
  }
  res.writeHead(200, { 'Content-Type': (MIME[path.extname(file)] || 'application/octet-stream') + '; charset=utf-8', 'Content-Security-Policy': cspHeader(nonce) });
  res.end(body);
}

function waCreds(state) {
  const wa = state.config.whatsapp || {};
  return {
    pnid: wa.phone_number_id || process.env.WA_PHONE_NUMBER_ID || '',
    token: wa.token || process.env.WA_TOKEN || '',
  };
}
function withDriverIdentity(text, driver, knownDrivers = []) {
  const body = String(text || '').trim();
  const code = String(driver || '').trim().toUpperCase();
  if (!body || !code) return body;
  const normalizedBody = ' ' + body.toUpperCase().replace(/[^A-Z0-9]+/g, ' ').trim() + ' ';
  const candidates = [code, ...knownDrivers.map(d => String(d || '').toUpperCase())]
    .map(d => String(d || '').replace(/[^A-Z0-9]+/g, ' ').trim())
    .filter(Boolean);
  if (candidates.some(d => normalizedBody.includes(' ' + d + ' '))) return body;
  if (/^TRIP\b/i.test(body)) {
    const rest = body.replace(/^TRIP\b/i, '').trim();
    // Strict command form: TRIP <driver> <dispatched> ...
    if (/^[A-Za-z0-9]+\s+\d+/.test(rest)) return body;
    return `TRIP ${code}${rest ? ' ' + rest : ''}`;
  }
  return `${code} ${body}`;
}
async function sendWhatsApp(state, to, text) {
  const { pnid, token } = waCreds(state);
  const recipient = normalizePhone(to);
  if (!pnid || !token || !recipient) return { ok: false, reason: 'not configured' };
  try {
    const resp = await fetch(`https://graph.facebook.com/v19.0/${pnid}/messages`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ messaging_product: 'whatsapp', to: recipient, type: 'text', text: { body: text } }),
    });
    const j = await resp.json().catch(() => ({}));
    return { ok: resp.ok, status: resp.status, error: j.error && j.error.message };
  } catch (e) {
    return { ok: false, error: String(e) };
  }
}
async function deliverWhatsApp(state, replies) {
  const { pnid, token } = waCreds(state);
  if (!pnid || !token) return { configured: false, sent: [] };
  const sent = [];
  for (const r of replies) sent.push({ to: r.to, ...(await sendWhatsApp(state, r.to, r.text)) });
  return { configured: true, sent };
}

// Real-time CEO/Manager alert push: the moment an inbound report triggers a flagged
// (critical) event, ping the CEO (and the site Manager) on WhatsApp immediately — not
// only at the 10 PM briefing. Honours the opt-out flags in Settings → WhatsApp.
async function pushImmediateAlerts(state, result) {
  const wa = (state.config && state.config.whatsapp) || {};
  if (wa.immediateAlerts === false) return null;
  const events = (result && result.events) || [];
  const flagged = events.filter(e => e && e.level === 'critical');
  if (!flagged.length) return null;

  const stamp = new Date().toISOString().slice(0, 16).replace('T', ' ');
  const lines = flagged.map(e => `🔴 ${e.title}${e.body ? '\n' + e.body : ''}`);
  const text = `🚨 BakeGuard LIVE ALERT (${stamp} UTC)\n${lines.join('\n\n')}\n\n— auto-sent the moment this was reported. Full daily wrap at 10 PM.`;

  state.log.unshift({
    id: 'imm' + Date.now().toString(36),
    date: todayStr(),
    ts: new Date().toISOString(),
    from: '⏰ Auto-alert',
    text: '(immediate alert triggered by an inbound report)',
    reply: text,
    events: flagged.map(e => e.title),
  });

  const sent = [];
  if (wa.ceo) {
    const r = await sendWhatsApp(state, wa.ceo, text);
    sent.push({ to: 'CEO', number: wa.ceo, ok: !!r.ok, error: r.error || r.reason });
  }
  const managers = wa.managers || {};
  if (wa.immediateManagerAlerts !== false) {
    for (const e of flagged) {
      if (!e.site) continue;
      for (const phone of phoneList(managers[e.site])) {
        const r = await sendWhatsApp(state, phone, text);
        sent.push({ to: 'Manager ' + e.site, number: phone, ok: !!r.ok, error: r.error || r.reason });
      }
    }
  }
  return sent;
}

// ---------------- scheduler: 9 PM nudge · 10 PM briefing · Sunday weekly ----
const sched = { nudge: null, brief: null, weekly: null };

async function pushReport(state, date, label, text) {
  state.log.unshift({
    id: 'sched' + Date.now().toString(36), date, ts: new Date().toISOString(),
    from: '⏰ Scheduler', text: label, reply: text, events: [],
  });
  if (state.log.length > 1000) state.log.length = 1000;
  let pushed = false;
  if (state.config.whatsapp.ceo) {
    const r = await sendWhatsApp(state, state.config.whatsapp.ceo, text);
    pushed = !!r.ok;
  }
  return { pushed };
}

async function runNudgeCheck() {
  const state = load();
  const events = runDataGapNudge(state);
  for (const ev of events) {
    const phones = phoneList((state.config.whatsapp.managers || {})[ev.site]);
    if (phones.length) {
      const results = [];
      for (const phone of phones) results.push(await sendWhatsApp(state, phone, ev.text));
      const n = state.nudges.filter(x => x.site === ev.site).pop();
      if (n) n.delivered = results.some(r => !!r.ok);
    }
  }
  if (events.length) {
    console.log(`[9PM nudge] ${events.map(e => e.site).join(', ')}`);
    save(state);
  }
}

async function runBriefingPush(isSunday) {
  const state = load();
  const date = todayStr();
  await pushReport(state, date, '10:00 PM daily briefing — auto-generated', briefingText(state, date));
  if (isSunday) await pushReport(state, date, 'Sunday 10:00 PM Weekly Business Review — auto-generated', weeklyReview(state, date));
  save(state);
  console.log(`[10PM] briefing pushed${isSunday ? ' + weekly' : ''}${state.config.whatsapp.ceo ? ' to CEO WhatsApp' : ' (logged only — set CEO phone to push)'}`);
}

setInterval(async () => {
  try {
    const now = new Date();
    const h = now.getUTCHours(); // Ghana = UTC
    const date = todayStr(now);
    if (h === 21 && sched.nudge !== date) { sched.nudge = date; await runNudgeCheck(); }
    if (h === 22 && sched.brief !== date) { sched.brief = date; await runBriefingPush(now.getUTCDay() === 0); }
  } catch (e) { console.error('scheduler error:', e); }
}, 60000);

// Catch-up on boot: if we came up after 9 PM / 10 PM today, do what we missed.
(async () => {
  try {
    const now = new Date();
    const date = todayStr(now);
    if (now.getUTCHours() >= 21 && sched.nudge !== date) { sched.nudge = date; await runNudgeCheck(); }
    if (now.getUTCHours() >= 22 && sched.brief !== date) { sched.brief = date; await runBriefingPush(now.getUTCDay() === 0); }
  } catch (e) { console.error('catch-up error:', e); }
})();

const server = http.createServer(async (req, res) => {
  // base must carry the real Host (with port) so url.host matches Origin checks
  const url = new URL(req.url, 'http://' + (req.headers.host || 'localhost'));
  const p = url.pathname;
  for (const [k, v] of Object.entries(SEC_HEADERS)) res.setHeader(k, v);
  res.setHeader('Content-Security-Policy', cspHeader(null)); // HTML pages override with a nonce
  if (rateLimited(req, '*global', 240)) return sendJSON(res, 429, { error: 'rate limited' });
  // ---------- static ----------
  if (req.method === 'GET' && p === '/robots.txt') {
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    return res.end('User-agent: *\nDisallow: /\n');
  }
  try {
    // ---------- open: health check ----------
    if (req.method === 'GET' && p === '/ping') return sendJSON(res, 200, { ok: true });

    // ---------- login-walled pages: dashboard, CEO view, admin ----------
    // One password (BAKEGUARD_ADMIN_PASS) protects everything. The login sets an
    // HttpOnly cookie (30 days); /logout clears it. Login attempts are rate-limited.
    const loginWall = (title, target, file) => {
      if (url.searchParams.get('pass') && rateLimited(req, target + ':login', 8)) {
        return sendJSON(res, 429, { error: 'too many login attempts — try again in a minute' });
      }
      if (!adminAuthed(req, url)) {
        console.log(`[access] ${target} denied (bad/no password) from ${clientIP(req)}`);
        return sendLogin(res, title, target);
      }
      if (url.searchParams.get('pass')) {
        console.log(`[access] ${target} LOGIN from ${clientIP(req)}`);
        res.writeHead(302, { Location: target, 'Set-Cookie': `bg_admin=${issueSession()}; Path=/; HttpOnly; Secure; Max-Age=2592000; SameSite=Lax` });
        return res.end();
      }
      console.log(`[access] ${target} viewed from ${clientIP(req)}`);
      return serveStatic(req, res, file, crypto.randomBytes(16).toString('base64'));
    };
    if (req.method === 'GET' && (p === '/' || p === '/index.html')) return loginWall('Dashboard', '/', '/index.html');
    if (req.method === 'GET' && p === '/ceo') return loginWall('CEO View', '/ceo', '/ceo.html');
    if (req.method === 'GET' && p === '/admin') return loginWall('Admin', '/admin', '/admin.html');
    if (req.method === 'GET' && p === '/logout') {
      const tok = cookieToken(req);
      if (tok) sessions.delete(tok);
      res.writeHead(302, { Location: '/', 'Set-Cookie': 'bg_admin=; Path=/; HttpOnly; Secure; Max-Age=0; SameSite=Lax' });
      return res.end();
    }
    // every write API: same-origin only (for browser callers), rate-limited, admin-gated
    if (req.method === 'POST' && p.startsWith('/api/')) {
      if (!sameOriginOK(req, url)) return sendJSON(res, 403, { error: 'cross-origin request rejected' });
      if (rateLimited(req, p, 30)) return sendJSON(res, 429, { error: 'rate limited' });
    }
    if (req.method === 'POST' && (p === '/api/config' || p === '/api/reset' || p === '/api/demo' || p === '/api/ingest') && !adminAuthed(req, url)) {
      return sendJSON(res, 401, { error: 'admin password required (x-admin-pass header, pass= query, or login at /admin)' });
    }
    // read APIs are business data — login required (cookie from the dashboard login)
    if (req.method === 'GET' && p.startsWith('/api/') && !adminAuthed(req, url)) {
      return sendJSON(res, 401, { error: 'login required — open the site and enter the password' });
    }
    // app assets (CSS/JS/logo) — login required; the login page itself is self-contained
    if (req.method === 'GET' && (p.startsWith('/style') || p.startsWith('/app') || p.startsWith('/logo'))) {
      if (!adminAuthed(req, url)) return sendJSON(res, 404, { error: 'not found' });
      return serveStatic(req, res, p);
    }

    // ---------- engine API ----------
    if (req.method === 'GET' && p === '/api/state') {
      const state = load();
      // never echo the WhatsApp token to any client (the admin GUI never reads it)
      const config = JSON.parse(JSON.stringify(state.config));
      if (config.whatsapp && config.whatsapp.token) config.whatsapp.token = '•••set•••';
      return sendJSON(res, 200, {
        params: state.params, config,
        stock: state.stock,
        production: state.production.slice(-120),
        trips: state.trips.slice(-120),
        creditRefusals: state.creditRefusals.slice(-50),
        remittances: state.remittances.slice(-50),
        nudges: state.nudges.slice(-20),
        delayedAcks: state.delayedAcks.slice(-20),
        radar: radarAdvice(state),
        summary: computeSummary(state),
      });
    }
    if (req.method === 'POST' && p === '/api/ingest') {
      const body = await readBody(req);
      const state = load();
      const result = ingest(state, { from: body.from || 'Manager', text: body.text || '' });
      save(state);
      const immediate = await pushImmediateAlerts(state, result);
      save(state);
      return sendJSON(res, 200, { reply: result.reply, events: result.events, immediateAlerts: immediate, summary: computeSummary(state) });
    }
    if (req.method === 'GET' && p === '/api/briefing') {
      const state = load();
      const date = url.searchParams.get('date') || todayStr();
      return sendJSON(res, 200, { date, text: briefingText(state, date) });
    }
    if (req.method === 'GET' && p === '/api/weekly') {
      const state = load();
      const date = url.searchParams.get('date') || todayStr();
      return sendJSON(res, 200, { date, text: weeklyReview(state, date) });
    }
    if (req.method === 'GET' && p === '/api/report') {
      const state = load();
      const type = url.searchParams.get('type') || 'weekly';
      const date = url.searchParams.get('date') || todayStr();
      let text;
      if (type === 'daily') text = briefingText(state, date);
      else if (type === 'monthly') text = monthlyReview(state, date);
      else if (type === 'yearly') text = yearlyReview(state, date);
      else text = weeklyReview(state, date);
      return sendJSON(res, 200, { type, date, text });
    }
    if (req.method === 'POST' && p === '/api/config') {
      const body = await readBody(req);
      const state = load();
      const changes = [];
      const DUNDER = new Set(['__proto__', 'constructor', 'prototype']); // prototype-pollution guard
      const logChange = (scope, field, oldV, newV) => {
        if (oldV !== newV) changes.push({ ts: new Date().toISOString(), by: body.by || 'Admin GUI', scope, field, old: oldV, new: newV });
      };
      if (body.network) {
        const n = state.params.network;
        for (const k of ['price', 'debtDays', 'debtEscalateDays', 'remGap', 'crateSize', 'cratesPerPole']) {
          if (body.network[k] !== undefined) {
            const oldV = n[k];
            n[k] = body.network[k] === '' || body.network[k] == null ? null : Number(body.network[k]);
            logChange('network', k, oldV, n[k]);
          }
        }
      }
      if (body.drivers) {
        state.params.drivers = state.params.drivers || {};
        for (const [drv, site] of Object.entries(body.drivers)) {
          if (DUNDER.has(drv)) continue;
          if (site && state.params.sites[site]) state.params.drivers[drv] = site;
          else delete state.params.drivers[drv];
        }
      }
      if (Array.isArray(body.ingredients)) {
        // Ingredient definitions (restock alerts). Replaces the list wholesale.
        state.params.ingredients = body.ingredients
          .map(i => ({
            key: String(i.key || '').trim().toLowerCase(),
            name: String(i.name || i.key || '').trim(),
            unit: String(i.unit || 'units').trim(),
            reorder: Number(i.reorder) || 0,
            critical: Number(i.critical) || 0,
            pricePerUnit: i.pricePerUnit != null ? Number(i.pricePerUnit) : null,
          }))
          .filter(i => i.key);
      }
      if (body.sites) {
        const numKeys = ['yield', 'batch', 'session', 'price', 'reorder', 'coverTarget', 'varMinor', 'varCrit', 'driverGap'];
        for (const [code, patch] of Object.entries(body.sites)) {
          if (DUNDER.has(code)) continue;
          if (state.params.sites[code]) {
            for (const k of numKeys) {
              if (patch[k] !== undefined && patch[k] !== '') { const oldV = state.params.sites[code][k]; state.params.sites[code][k] = patch[k] === null ? null : Number(patch[k]); logChange(code, k, oldV, state.params.sites[code][k]); }
              else if (patch[k] === '') { const oldV = state.params.sites[code][k]; state.params.sites[code][k] = null; logChange(code, k, oldV, null); }
            }
            if (patch.name) { const oldV = state.params.sites[code].name; state.params.sites[code].name = String(patch.name); logChange(code, 'name', oldV, state.params.sites[code].name); }
          }
        }
      }
      if (body.resetDefault && state.params.sites[body.resetDefault]) {
        const code = body.resetDefault;
        const def = defaultState().params.sites[code] || {};
        for (const [k, v] of Object.entries(def)) {
          if (state.params.sites[code][k] !== v) logChange(code, k, state.params.sites[code][k], v);
          state.params.sites[code][k] = v;
        }
      }
      if (changes.length && !body.dryRun) {
        state.paramLog = state.paramLog || [];
        state.paramLog.push(...changes);
        if (state.paramLog.length > 200) state.paramLog = state.paramLog.slice(-200);
      }
      if (body.dryRun) return sendJSON(res, 200, { ok: true, dryRun: true, changes, lastChange: changes.length ? changes[changes.length - 1] : null });
      if (body.whatsapp) {
        for (const k of ['phone_number_id', 'token', 'verify_token', 'ceo', 'immediateAlerts', 'immediateManagerAlerts']) {
          if (body.whatsapp[k] !== undefined) {
            const v = body.whatsapp[k];
            state.config.whatsapp[k] = (k === 'immediateAlerts' || k === 'immediateManagerAlerts')
              ? (v === true || v === 'true' || v === 'on' || v === 1)
              : k === 'ceo' ? normalizePhone(v) : String(v).trim();
          }
        }
        if (body.whatsapp.managers) {
          state.config.whatsapp.managers = normalizeManagerMap(
            body.whatsapp.managers,
            state.config.whatsapp.managers || {},
          );
        }
        if (Array.isArray(body.whatsapp.driverSenders)) {
          const driverSenders = normalizeDriverSenders(body.whatsapp.driverSenders)
            .filter(row => state.params.sites[row.site]);
          state.config.whatsapp.driverSenders = driverSenders;
          state.params.drivers = state.params.drivers || {};
          for (const row of driverSenders) state.params.drivers[row.driver] = row.site;
        }
      }
      save(state);
      const cfgOut = JSON.parse(JSON.stringify(state.config));
      if (cfgOut.whatsapp && cfgOut.whatsapp.token) cfgOut.whatsapp.token = '•••set•••';
      return sendJSON(res, 200, { ok: true, params: state.params, config: cfgOut, changes, lastChange: changes.length ? changes[changes.length - 1] : null });
    }
    if (req.method === 'GET' && p === '/api/param-log') {
      const state = load();
      const limit = Math.max(1, Math.min(200, Number(url.searchParams.get('limit')) || 10));
      const log = [...(state.paramLog || [])].slice(-limit).reverse();
      return sendJSON(res, 200, { log, total: (state.paramLog || []).length });
    }
    if (req.method === 'GET' && p === '/api/messages') {
      const limit = Math.max(1, Math.min(200, Number(url.searchParams.get('limit')) || 50));
      return sendJSON(res, 200, { messages: db.getMessages(limit) });
    }
    if (req.method === 'GET' && p === '/api/db-stats') {
      return sendJSON(res, 200, db.stats());
    }
    if (req.method === 'POST' && p === '/api/demo') {
      const state = seedDemo(load());
      save(state);
      return sendJSON(res, 200, { ok: true, summary: computeSummary(state) });
    }
    if (req.method === 'POST' && p === '/api/reset') {
      const state = load();
      // evidence preservation: automatic pre-reset backup before anything is wiped
      try { if (fs.existsSync(STATE_FILE)) fs.copyFileSync(STATE_FILE, STATE_FILE.replace(/\.json$/, '') + '_backup_pre_reset_' + Date.now() + '.json'); } catch (e) { console.warn('pre-reset backup failed:', e.message); }
      state.production = []; state.trips = []; state.stockLog = [];
      state.kioskDebt = []; state.alerts = []; state.log = [];
      save(state);
      return sendJSON(res, 200, { ok: true, summary: computeSummary(state) });
    }

    // ---------- WhatsApp webhook (Meta Cloud API) ----------
    if (p === '/webhook' && req.method === 'GET') {
      const state = load();
      const mode = url.searchParams.get('hub.mode');
      const token = url.searchParams.get('hub.verify_token');
      const challenge = url.searchParams.get('hub.challenge');
      // fail-closed: a verify token MUST be configured (admin panel or WA_VERIFY_TOKEN env)
      const expect = state.config.whatsapp.verify_token || process.env.WA_VERIFY_TOKEN || '';
      if (!expect) { res.writeHead(403, { 'Content-Type': 'text/plain' }); return res.end('forbidden: verify token not configured'); }
      const safeEq = (a, b) => crypto.timingSafeEqual(crypto.createHash('sha256').update(String(a)).digest(), crypto.createHash('sha256').update(String(b)).digest());
      if (mode === 'subscribe' && token && safeEq(token, expect)) {
        res.writeHead(200, { 'Content-Type': 'text/plain' });
        return res.end(challenge || '');
      }
      res.writeHead(403, { 'Content-Type': 'text/plain' });
      return res.end('forbidden');
    }
    if (p === '/webhook' && req.method === 'POST') {
      if (rateLimited(req, p, 20)) return sendJSON(res, 429, { error: 'rate limited' });
      const state = load();
      const wa = state.config.whatsapp || {};
      // 1) Meta signature verification (X-Hub-Signature-256 = HMAC-SHA256 of raw body, keyed by app secret)
      const appSecret = process.env.WA_APP_SECRET || wa.app_secret || '';
      const raw = await readRaw(req);
      if (!appSecret) return sendJSON(res, 403, { error: 'webhook disabled: set WA_APP_SECRET (Meta app secret) before connecting' });
      const sig = String(req.headers['x-hub-signature-256'] || '');
      const expected = 'sha256=' + crypto.createHmac('sha256', appSecret).update(raw, 'utf8').digest('hex');
      const sigOK = sig && sig.length === expected.length && crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expected));
      if (!sigOK) { console.log(`[security] webhook rejected: bad signature from ${clientIP(req)}`); return sendJSON(res, 403, { error: 'invalid webhook signature' }); }
      let payload;
      try { payload = JSON.parse(raw || '{}'); } catch (e) { return sendJSON(res, 400, { error: 'bad json' }); }
      // 2) sender allow-list: CEO, all per-site managers, and mapped driver phones.
      const allowed = allAllowedNumbers(wa);
      const replies = [];
      for (const entry of payload.entry || []) {
        for (const change of (entry.changes || [])) {
          const value = change.value || {};
          for (const msg of value.messages || []) {
            if (msg.type !== 'text' || !msg.text || !msg.text.body) continue;
            const from = normalizePhone(msg.from || '');
            if (!allowed.has(from)) {
              state.log.push({ ts: new Date().toISOString(), kind: 'webhook-reject', from: msg.from || '?', text: String(msg.text.body).slice(0, 120) });
              replies.push({ to: msg.from, text: '⛔ Unrecognised number. This line is reserved for HOPE Special Bread managers and registered drivers.' });
              continue;
            }
            const driverSender = driverSenderFor(wa, from);
            const messageText = driverSender
              ? withDriverIdentity(msg.text.body, driverSender.driver, Object.keys(state.params.drivers || {}))
              : msg.text.body;
            const result = ingest(state, { from: 'WhatsApp ' + (msg.from || '?'), text: messageText });
            await pushImmediateAlerts(state, result);
            replies.push({ to: msg.from, text: result.reply });
          }
          // message status callbacks (delivered/read) — ack only
        }
      }
      save(state);
      const delivery = await deliverWhatsApp(state, replies);
      return sendJSON(res, 200, { ok: true, queued: replies.length, delivery });
    }

    if (req.method !== 'GET' && req.method !== 'POST') return sendJSON(res, 405, { error: 'method not allowed' });
    return sendJSON(res, 404, { error: 'not found' });
  } catch (e) {
    // never leak stack traces / internal paths to the client
    console.error('[500]', e && e.stack || e);
    return sendJSON(res, 500, { error: 'internal error' });
  }
});

// First boot on a fresh instance (Render): no state file yet → restore the bundled
// seed so the dashboard isn't empty. A mounted persistent disk (/var/data) keeps it
// across redeploys; without a disk the seed is re-applied on each cold start.
const { FILE: STATE_FILE, SEED_FILE } = require('./lib/store');
try {
  if (!db.getStateDoc() && !fs.existsSync(STATE_FILE) && fs.existsSync(SEED_FILE)) {
    fs.mkdirSync(path.dirname(STATE_FILE), { recursive: true });
    fs.copyFileSync(SEED_FILE, STATE_FILE);
    console.log('State file not found — seeded from data/state.seed.json');
  }
  // Make SQLite the authoritative store at boot (populate from seed/file if empty).
  if (!db.getStateDoc()) { save(load()); console.log('SQLite store initialised from current state.'); }
} catch (e) { console.warn('state seed bootstrap skipped:', e.message); }

server.listen(PORT, '0.0.0.0', () => {
  console.log(`HOPE Bakery by Badu (HOPE Special Bread) listening on http://0.0.0.0:${PORT}`);
  console.log(`WhatsApp webhook: https://<your-host>/webhook`);
});
