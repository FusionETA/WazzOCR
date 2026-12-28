const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const crypto = require('crypto');

const express = require('express');
const multer = require('multer');
const dotenv = require('dotenv');

dotenv.config();

// Claude transport (reads ANTHROPIC_API_KEY lazily, so it must load after dotenv).
const claudeApi = require('./lib/claude');

const app = express();
app.set('trust proxy', true);
const upload = multer({ storage: multer.memoryStorage() });

const PORT = Number(process.env.PORT || 3000);
const APP_ROOT = __dirname;
const DATA_DIR = path.join(APP_ROOT, 'data');
const UPLOAD_DIR = path.join(DATA_DIR, 'uploads');
const TOKEN_FILE = path.join(DATA_DIR, 'xero-tokens.json');
const STATE_FILE = path.join(DATA_DIR, 'xero-auth-state.json');
const BILLS_FILE = path.join(DATA_DIR, 'bills.json');
const PENDING_FILE = path.join(DATA_DIR, 'pending-bills.json');
const AI_SETTINGS_FILE = path.join(DATA_DIR, 'ai-settings.json');
const BILL_STATUS_CRON_LOG_FILE = path.join(DATA_DIR, 'bill-status-cron.log');
const BILL_STATUS_RUN_STATE_FILE = path.join(DATA_DIR, 'bill-status-last-run.json');
const WHATSAPP_STATE_FILE = path.join(DATA_DIR, 'whatsapp-state.json');
const XERO_IDENTITY_BASE = 'https://login.xero.com/identity/connect';
const XERO_API_BASE = 'https://api.xero.com/api.xro/2.0';
const XERO_CONNECTIONS_URL = 'https://api.xero.com/connections';
const FALLBACK_SUPPLIER_NAME = 'ImportWazzOCR Supplier';

const {
  XERO_CLIENT_ID,
  XERO_CLIENT_SECRET,
  XERO_REDIRECT_URI = `http://localhost:${PORT}/api/xero/callback`,
  PUBLIC_APP_URL = '',
  XERO_SCOPES = 'openid profile email offline_access accounting.invoices accounting.contacts accounting.settings accounting.attachments',
  XERO_DEFAULT_ACCOUNT_CODE = '',
  XERO_DEFAULT_TAX_TYPE = 'NONE',
  XERO_DEFAULT_CURRENCY = 'MYR',
  GROQ_API_KEY = '',
  GEMINI_API_KEY = '',
  DEFAULT_AI_PROVIDER = 'gemini',
  WHATSAPP_AUTO_CREATE_XERO_BILLS = 'false',
  BILL_STATUS_CRON_SECRET = ''
} = process.env;

// Provider catalogue (lib/aiModels) + this process's API-key checks. Shared with
// admin/router.js so the admin dropdown and the router agree on what exists.
const { PROVIDERS: AI_MODEL_CATALOGUE, providerForModel } = require('./lib/aiModels');

const API_KEYS = {
  GROQ_API_KEY,
  GEMINI_API_KEY,
  get ANTHROPIC_API_KEY() { return process.env.ANTHROPIC_API_KEY || ''; }
};

const AI_PROVIDERS = Object.fromEntries(
  Object.entries(AI_MODEL_CATALOGUE).map(([key, provider]) => [
    key,
    { ...provider, hasKey: () => Boolean(API_KEYS[provider.envKey]) }
  ])
);

// True when at least one provider has an API key — the second-pass coders skip
// silently rather than erroring when nothing is configured.
function anyAiKey() {
  return Object.values(AI_PROVIDERS).some((p) => p.hasKey());
}

// ── Master Chart of Accounts (expense + COGS) ───────────────────────────────
// Loaded from master-coa.json at the repo root. These are the standardised
// codes loaded into every outlet's Xero, used to let the AI assign an account
// code per bill line item. Falls back to an empty list if the file is missing.
const MASTER_COA_FILE = path.join(APP_ROOT, 'data', 'master-coa.json');
let MASTER_EXPENSE_ACCOUNTS = [];
let MASTER_EXPENSE_CODES = new Set();
function loadMasterCoa() {
  try {
    const raw = fs.readFileSync(MASTER_COA_FILE, 'utf8');
    const parsed = JSON.parse(raw);
    const list = Array.isArray(parsed) ? parsed : (parsed.accounts || []);
    MASTER_EXPENSE_ACCOUNTS = list
      .filter((a) => a && a.code && a.name)
      .map((a) => ({ code: String(a.code).trim(), name: String(a.name).trim(), category: a.category || '' }));
    MASTER_EXPENSE_CODES = new Set(MASTER_EXPENSE_ACCOUNTS.map((a) => a.code));
    console.log(`[coa] Loaded ${MASTER_EXPENSE_ACCOUNTS.length} master expense/COGS accounts.`);
  } catch (err) {
    MASTER_EXPENSE_ACCOUNTS = [];
    MASTER_EXPENSE_CODES = new Set();
    console.warn(`[coa] Could not load ${MASTER_COA_FILE}: ${err.message}. Account-code assignment disabled.`);
  }
}
loadMasterCoa();

// Account-agnostic base extraction prompt. Used as the fallback when the DB has
// no general prompt configured; the admin-editable DB value overrides it.
const { DEFAULT_GENERAL_PROMPT } = require('./lib/defaultPrompts');
const premisesRegister = require('./lib/premisesRegister');

function ensureConfig() {
  const missing = ['XERO_CLIENT_ID', 'XERO_CLIENT_SECRET'].filter((key) => !process.env[key]);
  if (missing.length) {
    throw new Error(`Missing Xero environment config: ${missing.join(', ')}`);
  }
}

async function ensureDataDir() {
  await fsp.mkdir(DATA_DIR, { recursive: true });
}

async function ensureUploadDir() {
  await fsp.mkdir(UPLOAD_DIR, { recursive: true });
}

// ── JSON file store: atomic writes + per-file serialisation ────────────────
// The JSON stores under data/ are read-modify-written by concurrent requests
// (a WhatsApp batch drops a dozen SOAs at once, each its own /process-file)
// and by the in-process bill-status cron. Doing that with a plain
// readFile/writeFile pair produced two distinct bugs:
//
//  1. Torn reads (ticket WZ-H2YP2Y). fsp.writeFile truncates the file to zero
//     and streams the new bytes back in chunks. A read that lands mid-write
//     gets a prefix, and JSON.parse dies with "Unterminated string in JSON at
//     position N" — N being however far the writer had got. On a 592 KB
//     pending-bills.json that surfaced to the customer as a support ticket.
//  2. Lost updates. read → mutate → write spans awaits, so two concurrent
//     appends both start from the same list and the second write silently
//     discards the first one's record.
//
// Fixed here by writing to a temp file and rename()ing it over the target —
// rename is atomic, so a reader always sees a whole file, old or new — and by
// giving callers withJsonLock() to serialise a whole read-modify-write cycle.
// Every mutation of a shared store below runs inside that lock.
const jsonFileLocks = new Map();
function withJsonLock(filePath, fn) {
  const prev = jsonFileLocks.get(filePath) || Promise.resolve();
  // The queue is chained on a swallowed copy so one failed mutation can't
  // reject every operation waiting behind it.
  const next = prev.then(fn, fn);
  jsonFileLocks.set(filePath, next.then(() => {}, () => {}));
  return next;
}

async function readJson(filePath, fallback = null) {
  try {
    const raw = await fsp.readFile(filePath, 'utf8');
    return JSON.parse(raw);
  } catch (error) {
    if (error.code === 'ENOENT') return fallback;
    throw error;
  }
}

async function writeJson(filePath, data) {
  await ensureDataDir();
  const tmpPath = `${filePath}.tmp-${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
  try {
    await fsp.writeFile(tmpPath, JSON.stringify(data, null, 2));
    await fsp.rename(tmpPath, filePath);
  } catch (error) {
    await fsp.unlink(tmpPath).catch(() => {});
    throw error;
  }
}

function basicAuthHeader(clientId, clientSecret) {
  return `Basic ${Buffer.from(`${clientId}:${clientSecret}`).toString('base64')}`;
}

function urlEncode(body) {
  return new URLSearchParams(body).toString();
}

function isoNow() {
  return new Date().toISOString();
}

function normalizeBaseUrl(value) {
  return String(value || '').trim().replace(/\/+$/, '');
}

function isLocalHost(hostname) {
  return ['localhost', '127.0.0.1', '::1'].includes(String(hostname || '').toLowerCase());
}

function getRequestOrigin(req) {
  const forwardedProto = req.get('x-forwarded-proto');
  const proto = (forwardedProto || req.protocol || 'http').split(',')[0].trim();
  const host = req.get('x-forwarded-host') || req.get('host') || `localhost:${PORT}`;
  return `${proto}://${host}`;
}

function getOAuthRedirectUri(req) {
  const requestOrigin = normalizeBaseUrl(getRequestOrigin(req));
  const requestHostname = (() => {
    try {
      return new URL(requestOrigin).hostname;
    } catch {
      return '';
    }
  })();

  if (isLocalHost(requestHostname)) {
    return XERO_REDIRECT_URI || `${requestOrigin}/api/xero/callback`;
  }

  const publicBase = normalizeBaseUrl(PUBLIC_APP_URL);
  if (publicBase) {
    return `${publicBase}/api/xero/callback`;
  }

  return `${requestOrigin}/api/xero/callback`;
}

function toIsoExpiry(expiresInSeconds) {
  return new Date(Date.now() + expiresInSeconds * 1000).toISOString();
}

function isTokenExpiringSoon(tokens) {
  if (!tokens?.expiresAt) return true;
  return Date.now() >= new Date(tokens.expiresAt).getTime() - 60_000;
}

function decodeJwtPayload(token) {
  try {
    const part = String(token || '').split('.')[1];
    if (!part) return {};
    return JSON.parse(Buffer.from(part, 'base64url').toString('utf8'));
  } catch {
    return {};
  }
}

function getGrantIdentity(tokens = {}) {
  const claims = decodeJwtPayload(tokens.idToken);
  return {
    userId: tokens.userId || claims.sub || null,
    email: tokens.email || claims.email || null,
    name: tokens.name || claims.name || [claims.given_name, claims.family_name].filter(Boolean).join(' ') || null
  };
}

function getConnectionTenantId(connection) {
  return connection?.tenantId || connection?.id || null;
}

function tenantBelongsToGrant(grant, tenantId) {
  return Boolean(tenantId && (grant.connections || []).some((c) => getConnectionTenantId(c) === tenantId));
}

function buildGrantId(tokens, connections) {
  const identity = getGrantIdentity(tokens);
  if (identity.userId) return `user:${identity.userId}`;
  if (identity.email) return `email:${identity.email.toLowerCase()}`;
  const tenantIds = (connections || []).map(getConnectionTenantId).filter(Boolean).sort().join('|');
  return `grant:${crypto.createHash('sha256').update(`${tenantIds}:${tokens.refreshToken || ''}`).digest('hex').slice(0, 16)}`;
}

function normalizeTokenGrant(tokens = {}, connections = tokens.connections || [], existing = {}) {
  const identity = getGrantIdentity(tokens);
  const now = isoNow();
  return {
    ...existing,
    id: existing.id || buildGrantId(tokens, connections),
    userId: identity.userId,
    email: identity.email,
    name: identity.name,
    accessToken: tokens.accessToken,
    refreshToken: tokens.refreshToken,
    idToken: tokens.idToken,
    scope: tokens.scope,
    tokenType: tokens.tokenType,
    expiresAt: tokens.expiresAt,
    connections: Array.isArray(connections) ? connections : [],
    createdAt: existing.createdAt || tokens.createdAt || tokens.updatedAt || now,
    updatedAt: now
  };
}

// The file token store (xero-tokens.json) is RETIRED — the DB (xero_grants /
// xero_connections) is the single source of truth. These remain as inert stubs
// so any lingering legacy caller is a harmless no-op rather than reviving the
// dual-store rotation race that consumed Xero's single-use refresh tokens.
async function loadTokenStore() {
  return { grants: [], updatedAt: isoNow() };
}

async function saveTokenStore() {
  // no-op: never write xero-tokens.json again.
}

function mergeGrantConnections(grants) {
  const byTenant = new Map();
  for (const grant of grants || []) {
    for (const connection of grant.connections || []) {
      const tenantId = getConnectionTenantId(connection);
      if (!tenantId) continue;
      const previous = byTenant.get(tenantId);
      if (!previous || String(grant.updatedAt || '') >= String(previous.grantUpdatedAt || '')) {
        byTenant.set(tenantId, {
          ...connection,
          tenantId,
          grantId: grant.id,
          connectedBy: grant.email || grant.name || grant.userId || null,
          grantUpdatedAt: grant.updatedAt || null
        });
      }
    }
  }
  return [...byTenant.values()].sort((a, b) => String(a.tenantName || '').localeCompare(String(b.tenantName || '')));
}

function normalizeDateString(value) {
  if (!value) return undefined;
  const trimmed = String(value).trim();
  if (!trimmed) return undefined;

  // Already ISO (YYYY-MM-DD): use as-is.
  if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) return trimmed;

  // Day-first numeric formats common on Malaysian invoices:
  //   DD/MM/YYYY, DD-MM-YYYY, DD.MM.YYYY (also 2-digit year).
  // `new Date()` reads these as US month-first, so 20/04/2026 becomes an
  // Invalid Date (no month 20) and the date silently drops. Parse explicitly.
  const dmy = trimmed.match(/^(\d{1,2})[\/.\-](\d{1,2})[\/.\-](\d{2}|\d{4})$/);
  if (dmy) {
    let day = parseInt(dmy[1], 10);
    let month = parseInt(dmy[2], 10);
    let year = parseInt(dmy[3], 10);
    if (year < 100) year += 2000;
    // Assume day-first. Only flip to month-first when the layout proves it
    // (second field > 12, so it can only be the day).
    if (month > 12 && day <= 12) {
      [day, month] = [month, day];
    }
    if (month < 1 || month > 12 || day < 1 || day > 31) return undefined;
    const dt = new Date(Date.UTC(year, month - 1, day));
    if (Number.isNaN(dt.getTime())) return undefined;
    return dt.toISOString().slice(0, 10);
  }

  // Fallback for textual dates like "30 Apr 2026" / "April 30, 2026".
  // `new Date()` reads these as LOCAL midnight; on a UTC+8 server toISOString()
  // then gives the previous day (Ayu Borneo, 2026-12-25: every Unifi bill dated
  // a day early). Take the local calendar date instead.
  const parsed = new Date(trimmed);
  if (Number.isNaN(parsed.getTime())) return undefined;
  const pad = (n) => String(n).padStart(2, '0');
  return `${parsed.getFullYear()}-${pad(parsed.getMonth() + 1)}-${pad(parsed.getDate())}`;
}

function normalizeNumber(value, fallback = 0) {
  const cleaned = typeof value === 'string'
    ? value.replace(/,/g, '').replace(/[^\d.-]/g, '')
    : value;
  const num = Number(cleaned);
  return Number.isFinite(num) ? num : fallback;
}

function firstPresent(...values) {
  return values.find((value) => value !== undefined && value !== null && value !== '');
}

function safeEquals(a, b) {
  const left = Buffer.from(String(a || ''));
  const right = Buffer.from(String(b || ''));
  return left.length === right.length && crypto.timingSafeEqual(left, right);
}

