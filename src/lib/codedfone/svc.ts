import { CodedfoneError, type CfLogProduct } from './client';

/* ------------------------------------------------------------------ */
/* ShopViaClone22: a second Buy Accounts supplier, next to Sujan.      */
/*                                                                     */
/*  GET  /api/profile.php?api_key=…                    → balance       */
/*  GET  /api/products.php?api_key=…                   → catalogue     */
/*  GET  /api/product.php?api_key=…&product=<id>       → one product   */
/*  GET  /api/order.php?api_key=…&order=<trans_id>     → one order     */
/*  POST /api/buy_product  (form-data: action=buyProduct, id, amount,   */
/*       api_key) → { status, msg, trans_id, data: ["login|pass", …] }  */
/*                                                                     */
/* Only the buy response is documented, so the others are read         */
/* defensively. Prices are in USD: the admin sets how many naira $1 is   */
/* worth (svc_rate) and sync converts.                                  */
/* Products are stored with sku "svc-<id>".                            */
/* ------------------------------------------------------------------ */

export const SVC_PREFIX = 'svc-';
const BASE = (process.env.SVC_API_BASE_URL || 'https://shopviaclone22.com/api').replace(/\/+$/, '');

export const isSvcSku = (sku: string) => String(sku).startsWith(SVC_PREFIX);
const toId = (sku: string) => String(sku).slice(SVC_PREFIX.length);

const num = (...vals: any[]) => {
  for (const v of vals) {
    if (v === undefined || v === null || v === '') continue;
    const n = typeof v === 'number' ? v : Number(String(v).replace(/,/g, '').replace(/[^0-9.\-]/g, ''));
    if (Number.isFinite(n)) return n;
  }
  return undefined;
};

/** Map the supplier's (often Vietnamese) message onto our error codes */
function svcErrorCode(msg: string): string {
  const m = msg.toLowerCase();
  if (/api.?key|token|không hợp lệ|invalid key|unauthor/.test(m)) return 'BAD_KEY';
  if (/số dư|so du|balance|insufficient|không đủ tiền|nạp/.test(m)) return 'NO_BALANCE';
  if (/hết hàng|het hang|out of stock|không đủ (hàng|số lượng)|sold out|stock/.test(m)) return 'OUT_OF_STOCK';
  if (/sản phẩm|product|not found|không tồn tại/.test(m)) return 'BAD_SKU';
  if (/số lượng|amount|quantity/.test(m)) return 'BAD_QUANTITY';
  return 'ERROR';
}

async function parse(res: Response, what: string): Promise<any> {
  const text = await res.text();
  let json: any = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    /* not JSON */
  }
  const status = String(json?.status ?? '').toLowerCase();
  if (!res.ok || !json || status === 'error' || status === 'fail' || status === 'failed') {
    const msg = String(json?.msg ?? json?.message ?? json?.error ?? (text.slice(0, 160) || `HTTP ${res.status}`));
    console.error(`[ShopViaClone] ${what} failed`, res.status, msg.slice(0, 300));
    throw new CodedfoneError(res.status === 401 || res.status === 403 ? 'BAD_KEY' : svcErrorCode(msg), msg.slice(0, 200));
  }
  return json;
}

async function svcGet(file: string, key: string, params: Record<string, string> = {}, what = file) {
  if (!key) throw new CodedfoneError('BAD_KEY', 'ShopViaClone22 API key is not set');
  const qs = new URLSearchParams({ api_key: key, ...params }).toString();
  let res: Response;
  try {
    res = await fetch(`${BASE}/${file}?${qs}`, { headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(30_000), cache: 'no-store' });
  } catch (e: any) {
    throw new CodedfoneError('TRY_AGAIN', `Could not reach ShopViaClone22 (${e?.message || 'network'})`);
  }
  return parse(res, what);
}

/** The product list from any of the usual shapes (flat list, or categories → products) */
function productList(body: any): { raw: any; category: string }[] {
  const out: { raw: any; category: string }[] = [];
  const catName = (c: any) => String(c?.name ?? c?.title ?? c?.category ?? '').trim();
  const walk = (list: any, category: string) => {
    if (!Array.isArray(list)) return;
    for (const item of list) {
      if (!item || typeof item !== 'object') continue;
      const children = item.products ?? item.items ?? item.product ?? item.data;
      if (Array.isArray(children)) walk(children, catName(item) || category);
      else out.push({ raw: item, category: catName(item.category) || String(item.category_name ?? item.categoryName ?? '') || category });
    }
  };
  const root = body?.data ?? body;
  if (Array.isArray(root)) walk(root, '');
  else if (root && typeof root === 'object') {
    walk(root.categories ?? root.category ?? root.products ?? root.items ?? root.list, '');
    if (!out.length) {
      // keyed object: { "3": {…}, "4": {…} }
      walk(Object.values(root).filter((v) => v && typeof v === 'object' && !Array.isArray(v)), '');
    }
  }
  return out;
}

