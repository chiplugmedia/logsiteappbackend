import { query, queryRow } from '@/lib/db';
import { ensureCodedfoneTables } from '@/lib/codedfone/schema';
import { detectPlatform, numberServices, numberCountries, accountProducts, boostCategories } from '@/lib/codedfone/catalog';
import {
  placeOrder,
  getOrderForUser,
  listOrdersForUser,
  cancelNumber,
  ShopError,
  type CfOrderProduct,
} from '@/lib/codedfone/orders';
import {
  purchaseVtu,
  getVtuOrder,
  listVtuOrdersForUser,
  getVtuCatalog,
  validateMeter,
  validateIuc,
  validateBetting,
  VtuError,
  VTU_TYPES,
  type VtuType,
} from '@/lib/vtu';
import { ApiKeyError } from '@/lib/apiKeys';

/**
 * Shared logic for the public reseller API (/api/v1 REST and /api/v2 SMM-panel format).
 * Every purchase goes through the same wallet-safe functions the website uses.
 */

export type ApiProduct = 'boost' | 'number' | 'account' | 'bill';
const TO_CF: Record<string, CfOrderProduct> = { boost: 'smm', number: 'number', account: 'log' };
const FROM_CF: Record<CfOrderProduct, ApiProduct> = { smm: 'boost', number: 'number', log: 'account' };
const REF_PRODUCT: Record<string, ApiProduct> = { BST: 'boost', NUM: 'number', ACC: 'account', BIL: 'bill' };

export class ApiError extends Error {
  status: number;
  code: string;
  constructor(message: string, status = 400, code = 'BAD_REQUEST') {
    super(message);
    this.status = status;
    this.code = code;
  }
}

const SHOP_CODES: Record<number, string> = {
  400: 'BAD_REQUEST',
  402: 'INSUFFICIENT_BALANCE',
  403: 'FORBIDDEN',
  404: 'NOT_FOUND',
  409: 'UNAVAILABLE',
  429: 'TOO_EARLY',
  502: 'UNDER_REVIEW',
  503: 'SERVICE_UNAVAILABLE',
};

/** Turns any thrown error into { status, code, message } that is safe to show a reseller. */
export function toApiError(err: any): { status: number; code: string; message: string } {
  if (err instanceof ApiError || err instanceof ApiKeyError) return { status: err.status, code: err.code, message: err.message };
  if (err instanceof ShopError) return { status: err.status, code: SHOP_CODES[err.status] || 'ERROR', message: err.message };
  if (err instanceof VtuError) {
    if (err.code === 'NSF') return { status: 402, code: 'INSUFFICIENT_BALANCE', message: err.message };
    if (err.code === 'REVIEW') return { status: 502, code: 'UNDER_REVIEW', message: err.message };
    if (err.code === 'DUPLICATE') return { status: 409, code: 'DUPLICATE', message: err.message };
    if (err.status >= 500 || err.code === 'UNAUTHORIZED' || err.code === 'RATE_LIMITED') {
      return { status: 503, code: 'SERVICE_UNAVAILABLE', message: 'Bill payments are busy right now. Please try again shortly.' };
    }
    return { status: err.status === 404 ? 404 : 400, code: err.status === 404 ? 'NOT_FOUND' : 'BAD_REQUEST', message: err.message };
  }
  console.error('[Reseller API]', err);
  return { status: 500, code: 'SERVER_ERROR', message: 'Something went wrong on our side. You have not been charged.' };
}

/* ------------------------------------------------------------------ */
/* Account                                                              */
/* ------------------------------------------------------------------ */

export async function apiBalance(username: string) {
  const u = await queryRow<any>('SELECT funds FROM users WHERE username = ? LIMIT 1', [username]);
  if (!u) throw new ApiError('Account not found.', 404, 'NOT_FOUND');
  return { balance: Math.round((parseFloat(u.funds || '0') || 0) * 100) / 100, currency: 'NGN' };
}

/* ------------------------------------------------------------------ */
/* Catalogue                                                            */
/* ------------------------------------------------------------------ */

export async function apiBoostServices(category?: string | null) {
  await ensureCodedfoneTables();
  const params: any[] = [];
  let where = 'is_active = 1 AND is_available = 1 AND orderable = 1';
  if (category) {
    where += ' AND category = ?';
    params.push(category);
  }
  const rows = await query<any>(
    `SELECT sku, category, name, COALESCE(custom_price_per_1000, price_per_1000) AS rate, min_qty, max_qty
       FROM cf_smm_services WHERE ${where} ORDER BY category ASC, rate ASC, name ASC`,
    params
  );
  return rows.map((r: any) => ({
    service: String(r.sku),
    name: r.name,
    category: r.category,
    platform: detectPlatform(r.category, r.name),
    ratePer1000: Number(r.rate),
    min: Number(r.min_qty) || 1,
    max: Number(r.max_qty) || 1,
  }));
}

export const apiBoostCategories = async () =>
  (await boostCategories()).map((c) => ({ category: c.category, services: c.services, fromRatePer1000: c.fromRate, platform: c.platform }));