function escapeXeroString(value) {
  return String(value).replace(/"/g, '\\"');
}

function buildWhereClause(parts) {
  return parts.filter(Boolean).join('&&');
}

function getFirstItem(payload, key) {
  const list = payload?.[key];
  return Array.isArray(list) && list.length ? list[0] : null;
}

const ARCHIVED_BILL_STATUSES = new Set(['DELETED', 'VOIDED', 'MISSING', 'NOT_FOUND']);

function isArchivedBillStatus(status) {
  return ARCHIVED_BILL_STATUSES.has(String(status || '').toUpperCase());
}

function isArchivedBillRecord(record) {
  return Boolean(record?.archivedAt || isArchivedBillStatus(record?.status));
}

function hasCreatedXeroBill(outcome) {
  return Boolean(outcome?.status === 'created' && outcome?.xero?.invoiceId);
}

function isActiveXeroBillStatus(status) {
  return !isArchivedBillStatus(status);
}

function makeExistingBillError(invoice) {
  const error = new Error(`An active bill with invoice number "${invoice.InvoiceNumber}" already exists in Xero.`);
  error.statusCode = 409;
  error.payload = {
    duplicate: true,
    voided: false,
    invoiceId: invoice.InvoiceID,
    invoiceNumber: invoice.InvoiceNumber,
    status: invoice.Status,
    contactName: invoice.Contact?.Name || null
  };
  return error;
}

function collectValidationMessages(node, messages = [], seen = new Set()) {
  if (!node || typeof node !== 'object') {
    return messages;
  }

  if (Array.isArray(node.ValidationErrors)) {
    for (const item of node.ValidationErrors) {
      if (item?.Message && !seen.has(item.Message)) {
        seen.add(item.Message);
        messages.push(item.Message);
      }
    }
  }

  for (const value of Object.values(node)) {
    if (Array.isArray(value)) {
      for (const child of value) {
        collectValidationMessages(child, messages, seen);
      }
    } else if (value && typeof value === 'object') {
      collectValidationMessages(value, messages, seen);
    }
  }

  return messages;
}

function formatXeroError(payload, fallbackStatus) {
  if (fallbackStatus === 401 || payload?.Detail === 'AuthorizationUnsuccessful') {
    return 'Xero authorization failed. Please reconnect Xero.';
  }

  const validationMessages = collectValidationMessages(payload);
  if (validationMessages.length) {
    return `Xero validation failed: ${validationMessages.join(' | ')}`;
  }

  return (
    payload?.Detail ||
    payload?.Message ||
    `Xero request failed (${fallbackStatus})`
  );
}

// A Xero response with no JSON body still carries the reason — in the status and
// the rate-limit headers. Turn it into a message a human can act on.
function humanizeSeconds(seconds) {
  const total = Number(seconds);
  if (!Number.isFinite(total) || total <= 0) return null;
  const h = Math.floor(total / 3600);
  const m = Math.round((total % 3600) / 60);
  if (h && m) return `${h}h ${m}m`;
  if (h) return `${h}h`;
  return `${Math.max(m, 1)}m`;
}

function describeNonJsonXeroResponse(response, text, method, pathname) {
  const body = String(text || '').trim().replace(/\s+/g, ' ').slice(0, 200);
  if (response.status === 429) {
    const problem = response.headers.get('x-rate-limit-problem') || 'unknown';
    const retryAfter = response.headers.get('retry-after');
    const scope = /day/i.test(problem) ? 'daily' : /minute/i.test(problem) ? 'per-minute' : problem;
    const wait = humanizeSeconds(retryAfter);
    // Say only what is certain: a 429 is refused before Xero processes it, so
    // nothing changed there. Don't mention "the bill" — this same message is
    // raised by reads (the status scan) where no bill was being created.
    return `Xero ${scope} API limit reached for this organisation${wait ? ` — resets in ${wait}` : ''}. The request was refused, so nothing changed in Xero.`;
  }
  if (response.status === 401) return 'Xero authorization failed. Please reconnect Xero.';
  if (response.status >= 500) {
    // A 5xx can land either side of Xero applying the change, so do NOT claim
    // it was not applied — say what is actually known and let the caller check.
    return `Xero is temporarily unavailable (${response.status}, no response body). Try again shortly and check Xero before re-sending.`;
  }
  return `Xero returned a ${response.status} with ${body ? `a non-JSON body: ${body}` : 'an empty body'} (${method} ${pathname}).`;
}

// Append the full non-JSON Xero reply to xero-diag.log so the next occurrence is
// diagnosable after the fact (status + rate-limit headers + body snippet).
function xeroDiag(response, text, method, pathname, tenantId) {
  try {
    const headers = ['x-rate-limit-problem', 'retry-after', 'x-daylimit-remaining', 'x-minlimit-remaining', 'x-apilimit-remaining', 'content-type']
      .map((h) => `${h}=${response.headers.get(h) ?? '-'}`)
      .join(' ');
    const body = String(text || '').replace(/\s+/g, ' ').slice(0, 500);
    const line = `[xero-diag] ${new Date().toISOString()} ${response.status} ${method} ${pathname} tenant=${tenantId || '-'} ${headers} body=${body || '(empty)'}`;
    console.error(line);
    fs.appendFileSync(path.join(APP_ROOT, 'xero-diag.log'), line + '\n');
  } catch (_) { /* diagnostics must never break the request */ }
}

function isInvalidInvoiceModificationStatusError(error) {
  const text = [
    error?.message,
    error?.payload ? JSON.stringify(error.payload) : ''
  ].filter(Boolean).join(' ');
  return /invoice not of valid status for modification/i.test(text);
}

function mergeBillReference(notes, invoiceNo) {
  const ref = String(notes || '').trim();
  const no = String(invoiceNo || '').trim();
  if (!no) return ref || undefined;
  if (ref && ref.toLowerCase().includes(no.toLowerCase())) return ref.slice(0, 255);
  return (ref ? `${no} | ${ref}` : no).slice(0, 255);
}

function retryPayloadWithoutInvoiceNumber(invoicePayload, bill) {
  const invoice = { ...(invoicePayload?.Invoices?.[0] || {}) };
  delete invoice.InvoiceID;
  delete invoice.InvoiceNumber;
  invoice.Reference = mergeBillReference(invoice.Reference, bill?.invoiceNo);
  if (Array.isArray(invoice.LineItems)) {
    invoice.LineItems = invoice.LineItems.map((line) => {
      const clean = { ...line };
      delete clean.LineItemID;
      return clean;
    });
  }
  return { Invoices: [invoice] };
}

async function restoreInvoiceNumberOnCreatedBill(invoiceId, invoiceNumber, tenantId) {
  const number = String(invoiceNumber || '').trim();
  if (!invoiceId || !number) return null;
  const payload = {
    Invoices: [
      {
        InvoiceID: invoiceId,
        InvoiceNumber: number
      }
    ]
  };
  const updatedPayload = await xeroApi(`/Invoices/${encodeURIComponent(invoiceId)}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload)
  }, tenantId);
  return getFirstItem(updatedPayload, 'Invoices');
}

// ── File storage helpers ────────────────────────────────────────────────────

const MIME_EXT = {
  'image/jpeg': '.jpg',
  'image/jpg': '.jpg',
  'image/png': '.png',
  'image/gif': '.gif',
  'image/webp': '.webp',
  'image/bmp': '.bmp',
  'image/tiff': '.tif',
  'image/heic': '.heic',
  'image/heif': '.heif',
  'application/pdf': '.pdf'
};

function mimeToExt(mime) {
  return MIME_EXT[String(mime || '').toLowerCase()] || '.bin';
}

function mimeFromFilename(name) {
  const ext = path.extname(String(name || '')).toLowerCase().replace(/^\./, '');
  const byExt = {
    pdf: 'application/pdf',
    jpg: 'image/jpeg',
    jpeg: 'image/jpeg',
    png: 'image/png',
    gif: 'image/gif',
    webp: 'image/webp',
    bmp: 'image/bmp',
    tif: 'image/tiff',
    tiff: 'image/tiff',
    heic: 'image/heic',
    heif: 'image/heif'
  };
  return byExt[ext] || '';
}

async function saveUploadedBuffer(buffer, mime) {
  await ensureUploadDir();
  const id = crypto.randomUUID();
  const filename = `${id}${mimeToExt(mime)}`;
  await fsp.writeFile(path.join(UPLOAD_DIR, filename), buffer);
  return filename;
}

async function readUploadedFile(filename) {
  return fsp.readFile(path.join(UPLOAD_DIR, filename));
}

async function deleteUploadedFile(filename) {
  if (!filename) return;
  try {
    await fsp.unlink(path.join(UPLOAD_DIR, filename));
  } catch (error) {
    if (error.code !== 'ENOENT') {
      console.error(`Failed to delete uploaded file ${filename}:`, error.message);
    }
  }
}

// ── Persistent stores: bills, pending, AI settings ──────────────────────────

async function loadBills() {
  return (await readJson(BILLS_FILE, [])) || [];
}

async function saveBillRecord(record) {
  return withJsonLock(BILLS_FILE, async () => {
    const list = await loadBills();
    list.unshift(record);
    await writeJson(BILLS_FILE, list);
    return record;
  });
}

// Blind whole-list overwrite. Safe only when the caller read the list moments
// ago; anything that holds a list across slow work (Xero round-trips) must
// merge inside withJsonLock instead — see refreshStoredBillStatuses.
async function saveBills(list) {
  return withJsonLock(BILLS_FILE, () => writeJson(BILLS_FILE, list));
}

async function logBillStatusCron(entry) {
  await ensureDataDir();
  await fsp.appendFile(BILL_STATUS_CRON_LOG_FILE, `${JSON.stringify(entry)}\n`);
}

async function loadPendingBills() {
  return (await readJson(PENDING_FILE, [])) || [];
}

async function getPendingBill(id) {
  const list = await loadPendingBills();
  return list.find((item) => item.id === id) || null;
}

async function appendPendingBill(record) {
  return withJsonLock(PENDING_FILE, async () => {
    const list = await loadPendingBills();
    list.unshift(record);
    await writeJson(PENDING_FILE, list);
    return record;
  });
}

async function removePendingBill(id) {
  return withJsonLock(PENDING_FILE, async () => {
    const list = await loadPendingBills();
    const idx = list.findIndex((item) => item.id === id);
    if (idx === -1) return null;
    const [removed] = list.splice(idx, 1);
    await writeJson(PENDING_FILE, list);
    return removed;
  });
}

async function loadAiSettings() {
  const stored = await readJson(AI_SETTINGS_FILE, null);
  if (stored?.provider && AI_PROVIDERS[stored.provider]) {
    const validModels = AI_PROVIDERS[stored.provider].models;
    return {
      provider: stored.provider,
      model: validModels.includes(stored.model) ? stored.model : AI_PROVIDERS[stored.provider].defaultModel
    };
  }
  const fallback = AI_PROVIDERS[DEFAULT_AI_PROVIDER] ? DEFAULT_AI_PROVIDER : 'gemini';
  return { provider: fallback, model: AI_PROVIDERS[fallback].defaultModel };
}

// The settings an AI call should run under, most specific first:
//   1. the account's own ai_model (set per account in the admin page)
//   2. the global data/ai-settings.json
//   3. DEFAULT_AI_PROVIDER from .env
// The account row stores the model; its provider is derived, so the two can
// never disagree. An account pointing at a provider with no API key configured
// falls back to the global setting rather than failing every one of its bills.
async function resolveAiSettings() {
  const fallback = await loadAiSettings();
  const store = xeroAccountCtx.getStore();
  if (!store || !store.accountId) return fallback;
  let account = null;
  try { account = await require('./models/accounts').getById(store.accountId); }
  catch (err) { console.error('[ai] could not read account settings:', err.message); }
  const model = account && account.ai_model;
  const provider = providerForModel(model);
  if (!provider || !AI_PROVIDERS[provider].hasKey()) return fallback;
  return { provider, model };
}

async function saveAiSettings({ provider, model }) {
  if (!AI_PROVIDERS[provider]) {
    throw new Error(`Unknown AI provider: ${provider}`);
  }
  const validModels = AI_PROVIDERS[provider].models;
  const final = {
    provider,
    model: validModels.includes(model) ? model : AI_PROVIDERS[provider].defaultModel
  };
  await writeJson(AI_SETTINGS_FILE, final);
  return final;
}

// ── Tenant matching: Malaysia-aware multi-strategy scorer ───────────────────
//
// Strategies (highest scoring wins, ties → ambiguous → null):
//   exact (after normalization)               score 100
//   prefix containment (one starts with other) 95
//   parenthetical-initials  e.g. (SP) ↔ Sri Petaling
//                                              92
//   substring containment                      88
//   all-tokens-contained (shorter ⊂ longer)    82
//   Levenshtein distance 1                     78
//   Levenshtein distance 2 (on long strings)   72
//   token Jaccard ≥ 0.7                        65
//
// Threshold to accept: 70. Ambiguous if top two scores tie within 3 points.

function levenshtein(a, b) {
  if (a === b) return 0;
  const al = a.length;
  const bl = b.length;
  if (al === 0) return bl;
  if (bl === 0) return al;

  const prev = new Array(al + 1);
  const curr = new Array(al + 1);
  for (let j = 0; j <= al; j++) prev[j] = j;

  for (let i = 1; i <= bl; i++) {
    curr[0] = i;
    for (let j = 1; j <= al; j++) {
      const cost = b[i - 1] === a[j - 1] ? 0 : 1;
      curr[j] = Math.min(
        prev[j] + 1,
        curr[j - 1] + 1,
        prev[j - 1] + cost
      );
    }
    for (let j = 0; j <= al; j++) prev[j] = curr[j];
  }
  return prev[al];
}

// Malaysian + common business legal suffixes. These are LEGAL FORM markers only —
// we deliberately do NOT include brand-meaningful words like "Holdings", "Group",
// "Services", "Trading" because those are part of the company's identity, not its
// legal form, and stripping them collapses distinct companies.
// Order matters — longer/more-specific tokens first so "sdn bhd" is stripped as a unit.
const COMPANY_SUFFIX_TOKENS = [
  'sendirian berhad', 'sdn bhd', 'sendirian bhd', 'sdn berhad',
  'berhad', 'bhd',
  'pte ltd', 'private limited', 'pte ltd.',
  'limited', 'ltd',
  'plt', 'llp',
  'corporation', 'corp',
  'incorporated', 'inc',
  'gmbh',
  'company',
  // Malaysian shorthand for Sdn Bhd. Without it "Ayu Borneo management S/B"
  // kept "s/b" in its core, failed the spelled-out-branch check (40) and the
  // verbatim cross-check moved the bill to the parent company (88).
  's/b'
];

// Words that introduce a "care of" / forwarding party — anything after these
// is NOT part of the billed entity's identity.
const CARE_OF_MARKERS = [
  /\s+c\/o\s+.*$/i,
  /\s+c\\o\s+.*$/i,
  /\s+care\s+of\s+.*$/i,
  /\s+attn:?\s+.*$/i,
  /\s+attention:?\s+.*$/i,
  /\s+a\/c\s+.*$/i        // "A/C" (account) lines
];

function stripCareOf(name) {
  let s = name;
  for (const re of CARE_OF_MARKERS) s = s.replace(re, '');
  return s.trim();
}

// Light normalization — for comparison only. Preserves parenthetical groups so
// we can detect abbreviations like "(SP)" separately.
function normalizeName(value) {
  return String(value || '')
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[,]/g, ' ')
    .replace(/\./g, '')         // drop periods (sdn. bhd. → sdn bhd)
    .replace(/&/g, ' and ')
    .replace(/\s+/g, ' ')
    .trim();
}

// Heavier normalization — strips care-of, parenthetical abbreviations, and
// trailing legal/business suffix tokens. Used as the "core identity" form.
function normalizeCompanyCore(value) {
  let s = normalizeName(value);
  s = stripCareOf(s);
  s = s.replace(/\s*\([^)]*\)\s*/g, ' ').trim();   // drop "( ... )" groups
  s = s.replace(/[()]/g, ' ').trim();

  // Strip trailing suffix tokens iteratively (handles "abc sdn bhd plt")
  let changed = true;
  while (changed) {
    changed = false;
    for (const suf of COMPANY_SUFFIX_TOKENS) {
      const re = new RegExp(`(?:^|\\s)${suf.replace(/\s+/g, '\\s+')}\\s*$`, 'i');
      if (re.test(s)) {
        s = s.replace(re, '').trim();
        changed = true;
      }
    }
  }
  return s.replace(/\s+/g, ' ').trim();
}

function tokenize(s) {
  return String(s || '').split(/\s+/).filter(Boolean);
}

function initialsOf(s) {
  return tokenize(s).map((t) => t[0] || '').join('');
}

// Extract a trailing parenthetical group, e.g. "ayu borneo (sp)" → { core: "ayu borneo", abbrev: "sp" }
function extractParentheticalAbbrev(normalized) {
  const m = String(normalized || '').match(/^(.*?)\s*\(([a-z0-9]+)\)\s*$/i);
  if (!m) return { core: normalized, abbrev: null };
  return { core: m[1].trim(), abbrev: m[2].toLowerCase() };
}

// Branch tag = the first "( ... )" group, care-of stripped and "fka" groups
// ignored: "AYU BORNEO (SABAH) SDN BHD C/O EMJ" → "sabah". The core form
// drops these groups, so without this every branch of a group scores the same.
function branchTagOf(value) {
  const s = stripCareOf(normalizeName(value));
  const re = /\(([^)]*)\)/g;
  let m;
  while ((m = re.exec(s))) {
    const tag = m[1].replace(/\s+/g, ' ').trim();
    if (tag && !/^(fka|formerly)\b/.test(tag)) return tag;
  }
  return null;
}

function branchTagsEqual(a, b) {
  if (a === b) return true;
  // "(sp)" ↔ "(sri petaling)"
  return initialsOf(a) === b || initialsOf(b) === a;
}

function scoreMatch(billRaw, tenantRaw) {
  const billNorm = normalizeName(billRaw);
  const tenantNorm = normalizeName(tenantRaw);
  if (!billNorm || !tenantNorm) return { score: 0, reason: 'empty' };

  const billCore = normalizeCompanyCore(billRaw);
  const tenantCore = normalizeCompanyCore(tenantRaw);

  // The branch tag is needed by every rule below, not just the exact-core one.
  const billTag = branchTagOf(billRaw);
  const tenantTag = branchTagOf(tenantRaw);

  // Strongest signals first on the "core" identity (suffixes stripped).
  if (billCore && tenantCore && billCore === tenantCore) {
    if (billTag && tenantTag && !branchTagsEqual(billTag, tenantTag)) {
      return { score: 40, reason: 'branch-mismatch' };
    }
    if (!billTag !== !tenantTag) {
      // One side names a branch and the other does not, with identical cores
      // — so there are no extra words that could stand for that branch.
      // "Ayu Borneo (MK)" is not "Ayu Borneo". Previously scored 90 and was
      // accepted, which filed branch bills into the parent company.
      return { score: 40, reason: 'branch-missing' };
    }
    return { score: 100, reason: 'exact-core' };
  }
  if (billNorm === tenantNorm) {
    return { score: 100, reason: 'exact-norm' };
  }

  // Parenthetical-initials match: "Ayu Borneo (SP)" ↔ "Ayu Borneo Sri Petaling"
  const billPar = extractParentheticalAbbrev(billNorm);
  const tenPar = extractParentheticalAbbrev(tenantNorm);
  const checkAbbrev = (abbrev, abbrevCore, otherFull) => {
    if (!abbrev || !abbrevCore || !otherFull) return false;
    const otherCore = normalizeCompanyCore(otherFull);
    const acCore = normalizeCompanyCore(abbrevCore);
    if (!otherCore.startsWith(acCore)) return false;
    const rest = otherCore.slice(acCore.length).trim();
    if (!rest) return false;
    const initials = initialsOf(rest).toLowerCase();
    // Direct initials, or contiguous prefix of initials (rare but safe)
    return initials === abbrev || initials.startsWith(abbrev);
  };
  if (checkAbbrev(billPar.abbrev, billPar.core, tenantRaw)) {
    return { score: 92, reason: 'parenthetical-initials' };
  }
  if (checkAbbrev(tenPar.abbrev, tenPar.core, billRaw)) {
    return { score: 92, reason: 'parenthetical-initials' };
  }

  // Branch guard. Every rule below this point compares names by overlap
  // alone, which cannot tell "Ayu Borneo (MK)" from "Ayu Borneo Nova" — the
  // second is simply the first's core plus a word, so it scored 95 and every
  // unconnected branch was filed into Nova. If the two sides disagree about
  // the branch and the abbreviation rule above did not reconcile them, they
  // are different companies: say so and let a human choose.
  if (billTag || tenantTag) {
    // Only one side uses brackets? The other may still name the same branch,
    // in words ("Ayu Borneo Sri Petaling") or as a bare code ("Ayu Borneo KK").
    // Those are the same company and must outrank the untagged parent.
    if (!billTag !== !tenantTag) {
      const tag = (billTag || tenantTag).replace(/\s+/g, ' ').trim();
      const [longer, shorter] = billCore.length >= tenantCore.length
        ? [billCore, tenantCore] : [tenantCore, billCore];
      const extra = longer.startsWith(shorter + ' ') ? longer.slice(shorter.length).trim() : '';
      if (extra && (extra === tag
                    || extra.replace(/\s+/g, '') === tag.replace(/\s+/g, '')
                    || initialsOf(extra) === tag)) {
        return { score: 92, reason: 'branch-spelled-out' };
      }
    }
    if (!billTag || !tenantTag || !branchTagsEqual(billTag, tenantTag)) {
      return { score: 40, reason: 'branch-mismatch' };
    }
  }

  // Prefix containment on core (handles "Ayu Borneo Sdn Bhd c/o ABC" → "Ayu Borneo").
  // Scored below the branch rules above: "Ayu Borneo" sitting inside
  // "Ayu Borneo Sri Petaling" is far weaker evidence than a branch code that
  // actually resolves, and it used to win at 95.
  if (billCore && tenantCore) {
    if (billCore.startsWith(tenantCore + ' ') || tenantCore.startsWith(billCore + ' ')) {
      return { score: 88, reason: 'prefix-core' };
    }
  }
  if (billNorm.startsWith(tenantNorm + ' ') || tenantNorm.startsWith(billNorm + ' ')) {
    return { score: 95, reason: 'prefix-norm' };
  }

  // Substring containment on core
  if (billCore && tenantCore) {
    if (billCore.includes(tenantCore) || tenantCore.includes(billCore)) {
      return { score: 88, reason: 'substring-core' };
    }
  }

  // All tokens of the shorter side are present in the longer side (handles
  // word-order shuffles and missing/extra middle words within reason).
  const billTokens = tokenize(billCore || billNorm);
  const tenantTokens = tokenize(tenantCore || tenantNorm);
  if (billTokens.length && tenantTokens.length) {
    const [shorter, longer] = billTokens.length <= tenantTokens.length
      ? [billTokens, tenantTokens] : [tenantTokens, billTokens];
    if (shorter.length >= 2 && shorter.every((t) => longer.includes(t))) {
      return { score: 82, reason: 'all-tokens-contained' };
    }
  }

  // Typo tolerance via Levenshtein on the core identity.
  const dist = levenshtein(billCore || billNorm, tenantCore || tenantNorm);
  const maxLen = Math.max((billCore || billNorm).length, (tenantCore || tenantNorm).length);
  if (dist <= 1) return { score: 78, reason: 'lev-1' };
  if (dist <= 2 && maxLen >= 10) return { score: 72, reason: 'lev-2' };

  // Token Jaccard similarity as a last-resort fuzzy signal.
  const setA = new Set(billTokens);
  const setB = new Set(tenantTokens);
  if (setA.size && setB.size) {
    let inter = 0;
    for (const t of setA) if (setB.has(t)) inter++;
    const union = new Set([...setA, ...setB]).size;
    const jaccard = union ? inter / union : 0;
    if (jaccard >= 0.7) return { score: 65, reason: `jaccard-${jaccard.toFixed(2)}` };
    return { score: Math.round(jaccard * 50), reason: `weak-${jaccard.toFixed(2)}` };
  }

  return { score: 0, reason: 'none' };
}

// TNB, Air Selangor, Ranhill SAJ and Indah Water bill by premises, not by
// company: the name printed on the bill is routinely the landlord, a previous
// tenant or a director, and is often masked. For these four the account-number
// table in the AI prompt is the ONLY thing allowed to choose the organisation,
// so name matching must not run — it would quietly undo that mapping, which is
// how the Seksyen 14 outlet would end up in the company its name resembles
// rather than the one that owns it.
const UTILITY_SUPPLIER_RE = /(tenaga\s*nasional|\btnb\b|air\s+selangor|ranhill|\bsaj\b|indah\s+water|\biwk\b)/i;
function isUtilitySupplier(supplier) {
  return UTILITY_SUPPLIER_RE.test(String(supplier || ''));
}

const MATCH_ACCEPT_THRESHOLD = 70;
const MATCH_AMBIGUOUS_MARGIN = 3;

// The company named after "c/o" on a Bill To line, or '' when there is none.
// Under the account's c/o rule a c/o bill becomes TWO bills: one for the site
// (before c/o) and one for the payer (after c/o). Both carry the same full
// verbatim text, so the verbatim cross-check below - which strips everything
// after c/o - would always pull the payer's copy back onto the site company,
// and the payer's bill was then dropped as a duplicate.
const CARE_OF_SPLIT_RE = /\s(?:c\s*[\/\\]\s*o|care\s+of)\s+/i;
function careOfParty(verbatim) {
  const parts = String(verbatim || '').replace(/\s+/g, ' ').split(CARE_OF_SPLIT_RE);
  return parts.length > 1 ? parts.slice(1).join(' ').trim() : '';
}
// True when the org already chosen is the company after c/o - i.e. this bill
// is the payer's copy of a c/o split and the cross-check must leave it alone.
function isCareOfPayer(verbatim, tenantName) {
  const payer = careOfParty(verbatim);
  return !!payer && scoreMatch(payer, tenantName).score >= MATCH_ACCEPT_THRESHOLD;
}

// True when the AI's pick is a branch org ("Ayu Borneo (Management) Sdn Bhd")
// and the verbatim Bill To names that same branch — as a bracket tag or in
// plain words ("Ayu Borneo management S/B", "Ayu Borneo Sri Petaling").
// The verbatim cross-check must not overrule such a pick: its only evidence
// is that the parent's name is a prefix of the verbatim, which is true of
// every branch in the group. Invoice 122591 went to the parent this way.
function verbatimNamesBranchOf(verbatim, tenantName) {
  const tag = branchTagOf(tenantName);
  if (!tag) return false;
  const vTag = branchTagOf(verbatim);
  if (vTag) return branchTagsEqual(vTag, tag);   // verbatim names a branch itself: must agree
  const vCore = normalizeCompanyCore(verbatim);
  const tCore = normalizeCompanyCore(tenantName);
  if (!tCore || !vCore.startsWith(tCore + ' ')) return false;
  const extra = vCore.slice(tCore.length).trim();
  if ((' ' + extra + ' ').includes(' ' + tag + ' ')) return true;
  const compactTag = tag.replace(/\s+/g, '');
  return compactTag.length >= 2 && !/\s/.test(tag) && initialsOf(extra).startsWith(compactTag);
}

// A BILL TO block is the company name and, under it, the postal address. Only
// the name may decide the organisation — the address is where a branch gets
// invented. Returns the leading name part, stopping at the first segment that
// reads as an address.
//
// A utility letter printed the plain company name above an address in a
// district that shares its name with one of the connected branches. Scored
// whole, that block matches nothing at all — the address noise sinks it below
// the threshold — so the cross-check had nothing to say and the branch the AI
// read off the address went through. Scored as the name alone it matches the
// company the letter actually names.
const ADDRESS_START = /^(no\.?|lot|unit|blok|block|tingkat|level|jalan|jln|lorong|lrg|taman|tmn|persiaran|psn|bandar|kampung|kg|wisma|menara|plaza|bangunan|pt|ptd)\b/i;
const ADDRESS_INSIDE = /\b(\d{5}|jalan|jln|lorong|taman|persiaran|bandar)\b/i;

function looksLikeAddress(segment) {
  const t = segment.trim();
  if (!t) return true;
  return ADDRESS_START.test(t) || ADDRESS_INSIDE.test(t);
}

function billedToName(verbatim) {
  const raw = String(verbatim || '').trim();
  if (!raw) return '';
  const segments = raw.split(/\r?\n|,/).map((x) => x.trim()).filter(Boolean);
  const kept = [];
  for (const segment of segments) {
    if (looksLikeAddress(segment)) break;
    kept.push(segment);
  }
  // Every segment looked like an address: fall back to the whole text rather
  // than hand the matcher an empty string.
  return kept.length ? kept.join(' ') : raw;
}

// The printed BILL TO text, cross-checked against the org the AI chose.
//
// The AI picks from the org list by name recognition and can confuse orgs that
// share a prefix ("EM J Design & Build" vs "EMJ Renovation"), so the verbatim
// text re-scores both candidates and wins when it points clearly elsewhere.
//
// On a utility bill the printed name is usually the landlord's or masked, and
// where it does name one of ours the account-number mapping outranks it — so
// there it may NOT move the bill to a different company. It may still correct
// the BRANCH within the same company: a branch the printed name does not name
// came from the address, not from the bill — see billedToName above.
//
// Returns { tenant, reason }; reason is for the log, null when nothing moved.
function crossCheckVerbatim({ verbatim, supplier, matchedTenant, connections }) {
  const keep = (reason = null) => ({ tenant: matchedTenant, reason });
  if (!verbatim || !connections || !connections.length) return keep();

  const nameText = billedToName(verbatim);
  const verbatimMatch = matchTenantByName(nameText, connections);
  if (!verbatimMatch) return keep();

  const utility = isUtilitySupplier(supplier);

  if (!matchedTenant) {
    // A verbatim-only hit on a utility bill is the landlord trap.
    if (utility) {
      return keep(`verbatim names ${verbatimMatch.tenantName}, but ${supplier} bills by premises — left for a human`);
    }
    return { tenant: verbatimMatch, reason: `verbatim-only hit → ${verbatimMatch.tenantName}` };
  }
  if (verbatimMatch.tenantId === matchedTenant.tenantId) return keep();

  if (isCareOfPayer(verbatim, matchedTenant.tenantName)) {
    return keep(`c/o payer copy kept: ${matchedTenant.tenantName} (verbatim alone would say ${verbatimMatch.tenantName})`);
  }
  if (verbatimNamesBranchOf(nameText, matchedTenant.tenantName)) {
    return keep(`AI branch pick kept: ${matchedTenant.tenantName} — verbatim names that branch (cross-check alone would say ${verbatimMatch.tenantName})`);
  }
  if (utility && normalizeCompanyCore(verbatimMatch.tenantName) !== normalizeCompanyCore(matchedTenant.tenantName)) {
    return keep(`${supplier}: printed name points at ${verbatimMatch.tenantName}, a different company — kept ${matchedTenant.tenantName} (the account mapping decides)`);
  }
  const aiScore = scoreMatch(nameText, matchedTenant.tenantName).score;
  const verbScore = scoreMatch(nameText, verbatimMatch.tenantName).score;
  if (verbScore > aiScore + 10) {
    return { tenant: verbatimMatch, reason: `verbatim override: ${matchedTenant.tenantName} (${aiScore}) → ${verbatimMatch.tenantName} (${verbScore})` };
  }
  return keep();
}

function matchTenantByName(billedTo, tenants) {
  if (!billedTo || !Array.isArray(tenants) || !tenants.length) return null;
  const normBill = normalizeName(billedTo);
  if (!normBill) return null;

  // ── Pre-pass 1: parenthetical abbreviation disambiguation ────────────────
  // If the bill name has a trailing "(XX)" group, prefer the tenant whose
  // expanded suffix initials match XX. This overrides the otherwise-tied
  // "Ayu Borneo" base form when bill says "Ayu Borneo (SP)".
  const billPar = extractParentheticalAbbrev(normBill);
  if (billPar.abbrev) {
    const abbrevCore = normalizeCompanyCore(billPar.core);
    const abbrevHits = tenants.filter((t) => {
      const tCore = normalizeCompanyCore(t.tenantName);
      if (!tCore.startsWith(abbrevCore + ' ')) return false;
      const rest = tCore.slice(abbrevCore.length).trim();
      if (!rest) return false;
      const initials = initialsOf(rest).toLowerCase();
      return initials === billPar.abbrev || initials.startsWith(billPar.abbrev);
    });
    if (abbrevHits.length === 1) return abbrevHits[0];
    // If multiple expand to the same initials we fall through to scoring,
    // which will most likely flag it as ambiguous → null.
  }

  const scored = tenants
    .map((t) => ({ tenant: t, ...scoreMatch(billedTo, t.tenantName) }))
    .sort((a, b) => b.score - a.score);

  const best = scored[0];
  if (!best || best.score < MATCH_ACCEPT_THRESHOLD) return null;

  const second = scored[1];
  if (second && (best.score - second.score) < MATCH_AMBIGUOUS_MARGIN) {
    return null; // ambiguous
  }
  return best.tenant;
}

// Expose for unit testing without changing public behaviour.
function _debugScoreMatch(billedTo, tenantName) {
  return scoreMatch(billedTo, tenantName);
}

// ── Xero OAuth & API ────────────────────────────────────────────────────────

async function exchangeCodeForTokens(code, redirectUri) {
  const response = await fetch(`${XERO_IDENTITY_BASE}/token`, {
    method: 'POST',
    headers: {
      Authorization: basicAuthHeader(XERO_CLIENT_ID, XERO_CLIENT_SECRET),
      'Content-Type': 'application/x-www-form-urlencoded'
    },
    body: urlEncode({
      grant_type: 'authorization_code',
      code,
      redirect_uri: redirectUri
    })
  });

  const payload = await response.json();
  if (!response.ok) {
    throw new Error(payload.error_description || payload.error || `Xero token exchange failed (${response.status})`);
  }

  return {
    accessToken: payload.access_token,
    refreshToken: payload.refresh_token,
    idToken: payload.id_token,
    scope: payload.scope,
    tokenType: payload.token_type,
    expiresAt: toIsoExpiry(payload.expires_in),
    updatedAt: isoNow()
  };
}

async function refreshTokens(saved) {
  const response = await fetch(`${XERO_IDENTITY_BASE}/token`, {
    method: 'POST',
    headers: {
      Authorization: basicAuthHeader(XERO_CLIENT_ID, XERO_CLIENT_SECRET),
      'Content-Type': 'application/x-www-form-urlencoded'
    },
    body: urlEncode({
      grant_type: 'refresh_token',
      refresh_token: saved.refreshToken
    })
  });

  const payload = await response.json();
  if (!response.ok) {
    throw new Error(payload.error_description || payload.error || `Xero token refresh failed (${response.status})`);
  }

  const next = {
    ...saved,
    accessToken: payload.access_token,
    refreshToken: payload.refresh_token || saved.refreshToken,
    idToken: payload.id_token || saved.idToken,
    scope: payload.scope || saved.scope,
    tokenType: payload.token_type || saved.tokenType,
    expiresAt: toIsoExpiry(payload.expires_in),
    updatedAt: isoNow()
  };

  return next;
}

async function fetchConnections(accessToken) {
  const response = await fetch(XERO_CONNECTIONS_URL, {
    headers: {
      Authorization: `Bearer ${accessToken}`,
      Accept: 'application/json'
    }
  });
  const payload = await response.json();
  if (!response.ok) {
    throw new Error(payload?.detail || `Failed to fetch Xero connections (${response.status})`);
  }
  return payload;
}

// ── Account-scoped Xero (DB-backed tokens) ─────────────────────────────────
// When bill processing runs inside an account context (resolved from the Wazzup
// channel), Xero tokens come from the DB for that account instead of the legacy
// JSON store. The single-use refresh token is rotated and saved back to the DB.
const { AsyncLocalStorage } = require('async_hooks');
const xeroAccountCtx = new AsyncLocalStorage();
const _dbAccessTokenCache = new Map(); // key grantId -> { accessToken, expiresAt }
const _dbRefreshInflight = new Map();  // key grantId -> Promise<accessToken>

async function getDbTokensForTenant(accountId, tenantId) {
  const xc = require('./models/xeroConnections');
  const grant = await xc.getGrantForTenant(accountId, tenantId);
  if (!grant) return null;

  // A Xero access token is valid for EVERY tenant under a grant, so cache it per
  // grant (not per tenant): one refresh then serves all the connection's orgs,
  // instead of re-refreshing the shared single-use token once per tenant.
  const cached = _dbAccessTokenCache.get(grant.grantId);
  if (cached && cached.expiresAt - Date.now() > 60000) return { accessToken: cached.accessToken };

  // Coalesce concurrent refreshes of the same grant — Xero refresh tokens are
  // single-use, so two parallel refreshes would make one fail as "consumed".
  let inflight = _dbRefreshInflight.get(grant.grantId);
  if (!inflight) {
    inflight = (async () => {
      const response = await fetch(`${XERO_IDENTITY_BASE}/token`, {
        method: 'POST',
        headers: {
          Authorization: basicAuthHeader(XERO_CLIENT_ID, XERO_CLIENT_SECRET),
          'Content-Type': 'application/x-www-form-urlencoded'
        },
        body: urlEncode({ grant_type: 'refresh_token', refresh_token: grant.refreshToken })
      });
      const payload = await response.json().catch(() => ({}));
      if (!response.ok) {
        await xc.markNeedsReconnect(accountId, tenantId).catch(() => {});
        throw new Error(payload.error_description || payload.error || `Xero token refresh failed (${response.status})`);
      }
      // Persist the rotated refresh token (Xero refresh tokens are single-use).
      if (payload.refresh_token && payload.refresh_token !== grant.refreshToken) {
        await xc.updateGrantToken(grant.grantId, payload.refresh_token);
      }
      _dbAccessTokenCache.set(grant.grantId, {
        accessToken: payload.access_token,
        expiresAt: Date.now() + (Number(payload.expires_in || 1800) * 1000)
      });
      return payload.access_token;
    })().finally(() => _dbRefreshInflight.delete(grant.grantId));
    _dbRefreshInflight.set(grant.grantId, inflight);
  }
  return { accessToken: await inflight };
}

async function getTokensForTenant(tenantId, { refreshIfNeeded = true } = {}) {
  // DB is the single source of truth for Xero tokens. Prefer the account in
  // context; otherwise resolve the owning account from the tenant id (so the
  // context-less bill-status cron uses the DB path too — no file store).
  const ctx = xeroAccountCtx.getStore();
  let accountId = ctx && ctx.accountId;
  if (!accountId) {
    accountId = await require('./models/xeroConnections').findAccountByTenant(tenantId).catch(() => null);
  }
  if (!accountId) return null;
  try { return await getDbTokensForTenant(accountId, tenantId); }
  catch (err) { console.error(`[xero-db] token for tenant ${tenantId}:`, err.message); return null; }
}

async function getValidConnections() {
  // Account context → connected orgs from the DB for that account.
  const ctx = xeroAccountCtx.getStore();
  if (ctx && ctx.accountId) {
    const rows = await require('./models/xeroConnections').listByAccount(ctx.accountId);
    const connections = rows
      .filter((r) => r.status === 'active')
      .map((r) => ({ tenantId: r.xero_tenant_id, tenantName: r.tenant_name }));
    return { tokens: null, grants: [], connections };
  }
  let store = await loadTokenStore();
  let grants = store.grants || [];
  let changed = Boolean(store.migratedFromLegacy);

  if (!grants.length) {
    return { tokens: null, grants: [], connections: [] };
  }

  const activeGrants = [];
  const persistedGrants = [];
  for (const grant of grants) {
    try {
      const fresh = isTokenExpiringSoon(grant) ? await refreshTokens(grant) : grant;
      const connections = await fetchConnections(fresh.accessToken);
      const nextGrant = normalizeTokenGrant(fresh, connections, grant);
      activeGrants.push(nextGrant);
      persistedGrants.push(nextGrant);
      if (JSON.stringify(nextGrant) !== JSON.stringify(grant)) changed = true;
    } catch (error) {
      console.error('Could not refresh Xero connections for saved grant:', error.message);
      persistedGrants.push(grant);
    }
  }

  if (changed) {
    grants = persistedGrants;
    await saveTokenStore({ grants });
  } else {
    grants = persistedGrants;
  }

  return {
    tokens: activeGrants[0] || null,
    grants: activeGrants,
    connections: mergeGrantConnections(activeGrants)
  };
}

async function xeroApi(pathname, { method = 'GET', body, headers = {}, raw = false } = {}, tenantId) {
  if (!tenantId) {
    throw new Error('tenantId is required for Xero API calls.');
  }
  const tokens = await getTokensForTenant(tenantId);
  if (!tokens?.accessToken) {
    const error = new Error('Xero is not connected to this organisation yet.');
    error.statusCode = 401;
    throw error;
  }

  const response = await fetch(`${XERO_API_BASE}${pathname}`, {
    method,
    headers: {
      Authorization: `Bearer ${tokens.accessToken}`,
      'Xero-tenant-id': tenantId,
      Accept: 'application/json',
      ...headers
    },
    body
  });

  if (raw) {
    if (!response.ok) {
      const text = await response.text();
      let message;
      try {
        const errorPayload = JSON.parse(text);
        message = formatXeroError(errorPayload, response.status);
      } catch {
        message = describeNonJsonXeroResponse(response, text, method, pathname);
      }
      const error = new Error(message);
      error.statusCode = response.status;
      error.xeroResponse = { status: response.status, method, pathname, body: text };
      throw error;
    }
    return response;
  }

  // Read the body ONCE as text, then parse. response.json() used to run BEFORE
  // the response.ok check, so any Xero reply without a JSON body (429 rate limit
  // — Xero sends an EMPTY body and puts the reason in headers — 502/503 HTML from
  // the edge, plain-text 401) surfaced to the user as the useless
  // "Unexpected end of JSON input" instead of the real status.
  const text = await response.text();
  let payload = null;
  let parsed = false;
  if (text) {
    try {
      payload = JSON.parse(text);
      parsed = true;
    } catch (_) { /* handled below */ }
  }

  if (!response.ok) {
    const message = parsed
      ? formatXeroError(payload, response.status)
      : describeNonJsonXeroResponse(response, text, method, pathname);
    if (!parsed) xeroDiag(response, text, method, pathname, tenantId);
    const error = new Error(message);
    error.statusCode = response.status;
    error.payload = payload;
    error.xeroResponse = { status: response.status, method, pathname, body: text };
    throw error;
  }

  if (!parsed) {
    // 2xx with an empty/non-JSON body — nothing usable to return.
    xeroDiag(response, text, method, pathname, tenantId);
    const error = new Error(describeNonJsonXeroResponse(response, text, method, pathname));
    error.statusCode = response.status;
    throw error;
  }

  return payload;
}

// ── Xero bill creation (per-tenant) ─────────────────────────────────────────

// Per-tenant caches for tax rates + expense accounts. These live in a shared
// module so the dashboards' "Refresh" action can clear them when a tax rate /
// account is added in Xero (otherwise they'd persist for the whole process).
const { taxRateCache: _taxRateCache, expenseAccountsCache: _expenseAccountsCache, currencyCache: _currencyCache, itemsCache: _itemsCache } = require('./lib/xeroCaches');

async function getTenantTaxRates(tenantId) {
  if (_taxRateCache.has(tenantId)) return _taxRateCache.get(tenantId);
  try {
    const payload = await xeroApi('/TaxRates', {}, tenantId);
    const rates = (payload.TaxRates || [])
      .filter((r) => r.Status !== 'DELETED' && r.CanApplyToExpenses !== false)
      .map((r) => ({
        taxType: r.TaxType,
        name: r.Name,
        displayTaxRate: parseFloat(r.DisplayTaxRate),
        effectiveRate: parseFloat(r.EffectiveRate)
      }))
      .filter((r) => Number.isFinite(r.effectiveRate));
    _taxRateCache.set(tenantId, rates);
    return rates;
  } catch (err) {
    console.error(`[tax] could not fetch tax rates for tenant ${tenantId}:`, err.message);
    return [];
  }
}

// (_expenseAccountsCache is provided by lib/xeroCaches, required above.)

// Fetch the active expense/cost accounts a bill line can be coded to in this
// tenant's Xero chart. Includes EXPENSE, OVERHEADS and DIRECTCOSTS (Xero's
// cost-of-sales type). Returns [{ code, name, type }].
async function getTenantExpenseAccounts(tenantId) {
  if (_expenseAccountsCache.has(tenantId)) return _expenseAccountsCache.get(tenantId);
  try {
    const payload = await xeroApi('/Accounts', {}, tenantId);
    const EXPENSE_TYPES = new Set(['EXPENSE', 'OVERHEADS', 'DIRECTCOSTS']);
    const accounts = (payload.Accounts || [])
      .filter((a) => a.Status === 'ACTIVE' && a.Code && EXPENSE_TYPES.has(String(a.Type || '').toUpperCase()))
      .map((a) => ({ code: String(a.Code).trim(), name: String(a.Name || '').trim(), type: a.Type }));
    _expenseAccountsCache.set(tenantId, accounts);
    return accounts;
  } catch (err) {
    console.error(`[coa] could not fetch accounts for tenant ${tenantId}:`, err.message);
    return [];
  }
}

// Fetch purchasable items from this tenant's Xero Items list.
// Returns [{ code, name, description }].
async function getTenantItems(tenantId) {
  if (_itemsCache.has(tenantId)) return _itemsCache.get(tenantId);
  try {
    const payload = await xeroApi('/Items?where=IsPurchased%3D%3Dtrue', {}, tenantId);
    const items = (payload.Items || [])
      .filter((i) => i.Code)
      .map((i) => ({
        code: String(i.Code).trim(),
        name: String(i.Name || '').trim(),
        description: String(i.PurchaseDetails?.Description || i.Description || '').trim()
      }));
    _itemsCache.set(tenantId, items);
    return items;
  } catch (err) {
    console.error(`[items] could not fetch items for tenant ${tenantId}:`, err.message);
    return [];
  }
}

// Tax rates sometimes arrive as decimal fractions (e.g. 0.08 meaning 8%)
// instead of whole-number percents (8) — the OCR/AI is inconsistent. Anything
// in (0,1) is treated as a fraction and scaled to a percent. Real SST/GST/VAT
// rates are all >= 1%, so this is safe and fixes bills where 8% was emitted as
// "0.08", which previously fell below the 0.5% floor → no TaxType match → tax
// dumped into a separate line item instead of applied as a per-line rate.
function normalizeRatePercent(value) {
  const n = normalizeNumber(value, 0);
  if (n > 0 && n < 1) return n * 100;
  return n;
}

// Map a percentage (e.g. 6 for "6% SST") to an actual Xero TaxType code for
// the given tenant. Returns null if no rate is within 0.5% of the target.
async function findTaxTypeForPercent(tenantId, percent) {
  if (!Number.isFinite(percent) || percent < 0.5) return null; // < 0.5% → treat as no tax
  const rates = await getTenantTaxRates(tenantId);
  let best = null;
  for (const r of rates) {
    const diff = Math.abs(r.effectiveRate - percent);
    if (diff < 0.5 && (!best || diff < best.diff)) {
      best = { ...r, diff };
    }
  }
  return best ? best.taxType : null;
}

function deriveBillTaxPercent(bill) {
  const explicitRate = normalizeRatePercent(firstPresent(bill?.taxRate, bill?.taxPercent, bill?.serviceTaxRate, bill?.sstRate));
  if (explicitRate > 0) return explicitRate;

  const taxAmount = normalizeNumber(bill?.tax);
  if (taxAmount <= 0) return 0;

  const taxableAmount = normalizeNumber(firstPresent(bill?.taxableAmount, bill?.taxableBase, bill?.taxableSubtotal), 0);
  if (taxableAmount > 0) return (taxAmount / taxableAmount) * 100;

  const lineTaxRate = (Array.isArray(bill?.lineItems) ? bill.lineItems : [])
    .map((item) => normalizeRatePercent(firstPresent(item.taxRate, item.taxPercent, item.serviceTaxRate, item.sstRate)))
    .find((rate) => rate > 0);
  if (lineTaxRate) return lineTaxRate;

  const subtotal = normalizeNumber(bill?.subtotal);
  return subtotal > 0 ? (taxAmount / subtotal) * 100 : 0;
}

async function resolveBillTaxTypes(bill, tenantId, fallbackTaxType) {
  const resolved = { ...bill };
  if (!Array.isArray(resolved.lineItems)) return resolved;

  const taxTypeByRate = new Map();
  async function getTaxTypeForRate(rate) {
    const rounded = Number(rate.toFixed(4));
    if (!taxTypeByRate.has(rounded)) {
      taxTypeByRate.set(rounded, await findTaxTypeForPercent(tenantId, rounded));
    }
    return taxTypeByRate.get(rounded);
  }

  resolved.lineItems = [];
  for (const item of bill.lineItems) {
    const line = { ...item };
    const amount = normalizeNumber(firstPresent(line.amount, line.lineAmount, line.LineAmount, line.total, line.Total), 0);
    const taxAmount = normalizeNumber(firstPresent(line.taxAmount, line.TaxAmount, line.tax), 0);
    let taxRate = normalizeRatePercent(firstPresent(line.taxRate, line.taxPercent, line.serviceTaxRate, line.sstRate));
    if (!taxRate && amount > 0 && taxAmount > 0) {
      taxRate = (taxAmount / amount) * 100;
    }

    if (!line.taxType && taxRate > 0) {
      line.taxType = await getTaxTypeForRate(taxRate);
    }
    if (!line.taxType && taxAmount > 0 && fallbackTaxType && fallbackTaxType !== 'NONE') {
      line.taxType = fallbackTaxType;
    }

    resolved.lineItems.push(line);
  }

  return resolved;
}

// A batch of bills from one supplier arrives within the same second and is
// processed in parallel, so every bill looks the contact up, finds none, and
// tries to create it; all but the first get Xero's "contact name ... is already
// assigned" 400 (ticket WZ-E8XQR5, a run of TNB bills). Lookups for the same
// tenant + name share one in-flight promise. pm2 runs a single process, so an
// in-memory map is enough.
const contactLookupsInFlight = new Map();

async function findOrCreateContact(bill, tenantId) {
  const supplierName = String(bill.supplier || FALLBACK_SUPPLIER_NAME).trim() || FALLBACK_SUPPLIER_NAME;
  const key = `${tenantId}|${supplierName.toUpperCase()}`;
  if (contactLookupsInFlight.has(key)) {
    return contactLookupsInFlight.get(key);
  }
  const pending = findOrCreateContactUnlocked(supplierName, tenantId)
    .finally(() => contactLookupsInFlight.delete(key));
  contactLookupsInFlight.set(key, pending);
  return pending;
}

async function findActiveContactByName(supplierName, tenantId) {
  const exactWhere = buildWhereClause([
    `Name=="${escapeXeroString(supplierName)}"`,
    'ContactStatus=="ACTIVE"'
  ]);
  const contactsPayload = await xeroApi(`/Contacts?where=${encodeURIComponent(exactWhere)}`, {}, tenantId);
  return getFirstItem(contactsPayload, 'Contacts');
}

async function findOrCreateContactUnlocked(supplierName, tenantId) {
  const existing = await findActiveContactByName(supplierName, tenantId);
  if (existing?.ContactID) {
    return existing;
  }

  let createdPayload;
  try {
    createdPayload = await xeroApi('/Contacts', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        Contacts: [{ Name: supplierName }]
      })
    }, tenantId);
  } catch (err) {
    // Someone else (another process, a person in Xero) created it between our
    // lookup and our create. Use theirs.
    if (/is already assigned to another contact/i.test(err.message || '')) {
      const raced = await findActiveContactByName(supplierName, tenantId);
      if (raced?.ContactID) return raced;
    }
    throw err;
  }

  const created = getFirstItem(createdPayload, 'Contacts');
  if (!created?.ContactID) {
    throw new Error('Xero did not return a contact after creation.');
  }
  return created;
}

async function findBillsByInvoiceNumber(invoiceNumber, tenantId) {
  const number = String(invoiceNumber || '').trim();
  if (!number) return [];
  const where = buildWhereClause([
    'Type=="ACCPAY"',
    `InvoiceNumber=="${escapeXeroString(number)}"`
  ]);
  const payload = await xeroApi(`/Invoices?where=${encodeURIComponent(where)}`, {}, tenantId);
  return Array.isArray(payload?.Invoices) ? payload.Invoices : [];
}

// Extensions Xero will accept on an attachment. Anything outside this list gets
// rejected with "isn't a supported file type", so a filename must never be the
// thing that decides the file type — see sanitizeAttachmentName below.
const XERO_ATTACHMENT_EXTENSIONS = new Set([
  'jpg', 'jpeg', 'png', 'gif', 'bmp', 'tif', 'tiff', 'webp', 'heic',
  'pdf', 'doc', 'docx', 'xls', 'xlsx', 'ppt', 'pptx', 'csv', 'txt', 'rtf', 'zip'
]);

const MIME_TO_EXTENSION = {
  'image/jpeg': 'jpg',
  'image/jpg': 'jpg',
  'image/png': 'png',
  'image/gif': 'gif',
  'image/bmp': 'bmp',
  'image/tiff': 'tif',
  'image/webp': 'webp',
  'image/heic': 'heic',
  'application/pdf': 'pdf'
};

function extensionForMime(mime) {
  const key = String(mime || '').split(';')[0].trim().toLowerCase();
  return MIME_TO_EXTENSION[key] || null;
}

// Build a Xero-safe attachment filename from a possibly messy original name
// (spaces, parens, dots, very long). Keeps only URL-safe chars, collapses runs,
// trims leading/trailing separators, caps length, and guarantees an extension —
// so the attachment URL can never be rejected as "Invalid URL".
//
// Safety net for the file TYPE: we only trust an extension parsed off the name
// if it's one Xero actually supports. Otherwise we take the extension from the
// real MIME type. Without this, a name carrying a stray dot (a WhatsApp caption
// ending "Acc.No :551285082855" produced ".No551") got uploaded as that bogus
// type and Xero refused the file, silently leaving the bill with no image.
function sanitizeAttachmentName(name, mime) {
  const raw = String(name || '').trim();
  const dot = raw.lastIndexOf('.');
  let base = dot > 0 ? raw.slice(0, dot) : raw;
  let ext = (dot > 0 ? raw.slice(dot + 1) : '').replace(/[^a-zA-Z0-9]/g, '').toLowerCase().slice(0, 5);
  if (!XERO_ATTACHMENT_EXTENSIONS.has(ext)) {
    // Not a real extension — it was just part of the name. Keep the whole thing
    // as the base and let the actual file type supply the extension.
    base = raw;
    ext = extensionForMime(mime) || 'pdf';
  }
  base = base
    .replace(/[^a-zA-Z0-9._-]/g, '-')
    .replace(/[-.]{2,}/g, '-')
    .replace(/^[-.]+|[-.]+$/g, '')
    .slice(0, 50)
    .replace(/[-.]+$/g, '');
  if (!base) base = 'receipt-upload';
  if (!ext) ext = 'pdf';
  return `${base}.${ext}`;
}

function deriveLineItems(bill, defaults) {
  const provided = Array.isArray(bill.lineItems) ? bill.lineItems : [];
  const accountCode = bill.accountCode || defaults.accountCode || null;
  const taxType = bill.taxType || defaults.taxType || null;

  if (!provided.length && normalizeNumber(bill.total) > 0) {
    // Lines are sent tax-EXCLUSIVE (LineAmountTypes: 'Exclusive'), so this
    // synthesized line must be the PRE-tax amount whenever tax is added on top
    // — whether as a per-line TaxType or as a separate tax line downstream.
    // Prefer the stated subtotal; derive it from total − tax when absent.
    // Special case: total == tax (e.g. an LHDNM tax payment, where the whole
    // bill IS the tax and there is no taxable base) leaves an exclusive amount
    // of 0 — keep the full total here, and the caller suppresses the otherwise
    // duplicate tax line.
    const fbTotal = normalizeNumber(bill.total);
    const fbTax = normalizeNumber(bill.tax);
    const fbSubtotal = normalizeNumber(bill.subtotal);
    const fbExclusive = Number((fbTotal - fbTax).toFixed(2));
    const fallbackAmount = fbSubtotal > 0
      ? fbSubtotal
      : (fbTax > 0 && fbExclusive > 0 ? fbExclusive : fbTotal);
    const lineItem = {
      Description: `Receipt total${bill.invoiceNo ? ` for ${bill.invoiceNo}` : ''}`,
      Quantity: 1,
      UnitAmount: fallbackAmount
    };
    if (accountCode) lineItem.AccountCode = accountCode;
    if (taxType) lineItem.TaxType = taxType;
    return [lineItem];
  }

  const normalized = provided.map((item, index) => {
    let quantity = normalizeNumber(firstPresent(item.qty, item.quantity, item.Quantity), 1) || 1;
    const amount = normalizeNumber(firstPresent(item.amount, item.lineAmount, item.LineAmount, item.total, item.Total), 0);
    let unitPrice = normalizeNumber(
      firstPresent(item.unitPrice, item.unitAmount, item.UnitAmount, item.price, item.rate),
      // Derive from amount for BOTH positive and negative (negative = discount/credit).
      amount !== 0 ? amount / quantity : 0
    );

    // Consistency repair: Xero requires Quantity × UnitAmount = LineAmount,
    // and we round UnitAmount to 2dp before sending. Two failure modes:
    //   (a) AI gave inconsistent figures (qty × unit ≠ amount in raw values).
    //   (b) Rounding unit to 2dp loses precision when qty > 1
    //       (e.g. qty=35, unit=1.0143, amount=35.50 → rounded unit 1.01 →
    //        Xero computes 35×1.01=35.35, losing RM 0.15).
    // In either case, normalise to qty=1 + UnitAmount=amount so Xero's
    // computation matches the invoice exactly. Works for negative amounts too.
    const tentativeRoundedUnit = Number(unitPrice.toFixed(2));
    const computedFromRoundedUnit = quantity * tentativeRoundedUnit;
    if (amount !== 0 && Math.abs(computedFromRoundedUnit - amount) > 0.005) {
      console.warn(`[lineItems] Item ${index + 1} qty=${quantity} × unit≈${tentativeRoundedUnit} = ${computedFromRoundedUnit.toFixed(2)} ≠ amount ${amount}. Normalising to qty=1, unit=${amount}.`);
      quantity = 1;
      unitPrice = amount;
    }

    const description = String(firstPresent(item.description, item.Description, item.name) || `Line item ${index + 1}`).trim();

    // Xero rejects a negative Quantity outright ("Quantity must not be less
    // than zero"), so a credit/return line has to carry its sign on the unit
    // price instead: qty=-3 x unit=10 becomes qty=3 x unit=-10. Same line
    // amount, in the shape Xero accepts.
    //
    // The consistency repair above launders most negative-qty lines by chance
    // (qty x unit != amount -> rewritten to qty=1), so only an internally
    // consistent one — a return line with a clean unit price — reaches here.
    if (quantity < 0) {
      console.warn(`[lineItems] Item ${index + 1} "${description}" has negative qty=${quantity}. Flipping the sign onto the unit price: qty=${-quantity}, unit=${-unitPrice}.`);
      quantity = -quantity;
      unitPrice = -unitPrice;
    }
    const resolvedAccount = item.accountCode || accountCode;
    const taxRateValue = firstPresent(item.taxRate, item.taxPercent, item.serviceTaxRate, item.sstRate);
    const taxAmountValue = firstPresent(item.taxAmount, item.TaxAmount, item.tax);
    const hasExplicitTaxRate = item.taxRateExplicit === true || (item.taxRateExplicit === undefined &&
      taxRateValue !== undefined && taxRateValue !== null && taxRateValue !== ''
    );
    const hasExplicitTaxAmount = item.taxAmountExplicit === true || (item.taxAmountExplicit === undefined &&
      taxAmountValue !== undefined && taxAmountValue !== null && taxAmountValue !== ''
    );
    const lineExplicitlyNoTax = (
      hasExplicitTaxRate && normalizeNumber(taxRateValue, 0) <= 0
    ) || (
      hasExplicitTaxAmount && normalizeNumber(taxAmountValue, 0) <= 0 && normalizeNumber(taxRateValue, 0) <= 0
    );
    const resolvedTax = item.taxType || (lineExplicitlyNoTax ? null : taxType);
    const lineItem = {
      Description: description || `Line item ${index + 1}`,
      Quantity: quantity,
      UnitAmount: Number(unitPrice.toFixed(2))
    };
    if (resolvedAccount) lineItem.AccountCode = resolvedAccount;
    if (resolvedTax) lineItem.TaxType = resolvedTax;
    if (item.itemCode) lineItem.ItemCode = item.itemCode;
    // Intentionally NOT sending LineAmount — let Xero compute it from
    // Quantity × UnitAmount. Sending it ourselves only creates a way to
    // disagree with Xero's own computation (and there's no upside).
    return lineItem;
  }).filter((item) => {
    // Keep zero-priced lines (e.g. free-tier AWS services, informational entries)
    // and negative lines (discounts / Savings-Plan credits). Drop only garbage:
    // non-finite UnitAmount or items with no description at all.
    return Number.isFinite(item.UnitAmount) && item.Description && item.Description.trim().length > 0;
  });

  if (!normalized.length) {
    throw new Error('No usable line items were found for the bill.');
  }

  // Reconcile to what the shop ACTUALLY charged. Line items are tax-EXCLUSIVE,
  // so they should net to (total − tax) — the post-discount, pre-tax amount.
  // The bill total is the most trusted figure on a receipt, so we anchor to it.
  // Falls back to subtotal when no total is present.
  const billSubtotal = normalizeNumber(bill.subtotal);
  const billTotal = normalizeNumber(bill.total);
  const billTax = normalizeNumber(bill.tax);
  const target = billTotal > 0 ? Number((billTotal - billTax).toFixed(2)) : billSubtotal;

  if (target > 0) {
    const tolerance = Math.max(1, target * 0.02); // 2% or RM 1
    const hasNegativeLine = normalized.some((li) => li.Quantity * li.UnitAmount < 0);
    const itemSum = normalized.reduce((s, li) => s + (li.Quantity * li.UnitAmount), 0);

    // Discount = (after-discount total) − (before-discount total). If the line
    // items add up to MORE than the shop charged, the gap is a discount — this
    // is exactly the "round down / don't charge the cents" case as well as
    // bigger negotiated discounts. Add one negative line that bridges the items
    // down to the real total. Threshold is 1 cent so even cent-rounding is
    // captured. Skip if the AI already supplied its own negative line.
    if (!hasNegativeLine && itemSum - target > 0.01) {
      const discountLine = {
        Description: `Discount${bill.invoiceNo ? ` (${bill.invoiceNo})` : ''}`,
        Quantity: 1,
        UnitAmount: Number((target - itemSum).toFixed(2)) // negative
      };
      if (accountCode) discountLine.AccountCode = accountCode;
      if (taxType) discountLine.TaxType = taxType;
      normalized.push(discountLine);
      console.log(`[lineItems] Added discount ${(target - itemSum).toFixed(2)} (items ${itemSum.toFixed(2)} → total ${target.toFixed(2)}).`);
    }

    // If the net of all lines STILL doesn't match the target (e.g. items came up
    // short because an amount was missed/garbled), the figures can't be trusted
    // — fall back to a single line at the correct total. Better one right line
    // than many wrong ones.
    const netSum = normalized.reduce((s, li) => s + (li.Quantity * li.UnitAmount), 0);
    if (Math.abs(netSum - target) > tolerance) {
      console.warn(`[lineItems] Net ${netSum.toFixed(2)} ≠ target ${target.toFixed(2)} (diff ${Math.abs(netSum - target).toFixed(2)}). Falling back to single summary line.`);
      const useAmount = billTotal > 0 ? (taxType ? target : billTotal) : target;
      const fallback = {
        Description: `Bill total${bill.invoiceNo ? ` (${bill.invoiceNo})` : ''} — line items inconsistent`,
        Quantity: 1,
        UnitAmount: Number(useAmount.toFixed(2))
      };
      if (accountCode) fallback.AccountCode = accountCode;
      if (taxType) fallback.TaxType = taxType;
      return [fallback];
    }
  }

  return normalized;
}

// Ensure a currency is enabled in the Xero org. Fetches enabled currencies once
// per tenant (cached), and attempts to register the currency if it's missing.
// Returns the currency code to use: the requested one if available, or the
// org's base currency if the org doesn't support multicurrency at all.
async function ensureCurrency(requestedCode, tenantId) {
  const code = String(requestedCode || '').toUpperCase().trim();
  if (!code) return XERO_DEFAULT_CURRENCY;

  if (!_currencyCache.has(tenantId)) {
    try {
      const data = await xeroApi('/Currencies', {}, tenantId);
      const enabled = new Set((data.Currencies || []).map((c) => String(c.Code).toUpperCase()));
      _currencyCache.set(tenantId, enabled);
    } catch {
      return code; // can't fetch — try anyway, Xero will reject if truly invalid
    }
  }

  const enabled = _currencyCache.get(tenantId);
  if (enabled.has(code)) return code;

  // Currency not yet enabled — try to register it.
  try {
    await xeroApi('/Currencies', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ Code: code })
    }, tenantId);
    enabled.add(code);
    return code;
  } catch (err) {
    // Org may be on a Xero plan without multicurrency support.
    // Fall back to the org's base currency (first in the enabled set) so the
    // bill still gets created rather than failing entirely.
    console.warn(`[xero] could not enable currency ${code} for tenant ${tenantId}: ${err.message} — falling back to base currency`);
    return enabled.size > 0 ? [...enabled][0] : XERO_DEFAULT_CURRENCY;
  }
}

// Every Xero bill-create path goes through here, so a failure is posted to the
// Bitrix alerts chat once, with Xero's full raw reply (that usually says exactly
// what was wrong). A 409 duplicate is "already in Xero", not a failure — skipped.
//
// The failure also gets a support ticket, and its code is appended to the error
// message — that message is what the client's WhatsApp reply, the picker reply,
// the dashboard and bills.failure_reason all show, so they all carry the code.
async function createDraftBill(args) {
  try {
    return await createDraftBillInner(args);
  } catch (error) {
    if (error && !(error.statusCode === 409 && error.payload && error.payload.duplicate) && !error.ticketCode) {
      try {
        const code = await alertXeroCreateFailure(error, args);
        if (code) {
          error.ticketCode = code;
          error.message = `${error.message} (Ref: ${code})`;
        }
      } catch (e) {
        console.error('[xero-alert] failed:', e && e.message);
      }
    }
    throw error;
  }
}

async function alertXeroCreateFailure(error, { bill = {}, tenantId, accountId = null } = {}) {
  const errorNotify = require('./lib/errorNotify');
  const ctx = xeroAccountCtx.getStore();
  const acctId = accountId || (ctx && ctx.accountId) || null;
  let accountName = null;
  let tenantName = null;
  try { if (acctId) accountName = (await require('./models/accounts').getById(acctId))?.name || null; } catch { /* non-fatal */ }
  try {
    if (acctId) {
      const rows = await require('./models/xeroConnections').listByAccount(acctId);
      tenantName = (rows.find((r) => r.xero_tenant_id === tenantId) || {}).tenant_name || null;
    }
  } catch { /* non-fatal */ }

  const xr = error && error.xeroResponse;
  let body = xr ? String(xr.body || '') : '';
  try { if (body) body = JSON.stringify(JSON.parse(body), null, 1); } catch { /* not JSON — send as-is */ }
  if (body.length > 15000) body = body.slice(0, 15000) + '\n… (truncated)';

  const header = (code) => `❌ WazzOCR — Xero bill create FAILED — ${code || '(no ticket)'}`;
  const lines = [];
  if (accountName || acctId) lines.push(`account: ${accountName || ''}${acctId ? ` (#${acctId})` : ''}`);
  lines.push(`org: ${tenantName || tenantId || '?'}`);
  lines.push(`supplier: ${bill.supplier || '?'} | invoice: ${bill.invoiceNo || '?'} | total: ${bill.currency || ''} ${bill.total ?? '?'}`);
  lines.push('');
  lines.push(`Error: ${(error && error.message) || error}`);
  if (xr) {
    lines.push(`Xero reply: HTTP ${xr.status} (${xr.method} ${xr.pathname})`);
    lines.push(body ? `[CODE]${body}[/CODE]` : '(empty body)');
  } else {
    lines.push('(failed before/after the Xero call — no Xero reply attached)');
    if (error && error.stack) lines.push(`[CODE]${String(error.stack).split('\n').slice(0, 6).join('\n')}[/CODE]`);
  }
  const { code } = await errorNotify.reportError({
    stage: 'xero-create',
    error,
    context: { accountId: acctId, accountName, fileName: bill.invoiceNo ? `${bill.supplier || '?'} / ${bill.invoiceNo}` : null },
    bitrixText: (c) => [header(c), ...lines].join('\n')
  });
  return code;
}

// A 5xx or a dropped connection on POST /Invoices can mean Xero applied the bill
// anyway. Check before reporting failure: adopt an active match instead of
// creating a duplicate, retry once only when Xero confirms there is no match,
// and if the lookup itself fails, rethrow so the bill stays pending for a person.
function isAmbiguousXeroWriteError(error) {
  if (Number(error?.statusCode || 0) >= 500) return true;
  return /timeout|timed out|aborted|fetch failed|ECONNRESET|ETIMEDOUT|socket/i.test(String(error?.message || ''));
}

async function postInvoiceOrAdoptExisting(payload, tenantId) {
  const invoiceNumber = payload?.Invoices?.[0]?.InvoiceNumber;
  const post = () => xeroApi('/Invoices', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload)
  }, tenantId);

  try {
    return await post();
  } catch (error) {
    if (!invoiceNumber || !isAmbiguousXeroWriteError(error)) throw error;

    let matches;
    try {
      matches = await findBillsByInvoiceNumber(invoiceNumber, tenantId);
    } catch (lookupError) {
      console.error(`[xero] POST /Invoices ${invoiceNumber} failed (${error.message}) and the check-first lookup also failed; leaving pending:`, lookupError.message);
      throw error;
    }
    const active = matches.find((invoice) => invoice?.InvoiceID && isActiveXeroBillStatus(invoice.Status));
    if (active) {
      console.warn(`[xero] POST /Invoices ${invoiceNumber} failed (${error.message}) but Xero already holds it as ${active.InvoiceID}; adopting it, not re-sending.`);
      return { Invoices: [active] };
    }
    console.warn(`[xero] POST /Invoices ${invoiceNumber} failed (${error.message}); Xero has no such bill, retrying once.`);
    return post();
  }
}

async function createDraftBillInner({ bill, sourceFile, tenantId, accountId = null }) {
  if (!tenantId) {
    throw new Error('tenantId is required.');
  }
  bill.supplier = String(bill.supplier || '').trim() || FALLBACK_SUPPLIER_NAME;

  let omitInvoiceNumberForArchivedMatch = false;
  if (bill.invoiceNo) {
    const matchingBills = await findBillsByInvoiceNumber(bill.invoiceNo, tenantId);
    const activeMatch = matchingBills.find((invoice) => invoice?.InvoiceID && isActiveXeroBillStatus(invoice.Status));
    if (activeMatch) {
      throw makeExistingBillError(activeMatch);
    }
    omitInvoiceNumberForArchivedMatch = matchingBills.some((invoice) => invoice?.InvoiceID && isArchivedBillStatus(invoice.Status));
    if (omitInvoiceNumberForArchivedMatch) {
      console.warn(`[xero] bill ${bill.invoiceNo} only matches archived Xero bills; creating fresh without InvoiceNumber and storing the number in Reference.`);
    }
  }

  const contact = await findOrCreateContact(bill, tenantId);

  // Determine the right Xero TaxType for this bill based on its declared
  // tax %. Example: invoice has subtotal 772.50 + tax 46.35 = 6% → find the
  // tenant's tax rate that's closest to 6% and apply it to every line. Falls
  // back to XERO_DEFAULT_TAX_TYPE ("NONE") if the bill has no tax or no rate
  // matches. Per-line `taxType` from the AI still wins if it sets one.
  let resolvedTaxType = XERO_DEFAULT_TAX_TYPE;
  const percent = deriveBillTaxPercent(bill);
  if (percent > 0) {
    const matched = await findTaxTypeForPercent(tenantId, percent);
    if (matched) {
      console.log(`[tax] bill tax ${percent.toFixed(2)}% → TaxType ${matched}`);
      resolvedTaxType = matched;
    } else {
      console.warn(`[tax] bill tax ${percent.toFixed(2)}% — no matching Xero tax rate; using ${XERO_DEFAULT_TAX_TYPE}`);
    }
  }

  // Assign an expense/cost account code per line item, validated against this
  // tenant's real Xero chart (with a Gemini second pass for leftovers).
  // Best-effort: never blocks bill creation.
  try {
    await resolveLineAccountCodes(bill, tenantId);
  } catch (err) {
    console.error('[coa] account-code resolution failed (continuing):', err.message);
  }

  // Assign Xero item codes if the account has enable_item_code turned on.
  if (accountId) {
    try {
      const acct = await require('./models/accounts').getById(accountId);
      if (acct && acct.enable_item_code) {
        await resolveLineItemCodes(bill, tenantId);
      }
    } catch (err) {
      console.error('[items] item-code resolution failed (continuing):', err.message);
    }
  }

  const billForLines = await resolveBillTaxTypes(bill, tenantId, resolvedTaxType);
  const lineItems = deriveLineItems(billForLines, {
    accountCode: XERO_DEFAULT_ACCOUNT_CODE,
    taxType: resolvedTaxType
  });
  let hasAppliedTaxType = lineItems.some((line) => {
    const code = String(line.TaxType || '').trim().toUpperCase();
    return code && code !== 'NONE' && code !== 'EXEMPT';
  });
  const billTaxAmount = normalizeNumber(bill.tax);
  // If the lines ALREADY net to the whole bill total, the stated tax is not an
  // additional charge on top of them — it is part of (or the entirety of) what
  // they represent. Appending it again would double the bill. This is the
  // subtotal-0 / total == tax shape (tax-authority payments such as LHDNM),
  // where the synthesized fallback line carries the full amount.
  const linesNetSumForTax = lineItems.reduce(
    (s, li) => s + (normalizeNumber(li.Quantity, 1) * normalizeNumber(li.UnitAmount, 0)), 0);
  const linesAlreadyCoverTotal = normalizeNumber(bill.total) > 0
    && Math.abs(linesNetSumForTax - normalizeNumber(bill.total)) <= 0.01;
  if (billTaxAmount > 0 && !hasAppliedTaxType && linesAlreadyCoverTotal) {
    console.log(`[tax] stated tax ${billTaxAmount.toFixed(2)} NOT added as a line — lines already net to the bill total ${normalizeNumber(bill.total).toFixed(2)}.`);
  }
  if (billTaxAmount > 0 && !hasAppliedTaxType && !linesAlreadyCoverTotal) {
    // Whole-bill tax/surcharge with no per-line tax tagged. Only apply the
    // matched Xero rate to the lines if it RECONCILES — i.e. rate × the
    // (tax-exclusive) lines ≈ the stated tax, so lines + tax = the invoice
    // total. That's true for an ordinary whole-bill tax (e.g. SST 6% on
    // everything), so it becomes real per-line tax. It's false when the % is
    // charged on only PART of the bill (e.g. an admin/finance fee that skips
    // some lines) — then keep it as its own line so the total stays exact.
    const netSum = lineItems.reduce((s, li) => s + (normalizeNumber(li.Quantity, 1) * normalizeNumber(li.UnitAmount, 0)), 0);
    const expectedTax = netSum * (percent / 100);
    const reconciles = resolvedTaxType && resolvedTaxType !== 'NONE' && percent > 0 &&
      Math.abs(expectedTax - billTaxAmount) <= Math.max(billTaxAmount * 0.02, 1);
    if (reconciles) {
      for (const li of lineItems) li.TaxType = resolvedTaxType;
      hasAppliedTaxType = true;
      console.log(`[tax] applied ${percent.toFixed(2)}% (${resolvedTaxType}) per line — computed ${expectedTax.toFixed(2)} ≈ stated ${billTaxAmount.toFixed(2)}.`);
    } else {
      if (resolvedTaxType && resolvedTaxType !== 'NONE') {
        console.log(`[tax] ${percent.toFixed(2)}% does not reconcile (rate×lines ${expectedTax.toFixed(2)} ≠ stated ${billTaxAmount.toFixed(2)}) — keeping tax as a line item.`);
      } else {
        // Previously silent: no matched Xero rate meant this branch logged
        // nothing at all, so an added tax line left no trace in the log.
        console.log(`[tax] no matched Xero rate (percent=${percent.toFixed(2)}) — adding stated tax ${billTaxAmount.toFixed(2)} as its own line on top of ${netSum.toFixed(2)}.`);
      }
      const taxLine = {
        Description: `${bill.taxLabel || 'Tax'}${bill.invoiceNo ? ` for ${bill.invoiceNo}` : ''}`,
        Quantity: 1,
        UnitAmount: Number(billTaxAmount.toFixed(2))
      };
      if (XERO_DEFAULT_ACCOUNT_CODE) taxLine.AccountCode = XERO_DEFAULT_ACCOUNT_CODE;
      lineItems.push(taxLine);
    }
  }

  const currencyCode = await ensureCurrency(bill.currency || XERO_DEFAULT_CURRENCY, tenantId);

  const invoicePayload = {
    Invoices: [
      {
        Type: 'ACCPAY',
        Status: 'DRAFT',
        Contact: { ContactID: contact.ContactID },
        DateString: normalizeDateString(bill.date),
        DueDateString: normalizeDateString(bill.dueDate) || undefined,
        InvoiceNumber: bill.invoiceNo || undefined,
        CurrencyCode: currencyCode,
        // The bill's own number, not the AI's notes: notes made Xero's Reference
        // column unreadable (Ayu Borneo, 2026-12-25).
        Reference: bill.invoiceNo ? String(bill.invoiceNo).slice(0, 255) : undefined,
        LineAmountTypes: 'Exclusive',
        LineItems: lineItems
      }
    ]
  };

  if (omitInvoiceNumberForArchivedMatch) {
    invoicePayload.Invoices[0] = retryPayloadWithoutInvoiceNumber(invoicePayload, bill).Invoices[0];
  }

  let payloadSentToXero = invoicePayload;
  let creationRetry = omitInvoiceNumberForArchivedMatch ? 'omitted-invoice-number-after-archived-match' : null;
  let createdPayload;
  try {
    createdPayload = await postInvoiceOrAdoptExisting(payloadSentToXero, tenantId);
  } catch (error) {
    if (!bill.invoiceNo || !isInvalidInvoiceModificationStatusError(error)) {
      throw error;
    }
    payloadSentToXero = retryPayloadWithoutInvoiceNumber(invoicePayload, bill);
    creationRetry = 'omitted-invoice-number-after-invalid-status';
    console.warn(`[xero] create hit invalid-status modification for bill ${bill.invoiceNo}; retrying fresh create without InvoiceNumber.`);
    createdPayload = await xeroApi('/Invoices', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payloadSentToXero)
    }, tenantId);
  }

  let invoice = getFirstItem(createdPayload, 'Invoices');
  if (!invoice?.InvoiceID) {
    throw new Error('Xero did not return an invoice after creation.');
  }

  if (creationRetry && bill.invoiceNo && !invoice.InvoiceNumber) {
    try {
      const numberedInvoice = await restoreInvoiceNumberOnCreatedBill(invoice.InvoiceID, bill.invoiceNo, tenantId);
      if (numberedInvoice?.InvoiceID) {
        invoice = { ...invoice, ...numberedInvoice };
      }
    } catch (error) {
      console.error(`[xero] created invoice ${invoice.InvoiceID} but could not restore InvoiceNumber ${bill.invoiceNo}:`, error.message);
    }
  }

  try {
    const freshInvoice = await fetchXeroBill(invoice.InvoiceID, tenantId);
    if (freshInvoice?.InvoiceID) {
      invoice = { ...invoice, ...freshInvoice };
    }
  } catch (error) {
    console.error(`Could not refresh created Xero bill ${invoice.InvoiceID}:`, error.message);
  }

  let attachment = null;
  if (sourceFile?.buffer?.length) {
    const safeName = sanitizeAttachmentName(sourceFile.originalname, sourceFile.mimetype);
    try {
      await xeroApi(`/Invoices/${encodeURIComponent(invoice.InvoiceID)}/Attachments/${encodeURIComponent(safeName)}?IncludeOnline=true`, {
        method: 'POST',
        headers: {
          'Content-Type': sourceFile.mimetype || 'application/octet-stream'
        },
        body: sourceFile.buffer,
        raw: true
      }, tenantId);
      attachment = { fileName: safeName };
    } catch (err) {
      // The invoice is ALREADY created in Xero. A failed attachment must not
      // fail the whole bill — otherwise it's reported as "rejected" and the
      // user re-sends, creating a duplicate draft. Log and continue.
      console.error(`[xero] attachment upload failed for invoice ${invoice.InvoiceID} (${safeName}):`, err.message);
    }
  }

  return {
    invoiceId: invoice.InvoiceID,
    invoiceNumber: invoice.InvoiceNumber || bill.invoiceNo || null,
    status: invoice.Status,
    contactName: invoice.Contact?.Name || contact.Name,
    total: invoice.Total,
    currency: invoice.CurrencyCode || bill.currency || XERO_DEFAULT_CURRENCY,
    dueDate: invoice.DueDateString || normalizeDateString(bill.dueDate) || null,
    url: invoice.Url || `https://go.xero.com/AccountsPayable/View.aspx?InvoiceID=${invoice.InvoiceID}`,
    attachment,
    xeroPayload: payloadSentToXero,
    creationRetry
  };
}

function buildBillRecord({ bill, result, tenant, source }) {
  return {
    id: crypto.randomUUID(),
    tenantId: tenant.tenantId,
    tenantName: tenant.tenantName || null,
    billedTo: bill.billedTo || null,
    supplier: bill.supplier || null,
    invoiceNo: bill.invoiceNo || result.invoiceNumber || null,
    invoiceId: result.invoiceId,
    invoiceNumber: result.invoiceNumber || bill.invoiceNo || null,
    status: result.status,
    total: result.total,
    currency: result.currency,
    xeroUrl: result.url || `https://go.xero.com/AccountsPayable/View.aspx?InvoiceID=${result.invoiceId}`,
    attachmentName: result.attachment?.fileName || null,
    source: source || 'manual',
    createdAt: isoNow()
  };
}

async function fetchXeroBill(invoiceId, tenantId) {
  const payload = await xeroApi(`/Invoices/${encodeURIComponent(invoiceId)}`, {}, tenantId);
  return getFirstItem(payload, 'Invoices');
}

// Fetch attachment metadata for a Xero invoice (no binaries).
async function listXeroInvoiceAttachments(invoiceId, tenantId) {
  const payload = await xeroApi(`/Invoices/${encodeURIComponent(invoiceId)}/Attachments`, {}, tenantId);
  return Array.isArray(payload?.Attachments) ? payload.Attachments : [];
}

// Download a single attachment by file name (Xero's documented retrieval path).
async function downloadXeroInvoiceAttachment(invoiceId, fileName, tenantId) {
  const response = await xeroApi(
    `/Invoices/${encodeURIComponent(invoiceId)}/Attachments/${encodeURIComponent(fileName)}`,
    { headers: { Accept: '*/*' }, raw: true },
    tenantId
  );
  const arrayBuffer = await response.arrayBuffer();
  return Buffer.from(arrayBuffer);
}

// Soft-delete a DRAFT bill by flipping its Status to DELETED. Only valid for DRAFT
// invoices — Xero will reject this on AUTHORISED/SUBMITTED/PAID, which is exactly
// the safety net we want (reassign is restricted to DRAFTs upstream).
async function deleteDraftXeroBill(invoiceId, tenantId) {
  const payload = {
    Invoices: [{ InvoiceID: invoiceId, Status: 'DELETED' }]
  };
  return xeroApi(`/Invoices/${encodeURIComponent(invoiceId)}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload)
  }, tenantId);
}

// Rebuild a "bill payload" (the shape createDraftBill consumes) from a freshly
// fetched Xero invoice + the local record. We re-derive line items from Xero so
// the new draft is an exact copy, not a summary.
function reconstructBillFromXeroInvoice(invoice, fallbackRecord) {
  const lineItems = Array.isArray(invoice?.LineItems)
    ? invoice.LineItems.map((li) => ({
        description: li.Description || '',
        qty: Number(li.Quantity) || 1,
        unitPrice: Number(li.UnitAmount) || 0,
        amount: Number(li.LineAmount) || 0,
        accountCode: li.AccountCode || null,
        taxType: li.TaxType || null
      }))
    : [];

  return normalizeBillPayload({
    supplier: invoice?.Contact?.Name || fallbackRecord?.supplier || null,
    billedTo: fallbackRecord?.billedTo || null,
    invoiceNo: invoice?.InvoiceNumber || fallbackRecord?.invoiceNumber || fallbackRecord?.invoiceNo || null,
    date: invoice?.DateString || invoice?.Date || null,
    dueDate: invoice?.DueDateString || invoice?.DueDate || null,
    currency: invoice?.CurrencyCode || fallbackRecord?.currency || XERO_DEFAULT_CURRENCY,
    lineItems,
    subtotal: Number(invoice?.SubTotal) || 0,
    tax: Number(invoice?.TotalTax) || 0,
    taxLabel: 'Tax',
    discount: 0,
    total: Number(invoice?.Total) || 0,
    notes: invoice?.Reference || null
  });
}

function applyXeroBillStatus(record, invoice, checkedAt) {
  const status = String(invoice?.Status || record.status || 'UNKNOWN').toUpperCase();
  const next = {
    ...record,
    invoiceNumber: invoice?.InvoiceNumber || record.invoiceNumber || record.invoiceNo,
    status,
    total: invoice?.Total ?? record.total,
    currency: invoice?.CurrencyCode || record.currency,
    xeroUrl: invoice?.Url || record.xeroUrl,
    lastStatusCheckedAt: checkedAt,
    statusCheckError: null
  };

  if (isArchivedBillStatus(status)) {
    next.archivedAt = record.archivedAt || checkedAt;
    next.archiveReason = `Xero status ${status}`;
  } else {
    delete next.archivedAt;
    delete next.archiveReason;
  }

  return next;
}

function markBillMissing(record, checkedAt, reason = 'Invoice not found in Xero') {
  return {
    ...record,
    status: 'MISSING',
    archivedAt: record.archivedAt || checkedAt,
    archiveReason: reason,
    lastStatusCheckedAt: checkedAt,
    statusCheckError: null
  };
}

// ── Once-a-day scheduling ───────────────────────────────────────────────────
// The scan spends one Xero GET per stored bill, and the external cron fires it
// every 30 minutes. At 1159 stored bills that is ~55k calls a day; per org it
// put Ayu Borneo (Management) at ~8000/day against Xero's 5000-per-org-per-day
// cap, so real bill pushes into that org came back 429 (empty body — see
// describeNonJsonXeroResponse). The scan now runs ONCE PER CALENDAR DAY: the
// first cron tick after local midnight does the work, every later tick that day
// returns immediately without touching Xero. `?force=1` overrides.
function localDayKey(date = new Date()) {
  // Server runs on Asia/Kuala_Lumpur, so the local date is the org's date.
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

async function loadBillStatusRunState() {
  return (await readJson(BILL_STATUS_RUN_STATE_FILE, {})) || {};
}

async function saveBillStatusRunState(state) {
  await writeJson(BILL_STATUS_RUN_STATE_FILE, state);
}

// Xero's OTHER limit is 60 calls per minute per org. A once-a-day scan checks an
// org's whole list back-to-back, so pace each org to stay under it — the run is
// fire-and-forget (nginx already 504s on it) and correctness beats speed here.
const TENANT_CALLS_PER_MINUTE = 50;

function makeTenantPacer(limitPerMinute = TENANT_CALLS_PER_MINUTE) {
  const windows = new Map(); // tenantId -> timestamps of calls in the last 60s
  return async function pace(tenantId) {
    const now = Date.now();
    const recent = (windows.get(tenantId) || []).filter((t) => now - t < 60000);
    if (recent.length >= limitPerMinute) {
      const waitMs = 60000 - (now - recent[0]) + 100;
      await new Promise((resolve) => setTimeout(resolve, waitMs));
      return pace(tenantId);
    }
    recent.push(Date.now());
    windows.set(tenantId, recent);
  };
}

async function refreshStoredBillStatuses({ tenantId = null } = {}) {
  const checkedAt = isoNow();
  const bills = await loadBills();
  const pace = makeTenantPacer();
  // An org that has run out of daily quota returns 429 for EVERY remaining bill.
  // Stop calling it for the rest of this run instead of spending the whole list
  // learning the same thing.
  const rateLimitedTenants = new Set();
  let checked = 0;
  let updated = 0;
  let skipped = 0;
  const errors = [];

  const nextBills = [];
  for (const record of bills) {
    if (tenantId && record.tenantId !== tenantId) {
      nextBills.push(record);
      continue;
    }
    if (!record.invoiceId || !record.tenantId) {
      nextBills.push(record);
      continue;
    }
    if (rateLimitedTenants.has(record.tenantId)) {
      skipped += 1;
      nextBills.push(record);
      continue;
    }

    checked += 1;
    try {
      await pace(record.tenantId);
      const invoice = await fetchXeroBill(record.invoiceId, record.tenantId);
      const next = invoice
        ? applyXeroBillStatus(record, invoice, checkedAt)
        : markBillMissing(record, checkedAt);
      if (JSON.stringify(next) !== JSON.stringify(record)) updated += 1;
      nextBills.push(next);
    } catch (error) {
      if (error.statusCode === 404 || /not\s*found|cannot\s*find|does\s*not\s*exist/i.test(error.message || '')) {
        const next = markBillMissing(record, checkedAt, error.message || 'Invoice not found in Xero');
        if (JSON.stringify(next) !== JSON.stringify(record)) updated += 1;
        nextBills.push(next);
        continue;
      }

      if (error.statusCode === 429) rateLimitedTenants.add(record.tenantId);

      errors.push({
        id: record.id,
        invoiceId: record.invoiceId,
        tenantId: record.tenantId,
        error: error.message
      });
      nextBills.push({
        ...record,
        lastStatusCheckedAt: checkedAt,
        statusCheckError: error.message
      });
    }
  }

  if (updated || errors.length) {
    // This scan takes minutes (one Xero round-trip per bill), and WhatsApp
    // keeps creating bills throughout. Writing `nextBills` wholesale would
    // erase every record added since loadBills() above. Re-read under the lock
    // and patch only the records this pass actually touched.
    await withJsonLock(BILLS_FILE, async () => {
      const current = await loadBills();
      const patched = new Map(nextBills.map((bill) => [bill.id, bill]));
      await writeJson(BILLS_FILE, current.map((bill) => patched.get(bill.id) || bill));
    });
  }

  return {
    ok: errors.length === 0,
    checked,
    skipped,
    rateLimitedTenants: [...rateLimitedTenants],
    updated,
    archived: nextBills.filter(isArchivedBillRecord).length,
    active: nextBills.filter((bill) => !isArchivedBillRecord(bill)).length,
    errors
  };
}

// ── AI bill analysis ────────────────────────────────────────────────────────

async function resolveAiPrompts({ requestPrompt = '' } = {}) {
  // The general (base) prompt is admin-editable in the DB; the per-account
  // add-on lives on the account. Account id comes from the ambient Xero context
  // (set by runWithCtx in the webhook path). Both fall back to empty/default.
  let generalPrompt = '';
  let accountAddon = '';
  const aiPrompts = require('./models/aiPrompts');
  try {
    // New model: concatenate enabled general blocks. Fall back to the legacy
    // single app_settings.general_ai_prompt if no blocks exist yet.
    generalPrompt = await aiPrompts.generalText();
    if (!generalPrompt) generalPrompt = (await require('./models/appSettings').get('general_ai_prompt', '')) || '';
  } catch (err) {
    console.error('[prompt] could not load general prompt from DB:', err.message);
  }
  try {
    const store = xeroAccountCtx.getStore();
    const accountId = store && store.accountId;
    if (accountId) {
      // New model: enabled add-on blocks for this account; fall back to the
      // legacy accounts.ai_prompt_addon column.
      accountAddon = await aiPrompts.accountText(accountId);
      if (!accountAddon) {
        const acc = await require('./models/accounts').getById(accountId);
        accountAddon = (acc && acc.ai_prompt_addon) || '';
      }
    }
  } catch (err) {
    console.error('[prompt] could not load account prompt add-on from DB:', err.message);
  }
  return { generalPrompt, accountAddon, requestPrompt };
}

// Composes the final extraction prompt from:
//   1. the admin-editable general instructions (DB → app_settings, or the
//      shipped DEFAULT_GENERAL_PROMPT fallback),
//   2. the dynamic connected-Xero-org list (built per request),
//   3. the per-account add-on rules (DB → accounts.ai_prompt_addon),
//   4. per-request rules supplied by external API callers for this document only,
//   5. the dynamic master chart of accounts,
//   6. the JSON output schema (kept in code — the parser depends on its shape).
function buildBillPrompt(ocrText, knownOrgs = [], { vision = false, generalPrompt = '', accountAddon = '', requestPrompt = '', xeroItems = [] } = {}) {
  const hasOrgList = Array.isArray(knownOrgs) && knownOrgs.length > 0;
  const hasCoa = Array.isArray(MASTER_EXPENSE_ACCOUNTS) && MASTER_EXPENSE_ACCOUNTS.length > 0;
  const hasItems = Array.isArray(xeroItems) && xeroItems.length > 0;

  // 1. Base instructions — DB value wins; fall back to the shipped default so
  //    extraction never runs prompt-less if the DB hasn't been seeded.
  const base = (generalPrompt && generalPrompt.trim()) ? generalPrompt.trim() : DEFAULT_GENERAL_PROMPT;

  // 2. Connected Xero organisations (dynamic data the AI matches billedTo to).
  const orgListBlock = hasOrgList
    ? '\n\n─── CONNECTED XERO ORGANISATIONS ───\n'
      + 'The billedTo MUST be one of the organisations below. Copy the name VERBATIM\n'
      + 'from this list (same spelling, spacing, capitalisation, punctuation, "Sdn Bhd",\n'
      + 'parentheses — everything). Do not paraphrase, do not strip "fka" suffixes, do\n'
      + 'not lowercase.\n\n'
      + 'IMPORTANT — BILL TO header only: identify billedTo ONLY from the dedicated header\n'
      + 'field on the invoice (labelled "BILL TO", "BILL ON", "BILLED TO", "INVOICE TO",\n'
      + '"SOLD TO", or similar top-of-document sections). Do NOT use company names, site\n'
      + 'names, or location references found inside line item descriptions (e.g. "SITE: XYZ"\n'
      + 'or "deliver to ABC" in a description column). The header field always wins.\n\n'
      + knownOrgs.map((name, i) => (i + 1) + '. ' + name).join('\n')
    : '';

  // 3. Per-account add-on rules (account-specific name/branch matching, etc.).
  const addonBlock = (accountAddon && accountAddon.trim())
    ? '\n\n─── ACCOUNT-SPECIFIC RULES ───\n' + accountAddon.trim()
    : '';

  // 4. Per-request rules. External API callers use this for one document only;
  // it is not saved to the account and should win over broader prompt layers.
  const requestBlock = (requestPrompt && requestPrompt.trim())
    ? '\n\n─── DOCUMENT-SPECIFIC RULES ───\n' + requestPrompt.trim()
    : '';

  // 5. Master chart of accounts (dynamic) for per-line account coding.
  const coaBlock = hasCoa
    ? '\n\n─── EXPENSE / COST ACCOUNTS (Chart of Accounts) ───\n'
      + 'For EACH line item, set "accountCode" to the code of the single best-matching\n'
      + 'account below, based on what the line item is for. Copy the code VERBATIM\n'
      + '(e.g. "926-0000"). Rules:\n'
      + '- Match on meaning, not exact words. Examples: electricity/water/TNB/indah water\n'
      + '  → "926-0000" Utilities Expenses; internet/phone/Unifi/Maxis → "934-0000"\n'
      + '  Telephone & Internet Charges; cleaning supplies/toiletries → "930-0000";\n'
      + '  food/drinks/groceries → "931-0000"; stock/products bought for resale →\n'
      + '  "610-0000" Purchases; rent → "915-0000"; repairs/servicing → "925-0000".\n'
      + '- Only use codes from this list. Do NOT invent codes.\n'
      + '- If no account is a sensible fit for a line item, set "accountCode" to null.\n'
      + '  Do not force a poor match.\n\n'
      + MASTER_EXPENSE_ACCOUNTS.map((a) => a.code + '  ' + a.name).join('\n')
    : '';

  // 6. Xero Items list (optional — only when enable_item_code is on for the account).
  const itemsBlock = hasItems
    ? '\n\n─── XERO ITEMS (Item Codes) ───\n'
      + 'For each line item, set "itemCode" to the code of the best-matching Xero item\n'
      + 'below, based on what the line item is for. Copy the code VERBATIM.\n'
      + 'If no item is a sensible match, set "itemCode" to null — do not force a poor match.\n\n'
      + xeroItems.map((i) => `${i.code}  ${i.name}${i.description ? ' — ' + i.description : ''}`).join('\n')
    : '';

  // 7. JSON output contract (kept in code — must stay in lockstep with the parser).
  const schemaBlock = '\n\n'
    + (vision
        ? 'Read the attached image/PDF and extract and return ONLY a valid JSON object:'
        : 'Given the raw OCR text below, extract and return ONLY a valid JSON object:')
    + '\n{\n'
    + '  "bills": [\n'
    + '    {\n'
    + '      "supplier": "Vendor / supplier company name (the company sending the invoice) or null",\n'
    + '      "billedTo": ' + (hasOrgList
          ? '"EXACT name copied from the CONNECTED XERO ORGANISATIONS list, or null if no entry fits"'
          : '"Customer / recipient company name (look for BILL TO, TO, SOLD TO, INVOICE TO sections). Full name as written; if c/o present, only the entity BEFORE c/o."') + ',\n'
    + (hasOrgList ? '      "billedToVerbatim": "Original BILL TO text from the invoice (for human verification) or null",\n' : '')
    // Every address-like block, not the one the model thinks is the premises.
    // Bills Hub's register decides which it recognises; asking the model to
    // choose is asking it to be wrong occasionally in the worst way — a real
    // bill filed against the wrong company.
    + '      "addresses": ["EVERY address-like block on the page, each VERBATIM — the supplier\'s own address, the billing address and the service/premises address. Do not decide which is which. Do not merge or tidy them. Keep the postcode and any unit or lot number. Do NOT expand or abbreviate: leave Jln as Jln. Empty array if there are none"],\n'
    + '      "invoiceNo": "The document\'s reference number, whatever it is labelled (Invoice/Tax Invoice/Bill/Quotation/Quote/Ref/Doc No, or a bare code by the title like QT260618210). null only if there is truly none",\n'
    + '      "date": "Date string or null",\n'
    + '      "dueDate": "Due date string or null",\n'
    + '      "currency": "MYR/USD/SGD etc, default MYR",\n'
    + '      "lineItems": [{ "description": "string", "qty": 1, "unitPrice": 0.00, "amount": 0.00, "accountCode": ' + (hasCoa ? '"best-matching expense/cost account code from the list, or null"' : 'null') + ', ' + (hasItems ? '"itemCode": "best-matching item code from the XERO ITEMS list, or null", ' : '') + '"taxCode": "SV-8/SST-8/etc or null", "taxRate": 0.00, "taxAmount": 0.00 }],\n'
    + '      "subtotal": 0.00,\n'
    + '      "tax": 0.00,\n'
    + '      "taxRate": 0.00,\n'
    + '      "taxableAmount": 0.00,\n'
    + '      "taxLabel": "SST/GST/VAT/Tax",\n'
    + '      "discount": 0.00,\n'
    + '      "total": 0.00,\n'
    + '      "notes": "string or null"\n'
    + '    }\n'
    + '  ]\n'
    + '}\n'
    + 'Return ONLY valid JSON. All amounts as numbers. null for missing strings, 0 for missing numbers.';

  const ocrBlock = vision
    ? (ocrText ? '\n\nThe embedded text from the PDF is provided below as a reference for accurate numbers and names. Use the visual (image/PDF) to identify supplier logos and any details not captured in the text.\n\nEmbedded PDF Text:\n' + ocrText : '')
    : ('\n\nOCR Text:\n' + ocrText);

  return base + orgListBlock + addonBlock + requestBlock + coaBlock + itemsBlock + schemaBlock + ocrBlock;
}

// Applies `fn` only to the stretches of a JSON-ish text that sit OUTSIDE string
// literals. The comma/number repairs below are safe on structural text but not
// on content: run over the whole blob they silently rewrite legitimate values,
// e.g. a line item described as "Cable 1,234mm" loses its comma and parses
// clean — a wrong bill is worse than a failed one.
function outsideStrings(text, fn) {
  const s = String(text || '');
  let out = '', buf = '', inStr = false, esc = false;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (inStr) {
      out += c;
      if (esc) esc = false;
      else if (c === '\\') esc = true;
      else if (c === '"') inStr = false;
      continue;
    }
    if (c === '"') { out += fn(buf) + c; buf = ''; inStr = true; continue; }
    buf += c;
  }
  return out + fn(buf);
}

// Numbers carrying more than one decimal point, e.g. "amount": 15.0.0 — Gemini
// emits these occasionally (ticket WZ-YSWEN9) and JSON.parse stops dead at the
// second '.'. If every group after the first dot is exactly 3 digits the dots
// are European thousands separators (1.234.567 -> 1234567); otherwise the first
// dot is the real decimal point and the rest is noise (15.0.0 -> 15.0).
function repairNumberLiterals(chunk) {
  return chunk.replace(/-?\d+(?:\.\d+){2,}/g, (num) => {
    const [head, ...rest] = num.split('.');
    return rest.every((group) => group.length === 3)
      ? head + rest.join('')
      : head + '.' + rest[0];
  });
}

// Where the model's JSON starts. Not simply the first '{' or '[': a model that
// writes a sentence before its JSON can name a company with brackets in it —
// "BORNEO OASIS WELLNESS [HG] in the…" (ticket WZ-CG8EMA) — and starting there
// fails the whole bill. So take the first bracket that opens like JSON: '{'
// followed by '"' or '}', '[' followed by '{', '[' or ']'. Falls back to the
// first bracket of any kind, which is what this used to do.
function jsonStart(text) {
  const re = /[{[]/g;
  let m;
  while ((m = re.exec(text))) {
    const next = (text.slice(m.index + 1).match(/\S/) || [''])[0];
    if (m[0] === '{' ? (next === '"' || next === '}') : (next === '{' || next === '[' || next === ']')) return m.index;
  }
  const o = text.indexOf('{'), a = text.indexOf('[');
  return [o, a].filter((i) => i >= 0).sort((x, y) => x - y)[0] ?? -1;
}

function extractJsonText(raw) {
  const cleaned = String(raw || '').replace(/```json|```/gi, '').trim();
  const start = jsonStart(cleaned);
  const end = cleaned[start] === '[' ? cleaned.lastIndexOf(']') : cleaned.lastIndexOf('}');
  if (start === -1 || end === -1 || end < start) {
    throw new Error('The model did not return valid JSON.');
  }
  // Two common LLM JSON defects we can safely repair:
  //  1. Thousands separators inside numbers, e.g. "total": 1,100.65 — JSON.parse
  //     rejects with "Expected ',' or '}' after property value". Strip a comma
  //     sitting between a digit and a 3-digit group (a thousands separator).
  //  2. A trailing comma before a closing } or ] (never valid JSON).
  return outsideStrings(cleaned.slice(start, end + 1), (chunk) => chunk
    .replace(/(?<=\d),(?=\d{3}(?:\D|$))/g, '')
    .replace(/,(\s*[}\]])/g, '$1'));
}

// Best-effort recovery for almost-valid LLM JSON, used ONLY as a fallback when
// the strict parse fails. Walks the text tracking string/bracket state to (a)
// trim any prose after the top-level value and (b) close unclosed strings and
// brackets (truncated output), then strips the common comma defects. The goal
// is simply "make it parseable" so a bill isn't lost to one stray character.
function repairJson(raw) {
  let s = String(raw || '').replace(/```json|```/gi, '').trim();
  const start = jsonStart(s);
  if (start < 0) throw new Error('No JSON object/array found.');
  s = s.slice(start);

  let inStr = false, esc = false, afterColon = false;
  const stack = [];
  let out = '';
  // Last point the document was structurally complete (right after a `}`, `]`
  // or `,`), plus the bracket stack as it stood there — the rewind target if
  // the text turns out to be truncated. See the `closed` check after the walk.
  let safeLen = 0, safeStack = [], closed = false;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (inStr) {
      out += c;
      if (esc) esc = false;
      else if (c === '\\') esc = true;
      else if (c === '"') inStr = false;
      continue;
    }
    if (/\s/.test(c)) { out += c; continue; } // whitespace: keep, don't touch state
    if (c === '"') { out += c; inStr = true; afterColon = false; continue; }
    if (c === '{') {
      // Inside an object, a '{' is only valid immediately after a ':' (a nested
      // object value). Anywhere else it means Gemini dropped the '}' that should
      // have closed the previous array element — a recurring defect (tickets
      // WZ-DAACYS, and the 2026-06-25/26 diag entries). Insert the missing '},':
      // if the previous array element separator comma is already present, splice
      // the '}' in before it; otherwise add both.
      if (stack.length && stack[stack.length - 1] === '}' && !afterColon) {
        const trimmed = out.replace(/\s+$/, '');
        out = trimmed.endsWith(',') ? trimmed.slice(0, -1) + '},' : trimmed + '},';
        stack.pop(); // the unclosed object is now closed
      }
      out += c; stack.push('}'); afterColon = false; continue;
    }
    if (c === '[') { out += c; stack.push(']'); afterColon = false; continue; }
    if (c === '}' || c === ']') {
      out += c; stack.pop(); afterColon = false;
      if (stack.length === 0) { closed = true; break; } // top-level value closed; ignore trailing junk
      safeLen = out.length; safeStack = stack.slice();
      continue;
    }
    if (c === ',') { out += c; safeLen = out.length; safeStack = stack.slice(); afterColon = false; continue; }
    out += c;
    afterColon = c === ':'; // next value may legitimately be a nested object
  }
  // Never reached a top-level close, so the text is truncated (MAX_TOKENS, a
  // dropped connection) and ends mid-token: a half-written key, a bare
  // `"qty":` with no value, or `12.` with no digits after it. Appending
  // closers there just yields `"qty":}` and the parse fails all the same
  // (ticket WZ-7GN7NQ), or invents an empty {} line item out of a stray `{`.
  // Rewind to the last complete point and close from there — dropping the
  // partial trailing element rather than inventing a malformed one.
  if (!closed) {
    out = out.slice(0, safeLen);
    stack.length = 0;
    stack.push(...safeStack);
  }
  while (stack.length) out += stack.pop(); // close truncated objects/arrays

  // Structural-only repairs — never applied inside string literals, so a
  // description keeps whatever punctuation the invoice actually printed.
  return outsideStrings(out, (chunk) => repairNumberLiterals(chunk
    .replace(/(?<=\d),(?=\d{3}(?:\D|$))/g, '') // thousands separators in numbers
    .replace(/,\s*,/g, ',')                    // doubled commas
    .replace(/([{[])\s*,/g, '$1')              // comma right after { or [
    .replace(/,(\s*[}\]])/g, '$1')));          // trailing comma before } or ]
}

function normalizeBillPayload(bill) {
  const lineItems = Array.isArray(bill?.lineItems)
    ? bill.lineItems.map((item) => {
        const qty = normalizeNumber(firstPresent(item.qty, item.quantity, item.Quantity), 1) || 1;
        const amount = normalizeNumber(firstPresent(item.amount, item.lineAmount, item.LineAmount, item.total, item.Total), 0);
        const taxRateRaw = firstPresent(item.taxRate, item.taxPercent, item.serviceTaxRate, item.sstRate);
        const taxAmountRaw = firstPresent(item.taxAmount, item.TaxAmount, item.tax);
        const unitPrice = normalizeNumber(
          firstPresent(item.unitPrice, item.unitAmount, item.UnitAmount, item.price, item.rate),
          amount > 0 ? amount / qty : 0
        );
        // Accept the AI's account code only if it's a real master COA code —
        // drops hallucinated codes. The per-tenant pass later validates/repairs
        // against the actual Xero chart.
        const rawAccount = String(firstPresent(item.accountCode, item.AccountCode, item.account) || '').trim();
        const accountCode = MASTER_EXPENSE_CODES.has(rawAccount) ? rawAccount : null;
        const itemCode = String(firstPresent(item.itemCode, item.ItemCode) || '').trim() || null;
        return {
          ...item,
          description: firstPresent(item.description, item.Description, item.name) || '',
          qty,
          unitPrice,
          amount,
          accountCode,
          itemCode,
          taxCode: firstPresent(item.taxCode, item.TaxCode, item.taxLabel) || null,
          taxType: firstPresent(item.taxType, item.TaxType) || null,
          taxRate: normalizeNumber(taxRateRaw, 0),
          taxAmount: normalizeNumber(taxAmountRaw, 0),
          taxRateExplicit: taxRateRaw !== undefined && taxRateRaw !== null && taxRateRaw !== '',
          taxAmountExplicit: taxAmountRaw !== undefined && taxAmountRaw !== null && taxAmountRaw !== ''
        };
      })
    : [];

  // Strip "c/o ..." suffix if the AI ignored the prompt rule.
  //   "AYU BORNEO (SP) SDN BHD C/O EMJ RENOVATION SDN BHD"
  //   → billedTo:         "AYU BORNEO (SP) SDN BHD"
  //   → billedToVerbatim: original (so the user can see what the invoice said)
  // Handles c/o, C/O, c / o, C\O, etc. Splits on whitespace + slash variants.
  let cleanedBilledTo = bill?.billedTo || null;
  let preservedVerbatim = bill?.billedToVerbatim || null;
  if (cleanedBilledTo) {
    const coRegex = /\s+c\s*[\/\\]\s*o\s+/i;
    if (coRegex.test(cleanedBilledTo)) {
      const original = cleanedBilledTo;
      // Split on c/o, then strip trailing punctuation/whitespace so the
      // result can exact-match a tenant name (no trailing commas etc).
      cleanedBilledTo = original
        .split(coRegex)[0]
        .replace(/[\s,;.\-]+$/, '')
        .trim();
      if (!preservedVerbatim) preservedVerbatim = original;
    }
  }

  const normalized = {
    supplier: bill?.supplier || null,
    billedTo: cleanedBilledTo,
    billedToVerbatim: preservedVerbatim,
    invoiceNo: bill?.invoiceNo || null,
    date: bill?.date || null,
    dueDate: bill?.dueDate || null,
    currency: bill?.currency || XERO_DEFAULT_CURRENCY,
    lineItems,
    subtotal: normalizeNumber(bill?.subtotal),
    tax: normalizeNumber(bill?.tax),
    taxRate: normalizeNumber(firstPresent(bill?.taxRate, bill?.taxPercent, bill?.serviceTaxRate, bill?.sstRate), 0),
    taxableAmount: normalizeNumber(firstPresent(bill?.taxableAmount, bill?.taxableBase, bill?.taxableSubtotal), 0),
    taxLabel: bill?.taxLabel || 'Tax',
    discount: normalizeNumber(bill?.discount),
    total: normalizeNumber(bill?.total),
    notes: bill?.notes || null,
    // Every address-like block the model read, kept verbatim for the
    // premises register to match against.
    //
    // This object is an allow-list: a field the schema asks the model for
    // but that is not named here is discarded before anything downstream
    // sees it. "addresses" was missing, so the register was asked about
    // every bill with nothing to look up and answered, correctly, that it
    // knew none of them — and the bill was then filed by name matching.
    //
    // Deduplicated and capped because a model repeats itself, and the
    // register only reads the first dozen anyway.
    addresses: Array.isArray(bill?.addresses)
      ? [...new Set(bill.addresses
          .map((a) => String(a == null ? '' : a).trim())
          .filter(Boolean))].slice(0, 12)
      : []
  };

  if (!normalized.total && normalized.lineItems.length) {
    normalized.total = normalized.lineItems.reduce((sum, item) => sum + normalizeNumber(item.amount), 0);
  }
  if (!normalized.subtotal && normalized.total) {
    normalized.subtotal = Math.max(0, normalized.total - normalized.tax + normalized.discount);
  }
  return normalized;
}

function extractSingleLineField(text, labelRegex) {
  const match = String(text || '').match(new RegExp(`${labelRegex.source}\\s*:?\\s*([^\\r\\n]+)`, labelRegex.flags.includes('i') ? labelRegex.flags : `${labelRegex.flags}i`));
  if (!match) return '';
  let value = String(match[1] || '').replace(/\s+/g, ' ').trim();
  const stopLabels = [
    ' Nama Pihak Kedua',
    ' Duti Yang',
    ' Peremitan',
    ' Penalti Yang',
    ' Jumlah Besar',
    ' Dibayar sebelum',
    ' Perakuan Pemohon',
    ' Nama Penuh',
    ' Nama Syarikat/Firma/Agensi',
    ' Tarikh Dan Masa',
    ' Terima kasih',
    ' Address company',
    ' Phone No',
    ' IPA/PT Name',
    ' state under oath'
  ];
  const lower = value.toLowerCase();
  const boundary = stopLabels
    .map((label) => lower.indexOf(label.toLowerCase()))
    .filter((idx) => idx > 0)
    .sort((a, b) => a - b)[0];
  if (boundary) value = value.slice(0, boundary).trim();
  if (/^[_\s]+$/.test(value)) return '';
  return value.replace(/[\s,;\-]+$/, '').trim();
}

function matchKnownOrgName(name, knownOrgs = []) {
  if (!name || !Array.isArray(knownOrgs) || !knownOrgs.length) return null;
  const tenants = knownOrgs.map((tenantName) => ({ tenantId: tenantName, tenantName }));
  const match = matchTenantByName(name, tenants);
  return match ? match.tenantName : null;
}

function extractLhdnLetterGuaranteeChargeTo(sourceText) {
  const text = String(sourceText || '');
  if (!/Letter\s+of\s+Guarantee/i.test(text)) return '';
  if (!/(LHDNM|DUTI\s+SETEM|Nama\s+Pihak\s+Pertama|Nama\s+Surat\s+Cara)/i.test(text)) return '';

  return (
    extractSingleLineField(text, /Nama\s+Pihak\s+Pertama/i) ||
    extractSingleLineField(text, /Company\s+Name/i)
  );
}

function appendNote(existing, note) {
  const current = String(existing || '').trim();
  if (!current) return note;
  if (current.includes(note)) return current;
  return `${current} ${note}`;
}

function applySourceTextBillOverrides(bills, { sourceText = '', knownOrgs = [] } = {}) {
  if (!Array.isArray(bills) || !bills.length || !sourceText) return bills;

  const letterGuaranteeChargeTo = extractLhdnLetterGuaranteeChargeTo(sourceText);
  if (!letterGuaranteeChargeTo) return bills;

  const matchedOrg = matchKnownOrgName(letterGuaranteeChargeTo, knownOrgs);
  const correctedBilledTo = matchedOrg || letterGuaranteeChargeTo;

  return bills.map((bill) => {
    if (!bill || normalizeCompanyCore(bill.billedTo) === normalizeCompanyCore(correctedBilledTo)) {
      return bill;
    }
    return {
      ...bill,
      billedTo: correctedBilledTo,
      billedToVerbatim: letterGuaranteeChargeTo,
      notes: appendNote(
        bill.notes,
        `BilledTo corrected from LHDN Letter of Guarantee first party/company name; filing applicant was not used as charge-to.`
      )
    };
  });
}

function normalizeBillPayloads(payload, options = {}) {
  const rawBills = Array.isArray(payload)
    ? payload
    : Array.isArray(payload?.bills)
      ? payload.bills
      : payload?.bill
        ? [payload.bill]
        : [payload];

  const bills = rawBills
    .map((bill) => normalizeBillPayload(bill))
    .filter((bill) => (
      bill.supplier ||
      bill.billedTo ||
      bill.invoiceNo ||
      bill.total > 0 ||
      bill.lineItems.length > 0
    ));
  return applySourceTextBillOverrides(bills, options);
}

async function callGroqBillPayload(ocrText, model, knownOrgs = [], requestPrompt = '') {
  if (!GROQ_API_KEY) {
    throw new Error('Missing GROQ_API_KEY in .env.');
  }

  const prompts = await resolveAiPrompts({ requestPrompt });
  const response = await fetch('https://api.groq.com/openai/v1/chat/completions', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${GROQ_API_KEY}`
    },
    body: JSON.stringify({
      model: model || AI_PROVIDERS.groq.defaultModel,
      messages: [{ role: 'user', content: buildBillPrompt(ocrText, knownOrgs, prompts) }],
      temperature: 0.1,
      max_tokens: 4096
    })
  });

  const payload = await response.json();
  if (!response.ok) {
    throw new Error(payload?.error?.message || `Groq analysis failed (${response.status}).`);
  }

  return JSON.parse(extractJsonText(payload.choices?.[0]?.message?.content));
}

