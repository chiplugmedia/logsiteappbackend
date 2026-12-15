/**
 * Server-side CodedFone API client (https://codedfone.com/api-docs).
 * API keys never leave the server.
 *
 * Endpoints used:
 *   handler_api.php — Buy Numbers (plain-text responses, except getCountries/getServices/getPrices JSON)
 *   Buy Accounts    — Sujan Department reseller API (see the logsApi section below), JSON
 *   smm_api.php     — Boost Socials (SMM), JSON
 * The USA Numbers API (usa_api.php) is deliberately not implemented.
 */

// HTTPS: http:// 301-redirects to https://, and fetch drops the Authorization header on that redirect.
const BASE = (process.env.CODEDFONE_BASE_URL || 'https://codedfone.com/stubs').replace(/\/+$/, '');
const TIMEOUT_MS = 30_000;

export type CfProduct = 'numbers' | 'logs' | 'smm';

const ENDPOINT: Record<CfProduct, string> = {
  numbers: `${BASE}/handler_api.php`,
  logs: `${BASE}/logs_api.php`,
  smm: `${BASE}/smm_api.php`,
};

export class CodedfoneError extends Error {
  code: string;
  constructor(code: string, message?: string) {
    super(message || code);
    this.code = code;
  }
}

async function request(
  product: CfProduct,
  apiKey: string,
  action: string,
  params: Record<string, string | number | undefined> = {},
  method: 'GET' | 'POST' = 'GET'
): Promise<string> {
  if (!apiKey) throw new CodedfoneError('NO_KEY', `No API key configured for ${product}.`);

  const url = new URL(ENDPOINT[product]);
  url.searchParams.set('action', action);
  // Send the key both ways (docs accept either) so it survives any redirect/proxy that strips headers
  url.searchParams.set('api_key', apiKey.trim());
  const clean: Record<string, string> = {};
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== '') clean[k] = String(v);
  }

  const headers: Record<string, string> = {
    Authorization: `Bearer ${apiKey.trim()}`,
    Accept: 'application/json, text/plain, */*',
  };
  let body: string | undefined;
  if (method === 'GET') {
    for (const [k, v] of Object.entries(clean)) url.searchParams.set(k, v);
  } else {
    headers['Content-Type'] = 'application/json';
    body = JSON.stringify(clean);
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  try {
    const res = await fetch(url, { method, headers, body, signal: controller.signal, cache: 'no-store', redirect: 'follow' });
    return (await res.text()).trim();
  } catch (err: any) {
    if (err?.name === 'AbortError') throw new CodedfoneError('TIMEOUT', `CodedFone ${product}/${action} timed out.`);
    throw new CodedfoneError('NETWORK', `CodedFone ${product}/${action} failed: ${err?.message || err}`);
  } finally {
    clearTimeout(timer);
  }
}

/** JSON endpoints: throws on `{status:"error"}` envelopes. */
async function requestJson<T = any>(
  product: CfProduct,
  apiKey: string,
  action: string,
  params: Record<string, string | number | undefined> = {},
  method: 'GET' | 'POST' = 'GET'
): Promise<T> {
  const text = await request(product, apiKey, action, params, method);
  let data: any;
  try {
    data = JSON.parse(text);
  } catch {
    // handler_api returns bare error codes such as BAD_KEY even for JSON actions
    throw new CodedfoneError(/^[A-Z_]+$/.test(text) ? text : 'BAD_RESPONSE', text.slice(0, 200) || 'Empty response');
  }
  if (data && typeof data === 'object' && data.status === 'error') {
    throw new CodedfoneError(String(data.error || 'ERROR'), String(data.message || data.error || 'CodedFone error'));
  }
  return data as T;
}

/* ------------------------------------------------------------------ */
/* Buy Numbers                                                         */
/* ------------------------------------------------------------------ */

