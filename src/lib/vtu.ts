import crypto from 'crypto';
import type { PoolConnection } from 'mysql2/promise';
import { query, queryRow, execute, withTransaction } from '@/lib/db';

/* ------------------------------------------------------------------ */
/* Bills / VTU — airtime, data, cable TV, electricity, WAEC PINs and    */
/* betting top-ups through WhogoPay                                     */
/* (https://documenter.getpostman.com/view/38628956/2sAXqy2KEL),        */
/* paid from the user's wallet (users.funds).                           */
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

export const WHOGOPAY_BASE = 'https://whogopay.com.ng/api/v1';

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
  ensured = true;
}

export const vtuRef = (id: number) => `BIL-${String(id).padStart(6, '0')}`;

/* ------------------------------ settings ------------------------------ */
// app_settings keys: vtu_enabled, vtu_api_key (encrypted), vtu_markups (JSON % per type),
// vtu_account_email (WhogoPay login email — only used to read the WhogoPay balance)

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

export type VtuConfig = { enabled: boolean; apiKey: string; accountEmail: string; markups: Record<VtuType, number> };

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
    accountEmail: m.get('vtu_account_email') || '',
    markups,
  };
}

const setKey = (k: string, v: string) =>
  execute('INSERT INTO app_settings (k, v) VALUES (?, ?) ON DUPLICATE KEY UPDATE v = VALUES(v)', [k, v]);

/** What the admin page may see — the key is only hinted */
export async function getVtuPublicSettings() {
  const c = await getVtuConfig();
  return {
    provider: 'WhogoPay',
    enabled: c.enabled,
    hasApiKey: !!c.apiKey,
    apiKeyHint: c.apiKey ? `…${c.apiKey.slice(-4)}` : null,
    accountEmail: c.accountEmail,
    markups: c.markups,
  };
}