const ICON_KEYS = ['icon', 'image', 'img', 'logo', 'thumbnail', 'flag_img'];
function iconOf(p: any): string | undefined {
  for (const k of ICON_KEYS) {
    let v = p?.[k];
    if (typeof v !== 'string' || !v.trim()) continue;
    v = v.trim();
    if (v.startsWith('//')) v = `https:${v}`;
    else if (v.startsWith('/')) v = `${BASE.replace(/\/api$/, '')}${v}`;
    if (/^https:\/\/[^\s"'<>]+$/i.test(v) && v.length <= 500) return v;
  }
  return undefined;
}

/** One supplier product → our shape. `price` stays in the supplier's currency here: sync converts with svc_rate. */
function normalise(raw: any, category: string): CfLogProduct | null {
  const id = raw?.id ?? raw?.product_id ?? raw?.code;
  if (id === undefined || id === null || id === '') return null;
  const stock = num(raw.amount, raw.stock, raw.quantity, raw.available, raw.count, raw.instock, raw.in_stock_count);
  const price = num(raw.price, raw.money, raw.cost, raw.unit_price) ?? 0;
  const min = Math.max(1, num(raw.min, raw.min_amount, raw.min_buy) ?? 1);
  return {
    sku: `${SVC_PREFIX}${id}`,
    category: category || 'Accounts',
    name: String(raw.name ?? raw.title ?? raw.product_name ?? `Product ${id}`).trim(),
    description: raw.description ?? raw.content ?? raw.note ?? undefined,
    icon: iconOf(raw),
    price: price > 0 ? price : 0,
    stock: stock ?? -1,
    in_stock: stock === undefined ? true : stock > 0,
    min,
    max: Math.max(min, num(raw.max, raw.max_amount, raw.max_buy) ?? (stock !== undefined ? Math.max(1, stock) : 20)),
    priceDebug: price > 0 ? undefined : `fields: ${Object.keys(raw).join(', ').slice(0, 200)}`,
  };
}

/** Login strings from the buy / order response ("uid|pass|…" lines) */
function creds(v: any): string[] {
  if (v === undefined || v === null || v === '') return [];
  if (typeof v === 'string') return v.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
  if (Array.isArray(v)) return v.flatMap(creds);
  if (typeof v === 'object') {
    const inner = v.account ?? v.accounts ?? v.data ?? v.content ?? v.value ?? v.detail;
    if (inner !== undefined && inner !== v) return creds(inner);
    return [Object.values(v).filter((x) => typeof x !== 'object').join('|')].filter(Boolean);
  }
  return [String(v)];
}

export const svcApi = {
  /** Balance in the supplier's currency */
  async getBalance(key: string): Promise<number> {
    const d = await svcGet('profile.php', key, {}, 'profile');
    const u = d?.data ?? d?.user ?? d;
    return num(u?.money, u?.balance, u?.coin, u?.total_money, d?.money, d?.balance) ?? 0;
  },

  /** The whole catalogue (prices still in the supplier's currency) */
  async getProducts(key: string): Promise<CfLogProduct[]> {
    const d = await svcGet('products.php', key, {}, 'products');
    return productList(d)
      .map((x) => normalise(x.raw, x.category))
      .filter(Boolean) as CfLogProduct[];
  },

  /** First products exactly as the supplier sends them (admin preview) */
  async previewProducts(key: string) {
    const d = await svcGet('products.php', key, {}, 'products');
    const list = productList(d);
    return { topLevel: d && typeof d === 'object' ? Object.keys(d) : [], sample: list.slice(0, 3).map((x) => x.raw), total: list.length };
  },

  /** Live stock (-1 when the API doesn't say) */
  async getStock(key: string, sku: string): Promise<number> {
    const d = await svcGet('product.php', key, { product: toId(sku) }, 'product');
    const p = d?.data ?? d?.product ?? d;
    const one = Array.isArray(p) ? p[0] : p;
    return num(one?.amount, one?.stock, one?.quantity, one?.available, one?.count) ?? -1;
  },

  /** Buy: credentials come back in `data` */
  async buyLogs(key: string, sku: string, quantity: number) {
    if (!key) throw new CodedfoneError('BAD_KEY', 'ShopViaClone22 API key is not set');
    const form = new FormData();
    form.set('action', 'buyProduct');
    form.set('id', toId(sku));
    form.set('amount', String(quantity));
    form.set('api_key', key);
    let res: Response;
    try {
      res = await fetch(`${BASE}/buy_product`, { method: 'POST', body: form, headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(60_000), cache: 'no-store' });
    } catch (e: any) {
      // the order may or may not have gone through: let the caller keep it for review
      throw new CodedfoneError('TRY_AGAIN', `Could not reach ShopViaClone22 (${e?.message || 'network'})`);
    }
    const d = await parse(res, 'buy');
    const credentials = creds(d?.data ?? d?.accounts ?? d?.account);
    return {
      order: {
        order_id: String(d?.trans_id ?? d?.order ?? d?.order_id ?? ''),
        // the supplier's charge is in its own currency: our cost stays the synced naira cost
        charge: undefined as number | undefined,
        status: credentials.length ? 'COMPLETED' : String(d?.status ?? '').toUpperCase(),
        credentials,
      },
    };
  },

  async getOrder(key: string, orderId: string) {
    const d = await svcGet('order.php', key, { order: orderId }, 'order');
    const o = d?.data && !Array.isArray(d.data) ? d.data : d;
    const credentials = creds(o?.accounts ?? o?.account ?? o?.data ?? d?.data);
    return {
      order: {
        order_id: String(o?.trans_id ?? orderId),
        charge: undefined as number | undefined,
        status: credentials.length ? 'COMPLETED' : String(o?.status ?? '').toUpperCase(),
        credentials,
      },
    };
  },
};
