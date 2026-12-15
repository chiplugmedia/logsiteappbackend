import crypto from 'crypto';
import type { PoolConnection } from 'mysql2/promise';
import { query, queryRow, execute, withTransaction } from '@/lib/db';

/* ------------------------------------------------------------------ */
/* Bills / VTU — airtime, data, cable TV, electricity, exam PINs and    */
/* betting top-ups through WhogoPay API v2                              */
/* (https://app.whogopay.com.ng/docs?cat=bill-payments),                */
/* paid from the user's wallet (users.funds).                           */
/*                                                                      */
/* Auth: the API secret key (fgk_…) is exchanged for a bearer token at  */
/* POST /api/auth/api-token; every call then sends that token plus      */
/* X-Merchant-App-Id. POSTs are signed (X-Req-Timestamp/-Signature).    */
/*                                                                      */
/* Money flow:                                                          */
/*  1. Price is worked out on the server: WhogoPay price + admin markup. */
/*  2. Wallet is charged and the order saved in one DB transaction.     */
/*  3. WhogoPay is called with our own unique request_id.               */
/*     - success              → completed (token / PIN saved)           */
/*     - clear rejection      → refunded at once                        */
/*     - unclear (timeout, 5xx, unknown reply) → status "review": the   */
/*       charge is kept until an admin checks WhogoPay and refunds or   */
/*       completes it.                                                  */
/*  4. Refunds are idempotent (guarded by refunded = 0).                */
/* ------------------------------------------------------------------ */

export const WHOGOPAY_BASE = 'https://app.whogopay.com.ng';
const BILLS = '/api/bill-payments';

export type VtuType = 'airtime' | 'data' | 'cable' | 'electricity' | 'exam' | 'betting';
export const VTU_TYPES: VtuType[] = ['airtime', 'data', 'cable', 'electricity', 'exam', 'betting'];
export type VtuStatus = 'processing' | 'pending' | 'completed' | 'failed' | 'refunded' | 'review';

export class VtuError extends Error {
  status: number;
  code: string;
  constructor(message: string, status = 400, code = 'ERROR') {
    super(message);
    this.status = status;
    this.code = code;
  }
}

const round2 = (n: number) => Math.round(n * 100) / 100;
const nowSql = () => new Date().toISOString().slice(0, 19).replace('T', ' ');
const timeStr = () => new Date().toTimeString().slice(0, 8);
const num = (v: any) => {
  const n = parseFloat(String(v ?? '').replace(/,/g, ''));
  return Number.isFinite(n) ? n : 0;
};
const str = (v: any) => String(v ?? '').trim();

/* ------------------------------ tables ------------------------------ */

