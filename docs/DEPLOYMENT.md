# WazzOCR — Deployment & Migration Handoff

This release adds a **multi-tenant management layer** (accounts, login, admin
dashboard, per-account config, bill analytics) on top of the existing WhatsApp →
Xero pipeline, backed by a **MySQL database on DigitalOcean**.

The existing live flow is **not changed in behaviour** — see "Safety" below.
This document is for whoever deploys on the server. No secrets are included here;
get the actual values from the project's local `.env`.

---

## 0l. Latest update — emails without a PDF get a label and a follow-up sheet

TNB sometimes sends the e-bill email without its PDF (only bg.png). The Gmail
script (`2026-12-08`) now labels such an email `WazzOCR-no-pdf` and adds a row
to the Google Sheet "WazzOCR - Emails without PDF" (created once in the
mailbox's Drive, under WazzOCR Bills): received, from, subject, account no.,
what arrived, a link to the email, Status (Open/Done), Action taken, Updated by.
Logged once per email; never blocks intake. No AI, no server change beyond the
expected script version.

Steps:
1. Pull `main` and restart the Node app (Settings then expects `2026-12-08`).
2. Download the Gmail script from Settings, paste over the old one, keep local
   edits (`SOURCE_LABEL`, `PROCESSED_LABEL`), Save.
3. Run `setup` once: the script now needs Google Sheets permission. Until it is
   granted, the minute trigger fails with "authorisation required".

---

## 0k. Unlock PDFs by the name in the e-bill greeting

A Unifi bill for a company that is NOT a connected Xero org still failed
("could not be opened") because the password prefix was built only from the
connected org names. Unifi e-bills greet the registered name ("Hi ASCENT BLOOM
SDN. BHD."), which is exactly the name the password uses. The Gmail script
(`2026-12-07b`) now sends the first 2 KB of the email's plain-text body; the
server reads the greeting from it and tries that prefix too (plus the Xero
orgs). No AI is used — just qpdf on the server, as before.

Steps:
1. Run `node scripts/add-email-channel-tables.js` (adds `email_messages.body_snippet`).
   The app tolerates the column being absent, so order vs. deploy is not critical.
2. Pull `main` and restart the Node app (Settings then expects `2026-12-07b`).
3. Download the Gmail script from Settings, paste over the old one, Save. Keep
   local edits (`SOURCE_LABEL`, `PROCESSED_LABEL`).

---

## 0j. Latest update — email channel reads PDF attachments only

E-bill emails kept sending their own pictures (TNB's `bg.png` background) as
attachments, each read as a "bill" and failed. The email channel now takes
**PDF only**: the Gmail script (`2026-12-07`) sends only PDF attachments and
lists everything else as "ignored (only PDF is accepted)"; the server refuses
non-PDF files from the email channel too, so an older pasted script cannot
send pictures either. WhatsApp is unchanged (photos still work there).

No migration. Steps:
1. Pull `main` and restart the Node app (Settings then expects `2026-12-07`).
2. Download the Gmail script from Settings, paste over the old one, Save. Keep
   local edits (e.g. `SOURCE_LABEL`, `PROCESSED_LABEL`).

---

## 0i. Password-protected PDFs (Unifi e-bills) are unlocked

Symptom: every Unifi e-bill failed with a ticket ("The PDF specified is password
protected"). Unifi locks the PDF with the first three letters of the registered
name + "@" + the last four digits of the account number (e.g. `ayu@9909`).

Emailed PDFs are now checked before the AI reads them; a locked one is unlocked
by trying every Xero org name prefix × every 6+ digit number in the subject and
file name (Unifi subjects carry "Account No: 7042409909"). The AI and the Xero
attachment get the unlocked copy; the Drive copy stays as received. If nothing
opens it, the email fails with a plain "password-protected" message, no ticket.

Needs the `qpdf` binary (`apt install qpdf`; already on the production server).
No migration, no Gmail script change. Failed Unifi emails can be retried with
**Process again** on the Email tab.

---

## 0h. Gmail script skips e-bill background pictures (TNB bg.png)

Symptom: every TNB e-bill sent two files, the real PDF and `bg.png` (the
email's background picture, ~34 KB), which failed as "No bill found". Gmail
itself lists only the PDF as an attachment.

Gmail script `2026-12-04` also treats a picture as part of the email's design
when it sits inside a `multipart/related` block, or the HTML points to it by
Content-Location or by file name (`src=`, `background=`, `url(…)`), not only by
`cid:` or `inline`.

No server migration. Steps:
1. Pull `main` and restart the Node app (Settings then expects `2026-12-04`).
2. Download the Gmail script from Settings, paste over the old one, Save. Keep
   any local edits (e.g. `SOURCE_LABEL`, `PROCESSED_LABEL`).

---

## 0g. Gmail script stays inside Google's daily Gmail quota

Symptom: every Apps Script run failed with **"Service invoked too many times for
one day: gmail."** The script re-read every email of the last 3 days each minute
(search, open each thread, list attachments, download raw MIME, re-label), about
120,000 Gmail calls a day against a free account's ~20,000.

Gmail script `2026-11-12b`:
- searches only mail since the last good run (`after:<time>`, 2 min overlap);
- skips a message already handled (`done_<id>` in Script Properties) before
  touching its attachments;
- labels a thread only when something new in it was handled;
- prunes handled-message records older than 30 days once a day.
A quiet minute is now **one** Gmail call (~1,500/day).

No server migration. Steps:
1. Pull `main` and restart the Node app (Settings then expects `2026-11-12b`).
2. Download the Gmail script from Settings, paste over the old one, Save.
3. Google resets the Gmail quota about 24 hours after it was used up; runs keep
   failing until then. The first run afterwards catches up on the last 3 days
   (emails that arrived meanwhile are not lost), then runs are ~1 s.

---

## 0f. Email: real PDF/JPG/PNG attachments only (server checklist)

Fixes bills invented from e-bill emails' logos and icons (TNB e-bills sent their
layout pictures as image parts; each was read as a "bill"). Now:

- The Gmail script (`2026-11-12`) sends only **real attachments**: pictures the
  email's HTML shows (`cid:` or `inline`) are never sent, nor are pictures under
  20 KB (icons).
- Only **PDF, JPG and PNG** are accepted — the file name *and* the content type
  must agree, and the server checks the actual bytes (a renamed `.exe` is
  refused). ZIP, EXE, Word, HEIC etc. are ignored.
- What was left out is listed on the email in the Email tab ("Not processed").
- **Safety net:** until the new script is pasted, the server refuses every
  *picture* from that account (PDFs still go through), so an old script cannot
  send icons again.
- Fields the AI returns are cut to their column sizes (a very long supplier /
  billed-to used to fail the save).

1. Pull `main`, run the migration again (adds `email_messages.ignored_files`):
   ```bash
   node scripts/add-email-channel-tables.js
   ```
2. Restart the Node app.
3. Settings shows **script out of date** → download the Gmail script, paste it
   over the old one, Save. (No need to run `setup` or `installTrigger` again.)
4. Test with one TNB e-bill email: exactly **one** bill (from the PDF), and the
   email's detail lists the logos under "Not processed".

---

## 0e. Every bill file saved to Google Drive (server checklist)

Every PDF or photo WazzOCR receives — by **email or WhatsApp**, whether it was
created, needs review, was a duplicate or could not be read — is saved to the
account's email-channel Gmail Drive under
`WazzOCR Bills / <month> / Created | Needs review | Duplicate | Failed`,
named like `2026-11-10 KSL PROPERTIES SDN BHD KSLP-R-IV-000232 - email #42.pdf`.

How: WazzOCR copies each file to `data/archive/` as it arrives (new table
`drive_archive`), labels it once processed, and the Gmail script collects up to
5 waiting files per run, saves them to Drive and tells WazzOCR to delete its
copy. Only accounts whose Gmail script is checking in are captured; files not
collected within 30 days are dropped. Switch: Settings → Email channel →
*Save a copy of every bill to this Gmail's Google Drive* (on by default).

Changed: new `lib/driveArchive.js`; `lib/emailIntake.js`, `models/emailInbox.js`,
`public/email-inbox.js`, `public/account.html`, `integrations/gmail-intake/Code.gs`,
migration + schema. **`server.js` gains one line** at the top of the
`/api/whatsapp/process-file` handler (`captureWhatsapp(req, res)`), which copies
the file and reads the handler's reply; the WhatsApp processing is unchanged.

1. Pull `main`, run the migration again (adds `drive_archive`,
   `email_settings.drive_archive`, `email_attachments.archive_id`):
   ```bash
   node scripts/add-email-channel-tables.js
   ```
2. Restart the Node app.
3. Settings shows **script out of date**. Download the Gmail script again, paste
   it over the old one in the Apps Script project, Save, then **run `setup`
   once** — it now asks for **Google Drive** permission. Allow it. (Until then
   files wait on the server; the trigger keeps running.)
4. Check: send a bill by email and one by WhatsApp. Within a few minutes both
   are in Drive under `WazzOCR Bills / <this month> / …`, and Settings says
   "N saved in the last 24h".

---

## 0d. Gmail script run time (server checklist)

Settings → Email channel now shows how much of Google's daily trigger allowance
(about 90 min/day on a free Gmail) the Gmail script used in the last 24 hours,
turning orange at 70% and red at 90%. Each script run reports its duration on
the next heartbeat; rows go in the new `email_script_runs` table (kept 3 days).

1. Pull `main` on the server and run the migration again (idempotent; adds
   `email_script_runs`):
   ```bash
   node scripts/add-email-channel-tables.js
   ```
2. Restart the Node app.
3. Settings → Email channel shows **script out of date**. Download the Gmail
   script again, paste it over the old one in the Apps Script project, Save.
   The trigger keeps running; no need to run `installTrigger` again. The run
   time line fills in after a few minutes.

---

## 0c. Email channel (server checklist)

Adds a second intake door: supplier bills **emailed** to an account's Gmail
mailbox (Ayu Borneo: `ayuborneowazzocr@gmail.com`). Same method as Signum
Unidash — a Google Apps Script inside that Gmail posts every PDF/photo to
WazzOCR with the account's external API key. Processing reuses the WhatsApp
pipeline unchanged (same AI prompt, COA, org matching, Xero draft, `bills` rows
with `source = 'email'`), so the monthly count and billing include email.

**The WhatsApp code is not changed.** New files only, plus small hooks:

| File | Change |
|---|---|
| `lib/emailIntake.js` | **New.** Intake API, background processing, WhatsApp org picker, Email tab/Settings API. |
| `models/emailInbox.js` | **New.** Email tables access. |
| `scripts/add-email-channel-tables.js` | **New.** Migration (3 tables). |
| `integrations/gmail-intake/Code.gs` | **New.** The Apps Script (downloaded pre-filled from Settings). |
| `public/email-inbox.js` | **New.** Email tab + Settings → Email channel card. |
| `server.js` | **One block added** just above `app.listen(...)`: `require('./lib/emailIntake').mount(app, {...})`. |
| `public/account.html` | Email tab, Settings card slot, **Channel** column on Unmatched, email sender in Bills "Sent from". |
| `db/schema.sql` | The 3 new tables appended (reference). |

If the server's copy of `server.js` / `account.html` is newer than this folder,
**apply the hooks by hand rather than overwriting** — they are small and marked.

1. Upload the files above, then run the migration (idempotent):
   ```bash
   node scripts/add-email-channel-tables.js
   ```
   No new env vars. `PUBLIC_APP_URL` (already set) is used to fill in the script.
2. Restart the Node app.
3. As Ayu Borneo (or admin logged in as them): **Settings → Email channel**
   - Gmail address `ayuborneowazzocr@gmail.com`, the Gmail password (shown to
     everyone on the account with a show/hide eye; stored encrypted with
     `APP_ENCRYPTION_KEY`, not used by the intake), WhatsApp number for org
     questions (e.g. `60125011057`), Save.
   - Already ran the migration for an earlier build? Run it again — it adds the
     `email_settings.gmail_password` column.
   - If their WhatsApp channel is **restricted**, that number must also be under
     *Allowed phone numbers*, or its replies to the org question are ignored.
   - **Download Gmail script** (fills in the address + API key; generates the key
     if the account had none).
4. Signed in to `ayuborneowazzocr@gmail.com`: script.google.com → New project →
   paste → Save → run `setup` (allow permissions) → optionally `seedProcessed`
   (skip old mail) → `installTrigger`. Settings shows **connected** within a minute.

Verify: email a PDF bill to the Gmail. Within ~1–2 min it appears under
**Email** tab; a matched bill is in Xero and the Bills tab (Sent from = sender
email); an unclear one is in **Unmatched** with Channel = Email and the WhatsApp
number gets the numbered org question.

---

## 0b. Plans & phone restriction (server checklist)

Adds a **plan** per account (`trial` / `paid`) and a per-channel **phone
restriction** (only listed sender numbers may use a channel; others are silently
ignored). Trial accounts share one Wazzup channel and are routed by sender phone.

Changed files: `server.js` (new `/api/whatsapp/authorize`), `webhook.php` (auth
gate), `admin.html`, `account.html`, plus new models/libs. **Deploy both
`server.js` and `webhook.php`.**

1. Run the migration (idempotent). It **backfills every existing account to
   `paid`** and leaves phone restriction **off**, so live clients (Ayu Borneo)
   are unaffected. New accounts default to `trial`.
   ```bash
   node scripts/add-plans-and-phone-restriction.js
   ```
   No new env vars.
2. **Activate the trial plan when ready** (optional, in the Admin UI):
   - Accounts page → *Trial default channel* → confirm the channel id
     (seeded to the Fusion Demo Wazzup channel).
   - Open that channel's account (Zi Rong Test) → Connections → set the channel
     to **🔒 Restricted**, and add the numbers allowed on it (including your own
     test number, or it'll stop processing your messages).
   - For each trial account: set plan = `trial`, then add their phone number(s)
     under Connections → *Allowed phone numbers*.
3. Restart the Node app.

Verify: `node scripts/db-test.js` lists `wazzup_channel_phones`; the admin account
page shows a **Plan** dropdown; a restricted channel ignores messages from
unlisted numbers.

---

## 0. Latest update — error tickets (server checklist)

This release adds **support-ticket error tracking + admin WhatsApp alerts**.
Customers now get a generic message with a reference code (e.g. `WZ-7K3M9Q`)
instead of raw errors like "JSON not parsed"; every error is recorded in a new
`support_tickets` table and you look codes up in **Admin → Tickets**.

**Two files changed: `server.js` (Node bridge) AND `webhook.php` (public
webhook receiver) — deploy BOTH.** If they're served from different locations,
upload each to its own location. After pulling the new code on the server:

1. Create the new table (idempotent — safe to re-run):
   ```bash
   node scripts/add-support-tickets-table.js
   ```
2. Add **one** new line to `.env` — the admin phone(s) to alert on each error
   (comma-separated, international digits only, no `+` or spaces):
   ```
   WAZZUP_ERROR_NOTIFY_PHONES=60123456789,60198765432
   ```
   - This is the **only** new env var. Leave it **empty** (or omit it) to still
     record tickets in the DB but send no WhatsApp alert.
   - No other credentials are needed: the alert is sent from the **existing**
     system Wazzup channel already configured via `WAZZUP_CHANNEL_ID` /
     `WAZZUP_API_KEY` (or `FUSION_WAZZUP_CHANNEL_ID` / `FUSION_WAZZUP_API_KEY`
     if you set those). If neither is set, tickets are still recorded — only the
     WhatsApp alert is skipped (logged as a warning).
3. Make sure the updated **`webhook.php`** is in place wherever the public
   webhook is served (it calls the Node bridge to mint tickets).
4. Restart the Node app (your usual PM2 / systemd command).

**How to verify the server supports this upgrade** (after the steps above):
- `node scripts/db-test.js` → the printed table list now includes
  **`support_tickets`**.
- Re-running `node scripts/add-support-tickets-table.js` prints
  *"Table support_tickets already exists — nothing to do."*
- Log in to the admin dashboard → the top bar shows a **Tickets** tab and the
  Tickets page loads (empty until the first error).
- End-to-end (optional): send a deliberately bad file on a registered channel →
  the customer gets the generic *"reference WZ-…"* message (not a raw error), a
  row appears under **Admin → Tickets**, and — if `WAZZUP_ERROR_NOTIFY_PHONES`
  is set — the admin phone receives a WhatsApp alert.

Nothing else changes; no data migration, no behaviour change to the happy path.

---

## 1. What changed (code)

New backend modules and pages were added; the core pipeline (`server.js`,
`webhook.php`) is mostly unchanged except for additive hooks.

New / changed:
- `db/` — MySQL connection (verified TLS) + `schema.sql`.
- `models/` — accounts, users, bills, coa, wazzup channels, xero connections, settings.
- `auth/`, `admin/`, `user/` — login/session/invite + admin & user API routers.
- `lib/` — crypto (token/key encryption), csv, wazzup sender, tokens.
- `scripts/` — `db-migrate.js`, `create-admin.js`, `migrate-legacy-data.js`, `db-test.js`.
- HTML pages: `login.html`, `claim.html`, `reset.html`, `account.html`, `admin.html`.
- `server.js` — mounts `/auth`, `/admin`, `/api/me`; logs bill outcomes to MySQL
  **only when a Wazzup channel is registered in the DB** (otherwise no-op).
- `webhook.php` — forwards `channelId` to the bridge; now shows customers a
  generic message + ticket code on error instead of the raw error text.
- `index.html` — Scan tab removed; now requires login (redirects to `/login.html`).
- **Error tickets (this release):** `support_tickets` table, `models/supportTickets.js`,
  `lib/errorNotify.js`, `scripts/add-support-tickets-table.js`, a Tickets view in
  `admin.html`, and `/admin/tickets` API routes. See section 0 for the deploy steps.
- New dependency: **`mysql2`** (run `npm install`).

---

## 2. New runtime requirements

### a) Install the new dependency
```bash
npm install        # picks up mysql2 from package.json
```

### b) Environment variables (add to the server's `.env`)
These are **gitignored**, so they are NOT pushed — add them on the server:
```
DB_HOST=<digitalocean mysql host>
DB_PORT=25060
DB_NAME=wazzocr
DB_USER=<db user>
DB_PASSWORD=<db password>
DB_CA_CERT=./certs/do-ca.crt
APP_ENCRYPTION_KEY=<64-hex-char key — MUST match the value used locally>
```
> `APP_ENCRYPTION_KEY` is critical: Wazzup API keys and Xero tokens are stored
> AES-encrypted in the shared DB. The server must use the **same key** that
> encrypted them, or it can't decrypt. Copy it verbatim from local `.env`.

**Bills Hub premises register (optional):**
```
BILLHUB_URL=https://billhub.fusioneta.com.my
BILLHUB_TOKEN=<must match BILLHUB_SERVICE_TOKEN in Bills Hub's .env>
BILLHUB_TIMEOUT_MS=8000
```
> Before creating a bill, WazzOCR sends every address block it read to Bills
> Hub and asks which Xero organisation pays that premises and which contact
> to file it under — a mapping the finance team maintains on Bills Hub's
> **Recharge → Address rules** tab. A row in it beats the name matching,
> which is inference from what is printed on the bill.
>
> **Leave `BILLHUB_URL` unset and nothing changes.** The lookup is skipped
> and bills are routed by name matching exactly as before, so this can be
> deployed before Bills Hub is ready for it.
>
> A premises nobody has mapped, and a Bills Hub that cannot be reached, both
> fall back to name matching — but they are logged differently (`[register]`
> lines), because the second one means a bill may have been routed by a
> guess during an outage and the log is the only record of it.

**Signing in to Bills Hub with this session (optional):**
```
SESSION_COOKIE_DOMAIN=.fusioneta.com.my
```
> Widens the `wz_session` cookie to the parent domain, so the browser sends
> it to Bills Hub on `billhub.fusioneta.com.my` as well. Bills Hub, running
> with `AUTH_SOURCE=wazzocr`, reads that cookie and this app's `users` table
> — so whoever signs in here is signed in there, with no second password.
>
> The **Bills Hub** button on the account page appears whenever `BILLHUB_URL`
> is set. It is only a link: there is no token and nothing is handed over.
>
> Only widen the cookie to a domain whose subdomains you control — every one
> of them can read it. Unset, the cookie stays host-only exactly as before
> and Bills Hub keeps its own sign-in.
>
> `is_super_admin` on **this** app's users decides who can read Bills Hub's
> Activity log once that mode is on.
>
> **Everyone already signed in must sign out and in again.** Widening the
> cookie changes nothing about the ones already in people's browsers: those
> stay host-only to this app and are never sent to Bills Hub, so the button
> lands on a login page. A fresh sign-in issues the widened one.
>
> If somebody signed out *before* this app was redeployed with the fix that
> clears both variants, their browser may be holding a stale host-only
> cookie alongside the new one. Clear site data for both hosts and sign in
> once more.

**Error alerting (optional but recommended):**
```
WAZZUP_ERROR_NOTIFY_PHONES=60123456789,60198765432
```
> When the pipeline errors, the customer now gets a generic message with a
> ticket code (e.g. `WZ-7K3M9Q`) instead of a raw stack/JSON error, and the
> failure is recorded in the `support_tickets` table. If this var is set, the
> on-call admin phone(s) also get a WhatsApp alert (sent from the FusionETA
> system channel; deduped to one per identical error / 10 min). Leave empty to
> record tickets without sending alerts. Run the migration once:
> `node scripts/add-support-tickets-table.js`.

### c) The DigitalOcean CA certificate (file)
DigitalOcean MySQL requires verified TLS. Provide the CA cert one of two ways:
- **File:** upload `certs/do-ca.crt` to the server (it's gitignored), keep
  `DB_CA_CERT=./certs/do-ca.crt`, **or**
- **Inline:** set `DB_CA_CERT_PEM="-----BEGIN CERTIFICATE-----\n...\n-----END CERTIFICATE-----"`
  in `.env` (the code checks this first, falls back to the file).

Upload over SSH:
```bash
ssh USER@SERVER 'mkdir -p /path/to/app/certs'
scp certs/do-ca.crt USER@SERVER:/path/to/app/certs/do-ca.crt
```

### d) Database schema
The schema already exists on the shared DB, but the migrate script is
idempotent (`CREATE TABLE IF NOT EXISTS`), so it's safe to (re)run:
```bash
node scripts/db-migrate.js
```

### e) Verify connectivity
```bash
node scripts/db-test.js     # prints "Connected OK" + lists every table by name
```
The list should include `support_tickets` once this release's migration has run.

---

## 3. Safety — why the live flow will NOT break

- **Bill logging is additive and lazy.** The pipeline writes to MySQL only when
  the incoming Wazzup channel is **registered in the DB**. Until you register
  Ayu Borneo's channel, the WhatsApp → Xero flow runs exactly as before and
  nothing is written to MySQL. Any DB error in logging is swallowed and never
  blocks bill creation.
- **The `data/` JSON files are untouched.** `xero-tokens.json`, `bills.json`,
  `pending-bills.json`, etc. are still read/written by the live flow. The
  migration script reads them **read-only**.
- **`db/index.js` is lazy** — it only connects on the first auth/admin request,
  so a missing DB config can't crash startup of the existing endpoints.
- **One behaviour change to confirm:** `index.html` (the web dashboard) now
  requires a login. After deploy, dashboard users need an account (create the
  first admin with `node scripts/create-admin.js <email> <password> "<name>"`).
  The WhatsApp webhook flow itself needs no login.

---

## 4. Migrating the old data → new database

### What old data exists (in `data/` on the server)
| File | Contents | Target |
|---|---|---|
| `bills.json` | created Xero bills history | `bills` (status=success) |
| `pending-bills.json` | unmatched/queued bills | `bills` (status=pending) |
| `ai-settings.json` | provider + model | account settings |
| `master-coa.json` (repo root) | Ayu Borneo COA | `coa_accounts` |
| `.env WAZZUP_CHANNEL_ID` | the WhatsApp channel | `wazzup_channels` |
| `xero-tokens.json` | Xero OAuth tokens | **NOT migrated** (reconnect fresh) |

### The migration script (idempotent, safe to re-run)
```bash
node scripts/migrate-legacy-data.js
# optional: --account="Ayu Borneo"   (default name)
```
It will:
1. Create the "Ayu Borneo" account (if missing).
2. Apply `ai-settings.json` to the account.
3. Seed the account's COA from `master-coa.json` (only if empty).
4. Register the Wazzup channel from `.env` (only if not already linked).
5. Import historical bills from `bills.json` + `pending-bills.json`
   (only if the account currently has zero bills, to avoid duplicates).

It does **not** migrate Xero tokens and does **not** modify any `data/` file.

### Recommended cutover order (zero downtime)
1. Deploy code, `npm install`, add `.env` vars + CA cert, run `db-test.js`.
2. `node scripts/create-admin.js <you@…> <password> "<name>"` (your admin login).
3. `node scripts/migrate-legacy-data.js` (seeds account + COA + channel + history).
4. Restart the Node app.
5. Send one test bill on the registered channel → confirm it appears in the
   admin dashboard and the WhatsApp reply is unchanged.

---

## 5. Questions for the server/ops side

1. **Process manager & restart:** how is `server.js` run (PM2 / systemd /
   Passenger / pm2-cpanel)? We need the correct restart command after deploy.
2. **App directory** on the server (where `server.js` lives) — for the scp paths.
3. **Outbound network:** can the server reach `*.db.ondigitalocean.com:25060`
   (TLS)? DigitalOcean DBs often need the server's IP added to the **trusted
   sources / firewall**. Please confirm or add the server IP.
4. **`.env` + cert transfer:** confirm the secure method to place `.env` values
   and `certs/do-ca.crt` on the server (we'll provide them out-of-band).
5. Any objection to `index.html` now requiring login for the web dashboard?

Once 1–4 are confirmed we can do the cutover in the order in section 4.