export const apiNumberServices = async () =>
  (await numberServices()).map((s) => ({ service: s.code, name: s.name, countries: s.countries, fromPrice: s.fromPrice, stock: s.stock, platform: s.platform }));

export async function apiNumberCountries(service: string | null) {
  if (!service) throw new ApiError('Add ?service= (a code from /numbers/services).', 400);
  return (await numberCountries(service)).map((c) => ({ country: c.id, name: c.name, price: c.price, stock: c.stock }));
}

export const apiAccounts = async () =>
  (await accountProducts()).map((p) => ({
    product: p.sku,
    name: p.name,
    category: p.category,
    platform: p.platform,
    description: p.description,
    price: p.price,
    inStock: p.inStock,
    stock: p.stock,
    min: p.min,
    max: p.max,
  }));

export async function apiBillCatalog(type: string) {
  if (!VTU_TYPES.includes(type as VtuType)) throw new ApiError(`Unknown bill type. Use one of: ${VTU_TYPES.join(', ')}.`, 404, 'NOT_FOUND');
  const c: any = await getVtuCatalog(type as VtuType);
  if (!c?.enabled) throw new ApiError('Bill payments are not available right now.', 503, 'SERVICE_UNAVAILABLE');
  const { enabled, ...rest } = c;
  return { type, ...rest };
}

export async function apiBillValidate(q: URLSearchParams | Record<string, any>) {
  const get = (k: string) => (q instanceof URLSearchParams ? q.get(k) : q[k]);
  const type = get('type');
  if (type === 'electricity') return validateMeter({ disco: get('disco'), meterNumber: get('meterNumber'), meterType: get('meterType') });
  if (type === 'cable') return validateIuc({ cable: get('cable'), iuc: get('iuc') });
  if (type === 'betting') return validateBetting({ bookmaker: get('bookmaker'), customerId: get('customerId') });
  throw new ApiError('type must be electricity, cable or betting.', 400);
}

/* ------------------------------------------------------------------ */
/* Orders                                                               */
/* ------------------------------------------------------------------ */

/** Website order → API order (product renamed, internal fields dropped). */
export function apiOrder(o: any) {
  const { serverNow, title, service, ...rest } = o;
  return { ...rest, product: FROM_CF[o.product as CfOrderProduct] || o.product, name: title, service };
}

export function apiBillOrder(o: any) {
  const { type, title, ...rest } = o;
  return { ...rest, product: 'bill' as const, billType: type, name: title };
}

export async function apiPlaceOrder(username: string, body: any) {
  const product = String(body?.product || '');
  if (product === 'bill') return apiPayBill(username, body);
  const cf = TO_CF[product];
  if (!cf) throw new ApiError('product must be boost, number, account or bill.', 400);
  const order = await placeOrder(username, {
    product: cf,
    // boost: service + link + quantity · number: service + country · account: product + quantity
    sku: cf === 'smm' ? body.service : cf === 'log' ? body.product_id ?? body.sku ?? body.productId : undefined,
    service: cf === 'number' ? body.service : undefined,
    country: cf === 'number' && body.country !== undefined ? Number(body.country) : undefined,
    quantity: body.quantity !== undefined ? Number(body.quantity) : undefined,
    link: body.link,
  });
  return apiOrder(order);
}

export async function apiPayBill(username: string, body: any) {
  const { product, key, ...input } = body || {};
  const type = input.type ?? input.billType;
  return apiBillOrder(await purchaseVtu(username, { ...input, type }));
}

function parseRef(ref: string): { product: ApiProduct; id: number } {
  const m = /^([A-Z]{3})-?(\d{1,10})$/i.exec(String(ref || '').trim());
  const product = m && REF_PRODUCT[m[1].toUpperCase()];
  if (!m || !product) throw new ApiError('Unknown order reference. It looks like BST-000123.', 404, 'NOT_FOUND');
  return { product, id: Number(m[2]) };
}

export async function apiGetOrder(username: string, ref: string) {
  const { product, id } = parseRef(ref);
  if (product === 'bill') return apiBillOrder(await getVtuOrder(username, id));
  const o = await getOrderForUser(username, id, true);
  if (FROM_CF[o.product as CfOrderProduct] !== product) throw new ApiError('Order not found.', 404, 'NOT_FOUND');
  return apiOrder(o);
}

export async function apiListOrders(username: string, product: string | null, limitRaw: string | null) {
  const limit = Math.min(Math.max(Math.floor(Number(limitRaw) || 50), 1), 100);
  if (product && !['boost', 'number', 'account', 'bill'].includes(product)) throw new ApiError('product must be boost, number, account or bill.', 400);
  const out: any[] = [];
  if (product !== 'bill') out.push(...(await listOrdersForUser(username, product ? TO_CF[product] : undefined, limit)).map(apiOrder));
  if (!product || product === 'bill') out.push(...(await listVtuOrdersForUser(username, limit)).map(apiBillOrder));
  out.sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());
  return out.slice(0, limit);
}

export async function apiCancelOrder(username: string, ref: string) {
  const { product, id } = parseRef(ref);
  if (product !== 'number') throw new ApiError('Only number orders can be cancelled.', 400);
  return apiOrder(await cancelNumber(username, id));
}