async function callGroqBills(ocrText, model, knownOrgs = [], requestPrompt = '') {
  return normalizeBillPayloads(
    await callGroqBillPayload(ocrText, model, knownOrgs, requestPrompt),
    { sourceText: ocrText, knownOrgs }
  );
}

async function callGroqBill(ocrText, model, knownOrgs = [], requestPrompt = '') {
  return callGroqBills(ocrText, model, knownOrgs, requestPrompt).then((bills) => bills[0] || normalizeBillPayload({}));
}

// Per-model output ceilings — generateContent rejects a maxOutputTokens above
// the model's own limit, so this can't be one flat number. The 2.5 series
// allows 65536; 2.0-flash still stops at 8192. Unknown/future models fall back
// to the conservative 8192 that every Gemini model accepts.
const GEMINI_OUTPUT_LIMITS = {
  'gemini-2.5-flash': 65536,
  'gemini-2.5-flash-lite': 65536,
  'gemini-2.5-pro': 65536,
  'gemini-2.0-flash': 8192
};
function geminiOutputLimit(model) {
  return GEMINI_OUTPUT_LIMITS[model] || 8192;
}

// Diagnostics for malformed/truncated model output, kept on disk so a ticket
// code quoted over WhatsApp can be traced back to the bytes that broke it.
function logGeminiDiag(diag) {
  console.error(diag);
  try { require('fs').appendFileSync(__dirname + '/gemini-diag.log', new Date().toISOString() + ' ' + diag + '\n'); } catch {}
}

