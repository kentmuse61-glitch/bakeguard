# Deploy BakeGuard & Connect WhatsApp (HOPE Special Bread)

This guide takes the upgraded BakeGuard (v1.2.5) from this repo to a **live, WhatsApp-connected
ops system** for HOPE Special Bread (Mampong · Nkoranza · Techiman). The WhatsApp webhook and
reply engine are already coded — you only connect a Meta Business number and point it at the
running server.

> Prereqs: a GitHub account (repo already pushed), a [Render](https://render.com) account
> (free tier works), and a **Meta Business Portfolio / WhatsApp Business Account** with a phone
> number you can use for testing (a Meta *test* number works for dev; use your real number for live).

---

## 1) Deploy on Render (one-click Blueprint)

1. In Render → **New → Blueprint**.
2. Connect the `kentmuse61-glitch/bakeguard` repo (or your fork). Render reads `render.yaml`.
3. Render shows the `bakeguard` web service. Before creating:
   - The bootstrap login is **`hope2027`** if no environment value is set. Replace `BAKEGUARD_ADMIN_PASS` with a unique strong password before production.
   - Leave **`WA_APP_SECRET`** blank for now — you'll add it in step 4.
4. Click **Apply**. Render runs `npm ci` from `package-lock.json` (installs `better-sqlite3`) and starts
   `node server.js`. The health check hits `/ping`.
5. Open the service URL. You should see the dashboard login. Log in with the admin password.

> Free plan note: the free web service spins down when idle, and the free disk is ephemeral.
> For always-on production with a persistent DB, attach a **1 GB Disk** at mount path `/var/data`
> (BakeGuard auto-detects it) and use a paid web plan.

---

## 2) Configure the Meta WhatsApp side

1. Go to [developers.facebook.com](https://developers.facebook.com) → **My Apps → Create App**
   → type **Business** → add the **WhatsApp** product.
2. **WhatsApp → API Setup**:
   - Note your **Phone Number ID** (top of the page) and your **temporary** token (you'll replace it).
   - You do **not** need to set the webhook here yet.
3. **Permanent token** (so it doesn't expire in ~24h):
   - Meta Business Suite → **Settings → Users → System Users** → create a System User with
     `whatsapp_business_messaging` + `whatsapp_business_management` permissions → generate a token.
   - Copy that token — you'll paste it into BakeGuard.
4. **App Secret** (needed for webhook security):
   - App Dashboard → **Settings → Basic → App Secret** → copy it. This goes into Render, not BakeGuard's UI.

---

## 3) Point the Meta webhook at your server (and turn on security)

1. In Render, add the environment variable **`WA_APP_SECRET`** = the Meta App Secret from step 2.4,
   then **redeploy** the service. (Until this is set, the webhook intentionally rejects everything —
   that's the fail-closed behaviour.)
2. Back in Meta → **WhatsApp → Configuration → Webhook**:
   - **Callback URL:** `https://<your-render-host>/webhook`
   - **Verify token:** any string you choose (e.g. `bakeguard-verify`).
   - **Subscribe** to the **messages** field.
3. Meta sends a `GET` verification ping — BakeGuard answers it automatically (tested).

> Optional: set `WA_VERIFY_TOKEN` in Render instead of pasting the verify token in the UI — either works.

---

## 4) Enter your numbers in BakeGuard Admin

1. Open `https://<your-render-host>/admin` and log in.
2. **WhatsApp integration** card:
   - **Phone Number ID** (step 2.2) · **Permanent access token** (step 2.3) · **Verify token** (step 3.2).
   - **Manager phones:** MAM / NKZ / TCH manager numbers (the only numbers the webhook will accept).
   - **CEO phone:** where the 10 PM briefing + **immediate alerts** are sent.
   - ✅ **Push CEO alerts immediately** (default on) — flagged events ping the CEO the moment they're reported.
   - ✅ **Also notify the site Manager immediately** (default on).
3. Click **Save WhatsApp config**.

> Numbers are stored server-side (the token is write-only and never echoed). Only the numbers you
> enter here are accepted by the webhook — anyone else texting your number gets an "unrecognised
> number" reply.

---

## 5) Test it live

1. From a **configured Manager number**, send a WhatsApp message to your BakeGuard number, e.g.:
   - `PROD MAM 80 S1-11200 S2-10000` (a deliberately low session → should trigger a 🚨 CRITICAL alert)
   - `STOCK TCH 10` (below reorder → 🚨 low-flour alert)
2. You should see:
   - The COO reply on the same number.
   - The **CEO number receives an immediate 🚨 LIVE ALERT** (because critical alerts push in real time).
   - The message + alert appear in the dashboard **Message Log** and the **SQL database** panel in `/admin`.
3. At **22:00 UTC** (10 PM Ghana), the CEO gets the full daily briefing automatically. At **21:00 UTC**,
   any silent site's Manager gets a nudge. Sundays add the Weekly Review.

---

## 6) (Optional) Production WhatsApp number

When happy on the test number, switch the Meta configuration to your **production WhatsApp Business
number** (step 2 → add the real number, get its Phone Number ID + a fresh permanent token, update
`/admin`). The engine, scheduler and alert logic are identical — only the number changes.

---

## Troubleshooting

| Symptom | Fix |
|---|---|
| Webhook shows "forbidden / bad signature" | `WA_APP_SECRET` in Render is wrong or missing → set it and redeploy. |
| Meta can't verify the webhook | Callback URL must be exactly `https://<host>/webhook` (https, no trailing slash) and the verify token must match what's in `/admin`. |
| Messages from a manager are rejected | That phone number isn't in the Manager phones list in `/admin`. |
| No immediate CEO alert | CEO phone not set, or "Push CEO alerts immediately" is off, or the event wasn't `critical` (only critical events push in real time; minor/warn show at 10 PM). |
| DB empty in `/admin` SQL panel | Restart the service once; boot populates SQLite from the current state. |
| `npm ci` fails on deploy | Use the pinned Node 22 runtime (`package.json` requires `>=22 <23`); `better-sqlite3@11.10.0` is not compatible with Render's Node 26 default. |

## Environment variables (all optional except recommended for prod)

| Var | Purpose |
|---|---|
| `BAKEGUARD_ADMIN_PASS` | Shared Dashboard/CEO/admin password (`hope2027` if unset); replace with a unique strong secret in prod. |
| `WA_APP_SECRET` | Meta App Secret — **required** for webhook signature verification. |
| `WA_TOKEN` | Permanent WhatsApp token (or set in `/admin`). |
| `WA_PHONE_NUMBER_ID` | WhatsApp Phone Number ID (or set in `/admin`). |
| `WA_VERIFY_TOKEN` | Webhook verify token (or set in `/admin`). |
| `PORT` | Listen port (default 3000). |
| `BAKEGUARD_DATA_DIR` | Data dir (default `./data` or `/var/data` on Render disk). |
| `BAKEGUARD_DB` | SQLite file path (default `<data dir>/bakeguard.db`). |