let ensured = false;
export async function ensureVtuTables() {
  if (ensured) return;
  await execute(`CREATE TABLE IF NOT EXISTS \`app_settings\` (
    \`k\` VARCHAR(60) PRIMARY KEY,
    \`v\` TEXT NOT NULL,
    \`updated_at\` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
  await execute(`CREATE TABLE IF NOT EXISTS \`vtu_orders\` (
    \`id\` INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
    \`user_id\` INT NOT NULL,
    \`username\` VARCHAR(100) NOT NULL,
    \`type\` VARCHAR(20) NOT NULL COMMENT 'airtime | data | cable | electricity | exam | betting',
    \`provider\` VARCHAR(80) NOT NULL DEFAULT '' COMMENT 'network / disco / cable / exam / bookmaker name',
    \`provider_code\` VARCHAR(40) NULL COMMENT 'WhogoPay network id, disco code, cable type, bookmaker',
    \`target\` VARCHAR(60) NOT NULL DEFAULT '' COMMENT 'phone, meter number, smartcard or betting ID',
    \`meter_type\` VARCHAR(10) NULL,
    \`plan_code\` VARCHAR(60) NULL,
    \`item_name\` VARCHAR(255) NOT NULL DEFAULT '',
    \`quantity\` INT NOT NULL DEFAULT 1,
    \`face_amount\` DECIMAL(14,2) NOT NULL DEFAULT 0 COMMENT 'value the customer receives',
    \`charge\` DECIMAL(14,2) NOT NULL DEFAULT 0 COMMENT 'taken from the user wallet',
    \`cost\` DECIMAL(14,2) NOT NULL DEFAULT 0 COMMENT 'charged by WhogoPay',
    \`status\` VARCHAR(20) NOT NULL DEFAULT 'processing',
    \`refunded\` TINYINT(1) NOT NULL DEFAULT 0,
    \`refund_amount\` DECIMAL(14,2) NOT NULL DEFAULT 0,
    \`customer_name\` VARCHAR(160) NULL,
    \`token\` VARCHAR(255) NULL COMMENT 'electricity token',
    \`pins\` TEXT NULL COMMENT 'exam PIN(s)',
    \`request_id\` VARCHAR(60) NULL COMMENT 'our unique id sent to WhogoPay',
    \`provider_ref\` VARCHAR(120) NULL,
    \`error\` VARCHAR(255) NULL,
    \`raw\` TEXT NULL COMMENT 'last WhogoPay response (no secrets)',
    \`created_at\` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    \`updated_at\` TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    UNIQUE KEY \`uq_vtu_request\` (\`request_id\`),
    INDEX \`idx_vtu_user\` (\`user_id\`, \`created_at\`),
    INDEX \`idx_vtu_status\` (\`status\`),
    INDEX \`idx_vtu_type\` (\`type\`, \`created_at\`)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
  // Price list the admin manages: one row per network / plan / provider.
  //  amount services (airtime, electricity, betting): user pays amount × discount_pct% + fee, we pay amount × cost_pct%
  //  fixed-price items (data, cable_plan, exam): user pays price, we pay cost
  await execute(`CREATE TABLE IF NOT EXISTS \`vtu_items\` (
    \`id\` INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
    \`kind\` VARCHAR(20) NOT NULL COMMENT 'airtime | data | cable | cable_plan | electricity | exam | betting',
    \`parent\` VARCHAR(40) NOT NULL DEFAULT '' COMMENT 'data: network id · cable_plan: DSTV/GOTV/STARTIMES',
    \`code\` VARCHAR(60) NOT NULL COMMENT 'WhogoPay id / product code',
    \`name\` VARCHAR(160) NOT NULL DEFAULT '',
    \`logo\` VARCHAR(255) NULL,
    \`plan_type\` VARCHAR(40) NULL,
    \`size\` VARCHAR(40) NULL,
    \`validity\` VARCHAR(40) NULL,
    \`period\` VARCHAR(10) NULL COMMENT 'cable: months sent to WhogoPay',
    \`price\` DECIMAL(14,2) NULL,
    \`cost\` DECIMAL(14,2) NULL,
    \`discount_pct\` DECIMAL(6,2) NULL,
    \`cost_pct\` DECIMAL(6,2) NULL,
    \`fee\` DECIMAL(10,2) NOT NULL DEFAULT 0,
    \`min_amount\` DECIMAL(14,2) NULL,
    \`max_amount\` DECIMAL(14,2) NULL,
    \`enabled\` TINYINT(1) NOT NULL DEFAULT 1,
    \`available\` TINYINT(1) NOT NULL DEFAULT 1 COMMENT '0 = no longer offered by WhogoPay',
    \`sort\` INT NOT NULL DEFAULT 0,
    \`updated_at\` TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    UNIQUE KEY \`uq_vtu_item\` (\`kind\`, \`parent\`, \`code\`),
    INDEX \`idx_vtu_item_kind\` (\`kind\`, \`enabled\`)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
  // API v2: the plan / product code WhogoPay wants as system_code on purchase
  try {
    await execute('ALTER TABLE `vtu_items` ADD COLUMN `system_code` VARCHAR(80) NULL AFTER `code`');
  } catch (e: any) {
    if (e?.code !== 'ER_DUP_FIELDNAME') throw e;
  }
  ensured = true;
}

export const vtuRef = (id: number) => `BIL-${String(id).padStart(6, '0')}`;

/* ------------------------------ settings ------------------------------ */
// app_settings keys: vtu_enabled, vtu_markups (JSON % per type),
//  vtu_api_key (API secret key fgk_…, encrypted), vtu_app_id, vtu_business_name, vtu_account_email
//  (the three identity values from WhogoPay → Developers → API Credentials),
//  vtu_signing_secret (POST signing secret, encrypted), vtu_webhook_key (webhook signing key, encrypted)

const DEFAULT_MARKUP: Record<VtuType, number> = { airtime: 3, data: 5, cable: 2, electricity: 2, exam: 5, betting: 1 };

const encKey = () => {
  const secret = process.env.JWT_SECRET || '';
  if (secret.length < 16) throw new Error('JWT_SECRET must be set on the server to store the WhogoPay key securely.');
  return crypto.createHash('sha256').update(`vtu-settings:${secret}`).digest();
};
function seal(plain: string) {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', encKey(), iv);
  const body = Buffer.concat([c.update(plain, 'utf8'), c.final()]);
  return `v1:${iv.toString('base64')}:${c.getAuthTag().toString('base64')}:${body.toString('base64')}`;
}
function unseal(stored: string) {
  if (!stored) return '';
  const [v, iv, tag, body] = stored.split(':');
  if (v !== 'v1' || !iv || !tag || !body) return '';
  try {
    const d = crypto.createDecipheriv('aes-256-gcm', encKey(), Buffer.from(iv, 'base64'));
    d.setAuthTag(Buffer.from(tag, 'base64'));
    return Buffer.concat([d.update(Buffer.from(body, 'base64')), d.final()]).toString('utf8');
  } catch {
    console.error('[VTU] Could not decrypt the stored WhogoPay key (was JWT_SECRET changed?). Re-enter it in Admin → Service Provider → Bill Payment.');
    return '';
  }
}

export type VtuConfig = {
  enabled: boolean;
  apiKey: string;
  appId: string;
  businessName: string;
  accountEmail: string;
  signingSecret: string;
  webhookKey: string;
  markups: Record<VtuType, number>;
};

/** Everything needed to get a WhogoPay token */
const credentialsReady = (c: VtuConfig) => !!(c.apiKey && c.appId && c.businessName && c.accountEmail);

export async function getVtuConfig(): Promise<VtuConfig> {
  await ensureVtuTables();
  const rows = await query<any>(`SELECT k, v FROM app_settings WHERE k LIKE 'vtu\\_%'`);
  const m = new Map(rows.map((r: any) => [String(r.k), String(r.v)]));
  let saved: any = {};
  try {
    saved = JSON.parse(m.get('vtu_markups') || '{}');
  } catch {}
  const markups = { ...DEFAULT_MARKUP };
  for (const t of VTU_TYPES) if (saved[t] !== undefined && Number.isFinite(Number(saved[t]))) markups[t] = Math.min(Math.max(Number(saved[t]), 0), 100);
  return {
    enabled: m.get('vtu_enabled') === '1',
    apiKey: unseal(m.get('vtu_api_key') || ''),
    appId: m.get('vtu_app_id') || '',
    businessName: m.get('vtu_business_name') || '',
    accountEmail: m.get('vtu_account_email') || '',
    signingSecret: unseal(m.get('vtu_signing_secret') || ''),
    webhookKey: unseal(m.get('vtu_webhook_key') || ''),
    markups,
  };
}

const setKey = (k: string, v: string) =>
  execute('INSERT INTO app_settings (k, v) VALUES (?, ?) ON DUPLICATE KEY UPDATE v = VALUES(v)', [k, v]);

const hint = (v: string) => (v ? `…${v.slice(-4)}` : null);

/** What the admin page may see — secrets are only hinted */
export async function getVtuPublicSettings() {
  const c = await getVtuConfig();
  return {
    provider: 'WhogoPay',
    enabled: c.enabled,
    ready: credentialsReady(c),
    hasApiKey: !!c.apiKey,
    apiKeyHint: hint(c.apiKey),
    appId: c.appId,
    businessName: c.businessName,
    accountEmail: c.accountEmail,
    hasSigningSecret: !!c.signingSecret,
    signingSecretHint: hint(c.signingSecret),
    hasWebhookKey: !!c.webhookKey,
    webhookKeyHint: hint(c.webhookKey),
    webhookUrl: `${(process.env.NEXT_PUBLIC_API_URL || '').replace(/\/+$/, '')}/api/webhooks/whogopay-bills`,
    markups: c.markups,
  };
}

const secretInput = (v: any, what: string) => {
  const k = String(v).trim().replace(/^Bearer\s+/i, '');
  if (k.length < 8 || k.length > 400 || /\s/.test(k)) throw new VtuError(`That does not look like a WhogoPay ${what}.`);
  return k;
};

export async function saveVtuSettings(input: any) {
  const cur = await getVtuConfig();
  let credsChanged = false;
  if (typeof input.apiKey === 'string' && input.apiKey.trim()) {
    const key = secretInput(input.apiKey, 'API secret key');
    if (!/^fgk_/i.test(key)) throw new VtuError('The WhogoPay API secret key starts with “fgk_” (Developers → API Credentials).');
    await setKey('vtu_api_key', seal(key));
    credsChanged = true;
  }
  if (typeof input.appId === 'string') {
    const v = input.appId.trim();
    if (v && !/^[A-Za-z0-9_-]{4,64}$/.test(v)) throw new VtuError('Enter the App ID exactly as shown on WhogoPay (e.g. APP-XXXXXXXXXXXX).');
    await setKey('vtu_app_id', v);
    credsChanged = true;
  }
  if (typeof input.businessName === 'string') {
    const v = input.businessName.trim().slice(0, 160);
    await setKey('vtu_business_name', v);
    credsChanged = true;
  }
  if (typeof input.accountEmail === 'string') {
    const e = input.accountEmail.trim().toLowerCase();
    if (e && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e)) throw new VtuError('Enter the email registered on WhogoPay.');
    await setKey('vtu_account_email', e);
    credsChanged = true;
  }
  if (typeof input.signingSecret === 'string' && input.signingSecret.trim()) {
    await setKey('vtu_signing_secret', seal(secretInput(input.signingSecret, 'signing secret')));
  }
  if (typeof input.webhookKey === 'string' && input.webhookKey.trim()) {
    await setKey('vtu_webhook_key', seal(secretInput(input.webhookKey, 'webhook signing key')));
  }
  if (input.clearApiKey) {
    for (const k of ['vtu_api_key', 'vtu_signing_secret', 'vtu_webhook_key']) await setKey(k, '');
    await setKey('vtu_enabled', '0');
    credsChanged = true;
  }
  if (credsChanged) {
    tokenCache = null;
    clearCatalogCache();
  }
  if (input.markups && typeof input.markups === 'object') {
    const next = { ...cur.markups };
    for (const t of VTU_TYPES) {
      if (input.markups[t] === undefined) continue;
      const n = Number(input.markups[t]);
      if (!Number.isFinite(n) || n < 0 || n > 100) throw new VtuError(`Markup for ${t} must be between 0 and 100%.`);
      next[t] = round2(n);
    }
    await setKey('vtu_markups', JSON.stringify(next));
    clearCatalogCache();
  }
  if (typeof input.enabled === 'boolean') {
    const after = await getVtuConfig();
    if (input.enabled && !credentialsReady(after)) throw new VtuError('Add the WhogoPay API secret key, App ID, business name and email first.');
    await setKey('vtu_enabled', input.enabled ? '1' : '0');
  }
  return getVtuPublicSettings();
}

/* ------------------------------ WhogoPay client ------------------------------ */

type WgReply = { http: number; json: any; text: string };

/** Some WhogoPay fields (e.g. airtime `meta`) are JSON inside a string */
function parseMaybe(v: any) {
  if (typeof v === 'string' && /^\s*[{[]/.test(v)) {
    try {
      return JSON.parse(v);
    } catch {}
  }
  return v;
}

const lower = (v: any) => String(v ?? '').trim().toLowerCase();
const FAIL_WORDS = new Set(['error', 'failed', 'fail', 'danger', 'declined', 'reversed', 'false']);
const PENDING_WORDS = new Set(['pending', 'processing', 'initiated', 'queued']);

/** WhogoPay signals results in several ways (status "success"/"error"/"danger"/true/false/200, ok, success) */
function verdict(j: any): 'ok' | 'fail' | 'pending' | 'unknown' {
  if (!j || typeof j !== 'object') return 'unknown';
  const s = j.status;
  if (s === false || j.success === false || j.ok === false || FAIL_WORDS.has(lower(s))) return 'fail';
  // nested results (e.g. content.api_response.status, data.status)
  const nested = [j.content?.api_response?.status, j.data?.status, parseMaybe(j.meta)?.status, j.content?.status]
    .filter((x) => x !== undefined && x !== null)
    .map(lower);
  if (nested.some((x) => FAIL_WORDS.has(x))) return 'fail';
  if (nested.some((x) => PENDING_WORDS.has(x)) || PENDING_WORDS.has(lower(s))) return 'pending';
  if (s === true || s === 200 || lower(s) === 'success' || lower(s) === 'successful' || lower(s) === '200' || j.success === true || j.ok === true) return 'ok';
  return 'unknown';
}

const messageOf = (j: any) => str(j?.message && typeof j.message === 'string' ? j.message : j?.error || j?.description || '');

/** WhogoPay v2 puts its error code in `description` (e.g. INSUFFICIENT_BALANCE) */
const codeOf = (j: any) => {
  const d = str(j?.description);
  return /^[A-Z0-9_]{3,60}$/.test(d) ? d : '';
};

/** Customer-safe text for a WhogoPay error code ('' = use the generic text) */
function codeText(j: any): string {
  const code = codeOf(j);
  const d = j?.data || {};
  const naira = (v: any) => `₦${num(v).toLocaleString()}`;
  switch (code) {
    case 'AMOUNT_BELOW_MINIMUM':
      return d.minimum !== undefined ? `The minimum amount is ${naira(d.minimum)}` : 'The amount is below the minimum';
    case 'AMOUNT_ABOVE_MAXIMUM':
      return d.maximum !== undefined ? `The maximum amount is ${naira(d.maximum)}` : 'The amount is above the maximum';
    case 'AMOUNT_INVALID':
      return 'Enter a valid amount';
    case 'PHONE_INVALID':
    case 'PHONE_REQUIRED':
      return 'Enter a valid phone number';
    case 'NETWORK_NOT_DETECTED':
      return 'We could not detect the network for this number';
    case 'VALIDATION_FAILED':
      return d.missing_field ? `Missing ${String(d.missing_field).replace(/_/g, ' ')}` : 'The details could not be verified';
    case 'GATEWAY_NOT_AVAILABLE':
    case 'SERVICE_DISABLED':
    case 'BILL_PAYMENTS_DISABLED':
    case 'BILL_PAYMENTS_EMERGENCY_STOP':
      return 'This service is not available right now';
    default:
      return '';
  }
}

/* ---- token (POST /api/auth/api-token), reused until it expires unless WhogoPay marks it single-use ---- */

let tokenCache: { token: string; exp: number; owner: string } | null = null;
const credOwner = (c: VtuConfig) => crypto.createHash('sha256').update(`${c.apiKey}|${c.appId}|${c.businessName}|${c.accountEmail}`).digest('hex');

/** POST signing: HMAC-SHA256(appId \n METHOD \n path \n timestamp \n rawBody) with the signing secret */
function signing(c: VtuConfig, method: string, path: string, raw: string): Record<string, string> {
  if (method !== 'POST' || !c.signingSecret) return {};
  const ts = String(Math.floor(Date.now() / 1000));
  const sig = crypto.createHmac('sha256', c.signingSecret).update(`${c.appId}\n${method}\n${path.split('?')[0]}\n${ts}\n${raw}`).digest('hex');
  return { 'X-Req-Timestamp': ts, 'X-Req-Signature': sig };
}

async function send(c: VtuConfig, bearer: string, method: 'GET' | 'POST', path: string, body?: Record<string, any>, timeoutMs = 25000): Promise<WgReply> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  const raw = method === 'POST' ? JSON.stringify(body || {}) : '';
  let res: Response;
  try {
    res = await fetch(`${WHOGOPAY_BASE}${path}`, {
      method,
      headers: {
        Accept: 'application/json',
        Authorization: `Bearer ${bearer}`,
        'X-Merchant-App-Id': c.appId,
        ...(method === 'POST' ? { 'Content-Type': 'application/json', ...signing(c, method, path, raw) } : {}),
      },
      body: method === 'POST' ? raw : undefined,
      signal: ctrl.signal,
      cache: 'no-store',
    });
  } catch (e: any) {
    throw new VtuError('Could not reach the bills provider.', 504, e?.name === 'AbortError' ? 'TIMEOUT' : 'NETWORK');
  } finally {
    clearTimeout(timer);
  }
  const text = await res.text().catch(() => '');
  let json: any = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {}
  return { http: res.status, json, text };
}

async function getToken(c: VtuConfig): Promise<string> {
  if (!credentialsReady(c)) throw new VtuError('Bill payments are not set up yet.', 503, 'DISABLED');
  const owner = credOwner(c);
  const now = Math.floor(Date.now() / 1000);
  if (tokenCache && tokenCache.owner === owner && tokenCache.exp - 60 > now) return tokenCache.token;
  const r = await send(c, c.apiKey, 'POST', '/api/auth/api-token', { app_id: c.appId, business_name: c.businessName, email: c.accountEmail });
  const token = str(r.json?.data?.api_token);
  if (r.http >= 200 && r.http < 300 && verdict(r.json) !== 'fail' && token) {
    const oneTime = r.json?.data?.one_time_usage === true;
    const exp = Number(r.json?.data?.expires_at) || now + 600;
    tokenCache = oneTime ? null : { token, exp, owner };
    return token;
  }
  const code = codeOf(r.json) || `HTTP ${r.http}`;
  console.error('[WhogoPay token]', r.http, code);
  if (r.http >= 500 || !r.json) throw new VtuError('The bills provider is not responding right now.', 502, 'PROVIDER_ERROR');
  throw new VtuError(
    code === 'INVALID_IDENTITY'
      ? 'WhogoPay refused the business name or email: copy them exactly from WhogoPay → Developers → API Credentials.'
      : `WhogoPay refused the API credentials (${code}).`,
    401,
    'UNAUTHORIZED'
  );
}

const TOKEN_CODES = new Set(['INVALID_CREDENTIAL', 'TOKEN_REPLAYED', 'TOKEN_EXPIRED', 'TOKEN_INVALID']);

/** Authenticated call; a refused token is replaced once (a purchase is safe to resend: our reference is the idempotency key) */
async function wg(c: VtuConfig, method: 'GET' | 'POST', path: string, body?: Record<string, any>, timeoutMs = 25000): Promise<WgReply> {
  let r = await send(c, await getToken(c), method, path, body, timeoutMs);
  if (r.http === 401 || TOKEN_CODES.has(codeOf(r.json))) {
    tokenCache = null;
    r = await send(c, await getToken(c), method, path, body, timeoutMs);
  }
  return r;
}

/** For lookups (plans, validation): anything but a clear success is an error */
async function wgOk(c: VtuConfig, method: 'GET' | 'POST', path: string, body?: Record<string, any>, notFound = 'Not found.') {
  const r = await wg(c, method, path, body);
  const v = verdict(r.json);
  if (r.http >= 200 && r.http < 300 && (v === 'ok' || (v === 'unknown' && r.json))) return r.json;
  const code = codeOf(r.json);
  const msg = codeText(r.json) || (code ? '' : messageOf(r.json));
  console.error('[WhogoPay]', method, path.split('?')[0], r.http, code || messageOf(r.json).slice(0, 200) || r.text.slice(0, 200));
  if (r.http === 401 || TOKEN_CODES.has(code)) throw new VtuError('The bills provider rejected our API credentials.', 401, 'UNAUTHORIZED');
  if (code === 'ACCOUNT_NOT_ELIGIBLE') throw new VtuError('Bill payments are not enabled on the WhogoPay account.', 503, 'PROVIDER_ERROR');
  if (r.http === 429) throw new VtuError('Too many requests. Please wait a moment.', 429, 'RATE_LIMITED');
  if (r.http >= 500 || !r.json) throw new VtuError('The bills provider is not responding right now.', 502, 'PROVIDER_ERROR');
  throw new VtuError(msg || notFound, r.http === 404 ? 404 : 400, code || 'REJECTED');
}

async function requireKey() {
  const c = await getVtuConfig();
  if (!c.enabled || !credentialsReady(c)) throw new VtuError('Bill payments are not available right now.', 503, 'DISABLED');
  return c;
}

/** Admin "Test connection": gets a fresh token and reads the networks list */
export async function testVtuConnection() {
  const c = await getVtuConfig();
  if (!credentialsReady(c)) throw new VtuError('Add the WhogoPay API secret key, App ID, business name and email first.');
  tokenCache = null;
  const r: any = await wgOk(c, 'GET', `${BILLS}/networks`);
  const networks = Array.isArray(r?.data?.networks) ? r.data.networks.length : 0;
  return { balance: null as number | null, currency: 'NGN', networks, signing: !!c.signingSecret };
}

/* ------------------------------ catalog (cached) ------------------------------ */

const cache = new Map<string, { at: number; data: any }>();
const TTL = 10 * 60 * 1000;
export const clearCatalogCache = () => cache.clear();
async function cached<T>(key: string, load: () => Promise<T>): Promise<T> {
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < TTL) return hit.data as T;
  const data = await load();
  cache.set(key, { at: Date.now(), data });
  return data;
}

const sell = (cost: number, markupPct: number) => Math.ceil(cost * (1 + markupPct / 100));

/** WhogoPay logo → absolute https URL (or null); v2 sends paths like /assets/bill-logos/… */
const logoUrl = (v: any): string | null => {
  const s = str(v);
  if (!s) return null;
  if (/^https:\/\//i.test(s)) return s;
  if (/^http:\/\//i.test(s)) return s.replace(/^http:/i, 'https:');
  if (s.startsWith('//')) return `https:${s}`;
  if (/^[\w./-]+\.(png|jpe?g|svg|webp|gif)$/i.test(s)) return `${WHOGOPAY_BASE}/${s.replace(/^\/+/, '')}`;
  return null;
};

const listOf = (r: any, key: string): any[] => (Array.isArray(r?.data?.[key]) ? r.data[key] : Array.isArray(r?.data) ? r.data : []);

type Network = { id: number; name: string; logo?: string | null };
// WhogoPay v2 fixed ids: 1 MTN, 2 GLO, 3 9MOBILE, 4 AIRTEL (refreshed from /networks when possible)
const FALLBACK_NETWORKS: Network[] = [
  { id: 1, name: 'MTN' },
  { id: 2, name: 'GLO' },
  { id: 3, name: '9MOBILE' },
  { id: 4, name: 'AIRTEL' },
];

async function rawNetworks(c: VtuConfig): Promise<Network[]> {
  return cached('networks', async () => {
    try {
      const r: any = await wgOk(c, 'GET', `${BILLS}/networks`);
      const list: Network[] = listOf(r, 'networks')
        .map((n: any) => ({ id: Number(n.network_id), name: str(n.network).toUpperCase(), logo: logoUrl(n.network_logo || n.logo_url) }))
        .filter((n: Network) => n.id > 0 && n.name);
      return list.length ? list : FALLBACK_NETWORKS;
    } catch (e) {
      if ((e as VtuError).code === 'UNAUTHORIZED') throw e;
      return FALLBACK_NETWORKS;
    }
  });
}

/** One catalogue plan (GET /plans), amount = what WhogoPay charges us */
type Plan = { code: string; systemCode: string; identity: string; name: string; cost: number; raw: any };

/** Every plan of a product type (all pages) */
async function rawPlans(c: VtuConfig, productType: 'DATA' | 'CABLE' | 'EDUCATION'): Promise<Plan[]> {
  return cached(`plans-${productType}`, async () => {
    const out: Plan[] = [];
    for (let page = 1; page <= 50; page++) {
      const r: any = await wgOk(c, 'GET', `${BILLS}/plans?product_type=${productType}&page=${page}&per_page=100`);
      for (const p of listOf(r, 'plans')) {
        const systemCode = str(p.system_code);
        const identity = str(p.identity_code);
        const code = str(p.package_id) || identity || systemCode;
        if (!code || !systemCode) continue;
        out.push({ code, systemCode, identity, name: str(p.product_name || p.plan_name || identity), cost: num(p.amount ?? p.price), raw: p });
      }
      if (!r?.data?.pagination?.has_next) break;
    }
    return out;
  });
}

/** Which of `names` a plan belongs to (by its own field, else by its codes / name) */
const ownerOf = (p: Plan, names: string[], field?: any) => {
  const f = str(field).toUpperCase();
  if (f && names.includes(f)) return f;
  const text = `${p.systemCode} ${p.identity} ${p.name}`.toUpperCase();
  return names.find((n) => new RegExp(`(^|[^A-Z0-9])${n.replace(/[^A-Z0-9]/g, '')}`).test(text.replace(/ETISALAT/g, '9MOBILE'))) || '';
};

type DataPlan = { code: string; systemCode: string; networkId: number; network: string; type: string; size: string; name: string; validity: string | null; cost: number };
async function rawDataPlans(c: VtuConfig): Promise<DataPlan[]> {
  return cached('data-plans', async () => {
    const [plans, nets] = await Promise.all([rawPlans(c, 'DATA'), rawNetworks(c)]);
    const names = nets.map((n) => n.name);
    return plans
      .map((p) => {
        const byId = nets.find((n) => n.id === Number(p.raw.network_id));
        const network = byId?.name || ownerOf(p, names, p.raw.network);
        const net = nets.find((n) => n.name === network);
        const size = p.raw.plan_size || p.raw.product_size || (p.name.match(/\d+(?:\.\d+)?\s?(?:GB|MB|TB)/i)?.[0] ?? '');
        return {
          code: p.code,
          systemCode: p.systemCode,
          networkId: net?.id || 0,
          network,
          type: str(p.raw.data_type || p.raw.plan_type),
          size: str(size),
          name: p.name,
          validity: str(p.raw.plan_validity || p.raw.validity) || validityOf(p.name),
          cost: p.cost,
        };
      })
      .filter((p) => p.code && p.networkId && p.cost > 0);
  });
}

type Disco = { code: string; name: string; logo: string | null };
async function rawDiscos(c: VtuConfig): Promise<Disco[]> {
  return cached('discos', async () => {
    const r: any = await wgOk(c, 'GET', `${BILLS}/discos`);
    return listOf(r, 'discos')
      .map((d: any) => ({ code: str(d.code).toUpperCase(), name: str(d.name || d.code), logo: logoUrl(d.logo_url || d.logo) }))
      .filter((d: Disco) => d.code);
  });
}

type Provider = { code: string; name: string; logo: string | null };
async function rawProviders(c: VtuConfig, productType: 'CABLE' | 'BETTING'): Promise<Provider[]> {
  return cached(`providers-${productType}`, async () => {
    const r: any = await wgOk(c, 'GET', `${BILLS}/providers?product_type=${productType}`);
    return listOf(r, 'providers')
      .map((p: any) => ({ code: str(p.code).toUpperCase(), name: str(p.name || p.code), logo: logoUrl(p.logo_url || p.logo) }))
      .filter((p: Provider) => p.code);
  });
}

type CablePlan = { code: string; systemCode: string; cable: string; name: string; validity: string; cost: number };
async function rawCablePlans(c: VtuConfig): Promise<CablePlan[]> {
  return cached('cable-plans', async () => {
    const [plans, providers] = await Promise.all([rawPlans(c, 'CABLE'), rawProviders(c, 'CABLE').catch(() => [] as Provider[])]);
    const names = [...new Set([...providers.map((p) => p.code), ...CABLES.map((x) => x.key)])];
    return plans
      .map((p) => ({
        code: p.code,
        systemCode: p.systemCode,
        cable: ownerOf(p, names, p.raw.network || p.raw.provider),
        name: p.name,
        validity: str(p.raw.plan_validity || p.raw.validity) || validityOf(p.name) || '1 month',
        cost: p.cost,
      }))
      .filter((p) => p.cable && p.cost > 0);
  });
}

type ExamPlan = { code: string; systemCode: string; examType: string; name: string; cost: number };
async function rawExams(c: VtuConfig): Promise<ExamPlan[]> {
  return cached('exams', async () =>
    (await rawPlans(c, 'EDUCATION'))
      .map((p) => ({
        code: p.code,
        systemCode: p.systemCode,
        examType: str(p.raw.exam_type || p.raw.network || p.identity.split('-')[0] || p.name.split(/\s+/)[0]).toUpperCase(),
        name: p.name,
        cost: p.cost,
      }))
      .filter((p) => p.cost > 0)
  );
}

export const CABLES = [
  { key: 'DSTV', name: 'DStv' },
  { key: 'GOTV', name: 'GOtv' },
  { key: 'STARTIMES', name: 'StarTimes' },
] as const;

/* ------------------------------ price list (vtu_items) ------------------------------ */

export type ItemKind = 'airtime' | 'data' | 'cable' | 'cable_plan' | 'electricity' | 'exam' | 'betting';
export const ITEM_KINDS: ItemKind[] = ['airtime', 'data', 'cable', 'cable_plan', 'electricity', 'exam', 'betting'];
const PCT_KINDS = new Set<ItemKind>(['airtime', 'electricity', 'betting']);
const PLAN_KINDS = new Set<ItemKind>(['data', 'cable_plan', 'exam']);
const DEFAULT_RANGE: Record<string, [number, number]> = { airtime: [50, 50000], electricity: [500, 500000], betting: [100, 500000] };

export interface VtuItem {
  id: number;
  kind: ItemKind;
  parent: string;
  code: string;
  /** WhogoPay v2 system_code for this plan (data / cable_plan / exam) */
  systemCode: string | null;
  name: string;
  logo: string | null;
  planType: string | null;
  size: string | null;
  validity: string | null;
  period: string | null;
  price: number | null;
  cost: number | null;
  discountPct: number | null;
  costPct: number | null;
  fee: number;
  min: number | null;
  max: number | null;
  enabled: boolean;
  available: boolean;
  sort: number;
}

const numOrNull = (v: any) => (v === null || v === undefined || v === '' ? null : Number(v));
function rowToItem(r: any): VtuItem {
  return {
    id: Number(r.id),
    kind: r.kind,
    parent: r.parent || '',
    code: r.code,
    systemCode: r.system_code || null,
    name: r.name,
    logo: r.logo || null,
    planType: r.plan_type || null,
    size: r.size || null,
    validity: r.validity || null,
    period: r.period || null,
    price: numOrNull(r.price),
    cost: numOrNull(r.cost),
    discountPct: numOrNull(r.discount_pct),
    costPct: numOrNull(r.cost_pct),
    fee: Number(r.fee) || 0,
    min: numOrNull(r.min_amount),
    max: numOrNull(r.max_amount),
    enabled: !!Number(r.enabled),
    available: !!Number(r.available),
    sort: Number(r.sort) || 0,
  };
}

async function items(kind: ItemKind, opts: { parent?: string; live?: boolean } = {}): Promise<VtuItem[]> {
  await ensureVtuTables();
  const where = ['kind = ?'];
  const args: any[] = [kind];
  if (opts.parent !== undefined) {
    where.push('parent = ?');
    args.push(opts.parent);
  }
  if (opts.live) where.push('enabled = 1 AND available = 1');
  const rows = await query<any>(`SELECT * FROM vtu_items WHERE ${where.join(' AND ')} ORDER BY sort ASC, price IS NULL, price ASC, name ASC`, args);
  return rows.map(rowToItem);
}

async function liveItem(kind: ItemKind, code: string, parent?: string): Promise<VtuItem | null> {
  await ensureVtuTables();
  const r = await queryRow<any>(
    `SELECT * FROM vtu_items WHERE kind = ? AND code = ? ${parent !== undefined ? 'AND parent = ?' : ''} AND enabled = 1 AND available = 1 LIMIT 1`,
    parent !== undefined ? [kind, code, parent] : [kind, code]
  );
  return r ? rowToItem(r) : null;
}

/** What the user pays for an amount service (airtime / electricity / betting) */
export const amountCharge = (it: Pick<VtuItem, 'discountPct' | 'fee'>, amount: number) =>
  Math.max(1, Math.ceil(amount * (Number(it.discountPct ?? 100) / 100) + (Number(it.fee) || 0)));
const amountCost = (it: Pick<VtuItem, 'costPct'>, amount: number) => round2(amount * (Number(it.costPct ?? 100) / 100));
const rangeOf = (it: VtuItem): [number, number] => {
  const [dmin, dmax] = DEFAULT_RANGE[it.kind] || [1, 500000];
  return [it.min ?? dmin, it.max ?? dmax];
};

/* ---- import from WhogoPay (adds new items, refreshes names / logos / costs, keeps admin prices) ---- */

async function upsertItem(kind: ItemKind, parent: string, code: string, data: Record<string, any>, defaults: Record<string, any>) {
  const cur = await queryRow<any>('SELECT id FROM vtu_items WHERE kind = ? AND parent = ? AND code = ? LIMIT 1', [kind, parent, code]);
  if (cur) {
    const keys = Object.keys(data);
    if (keys.length) await execute(`UPDATE vtu_items SET ${keys.map((k) => `\`${k}\` = ?`).join(', ')}, available = 1 WHERE id = ?`, [...keys.map((k) => data[k]), cur.id]);
    return 'updated' as const;
  }
  const all = { ...defaults, ...data };
  const keys = Object.keys(all);
  await execute(`INSERT INTO vtu_items (kind, parent, code, ${keys.map((k) => `\`${k}\``).join(', ')}) VALUES (?, ?, ?, ${keys.map(() => '?').join(', ')})`, [kind, parent, code, ...keys.map((k) => all[k])]);
  return 'added' as const;
}

const validityOf = (text: string) => {
  const m = text.match(/(\d+)\s*(day|days|month|months|week|weeks|hrs?|hours?)/i);
  return m ? `${m[1]} ${m[2].toLowerCase().replace(/^hrs?$/, 'hours')}` : null;
};

export async function syncVtuItems(only?: ItemKind) {
  const c = await getVtuConfig();
  if (!credentialsReady(c)) throw new VtuError('Add the WhogoPay API credentials first.');
  clearCatalogCache();
  await ensureVtuTables();
  const m = c.markups; // only used as the starting price for items that are new
  const out: Record<string, { added: number; updated: number; error?: string }> = {};
  const run = async (kind: string, fn: () => Promise<void>) => {
    if (only && only !== kind && !(only === 'cable_plan' && kind === 'cable')) return;
    out[kind] = { added: 0, updated: 0 };
    try {
      await fn();
    } catch (e: any) {
      out[kind].error = e?.message || 'Failed';
    }
  };
  const count = (kind: string, r: 'added' | 'updated') => (out[kind][r] += 1);
  /** hide what WhogoPay no longer lists (upsert sets available = 1 again) */
  const hideAll = (kind: ItemKind) => execute('UPDATE vtu_items SET available = 0 WHERE kind = ?', [kind]);

  await run('airtime', async () => {
    const nets = await rawNetworks(c);
    await hideAll('airtime');
    for (const n of nets) {
      count('airtime', await upsertItem('airtime', '', String(n.id), { name: prettyNet(n.name), logo: n.logo || null }, { discount_pct: 100 + m.airtime, cost_pct: 100, min_amount: 50, max_amount: 50000 }));
    }
  });
  await run('data', async () => {
    const plans = await rawDataPlans(c);
    if (!plans.length) throw new Error('WhogoPay returned no data plans');
    await hideAll('data');
    for (const p of plans) {
      count(
        'data',
        await upsertItem(
          'data',
          String(p.networkId),
          p.code,
          { system_code: p.systemCode, name: p.name || `${prettyNet(p.network)} ${p.size}`.trim(), plan_type: p.type || null, size: p.size || null, cost: p.cost },
          { price: sell(p.cost, m.data), validity: p.validity || '30 days' }
        )
      );
    }
  });
  await run('electricity', async () => {
    const list = await rawDiscos(c);
    await hideAll('electricity');
    for (const d of list) {
      count('electricity', await upsertItem('electricity', '', d.code, { name: d.name, logo: d.logo }, { discount_pct: 100 + m.electricity, cost_pct: 100, min_amount: 500, max_amount: 500000 }));
    }
  });
  await run('exam', async () => {
    const list = await rawExams(c);
    await hideAll('exam');
    for (const x of list) {
      count('exam', await upsertItem('exam', '', x.code, { system_code: x.systemCode, name: x.name, plan_type: x.examType, cost: x.cost }, { price: sell(x.cost, m.exam) }));
    }
  });
  await run('betting', async () => {
    const list = await rawProviders(c, 'BETTING');
    await hideAll('betting');
    for (const b of list) {
      count('betting', await upsertItem('betting', '', b.code, { name: b.name, logo: b.logo }, { discount_pct: 100 + m.betting, cost_pct: 100, min_amount: 100, max_amount: 500000 }));
    }
  });
  await run('cable', async () => {
    // providers and their bouquets both come from WhogoPay's catalogue now
    const [providers, plans] = await Promise.all([rawProviders(c, 'CABLE').catch(() => [] as Provider[]), rawCablePlans(c)]);
    const list = providers.length ? providers : CABLES.map((x) => ({ code: x.key, name: x.name, logo: null }));
    await hideAll('cable');
    await hideAll('cable_plan');
    for (const [i, cb] of list.entries()) count('cable', await upsertItem('cable', '', cb.code, { name: cb.name, ...(cb.logo ? { logo: cb.logo } : {}) }, { sort: i }));
    for (const p of plans) {
      count(
        'cable',
        await upsertItem('cable_plan', p.cable, p.code, { system_code: p.systemCode, name: p.name, cost: p.cost, validity: p.validity }, { price: sell(p.cost, m.cable), period: '1' })
      );
    }
  });
  return out;
}

/** Bouquets now come from WhogoPay's catalogue: refreshes the cable lists (no smartcard needed) */
export async function importCablePlans(cableRaw: any, _iucRaw?: any) {
  const cable = str(cableRaw).toUpperCase();
  const r = await syncVtuItems('cable');
  if (r.cable?.error) throw new VtuError(r.cable.error, 502);
  const n = await queryRow<any>(`SELECT COUNT(*) AS n FROM vtu_items WHERE kind = 'cable_plan' AND parent = ? AND available = 1`, [cable]);
  return { added: r.cable?.added || 0, updated: r.cable?.updated || 0, total: Number(n?.n || 0) };
}

/** Makes sure there is a price list the first time bills are used */
async function ensureSeeded(c: VtuConfig) {
  await ensureVtuTables();
  const r = await queryRow<any>('SELECT COUNT(*) AS n FROM vtu_items');
  if (Number(r?.n || 0) > 0 || !credentialsReady(c)) return;
  try {
    await syncVtuItems();
  } catch (e) {
    console.error('[VTU seed]', (e as Error).message);
  }
}

/* ---- admin: price list ---- */

export async function adminListItems(kind: ItemKind, parent?: string) {
  if (!ITEM_KINDS.includes(kind)) throw new VtuError('Unknown list.');
  await ensureSeeded(await getVtuConfig());
  const list = await items(kind, parent ? { parent } : {});
  if (kind === 'cable') {
    const counts = await query<any>(`SELECT parent, COUNT(*) AS n FROM vtu_items WHERE kind = 'cable_plan' GROUP BY parent`);
    const map = new Map(counts.map((x: any) => [x.parent, Number(x.n)]));
    return list.map((it) => ({ ...it, plans: map.get(it.code) || 0 }));
  }
  if (kind === 'data') {
    const nets = await items('airtime');
    const name = new Map(nets.map((n) => [n.code, n.name]));
    return list.map((it) => ({ ...it, network: name.get(it.parent) || it.parent }));
  }
  return list;
}

const money = (v: any, label: string, allowNull = false) => {
  if ((v === null || v === undefined || v === '') && allowNull) return null;
  const n = Number(v);
  if (!Number.isFinite(n) || n < 0 || n > 10_000_000) throw new VtuError(`${label} must be a number of 0 or more.`);
  return round2(n);
};
const pct = (v: any, label: string) => {
  const n = Number(v);
  if (!Number.isFinite(n) || n <= 0 || n > 200) throw new VtuError(`${label} must be between 0 and 200%.`);
  return round2(n);
};

export async function adminSaveItem(input: any) {
  await ensureVtuTables();
  const id = Number(input.id) || 0;
  const existing = id ? await queryRow<any>('SELECT * FROM vtu_items WHERE id = ?', [id]) : null;
  if (id && !existing) throw new VtuError('Item not found.', 404);
  const kind = (existing?.kind || str(input.kind)) as ItemKind;
  if (!ITEM_KINDS.includes(kind)) throw new VtuError('Unknown list.');

  const f: Record<string, any> = {};
  if (input.name !== undefined) {
    const n = str(input.name).slice(0, 160);
    if (!n) throw new VtuError('Enter a name.');
    f.name = n;
  }
  if (input.validity !== undefined) f.validity = str(input.validity).slice(0, 40) || null;
  if (input.planType !== undefined) f.plan_type = str(input.planType).slice(0, 40) || null;
  if (input.systemCode !== undefined) f.system_code = str(input.systemCode).slice(0, 80) || null;
  if (input.logo !== undefined) f.logo = logoUrl(input.logo);
  if (input.enabled !== undefined) f.enabled = input.enabled ? 1 : 0;
  if (input.sort !== undefined) f.sort = Math.floor(Number(input.sort)) || 0;
  if (input.period !== undefined) f.period = str(input.period).slice(0, 10) || '1';
  if (PCT_KINDS.has(kind)) {
    if (input.discountPct !== undefined) f.discount_pct = pct(input.discountPct, 'Discount');
    if (input.costPct !== undefined) f.cost_pct = pct(input.costPct, 'Cost');
    if (input.fee !== undefined) f.fee = money(input.fee, 'Fee');
    if (input.min !== undefined) f.min_amount = money(input.min, 'Min');
    if (input.max !== undefined) f.max_amount = money(input.max, 'Max');
    const min = f.min_amount ?? numOrNull(existing?.min_amount);
    const max = f.max_amount ?? numOrNull(existing?.max_amount);
    if (min !== null && max !== null && min > max) throw new VtuError('Min cannot be more than Max.');
  }
  if (PLAN_KINDS.has(kind)) {
    if (input.price !== undefined) f.price = money(input.price, 'Price');
    if (input.cost !== undefined) f.cost = money(input.cost, 'Cost');
    if (!id && !(Number(f.price) > 0)) throw new VtuError('Enter the selling price.');
  }

  if (id) {
    const keys = Object.keys(f);
    if (keys.length) await execute(`UPDATE vtu_items SET ${keys.map((k) => `\`${k}\` = ?`).join(', ')} WHERE id = ?`, [...keys.map((k) => f[k]), id]);
    clearCatalogCache();
    return rowToItem(await queryRow<any>('SELECT * FROM vtu_items WHERE id = ?', [id]));
  }

  // new item
  const code = str(input.code).slice(0, 60);
  if (!code) throw new VtuError('Enter the WhogoPay code.');
  let parent = '';
  if (kind === 'data') {
    parent = String(Number(input.parent) || '');
    if (!parent) throw new VtuError('Choose the network.');
  } else if (kind === 'cable_plan') {
    parent = str(input.parent).toUpperCase();
    if (!CABLES.some((x) => x.key === parent) && !(await queryRow<any>(`SELECT id FROM vtu_items WHERE kind = 'cable' AND code = ?`, [parent]))) {
      throw new VtuError('Choose the TV provider.');
    }
  }
  if (!f.name) throw new VtuError('Enter a name.');
  const dup = await queryRow<any>('SELECT id FROM vtu_items WHERE kind = ? AND parent = ? AND code = ?', [kind, parent, code]);
  if (dup) throw new VtuError('An item with this code already exists.', 409);
  const defaults: Record<string, any> = PCT_KINDS.has(kind)
    ? { discount_pct: 100, cost_pct: 100, min_amount: DEFAULT_RANGE[kind][0], max_amount: DEFAULT_RANGE[kind][1] }
    : kind === 'cable_plan'
    ? { period: '1' }
    : {};
  const all = { ...defaults, ...f };
  const keys = Object.keys(all);
  const ins = await execute(`INSERT INTO vtu_items (kind, parent, code, ${keys.map((k) => `\`${k}\``).join(', ')}) VALUES (?, ?, ?, ${keys.map(() => '?').join(', ')})`, [kind, parent, code, ...keys.map((k) => all[k])]);
  clearCatalogCache();
  return rowToItem(await queryRow<any>('SELECT * FROM vtu_items WHERE id = ?', [ins.insertId]));
}

export async function adminDeleteItem(id: number) {
  await ensureVtuTables();
  const it = await queryRow<any>('SELECT kind, code FROM vtu_items WHERE id = ?', [id]);
  if (!it) throw new VtuError('Item not found.', 404);
  await execute('DELETE FROM vtu_items WHERE id = ?', [id]);
  if (it.kind === 'cable') await execute(`DELETE FROM vtu_items WHERE kind = 'cable_plan' AND parent = ?`, [it.code]);
  if (it.kind === 'airtime') await execute(`DELETE FROM vtu_items WHERE kind = 'data' AND parent = ?`, [it.code]);
}

/** Same change for every row in a list (e.g. all networks to 98% discount) */
export async function adminBulkItems(kindRaw: any, input: any) {
  const kind = str(kindRaw) as ItemKind;
  if (!ITEM_KINDS.includes(kind)) throw new VtuError('Unknown list.');
  const f: Record<string, any> = {};
  if (input.enabled !== undefined) f.enabled = input.enabled ? 1 : 0;
  if (PCT_KINDS.has(kind)) {
    if (input.discountPct !== undefined && input.discountPct !== '') f.discount_pct = pct(input.discountPct, 'Discount');
    if (input.costPct !== undefined && input.costPct !== '') f.cost_pct = pct(input.costPct, 'Cost');
    if (input.fee !== undefined && input.fee !== '') f.fee = money(input.fee, 'Fee');
  }
  const keys = Object.keys(f);
  let changed = 0;
  if (keys.length) {
    const r = await execute(`UPDATE vtu_items SET ${keys.map((k) => `\`${k}\` = ?`).join(', ')} WHERE kind = ?${input.parent ? ' AND parent = ?' : ''}`, [
      ...keys.map((k) => f[k]),
      kind,
      ...(input.parent ? [String(input.parent)] : []),
    ]);
    changed = r.affectedRows;
  }
  // Fixed prices: profit in ₦ on top of cost (e.g. cost + 20)
  if (PLAN_KINDS.has(kind) && input.profit !== undefined && input.profit !== '') {
    const p = money(input.profit, 'Profit');
    const r = await execute(`UPDATE vtu_items SET price = COALESCE(cost, 0) + ? WHERE kind = ? AND cost IS NOT NULL${input.parent ? ' AND parent = ?' : ''}`, [
      p,
      kind,
      ...(input.parent ? [String(input.parent)] : []),
    ]);
    changed = Math.max(changed, r.affectedRows);
  }
  clearCatalogCache();
  return { changed };
}

/* ---- what the Pay Bills page needs for one tab (prices from the admin price list) ---- */

export async function getVtuCatalog(type: VtuType) {
  const c = await getVtuConfig();
  if (!c.enabled || !credentialsReady(c)) return { enabled: false };
  await ensureSeeded(c);
  const amountProvider = (it: VtuItem) => {
    const [min, max] = rangeOf(it);
    return { discount: it.discountPct ?? 100, fee: it.fee, min, max };
  };
  switch (type) {
    case 'airtime': {
      const nets = await items('airtime', { live: true });
      return {
        enabled: true,
        min: Math.min(...nets.map((n) => rangeOf(n)[0]), 50),
        max: Math.max(...nets.map((n) => rangeOf(n)[1]), 0) || 50000,
        networks: nets.map((n) => ({ id: Number(n.code), name: n.name, logo: n.logo, ...amountProvider(n) })),
      };
    }
    case 'data': {
      const [nets, plans] = await Promise.all([items('airtime', { live: true }), items('data', { live: true })]);
      const netIds = new Set(nets.map((n) => n.code));
      const usable = plans.filter((p) => netIds.has(p.parent) && Number(p.price) > 0);
      const withPlans = new Set(usable.map((p) => p.parent));
      return {
        enabled: true,
        networks: nets.filter((n) => withPlans.has(n.code)).map((n) => ({ id: Number(n.code), name: n.name, logo: n.logo })),
        plans: usable.map((p) => ({
          id: p.code,
          networkId: Number(p.parent),
          network: nets.find((n) => n.code === p.parent)?.name || '',
          type: p.planType || '',
          size: p.size || '',
          name: p.name,
          validity: p.validity,
          price: Number(p.price),
        })),
      };
    }
    case 'cable': {
      const [cables, plans] = await Promise.all([items('cable', { live: true }), items('cable_plan', { live: true })]);
      return {
        enabled: true,
        providers: cables
          .filter((cb) => plans.some((p) => p.parent === cb.code))
          .map((cb) => ({ key: cb.code, name: cb.name, logo: cb.logo, plans: plans.filter((p) => p.parent === cb.code).length })),
      };
    }
    case 'electricity': {
      const d = await items('electricity', { live: true });
      return { enabled: true, min: 500, max: 500000, discos: d.map((x) => ({ code: x.code, name: x.name, logo: x.logo, ...amountProvider(x) })) };
    }
    case 'exam': {
      const ex = await items('exam', { live: true });
      return {
        enabled: true,
        maxQty: 10,
        exams: ex.filter((x) => Number(x.price) > 0).map((x) => ({ id: x.code, name: x.name, price: Number(x.price), available: null })),
      };
    }
    case 'betting': {
      const b = await items('betting', { live: true });
      return { enabled: true, min: 100, max: 500000, bookmakers: b.map((x) => ({ id: x.code, name: x.name, logo: x.logo, ...amountProvider(x) })) };
    }
  }
}

/* ------------------------------ customer checks ------------------------------ */

const digits = (s: any) => String(s ?? '').replace(/\D/g, '');
const normalPhone = (s: any) => {
  let d = digits(s);
  if (d.startsWith('234') && d.length === 13) d = `0${d.slice(3)}`;
  return d;
};
const newRequestId = () => `TRV${Date.now()}${crypto.randomBytes(4).toString('hex')}`.toUpperCase();

export async function validateMeter(input: { disco: any; meterNumber: any; meterType: any }) {
  const c = await requireKey();
  const disco = str(input.disco).toUpperCase();
  const meter = digits(input.meterNumber);
  const meterType = lower(input.meterType) === 'postpaid' ? 'postpaid' : 'prepaid';
  if (!(await liveItem('electricity', disco))) throw new VtuError('Choose your electricity company.');
  if (!/^\d{6,15}$/.test(meter)) throw new VtuError('Enter a valid meter number.');
  const r: any = await wgOk(c, 'POST', `${BILLS}/validate-meter`, { meter_number: meter, disco_code: disco, meter_type: meterType }, 'We could not find that meter.');
  const name = str(r?.data?.customer_name);
  if (!name) throw new VtuError('We could not find that meter. Check the number and company.', 404);
  return { name, address: str(r?.data?.customer_address) || null, minimumPayable: num(r?.data?.minimum_payable) || null, outstanding: num(r?.data?.outstanding_amount) || 0 };
}

async function lookupSmartcard(c: VtuConfig, cable: string, card: string) {
  const r: any = await wgOk(c, 'POST', `${BILLS}/validate-iuc`, { smartcard_number: card, provider_code: cable }, 'We could not find that smartcard.');
  const name = str(r?.data?.customer_name);
  if (!name) throw new VtuError('We could not find that smartcard. Check the number and provider.', 404);
  return { name };
}

export async function validateIuc(input: { cable: any; iuc: any }) {
  const c = await requireKey();
  const cable = str(input.cable).toUpperCase();
  const iuc = digits(input.iuc);
  if (!/^\d{6,15}$/.test(iuc)) throw new VtuError('Enter a valid smartcard / IUC number.');
  if (!(await liveItem('cable', cable))) throw new VtuError('Choose your TV provider.');
  const r = await lookupSmartcard(c, cable, iuc);
  const plans = await items('cable_plan', { parent: cable, live: true });
  return {
    name: r.name,
    plans: plans.filter((p) => Number(p.price) > 0).map((p) => ({ id: p.code, name: p.name, price: Number(p.price), validity: p.validity })),
  };
}

async function lookupBetting(c: VtuConfig, platform: string, customerId: string) {
  const r: any = await wgOk(c, 'POST', `${BILLS}/validate-betting`, { customer_id: customerId, platform }, 'We could not find that betting account.');
  const name = str(r?.data?.customer_name);
  if (!name) throw new VtuError('We could not find that betting account. Check the ID and platform.', 404);
  return { name, min: num(r?.data?.minimum) || 100 };
}

export async function validateBetting(input: { bookmaker: any; customerId: any }) {
  const c = await requireKey();
  const it = await liveItem('betting', str(input.bookmaker));
  const customerId = str(input.customerId);
  if (!it) throw new VtuError('Choose your betting platform.');
  if (!/^[A-Za-z0-9_\-.@]{3,40}$/.test(customerId)) throw new VtuError('Enter a valid betting user ID.');
  const r = await lookupBetting(c, it.code, customerId);
  return { name: r.name, min: r.min };
}

/** WhogoPay asks for this before every airtime / data purchase: is the number valid, and which network is it really on */
async function checkPhone(c: VtuConfig, productType: 'AIRTIME' | 'DATA', phone: string): Promise<{ networkId: number | null }> {
  try {
    const r: any = await wgOk(c, 'POST', `${BILLS}/validate-phone`, { product_type: productType, phone }, 'Enter a valid phone number.');
    if (r?.data?.valid === false) throw new VtuError('Enter a valid phone number.');
    return { networkId: Number(r?.data?.network_id) || null };
  } catch (e: any) {
    if (e instanceof VtuError && (e.code === 'PHONE_INVALID' || e.code === 'PHONE_REQUIRED' || e.message === 'Enter a valid phone number.')) throw e;
    return { networkId: null }; // lookup trouble must not block the purchase; WhogoPay validates again
  }
}

/* ------------------------------ wallet ------------------------------ */

const EARNING_TYPE: Record<VtuType, string> = {
  airtime: 'Airtime Purchase',
  data: 'Data Purchase',
  cable: 'Cable TV Payment',
  electricity: 'Electricity Payment',
  exam: 'Exam PIN Purchase',
  betting: 'Betting Top-up',
};

async function addEarning(conn: PoolConnection, username: string, type: string, amount: number, description: string, reference: string) {
  await conn.execute(
    'INSERT INTO userearnings (username, type, amount, description, is_read, reference, time, date) VALUES (?, ?, ?, ?, 0, ?, ?, ?)',
    [username, type, amount.toFixed(2), description.slice(0, 255), reference, timeStr(), nowSql()]
  );
}

async function refundVtu(orderId: number, status: VtuStatus, reason: string): Promise<boolean> {
  return withTransaction(async (conn) => {
    const [rows] = await conn.execute<any[]>('SELECT * FROM vtu_orders WHERE id = ? FOR UPDATE', [orderId]);
    const o = (rows as any[])[0];
    if (!o || Number(o.refunded)) return false;
    const amt = round2(Number(o.charge));
    await conn.execute('UPDATE vtu_orders SET refunded = 1, refund_amount = ?, status = ?, error = COALESCE(error, ?) WHERE id = ?', [
      amt,
      status,
      reason.slice(0, 255),
      orderId,
    ]);
    if (amt > 0) {
      await conn.execute('UPDATE users SET funds = funds + ? WHERE username = ?', [amt, o.username]);
      await addEarning(conn, o.username, 'Refund', amt, `Refund · ${o.item_name}`, vtuRef(o.id));
    }
    return true;
  });
}

/* ------------------------------ buying ------------------------------ */

type ProductType = 'AIRTIME' | 'DATA' | 'CABLE' | 'ELECTRICITY' | 'BETTING' | 'EDUCATION';

interface Quote {
  type: VtuType;
  provider: string;
  providerCode: string;
  target: string;
  meterType: string | null;
  planCode: string | null;
  itemName: string;
  quantity: number;
  face: number;
  charge: number;
  cost: number; // estimate; replaced by the total WhogoPay reports
  customerName: string | null;
  /** WhogoPay v2 purchase body (our reference is added when sending) */
  purchase: { product_type: ProductType; system_code: string; product_config: Record<string, any> };
}

async function quote(c: VtuConfig, input: any): Promise<Quote> {
  const type = String(input.type || '') as VtuType;
  if (!VTU_TYPES.includes(type)) throw new VtuError('Choose what you want to pay for.');
  await ensureSeeded(c);

  if (type === 'airtime' || type === 'data') {
    const phone = normalPhone(input.phone);
    if (!/^0[789][01]\d{8}$/.test(phone)) throw new VtuError('Enter a valid 11-digit Nigerian phone number.');
    const netItem = await liveItem('airtime', String(Number(input.network)));
    if (!netItem) throw new VtuError('Choose a network.');
    // WhogoPay's own network name (MTN, GLO, 9MOBILE, AIRTEL)
    const wgName = (await rawNetworks(c).catch(() => FALLBACK_NETWORKS)).find((n) => n.id === Number(netItem.code))?.name || netItem.name.toUpperCase();
    const net = { id: Number(netItem.code), name: netItem.name };
    const detected = await checkPhone(c, type === 'airtime' ? 'AIRTIME' : 'DATA', phone);
    const ported = detected.networkId !== null && detected.networkId !== net.id;
    if (type === 'airtime') {
      const amount = Math.floor(Number(input.amount));
      const [min, max] = rangeOf(netItem);
      if (!(amount >= min && amount <= max)) throw new VtuError(`Airtime amount must be between ₦${min.toLocaleString()} and ₦${max.toLocaleString()}.`);
      return {
        type, provider: net.name, providerCode: String(net.id), target: phone, meterType: null, planCode: null,
        itemName: `${net.name} airtime ₦${amount.toLocaleString()} · ${phone}`, quantity: 1,
        face: amount, charge: amountCharge(netItem, amount), cost: amountCost(netItem, amount), customerName: null,
        purchase: {
          product_type: 'AIRTIME',
          system_code: wgName,
          product_config: { mobile_number: phone, network_id: net.id, network: wgName, amount: String(amount), ported_number: ported, airtime_type: 'VTU' },
        },
      };
    }
    const planItem = await liveItem('data', str(input.planId), String(net.id));
    if (!planItem || !(Number(planItem.price) > 0)) throw new VtuError('That data plan is no longer available. Pick another.', 404);
    // still in WhogoPay's catalogue, and never sold below what it costs us
    const live = (await rawDataPlans(c)).find((p) => p.code === planItem.code);
    if (!live || live.networkId !== net.id) throw new VtuError('That data plan is no longer available. Pick another.', 404);
    if (live.cost > Number(planItem.price)) {
      console.error('[VTU] data plan priced below cost', planItem.code, live.cost, planItem.price);
      throw new VtuError('This plan is being repriced. Please pick another plan for now.', 409);
    }
    return {
      type, provider: net.name, providerCode: String(net.id), target: phone, meterType: null, planCode: planItem.code,
      itemName: `${net.name} ${planItem.size || planItem.name}${planItem.planType ? ` (${planItem.planType})` : ''} · ${phone}`, quantity: 1,
      face: live.cost, charge: Number(planItem.price), cost: live.cost, customerName: null,
      purchase: {
        product_type: 'DATA',
        system_code: live.systemCode,
        product_config: {
          mobile_number: phone, network_id: net.id, network: wgName,
          plan_name: live.name, plan_type: live.type, plan_size: live.size, plan_validity: live.validity || '', ported_number: ported,
        },
      },
    };
  }

  if (type === 'cable') {
    const cable = str(input.cable).toUpperCase();
    const cableItem = await liveItem('cable', cable);
    if (!cableItem) throw new VtuError('Choose your TV provider.');
    const iuc = digits(input.iuc);
    if (!/^\d{6,15}$/.test(iuc)) throw new VtuError('Enter a valid smartcard / IUC number.');
    const planItem = await liveItem('cable_plan', str(input.planId), cable);
    if (!planItem || !(Number(planItem.price) > 0)) throw new VtuError('That bouquet is not available. Pick another.', 404);
    const live = (await rawCablePlans(c)).find((p) => p.code === planItem.code && p.cable === cable);
    if (!live) throw new VtuError('That bouquet is not available. Pick another.', 404);
    if (live.cost > Number(planItem.price)) {
      console.error('[VTU] cable plan priced below cost', cable, planItem.code, live.cost, planItem.price);
      throw new VtuError('This bouquet is being repriced. Please try again later.', 409);
    }
    const card = await lookupSmartcard(c, cable, iuc); // re-check the card on the server
    return {
      type, provider: cableItem.name, providerCode: cable, target: iuc, meterType: null, planCode: planItem.code,
      itemName: `${cableItem.name} ${planItem.name} · ${iuc}`, quantity: 1, face: live.cost, charge: Number(planItem.price), cost: live.cost,
      customerName: card.name,
      purchase: {
        product_type: 'CABLE',
        system_code: live.systemCode,
        product_config: { network: cable, plan_name: live.name, plan_validity: live.validity, smartcard: iuc },
      },
    };
  }

  if (type === 'electricity') {
    const meter = digits(input.meterNumber);
    const meterType = lower(input.meterType) === 'postpaid' ? 'postpaid' : 'prepaid';
    if (!/^\d{6,15}$/.test(meter)) throw new VtuError('Enter a valid meter number.');
    const amount = Math.floor(Number(input.amount));
    const dItem = await liveItem('electricity', str(input.disco).toUpperCase());
    if (!dItem) throw new VtuError('Choose your electricity company.');
    const [emin, emax] = rangeOf(dItem);
    if (!(amount >= emin && amount <= emax)) throw new VtuError(`Electricity amount must be between ₦${emin.toLocaleString()} and ₦${emax.toLocaleString()}.`);
    return {
      type, provider: dItem.name, providerCode: dItem.code, target: meter, meterType, planCode: null,
      itemName: `${dItem.code} ${meterType} ₦${amount.toLocaleString()} · ${meter}`, quantity: 1,
      face: amount, charge: amountCharge(dItem, amount), cost: amountCost(dItem, amount), customerName: str(input.customerName).slice(0, 160) || null,
      purchase: {
        product_type: 'ELECTRICITY',
        system_code: dItem.code,
        product_config: { meter_number: meter, meter_type: meterType, disco: dItem.code, amount: String(amount) },
      },
    };
  }

  if (type === 'betting') {
    const bItem = await liveItem('betting', str(input.bookmaker));
    if (!bItem) throw new VtuError('Choose your betting platform.');
    const customerId = str(input.customerId);
    if (!/^[A-Za-z0-9_\-.@]{3,40}$/.test(customerId)) throw new VtuError('Enter a valid betting user ID.');
    const amount = Math.floor(Number(input.amount));
    const acct = await lookupBetting(c, bItem.code, customerId);
    const [bmin, bmax] = rangeOf(bItem);
    const lo = Math.max(bmin, acct.min);
    if (!(amount >= lo && amount <= bmax)) throw new VtuError(`Amount must be between ₦${lo.toLocaleString()} and ₦${bmax.toLocaleString()}.`);
    return {
      type, provider: bItem.name, providerCode: bItem.code, target: customerId, meterType: null, planCode: null,
      itemName: `${bItem.name} top-up ₦${amount.toLocaleString()} · ${customerId}`, quantity: 1,
      face: amount, charge: amountCharge(bItem, amount), cost: amountCost(bItem, amount), customerName: acct.name,
      purchase: {
        product_type: 'BETTING',
        system_code: bItem.code,
        product_config: { customer_id: customerId, amount: String(amount), platform: bItem.code },
      },
    };
  }

  // exam PINs (WAEC, NECO, … from WhogoPay's EDUCATION plans)
  const exItem = await liveItem('exam', str(input.examId));
  if (!exItem || !(Number(exItem.price) > 0)) throw new VtuError('Choose an exam.');
  const live = (await rawExams(c)).find((x) => x.code === exItem.code);
  if (!live) throw new VtuError('These PINs are not available right now.', 503);
  if (live.cost > Number(exItem.price)) {
    console.error('[VTU] exam priced below cost', exItem.code, live.cost, exItem.price);
    throw new VtuError('These PINs are being repriced. Please try again later.', 409);
  }
  const qty = Math.floor(Number(input.quantity) || 1);
  if (qty < 1 || qty > 10) throw new VtuError('You can buy 1 to 10 PINs at a time.');
  const phone = normalPhone(input.phone);
  return {
    type, provider: live.examType || exItem.name, providerCode: exItem.code, target: '', meterType: null, planCode: exItem.code,
    itemName: `${exItem.name} PIN × ${qty}`, quantity: qty, face: live.cost * qty, charge: Number(exItem.price) * qty, cost: live.cost * qty,
    customerName: null,
    purchase: {
      product_type: 'EDUCATION',
      system_code: live.systemCode,
      product_config: { exam_type: live.examType, quantity: qty, ...(/^0\d{10}$/.test(phone) ? { phone } : {}) },
    },
  };
}

/* ---- reading WhogoPay purchase replies (shapes differ per service) ---- */

/** Walks the reply (including JSON-in-string fields) and returns values whose key matches */
function findValues(obj: any, keyRe: RegExp, depth = 0, out: any[] = []): any[] {
  if (depth > 6 || obj == null) return out;
  const o = parseMaybe(obj);
  if (Array.isArray(o)) {
    for (const x of o) findValues(x, keyRe, depth + 1, out);
  } else if (typeof o === 'object') {
    for (const [k, v] of Object.entries(o)) {
      if (keyRe.test(k) && v != null && typeof v !== 'object') out.push(v);
      findValues(v, keyRe, depth + 1, out);
    }
  }
  return out;
}

function extractToken(j: any): string | null {
  if (str(j?.data?.token)) return str(j.data.token).slice(0, 255);
  const v = findValues(j, /^(token|tokens|purchased_?token|meter_?token|std_?token|creditToken|mainToken|Token)$/i).map(str).find((s) => /\d{4}/.test(s));
  if (v) return v.slice(0, 255);
  // some providers put it only in the message: "Token: 1234-5678-…"
  const m = messageOf(j).match(/token[:\s-]*([\d\s-]{16,40})/i);
  return m ? m[1].trim() : null;
}

function extractPins(j: any): string[] {
  const direct = j?.data?.pins;
  if (Array.isArray(direct) && direct.length) {
    return direct
      .map((p: any) => (typeof p === 'object' && p ? [str(p.pin ?? p.code ?? p.value), p.serial ? `(Serial ${str(p.serial)})` : ''].filter(Boolean).join(' ') : str(p)))
      .filter(Boolean);
  }
  const out = new Set<string>();
  for (const v of findValues(j, /^(pin|pins|pin_?code|pinCode|serial_?pin|cards?)$/i)) {
    for (const s of String(v).split(/[\n,;|]+/)) if (/\d{4,}/.test(s)) out.add(s.trim());
  }
  // arrays of objects: [{ pin, serial }]
  const arrs = findValues(j, /^(serial|serialNumber|serial_no)$/i);
  if (arrs.length && out.size) {
    const pins = [...out];
    return pins.map((p, i) => (arrs[i] ? `${p} (Serial ${arrs[i]})` : p));
  }
  return [...out];
}

function extractRef(j: any): string | null {
  if (j?.data?.transaction_id !== undefined && j?.data?.transaction_id !== null) return str(j.data.transaction_id).slice(0, 120);
  const v = findValues(j, /^(ref|reference|TransRef|transId|trx|ext_ref|transaction_?id|paymentReference)$/i).map(str).find(Boolean);
  return v ? v.slice(0, 120) : null;
}

/** WhogoPay reports wallet before/after on some services — the difference is what it really charged us */
function extractCost(j: any): number | null {
  const total = num(j?.data?.total);
  if (total > 0) return round2(total); // v2: what WhogoPay took from our wallet (face - discount + charge)
  const c = j?.content;
  if (!c) return null;
  const before = num(c.previous_balance);
  const after = num(c.post_balance);
  const diff = round2(before - after);
  return before > 0 && diff > 0 ? diff : null;
}

function friendly(msg: string): string {
  if (!msg || /token|authori|api key|insufficient|balance|wallet|merchant/i.test(msg)) {
    return 'Bill payments are busy right now. You have not been charged — please try again shortly.';
  }
  return `${msg.replace(/[.\s]+$/, '')}. You have not been charged.`;
}

export async function purchaseVtu(username: string, input: any) {
  const c = await requireKey();
  const q = await quote(c, input);

  // Stop accidental double payments (double tap, retry after a slow response)
  const dup = await queryRow<any>(
    `SELECT id FROM vtu_orders WHERE username = ? AND type = ? AND target = ? AND charge = ? AND COALESCE(plan_code, '') = ?
       AND status IN ('processing','pending','completed','review') AND created_at > (NOW() - INTERVAL 90 SECOND) LIMIT 1`,
    [username, q.type, q.target, q.charge, q.planCode || '']
  );
  if (dup) throw new VtuError('You just made this same payment. Check Recent payments before trying again.', 409, 'DUPLICATE');

  const requestId = newRequestId();

  // 1. Charge wallet + save the order together
  const orderId = await withTransaction(async (conn) => {
    const [rows] = await conn.execute<any[]>('SELECT id, username, funds, status FROM users WHERE username = ? LIMIT 1 FOR UPDATE', [username]);
    const u = (rows as any[])[0];
    if (!u) throw new VtuError('Account not found.', 404);
    const st = lower(u.status);
    if (st === 'suspended' || st === 'banned') throw new VtuError('Your account cannot make payments right now. Contact support.', 403);
    if ((parseFloat(u.funds || '0') || 0) + 1e-9 < q.charge) throw new VtuError('Insufficient wallet balance. Please fund your wallet.', 402, 'NSF');
    await conn.execute('UPDATE users SET funds = funds - ? WHERE id = ?', [q.charge, u.id]);
    const [ins] = await conn.execute<any>(
      `INSERT INTO vtu_orders (user_id, username, type, provider, provider_code, target, meter_type, plan_code, item_name, quantity, face_amount, charge, cost, customer_name, request_id, status)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'processing')`,
      [u.id, username, q.type, q.provider.slice(0, 80), q.providerCode.slice(0, 40), q.target, q.meterType, q.planCode, q.itemName.slice(0, 255), q.quantity, q.face, q.charge, q.cost, q.customerName, requestId]
    );
    const id = Number(ins.insertId);
    await addEarning(conn, username, EARNING_TYPE[q.type], q.charge, q.itemName, vtuRef(id));
    return id;
  });

  // 2. Pay WhogoPay (our request_id is the reference = their idempotency key)
  const path = `${BILLS}/purchase`;
  const body = { reference: requestId, ...q.purchase };
  let r: WgReply;
  try {
    r = await wg(c, 'POST', path, body, 90000);
  } catch (err: any) {
    // timeout / network: we don't know if WhogoPay delivered → admin review
    await execute(`UPDATE vtu_orders SET status = 'review', error = ? WHERE id = ?`, [`${err?.code || 'NETWORK'}: ${err?.message || ''}`.slice(0, 255), orderId]);
    console.error('[VTU order needs review]', orderId, err?.code, err?.message);
    throw new VtuError('We could not confirm this payment with the provider. It is under review — if it did not go through, you will be refunded.', 502, 'REVIEW');
  }

  const v = verdict(r.json);
  const msg = codeText(r.json) || messageOf(r.json);
  const safeRaw = (r.json ? JSON.stringify(r.json) : r.text).slice(0, 4000);
  const token = q.type === 'electricity' ? extractToken(r.json) : null;
  const pins = q.type === 'exam' ? extractPins(r.json) : [];

  // Clear rejection (4xx/2xx with an error body) → nothing was delivered → refund now
  const definiteFail = v === 'fail' && r.http < 500 && r.http !== 408;
  if (definiteFail || r.http === 401 || r.http === 429) {
    await execute(`UPDATE vtu_orders SET raw = ?, error = ? WHERE id = ?`, [safeRaw, (msg || `HTTP ${r.http}`).slice(0, 255), orderId]);
    await refundVtu(orderId, 'failed', msg || `HTTP ${r.http}`);
    console.error('[VTU failed]', orderId, path, r.http, msg.slice(0, 200));
    throw new VtuError(friendly(msg), r.http === 401 || r.http === 429 || /token|authori|balance/i.test(msg) ? 503 : 400, 'FAILED');
  }

  const ok = r.http >= 200 && r.http < 300 && v === 'ok';
  const pending = r.http >= 200 && r.http < 300 && v === 'pending';
  const status: VtuStatus = ok ? 'completed' : pending ? 'pending' : 'review';
  await execute(
    `UPDATE vtu_orders SET provider_ref = ?, cost = COALESCE(?, cost), token = ?, pins = ?, raw = ?, status = ?, error = ? WHERE id = ?`,
    [
      extractRef(r.json),
      extractCost(r.json),
      token,
      pins.length ? JSON.stringify(pins) : null,
      safeRaw,
      status,
      status === 'review' ? `HTTP ${r.http}: ${msg || 'unclear reply'}`.slice(0, 255) : null,
      orderId,
    ]
  );
  if (status === 'review') {
    console.error('[VTU order needs review]', orderId, path, r.http, msg.slice(0, 200));
    throw new VtuError('We could not confirm this payment with the provider. It is under review — if it did not go through, you will be refunded.', 502, 'REVIEW');
  }
  return getVtuOrder(username, orderId);
}

/* ------------------------------ reading ------------------------------ */

export function publicVtuOrder(o: any) {
  let pins: string[] = [];
  try {
    pins = o.pins ? JSON.parse(o.pins) : [];
  } catch {}
  return {
    id: Number(o.id),
    ref: vtuRef(Number(o.id)),
    type: o.type as VtuType,
    provider: o.provider,
    target: o.target,
    meterType: o.meter_type || null,
    title: o.item_name,
    quantity: Number(o.quantity) || 1,
    faceAmount: Number(o.face_amount) || 0,
    amount: Number(o.charge) || 0,
    refundAmount: Number(o.refund_amount || 0),
    refunded: !!Number(o.refunded),
    status: o.status as VtuStatus,
    customerName: o.customer_name || null,
    token: o.token || null,
    pins,
    createdAt: o.created_at instanceof Date ? o.created_at.toISOString() : String(o.created_at),
  };
}

export async function getVtuOrder(username: string, id: number) {
  const o = await queryRow<any>('SELECT * FROM vtu_orders WHERE id = ? AND username = ?', [id, username]);
  if (!o) throw new VtuError('Payment not found.', 404);
  return publicVtuOrder(o);
}

export async function listVtuOrdersForUser(username: string, limit = 20) {
  await ensureVtuTables();
  const n = Math.min(Math.max(Math.floor(limit) || 20, 1), 100);
  const rows = await query<any>(`SELECT * FROM vtu_orders WHERE username = ? ORDER BY id DESC LIMIT ${n}`, [username]);
  return rows.map(publicVtuOrder);
}

/** Provider logo from the cached WhogoPay lists (no network call) */
function peekLogo(type: string, code: string | null | undefined): string | null {
  if (!code) return null;
  const get = (k: string) => (cache.get(k)?.data as any[] | undefined) || [];
  if (type === 'airtime' || type === 'data') return get('networks').find((n: any) => String(n.id) === String(code))?.logo || null;
  if (type === 'electricity') return get('discos').find((d: any) => d.code === code)?.logo || null;
  if (type === 'betting') return get('providers-BETTING').find((b: any) => b.code === code)?.logo || null;
  return null;
}

/** Bill payments in the same shape as shop orders, so My Orders can list them together */
export async function listVtuOrdersAsShop(username: string, limit = 100) {
  await ensureVtuTables();
  const n = Math.min(Math.max(Math.floor(limit) || 100, 1), 300);
  const rows = await query<any>(`SELECT * FROM vtu_orders WHERE username = ? ORDER BY id DESC LIMIT ${n}`, [username]);
  return rows.map((o: any) => {
    const p = publicVtuOrder(o);
    return {
      id: p.id,
      ref: p.ref,
      product: 'vtu' as const,
      vtuType: p.type,
      title: p.title,
      service: p.provider,
      provider: p.provider,
      logo: peekLogo(p.type, o.provider_code),
      quantity: p.quantity,
      link: null,
      phone: null,
      code: null,
      credentials: [] as string[],
      recipient: p.target || null,
      customerName: p.customerName,
      meterType: p.meterType,
      token: p.token,
      pins: p.pins,
      startCount: null,
      remains: null,
      delivered: null,
      amount: p.amount,
      refundAmount: p.refundAmount,
      refunded: p.refunded,
      status: p.status,
      createdAt: new Date(o.created_at).toISOString(),
      expiresAt: null,
      serverNow: new Date().toISOString(),
    };
  });
}

/** Counts for the user dashboard */
export async function vtuSummaryForUser(username: string) {
  await ensureVtuTables();
  const r = await queryRow<any>(
    `SELECT COUNT(*) total, COALESCE(SUM(status IN ('processing','pending','review')), 0) pending FROM vtu_orders WHERE username = ?`,
    [username]
  );
  return { total: Number(r?.total || 0), pending: Number(r?.pending || 0) };
}

/**
 * Public price list for /services/bills (no login). Only sell prices and logos —
 * never WhogoPay costs. Returns connected:false when bills are switched off.
 */
export async function getVtuPublicCatalog() {
  const c = await getVtuConfig();
  if (!c.enabled || !credentialsReady(c)) return { connected: false, items: [] as any[] };
  await ensureSeeded(c);
  const [nets, plans, discos, cables, cablePlans, exams, books] = await Promise.all([
    items('airtime', { live: true }),
    items('data', { live: true }),
    items('electricity', { live: true }),
    items('cable', { live: true }),
    items('cable_plan', { live: true }),
    items('exam', { live: true }),
    items('betting', { live: true }),
  ]);
  const out: any[] = [];
  const amount = (it: VtuItem) => {
    const [min, max] = rangeOf(it);
    return { price: null, discount: it.discountPct ?? 100, fee: it.fee, min, max };
  };
  for (const n of nets) out.push({ id: `AIR-${n.code}`, category: 'airtime', provider: n.name, logo: n.logo, name: `${n.name} Airtime`, ...amount(n) });
  for (const p of plans) {
    const net = nets.find((n) => n.code === p.parent);
    if (!net || !(Number(p.price) > 0)) continue;
    out.push({ id: p.code, category: 'data', provider: net.name, logo: net.logo, name: p.name, detail: [p.planType, p.validity].filter(Boolean).join(' · '), price: Number(p.price) });
  }
  for (const d of discos) out.push({ id: d.code, category: 'electricity', provider: d.name, logo: d.logo, name: `${d.name} (${d.code})`, detail: 'Prepaid & postpaid', ...amount(d) });
  for (const cb of cables) {
    for (const p of cablePlans.filter((x) => x.parent === cb.code && Number(x.price) > 0)) {
      out.push({ id: `${cb.code}-${p.code}`, category: 'cable', provider: cb.name, logo: cb.logo, name: p.name, detail: p.validity || '', price: Number(p.price) });
    }
  }
  for (const x of exams) if (Number(x.price) > 0) out.push({ id: x.code, category: 'exam', provider: 'WAEC', logo: x.logo, name: `${x.name} PIN`, price: Number(x.price) });
  for (const b of books) out.push({ id: b.code, category: 'betting', provider: b.name, logo: b.logo, name: `${b.name} wallet top-up`, ...amount(b) });
  return { connected: true, items: out };
}

const prettyNet = (n: string) => (n === '9MOBILE' ? '9mobile' : n === 'AIRTEL' ? 'Airtel' : n === 'GLO' ? 'Glo' : n);

/* ------------------------------ admin ------------------------------ */

export async function adminListVtuOrders(opts: { status?: string; type?: string; search?: string; page?: number; limit?: number }) {
  await ensureVtuTables();
  const where: string[] = [];
  const args: any[] = [];
  if (opts.status && opts.status !== 'all') {
    where.push('status = ?');
    args.push(opts.status);
  }
  if (opts.type && VTU_TYPES.includes(opts.type as VtuType)) {
    where.push('type = ?');
    args.push(opts.type);
  }
  if (opts.search) {
    where.push('(username LIKE ? OR target LIKE ? OR item_name LIKE ? OR provider_ref LIKE ? OR request_id LIKE ?)');
    const s = `%${opts.search.slice(0, 60)}%`;
    args.push(s, s, s, s, s);
  }
  const w = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const limit = Math.min(Math.max(Math.floor(Number(opts.limit)) || 25, 1), 100);
  const page = Math.max(Math.floor(Number(opts.page)) || 1, 1);
  const total = Number((await queryRow<any>(`SELECT COUNT(*) AS n FROM vtu_orders ${w}`, args))?.n || 0);
  const rows = await query<any>(`SELECT * FROM vtu_orders ${w} ORDER BY id DESC LIMIT ${limit} OFFSET ${(page - 1) * limit}`, args);
  const stats = await queryRow<any>(
    `SELECT COUNT(*) AS orders,
            COALESCE(SUM(CASE WHEN status = 'completed' THEN charge END), 0) AS revenue,
            COALESCE(SUM(CASE WHEN status = 'completed' THEN charge - cost END), 0) AS profit,
            COALESCE(SUM(status = 'review'), 0) AS review, COALESCE(SUM(status = 'pending'), 0) AS pending
       FROM vtu_orders WHERE created_at > (NOW() - INTERVAL 30 DAY)`
  );
  return {
    total,
    page,
    limit,
    orders: rows.map((o: any) => ({
      ...publicVtuOrder(o),
      username: o.username,
      cost: Number(o.cost) || 0,
      error: o.error || null,
      providerRef: o.provider_ref || null,
      requestId: o.request_id || null,
    })),
    stats: {
      orders: Number(stats?.orders || 0),
      revenue: Number(stats?.revenue || 0),
      profit: Number(stats?.profit || 0),
      review: Number(stats?.review || 0),
      pending: Number(stats?.pending || 0),
    },
  };
}

/** Admin resolves a "review" / "pending" payment after checking the WhogoPay dashboard */
export async function adminResolveVtu(id: number, resolution: 'refund' | 'complete') {
  const o = await queryRow<any>('SELECT * FROM vtu_orders WHERE id = ?', [id]);
  if (!o) throw new VtuError('Payment not found.', 404);
  if (resolution === 'refund') {
    if (Number(o.refunded)) throw new VtuError('This payment was already refunded.');
    await refundVtu(id, 'refunded', 'Refunded by admin');
  } else {
    if (Number(o.refunded)) throw new VtuError('A refunded payment cannot be completed.');
    await execute(`UPDATE vtu_orders SET status = 'completed' WHERE id = ?`, [id]);
  }
}

/* ------------------------------ status: requery + webhook ------------------------------ */

const SUCCESS_WORDS = new Set(['success', 'successful', 'completed', 'delivered']);
const FAILED_WORDS = new Set(['failed', 'fail', 'reversed', 'declined', 'cancelled', 'canceled', 'refunded']);

/** Apply a final WhogoPay result to an order we are still waiting on. Returns what happened. */
async function settleVtuOrder(o: any, state: string, extra: { token?: string | null; pins?: string[]; reason?: string; raw?: string }) {
  const s = lower(state);
  const open = ['processing', 'pending', 'review'].includes(String(o.status));
  if (SUCCESS_WORDS.has(s)) {
    if (Number(o.refunded)) {
      // delivered after we refunded: the admin must decide (the user got both)
      await execute(`UPDATE vtu_orders SET error = ? WHERE id = ?`, ['WhogoPay reports SUCCESS after this order was refunded: check it', o.id]);
      console.error('[VTU] success after refund', o.id);
      return 'success_after_refund';
    }
    await execute(
      `UPDATE vtu_orders SET status = 'completed', token = COALESCE(?, token), pins = COALESCE(?, pins), raw = COALESCE(?, raw), error = NULL WHERE id = ?`,
      [extra.token || null, extra.pins && extra.pins.length ? JSON.stringify(extra.pins) : null, extra.raw || null, o.id]
    );
    return 'completed';
  }
  if (FAILED_WORDS.has(s)) {
    if (!open) return 'ignored';
    await refundVtu(Number(o.id), 'failed', extra.reason || 'Failed at the provider');
    return 'refunded';
  }
  if (open && o.status !== 'pending') await execute(`UPDATE vtu_orders SET status = 'pending' WHERE id = ? AND status IN ('processing','review')`, [o.id]);
  return 'pending';
}

/** Admin "Re-check": asks WhogoPay for the latest status (requery, then status) and applies it */
export async function recheckVtuOrder(id: number) {
  const c = await getVtuConfig();
  if (!credentialsReady(c)) throw new VtuError('Add the WhogoPay API credentials first.');
  const o = await queryRow<any>('SELECT * FROM vtu_orders WHERE id = ?', [id]);
  if (!o) throw new VtuError('Payment not found.', 404);
  if (!o.request_id) throw new VtuError('This payment has no WhogoPay reference.');
  try {
    await wg(c, 'POST', `${BILLS}/requery`, { reference: o.request_id }); // forces a fresh upstream check
  } catch {}
  const r: any = await wgOk(c, 'GET', `${BILLS}/status?reference=${encodeURIComponent(o.request_id)}`, undefined, 'WhogoPay has no payment with this reference.');
  const state = str(r?.data?.status);
  const result = await settleVtuOrder(o, state, { reason: 'Failed at the provider (re-check)' });
  return { state: state || 'UNKNOWN', result };
}

/**
 * BILL_PAYMENT_EVENT webhook. X-Signature = sha256_hex(app_id + signing_key + raw_body).
 * Returns false when the signature is wrong.
 */
export async function handleVtuWebhook(raw: string, headers: Headers): Promise<{ ok: boolean; result?: string }> {
  const c = await getVtuConfig();
  if (!c.webhookKey || !c.appId) return { ok: false };
  const appId = str(headers.get('x-app-id'));
  const got = str(headers.get('x-signature')).toLowerCase();
  const want = crypto.createHash('sha256').update(`${c.appId}${c.webhookKey}${raw}`).digest('hex');
  if (appId !== c.appId || got.length !== want.length || !crypto.timingSafeEqual(Buffer.from(got), Buffer.from(want))) return { ok: false };

  let j: any;
  try {
    j = JSON.parse(raw);
  } catch {
    return { ok: true, result: 'bad_json' };
  }
  const d = j?.data || {};
  const ref = str(d.reference);
  if (!ref) return { ok: true, result: 'no_reference' };
  const o = await queryRow<any>('SELECT * FROM vtu_orders WHERE request_id = ? OR provider_ref = ? ORDER BY id DESC LIMIT 1', [ref, ref]);
  if (!o) {
    console.warn('[VTU webhook] unknown reference', ref);
    return { ok: true, result: 'unknown_reference' };
  }
  const ev = str(d.event_type).split('.').pop() || str(d.status);
  const result = await settleVtuOrder(o, ev, {
    token: str(d.token) || null,
    pins: extractPins({ data: { pins: d.pins } }),
    reason: str(d.reason) || undefined,
    raw: raw.slice(0, 4000),
  });
  return { ok: true, result };
}