export const numbersApi = {
  async getBalance(key: string): Promise<number> {
    const t = await request('numbers', key, 'getBalance');
    if (!t.startsWith('ACCESS_BALANCE:')) throw new CodedfoneError(t || 'BAD_RESPONSE');
    return Number(t.split(':')[1]) || 0;
  },
  /** `{ serverId: countryName }` */
  getCountries: (key: string) => requestJson<Record<string, string>>('numbers', key, 'getCountries'),
  /** `{ serviceCode: serviceName }` */
  getServices: (key: string, country: string | number) =>
    requestJson<Record<string, string>>('numbers', key, 'getServices', { country }),
  /** `{ countryId: { serviceCode: { cost, count } } }` */
  getPrices: (key: string, service: string, country?: string | number) =>
    requestJson<Record<string, Record<string, { cost: number; count: number }>>>('numbers', key, 'getPrices', {
      service,
      country,
    }),
  async getNumber(key: string, service: string, country: string | number, option?: string) {
    const t = await request('numbers', key, 'getNumber', { service, country, option });
    if (!t.startsWith('ACCESS_NUMBER:')) throw new CodedfoneError(t || 'BAD_RESPONSE');
    const [, id, phone] = t.split(':');
    return { id, phone };
  },
  async getStatus(key: string, id: string) {
    const t = await request('numbers', key, 'getStatus', { id });
    if (t.startsWith('STATUS_OK:')) return { status: 'ok' as const, code: t.slice('STATUS_OK:'.length) };
    if (t === 'STATUS_WAIT_CODE' || t === 'TRY_AGAIN') return { status: 'waiting' as const };
    if (t === 'STATUS_CANCEL') return { status: 'cancelled' as const };
    throw new CodedfoneError(t || 'BAD_RESPONSE');
  },
  /** status 8 = cancel (refund if no SMS), 3 = request another SMS */
  async setStatus(key: string, id: string, status: 3 | 8) {
    const t = await request('numbers', key, 'setStatus', { id, status });
    if (t === 'STATUS_CANCEL' || t === 'ACCESS_RETRY_GET') return t;
    throw new CodedfoneError(t || 'BAD_RESPONSE');
  },
};

/* ------------------------------------------------------------------ */
/* Buy Accounts — Sujan Department reseller API                        */
/* (https://sujandepartment.com/dashboard/api/)                         */
/*                                                                      */
/*   Base URL       https://api.sujandepartment.com                     */
/*   Auth           Authorization: Bearer rs_your_secret_key            */
/*   GET  /reseller/v1/balance                    wallet balance        */
/*   GET  /reseller/v1/products                   active catalog        */
/*   GET  /reseller/v1/products/{product_id}/stock live stock           */
/*   POST /reseller/v1/orders {product_id, quantity}                    */
/*        → credentials are delivered in the same response (atomic)     */
/*                                                                      */
/* The key is the "Buy Accounts" API key in Admin → CodedFone.          */
/* Responses are read defensively (bare objects or {data: …} envelopes, */
/* several common field names) and normalised to the shapes below, so   */
/* the sync and order code don't depend on the provider's exact format. */
/* ------------------------------------------------------------------ */

const SUJAN_BASE = (process.env.SUJAN_API_BASE_URL || 'https://api.sujandepartment.com').replace(/\/+$/, '');
/** Our SKU for a Sujan product: prefixed so it never collides with old CodedFone SKUs. */
const SKU_PREFIX = 'sd-';
const toProductId = (sku: string) => {
  const id = String(sku).startsWith(SKU_PREFIX) ? String(sku).slice(SKU_PREFIX.length) : String(sku);
  return /^\d+$/.test(id) ? Number(id) : id;
};

export interface CfLogProduct {
  sku: string;
  category: string;
  name: string;
  description?: string;
  price: number;
  stock: number;
  in_stock: boolean;
  min: number;
  max: number;
  /** product / platform / category image from Sujan (https URL), if any */
  icon?: string;
  /** when no price was found: the raw fields that looked price-like (for the sync report) */
  priceDebug?: string;
}