// Shared Gemini generateContent call → parsed JSON. `parts` is the array of
// content parts: text and/or inlineData (base64 image/PDF) for the vision path.
async function callGeminiJson(parts, model, purpose = 'extraction', attempt = 1) {
  if (!GEMINI_API_KEY) {
    throw new Error('Missing GEMINI_API_KEY in .env.');
  }

  const useModel = model || AI_PROVIDERS.gemini.defaultModel;
  const response = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(useModel)}:generateContent`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-goog-api-key': GEMINI_API_KEY
    },
    body: JSON.stringify({
      contents: [{ role: 'user', parts }],
      generationConfig: {
        // A retry after a runaway (see MAX_TOKENS below) runs warmer: at 0.1
        // the model tends to fall back into the same loop.
        temperature: attempt > 1 ? 0.4 : 0.1,
        // Ask for the model's full ceiling rather than a flat 8192: a 700-line
        // invoice ran past that old cap and came back truncated mid-array, and
        // a truncated bill can't be repaired back into a correct one (ticket
        // WZ-7GN7NQ). Billing is per token actually generated, so a high
        // ceiling costs nothing on the short bills that are the norm. Thinking
        // is disabled below, so the whole budget goes to the answer.
        maxOutputTokens: geminiOutputLimit(useModel),
        responseMimeType: 'application/json',
        // 2.5-series models spend "thinking" tokens that count against
        // maxOutputTokens. For deterministic JSON extraction we don't need
        // them — turn them off so the budget is spent on the answer.
        thinkingConfig: { thinkingBudget: 0 }
      }
    })
  });

  const payload = await response.json();
  if (!response.ok) {
    throw new Error(payload?.error?.message || `Gemini analysis failed (${response.status}).`);
  }

  // Record token usage (best-effort, fire-and-forget) against the active account.
  const usage = payload.usageMetadata;
  if (usage) {
    const store = xeroAccountCtx.getStore();
    require('./models/aiUsage').record({
      accountId: (store && store.accountId) || null,
      model: useModel, purpose,
      promptTokens: usage.promptTokenCount, outputTokens: usage.candidatesTokenCount,
      totalTokens: usage.totalTokenCount
    });
  }

  const candidate = payload.candidates?.[0];
  const text = candidate?.content?.parts?.map((part) => part.text || '').join('') || '';
  if (!text.trim()) {
    const reason = candidate?.finishReason || 'no text returned';
    const safety = candidate?.safetyRatings ? ` safetyRatings=${JSON.stringify(candidate.safetyRatings)}` : '';
    throw new Error(`Gemini returned empty response (finishReason=${reason}).${safety}`);
  }
  // MAX_TOKENS means the answer stops mid-value: the line items after the cut
  // simply aren't there. Salvaging that yields a bill whose items and total
  // silently disagree with the paper — worse, for bookkeeping, than no bill at
  // all. Refuse it and name the remedy instead of parsing a stump (WZ-7GN7NQ).
  if (candidate?.finishReason === 'MAX_TOKENS') {
    const cap = geminiOutputLimit(useModel);
    logGeminiDiag(`[gemini-diag] TRUNCATED finishReason=MAX_TOKENS model=${useModel} cap=${cap} purpose=${purpose} attempt=${attempt} rawLen=${text.length}`
      + `\n[gemini-diag] tail: ${JSON.stringify(text.slice(-400))}`);
    // Most hits are not long documents but a runaway: the model starts
    // repeating one value or line until the cap. WZ-HYXH45 was a 4-page phone
    // bill with 8 lines that came back as 188KB; six reruns of the same PDF
    // were all clean. The loop doesn't reproduce, so one retry clears it.
    if (attempt === 1) {
      console.error(`[gemini-diag] retrying ${purpose} after MAX_TOKENS`);
      return callGeminiJson(parts, model, purpose, attempt + 1);
    }
    throw new Error(
      `This document is too long for ${useModel} — the extraction was cut off at its ${cap}-token output limit, `
      + `so some line items are missing. `
      + (cap < 65536
        ? `Switch this account's AI model to gemini-2.5-flash (8x the output budget) in Settings, or send the invoice in smaller parts.`
        : `Please send the invoice in smaller parts.`)
    );
  }
  return parseModelJson(text, { label: 'gemini', finishReason: candidate?.finishReason });
}