export async function saveVtuSettings(input: any) {
  const cur = await getVtuConfig();
  if (typeof input.apiKey === 'string' && input.apiKey.trim()) {
    const key = input.apiKey.trim().replace(/^Bearer\s+/i, '');
    if (key.length < 10 || key.length > 300 || /\s/.test(key)) throw new VtuError('That does not look like a WhogoPay API key.');
    await setKey('vtu_api_key', seal(key));
    clearCatalogCache();
  }
  if (input.clearApiKey) {
    await setKey('vtu_api_key', '');
    await setKey('vtu_enabled', '0');
  }
  if (typeof input.accountEmail === 'string') {
    const e = input.accountEmail.trim().toLowerCase();
    if (e && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e)) throw new VtuError('Enter the email you log in to WhogoPay with.');
    await setKey('vtu_account_email', e);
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
    if (input.enabled && !after.apiKey) throw new VtuError('Add the WhogoPay API key first.');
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

async function wg(apiKey: string, method: 'GET' | 'POST', path: string, body?: Record<string, any>, timeoutMs = 25000): Promise<WgReply> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  let res: Response;
  try {
    res = await fetch(`${WHOGOPAY_BASE}${path}`, {
      method,
      headers: {
        Accept: 'application/json',
        ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
        ...(method === 'POST' ? { 'Content-Type': 'application/json' } : {}),
      },
      body: method === 'POST' ? JSON.stringify(body || {}) : undefined,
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

/** For lookups (plans, validation): anything but a clear success is an error */
async function wgOk(apiKey: string, method: 'GET' | 'POST', path: string, body?: Record<string, any>, notFound = 'Not found.') {
  const r = await wg(apiKey, method, path, body);
  const v = verdict(r.json);
  if (r.http >= 200 && r.http < 300 && (v === 'ok' || (v === 'unknown' && r.json))) return r.json;
  const msg = messageOf(r.json);
  console.error('[WhogoPay]', method, path, r.http, msg.slice(0, 200) || r.text.slice(0, 200));
  if (r.http === 401 || /token|authori/i.test(msg)) throw new VtuError('The bills provider rejected our API key.', 401, 'UNAUTHORIZED');
  if (r.http === 429) throw new VtuError('Too many requests. Please wait a moment.', 429, 'RATE_LIMITED');
  if (r.http >= 500 || !r.json) throw new VtuError('The bills provider is not responding right now.', 502, 'PROVIDER_ERROR');
  throw new VtuError(msg || notFound, r.http === 404 ? 404 : 400, 'REJECTED');
}

async function requireKey() {
  const c = await getVtuConfig();
  if (!c.enabled || !c.apiKey) throw new VtuError('Bill payments are not available right now.', 503, 'DISABLED');
  return c;
}

/** Admin "Test connection": checks the key and, when the account email is saved, reads the WhogoPay balance */
export async function testVtuConnection() {
  const c = await getVtuConfig();
  if (!c.apiKey) throw new VtuError('Add the WhogoPay API key first.');
  await wgOk(c.apiKey, 'POST', '/fetch/network-id', {});
  let balance: number | null = null;
  if (c.accountEmail) {
    try {
      // the field name really is "eemailmail" in WhogoPay's API
      const r: any = await wgOk(c.apiKey, 'POST', '/get-user-balance', { eemailmail: c.accountEmail });
      balance = num(r?.details?.balance ?? r?.balance);
    } catch (e) {
      console.error('[WhogoPay balance]', (e as Error).message);
    }
  }
  return { balance, currency: 'NGN' };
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

/** WhogoPay logo → absolute https URL (or null) */
const logoUrl = (v: any): string | null => {
  const s = str(v);
  if (!s) return null;
  if (/^https:\/\//i.test(s)) return s;
  if (/^http:\/\//i.test(s)) return s.replace(/^http:/i, 'https:');
  if (s.startsWith('//')) return `https:${s}`;
  if (/^[\w./-]+\.(png|jpe?g|svg|webp|gif)$/i.test(s)) return `https://whogopay.com.ng/${s.replace(/^\/+/, '')}`;
  return null;
};

type Network = { id: number; name: string; logo?: string | null };
// WhogoPay's fixed ids (MTN=1, AIRTEL=2, GLO=3, 9MOBILE=4); refreshed from /fetch/network-id when possible
const FALLBACK_NETWORKS: Network[] = [
  { id: 1, name: 'MTN' },
  { id: 2, name: 'AIRTEL' },
  { id: 3, name: 'GLO' },
  { id: 4, name: '9MOBILE' },
];

async function rawNetworks(key: string): Promise<Network[]> {
  return cached('networks', async () => {
    try {
      const r: any = await wgOk(key, 'POST', '/fetch/network-id', {});
      const list: Network[] = (Array.isArray(r.content) ? r.content : [])
        .map((n: any) => ({ id: Number(n.id), name: str(n.network).toUpperCase(), logo: logoUrl(n.logo) }))
        .filter((n: Network) => n.id > 0 && n.name);
      if (list.length && list.some((n) => !n.logo)) {
        // logos are also on /fetch/available-networks
        try {
          const a: any = await wgOk(key, 'POST', '/fetch/available-networks', {});
          const logos = new Map<string, string | null>((Array.isArray(a.content) ? a.content : []).map((n: any) => [str(n.network).toUpperCase(), logoUrl(n.logo)]));
          for (const n of list) n.logo = n.logo || logos.get(n.name) || null;
        } catch {}
      }
      return list.length ? list : FALLBACK_NETWORKS;
    } catch (e) {
      if ((e as VtuError).code === 'UNAUTHORIZED') throw e;
      return FALLBACK_NETWORKS;
    }
  });
}

type DataPlan = { code: string; networkId: number; network: string; type: string; size: string; name: string; cost: number };
async function rawDataPlans(key: string): Promise<DataPlan[]> {
  return cached('data-plans', async () => {
    const [r, nets]: any[] = await Promise.all([wgOk(key, 'POST', '/fetch/plans/all', {}), rawNetworks(key)]);
    const out: DataPlan[] = [];
    const content = r.content && typeof r.content === 'object' ? r.content : {};
    for (const [netName, plans] of Object.entries<any>(content)) {
      if (!Array.isArray(plans)) continue;
      for (const p of plans) {
        const network = str(p.network || netName).toUpperCase();
        const networkId = Number(p.network_id) || nets.find((n: Network) => n.name === network)?.id || 0;
        out.push({
          code: str(p.product_id),
          networkId,
          network,
          type: str(p.product_type),
          size: str(p.product_size),
          name: str(p.product_name || p.product_text),
          cost: num(p.product_price),
        });
      }
    }
    return out.filter((p) => p.code && p.networkId && p.cost > 0);
  });
}

type Disco = { code: string; name: string; logo: string | null };
async function rawDiscos(key: string): Promise<Disco[]> {
  return cached('discos', async () => {
    const r: any = await wgOk(key, 'GET', '/discos-fetch-m-wgp-africa');
    return (Array.isArray(r.data) ? r.data : [])
      .map((d: any) => ({ code: str(d.disco).toUpperCase(), name: str(d.company || d.disco), logo: logoUrl(d.logo) }))
      .filter((d: Disco) => d.code);
  });
}

async function rawWaec(key: string) {
  return cached('waec', async () => {
    const r: any = await wgOk(key, 'POST', '/waec-result-checker-validate-m-wgp-africa', { serviceCode: 'WAV', type: 'WAEC' });
    const p = Array.isArray(r?.data?.product) ? r.data.product[0] : r?.data?.product;
    return { cost: num(p?.price), available: p?.availability != null ? Number(p.availability) : null };
  });
}

type Bookmaker = { id: string; name: string; logo: string | null };
async function rawBookmakers(): Promise<Bookmaker[]> {
  return cached('betting', async () => {
    const r = await wg('', 'GET', '/betting/platforms');
    const list = r.json?.message?.details;
    if (!Array.isArray(list)) throw new VtuError('Could not load betting platforms.', 502, 'PROVIDER_ERROR');
    return list
      .filter((b: any) => b.active === undefined || b.active === true || b.active === 1 || lower(b.active) === 'true' || lower(b.active) === '1')
      .map((b: any) => ({ id: str(b.id), name: str(b.title || b.id), logo: logoUrl(b.logo) }))
      .filter((b: Bookmaker) => b.id);
  });
}

export const CABLES = [
  { key: 'DSTV', name: 'DStv' },
  { key: 'GOTV', name: 'GOtv' },
  { key: 'STARTIMES', name: 'StarTimes' },
] as const;
type CableKey = (typeof CABLES)[number]['key'];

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
  if (!c.apiKey) throw new VtuError('Add the WhogoPay API key first.');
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

  await run('airtime', async () => {
    for (const n of await rawNetworks(c.apiKey)) {
      count('airtime', await upsertItem('airtime', '', String(n.id), { name: prettyNet(n.name), logo: n.logo || null }, { discount_pct: 100 + m.airtime, cost_pct: 100, min_amount: 50, max_amount: 50000 }));
    }
  });
  await run('data', async () => {
    const plans = await rawDataPlans(c.apiKey);
    if (!plans.length) throw new Error('WhogoPay returned no data plans');
    await execute(`UPDATE vtu_items SET available = 0 WHERE kind = 'data'`);
    for (const p of plans) {
      const label = p.name || p.size;
      count(
        'data',
        await upsertItem(
          'data',
          String(p.networkId),
          p.code,
          { name: `${prettyNet(p.network)} ${p.size || p.name}`.trim(), plan_type: p.type || null, size: p.size || null, cost: p.cost },
          { price: sell(p.cost, m.data), validity: validityOf(label) || '30 days' }
        )
      );
    }
  });
  await run('electricity', async () => {
    for (const d of await rawDiscos(c.apiKey)) {
      count('electricity', await upsertItem('electricity', '', d.code, { name: d.name, logo: d.logo }, { discount_pct: 100 + m.electricity, cost_pct: 100, min_amount: 500, max_amount: 500000 }));
    }
  });
  await run('exam', async () => {
    const w = await rawWaec(c.apiKey);
    if (w.cost > 0) count('exam', await upsertItem('exam', '', 'WAEC', { name: 'WAEC Result Checker', cost: w.cost }, { price: sell(w.cost, m.exam) }));
  });
  await run('betting', async () => {
    for (const b of await rawBookmakers()) {
      count('betting', await upsertItem('betting', '', b.id, { name: b.name, logo: b.logo }, { discount_pct: 100 + m.betting, cost_pct: 100, min_amount: 100, max_amount: 500000 }));
    }
  });
  await run('cable', async () => {
    for (const [i, cb] of CABLES.entries()) count('cable', await upsertItem('cable', '', cb.key, { name: cb.name }, { sort: i }));
  });
  return out;
}

/** Cable bouquets only come back when a smartcard is checked, so the admin imports them with any working card */
export async function importCablePlans(cableRaw: any, iucRaw: any) {
  const c = await getVtuConfig();
  if (!c.apiKey) throw new VtuError('Add the WhogoPay API key first.');
  const cable = str(cableRaw).toUpperCase() as CableKey;
  if (!CABLES.some((x) => x.key === cable)) throw new VtuError('Choose DSTV, GOTV or STARTIMES.');
  const iuc = digits(iucRaw);
  if (!/^\d{6,15}$/.test(iuc)) throw new VtuError('Enter a working smartcard / IUC number to read the bouquets from.');
  const card = await lookupSmartcard(c.apiKey, cable, iuc);
  let added = 0;
  let updated = 0;
  for (const b of card.bouquets) {
    const r = await upsertItem(
      'cable_plan',
      cable,
      b.code,
      { name: b.name, cost: b.cost, period: b.period },
      { price: sell(b.cost, c.markups.cable), validity: `${Number(b.period) > 1 ? `${b.period} months` : '30 days'}` }
    );
    r === 'added' ? added++ : updated++;
  }
  return { added, updated, total: card.bouquets.length };
}

/** Makes sure there is a price list the first time bills are used */
async function ensureSeeded(c: VtuConfig) {
  await ensureVtuTables();
  const r = await queryRow<any>('SELECT COUNT(*) AS n FROM vtu_items');
  if (Number(r?.n || 0) > 0 || !c.apiKey) return;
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
    if (!CABLES.some((x) => x.key === parent)) throw new VtuError('Choose DSTV, GOTV or STARTIMES.');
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
  if (!c.enabled || !c.apiKey) return { enabled: false };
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
      let available: number | null = null;
      try {
        available = (await rawWaec(c.apiKey)).available;
      } catch {}
      return {
        enabled: true,
        maxQty: 10,
        exams: ex.filter((x) => Number(x.price) > 0).map((x) => ({ id: x.code, name: x.name, price: Number(x.price), available: x.code === 'WAEC' ? available : null })),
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
  const meterType = lower(input.meterType) === 'postpaid' ? 'POSTPAID' : 'PREPAID';
  if (!(await liveItem('electricity', disco))) throw new VtuError('Choose your electricity company.');
  if (!/^\d{6,15}$/.test(meter)) throw new VtuError('Enter a valid meter number.');
  const r: any = await wgOk(c.apiKey, 'POST', '/validate-electricity-meter-number-m-wgp-africa', { disco, meterNo: meter, type: meterType }, 'We could not find that meter.');
  const d = r.data || {};
  if (!str(d.customerName)) throw new VtuError('We could not find that meter. Check the number and company.', 404);
  return {
    name: str(d.customerName),
    address: str(d.customerAddress) || null,
    minimumPayable: num(d.minimumPayable) || null,
    outstanding: num(d.outstadingAmount ?? d.outstandingAmount) || 0,
  };
}

type Bouquet = { code: string; name: string; cost: number; period: string };

async function lookupSmartcard(apiKey: string, cable: CableKey, card: string) {
  let r: any;
  if (cable === 'DSTV') {
    r = await wgOk(apiKey, 'POST', '/validate-dstv-smartcard-m-wgp-africa', { type: 'DSTV', smartCardNo: card, request_id: newRequestId() }, 'We could not find that smartcard.');
  } else if (cable === 'GOTV') {
    r = await wgOk(apiKey, 'POST', '/validate-gotv-smartcard-m-wgp-africa', { serviceCode: 'V-TV', type: 'GOTV', smartCardNo: card, request_id: newRequestId() }, 'We could not find that smartcard.');
  } else {
    r = await wgOk(apiKey, 'POST', '/validate-startimes-iuc-m-wgp-africa', { serviceCode: 'V-TV', type: 'STARTIMES', smartCardNo: card }, 'We could not find that smartcard.');
  }
  const d = r.data || {};
  const name = str(d.customerName);
  if (!name) throw new VtuError('We could not find that smartcard. Check the number and provider.', 404);
  const list: any[] = Array.isArray(d.products) ? d.products : Array.isArray(d.product) ? d.product : [];
  const bouquets: Bouquet[] = list
    .map((p: any) => ({
      code: str(p.code || p.name),
      name: str(p.name || p.code),
      cost: num(p.price ?? p.amount),
      period: str(p.period ?? p.month ?? 1) || '1',
    }))
    .filter((p) => p.code && p.cost > 0);
  return { name, bouquets };
}

export async function validateIuc(input: { cable: any; iuc: any }) {
  const c = await requireKey();
  const cable = str(input.cable).toUpperCase() as CableKey;
  const iuc = digits(input.iuc);
  if (!CABLES.some((x) => x.key === cable)) throw new VtuError('Choose your TV provider.');
  if (!/^\d{6,15}$/.test(iuc)) throw new VtuError('Enter a valid smartcard / IUC number.');
  if (!(await liveItem('cable', cable))) throw new VtuError('This TV provider is not available right now.');
  const r = await lookupSmartcard(c.apiKey, cable, iuc);
  const plans = await items('cable_plan', { parent: cable, live: true });
  return {
    name: r.name,
    plans: plans.filter((p) => Number(p.price) > 0).map((p) => ({ id: p.code, name: p.name, price: Number(p.price), validity: p.validity })),
  };
}

async function lookupBetting(apiKey: string, biller: string, customerId: string) {
  const r: any = await wgOk(apiKey, 'POST', '/betting/validate-customer', { serviceCode: 'BDV', type: 'BET', biller, customerId }, 'We could not find that betting account.');
  const d = r.data || {};
  const name = str(d.name || d.username);
  if (!name) throw new VtuError('We could not find that betting account. Check the ID and platform.', 404);
  if (d.canVend === false) throw new VtuError('This betting account cannot be funded right now.', 400);
  return { name, reference: str(d.reference), min: num(d.minPayableAmount) || 100 };
}

export async function validateBetting(input: { bookmaker: any; customerId: any }) {
  const c = await requireKey();
  const it = await liveItem('betting', str(input.bookmaker));
  const bm = it ? { id: it.code, name: it.name } : null;
  const customerId = str(input.customerId);
  if (!bm) throw new VtuError('Choose your betting platform.');
  if (!/^[A-Za-z0-9_\-.@]{3,40}$/.test(customerId)) throw new VtuError('Enter a valid betting user ID.');
  const r = await lookupBetting(c.apiKey, bm.name, customerId);
  return { name: r.name, min: r.min };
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
  cost: number; // estimate; replaced by the balance change WhogoPay reports when available
  customerName: string | null;
  /** builds the WhogoPay call once our request_id is known */
  call: (requestId: string) => { path: string; body: Record<string, any> };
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
    // WhogoPay wants its own network name (MTN, AIRTEL, GLO, 9MOBILE)
    const wgName = (await rawNetworks(c.apiKey).catch(() => FALLBACK_NETWORKS)).find((n) => n.id === Number(netItem.code))?.name || netItem.name.toUpperCase();
    const net = { id: Number(netItem.code), name: netItem.name };
    if (type === 'airtime') {
      const amount = Math.floor(Number(input.amount));
      const [min, max] = rangeOf(netItem);
      if (!(amount >= min && amount <= max)) throw new VtuError(`Airtime amount must be between ₦${min.toLocaleString()} and ₦${max.toLocaleString()}.`);
      return {
        type, provider: net.name, providerCode: String(net.id), target: phone, meterType: null, planCode: null,
        itemName: `${net.name} airtime ₦${amount.toLocaleString()} · ${phone}`, quantity: 1,
        face: amount, charge: amountCharge(netItem, amount), cost: amountCost(netItem, amount), customerName: null,
        call: () => ({ path: '/airtime-vending', body: { phone_number: phone, network: wgName, amount: String(amount) } }),
      };
    }
    const planItem = await liveItem('data', str(input.planId), String(net.id));
    if (!planItem || !(Number(planItem.price) > 0)) throw new VtuError('That data plan is no longer available. Pick another.', 404);
    // still offered by WhogoPay, and never sold below what it costs us
    const live = (await rawDataPlans(c.apiKey)).find((p) => p.code === planItem.code);
    if (!live || live.networkId !== net.id) throw new VtuError('That data plan is no longer available. Pick another.', 404);
    if (live.cost > Number(planItem.price)) {
      console.error('[VTU] data plan priced below cost', planItem.code, live.cost, planItem.price);
      throw new VtuError('This plan is being repriced. Please pick another plan for now.', 409);
    }
    return {
      type, provider: net.name, providerCode: String(net.id), target: phone, meterType: null, planCode: planItem.code,
      itemName: `${net.name} ${planItem.size || planItem.name}${planItem.planType ? ` (${planItem.planType})` : ''} · ${phone}`, quantity: 1,
      face: live.cost, charge: Number(planItem.price), cost: live.cost, customerName: null,
      call: (rid) => ({ path: '/data-plan/vending', body: { billers_number: phone, billers_network_id: net.id, billers_product_id: planItem.code, billers_uniqueRef: rid } }),
    };
  }

  if (type === 'cable') {
    const cable = str(input.cable).toUpperCase() as CableKey;
    const meta = CABLES.find((x) => x.key === cable);
    if (!meta) throw new VtuError('Choose your TV provider.');
    const iuc = digits(input.iuc);
    if (!/^\d{6,15}$/.test(iuc)) throw new VtuError('Enter a valid smartcard / IUC number.');
    const planItem = await liveItem('cable_plan', str(input.planId), cable);
    if (!planItem || !(Number(planItem.price) > 0) || !(await liveItem('cable', cable))) throw new VtuError('That bouquet is not available. Pick another.', 404);
    // re-check the card on the server; use WhogoPay's live bouquet details when the card lists it
    const card = await lookupSmartcard(c.apiKey, cable, iuc);
    const liveB = card.bouquets.find((x) => x.code === planItem.code);
    const b = liveB || { code: planItem.code, name: planItem.name, cost: Number(planItem.cost) || 0, period: planItem.period || '1' };
    if (!(b.cost > 0)) throw new VtuError('That bouquet is not available for this smartcard. Pick another.', 404);
    if (b.cost > Number(planItem.price)) {
      console.error('[VTU] cable plan priced below cost', cable, planItem.code, b.cost, planItem.price);
      throw new VtuError('This bouquet is being repriced. Please try again later.', 409);
    }
    const call = (rid: string) => {
      if (cable === 'DSTV') {
        return {
          path: '/dstv-payment-without-addon-m-wgp-africa',
          body: { type: 'DSTV', smartCardNo: iuc, name: b.name, code: b.code, period: b.period, request_id: rid, hasAddon: 'False', amount: String(b.cost), packagename: b.name, customerName: card.name },
        };
      }
      if (cable === 'GOTV') {
        return {
          path: '/payment-gotv-m-wgp-africa',
          body: { serviceCode: 'P-TV', type: 'GOTV', smartCardNo: iuc, name: b.name, code: b.code, period: b.period, request_id: rid, amount: String(b.cost), packagename: b.name, customerName: card.name },
        };
      }
      return { path: '/payment-startimes-m-wgp-africa', body: { serviceCode: 'P-TV', type: 'STARTIMES', smartCardNo: iuc, request_id: rid, price: b.cost, name: b.name } };
    };
    return {
      type, provider: meta.name, providerCode: cable, target: iuc, meterType: null, planCode: b.code,
      itemName: `${meta.name} ${planItem.name} · ${iuc}`, quantity: 1, face: b.cost, charge: Number(planItem.price), cost: b.cost,
      customerName: card.name, call,
    };
  }

  if (type === 'electricity') {
    const meter = digits(input.meterNumber);
    const meterType = lower(input.meterType) === 'postpaid' ? 'POSTPAID' : 'PREPAID';
    if (!/^\d{6,15}$/.test(meter)) throw new VtuError('Enter a valid meter number.');
    const amount = Math.floor(Number(input.amount));
    const dItem = await liveItem('electricity', str(input.disco).toUpperCase());
    if (!dItem) throw new VtuError('Choose your electricity company.');
    const [emin, emax] = rangeOf(dItem);
    if (!(amount >= emin && amount <= emax)) throw new VtuError(`Electricity amount must be between ₦${emin.toLocaleString()} and ₦${emax.toLocaleString()}.`);
    const d = { code: dItem.code, name: dItem.name };
    const phone = normalPhone(input.phone);
    return {
      type, provider: d.name, providerCode: d.code, target: meter, meterType: meterType.toLowerCase(), planCode: null,
      itemName: `${d.code} ${meterType.toLowerCase()} ₦${amount.toLocaleString()} · ${meter}`, quantity: 1,
      face: amount, charge: amountCharge(dItem, amount), cost: amountCost(dItem, amount), customerName: str(input.customerName).slice(0, 160) || null,
      call: (rid) => ({
        path: '/purchase-electricity-m-wgp-africa',
        body: { disco: d.code, meterNo: meter, type: meterType, amount: String(amount), phonenumber: /^0\d{10}$/.test(phone) ? phone : '', request_id: rid },
      }),
    };
  }

  if (type === 'betting') {
    const bItem = await liveItem('betting', str(input.bookmaker));
    if (!bItem) throw new VtuError('Choose your betting platform.');
    const bm = { id: bItem.code, name: bItem.name };
    const customerId = str(input.customerId);
    if (!/^[A-Za-z0-9_\-.@]{3,40}$/.test(customerId)) throw new VtuError('Enter a valid betting user ID.');
    const amount = Math.floor(Number(input.amount));
    const acct = await lookupBetting(c.apiKey, bm.name, customerId);
    const [bmin, bmax] = rangeOf(bItem);
    const lo = Math.max(bmin, acct.min);
    if (!(amount >= lo && amount <= bmax)) throw new VtuError(`Amount must be between ₦${lo.toLocaleString()} and ₦${bmax.toLocaleString()}.`);
    return {
      type, provider: bm.name, providerCode: bm.id, target: customerId, meterType: null, planCode: null,
      itemName: `${bm.name} top-up ₦${amount.toLocaleString()} · ${customerId}`, quantity: 1,
      face: amount, charge: amountCharge(bItem, amount), cost: amountCost(bItem, amount), customerName: acct.name,
      call: (rid) => ({
        path: '/betting/make-payment',
        body: { serviceCode: 'BDP', reference: acct.reference, amount, customerId, name: acct.name, type: 'BET', biller: bm.name, request_id: rid },
      }),
    };
  }

  // exam (WAEC result checker)
  if (str(input.examId).toUpperCase() !== 'WAEC') throw new VtuError('Choose an exam.');
  const exItem = await liveItem('exam', 'WAEC');
  if (!exItem || !(Number(exItem.price) > 0)) throw new VtuError('WAEC PINs are not available right now.', 503);
  const w = await rawWaec(c.apiKey);
  if (!(w.cost > 0)) throw new VtuError('WAEC PINs are not available right now.', 503);
  if (w.cost > Number(exItem.price)) {
    console.error('[VTU] WAEC priced below cost', w.cost, exItem.price);
    throw new VtuError('WAEC PINs are being repriced. Please try again later.', 409);
  }
  const qty = Math.floor(Number(input.quantity) || 1);
  if (qty < 1 || qty > 10) throw new VtuError('You can buy 1 to 10 PINs at a time.');
  if (w.available !== null && w.available < qty) throw new VtuError(`Only ${w.available} WAEC PIN(s) are available right now.`);
  return {
    type, provider: 'WAEC', providerCode: 'WAEC', target: '', meterType: null, planCode: 'WAEC',
    itemName: `WAEC Result Checker PIN × ${qty}`, quantity: qty, face: w.cost * qty, charge: Number(exItem.price) * qty, cost: w.cost * qty,
    customerName: null,
    call: (rid) => ({ path: '/waec-result-checker-purchase-m-wgp-africa', body: { serviceCode: 'WAB', type: 'WAEC', amount: String(w.cost * qty), pinNo: String(qty), request_id: rid } }),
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
  const v = findValues(j, /^(token|tokens|purchased_?token|meter_?token|std_?token|creditToken|mainToken|Token)$/i).map(str).find((s) => /\d{4}/.test(s));
  if (v) return v.slice(0, 255);
  // some providers put it only in the message: "Token: 1234-5678-…"
  const m = messageOf(j).match(/token[:\s-]*([\d\s-]{16,40})/i);
  return m ? m[1].trim() : null;
}

function extractPins(j: any): string[] {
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
  const v = findValues(j, /^(ref|reference|TransRef|transId|trx|ext_ref|transaction_?id|paymentReference)$/i).map(str).find(Boolean);
  return v ? v.slice(0, 120) : null;
}

/** WhogoPay reports wallet before/after on some services — the difference is what it really charged us */
function extractCost(j: any): number | null {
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

  // 2. Pay WhogoPay
  const { path, body } = q.call(requestId);
  let r: WgReply;
  try {
    r = await wg(c.apiKey, 'POST', path, body, 90000);
  } catch (err: any) {
    // timeout / network: we don't know if WhogoPay delivered → admin review
    await execute(`UPDATE vtu_orders SET status = 'review', error = ? WHERE id = ?`, [`${err?.code || 'NETWORK'}: ${err?.message || ''}`.slice(0, 255), orderId]);
    console.error('[VTU order needs review]', orderId, err?.code, err?.message);
    throw new VtuError('We could not confirm this payment with the provider. It is under review — if it did not go through, you will be refunded.', 502, 'REVIEW');
  }

  const v = verdict(r.json);
  const msg = messageOf(r.json);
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
  if (type === 'betting') return get('betting').find((b: any) => b.id === code)?.logo || null;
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
  if (!c.enabled || !c.apiKey) return { connected: false, items: [] as any[] };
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