/** Map an HTTP status / provider message onto the error codes orders.ts understands. */
function sujanErrorCode(status: number, msg: string): string {
  const m = msg.toLowerCase();
  if (status === 401 || status === 403 || /invalid (api )?key|unauthori[sz]ed|forbidden/.test(m)) return 'BAD_KEY';
  if (status === 402 || /insufficient|not enough (funds|balance)|low balance/.test(m)) return 'NO_BALANCE';
  if (/out of stock|sold out|no stock|not enough stock|insufficient stock/.test(m)) return 'OUT_OF_STOCK';
  if (status === 404 || /product not found|invalid product|unknown product/.test(m)) return 'BAD_SKU';
  if (/quantity/.test(m) && (status === 400 || status === 422)) return 'BAD_QUANTITY';
  if (status === 429) return 'TRY_AGAIN';
  if (status === 400 || status === 422) return 'BAD_REQUEST';
  return status >= 500 ? 'SERVER_ERROR' : 'ERROR';
}

async function sujanRequest<T = any>(apiKey: string, method: 'GET' | 'POST', path: string, body?: Record<string, any>): Promise<T> {
  if (!apiKey) throw new CodedfoneError('NO_KEY', 'No API key configured for Buy Accounts.');
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  let res: Response;
  let text: string;
  try {
    res = await fetch(`${SUJAN_BASE}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${apiKey.trim()}`,
        Accept: 'application/json',
        ...(body ? { 'Content-Type': 'application/json' } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
      signal: controller.signal,
      cache: 'no-store',
    });
    text = (await res.text()).trim();
  } catch (err: any) {
    if (err?.name === 'AbortError') throw new CodedfoneError('TIMEOUT', `Sujan ${method} ${path} timed out.`);
    throw new CodedfoneError('NETWORK', `Sujan ${method} ${path} failed: ${err?.message || err}`);
  } finally {
    clearTimeout(timer);
  }

  let data: any = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    /* non-JSON body */
  }
  const failed =
    !res.ok ||
    (data && typeof data === 'object' && (data.success === false || data.status === 'error' || (data.error && !data.data)));
  if (failed) {
    const msg = String(
      data?.message || data?.error?.message || (typeof data?.error === 'string' ? data.error : '') || text.slice(0, 200) || res.statusText
    );
    throw new CodedfoneError(sujanErrorCode(res.status, msg), msg);
  }
  if (data === null) throw new CodedfoneError('BAD_RESPONSE', text.slice(0, 200) || 'Empty response');
  return data as T;
}

/** Strip a `{ data: … }` envelope if there is one. */
const unwrap = (d: any) => (d && typeof d === 'object' && !Array.isArray(d) && d.data !== undefined ? d.data : d);
const num = (...vals: any[]) => {
  for (const v of vals) if (v !== undefined && v !== null && v !== '' && Number.isFinite(Number(v))) return Number(v);
  return undefined;
};

/** A money value from Sujan: 1500, "1500", "₦1,500.00", "NGN 1,500", or { amount | value | ngn: … } */
const money = (v: any): number | undefined => {
  if (v === undefined || v === null || v === '') return undefined;
  if (typeof v === 'number') return Number.isFinite(v) && v > 0 ? v : undefined;
  if (typeof v === 'string') {
    const n = Number(v.replace(/,/g, '').replace(/[^0-9.]/g, ''));
    return Number.isFinite(n) && n > 0 ? n : undefined;
  }
  if (typeof v === 'object') return money(v.amount ?? v.value ?? v.ngn ?? v.NGN ?? v.naira ?? v.price);
  return undefined;
};
const PRICE_KEYS = [
  'price', 'unit_price', 'selling_price', 'sell_price', 'reseller_price', 'price_ngn', 'ngn_price', 'naira_price',
  'price_per_unit', 'amount', 'cost', 'cost_price', 'unit_cost', 'rate',
];