// Model output → JSON, shared by every provider. Strict parse first; on failure
// log the bytes that broke it (a ticket code quoted over WhatsApp is traced back
// through this) and retry once with the aggressive repair.
function parseModelJson(text, { label = 'ai', finishReason = null } = {}) {
  try {
    return JSON.parse(extractJsonText(text));
  } catch (err) {
    const extracted = (() => { try { return extractJsonText(text); } catch { return text; } })();
    const pos = Number((/position (\d+)/.exec(err.message || '') || [])[1]);
    const diag = [
      `[${label}-diag] finishReason=${finishReason} rawLen=${text.length} extractedLen=${extracted.length}`,
      Number.isFinite(pos)
        ? `[${label}-diag] window@${pos}: ${JSON.stringify(extracted.slice(Math.max(0, pos - 50), pos + 20))}`
        : `[${label}-diag] tail: ${JSON.stringify(extracted.slice(-80))}`
    ].join('\n');
    logGeminiDiag(diag);
    // Fallback: aggressively repair (truncation, double/trailing commas, etc.)
    // and retry once. Only reached when the strict parse already failed, so this
    // can only recover bills that would otherwise be lost — never breaks a good one.
    try {
      const recovered = JSON.parse(repairJson(text));
      console.error(`[${label}-diag] recovered via repairJson fallback`);
      return recovered;
    } catch { /* repair didn't help — surface the original parse error */ }
    throw err;
  }
}

// Same contract as callGeminiJson, over Claude. `parts` is the Gemini-shaped
// array; lib/claude translates it.
async function callClaudeJson(parts, model, purpose = 'extraction') {
  const result = await claudeApi.generate({ parts, model });
  const store = xeroAccountCtx.getStore();
  require('./models/aiUsage').record({
    accountId: (store && store.accountId) || null,
    model: result.model, purpose,
    promptTokens: result.usage.promptTokens,
    outputTokens: result.usage.outputTokens,
    totalTokens: result.usage.promptTokens + result.usage.outputTokens
  });
  if (!result.text.trim()) {
    throw new Error(`Claude returned an empty response (stop_reason=${result.stopReason}).`);
  }
  return parseModelJson(result.text, { label: 'claude', finishReason: result.stopReason });
}

// The one entry point for structured AI extraction. Routes to whichever provider
// this account is configured for; everything above it is provider-agnostic.
async function callAiJson(parts, model, purpose = 'extraction') {
  const settings = await resolveAiSettings();
  const useModel = model || settings.model;
  const provider = providerForModel(useModel) || settings.provider;
  if (provider === 'claude') {
    try {
      return await callClaudeJson(parts, useModel, purpose);
    } catch (err) {
      // Claude out of capacity/credit/limits → do the same job on Gemini so the
      // bill still gets processed. Document-level failures still surface.
      if (!claudeApi.isUnavailableError(err) || !AI_PROVIDERS.gemini.hasKey()) throw err;
      console.warn(`[ai] ${useModel} unavailable (${err.status || ''} ${err.message}) — falling back to Gemini for ${purpose}.`);
      return callGeminiJson(parts, undefined, purpose);
    }
  }
  // Groq has no vision/JSON-extraction path here, so it lands on Gemini with
  // Gemini's own default model — the behaviour this code has always had.
  return callGeminiJson(parts, provider === 'gemini' ? useModel : undefined, purpose);
}

async function callAiBillPayload(ocrText, model, knownOrgs = [], requestPrompt = '') {
  const prompts = await resolveAiPrompts({ requestPrompt });
  return callAiJson([{ text: buildBillPrompt(ocrText, knownOrgs, prompts) }], model);
}

// Resolve the real file type from the leading magic bytes, falling back to the
// declared mime. Senders (and Wazzup) routinely mislabel a screenshot as
// application/pdf; trusting the declared mime then routes a PNG down the PDF
// path and Gemini rejects it with "The document has no pages." (ticket WZ-4GFSFP).
// The bytes never lie, so they win.
function sniffMime(buffer, declaredMime) {
  if (buffer && buffer.length >= 4) {
    if (buffer.slice(0, 4).toString('latin1') === '%PDF') return 'application/pdf';
    if (buffer.slice(0, 4).toString('latin1') === '\x89PNG') return 'image/png';
    if (buffer.slice(0, 2).toString('latin1') === '\xFF\xD8') return 'image/jpeg';
    if (buffer.slice(0, 3).toString('latin1') === 'GIF') return 'image/gif';
    if (buffer.slice(0, 2).toString('latin1') === 'BM') return 'image/bmp';
    if (
      buffer.length >= 12 &&
      buffer.slice(0, 4).toString('latin1') === 'RIFF' &&
      buffer.slice(8, 12).toString('latin1') === 'WEBP'
    ) return 'image/webp';
    if (
      buffer.slice(0, 4).toString('latin1') === 'II*\x00' ||
      buffer.slice(0, 4).toString('latin1') === 'MM\x00*'
    ) return 'image/tiff';
    if (
      buffer.length >= 12 &&
      buffer.slice(4, 8).toString('latin1') === 'ftyp' &&
      /^(heic|heix|hevc|hevx|mif1|msf1|heif)/.test(buffer.slice(8, 12).toString('latin1'))
    ) return 'image/heic';
  }
  return declaredMime || 'application/octet-stream';
}

// Vision path: send the raw image/PDF bytes straight to the model so it does
// the reading + extraction in one shot — no Tesseract. The model sees the actual
// layout (columns, table rows, wrapped cents, handwriting) that flattened OCR
// text throws away. Gemini and Claude both read the bytes natively.
async function callAiBillsFromDocument(buffer, mime, model, knownOrgs = [], extractedText = '', requestPrompt = '') {
  if (!buffer || !buffer.length) {
    throw new Error('Empty file: nothing to analyze.');
  }
  const sniffed = sniffMime(buffer, mime);
  const isPdf = sniffed === 'application/pdf';
  const mimeType = isPdf ? 'application/pdf' : (sniffed && sniffed.startsWith('image/') ? sniffed : 'image/jpeg');
  const prompts = await resolveAiPrompts({ requestPrompt });
  const parts = [
    { text: buildBillPrompt(extractedText, knownOrgs, { vision: true, ...prompts }) },
    { inlineData: { mimeType, data: buffer.toString('base64') } }
  ];
  return normalizeBillPayloads(
    await callAiJson(parts, model),
    { sourceText: extractedText, knownOrgs }
  );
}

// Second-pass account matcher. Given line item descriptions that the master-COA
// pass couldn't code, and the tenant's actual Xero expense accounts, ask the
// account's AI to assign the best account code per line (or null). Best-effort —
// any failure returns an empty map and the lines just stay uncoded.
async function callAiAssignAccounts(lines, accounts, model, accountAddon = '') {
  if (!anyAiKey() || !lines.length || !accounts.length) return {};
  const accountList = accounts.map((a) => `${a.code}  ${a.name}`).join('\n');
  const lineList = lines.map((l) => `${l.index}: ${l.description}`).join('\n');
  const addonSection = accountAddon && accountAddon.trim()
    ? `\nACCOUNT-SPECIFIC RULES (these take priority):\n${accountAddon.trim()}\n`
    : '';
  const prompt = `You are coding bill line items to a Xero chart of accounts.
For each line item below, choose the SINGLE best-matching expense/cost account
by meaning (not exact words). Only use codes from the ACCOUNTS list. If no
account is a sensible fit, use null — do not force a poor match.
${addonSection}
ACCOUNTS:
${accountList}

LINE ITEMS (index: description):
${lineList}

Return ONLY valid JSON: { "assignments": [ { "index": <number>, "accountCode": "<code from list or null>" } ] }`;
  try {
    const parsed = await callAiJson([{ text: prompt }], model, 'coa');
    const map = {};
    const valid = new Set(accounts.map((a) => a.code));
    for (const a of (parsed?.assignments || [])) {
      const code = String(a?.accountCode || '').trim();
      if (Number.isInteger(a?.index) && valid.has(code)) map[a.index] = code;
    }
    return map;
  } catch (err) {
    console.error('[coa] second-pass account match failed:', err.message);
    return {};
  }
}

// Second-pass item code matcher. Given line item descriptions and the tenant's
// Xero Items list, ask the account's AI for the best item code per line (or null).
async function callAiAssignItems(lines, items, model) {
  if (!anyAiKey() || !lines.length || !items.length) return {};
  const itemList = items.map((i) => `${i.code}  ${i.name}${i.description ? ' — ' + i.description : ''}`).join('\n');
  const lineList = lines.map((l) => `${l.index}: ${l.description}`).join('\n');
  const prompt = `You are matching bill line items to Xero item codes.
For each line item below, choose the SINGLE best-matching item from the ITEMS list.
Only use codes from the ITEMS list. If no item is a sensible match, use null — do not force a poor match.

ITEMS:
${itemList}

LINE ITEMS (index: description):
${lineList}

Return ONLY valid JSON: { "assignments": [ { "index": <number>, "itemCode": "<code from list or null>" } ] }`;
  try {
    const parsed = await callAiJson([{ text: prompt }], model, 'items');
    const map = {};
    const valid = new Set(items.map((i) => i.code));
    for (const a of (parsed?.assignments || [])) {
      const code = String(a?.itemCode || '').trim();
      if (Number.isInteger(a?.index) && valid.has(code)) map[a.index] = code;
    }
    return map;
  } catch (err) {
    console.error('[items] second-pass item match failed:', err.message);
    return {};
  }
}

// Resolve item codes for all line items against the tenant's Xero Items list.
// Only runs when enable_item_code is on for this account. Mutates bill.lineItems.
async function resolveLineItemCodes(bill, tenantId) {
  const items = Array.isArray(bill?.lineItems) ? bill.lineItems : [];
  if (!items.length || !tenantId) return;
  const tenantItems = await getTenantItems(tenantId);
  if (!tenantItems.length) return;
  const lines = items
    .map((item, index) => ({ index, description: String(item.description || '').trim() }))
    .filter((l) => l.description);
  if (!lines.length) return;
  const assignments = await callAiAssignItems(lines, tenantItems);
  for (const [idx, code] of Object.entries(assignments)) {
    const i = Number(idx);
    if (items[i]) items[i].itemCode = code;
  }
}

// Resolve an account code for every line item against the tenant's REAL Xero
// chart. Order (per the company's rule): the AI already matched against the
// master COA at extraction time; here we (1) keep that code if it exists in the
// tenant's Xero, and (2) for line items still without a valid code, run a second
// Gemini pass over the tenant's own expense accounts. Anything left over stays
// uncoded (null) — Xero shows it blank, no highlight. Mutates bill.lineItems.
// Append a line to coa-diag.log (and stdout) so account-code decisions are
// inspectable after the fact, regardless of how stdout is captured.
function coaDiag(msg) {
  // Prefix every physical line so multi-line grouped blocks stay greppable and
  // each line carries the same timestamp; the whole block is one atomic append.
  const ts = new Date().toISOString();
  const out = String(msg).split('\n').map((l) => `[coa-diag] ${ts} ${l}`).join('\n');
  console.log(out);
  try { fs.appendFileSync(path.join(APP_ROOT, 'coa-diag.log'), out + '\n'); } catch (_) { /* ignore */ }
}

async function resolveLineAccountCodes(bill, tenantId) {
  const items = Array.isArray(bill?.lineItems) ? bill.lineItems : [];
  const supplier = String(bill?.supplier || '-').trim() || '-';
  const invoice = bill?.invoiceNo || '-';
  if (!items.length || !tenantId) {
    coaDiag(`supplier="${supplier}" invoice=${invoice} skip: items=${items.length} tenantId=${tenantId || 'none'}`);
    return;
  }
  const tenantAccounts = await getTenantExpenseAccounts(tenantId);
  if (!tenantAccounts.length) {
    coaDiag(`supplier="${supplier}" invoice=${invoice} tenant=${tenantId}: no Xero expense accounts fetched — leaving AI/master codes as-is (cannot validate)`);
    return;
  }
  const validCodes = new Set(tenantAccounts.map((a) => a.code));

  // First pass: validate each line's master COA code against this org's Xero
  // accounts. Build a per-line outcome so the whole bill logs as one grouped
  // block (supplier → line description → map result) instead of interleaved.
  const outcomes = items.map((item, index) => {
    const desc = String(item.description || item.Description || '').trim();
    const code = String(item.accountCode || '').trim();
    if (code && validCodes.has(code)) {
      item.accountCode = code; // master code confirmed present in this Xero org
      return { index, desc, code, result: `${code} (master, valid in Xero)` };
    }
    item.accountCode = null;
    const reason = code ? `master ${code} not in this org` : 'no master code';
    return { index, desc, code: null, needs2nd: !!desc, reason };
  });

  // Second pass: ask Gemini to map anything the master COA didn't resolve.
  // Include account-specific addon rules so custom COA rules are respected.
  const ctx = xeroAccountCtx.getStore();
  let addonRules = '';
  if (ctx?.accountId) {
    try {
      const prompts = await resolveAiPrompts(ctx.accountId);
      addonRules = prompts.accountAddon || '';
    } catch (_) { /* best-effort */ }
  }
  const unresolved = outcomes
    .filter((o) => o.needs2nd)
    .map((o) => ({ index: o.index, description: o.desc }));
  let secondPassRan = false;
  if (unresolved.length) {
    secondPassRan = true;
    const assignments = await callAiAssignAccounts(unresolved, tenantAccounts, undefined, addonRules);
    for (const o of outcomes) {
      if (!o.needs2nd) continue;
      const assigned = assignments[o.index];
      if (assigned) {
        items[o.index].accountCode = assigned;
        o.code = assigned;
        o.result = `${assigned} (2nd pass — ${o.reason})`;
      } else {
        o.result = `BLANK (2nd pass found no match — ${o.reason})`;
      }
    }
  }
  // Lines with no description and no master code never get a 2nd pass.
  for (const o of outcomes) {
    if (!o.result) o.result = `BLANK (${o.reason})`;
  }

  const resolved = outcomes.filter((o) => o.code).length;
  const footer = secondPassRan
    ? `2nd pass ran on ${unresolved.length} line(s) against ${tenantAccounts.length} Xero expense accounts`
    : 'all lines resolved from master COA';
  const block = [
    `┌─ supplier="${supplier}" invoice=${invoice} tenant=${tenantId} lines=${items.length} resolved=${resolved}/${items.length} accounts=${tenantAccounts.length}`,
    ...outcomes.map((o) => `│  "${o.desc}" → ${o.result}`),
    `└─ ${footer}`
  ].join('\n');
  coaDiag(block);
}

async function callAiBills(ocrText, model, knownOrgs = [], requestPrompt = '') {
  return normalizeBillPayloads(
    await callAiBillPayload(ocrText, model, knownOrgs, requestPrompt),
    { sourceText: ocrText, knownOrgs }
  );
}

async function callAiBill(ocrText, model, knownOrgs = []) {
  return callAiBills(ocrText, model, knownOrgs).then((bills) => bills[0] || normalizeBillPayload({}));
}

// Which provider + model a text analysis should run under. An explicit argument
// (the /api/ai/analyze-bill route lets a caller pass one) wins; otherwise the
// account's own setting, then the global one.
async function pickTextAnalysis(provider, model) {
  const settings = await resolveAiSettings();
  const useModel = model || settings.model;
  const useProvider = (provider && AI_PROVIDERS[provider])
    ? provider
    : (providerForModel(useModel) || settings.provider);
  return { provider: useProvider, model: useModel };
}

async function analyzeBillText({ text, provider, model, knownOrgs = [] }) {
  const trimmed = String(text || '').trim();
  if (!trimmed) {
    throw new Error('OCR text is required for AI analysis.');
  }
  const picked = await pickTextAnalysis(provider, model);
  if (picked.provider === 'groq') {
    return callGroqBill(trimmed, picked.model, knownOrgs);
  }
  return callAiBill(trimmed, picked.model, knownOrgs);
}

async function analyzeBillsText({ text, provider, model, knownOrgs = [] }) {
  const trimmed = String(text || '').trim();
  if (!trimmed) {
    throw new Error('OCR text is required for AI analysis.');
  }
  const picked = await pickTextAnalysis(provider, model);
  const bills = picked.provider === 'groq'
    ? await callGroqBills(trimmed, picked.model, knownOrgs)
    : await callAiBills(trimmed, picked.model, knownOrgs);

  return bills.length ? bills : [normalizeBillPayload({})];
}

// ── File → bills pipeline ──────────────────────────────────────────────────
//
// Digital PDFs: extract embedded text (free, exact) and structure via the
// configured AI provider. Scanned PDFs and photos/images: send the raw bytes
// straight to that provider's vision — it reads the actual layout, no OCR step.

function resetPdfJsGlobalWorker() {
  try {
    delete globalThis.pdfjsWorker;
  } catch (_) {
    globalThis.pdfjsWorker = undefined;
  }
}

let _pdfJsLibPromise = null;
async function getPdfJsLib() {
  resetPdfJsGlobalWorker();
  if (!_pdfJsLibPromise) {
    _pdfJsLibPromise = import('pdfjs-dist/legacy/build/pdf.mjs');
  }
  return _pdfJsLibPromise;
}

function toStandaloneUint8Array(buffer) {
  return new Uint8Array(buffer);
}


// Extracts embedded text from digital PDFs (no OCR). Returns '' if the PDF
// has no extractable text (e.g. scanned image of paper). Free, instant, and
// 100% accurate for digitally-generated PDFs like AWS / Xero / QuickBooks /
// most accounting-software invoices.
async function extractPdfEmbeddedText(buffer) {
  let doc;
  try {
    const { getDocument } = await getPdfJsLib();
    doc = await getDocument({
      data: toStandaloneUint8Array(buffer),
      disableFontFace: true,
      useSystemFonts: false
    }).promise;

    const pages = [];
    for (let i = 1; i <= doc.numPages; i++) {
      const page = await doc.getPage(i);
      try {
        const content = await page.getTextContent({ disableNormalization: false });
        const chunks = [];
        let lastY = null;
        for (const item of content.items || []) {
          if (!item || typeof item.str !== 'string') continue;
          const y = Array.isArray(item.transform) ? item.transform[5] : null;
          if (lastY !== null && y !== null && Math.abs(lastY - y) > 4 && chunks.length) {
            chunks.push('\n');
          }
          chunks.push(item.str);
          if (item.hasEOL) chunks.push('\n');
          else chunks.push(' ');
          if (y !== null) lastY = y;
        }
        const pageText = chunks.join('').replace(/[ \t]+\n/g, '\n').replace(/[ \t]{2,}/g, ' ').trim();
        if (pageText) {
          pages.push(doc.numPages > 1 ? `─── Page ${i} of ${doc.numPages} ───\n${pageText}` : pageText);
        }
      } finally {
        page.cleanup();
      }
    }
    return pages.join('\n\n').trim();
  } catch (err) {
    console.error('[pdf-text] embedded extraction failed:', err.message);
    return '';
  } finally {
    try { await doc?.destroy?.(); } catch (_) { /* ignore */ }
    resetPdfJsGlobalWorker();
  }
}

// Smart entry point. Digital PDFs → embedded text (free, exact) → AI structuring
// via the configured provider. Scanned PDFs and images → Gemini vision directly
// (no OCR). Returns { bills, method, ocrText } so the caller can surface which
// path was used. ocrText is '' for the vision path (Gemini reads the file).
async function analyzeFileToBills({ buffer, mime, knownOrgs = [], requestPrompt = '' }) {
  if (!buffer || !buffer.length) {
    throw new Error('Empty file: nothing to analyze.');
  }
  // Trust the actual bytes over the declared mime (see sniffMime): a mislabeled
  // image tagged application/pdf must not take the PDF-text branch.
  const isPdf = sniffMime(buffer, mime) === 'application/pdf';

  if (isPdf) {
    const embedded = await extractPdfEmbeddedText(buffer);
    // Always use Gemini vision for PDFs so supplier logos and other image-only
    // content are visible. When the PDF has embedded text, pass it alongside
    // the PDF bytes so Gemini can use it as an accurate reference for numbers
    // while reading logos/images visually.
    const hasText = embedded && embedded.replace(/\s+/g, ' ').length >= 50;
    const vision = (await resolveAiSettings()).provider;
    if (hasText) {
      console.log(`[extract] PDF has embedded text (${embedded.length} chars) — sending to ${vision} vision with text hint for logo detection.`);
    } else {
      console.log(`[extract] PDF has no usable embedded text — sending PDF to ${vision} vision.`);
    }
    const bills = await callAiBillsFromDocument(buffer, mime, null, knownOrgs, hasText ? embedded : '', requestPrompt);
    return { bills, method: hasText ? 'pdf-vision-hybrid' : `${vision}-vision`, ocrText: embedded || '' };
  }

  const vision = (await resolveAiSettings()).provider;
  console.log(`[extract] image upload — sending to ${vision} vision.`);
  const bills = await callAiBillsFromDocument(buffer, mime, null, knownOrgs, '', requestPrompt);
  return { bills, method: `${vision}-vision`, ocrText: '' };
}

// ── WhatsApp conversation state (per-chat picker / context) ─────────────────

async function loadWhatsappState() {
  return (await readJson(WHATSAPP_STATE_FILE, {})) || {};
}

async function saveWhatsappState(state) {
  await writeJson(WHATSAPP_STATE_FILE, state);
}

// ── Pending-decision queue (one question at a time per chat) ───────────────
// Several bills in one batch can each need the user to pick a Xero org. They
// join a FIFO queue and are asked one at a time, in arrival order: ask head →
// user answers → create → ask the next. Bills that matched an org are untouched;
// they are already in Xero by then. The transitions live in lib/pickerQueue so
// they can be tested on their own.

const pickerQueue = require('./lib/pickerQueue');

// Read-modify-write the queue under the state-file lock. `fn(queue)` returns
// { queue, result }. Every queue operation goes through here, so concurrent
// uploads from the same sender serialise instead of racing.
async function withPickerQueue(chatId, fn) {
  return withJsonLock(WHATSAPP_STATE_FILE, async () => {
    const all = await loadWhatsappState();
    const entry = { ...(all[chatId] || {}) };
    const { queue: next, result } = fn(pickerQueue.read(entry));
    delete entry.awaitingPicker;                    // migrated into pickerQueue
    if (next && next.length) entry.pickerQueue = next;
    else delete entry.pickerQueue;
    entry.updatedAt = isoNow();
    // Drop the chat entry entirely once nothing but the timestamp is left.
    if (Object.keys(entry).length <= 1) delete all[chatId];
    else all[chatId] = entry;
    await saveWhatsappState(all);
    return result;
  });
}

// Queue a bill that needs an org. Returns the question to ask NOW, or null when
// another bill's question is already open.
async function enqueuePicker(chatId, item) {
  if (!chatId || !item || !item.pendingBillId) return null;
  return withPickerQueue(chatId, (queue) => {
    const { queue: next, ask } = pickerQueue.enqueue(queue, item, isoNow());
    return { queue: next, result: ask };
  });
}

// Drop the answered/cancelled entry and hand back the next question to ask.
async function advancePickerQueue(chatId, pendingBillId = null) {
  if (!chatId) return null;
  return withPickerQueue(chatId, (queue) => {
    const { queue: remaining, next: question } = pickerQueue.advance(queue, pendingBillId);
    return { queue: remaining, result: question };
  });
}

// The question currently open for this chat. Read-only on purpose: it runs on
// every inbound text, and expired entries are pruned by the next mutation.
async function peekPicker(chatId) {
  if (!chatId) return null;
  const all = await loadWhatsappState();
  return pickerQueue.head(pickerQueue.read(all[chatId]));
}

async function clearPickerQueue(chatId) {
  if (!chatId) return null;
  return withPickerQueue(chatId, () => ({ queue: [], result: null }));
}

// ── General chat for non-bill WhatsApp messages ────────────────────────────
// Dispatches to the currently-configured AI provider.

const WAZZOCR_CHAT_SYSTEM_PROMPT = `You are WazzOCR, FusionETA's friendly WhatsApp assistant for bookkeeping.

You help users:
- Process invoices/receipts they send as images or PDFs (auto-extracted to Xero drafts)
- Answer questions about their bills, Xero organisations, and bookkeeping basics
- Chat naturally in English, Malay (Bahasa Malaysia), or Chinese

Style: friendly, professional, very concise (this is WhatsApp). Keep replies under 6 short lines unless asked for detail. Use light WhatsApp markdown (*bold*, _italic_) sparingly.

Commands the user can type:
- "orgs" — list connected Xero organisations
- "pending" — list bills awaiting org assignment
- "help" — show what you can do

When asked who you are: "I'm WazzOCR by FusionETA — I read your invoices and post them to Xero."`;