/** Read "a.b.c" out of an object */
const pick = (o: any, path: string) => path.split('.').reduce((v, k) => (v && typeof v === 'object' ? v[k] : undefined), o);

/** Every leaf field of a product that looks like money, as "path" → example (for the admin's price-field picker) */
function moneyFields(o: any, prefix = '', out: { path: string; example: string }[] = [], depth = 0) {
  if (!o || typeof o !== 'object' || depth > 3) return out;
  for (const [k, v] of Object.entries(o)) {
    const path = prefix ? `${prefix}.${k}` : k;
    if (v && typeof v === 'object' && !Array.isArray(v)) moneyFields(v, path, out, depth + 1);
    else if (money(v) !== undefined && !/(^|\.)(id|product_id|stock|quantity|min|max|min_quantity|max_quantity|sold|count)$/i.test(path)) out.push({ path, example: String(v) });
  }
  return out;
}

/**
 * Sujan's price in naira. Sujan sends `price_minor` in kobo (400000 = ₦4,000.00) with `currency: "NGN"`;
 * any field ending in `_minor` is treated as kobo. Other currencies are not sold (price 0).
 */
function sujanPrice(p: any, priceField: string): number | undefined {
  const cur = String(p?.currency ?? 'NGN').toUpperCase();
  if (cur && cur !== 'NGN') return undefined;
  const fromField = (f: string) => {
    const v = money(pick(p, f));
    return v === undefined ? undefined : /_minor$|_kobo$/i.test(f) ? v / 100 : v;
  };
  if (priceField) return fromField(priceField);
  for (const f of ['price_minor', 'amount_minor', 'price_kobo', ...PRICE_KEYS]) {
    const v = fromField(f);
    if (v !== undefined) return v;
  }
  return undefined;
}

/** Sujan site that relative image paths ("/storage/…") are served from */
const SUJAN_ASSETS = (process.env.SUJAN_ASSET_BASE_URL || 'https://sujandepartment.com').replace(/\/+$/, '');
const ICON_KEYS = ['icon', 'icon_url', 'image', 'image_url', 'logo', 'logo_url', 'thumbnail', 'thumbnail_url', 'photo', 'avatar'];