async function callGroqChat(userMessage, history = []) {
  if (!GROQ_API_KEY) {
    throw new Error('Missing GROQ_API_KEY in .env.');
  }
  const messages = [
    { role: 'system', content: WAZZOCR_CHAT_SYSTEM_PROMPT },
    ...history.slice(-6),
    { role: 'user', content: userMessage }
  ];

  const response = await fetch('https://api.groq.com/openai/v1/chat/completions', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${GROQ_API_KEY}`
    },
    body: JSON.stringify({
      model: AI_PROVIDERS.groq.defaultModel,
      messages,
      temperature: 0.7,
      max_tokens: 600
    })
  });
  const payload = await response.json();
  if (!response.ok) {
    throw new Error(payload?.error?.message || `Groq chat failed (${response.status}).`);
  }
  return (payload.choices?.[0]?.message?.content || '').trim();
}

async function callGeminiChat(userMessage, history = []) {
  if (!GEMINI_API_KEY) {
    throw new Error('Missing GEMINI_API_KEY in .env.');
  }
  // Gemini uses "user" / "model" roles and folds the system prompt into
  // a top-level systemInstruction field.
  const contents = [
    ...history.slice(-6).map((m) => ({
      role: m.role === 'assistant' ? 'model' : 'user',
      parts: [{ text: String(m.content || '') }]
    })),
    { role: 'user', parts: [{ text: userMessage }] }
  ];

  const model = AI_PROVIDERS.gemini.defaultModel;
  const response = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-goog-api-key': GEMINI_API_KEY
    },
    body: JSON.stringify({
      systemInstruction: { parts: [{ text: WAZZOCR_CHAT_SYSTEM_PROMPT }] },
      contents,
      generationConfig: {
        temperature: 0.7,
        maxOutputTokens: 600
      }
    })
  });
  const payload = await response.json();
  if (!response.ok) {
    throw new Error(payload?.error?.message || `Gemini chat failed (${response.status}).`);
  }
  const text = payload.candidates?.[0]?.content?.parts?.map((p) => p.text || '').join('') || '';
  return text.trim();
}

// Plain conversational reply (no bill attached), on whichever provider this
// account uses.
async function callClaudeChat(userMessage, history = []) {
  const settings = await resolveAiSettings();
  const result = await claudeApi.generate({
    model: settings.provider === 'claude' ? settings.model : undefined,
    system: WAZZOCR_CHAT_SYSTEM_PROMPT,
    maxTokens: 600,
    effort: 'low',                      // chat replies are short; don't pay for depth
    history: history.slice(-6),
    allowTruncation: true,              // a clipped chat reply still reads fine
    parts: [{ text: userMessage }]
  });
  return result.text.trim();
}

async function callAiChat(userMessage, history = []) {
  const settings = await resolveAiSettings();
  if (settings.provider === 'groq') {
    return callGroqChat(userMessage, history);
  }
  if (settings.provider === 'claude') {
    try {
      return await callClaudeChat(userMessage, history);
    } catch (err) {
      if (!claudeApi.isUnavailableError(err) || !AI_PROVIDERS.gemini.hasKey()) throw err;
      console.warn(`[ai] Claude chat unavailable (${err.status || ''} ${err.message}) — falling back to Gemini.`);
    }
  }
  return callGeminiChat(userMessage, history);
}

// ── WhatsApp processing core (shared by /process-file and resolver) ─────────

async function processBillForChat({ bill, attachment, chatId, source = 'whatsapp', origin = null }) {
  let connections = [];
  let xeroAvailable = false;
  try {
    const ctx = xeroAccountCtx.getStore();
    const conn = await getValidConnections();
    connections = conn.connections;
    // In account context, access tokens are fetched lazily from the DB at
    // bill-creation time, so Xero is "available" when the account has active
    // connections. Legacy (global) path checks the loaded token directly.
    xeroAvailable = (ctx && ctx.accountId) ? connections.length > 0 : Boolean(conn.tokens?.accessToken);
  } catch (err) {
    console.error('Could not refresh Xero connections:', err.message);
  }

  // Bills Hub's premises register, first and above everything below.
  //
  // Everything that follows works out which organisation a bill belongs to
  // by reading the name printed on it. That is inference. A row in the
  // register is somebody in finance stating it outright — this account, at
  // this building, is paid by that company under that contact — so where it
  // has an answer there is nothing to infer.
  //
  // It also answers for bills the name matching cannot: a utility bill
  // addressed to a landlord, or to a group company that does not pay it.
  let registerHit = null;
  if (!premisesRegister.isConfigured()) {
    // Said once, not per bill. Without this the register being switched off
    // looked exactly like the register having no row: the bill is filed by
    // name matching and nothing anywhere says the register was never asked.
    premisesRegister.warnNotConfigured();
  } else if (!connections.length) {
    console.warn('[register] no Xero organisation is connected here, so the register was not asked');
  } else {
    const addresses = Array.isArray(bill.addresses) ? bill.addresses : [];
    const found = await premisesRegister.lookup({ addresses, supplier: bill.supplier });
    if (found.found) {
      // Only if the account actually has that organisation connected. A
      // register pointing at an org this WazzOCR account cannot reach is a
      // mapping to act on later, not now.
      const conn = connections.find((c) => c.tenantId === found.tenantId);
      if (conn) {
        registerHit = { ...found, conn };
        console.log(`[register] ${found.premisesAddress} → ${conn.tenantName}, contact "${found.contactName}"`);
      } else {
        console.warn(`[register] matched ${found.premisesAddress} → tenant ${found.tenantId}, which is not connected here; falling back to name matching`);
      }
    } else if (found.unavailable) {
      // Not the same as "nobody mapped it". Said loudly, because the bill
      // below is about to be filed by name matching instead, and if that is
      // wrong this line is the only record of why.
      console.error(`[register] could not be asked (${found.reason}); falling back to name matching`);
    } else {
      // A real answer, and the one most likely to be a surprise: either the
      // AI returned no address to look up, or no row matches the ones it
      // did. Both used to pass in silence.
      console.log(`[register] no row matches this bill (${found.reason || 'the register knows none of its addresses'});`
        + ` ${addresses.length} address(es) offered; filing by name matching`);
    }
  }

  // Trust the AI when it returns a billedTo that EXACTLY matches a connected
  // org name — the AI was given the org list in its prompt, so an exact-name
  // hit is authoritative. Falls back to fuzzy matchTenantByName for legacy /
  // edge cases (AI dropped a paren, slightly different casing, etc.).
  let matchedTenant = null;
  if (bill.billedTo && connections.length) {
    const target = String(bill.billedTo).trim().toLowerCase();
    matchedTenant = connections.find(
      (c) => String(c.tenantName || '').trim().toLowerCase() === target
    ) || null;
    if (matchedTenant) {
      console.log(`[match] AI exact-name hit → ${matchedTenant.tenantName}`);
    }
  }
  // For the four utilities, billedTo has already been decided by the rules in
  // the utilities prompt block: the account-number table first, the printed
  // company name only when the table has no row. So name matching runs for
  // them too — tidying up the spelling of that answer is fine. What the
  // printed text may NOT do is move the bill to a different company; that is
  // crossCheckVerbatim's rule, not a gate here.
  if (!matchedTenant) {
    matchedTenant = matchTenantByName(bill.billedTo, connections);
    if (matchedTenant) {
      console.log(`[match] fuzzy fallback hit → ${matchedTenant.tenantName}`);
    }
  }
  const verbatimCheck = crossCheckVerbatim({
    verbatim: bill.billedToVerbatim,
    supplier: bill.supplier,
    matchedTenant,
    connections
  });
  if (verbatimCheck.reason) console.log(`[match] ${verbatimCheck.reason}`);
  if (verbatimCheck.tenant !== matchedTenant) {
    matchedTenant = verbatimCheck.tenant;
    bill.billedTo = matchedTenant.tenantName;
  }
  // The register decided, so the name matching above was only ever a
  // fallback. Applied here rather than earlier so its reasoning still shows
  // in the log when the two disagree — which is worth seeing.
  if (registerHit) {
    if (matchedTenant && matchedTenant.tenantId !== registerHit.tenantId) {
      console.log(`[register] overriding name match ${matchedTenant.tenantName} → ${registerHit.conn.tenantName}`);
    }
    matchedTenant = registerHit.conn;
    bill.billedTo = registerHit.conn.tenantName;
    // findOrCreateContact files the bill under bill.supplier, so naming the
    // register's contact here is what puts it under the right one. The name
    // printed on the bill is kept, because it is what was actually read.
    if (registerHit.contactName && registerHit.contactName !== bill.supplier) {
      bill.supplierAsPrinted = bill.supplier || null;
      bill.supplier = registerHit.contactName;
    }
    bill.premisesAddress = registerHit.premisesAddress || null;
  }

  const candidatesList = connections.map((c) => ({
    tenantId: c.tenantId,
    tenantName: c.tenantName
  }));

  if (matchedTenant && xeroAvailable) {
    let sourceFile = null;
    if (attachment) {
      try {
        sourceFile = {
          buffer: await readUploadedFile(attachment.filename),
          mimetype: attachment.mime,
          originalname: attachment.originalName
        };
      } catch (err) {
        console.error('Could not read attachment for matched bill:', err.message);
      }
    }
    try {
      const result = await createDraftBill({
        bill,
        sourceFile,
        tenantId: matchedTenant.tenantId,
        accountId: xeroAccountCtx.getStore()?.accountId || null
      });
      await saveBillRecord(buildBillRecord({
        bill,
        result,
        tenant: matchedTenant,
        source
      }));
      if (attachment) {
        await deleteUploadedFile(attachment.filename);
      }
      // NOTE: deliberately does NOT touch the picker queue. This bill matched on
      // its own; another bill in the same batch may be waiting on an answer.
      return {
        status: 'created',
        bill,
        matchedTenant: { tenantId: matchedTenant.tenantId, tenantName: matchedTenant.tenantName },
        xero: { ...result, tenantId: matchedTenant.tenantId, tenantName: matchedTenant.tenantName },
        candidates: candidatesList
      };
    } catch (xeroError) {
      // Duplicate invoice — already in Xero, nothing to fix. Don't park as
      // pending; the org was matched correctly and the bill already exists.
      if (xeroError.statusCode === 409 && xeroError.payload?.duplicate) {
        if (attachment) await deleteUploadedFile(attachment.filename);
        return {
          status: 'duplicate',
          bill,
          matchedTenant: { tenantId: matchedTenant.tenantId, tenantName: matchedTenant.tenantName },
          duplicate: true,
          duplicateDetail: xeroError.payload,
          candidates: candidatesList
        };
      }
      // AI matched the org confidently — Xero rejected the bill DATA, not
      // the org choice. Don't ask the user to pick (picking a different org
      // won't help). Park as pending so they can fix it from the dashboard.
      const pending = await appendPendingBill({
        id: crypto.randomUUID(),
        bill,
        billedTo: bill.billedTo,
        attachedFile: attachment,
        reason: `Auto-create failed in ${matchedTenant.tenantName}: ${xeroError.message}`,
        suggestedTenantId: matchedTenant.tenantId,
        candidates: candidatesList,
        source,
        createdAt: isoNow()
      });
      // Note: NOT queueing a question — the org is correct, the data is the problem.
      return {
        status: 'xero-error',
        bill,
        matchedTenant: { tenantId: matchedTenant.tenantId, tenantName: matchedTenant.tenantName },
        xeroError: xeroError.message,
        pending: { id: pending.id, reason: pending.reason, candidates: candidatesList },
        candidates: candidatesList
      };
    }
  }

  if (xeroAvailable) {
    const pending = await appendPendingBill({
      id: crypto.randomUUID(),
      bill,
      billedTo: bill.billedTo,
      attachedFile: attachment,
      reason: 'No matching organisation found for "' + (bill.billedTo || '(empty BILL TO)') + '".',
      suggestedTenantId: null,
      candidates: candidatesList,
      source,
      createdAt: isoNow()
    });
    // Join the per-chat question queue. `ask` comes back non-null only for the
    // bill whose question may be sent right now — the rest wait their turn.
    const ask = await enqueuePicker(chatId, {
      pendingBillId: pending.id,
      candidates: candidatesList,
      supplier: bill.supplier || null,
      invoiceNo: bill.invoiceNo || null,
      billedTo: bill.billedTo || null,
      total: (bill.total != null ? bill.total : null),
      currency: bill.currency || null,
      // Where the bill came from (email sender, subject, file, "bill 3 of 5"),
      // so whoever answers can find the document to check it.
      origin: Array.isArray(origin) && origin.length ? origin
        : (attachment && attachment.originalName ? [`File: ${attachment.originalName}`] : null)
    });
    return {
      status: 'pending',
      bill,
      matchedTenant: null,
      pending: { id: pending.id, reason: pending.reason, candidates: candidatesList },
      candidates: candidatesList,
      pickerAsk: ask || null
    };
  }

  // Xero not connected — return bill only
  return {
    status: 'no-xero',
    bill,
    matchedTenant: null,
    candidates: []
  };
}

// Answer the question at the head of the chat's queue. On success the entry is
// dropped and the NEXT question (if any) comes back as `next`, so the caller can
// ask it in the same breath.
async function resolvePickerForChat(chatId, choice) {
  const head = await peekPicker(chatId);
  if (!head?.pendingBillId) return null;

  const { pendingBillId, candidates } = head;
  let tenantId = null;

  // Numbered choice (1-based)
  const num = Number.parseInt(String(choice).trim(), 10);
  if (!Number.isNaN(num) && num >= 1 && num <= candidates.length) {
    tenantId = candidates[num - 1].tenantId;
  } else {
    // Match by tenantId directly, or fuzzy by name
    const choiceLc = String(choice).trim().toLowerCase();
    const byId = candidates.find((c) => c.tenantId === choice);
    if (byId) {
      tenantId = byId.tenantId;
    } else {
      const byName = candidates.find((c) =>
        String(c.tenantName || '').toLowerCase().includes(choiceLc) && choiceLc.length >= 3
      );
      if (byName) tenantId = byName.tenantId;
    }
  }
  if (!tenantId) return { resolved: false, reason: 'No matching choice' };

  const pending = await getPendingBill(pendingBillId);
  if (!pending) {
    // Already dealt with elsewhere (e.g. from the dashboard) — move the queue on
    // rather than stalling every question behind it.
    const next = await advancePickerQueue(chatId, pendingBillId);
    return { resolved: false, reason: 'Pending bill no longer exists', next };
  }

  const { connections } = await getValidConnections();
  const tenant = connections.find((c) => c.tenantId === tenantId);
  // Keep the question open — the org they picked is gone, but another one on the
  // list may still be right.
  if (!tenant) return { resolved: false, reason: 'That organisation is no longer connected', keepState: true };

  let sourceFile = null;
  if (pending.attachedFile) {
    try {
      sourceFile = {
        buffer: await readUploadedFile(pending.attachedFile.filename),
        mimetype: pending.attachedFile.mime,
        originalname: pending.attachedFile.originalName
      };
    } catch (err) {
      console.error('Pending attachment missing on disk:', err.message);
    }
  }

  let result;
  try {
    result = await createDraftBill({
      bill: pending.bill,
      sourceFile,
      tenantId,
      accountId: xeroAccountCtx.getStore()?.accountId || null
    });
  } catch (xeroErr) {
    // Common case: Xero validation error (e.g. line totals don't match).
    // Keep the picker state alive so the user can retry with a different
    // org / cancel — and tell them WHY it failed.
    console.error(`[picker] createDraftBill failed for tenant ${tenant.tenantName}:`, xeroErr.message);
    return {
      resolved: false,
      reason: `Xero rejected this in ${tenant.tenantName}: ${xeroErr.message}`,
      keepState: true,
      tenant: { tenantId: tenant.tenantId, tenantName: tenant.tenantName }
    };
  }

  await saveBillRecord(buildBillRecord({
    bill: pending.bill,
    result,
    tenant,
    source: pending.source ? `${pending.source}+whatsapp-picker` : 'whatsapp-picker'
  }));
  await removePendingBill(pendingBillId);
  if (pending.attachedFile) await deleteUploadedFile(pending.attachedFile.filename);
  const next = await advancePickerQueue(chatId, pendingBillId);

  return {
    resolved: true,
    tenant: { tenantId: tenant.tenantId, tenantName: tenant.tenantName },
    xero: { ...result, tenantId: tenant.tenantId, tenantName: tenant.tenantName },
    bill: pending.bill,
    next
  };
}

// ── Express routes ──────────────────────────────────────────────────────────

app.use(express.json({ limit: '20mb' }));

// Auth + admin API routers. Mounted first so real API paths (/auth/login,
// /admin/accounts, ...) are handled before the source-path block and static.
// Unmatched /auth/* or /admin/* paths fall through to the block below.
app.use('/auth', require('./auth/router'));
// Admin connects a specific account's Xero on their behalf. Registered here
// (before the static-source blocker below) so it isn't 404'd as an unhandled
// /admin/* path. redirectToAccountXero/buildAccountXeroState are hoisted fn
// declarations, so they're callable from this point.
{
  const mw = require('./auth/middleware');
  app.get('/admin/accounts/:id/xero/connect', mw.attachUser, mw.requireAuth, mw.requireSuperAdmin, (req, res) => {
    redirectToAccountXero(req, res, Number(req.params.id), 'admin');
  });

  app.post('/admin/accounts/:id/xero/sync-org-names', mw.attachUser, mw.requireAuth, mw.requireSuperAdmin, async (req, res) => {
    try {
      const accountId = Number(req.params.id);
      const xc = require('./models/xeroConnections');
      const connections = await xc.listByAccount(accountId);
      const seen = new Set();
      let updated = 0;
      for (const conn of connections) {
        if (!conn.grant_id || seen.has(conn.grant_id)) continue;
        seen.add(conn.grant_id);
        try {
          const grant = await xc.getGrantForTenant(accountId, conn.xero_tenant_id);
          if (!grant) continue;
          const tokens = await refreshTokens({ id: grant.grantId, refreshToken: grant.refreshToken });
          const liveConns = await fetchConnections(tokens.accessToken);
          for (const c of (liveConns || [])) {
            if (!c.tenantId || !c.tenantName) continue;
            await xc.upsertConnection(accountId, grant.grantId, c.tenantId, c.tenantName);
            updated++;
          }
        } catch (e) { console.error('admin sync-org-names grant error:', e.message); }
      }
      res.json({ ok: true, updated });
    } catch (e) {
      res.status(500).json({ error: e.message });
    }
  });
}

app.use('/admin', require('./admin/router'));
app.use('/api/me', require('./user/router'));

app.use((req, res, next) => {
  const blocked = [
    /^\/\.env(?:$|\.)/,
    /^\/env\.js$/,
    /^\/data(?:\/|$)/,
    /^\/OCR-Xero(?:\/|$)/,
    // Server-side source and secrets — never serve these as static files.
    /^\/certs(?:\/|$)/,
    /^\/db(?:\/|$)/,
    /^\/auth(?:\/|$)/,
    /^\/admin(?:\/|$)/,
    /^\/models(?:\/|$)/,
    /^\/lib(?:\/|$)/,
    /^\/user(?:\/|$)/,
    /^\/scripts(?:\/|$)/,
    /^\/node_modules(?:\/|$)/,
    /^\/server\.js$/,
    /^\/webhook\.php$/,
    /^\/master-coa\.json$/
  ];
  if (blocked.some((pattern) => pattern.test(req.path))) {
    return res.status(404).send('Not found');
  }
  next();
});

// ── Legacy /api/* lockdown ──────────────────────────────────────────────────
// These routes predate accounts and had no auth at all: on 2026-12-10 an
// outside IP pulled GET /api/bills (every tenant's bills) and rewrote the
// global AI settings anonymously. Each one is now gated by who legitimately
// calls it:
//   internal  — only same-host callers (webhook.php → 127.0.0.1:3001). nginx
//               always sets X-Real-IP, so a loopback socket WITHOUT it never
//               came through the public site.
//   admin     — signed-in super admin (or internal).
//   signed-in — any signed-in user (or internal).
// Left public on purpose: /api/auth/xero + /api/xero/callback (Xero sign-in,
// state-checked) and /api/ext/process-pdf (checks its own API key).
const _lockdownMw = require('./auth/middleware');
function isInternalCall(req) {
  const ip = req.socket?.remoteAddress || '';
  const loopback = ip === '127.0.0.1' || ip === '::1' || ip === '::ffff:127.0.0.1';
  return loopback && !req.headers['x-real-ip'] && !req.headers['x-forwarded-for'];
}
const LOCKDOWN_RULES = [
  { level: 'internal', test: /^\/api\/whatsapp\// },
  { level: 'admin', test: /^\/api\/(bills|pending-bills)(\/|$)/ },
  { level: 'admin', test: /^\/api\/xero\/(create-bill|connect|tenants)$/ },
  { level: 'admin', test: /^\/api\/ai\/(settings|analyze-bill)$/ },
  { level: 'signed-in', test: /^\/api\/ai\/config$/ },
  { level: 'signed-in', test: /^\/api\/xero\/(status|accounts|tax-rates)$/ },
];
app.use((req, res, next) => {
  const rule = LOCKDOWN_RULES.find((r) => r.test.test(req.path));
  if (!rule || req.method === 'OPTIONS' || isInternalCall(req)) return next();
  if (rule.level === 'internal') return res.status(404).send('Not found');
  _lockdownMw.attachUser(req, res, () => {
    if (!req.user) return res.status(401).json({ error: 'Not authenticated.' });
    if (rule.level === 'admin' && !req.user.is_super_admin) {
      return res.status(403).json({ error: 'Admin access required.' });
    }
    next();
  });
});

// index:false so "/" falls through to the role-based root handler below
// (instead of auto-serving the legacy index.html).
app.use(express.static(path.join(APP_ROOT, 'public'), { index: false }));

// Root routes by auth + role: not signed in → login; admin → admin dashboard;
// customer → their account dashboard. (The legacy ops view stays at /index.html.)
app.get('/', require('./auth/middleware').attachUser, (req, res) => {
  if (!req.user) return res.redirect('/login.html');
  return res.redirect(req.user.is_super_admin ? '/admin.html' : '/account.html');
});

app.get('/xero-setup', (req, res) => {
  res.redirect('/');
});

// ── AI config & settings ────────────────────────────────────────────────────

app.get('/api/ai/config', (req, res) => {
  const providers = Object.fromEntries(
    Object.entries(AI_PROVIDERS).map(([key, provider]) => [
      key,
      {
        label: provider.label,
        defaultModel: provider.defaultModel,
        helpText: provider.helpText,
        models: provider.models,
        hasKey: provider.hasKey()
      }
    ])
  );

  res.json({
    defaultProvider: AI_PROVIDERS[DEFAULT_AI_PROVIDER] ? DEFAULT_AI_PROVIDER : 'gemini',
    providers
  });
});

app.get('/api/ai/settings', async (req, res) => {
  try {
    const settings = await loadAiSettings();
    res.json(settings);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

app.post('/api/ai/settings', async (req, res) => {
  try {
    const { provider, model } = req.body || {};
    if (!provider) return res.status(400).json({ error: 'Missing provider.' });
    const saved = await saveAiSettings({ provider, model });
    res.json({ ok: true, settings: saved });
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
});

app.post('/api/ai/analyze-bill', async (req, res) => {
  try {
    // Fetch connected orgs so the AI can pick billedTo from a known list.
    // Silently skip if Xero isn't connected — falls back to original behaviour.
    let knownOrgs = [];
    try {
      const { connections } = await getValidConnections();
      knownOrgs = connections.map((c) => c.tenantName).filter(Boolean);
    } catch (err) {
      console.error('analyze-bill: could not fetch Xero orgs (ok, fallback):', err.message);
    }
    const bill = await analyzeBillText({ ...(req.body || {}), knownOrgs });
    res.json({ ok: true, bill });
  } catch (error) {
    res.status(error.statusCode || 500).json({ error: error.message });
  }
});

// ── WhatsApp bridge ─────────────────────────────────────────────────────────

app.post('/api/whatsapp/analyze-ocr', async (req, res) => {
  try {
    const {
      text,
      provider,
      model,
      imageBase64,
      imageMime,
      fileName
    } = req.body || {};

    let attachment = null;
    if (imageBase64) {
      try {
        const buffer = Buffer.from(imageBase64, 'base64');
        if (buffer.length > 0) {
          const filename = await saveUploadedBuffer(buffer, imageMime);
          attachment = {
            filename,
            mime: imageMime || 'application/octet-stream',
            originalName: fileName || filename
          };
        }
      } catch (err) {
        console.error('Failed to persist uploaded image:', err.message);
      }
    }

    // Fetch connected orgs FIRST so the AI can pick billedTo from the known list.
    let connections = [];
    let xeroAvailable = false;
    try {
      const conn = await getValidConnections();
      connections = conn.connections;
      xeroAvailable = Boolean(conn.tokens?.accessToken);
    } catch (err) {
      console.error('Could not refresh Xero connections for analyze-ocr:', err.message);
    }
    const knownOrgs = connections.map((c) => c.tenantName).filter(Boolean);

    const bill = await analyzeBillText({ text, provider, model, knownOrgs });

    // Exact-name short-circuit (the AI was given the org list — trust it)
    let matchedTenant = null;
    if (bill.billedTo && connections.length) {
      const target = String(bill.billedTo).trim().toLowerCase();
      matchedTenant = connections.find(
        (c) => String(c.tenantName || '').trim().toLowerCase() === target
      ) || null;
    }
    // See processBillForChat: name matching runs for the four utilities too,
    // and crossCheckVerbatim is what stops the printed text moving the bill to
    // a different company.
    if (!matchedTenant) {
      matchedTenant = matchTenantByName(bill.billedTo, connections);
    }
    const verbatimCheck = crossCheckVerbatim({
      verbatim: bill.billedToVerbatim,
      supplier: bill.supplier,
      matchedTenant,
      connections
    });
    if (verbatimCheck.reason) console.log(`[match] ${verbatimCheck.reason}`);
    if (verbatimCheck.tenant !== matchedTenant) {
      matchedTenant = verbatimCheck.tenant;
      bill.billedTo = matchedTenant.tenantName;
    }
    const candidatesList = connections.map((c) => ({
      tenantId: c.tenantId,
      tenantName: c.tenantName
    }));

    let xero = null;
    let pending = null;

    if (matchedTenant && xeroAvailable) {
      let sourceFile = null;
      if (attachment) {
        try {
          sourceFile = {
            buffer: await readUploadedFile(attachment.filename),
            mimetype: attachment.mime,
            originalname: attachment.originalName
          };
        } catch (err) {
          console.error('Could not read attachment for matched bill:', err.message);
        }
      }
      try {
        const result = await createDraftBill({
          bill,
          sourceFile,
          tenantId: matchedTenant.tenantId,
          accountId: xeroAccountCtx.getStore()?.accountId || null
        });
        xero = {
          ...result,
          tenantId: matchedTenant.tenantId,
          tenantName: matchedTenant.tenantName
        };
        await saveBillRecord(buildBillRecord({
          bill,
          result,
          tenant: matchedTenant,
          source: 'whatsapp'
        }));
        if (attachment) {
          await deleteUploadedFile(attachment.filename);
          attachment = null;
        }
      } catch (xeroError) {
        // Duplicate invoice — already in Xero, nothing to fix. Don't park as pending.
        if (xeroError.statusCode === 409 && xeroError.payload?.duplicate) {
          res.json({
            ok: true,
            bill,
            matchedTenant: { tenantId: matchedTenant.tenantId, tenantName: matchedTenant.tenantName },
            xero: null,
            pending: null,
            duplicate: true,
            duplicateDetail: xeroError.payload,
            candidates: candidatesList
          });
          if (attachment) await deleteUploadedFile(attachment.filename);
          return;
        }
        // All other Xero errors → park as pending so the user can retry from the UI
        pending = await appendPendingBill({
          id: crypto.randomUUID(),
          bill,
          billedTo: bill.billedTo,
          attachedFile: attachment,
          reason: `Auto-create failed in ${matchedTenant.tenantName}: ${xeroError.message}`,
          suggestedTenantId: matchedTenant.tenantId,
          candidates: candidatesList,
          source: 'whatsapp',
          createdAt: isoNow()
        });
      }
    } else if (xeroAvailable) {
      // No match → queue for manual assignment
      pending = await appendPendingBill({
        id: crypto.randomUUID(),
        bill,
        billedTo: bill.billedTo,
        attachedFile: attachment,
        reason: 'No matching organisation found for "' + (bill.billedTo || '(empty BILL TO)') + '".',
        suggestedTenantId: null,
        candidates: candidatesList,
        source: 'whatsapp',
        createdAt: isoNow()
      });
    }

    res.json({
      ok: true,
      bill,
      matchedTenant: matchedTenant
        ? { tenantId: matchedTenant.tenantId, tenantName: matchedTenant.tenantName }
        : null,
      xero,
      pending: pending
        ? {
            id: pending.id,
            reason: pending.reason,
            candidates: pending.candidates
          }
        : null,
      candidates: candidatesList
    });
  } catch (error) {
    res.status(error.statusCode || 500).json({
      error: error.message,
      details: error.payload || null,
      needsReconnect: Boolean(error.statusCode === 401 || String(error.message || '').toLowerCase().includes('reconnect xero'))
    });
  }
});

// ── WhatsApp full-pipeline endpoints (extract → AI → match) ────────────────

// Maps pipeline outcomes to bills rows in the multi-tenant DB. Best-effort:
// any error is swallowed so it can never affect the live WhatsApp flow.
async function logBillOutcomes({ accountId, channelDbId, chatId, source, outcomes }) {
  if (!accountId || !Array.isArray(outcomes)) return;
  let billsModel;
  try { billsModel = require('./models/bills'); } catch { return; }
  for (const o of outcomes) {
    try {
      const b = o.bill || {};
      let status = 'pending', failureReason = null, xeroInvoiceId = null, xeroUrl = null, xeroTenantName = null;
      if (hasCreatedXeroBill(o)) {
        status = 'success';
        xeroInvoiceId = (o.xero && o.xero.invoiceId) || null;
        xeroUrl = (o.xero && (o.xero.xeroUrl || o.xero.url)) || null;
        xeroTenantName = (o.xero && o.xero.tenantName) || (o.matchedTenant && o.matchedTenant.tenantName) || null;
      } else if (o.status === 'created') {
        status = 'failed';
        failureReason = 'OCR reported created, but Xero did not return an invoice ID.';
      } else if (o.status === 'xero-error') {
        status = 'failed';
        failureReason = String(o.xeroError || 'Xero error').slice(0, 500);
      } else if (o.status === 'pending') {
        status = 'pending';
        failureReason = (o.pending && o.pending.reason) ? String(o.pending.reason).slice(0, 500) : null;
      } else if (o.status === 'duplicate') {
        // Already in Xero — a prior successful record exists; don't log a dup row.
        continue;
      } else if (o.status === 'empty') {
        continue;
      }
      await billsModel.record({
        accountId,
        wazzupChannelId: channelDbId || null,
        chatId: chatId || null,
        status,
        failureReason,
        supplier: b.supplier || null,
        invoiceNo: b.invoiceNo || null,
        total: (b.total != null ? b.total : null),
        currency: b.currency || null,
        documentType: b.documentType || null,
        xeroInvoiceId,
        xeroUrl,
        xeroTenantName,
        source: source || 'whatsapp',
        // Keep the full bill data for pending bills so they can be resolved
        // later from the dashboard (pick org → create draft).
        payload: status === 'pending' ? b : null
      });
    } catch (err) {
      console.error('[bills] record failed:', err.message);
    }
  }
}

// Accepts the raw file (base64) from webhook.php OR a multipart upload.
// Runs extract → AI → tenant match. If matched, creates the Xero draft.
// If unmatched, stores pending bill AND sets per-chat picker state.
// Mint a support ticket for a failed WhatsApp interaction and return a generic,
// client-safe reply (so customers never see a raw stack / JSON-parse error).
// Resolves the account from logCtx or, failing that, the inbound channelId.
async function ticketReply({ stage, error, logCtx = null, channelId = null, chatId = null, fileName = null, mime = null, ocrText = null }) {
  const errorNotify = require('./lib/errorNotify');
  if (!logCtx && channelId) {
    try {
      const ch = await require('./models/wazzupChannels').getByChannelId(String(channelId).trim());
      if (ch && ch.account_id) logCtx = { accountId: ch.account_id, channelDbId: ch.id };
    } catch { /* non-fatal */ }
  }
  let accountName = null;
  if (logCtx && logCtx.accountId) {
    try { const a = await require('./models/accounts').getById(logCtx.accountId); accountName = a && a.name; }
    catch { /* non-fatal */ }
  }
  const { code, clientMessage } = await errorNotify.reportError({
    stage,
    error,
    context: {
      accountId: logCtx ? logCtx.accountId : null,
      accountName,
      channelDbId: logCtx ? logCtx.channelDbId : null,
      chatId, fileName, mime, ocrText
    }
  });
  return { ticketCode: code, message: clientMessage };
}

// ── Late delivery, for when webhook.php has stopped listening ───────────────
//
// webhook.php waits a fixed number of seconds for /process-file (CURLOPT_TIMEOUT)
// and then gives up. Giving up kills the socket but NOT this request — extraction
// keeps running and can still create the bill in Xero. Ticket WZ-BGWYAW was
// exactly that: PHP bailed at 180s, we finished 32s later and created the bill
// (INV2026080428083793, MYR 263.95), and the customer was told it had failed —
// which invites a resend and a duplicate bill.
//
// So when the socket is gone we deliver the outcome over WhatsApp ourselves.
// This is deliberately NOT solved with a timeout on the Gemini calls: the run
// that produced WZ-BGWYAW *succeeded*, and any cap tight enough to fit inside
// PHP's wait would have turned a correct bill into a failed one.

// The channel's own (decrypted) Wazzup key, falling back to the env key.
async function resolveChannelApiKey(channelId) {
  try {
    const ch = await require('./models/wazzupChannels').getByChannelId(channelId);
    if (ch && ch.api_key) return ch.api_key;
  } catch (err) { console.error('[wa-send] channel lookup failed:', err.message); }
  return process.env.WAZZUP_API_KEY || '';
}

async function sendChatText({ channelId, chatId, text, chatType = 'whatsapp' }) {
  if (!channelId || !chatId || !text) return false;
  const apiKey = await resolveChannelApiKey(channelId);
  return require('./lib/wazzup').sendMessage({ channelId, apiKey, chatId, text, chatType });
}

// Mirrors format_money_value() in webhook.php: 1234.5 → "1,234.50".
function formatMoney(value) {
  const n = Number(value) || 0;
  return n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

// Compact equivalent of format_bridge_outcome() in webhook.php. Only used on the
// late path, so it opens by explaining why this arrives after the "taking longer
// than usual" notice rather than repeating the full analysis block.
function formatLateOutcome(payload, typeLabel = 'file') {
  const bill = payload.bill || {};
  const xero = payload.xero || null;
  const matched = payload.matchedTenant || null;
  // Lead icon tracks actual Xero creation; a status label without an invoice ID
  // must not read as success at a glance.
  const good = hasCreatedXeroBill(payload);
  const lines = [`${good ? '✅' : '📄'} *Finished reading your ${typeLabel}* (it took longer than usual)`, ''];

  lines.push(`Supplier: ${bill.supplier || 'Unknown'}`);
  lines.push(`Invoice No: ${bill.invoiceNo || '-'}`);
  lines.push(`Date: ${bill.date || '-'}`);
  lines.push(`Currency: ${bill.currency || 'MYR'}`);
  lines.push(`*Total: ${formatMoney(bill.total)}*`);

  if (payload.status === 'created' && xero && xero.invoiceId) {
    lines.push('', '✅ *Xero draft bill created*');
    lines.push(`Organisation: ${xero.tenantName || (matched && matched.tenantName) || 'Xero'}`);
    lines.push(`Invoice: ${xero.invoiceNumber || xero.invoiceId}`);
    lines.push(`Status: ${xero.status || 'DRAFT'}`);
    lines.push(`View: https://go.xero.com/AccountsPayable/View.aspx?InvoiceID=${xero.invoiceId}`);
    lines.push('', '_No need to send this one again._');
  } else if (payload.duplicate) {
    lines.push('', '⚠️ *Already exists in Xero*');
    lines.push(`${bill.invoiceNo || 'This invoice'} was reported as already existing in Xero, so no new bill was created.`);
  } else if (payload.status === 'pending' && payload.pending) {
    lines.push('', '⚠️ *Action needed: pick the organisation*');
    lines.push(payload.pending.reason || 'Could not match this bill to any connected Xero organisation.');
  } else if (payload.status === 'xero-error') {
    lines.push('', '❌ *Xero rejected this bill*');
    lines.push(`Matched org: ${(matched && matched.tenantName) || 'the matched organisation'}`);
    if (payload.xeroError) lines.push(`Reason: ${payload.xeroError}`);
    lines.push('', '_The bill is in *Pending* — fix it from the dashboard._');
  } else if (payload.status === 'no-xero') {
    lines.push('', '⚠️ Xero is not connected yet. Open the dashboard to connect.');
  } else if (payload.status === 'empty') {
    return `📄 I couldn't find any text in this ${typeLabel}.`;
  }

  return lines.join('\n');
}

// Mirrors send_org_picker() in webhook.php. The picker state already lives in the
// bridge, so a picker sent from here resolves through the normal reply path.
// The question for one queued bill. Naming the supplier and invoice is what
// makes "reply 2" unambiguous once a batch has more than one question open.
function formatPickerQuestion(item) {
  if (!item || !Array.isArray(item.candidates) || !item.candidates.length) return '';
  const lines = ['👉 *Which Xero organisation should this go to?*'];
  if (Array.isArray(item.origin)) item.origin.forEach((l) => lines.push(`_${l}_`));
  const desc = [item.supplier, item.invoiceNo].filter(Boolean).join(' · ');
  if (desc) lines.push(`*${desc}*`);
  if (item.total != null && !Number.isNaN(Number(item.total))) {
    lines.push(`${item.currency || ''} ${formatMoney(item.total)}`.trim());
  }
  if (item.billedTo) lines.push(`Bill says: _${item.billedTo}_`);
  lines.push('');
  item.candidates.forEach((c, i) => lines.push(`${i + 1}. ${c.tenantName || '(unnamed)'}`));
  lines.push('', '_Reply with the number (e.g. *1*), or type *cancel* to skip this one._');
  const waiting = Number(item.remaining || 0) - 1;
  if (waiting > 0) {
    lines.push(waiting === 1
      ? '_After this, 1 more bill still needs an organisation._'
      : `_After this, ${waiting} more bills still need an organisation._`);
  }
  return lines.join('\n');
}

app.post('/api/whatsapp/process-file', upload.single('file'), async (req, res) => {
  // webhook.php stopped waiting — see "Late delivery" above. Anything we would
  // have written to the socket goes to WhatsApp instead. Declared out here so the
  // outer catch can reach it too.
  let clientGone = false;
  res.on('close', () => { if (!res.writableEnded) clientGone = true; });
  const startedAt = Date.now();
  // Copy the file for the Google Drive archive (lib/driveArchive.js). Reads the
  // result from this handler's reply; changes nothing below.
  require('./lib/driveArchive').captureWhatsapp(req, res);

  try {
    const body = req.body || {};
    const chatId = (body.chatId || '').toString().trim();
    const channelId = (body.channelId || '').toString().trim();
    const fileName = body.fileName || body.filename || (req.file?.originalname) || '';
    const rawMime = body.mime || body.imageMime || req.file?.mimetype || '';
    const typeLabel = (/pdf/i.test(rawMime) || /\.pdf$/i.test(fileName)) ? 'PDF' : 'image';

    // Answers the caller, or the chat directly if the caller has gone. Returns
    // nothing useful — callers should `return respond(...)` and stop.
    const respond = async (payload, lateText) => {
      if (!clientGone) return res.json(payload);
      const secs = Math.round((Date.now() - startedAt) / 1000);
      console.error(`[late] process-file finished after ${secs}s but webhook.php had gone; delivering to chat ${chatId} over WhatsApp.`);
      const ok = await sendChatText({ channelId, chatId, text: lateText || formatLateOutcome(payload, typeLabel) });
      // Logged because a false here is the one way the customer still ends up
      // never hearing the outcome — the exact failure this path exists to prevent.
      console.error(`[late] delivered=${ok} status=${(payload && payload.status) || 'error'} chat=${chatId}`);
      // The question for whichever queued bill is next in line (may belong to a
      // different bill in this batch than the primary outcome).
      if (payload && payload.pickerPrompt) {
        await sendChatText({ channelId, chatId, text: payload.pickerPrompt });
      }
    };

    // Multi-tenant (best-effort, non-breaking): if this Wazzup channel is
    // registered to an account in the DB, we'll log bill outcomes against it.
    // If not registered, everything below behaves exactly as before.
    // Resolve which account to process for, following the SENDER phone when the
    // channel is restricted (and routing trial senders to their trial account).
    // Unregistered channels resolve to no account (legacy global path).
    let logCtx = null;
    try {
      const { resolveInbound } = require('./lib/inboundRouting');
      const r = await resolveInbound({ channelId, phone: chatId });
      if (!r.allowed) {
        // Restricted channel + unmapped sender. webhook.php should already have
        // dropped this; enforce here too. Nothing persisted yet, just ignore.
        return res.json({ ok: true, status: 'ignored' });
      }
      if (r.accountId) logCtx = { accountId: r.accountId, channelDbId: r.channelDbId };
    } catch (err) { console.error('[bills] channel resolve failed:', err.message); }
    // Runs a function inside this account's Xero context (DB-backed tokens/orgs).
    // With no registered channel, runs as-is on the legacy global Xero path.
    const runWithCtx = (fn) => logCtx ? xeroAccountCtx.run({ accountId: logCtx.accountId }, fn) : fn();

    let buffer = null;
    let mime = body.mime || body.imageMime || req.file?.mimetype || 'application/octet-stream';

    if (req.file?.buffer) {
      buffer = req.file.buffer;
    } else if (body.fileBase64 || body.imageBase64) {
      buffer = Buffer.from(body.fileBase64 || body.imageBase64, 'base64');
    }

    if (!buffer || !buffer.length) {
      return res.status(400).json({ error: 'No file provided (expect multipart "file" or JSON fileBase64).' });
    }

    // Persist attachment so it can be reused by picker resolution / Xero attach
    const filename = await saveUploadedBuffer(buffer, mime);
    let attachment = {
      filename,
      mime,
      originalName: fileName || filename
    };

    // Fetch connected orgs so the AI can pick billedTo from the known list.
    // This is what makes "Nova Spa & Wellness" → "Ayu Borneo Nova SB fka Nova Spa..."
    // work, plus all the "(SP)", "(VC3)" etc. branch matching.
    let knownOrgs = [];
    try {
      const { connections } = await runWithCtx(() => getValidConnections());
      knownOrgs = (connections || []).map((c) => c.tenantName).filter(Boolean);
    } catch (err) {
      console.error('process-file: could not fetch Xero orgs (ok, fallback):', err.message);
    }

    // Smart analysis:
    //   • Digital PDFs (AWS, Xero, QuickBooks, etc.) → embedded text → AI (exact)
    //   • Scanned PDFs and photos/images → Gemini vision directly (no OCR)
    let ocrText = '';
    let extractionMethod = 'unknown';
    let bills;
    try {
      // Run extraction inside the account's context so resolveAiPrompts() can
      // pick up this account's AI prompt add-on (and the general base prompt).
      const extractFrom = Date.now();
      const out = await runWithCtx(() => analyzeFileToBills({ buffer, mime, knownOrgs }));
      bills = out.bills;
      ocrText = out.ocrText;
      extractionMethod = out.method;
      // Timed because a slow extraction is what makes webhook.php give up
      // (WZ-BGWYAW). Keep this — it is the only place the split between
      // extraction and Xero posting is visible after the fact.
      console.error(`[timing] extraction ${Math.round((Date.now() - extractFrom) / 1000)}s via ${extractionMethod} — ${typeLabel} ${fileName || '(unnamed)'}, ${bills ? bills.length : 0} bill(s)`);
    } catch (analysisErr) {
      console.error('File analysis failed:', analysisErr.message);
      await deleteUploadedFile(filename);
      const t = await ticketReply({ stage: 'extraction', error: analysisErr, logCtx, chatId, fileName, mime, ocrText });
      if (clientGone) return respond(null, t.message);
      return res.status(200).json({ error: t.message, ticketCode: t.ticketCode });
    }

    if (!bills || !bills.length) {
      await deleteUploadedFile(filename);
      return respond({ ok: true, status: 'empty', ocrText, extractionMethod });
    }

    const outcomes = [];
    if (bills.length <= 1) {
      outcomes.push(await runWithCtx(() => processBillForChat({
        bill: bills[0],
        attachment,
        chatId,
        source: 'whatsapp'
      })));
      attachment = null;
    } else {
      await deleteUploadedFile(filename);
      attachment = null;
      for (const bill of bills) {
        const clonedFilename = await saveUploadedBuffer(buffer, mime);
        const clonedAttachment = {
          filename: clonedFilename,
          mime,
          originalName: fileName || clonedFilename
        };
        try {
          outcomes.push(await runWithCtx(() => processBillForChat({
            bill,
            attachment: clonedAttachment,
            chatId,
            source: 'whatsapp+multi-bill'
          })));
        } catch (err) {
          await deleteUploadedFile(clonedFilename);
          throw err;
        }
      }
    }

    // Best-effort bill logging to the multi-tenant DB. Never blocks the response.
    if (logCtx) {
      try { await logBillOutcomes({ ...logCtx, chatId, source: 'whatsapp', outcomes }); }
      catch (err) { console.error('[bills] logging failed:', err.message); }
    }

    console.error(`[timing] process-file total ${Math.round((Date.now() - startedAt) / 1000)}s — ${typeLabel} ${fileName || '(unnamed)'}, ${outcomes.length} outcome(s)`);

    const primary = outcomes[0] || { status: 'empty', bill: bills[0] || normalizeBillPayload({}) };
    // At most one question is asked per request: whichever bill in this batch was
    // cleared to ask (the queue head). Any others wait until this one is answered.
    let askItem = outcomes.map((o) => o && o.pickerAsk).find(Boolean) || null;
    if (askItem) {
      // Re-read the head: bills later in this same batch joined the queue after
      // the ask was decided, so `remaining` would otherwise undercount them.
      const head = await peekPicker(chatId);
      if (head && head.pendingBillId === askItem.pendingBillId) askItem = head;
    }
    return respond({
      ok: true,
      ocrText,
      extractionMethod,
      multiBillCount: bills.length,
      bills,
      outcomes,
      ...primary,
      pickerPrompt: askItem ? formatPickerQuestion(askItem) : null
    });
  } catch (error) {
    const b = req.body || {};
    const lateChatId = (b.chatId || '').toString().trim();
    const lateChannelId = (b.channelId || '').toString().trim();
    const needsReconnect = Boolean(error.statusCode === 401 || String(error.message || '').toLowerCase().includes('reconnect xero'));
    // Reconnect is an actionable business state (the account owner reconnects Xero),
    // not a bug — keep its specific message, no ticket.
    if (needsReconnect) {
      if (clientGone) return void sendChatText({ channelId: lateChannelId, chatId: lateChatId, text: error.message });
      return res.status(error.statusCode || 500).json({ error: error.message, needsReconnect: true });
    }
    const t = await ticketReply({
      stage: 'process-file', error,
      channelId: lateChannelId,
      chatId: lateChatId,
      fileName: b.fileName || b.filename || ''
    });
    if (clientGone) {
      const secs = Math.round((Date.now() - startedAt) / 1000);
      console.error(`[late] process-file failed after ${secs}s with webhook.php already gone; delivering ticket ${t.ticketCode} to chat ${lateChatId}.`);
      return void sendChatText({ channelId: lateChannelId, chatId: lateChatId, text: t.message });
    }
    res.status(200).json({ error: t.message, ticketCode: t.ticketCode });
  }
});

// Accepts a free-text WhatsApp message. Routing priority:
//   1) Picker state for this chat — resolve to a tenant choice if reply matches
//   2) Built-in commands (orgs / pending / help)
//   3) General AI chat
app.post('/api/whatsapp/chat', async (req, res) => {
  let chatAccountId = null;
  try {
    const { chatId, text, channelId } = req.body || {};
    const message = String(text || '').trim();
    if (!chatId || !message) {
      return res.status(400).json({ error: 'Missing chatId or text.' });
    }

    // Resolve the Wazzup channel → account so picker resolution, connection
    // checks and draft creation run against THIS account's Xero (same context
    // as /process-file). Without it the chat/reply path can't see the account's
    // orgs and a valid pick fails with "Tenant not connected anymore".
    if (channelId) {
      try {
        const { resolveInbound } = require('./lib/inboundRouting');
        const r = await resolveInbound({ channelId: String(channelId).trim(), phone: chatId });
        if (!r.allowed) return res.json({ ok: true, kind: 'ignored' });
        if (r.accountId) chatAccountId = r.accountId;
      } catch (err) { console.error('[chat] channel resolve failed:', err.message); }
    }
    const runChat = async () => {
    // 1) Picker resolution — answers the question at the head of this chat's
    //    queue, then immediately asks the next one in the same reply.
    const openQuestion = await peekPicker(chatId);
    if (openQuestion?.pendingBillId) {
      // Tack the next pending question onto a reply, so a batch keeps moving
      // without the user having to prompt it.
      // A divider and a heading keep the answer to the LAST bill apart from
      // the question about the NEXT one — run together they read as one bill.
      const withNext = (text, next) => {
        const q = next ? formatPickerQuestion(next) : '';
        return q ? `${text}\n\n━━━━━━━━━━━━\n*Next bill*\n\n${q}` : text;
      };
      const lower = message.toLowerCase();
      if (['cancel all', 'cancelall', 'skip all', 'stop all'].includes(lower)) {
        const waiting = Number(openQuestion.remaining || 1);
        await clearPickerQueue(chatId);
        return res.json({
          ok: true,
          kind: 'picker-cancelled',
          reply: `👍 Skipped all ${waiting} bill${waiting === 1 ? '' : 's'}. They stay in *Pending* — open the dashboard to assign them later.`
        });
      }
      if (['cancel', 'batal', 'skip', 'stop'].includes(lower)) {
        const next = await advancePickerQueue(chatId, openQuestion.pendingBillId);
        return res.json({
          ok: true,
          kind: 'picker-cancelled',
          reply: withNext('👍 Skipped. That bill stays in *Pending* — open the dashboard to assign it later.', next)
        });
      }
      const result = await resolvePickerForChat(chatId, message);
      if (result?.resolved) {
        const lines = [
          '✅ *Xero draft bill created*',
          `Organisation: ${result.tenant.tenantName}`,
          `Supplier: ${result.xero.contactName || result.bill.supplier || '-'}`,
          `Invoice: ${result.xero.invoiceNumber || result.xero.invoiceId}`
        ];
        if (result.xero.total != null) {
          lines.push(`Total: ${result.bill.currency || ''} ${Number(result.xero.total).toFixed(2)}`.trim());
        }
        lines.push(`View: https://go.xero.com/AccountsPayable/View.aspx?InvoiceID=${result.xero.invoiceId}`);
        return res.json({
          ok: true,
          kind: 'picker-resolved',
          reply: withNext(lines.join('\n'), result.next),
          xero: result.xero
        });
      }
      // Picker resolver returned an error.
      if (result && !result.resolved) {
        // Xero-side error (e.g. line totals don't match) — keep the question open
        // so the user can try another org or cancel. Surface the actual reason.
        if (result.keepState) {
          return res.json({
            ok: true,
            kind: 'picker-error',
            reply:
              `⚠️ ${result.reason}\n\n` +
              `Reply with a *different number*, or type *cancel* to skip and assign it from the dashboard.`
          });
        }
        // Hard error (pending bill gone, tenant disconnected, etc.) — the entry is
        // already off the queue; move straight on to the next question.
        if (result.reason !== 'No matching choice') {
          return res.json({
            ok: true,
            kind: 'picker-error',
            reply: withNext(`⚠️ ${result.reason}. That one has been skipped.`, result.next)
          });
        }
      }
      // Reply did not look like a choice — keep the question open and fall through to chat
    }

    // 2) Commands
    const lower = message.toLowerCase();
    if (['orgs', 'organisations', 'organizations', 'tenants'].includes(lower)) {
      const { connections } = await getValidConnections();
      if (!connections.length) {
        return res.json({ ok: true, kind: 'command', reply: '⚠️ No Xero organisations connected yet. Open the dashboard to connect.' });
      }
      const list = connections.map((c, i) => `${i + 1}. ${c.tenantName}`).join('\n');
      return res.json({ ok: true, kind: 'command', reply: `🏢 *Connected Xero organisations:*\n${list}` });
    }
    if (['pending', 'unmatched', 'queue'].includes(lower)) {
      const list = await loadPendingBills();
      if (!list.length) {
        return res.json({ ok: true, kind: 'command', reply: '✅ No pending bills. All clean.' });
      }
      const lines = list.slice(0, 8).map((p, i) =>
        `${i + 1}. ${p.bill?.supplier || 'Unknown'} → ${p.billedTo || '(no billed to)'} (${(p.bill?.currency || '')} ${Number(p.bill?.total || 0).toFixed(2)})`
      );
      return res.json({ ok: true, kind: 'command', reply: `📋 *Pending bills (${list.length}):*\n${lines.join('\n')}` });
    }
    if (['help', 'commands', '?'].includes(lower)) {
      return res.json({
        ok: true,
        kind: 'command',
        reply: '🤖 *WazzOCR commands*\n• Send an image/PDF — I extract & post to Xero\n• `orgs` — list connected Xero organisations\n• `pending` — list bills awaiting assignment\n• `help` — this message\n\nOr just chat naturally — ask me anything!'
      });
    }

    // 3) General AI chat (provider per loadAiSettings — Gemini by default).
    // A casual chat message failing (e.g. transient Gemini 503) is NOT a real
    // pipeline error — the user just sent text, not a document. Degrade to a
    // friendly fallback instead of minting an error ticket. Tickets are
    // reserved for document parsing / Xero failures (handled by the outer catch).
    let reply;
    try {
      reply = await callAiChat(message);
    } catch (chatErr) {
      console.error('[runChat] AI chat unavailable, sending friendly fallback:', chatErr.message);
      reply = '👋 Hi! How can I help you?\n\nSend me an image or PDF of an invoice, receipt or document and I\'ll extract it for you — or just ask me a question.';
    }
    return res.json({ ok: true, kind: 'chat', reply });
    };
    return await (chatAccountId
      ? xeroAccountCtx.run({ accountId: chatAccountId }, runChat)
      : runChat());
  } catch (error) {
    const b = req.body || {};
    const t = await ticketReply({
      stage: 'chat', error,
      logCtx: chatAccountId ? { accountId: chatAccountId, channelDbId: null } : null,
      channelId: (b.channelId || '').toString().trim(),
      chatId: (b.chatId || '').toString().trim()
    });
    // Return as `reply` so webhook.php sends the friendly message (with ticket code)
    // instead of its generic no-code fallback.
    res.status(200).json({ ok: false, kind: 'error', reply: t.message, ticketCode: t.ticketCode });
  }
});

// Authorisation gate for inbound messages. webhook.php calls this at the very
// top of processing: if a channel has phone-restriction on and the sender isn't
// in its allow-list, we return allowed:false and the webhook silently drops the
// message. Unregistered channels stay allowed (legacy global path).
app.post('/api/whatsapp/authorize', async (req, res) => {
  const b = req.body || {};
  try {
    const { resolveInbound } = require('./lib/inboundRouting');
    const result = await resolveInbound({
      channelId: (b.channelId || '').toString().trim(),
      phone: (b.chatId || b.phone || '').toString().trim()
    });
    res.json({ allowed: result.allowed });
  } catch (err) {
    // On any internal error, fail OPEN — never block a legitimate sender because
    // the lookup hiccuped. (A restricted channel still can't leak data: the
    // pipeline re-resolves the account context below.)
    console.error('[authorize] failed (failing open):', err.message);
    res.json({ allowed: true });
  }
});

// Mint a support ticket for a failure that happened in webhook.php itself
// (download failed, file too large, etc.) so those also get a code + admin alert
// and a consistent generic message. Returns { ticketCode, clientMessage }.
app.post('/api/whatsapp/ticket', async (req, res) => {
  const b = req.body || {};
  try {
    const t = await ticketReply({
      stage: (b.stage || 'webhook').toString().slice(0, 32),
      error: new Error((b.error || 'Unknown error').toString()),
      channelId: (b.channelId || '').toString().trim(),
      chatId: (b.chatId || '').toString().trim(),
      fileName: (b.fileName || '').toString() || null
    });
    res.json({ ok: true, ticketCode: t.ticketCode, clientMessage: t.message });
  } catch (err) {
    // Never let the ticketing endpoint itself fail the caller — return a code-less
    // generic message so webhook.php can still reply to the client.
    console.error('[ticket] mint failed:', err.message);
    const { clientMessage } = require('./lib/errorNotify');
    res.status(200).json({ ok: false, ticketCode: null, clientMessage: clientMessage(null) });
  }
});

// Outbound bridge: send a WhatsApp reply on a SPECIFIC channel, using that
// channel's own API key from the DB (falls back to the env key). This lets
// webhook.php reply on the channel a message actually arrived on, instead of
// one hardcoded env channel — fixing replies landing on the wrong channel.
app.post('/api/whatsapp/send', async (req, res) => {
  const b = req.body || {};
  const channelId = (b.channelId || '').toString().trim();
  const chatId = (b.chatId || '').toString().trim();
  const text = (b.text || '').toString();
  const chatType = (b.chatType || 'whatsapp').toString();
  if (!channelId || !chatId || !text) {
    return res.status(400).json({ error: 'channelId, chatId and text are required.' });
  }
  const apiKey = await resolveChannelApiKey(channelId);
  const ok = await require('./lib/wazzup').sendMessage({ channelId, apiKey, chatId, text, chatType });
  if (!ok) return res.status(502).json({ error: 'Wazzup send failed.' });
  res.json({ ok: true });
});

// Direct picker resolution endpoint (alternative to the chat-routing path).
// Useful if webhook.php parses a button reply explicitly.
app.post('/api/whatsapp/picker/resolve', async (req, res) => {
  try {
    const { chatId, choice } = req.body || {};
    if (!chatId || choice == null) {
      return res.status(400).json({ error: 'Missing chatId or choice.' });
    }
    const result = await resolvePickerForChat(chatId, choice);
    if (!result) return res.status(404).json({ error: 'No picker awaiting for this chat.' });
    res.json({ ok: true, ...result });
  } catch (error) {
    res.status(error.statusCode || 500).json({ error: error.message });
  }
});

// ── Xero connection routes ──────────────────────────────────────────────────

app.get('/api/xero/status', async (req, res) => {
  try {
    const { grants, connections } = await getValidConnections();
    const latestGrant = (grants || [])
      .slice()
      .sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')))[0] || null;

    if (!latestGrant?.accessToken || !connections.length) {
      return res.json({
        connected: false,
        connectUrl: '/api/xero/connect',
        redirectUri: getOAuthRedirectUri(req),
        defaultAccountCode: XERO_DEFAULT_ACCOUNT_CODE,
        defaultTaxType: XERO_DEFAULT_TAX_TYPE,
        defaultCurrency: XERO_DEFAULT_CURRENCY
      });
    }

    res.json({
      connected: true,
      tenants: connections.map((c) => ({
        tenantId: c.tenantId,
        tenantName: c.tenantName,
        tenantType: c.tenantType,
        connectedBy: c.connectedBy,
        createdDateUtc: c.createdDateUtc,
        updatedDateUtc: c.updatedDateUtc
      })),
      grantCount: grants.length,
      expiresAt: latestGrant.expiresAt,
      scope: latestGrant.scope,
      connectUrl: '/api/xero/connect',
      redirectUri: getOAuthRedirectUri(req),
      defaultAccountCode: XERO_DEFAULT_ACCOUNT_CODE,
      defaultTaxType: XERO_DEFAULT_TAX_TYPE,
      defaultCurrency: XERO_DEFAULT_CURRENCY
    });
  } catch (error) {
    res.status(error.statusCode || 500).json({
      error: error.message,
      needsReconnect: Boolean(error.statusCode === 401 || String(error.message || '').toLowerCase().includes('reconnect xero'))
    });
  }
});

app.get('/api/xero/tenants', async (req, res) => {
  try {
    const { connections } = await getValidConnections();
    res.json({
      tenants: connections.map((c) => ({
        tenantId: c.tenantId,
        tenantName: c.tenantName,
        tenantType: c.tenantType,
        connectedBy: c.connectedBy
      }))
    });
  } catch (error) {
    res.status(error.statusCode || 500).json({ error: error.message });
  }
});

app.get('/api/xero/connect', async (req, res) => {
  try {
    ensureConfig();
    const redirectUri = getOAuthRedirectUri(req);
    const state = crypto.randomBytes(24).toString('hex');
    await writeJson(STATE_FILE, { state, redirectUri, createdAt: isoNow() });
    const authUrl = new URL(`${XERO_IDENTITY_BASE}/authorize`);
    authUrl.searchParams.set('response_type', 'code');
    authUrl.searchParams.set('client_id', XERO_CLIENT_ID);
    authUrl.searchParams.set('redirect_uri', redirectUri);
    authUrl.searchParams.set('scope', XERO_SCOPES);
    authUrl.searchParams.set('state', state);
    res.redirect(authUrl.toString());
  } catch (error) {
    res.status(500).send(error.message);
  }
});

// ── Xero sign-up / sign-in (OpenID Connect, no existing session required) ──
// State format: "xeroauth.<24-hex>.<32-hex-hmac>" — 3 dot-separated parts.
function buildXeroAuthState() {
  const data = `xeroauth.${crypto.randomBytes(12).toString('hex')}`;
  const hmac = crypto.createHmac('sha256', process.env.APP_ENCRYPTION_KEY || XERO_CLIENT_SECRET).update(data).digest('hex').slice(0, 32);
  return `${data}.${hmac}`;
}
function parseXeroAuthState(state) {
  if (!state || !String(state).startsWith('xeroauth.')) return false;
  const parts = String(state).split('.');
  if (parts.length !== 3) return false;
  const data = parts.slice(0, 2).join('.');
  const expected = crypto.createHmac('sha256', process.env.APP_ENCRYPTION_KEY || XERO_CLIENT_SECRET).update(data).digest('hex').slice(0, 32);
  return parts[2] === expected;
}
function decodeXeroIdToken(idToken) {
  if (!idToken) return null;
  try { return JSON.parse(Buffer.from(String(idToken).split('.')[1], 'base64url').toString('utf8')); }
  catch { return null; }
}

app.get('/api/auth/xero', (req, res) => {
  try {
    ensureConfig();
    const authUrl = new URL(`${XERO_IDENTITY_BASE}/authorize`);
    authUrl.searchParams.set('response_type', 'code');
    authUrl.searchParams.set('client_id', XERO_CLIENT_ID);
    authUrl.searchParams.set('redirect_uri', getOAuthRedirectUri(req));
    authUrl.searchParams.set('scope', XERO_SCOPES);
    authUrl.searchParams.set('state', buildXeroAuthState());
    res.redirect(authUrl.toString());
  } catch (err) { res.status(500).send(err.message); }
});

// ── Per-account Xero connect (stateless signed state, stores tokens in DB) ──
const _xeroAuthMw = require('./auth/middleware');
// State carries the account id plus the origin of the connect ('admin' when an
// admin connects on an account's behalf, 'me' for a customer connecting their
// own). origin is folded into the random segment so the state stays a valid
// 4-part token — older 'acct.<id>.<hex>.<hmac>' links still parse as 'me'.
function buildAccountXeroState(accountId, origin = 'me') {
  const data = `acct.${accountId}.${origin}-${crypto.randomBytes(8).toString('hex')}`;
  const hmac = crypto.createHmac('sha256', process.env.APP_ENCRYPTION_KEY || XERO_CLIENT_SECRET).update(data).digest('hex').slice(0, 32);
  return `${data}.${hmac}`;
}
function parseAccountXeroState(state) {
  if (!state || !String(state).startsWith('acct.')) return null;
  const parts = String(state).split('.');
  if (parts.length !== 4) return null;
  const data = parts.slice(0, 3).join('.');
  const expected = crypto.createHmac('sha256', process.env.APP_ENCRYPTION_KEY || XERO_CLIENT_SECRET).update(data).digest('hex').slice(0, 32);
  if (parts[3] !== expected) return null;
  const origin = parts[2].includes('-') ? parts[2].split('-')[0] : 'me';
  return { accountId: Number(parts[1]), origin };
}
function redirectToAccountXero(req, res, accountId, origin = 'me') {
  try {
    ensureConfig();
    const authUrl = new URL(`${XERO_IDENTITY_BASE}/authorize`);
    authUrl.searchParams.set('response_type', 'code');
    authUrl.searchParams.set('client_id', XERO_CLIENT_ID);
    authUrl.searchParams.set('redirect_uri', getOAuthRedirectUri(req));
    authUrl.searchParams.set('scope', XERO_SCOPES);
    authUrl.searchParams.set('state', buildAccountXeroState(accountId, origin));
    res.redirect(authUrl.toString());
  } catch (error) { res.status(500).send(error.message); }
}
// Customer connects their own account's Xero.
app.get('/api/me/xero/connect', _xeroAuthMw.attachUser, _xeroAuthMw.requireAuth, (req, res) => {
  if (!req.user.account_id) return res.status(400).send('Your login has no account.');
  redirectToAccountXero(req, res, req.user.account_id, 'me');
});