/** The product's own image, else its platform's, else its category's: https only */
function sujanIcon(p: any): string | undefined {
  for (const src of [p, p?.platform, p?.category]) {
    if (!src || typeof src !== 'object') continue;
    for (const k of ICON_KEYS) {
      let v = src[k];
      if (v && typeof v === 'object') v = v.url ?? v.src ?? v.path;
      if (typeof v !== 'string' || !v.trim()) continue;
      v = v.trim();
      if (v.startsWith('//')) v = `https:${v}`;
      else if (v.startsWith('/')) v = `${SUJAN_ASSETS}${v}`;
      if (/^https:\/\/[^\s"'<>]+$/i.test(v) && v.length <= 500) return v;
    }
  }
  return undefined;
}

function normaliseProduct(p: any, priceField = ''): CfLogProduct | null {
  const id = p?.id ?? p?.product_id ?? p?.sku;
  if (id === undefined || id === null || id === '') return null;
  const cat = p.category ?? p.platform ?? p.group ?? p.type;
  const stock = num(p.stock, p.stock_count, p.available, p.available_stock, p.quantity_available, p.in_stock_count);
  const inStock = p.in_stock !== undefined ? Boolean(p.in_stock) : stock === undefined ? true : stock > 0;
  return {
    sku: `${SKU_PREFIX}${id}`,
    category: String((cat && typeof cat === 'object' ? cat.name ?? cat.title : cat) || 'Accounts'),
    name: String(p.name ?? p.title ?? p.product_name ?? `Product ${id}`),
    description: p.description ?? p.details ?? undefined,
    icon: sujanIcon(p),
    // the admin's chosen field wins; otherwise the first price-like field we recognise
    price: Math.round((sujanPrice(p, priceField) ?? 0) * 100) / 100,
    stock: stock ?? -1, // -1 = untracked
    in_stock: inStock,
    min: Math.max(1, num(p.min, p.min_quantity, p.min_qty) ?? 1),
    max: Math.max(1, num(p.max, p.max_quantity, p.max_qty) ?? (stock !== undefined ? Math.max(1, stock) : 20)),
    priceDebug: sujanPrice(p, priceField) !== undefined
      ? undefined
      : Object.entries(p)
          .filter(([k]) => /price|cost|amount|rate|naira|ngn/i.test(k))
          .map(([k, v]) => `${k}=${typeof v === 'object' ? JSON.stringify(v) : String(v)}`)
          .join(', ')
          .slice(0, 200) || `fields: ${Object.keys(p).join(', ').slice(0, 200)}`,
  };
}

/** Credentials come back as strings, objects ({username, password, …}) or one multi-line string. */
function credentialStrings(raw: any): string[] {
  if (raw === undefined || raw === null || raw === '') return [];
  if (typeof raw === 'string') return raw.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
  if (Array.isArray(raw)) return raw.flatMap((c) => credentialStrings(c));
  if (typeof raw === 'object') {
    const inner = raw.credentials ?? raw.credential ?? raw.details ?? raw.data ?? raw.account ?? raw.content ?? raw.value;
    if (inner !== undefined && inner !== raw) return credentialStrings(inner);
    const line = Object.entries(raw)
      .filter(([k, v]) => v !== null && v !== '' && typeof v !== 'object' && !/^(id|order_id|product_id|created_at|updated_at)$/.test(k))
      .map(([k, v]) => `${k}: ${v}`)
      .join(' | ');
    return line ? [line] : [];
  }
  return [String(raw)];
}

/** Normalised order: `{ order: { order_id, charge, status, credentials } }` (status upper-case, COMPLETED when credentials arrived). */
/**
 * A naira amount from a Sujan object: for each name, `<name>_minor` (kobo, ÷100) wins over `<name>`.
 * Sujan's reseller API sends money in kobo (e.g. price_minor: 400000 = ₦4,000).
 */
function sujanNaira(o: any, names: string[]): number | undefined {
  if (!o || typeof o !== 'object') return undefined;
  for (const n of names) {
    const kobo = num(o[`${n}_minor`], o[`${n}_kobo`]);
    if (kobo !== undefined) return Math.round(kobo) / 100;
    const naira = num(o[n]);
    if (naira !== undefined) return naira;
  }
  return undefined;
}

function normaliseOrder(d: any) {
  const o = unwrap(d)?.order ?? unwrap(d) ?? {};
  const credentials = credentialStrings(o.credentials ?? o.accounts ?? o.items ?? o.delivery ?? o.logs ?? d?.credentials);
  const status = String(o.status ?? o.state ?? (credentials.length ? 'COMPLETED' : '')).toUpperCase();
  return {
    order: {
      order_id: String(o.order_id ?? o.id ?? o.reference ?? ''),
      charge: sujanNaira(o, ['charge', 'total', 'total_price', 'amount', 'cost', 'price']),
      status: credentials.length && !/CANCEL|FAIL|REFUND/.test(status) ? 'COMPLETED' : status,
      credentials,
    },
  };
}

export const logsApi = {
  async getBalance(key: string): Promise<number> {
    const d = unwrap(await sujanRequest(key, 'GET', '/reseller/v1/balance'));
    if (typeof d === 'number') return d;
    return sujanNaira(d, ['balance', 'wallet_balance', 'available_balance', 'amount']) ?? 0;
  },

  /** One page of the catalog, normalised (the API may or may not paginate). */
  async getProducts(key: string, page: number, limit = 500, priceField = '') {
    const d = await sujanRequest(key, 'GET', `/reseller/v1/products?page=${page}&limit=${limit}&per_page=${limit}`);
    const body = unwrap(d);
    const list: any[] = Array.isArray(body) ? body : body?.products ?? body?.items ?? body?.data ?? [];
    const meta = d?.meta ?? d?.pagination ?? body?.meta ?? body?.pagination ?? d ?? {};
    const pages = num(meta.last_page, meta.total_pages, meta.pages, meta.page_count) ?? 1;
    const products = (Array.isArray(list) ? list : []).map((p) => normaliseProduct(p, priceField)).filter(Boolean) as CfLogProduct[];
    return { products, page, pages, total: num(meta.total) ?? products.length, complete: true as boolean };
  },

  /** First few products exactly as Sujan sends them, plus the fields that could be the price (admin preview). */
  async previewProducts(key: string) {
    const d = await sujanRequest(key, 'GET', `/reseller/v1/products?page=1&limit=3&per_page=3`);
    const body = unwrap(d);
    const list: any[] = Array.isArray(body) ? body : body?.products ?? body?.items ?? body?.data ?? [];
    const sample = (Array.isArray(list) ? list : []).slice(0, 3);
    const seen = new Set<string>();
    const fields = sample.flatMap((p) => moneyFields(p)).filter((f) => (seen.has(f.path) ? false : (seen.add(f.path), true)));
    const detected = ['price_minor', 'amount_minor', 'price_kobo', ...PRICE_KEYS].find((k) => sample[0] && money(sample[0][k]) !== undefined) || null;
    return {
      sample,
      // show kobo fields in naira so the admin sees the real price
      fields: fields.map((f) => (/_minor$|_kobo$/i.test(f.path) ? { ...f, example: `₦${(Number(f.example) / 100).toLocaleString('en-NG')} (sent as ${f.example} kobo)` } : f)),
      detected,
    };
  },

  /** Live stock for one product (-1 when the API doesn't say). */
  async getStock(key: string, sku: string): Promise<number> {
    const d = unwrap(await sujanRequest(key, 'GET', `/reseller/v1/products/${encodeURIComponent(String(toProductId(sku)))}/stock`));
    return num(d?.stock, d?.available, d?.stock_count, d?.quantity, typeof d === 'number' ? d : undefined) ?? -1;
  },

  async buyLogs(key: string, sku: string, quantity: number) {
    return normaliseOrder(await sujanRequest(key, 'POST', '/reseller/v1/orders', { product_id: toProductId(sku), quantity }));
  },

  /** Not in the published guide (orders are delivered at once); kept for re-checking stuck orders. */
  async getOrder(key: string, orderId: string) {
    return normaliseOrder(await sujanRequest(key, 'GET', `/reseller/v1/orders/${encodeURIComponent(orderId)}`));
  },
};

/* ------------------------------------------------------------------ */
/* Boost Socials (SMM)                                                 */
/* ------------------------------------------------------------------ */

export interface CfSmmService {
  sku: string;
  name: string;
  category: string;
  type: string;
  price_per_1000: number;
  min: number;
  max: number;
  orderable: boolean;
}

export const smmApi = {
  async getBalance(key: string): Promise<number> {
    const d = await requestJson<{ balance: number }>('smm', key, 'getBalance');
    return Number(d.balance) || 0;
  },
  getServices: (key: string, page: number, limit = 500) =>
    requestJson<{ services: CfSmmService[]; page: number; pages: number; total: number }>('smm', key, 'getServices', {
      page,
      limit,
    }),
  placeOrder: (key: string, sku: string, link: string, quantity: number, requestId: string) =>
    requestJson<{ order: any; duplicate?: boolean }>(
      'smm',
      key,
      'placeOrder',
      { sku, link, quantity, request_id: requestId },
      'POST'
    ),
  getOrder: (key: string, orderId: string) => requestJson<{ order: any }>('smm', key, 'getOrder', { order_id: orderId }),
};