app.post('/api/me/xero/sync-org-names', _xeroAuthMw.attachUser, _xeroAuthMw.requireAuth, async (req, res) => {
  try {
    const xc = require('./models/xeroConnections');
    const connections = await xc.listByAccount(req.user.account_id);
    const seen = new Set();
    let updated = 0;
    for (const conn of connections) {
      if (!conn.grant_id || seen.has(conn.grant_id)) continue;
      seen.add(conn.grant_id);
      try {
        const grant = await xc.getGrantForTenant(req.user.account_id, conn.xero_tenant_id);
        if (!grant) continue;
        const tokens = await refreshTokens({ id: grant.grantId, refreshToken: grant.refreshToken });
        const liveConns = await fetchConnections(tokens.accessToken);
        for (const c of (liveConns || [])) {
          if (!c.tenantId || !c.tenantName) continue;
          await xc.upsertConnection(req.user.account_id, grant.grantId, c.tenantId, c.tenantName);
          updated++;
        }
      } catch (e) { console.error('sync-org-names grant error:', e.message); }
    }
    res.json({ ok: true, updated });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});
// NOTE: the admin "/admin/accounts/:id/xero/connect" route is registered EARLIER
// (just before the static-source blocker), because that blocker 404s any
// unhandled /admin/* path. See the registration above app.use('/admin', ...).

// Resolve a pending/unmatched bill: pick a Xero org → create the draft under
// this account's Xero. The full bill data was stored in `payload` when pending.
// The PDF/image behind a pending bills row, so a bill resolved from the
// dashboard reaches Xero with its document attached (WZ: Ayu Borneo, 2026-12-23
// — "I chose the organisation, but the PDF didn't go into Xero"). The row keeps
// only the bill JSON; the file lives with its pending-bills entry. Email rows
// link to that entry exactly; otherwise match on supplier + invoice no + total.
async function sourceFileForPendingRow(row) {
  try {
    const list = await loadPendingBills();
    const link = await require('./db').getOne(
      'SELECT pending_uuid FROM email_attachments WHERE bill_id = ? AND pending_uuid IS NOT NULL LIMIT 1', [row.id]);
    const key = (b) => [b.supplier || '', b.invoiceNo || '', b.total != null ? Number(b.total) : ''].join('|');
    const p = (link && list.find((x) => x.id === link.pending_uuid && x.attachedFile))
      || list.find((x) => x.attachedFile && key(x.bill || {}) === key(row.payload || {}));
    if (!p) return null;
    return { buffer: await readUploadedFile(p.attachedFile.filename), mimetype: p.attachedFile.mime, originalname: p.attachedFile.originalName };
  } catch (err) {
    console.error('[resolve] could not load the bill document:', err.message);
    return null;
  }
}

app.post('/api/me/bills/:id/resolve',_xeroAuthMw.attachUser, _xeroAuthMw.requireAuth, async (req, res) => {
  try {
    const accountId = req.user.account_id;
    if (!accountId) return res.status(400).json({ error: 'Your login has no account.' });
    const tenantId = (req.body && req.body.tenantId) || '';
    if (!tenantId) return res.status(400).json({ error: 'Please choose a Xero organisation.' });

    const billsModel = require('./models/bills');
    const row = await billsModel.getResolvable(Number(req.params.id), accountId);
    if (!row || !row.payload) return res.status(404).json({ error: 'Pending bill not found (or already resolved).' });

    const conns = await require('./models/xeroConnections').listByAccount(accountId);
    const conn = conns.find((c) => c.xero_tenant_id === tenantId && c.status === 'active');
    if (!conn) return res.status(400).json({ error: 'That Xero organisation is not connected to your account.' });

    const sourceFile = await sourceFileForPendingRow(row);
    const result = await xeroAccountCtx.run({ accountId }, () => createDraftBill({ bill: row.payload, sourceFile, tenantId }));
    await billsModel.markResolved(row.id, accountId, {
      xeroInvoiceId: result.invoiceId, xeroUrl: result.url, xeroConnectionId: conn.id, xeroTenantName: conn.tenant_name
    });
    // Include the xeroPayload in the response so the browser network tab shows
    // the AccountCode, TaxType, and LineAmount values sent to Xero.
    res.json({ ok: true, invoiceId: result.invoiceId, url: result.url, xeroPayload: result.xeroPayload || null });
  } catch (err) {
    console.error('[resolve] failed:', err.message);
    res.status(err.statusCode || 500).json({ error: err.message });
  }
});

app.get('/api/xero/callback', async (req, res) => {
  try {
    const { code, state, error, error_description: errorDescription } = req.query;
    const acctState = parseAccountXeroState(state);

    // Where to land after the connect, on its connections view. Admins go back
    // to that account's page in the admin console; customers to the Settings tab
    // of their own dashboard (where Xero connections live).
    const acctDest = (status, reason) => {
      const q = `?xero=${status}` + (reason ? '&reason=' + encodeURIComponent(reason) : '');
      return acctState && acctState.origin === 'admin'
        ? `/admin.html${q}#account/${acctState.accountId}/connections`
        : `/account.html${q}#settings`;
    };

    // User cancelled / denied consent (or Xero returned an error): go back to
    // the dashboard with a friendly message instead of an error page.
    if (error) {
      if (acctState) return res.redirect(acctDest('error', errorDescription || error || 'cancelled'));
      return res.redirect('/?xero=error&reason=' + encodeURIComponent(errorDescription || error || 'cancelled'));
    }

    // Xero sign-up / sign-in flow → create or log in a WazzOCR user.
    if (parseXeroAuthState(state)) {
      try {
        const tokens = await exchangeCodeForTokens(code, getOAuthRedirectUri(req));
        const claims = decodeXeroIdToken(tokens.idToken);
        const email = String(claims?.email || '').toLowerCase();
        const xeroSub = String(claims?.sub || '');
        const name = [claims?.given_name, claims?.family_name].filter(Boolean).join(' ') || claims?.preferred_username || email;
        if (!email || !xeroSub) throw new Error('Could not get identity from Xero.');

        const _users = require('./models/users');
        const _accounts = require('./models/accounts');
        const _sessions = require('./auth/sessions');
        const { setSessionCookie: _setSession } = require('./auth/middleware');

        let user = await _users.getByXeroSub(xeroSub);
        if (!user) {
          const byEmail = await _users.getByEmail(email);
          if (byEmail) { await _users.attachXero(byEmail.id, { xeroSub, name }); user = await _users.getById(byEmail.id); }
        }
        if (!user) {
          const accountId = await _accounts.create({ name: name || email, plan: 'trial', setupComplete: false });
          const userId = await _users.createOwner({ accountId, email, name, xeroSub });
          user = await _users.getById(userId);
        }
        if (user.status === 'disabled') return res.redirect('/login.html?error=disabled');

        // Also connect their Xero orgs to the WazzOCR account in the same flow.
        const xc = require('./models/xeroConnections');
        const connections = await fetchConnections(tokens.accessToken);
        const grantId = await xc.saveGrant(user.account_id, tokens.refreshToken, tokens.scope || null);
        for (const c of (connections || [])) {
          if (!c.tenantId) continue;
          const owner = await xc.findAccountByTenant(c.tenantId);
          if (owner && Number(owner) !== Number(user.account_id)) continue;
          await xc.upsertConnection(user.account_id, grantId, c.tenantId, c.tenantName || null);
        }

        const raw = await _sessions.create(user.id, { ip: req.ip, userAgent: req.headers['user-agent'] });
        _setSession(req, res, raw);
        await _users.markLogin(user.id);
        return res.redirect(user.is_super_admin ? '/admin.html' : '/account.html?xero=connected');
      } catch (e) {
        console.error('[xero-auth] sign-in failed:', e.message);
        return res.redirect('/login.html?error=xero');
      }
    }

    // Per-account connect (stateless signed state) → store tokens in the DB.
    if (acctState && acctState.accountId) {
      try {
        const tokens = await exchangeCodeForTokens(code, getOAuthRedirectUri(req));
        const connections = await fetchConnections(tokens.accessToken);
        const xc = require('./models/xeroConnections');
        const grantId = await xc.saveGrant(acctState.accountId, tokens.refreshToken, tokens.scope || null);
        // Xero's /connections returns EVERY org this login ever authorised for the
        // app — not just the one just picked. An admin who sets up several accounts
        // with one Xero login would otherwise pull every client's orgs into each
        // account. So attach only orgs that are unowned or already this account's;
        // skip any org that already belongs to a DIFFERENT WazzOCR account.
        let n = 0, skipped = 0;
        for (const c of (connections || [])) {
          if (!c.tenantId) continue;
          const owner = await xc.findAccountByTenant(c.tenantId);
          if (owner && Number(owner) !== Number(acctState.accountId)) { skipped++; continue; }
          await xc.upsertConnection(acctState.accountId, grantId, c.tenantId, c.tenantName || null);
          n++;
        }
        // Nothing attached → the grant has no rows pointing at it; don't leave it dangling.
        if (n === 0) await xc.deleteGrantIfOrphaned(grantId).catch(() => {});
        console.log(`[xero] account ${acctState.accountId} connected ${n} org(s), skipped ${skipped} owned by other accounts.`);
        return res.redirect(acctDest('connected'));
      } catch (e) {
        console.error('[xero] account connect failed:', e.message);
        return res.redirect(acctDest('error', e.message));
      }
    }

    const savedState = await readJson(STATE_FILE, null);
    if (!state || !savedState?.state || state !== savedState.state) {
      throw new Error('Invalid Xero OAuth state. Please try connecting again.');
    }

    const redirectUri = savedState.redirectUri || getOAuthRedirectUri(req);
    const tokens = await exchangeCodeForTokens(code, redirectUri);
    const connections = await fetchConnections(tokens.accessToken);

    const store = await loadTokenStore();
    const grant = normalizeTokenGrant(tokens, connections);
    const existingIndex = (store.grants || []).findIndex((item) => item.id === grant.id);
    if (existingIndex === -1) {
      store.grants = [...(store.grants || []), grant];
    } else {
      store.grants[existingIndex] = normalizeTokenGrant(tokens, connections, store.grants[existingIndex]);
    }
    await saveTokenStore(store);
    await writeJson(STATE_FILE, { state: null, clearedAt: isoNow() });

    res.redirect('/account.html?xero=connected');
  } catch (error) {
    res.status(500).send(`<pre>Xero connection failed: ${error.message}</pre>`);
  }
});

app.get('/api/xero/accounts', async (req, res) => {
  try {
    const tenantId = req.query.tenantId;
    if (!tenantId) return res.status(400).json({ error: 'Missing tenantId.' });
    const payload = await xeroApi('/Accounts', {}, tenantId);
    const accounts = (payload.Accounts || [])
      .filter((a) => a.Status !== 'ARCHIVED')
      .map((a) => ({
        accountID: a.AccountID,
        code: a.Code,
        name: a.Name,
        type: a.Type,
        taxType: a.TaxType,
        description: a.Description || ''
      }));
    res.json({ accounts });
  } catch (error) {
    res.status(error.statusCode || 500).json({ error: error.message });
  }
});

app.get('/api/xero/tax-rates', async (req, res) => {
  try {
    const tenantId = req.query.tenantId;
    if (!tenantId) return res.status(400).json({ error: 'Missing tenantId.' });
    const payload = await xeroApi('/TaxRates', {}, tenantId);
    const rates = (payload.TaxRates || [])
      .filter((r) => r.Status !== 'DELETED')
      .map((r) => ({
        taxType: r.TaxType,
        name: r.Name,
        displayTaxRate: r.DisplayTaxRate,
        effectiveRate: r.EffectiveRate
      }));
    res.json({ taxRates: rates });
  } catch (error) {
    res.status(error.statusCode || 500).json({ error: error.message });
  }
});

app.post('/api/xero/create-bill', upload.single('sourceImage'), async (req, res) => {
  try {
    const raw = req.body.bill;
    const tenantId = req.body.tenantId;
    if (!raw) return res.status(400).json({ error: 'Missing bill payload.' });
    if (!tenantId) return res.status(400).json({ error: 'Missing tenantId. Pick an organisation to create the draft in.' });

    const bill = JSON.parse(raw);
    const result = await createDraftBill({ bill, sourceFile: req.file, tenantId });

    const { connections } = await getValidConnections();
    const tenant = connections.find((c) => c.tenantId === tenantId) || { tenantId, tenantName: null };

    await saveBillRecord(buildBillRecord({
      bill,
      result,
      tenant,
      source: req.body.source || 'web'
    }));

    res.json({
      ok: true,
      message: `Draft bill ${result.invoiceNumber || result.invoiceId} created in ${tenant.tenantName || 'Xero'}.`,
      bill: result,
      tenant
    });
  } catch (error) {
    res.status(error.statusCode || 500).json({
      error: error.message,
      details: error.payload || null,
      needsReconnect: Boolean(error.statusCode === 401 || String(error.message || '').toLowerCase().includes('reconnect xero'))
    });
  }
});

// ── Bills history ───────────────────────────────────────────────────────────

app.get('/api/bills', async (req, res) => {
  try {
    const tenantId = req.query.tenantId;
    const bucket = String(req.query.bucket || 'active').toLowerCase();
    const all = await loadBills();
    let bills = tenantId ? all.filter((b) => b.tenantId === tenantId) : all;
    if (bucket === 'archived') {
      bills = bills.filter(isArchivedBillRecord);
    } else if (bucket !== 'all') {
      bills = bills.filter((b) => !isArchivedBillRecord(b));
    }
    res.json({ bills });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

app.get('/api/bills/:id/open', async (req, res) => {
  try {
    const bills = await loadBills();
    const record = bills.find((bill) => bill.id === req.params.id);
    if (!record) return res.status(404).send('Bill history record not found.');
    if (!record.invoiceId || !record.tenantId) return res.status(400).send('Bill history record is missing Xero invoice information.');

    let targetUrl = record.xeroUrl || `https://go.xero.com/AccountsPayable/View.aspx?InvoiceID=${encodeURIComponent(record.invoiceId)}`;
    try {
      const invoice = await fetchXeroBill(record.invoiceId, record.tenantId);
      if (invoice?.Url) targetUrl = invoice.Url;
    } catch (error) {
      console.error(`Could not refresh Xero open link for ${record.invoiceId}:`, error.message);
    }

    res.redirect(targetUrl);
  } catch (error) {
    res.status(error.statusCode || 500).send(error.message);
  }
});

app.delete('/api/bills/:id', async (req, res) => {
  try {
    const bills = await loadBills();
    const idx = bills.findIndex((bill) => bill.id === req.params.id);
    if (idx === -1) return res.status(404).json({ error: 'Bill history record not found.' });

    const record = bills[idx];
    if (!isArchivedBillRecord(record)) {
      return res.status(409).json({ error: 'Only voided or archived bill history records can be removed.' });
    }

    const removed = record;
    await withJsonLock(BILLS_FILE, async () => {
      const current = await loadBills();
      await writeJson(BILLS_FILE, current.filter((bill) => bill.id !== removed.id));
    });
    res.json({ ok: true, removed: { id: removed.id, invoiceNumber: removed.invoiceNumber || removed.invoiceNo || null } });
  } catch (error) {
    res.status(error.statusCode || 500).json({ error: error.message });
  }
});

// Reassign a bill from the wrong Xero organisation to the correct one.
//
// Flow (create-then-delete order, so a failure leaves the old draft intact):
//   1. Validate source record and target tenant.
//   2. Fetch the source invoice from Xero — refuse unless Status is DRAFT.
//   3. Download attachments from the source invoice.
//   4. Re-create the bill as a DRAFT in the target tenant (with attachment).
//   5. Soft-delete the source draft (Status: DELETED).
//   6. Mark the local record archived with replacedBy pointer; save new record.
app.post('/api/bills/:id/reassign', async (req, res) => {
  try {
    const { tenantId: targetTenantId } = req.body || {};
    if (!targetTenantId) {
      return res.status(400).json({ error: 'Missing tenantId for the target organisation.' });
    }

    const bills = await loadBills();
    const idx = bills.findIndex((bill) => bill.id === req.params.id);
    if (idx === -1) return res.status(404).json({ error: 'Bill history record not found.' });
    const record = bills[idx];

    if (!record.invoiceId || !record.tenantId) {
      return res.status(400).json({ error: 'This bill record has no Xero invoice link — cannot reassign.' });
    }
    if (record.tenantId === targetTenantId) {
      return res.status(400).json({ error: 'Source and target organisations are the same.' });
    }
    if (isArchivedBillRecord(record)) {
      return res.status(409).json({ error: 'This bill has already been archived/voided — nothing to reassign.' });
    }

    const { connections } = await getValidConnections();
    const sourceTenant = connections.find((c) => c.tenantId === record.tenantId);
    const targetTenant = connections.find((c) => c.tenantId === targetTenantId);
    if (!sourceTenant) return res.status(404).json({ error: 'Source Xero organisation is no longer connected.' });
    if (!targetTenant) return res.status(404).json({ error: 'Target Xero organisation is not in your connections.' });

    // 2. Fetch source invoice and gate on DRAFT.
    let sourceInvoice;
    try {
      sourceInvoice = await fetchXeroBill(record.invoiceId, record.tenantId);
    } catch (err) {
      return res.status(err.statusCode || 502).json({
        error: `Could not load source bill from Xero: ${err.message}`
      });
    }
    if (!sourceInvoice?.InvoiceID) {
      return res.status(404).json({ error: 'Source bill no longer exists in Xero.' });
    }
    const sourceStatus = String(sourceInvoice.Status || '').toUpperCase();
    if (sourceStatus !== 'DRAFT') {
      return res.status(409).json({
        error: `Cannot reassign: source bill is "${sourceStatus}" in Xero, not DRAFT. Reassignment is only allowed while the bill is still a draft. Please handle this in Xero manually.`
      });
    }

    // 3. Download first attachment if any (we re-upload one — multi-attachment
    //    is rare for receipts and keeps the flow simple).
    let sourceFile = null;
    try {
      const attachments = await listXeroInvoiceAttachments(record.invoiceId, record.tenantId);
      const first = attachments[0];
      if (first?.FileName) {
        const buffer = await downloadXeroInvoiceAttachment(record.invoiceId, first.FileName, record.tenantId);
        if (buffer?.length) {
          sourceFile = {
            buffer,
            mimetype: first.MimeType || 'application/octet-stream',
            originalname: first.FileName
          };
        }
      }
    } catch (err) {
      console.error(`Could not transfer attachment for invoice ${record.invoiceId}:`, err.message);
    }

    // 4. Create in target tenant.
    const billForCreate = reconstructBillFromXeroInvoice(sourceInvoice, record);
    let createResult;
    try {
      createResult = await createDraftBill({
        bill: billForCreate,
        sourceFile,
        tenantId: targetTenantId
      });
    } catch (err) {
      return res.status(err.statusCode || 502).json({
        error: `Could not create bill in ${targetTenant.tenantName}: ${err.message}`,
        details: err.payload || null
      });
    }

    // 5. Delete source draft. If this fails, surface a warning but don't roll
    //    back the new draft — the user can clean up the old one manually.
    let deleteWarning = null;
    try {
      await deleteDraftXeroBill(record.invoiceId, record.tenantId);
    } catch (err) {
      console.error(`Failed to delete source draft ${record.invoiceId}:`, err.message);
      deleteWarning = `New draft created in ${targetTenant.tenantName}, but could not delete the original in ${sourceTenant.tenantName}: ${err.message}. Please void or delete it in Xero manually.`;
    }

    // 6. Persist: archive old record, save new record, link them both ways.
    const newRecord = buildBillRecord({
      bill: billForCreate,
      result: createResult,
      tenant: targetTenant,
      source: `${record.source || 'manual'}+reassigned`
    });
    newRecord.replaces = { id: record.id, tenantId: record.tenantId, tenantName: record.tenantName, invoiceId: record.invoiceId };

    const archivedOld = {
      ...record,
      status: deleteWarning ? record.status : 'DELETED',
      archivedAt: isoNow(),
      archiveReason: `Reassigned to ${targetTenant.tenantName}${deleteWarning ? ' (delete in Xero failed — see warning)' : ''}`,
      replacedBy: { id: newRecord.id, tenantId: targetTenant.tenantId, tenantName: targetTenant.tenantName, invoiceId: newRecord.invoiceId }
    };

    // `bills` was read before the Xero create/delete round-trips above, so it
    // is stale by now — re-read and splice, rather than overwriting the file
    // with a list that predates anything WhatsApp added meanwhile.
    await withJsonLock(BILLS_FILE, async () => {
      const current = await loadBills();
      const at = current.findIndex((bill) => bill.id === record.id);
      if (at === -1) current.push(archivedOld);
      else current[at] = archivedOld;
      current.push(newRecord);
      await writeJson(BILLS_FILE, current);
    });

    res.json({
      ok: true,
      warning: deleteWarning,
      from: { id: record.id, tenantId: record.tenantId, tenantName: record.tenantName, invoiceId: record.invoiceId },
      to: { id: newRecord.id, tenantId: newRecord.tenantId, tenantName: newRecord.tenantName, invoiceId: newRecord.invoiceId, xeroUrl: newRecord.xeroUrl }
    });
  } catch (error) {
    res.status(error.statusCode || 500).json({
      error: error.message,
      details: error.payload || null
    });
  }
});

app.all(['/api/cron/check-bill-statuses', '/api/webhook/check-bill-statuses'], async (req, res) => {
  try {
    if (BILL_STATUS_CRON_SECRET) {
      const supplied = req.query.secret || req.get('x-cron-secret') || '';
      if (!safeEquals(supplied, BILL_STATUS_CRON_SECRET)) {
        return res.status(401).json({ ok: false, error: 'Invalid cron secret.' });
      }
    }

    // Once per calendar day. The external cron still ticks every 30 min; every
    // tick after the day's run returns here without spending a single Xero call.
    // A ?tenantId= run only touches one org's bills, so it is never day-gated.
    const force = ['1', 'true', 'yes'].includes(String(req.query.force || '').toLowerCase())
      || Boolean(req.query.tenantId);
    // Full daily scan starts at 03:00 MYT, clear of the midnight Xero congestion
    // window (00:06–00:16 MYT, where most Xero 504s landed). A forced or
    // single-tenant run is never held back.
    const BILL_STATUS_SCAN_START_HOUR = 3;
    if (!force && new Date().getHours() < BILL_STATUS_SCAN_START_HOUR) {
      return res.json({
        ok: true,
        skippedRun: 'before-window',
        startsAtHourMYT: BILL_STATUS_SCAN_START_HOUR,
        message: `Bill status scan runs from ${BILL_STATUS_SCAN_START_HOUR}:00 MYT. Pass ?force=1 to run now.`
      });
    }
    const today = localDayKey();
    const runState = await loadBillStatusRunState();
    if (!force && runState.lastRunDay === today) {
      return res.json({
        ok: true,
        skippedRun: 'already-ran-today',
        lastRunDay: runState.lastRunDay,
        lastRunAt: runState.lastRunAt || null,
        message: 'Bill statuses are refreshed once a day. Pass ?force=1 to run now.'
      });
    }

    // Only a full scan owns the day. A ?tenantId= or ?force=1 run must not
    // consume it, or a one-org refresh would suppress that day's real scan.
    const ownsTheDay = !req.query.tenantId;
    // Claim the day BEFORE the scan starts: it takes minutes, and the cron ticks
    // again at +30 min. Without this, a slow run would be started twice over.
    if (ownsTheDay) {
      await saveBillStatusRunState({ lastRunDay: today, lastRunAt: isoNow(), status: 'running' });
    }

    let result;
    try {
      result = await refreshStoredBillStatuses({
        tenantId: req.query.tenantId || null
      });
    } catch (error) {
      // Release the day so the next tick retries — per-bill failures are already
      // collected into result.errors, so reaching here means the run itself broke.
      if (ownsTheDay) await saveBillStatusRunState({ ...runState, lastFailedAt: isoNow() });
      throw error;
    }

    if (ownsTheDay) {
      await saveBillStatusRunState({
        lastRunDay: today,
        lastRunAt: isoNow(),
        status: 'done',
        checked: result.checked,
        errors: (result.errors || []).length
      });
    }
    await logBillStatusCron({
      timestamp: isoNow(),
      tenantId: req.query.tenantId || null,
      ...result
    });
    res.json(result);
  } catch (error) {
    await logBillStatusCron({
      timestamp: isoNow(),
      tenantId: req.query.tenantId || null,
      ok: false,
      error: error.message
    });
    res.status(error.statusCode || 500).json({ ok: false, error: error.message });
  }
});

// ── Pending bills queue ─────────────────────────────────────────────────────

app.get('/api/pending-bills', async (req, res) => {
  try {
    const list = await loadPendingBills();
    const sanitized = list.map((p) => ({
      id: p.id,
      bill: p.bill,
      billedTo: p.billedTo,
      reason: p.reason,
      hasAttachment: Boolean(p.attachedFile),
      attachmentName: p.attachedFile?.originalName || null,
      candidates: p.candidates || null,
      suggestedTenantId: p.suggestedTenantId || null,
      source: p.source,
      createdAt: p.createdAt
    }));
    res.json({ pending: sanitized });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

app.post('/api/pending-bills/:id/assign', async (req, res) => {
  try {
    const { tenantId, taxType, accountCode, supplier, supplierName } = req.body || {};
    if (!tenantId) return res.status(400).json({ error: 'Missing tenantId.' });

    const pending = await getPendingBill(req.params.id);
    if (!pending) return res.status(404).json({ error: 'Pending bill not found.' });

    const { connections } = await getValidConnections();
    const tenant = connections.find((c) => c.tenantId === tenantId);
    if (!tenant) return res.status(404).json({ error: 'Tenant not found in your Xero connections.' });

    let sourceFile = null;
    if (pending.attachedFile) {
      try {
        sourceFile = {
          buffer: await readUploadedFile(pending.attachedFile.filename),
          mimetype: pending.attachedFile.mime,
          originalname: pending.attachedFile.originalName
        };
      } catch (err) {
        console.error('Pending attachment missing on disk:', err.message);
      }
    }

    const billForCreate = { ...pending.bill };
    if (supplier || supplierName) billForCreate.supplier = supplier || supplierName;
    if (taxType) billForCreate.taxType = taxType;
    if (accountCode) billForCreate.accountCode = accountCode;
    const result = await createDraftBill({ bill: billForCreate, sourceFile, tenantId });

    await saveBillRecord(buildBillRecord({
      bill: billForCreate,
      result,
      tenant,
      source: pending.source ? `${pending.source}+manual-assign` : 'manual-assign'
    }));

    await removePendingBill(req.params.id);
    if (pending.attachedFile) await deleteUploadedFile(pending.attachedFile.filename);

    res.json({
      ok: true,
      bill: result,
      tenant: { tenantId: tenant.tenantId, tenantName: tenant.tenantName }
    });
  } catch (error) {
    res.status(error.statusCode || 500).json({
      error: error.message,
      details: error.payload || null
    });
  }
});

app.delete('/api/pending-bills/:id', async (req, res) => {
  try {
    const removed = await removePendingBill(req.params.id);
    if (!removed) return res.status(404).json({ error: 'Pending bill not found.' });
    if (removed.attachedFile) await deleteUploadedFile(removed.attachedFile.filename);
    res.json({ ok: true });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// ── External API ─────────────────────────────────────────────────────────────
// Stateless, API-key authenticated endpoints for Google Apps Script / third
// party integrations. Key is stored in accounts.external_api_key and sent
// via the X-Api-Key header or ?apiKey= query param.

async function resolveExternalAccount(req, res) {
  const key = (req.headers['x-api-key'] || req.query.apiKey || '').trim();
  if (!key) {
    res.status(401).json({ error: 'Missing API key. Send X-Api-Key header or ?apiKey= query param.' });
    return null;
  }
  const db = require('./db');
  const account = await db.getOne(
    'SELECT * FROM accounts WHERE external_api_key = ? AND status != ?',
    [key, 'suspended']
  );
  if (!account) {
    res.status(401).json({ error: 'Invalid or inactive API key.' });
    return null;
  }
  return account;
}

function externalOutcomeFailureMessage(outcome) {
  if (!outcome) return 'No response returned for bill.';
  if (outcome.error) return String(outcome.error);
  if (outcome.status === 'xero-error') return String(outcome.xeroError || 'Xero error');
  if (outcome.status === 'pending') return String(outcome.pending?.reason || 'Bill needs manual review before it can be created.');
  if (outcome.status === 'duplicate') {
    const detail = outcome.duplicateDetail || {};
    const number = detail.invoiceNumber || outcome.bill?.invoiceNo || '';
    return `Xero reported an existing bill${number ? ` for ${number}` : ''}, so no new bill was created.`;
  }
  if (outcome.status === 'created') return 'OCR reported created, but Xero did not return an invoice ID.';
  return `Bill was not created${outcome.status ? ` (${outcome.status})` : ''}.`;
}

function summarizeExternalProcessResults(results) {
  const total = results.length;
  const createdCount = results.filter(hasCreatedXeroBill).length;
  const failures = results
    .filter((result) => !hasCreatedXeroBill(result))
    .map(externalOutcomeFailureMessage)
    .filter(Boolean);

  if (total > 0 && createdCount === total) {
    return {
      ok: true,
      status: 'created',
      message: `${createdCount} bill(s) created successfully.`
    };
  }

  const hasPending = results.some((result) => result?.status === 'pending');
  const hasCreated = createdCount > 0;
  const status = hasCreated ? 'partial' : hasPending ? 'ambiguous' : 'error';
  const prefix = hasCreated
    ? `${createdCount} of ${total} bill(s) created; ${total - createdCount} failed.`
    : hasPending
      ? 'No bills were created; one or more bills need manual review.'
      : 'No bills were created.';

  return {
    ok: false,
    status,
    message: failures.length ? `${prefix} ${failures.join(' | ')}` : prefix
  };
}

function resolveExternalUpload(req) {
  if (req.file?.buffer) {
    const fileName = req.file.originalname || 'upload';
    const declaredMime = req.file.mimetype || mimeFromFilename(fileName) || 'application/octet-stream';
    return {
      buffer: req.file.buffer,
      mime: sniffMime(req.file.buffer, declaredMime),
      fileName
    };
  }

  const body = req.body || {};
  const encoded = body.fileBase64 || body.imageBase64;
  if (!encoded) return null;

  const buffer = Buffer.from(String(encoded), 'base64');
  const fileName = body.fileName || body.filename || body.imageName || 'upload';
  const declaredMime = body.mimeType || body.imageMime || body.mime || mimeFromFilename(fileName) || 'application/octet-stream';

  return {
    buffer,
    mime: sniffMime(buffer, declaredMime),
    fileName
  };
}

function getExternalRequestPrompt(req) {
  const body = req.body || {};
  const raw = firstPresent(body.aiPrompt, body.ai_prompt, body.prompt);
  return raw == null ? '' : String(raw).slice(0, 12000);
}

// POST /api/ext/process-pdf
// Accepts PDF/images via multipart field "file" or base64 JSON
// {fileBase64|imageBase64, mimeType|imageMime, fileName, aiPrompt}.
// Runs the full extraction + Xero draft bill creation pipeline.
// Returns { ok, status, message, bills } where status = 'created' | 'partial' | 'ambiguous' | 'empty' | 'error'.
app.post('/api/ext/process-pdf', upload.single('file'), async (req, res) => {
  const account = await resolveExternalAccount(req, res);
  if (!account) return;

  const uploadData = resolveExternalUpload(req);
  if (!uploadData?.buffer?.length) {
    return res.status(400).json({
      error: 'No file provided. Send multipart "file" or JSON {fileBase64|imageBase64, mimeType|imageMime, fileName}.'
    });
  }
  const { buffer, mime, fileName } = uploadData;
  const requestPrompt = getExternalRequestPrompt(req);

  const accountId = account.id;

  let knownOrgs = [];
  try {
    const { connections } = await xeroAccountCtx.run({ accountId }, () => getValidConnections());
    knownOrgs = (connections || []).map((c) => c.tenantName).filter(Boolean);
  } catch (err) {
    console.error('[ext-api] could not fetch Xero orgs:', err.message);
  }

  let bills;
  let extractionMethod = 'unknown';
  try {
    const out = await xeroAccountCtx.run({ accountId }, () =>
      analyzeFileToBills({ buffer, mime, knownOrgs, requestPrompt })
    );
    bills = out.bills;
    extractionMethod = out.method;
  } catch (err) {
    console.error('[ext-api] extraction failed:', err.message);
    return res.status(500).json({ ok: false, status: 'error', message: err.message });
  }

  if (!bills || !bills.length) {
    return res.json({ ok: true, status: 'empty', message: 'No bill data found in the document.' });
  }

  const filename = await saveUploadedBuffer(buffer, mime);
  const attachment = { filename, mime, originalName: fileName };

  const results = [];
  for (const bill of bills) {
    try {
      const outcome = await xeroAccountCtx.run({ accountId }, () =>
        processBillForChat({ bill, attachment: bills.length === 1 ? attachment : null, chatId: null, source: 'external-api' })
      );
      results.push(outcome);
    } catch (err) {
      results.push({ ok: false, error: err.message });
    }
  }

  if (bills.length > 1) await deleteUploadedFile(filename);

  const summary = summarizeExternalProcessResults(results);
  return res.json({
    ok: summary.ok,
    status: summary.status,
    message: summary.message,
    bills: results,
    extractionMethod,
    aiPromptApplied: Boolean(requestPrompt.trim())
  });
});

// ────────────────────────────────────────────────────────────────────────────

// Email channel (Gmail Apps Script → /api/email/intake). Everything lives in
// lib/emailIntake.js; it is handed the existing pipeline functions below and
// does not change how any of them behave.
require('./lib/emailIntake').mount(app, {
  analyzeFileToBills, processBillForChat, xeroAccountCtx, getValidConnections,
  saveUploadedBuffer, deleteUploadedFile, sendChatText, formatPickerQuestion, peekPicker,
  advancePickerQueue, getPendingBill, removePendingBill, loadBills, ticketReply, sniffMime,
  resolveExternalAccount, hasCreatedXeroBill
});

// Exported so tests and scripts can drive the pipeline (e.g. extraction only,
// without creating anything in Xero) without starting a server.
module.exports = { app, analyzeFileToBills, processBillForChat, xeroAccountCtx, matchTenantByName, scoreMatch, isUtilitySupplier, careOfParty, isCareOfPayer, crossCheckVerbatim, billedToName };

// Listen only when run directly — `node server.js` behaves exactly as before.
if (require.main === module) {
  app.listen(PORT, () => {
    console.log(`FusionETA OCR + Xero app running at http://localhost:${PORT}`);
  });
}
