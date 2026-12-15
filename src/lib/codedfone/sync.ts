import { getDbPool, query, queryRow, execute } from '@/lib/db';
import { ensureCodedfoneTables } from './schema';
import { numbersApi, logsApi, smmApi, CfProduct, CfLogProduct, CfSmmService } from './client';
import { svcApi, isSvcSku, SVC_PREFIX } from './svc';

export interface CfSettings {
  numbers_api_key: string;
  logs_api_key: string;
  smm_api_key: string;
  numbers_markup: number;
  logs_markup: number;
  /** Sujan product field that holds the price (e.g. "price" or "pricing.amount"); '' = detect */
  logs_price_field: string;
  /** ShopViaClone22 (second Buy Accounts supplier) */
  svc_api_key: string;
  /** naira per 1 unit of ShopViaClone22's price currency; 0 = not set (its products are not synced) */
  svc_rate: number;
  smm_markup: number;
  auto_sync: boolean;
  sync_interval_minutes: number;
  last_sync_at: string | null;
}

export interface SyncResult {
  product: CfProduct;
  status: 'success' | 'failed' | 'skipped';
  added: number;
  updated: number;
  removed: number;
  skipped: number;
  message: string;
}

/* ------------------------------------------------------------------ */
/* Settings                                                            */
/* ------------------------------------------------------------------ */

/** DB values win; env vars (CODEDFONE_NUMBERS_KEY / _LOGS_KEY / _SMM_KEY) are fallbacks. */
export async function getCfSettings(): Promise<CfSettings> {
  await ensureCodedfoneTables();
  const row = await queryRow<any>('SELECT * FROM cf_settings WHERE id = 1');
  return {
    numbers_api_key: row?.numbers_api_key || process.env.CODEDFONE_NUMBERS_KEY || '',
    logs_api_key: row?.logs_api_key || process.env.CODEDFONE_LOGS_KEY || '',
    smm_api_key: row?.smm_api_key || process.env.CODEDFONE_SMM_KEY || '',
    numbers_markup: Number(row?.numbers_markup ?? 20),
    logs_markup: Number(row?.logs_markup ?? 5),
    logs_price_field: String(row?.logs_price_field || ''),
    svc_api_key: row?.svc_api_key || process.env.SVC_API_KEY || '',
    svc_rate: Number(row?.svc_rate ?? 0) || 0,
    smm_markup: Number(row?.smm_markup ?? 20),
    auto_sync: Number(row?.auto_sync ?? 1) === 1,
    sync_interval_minutes: Number(row?.sync_interval_minutes ?? 60),
    last_sync_at: row?.last_sync_at ? new Date(row.last_sync_at).toISOString() : null,
  };
}

export function keyFor(settings: CfSettings, product: CfProduct): string {
  if (product === 'logs') return settings.logs_api_key || settings.svc_api_key;
  return product === 'numbers' ? settings.numbers_api_key : settings.smm_api_key;
}

/** Buy Accounts has two suppliers: Sujan ("sd-…") and ShopViaClone22 ("svc-…"). Pick by the product's sku. */
export interface LogsSupplier {
  name: string;
  key: string;
  getStock(key: string, sku: string): Promise<number>;
  buyLogs(key: string, sku: string, quantity: number): Promise<{ order: { order_id: string; charge?: number; status: string; credentials: string[] } }>;
  getOrder(key: string, orderId: string): Promise<{ order: { order_id: string; charge?: number; status: string; credentials: string[] } }>;
}
export function logsSupplierFor(settings: CfSettings, sku: string): LogsSupplier {
  return isSvcSku(sku)
    ? { name: 'ShopViaClone22', key: settings.svc_api_key, getStock: svcApi.getStock, buyLogs: svcApi.buyLogs, getOrder: svcApi.getOrder }
    : { name: 'Sujan', key: settings.logs_api_key, getStock: logsApi.getStock, buyLogs: logsApi.buyLogs as any, getOrder: logsApi.getOrder as any };
}

export const sellPrice = (cost: number, markupPct: number) => Math.ceil(cost * (1 + markupPct / 100));

/** Re-apply markup to every synced row (used after the admin changes a markup). */
export async function repriceAll(settings: CfSettings): Promise<void> {
  await execute('UPDATE cf_number_services SET price = CEIL(cost * (1 + ? / 100)) WHERE cost IS NOT NULL', [
    settings.numbers_markup,
  ]);
  await execute('UPDATE cf_log_products SET price = CEIL(cost * (1 + ? / 100))', [settings.logs_markup]);
  await execute('UPDATE cf_smm_services SET price_per_1000 = CEIL(cost_per_1000 * (1 + ? / 100))', [settings.smm_markup]);
}

/* ------------------------------------------------------------------ */
/* Helpers                                                             */
/* ------------------------------------------------------------------ */

/** Excludes United States entries ("United States", "USA", "U.S.A.", "US", "America"...). */
export function isUsCountry(name: string): boolean {
  const n = ` ${String(name).toLowerCase().replace(/[^a-z]+/g, ' ').trim()} `;
  return (
    n.includes(' united states ') ||
    n.includes(' usa ') ||
    n.includes(' u s ') ||
    n.trim() === 'us' ||
    n.trim() === 'america' ||
    n.includes(' us virtual ') ||
    n.includes(' usa virtual ')
  );
}

function mysqlNow(): string {
  return new Date().toISOString().slice(0, 19).replace('T', ' ');
}

async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let i = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (i < items.length) {
      const idx = i++;
      out[idx] = await fn(items[idx]);
    }
  });
  await Promise.all(workers);
  return out;
}

/** Multi-row INSERT ... ON DUPLICATE KEY UPDATE in chunks (plain query, not prepared). */
async function bulkUpsert(table: string, columns: string[], updateCols: string[], rows: any[][]): Promise<void> {
  if (!rows.length) return;
  const pool = getDbPool();
  const colSql = columns.map((c) => `\`${c}\``).join(', ');
  const updSql = updateCols.map((c) => `\`${c}\` = VALUES(\`${c}\`)`).join(', ');
  const tuple = `(${columns.map(() => '?').join(', ')})`;
  for (let i = 0; i < rows.length; i += 500) {
    const chunk = rows.slice(i, i + 500);
    await pool.query(
      `INSERT INTO \`${table}\` (${colSql}) VALUES ${chunk.map(() => tuple).join(', ')} ON DUPLICATE KEY UPDATE ${updSql}`,
      chunk.flat()
    );
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const trunc = (s: any, n: number) => String(s ?? '').slice(0, n);

/* ------------------------------------------------------------------ */
/* Product syncs                                                       */
/* ------------------------------------------------------------------ */

async function syncNumbers(settings: CfSettings): Promise<Omit<SyncResult, 'product' | 'status' | 'message'> & { note: string }> {
  const key = settings.numbers_api_key;
  const now = mysqlNow();

  const countriesRaw = await numbersApi.getCountries(key);
  const countries = Object.entries(countriesRaw || {})
    .map(([id, name]) => ({ id: Number(id), name: String(name).trim() }))
    .filter((c) => Number.isFinite(c.id) && c.id > 0 && c.name);

  const usIds = countries.filter((c) => isUsCountry(c.name)).map((c) => c.id);
  const allowed = countries.filter((c) => !usIds.includes(c.id));
  const allowedIds = new Set(allowed.map((c) => c.id));

  // Purge any US data that may already exist
  const usExisting = await query<any>('SELECT id, name FROM cf_countries');
  const usRowIds = Array.from(
    new Set([...usIds, ...usExisting.filter((c: any) => isUsCountry(c.name)).map((c: any) => Number(c.id))])
  );
  if (usRowIds.length) {
    const ph = usRowIds.map(() => '?').join(',');
    await execute(`DELETE FROM cf_number_services WHERE country_id IN (${ph})`, usRowIds);
    await execute(`DELETE FROM cf_countries WHERE id IN (${ph})`, usRowIds);
  }

  await bulkUpsert(
    'cf_countries',
    ['id', 'name', 'is_available', 'synced_at'],
    ['name', 'is_available', 'synced_at'],
    allowed.map((c) => [c.id, trunc(c.name, 120), 1, now])
  );
  await execute('UPDATE cf_countries SET is_available = 0 WHERE synced_at IS NULL OR synced_at <> ?', [now]);

  // Service names per country
  const serviceNames = new Map<string, string>();
  let skipped = usIds.length;
  await mapLimit(allowed, 12, async (c) => {
    try {
      const svc = await numbersApi.getServices(key, c.id);
      for (const [code, name] of Object.entries(svc || {})) {
        if (!serviceNames.has(code)) serviceNames.set(code, String(name));
      }
    } catch {
      skipped++;
    }
  });

  // Prices: one call per service returns every country
  const existing = new Set(
    (await query<any>('SELECT country_id, service_code FROM cf_number_services')).map(
      (r: any) => `${r.country_id}:${r.service_code}`
    )
  );
  const rows: any[][] = [];
  let added = 0;
  let updated = 0;
  await mapLimit(Array.from(serviceNames.keys()), 12, async (code) => {
    try {
      const prices = await numbersApi.getPrices(key, code);
      for (const [countryId, bySvc] of Object.entries(prices || {})) {
        const cid = Number(countryId);
        if (!allowedIds.has(cid)) continue; // drops US + unknown countries
        const p = (bySvc as any)?.[code];
        if (!p || p.cost === undefined || p.cost === null) continue;
        const cost = Number(p.cost);
        if (!Number.isFinite(cost) || cost <= 0) continue;
        existing.has(`${cid}:${code}`) ? updated++ : added++;
        rows.push([
          cid,
          trunc(code, 40),
          trunc(serviceNames.get(code) || code, 160),
          cost,
          sellPrice(cost, settings.numbers_markup),
          Math.max(0, Number(p.count) || 0),
          1,
          now,
        ]);
      }
    } catch {
      skipped++;
    }
  });

  await bulkUpsert(
    'cf_number_services',
    ['country_id', 'service_code', 'name', 'cost', 'price', 'stock', 'is_available', 'synced_at'],
    ['name', 'cost', 'price', 'stock', 'is_available', 'synced_at'],
    rows
  );
  const gone = await execute(
    'UPDATE cf_number_services SET is_available = 0 WHERE is_available = 1 AND (synced_at IS NULL OR synced_at <> ?)',
    [now]
  );

  return {
    added,
    updated,
    removed: gone.affectedRows,
    skipped,
    note: `${allowed.length} countries, ${serviceNames.size} services${usIds.length ? `, ${usIds.length} US entr${usIds.length === 1 ? 'y' : 'ies'} excluded` : ''}`,
  };
}

async function fetchAllLogProducts(key: string, priceField = ''): Promise<CfLogProduct[]> {
  for (let attempt = 0; attempt < 4; attempt++) {
    const all: CfLogProduct[] = [];
    let page = 1;
    let pages = 1;
    let incomplete = false;
    do {
      const d = await logsApi.getProducts(key, page, 500, priceField);
      if (d.complete === false) {
        incomplete = true;
        break;
      }
      all.push(...(d.products || []));
      pages = Number(d.pages) || 1;
      page++;
    } while (page <= pages && page <= 200);
    if (!incomplete) return all;
    await sleep(5000); // catalog still loading on the provider's side — restart from page 1
  }
  throw new Error('Buy Accounts catalog is still loading; try again in a minute.');
}

/** US eSIMs are US numbers — excluded like the Buy Numbers US entries. */
export function isUsNumberProduct(category: string, name: string): boolean {
  const text = `${category} ${name}`;
  if (!/\besim\b|\be-sim\b/i.test(text)) return false;
  return /united states|\busa\b|\bu\.s\.a?\b|\bus\b/i.test(text);
}

async function syncLogs(settings: CfSettings) {
  const now = mysqlNow();
  // Each supplier is fetched on its own: one failing doesn't hide the other's products
  const all: CfLogProduct[] = [];
  const synced: string[] = []; // sku prefixes refreshed in this run
  const notes: string[] = [];
  const errors: string[] = [];
  if (settings.logs_api_key) {
    try {
      const sujan = await fetchAllLogProducts(settings.logs_api_key, settings.logs_price_field);
      all.push(...sujan);
      synced.push('sd-');
      notes.push(`Sujan ${sujan.length}`);
    } catch (e: any) {
      errors.push(`Sujan: ${e?.message || e}`);
    }
  }
  if (settings.svc_api_key && settings.svc_rate > 0) {
    try {
      const svc = await svcApi.getProducts(settings.svc_api_key);
      // supplier prices are in its own currency: convert to naira before the markup
      for (const p of svc) p.price = p.price > 0 ? Math.round(p.price * settings.svc_rate * 100) / 100 : 0;
      all.push(...svc);
      synced.push(SVC_PREFIX);
      notes.push(`ShopViaClone22 ${svc.length}`);
    } catch (e: any) {
      errors.push(`ShopViaClone22: ${e?.message || e}`);
    }
  } else if (settings.svc_api_key) {
    notes.push('ShopViaClone22 skipped: set its naira rate first');
  }
  if (!synced.length && errors.length) throw new Error(errors.join(' | '));
  const products = all.filter((p) => !isUsNumberProduct(p?.category || '', p?.name || ''));
  const excluded = all.length - products.length;
  if (excluded) {
    // purge any US eSIMs imported earlier
    const rows = await query<any>('SELECT sku, category, name FROM cf_log_products');
    const bad = rows.filter((r: any) => isUsNumberProduct(r.category, r.name)).map((r: any) => r.sku);
    if (bad.length) await execute(`DELETE FROM cf_log_products WHERE sku IN (${bad.map(() => '?').join(',')})`, bad);
  }
  const existing = new Set((await query<any>('SELECT sku FROM cf_log_products')).map((r: any) => r.sku));
  let added = 0;
  let updated = 0;
  const rows = products
    .filter((p) => p && p.sku)
    .map((p) => {
      existing.has(p.sku) ? updated++ : added++;
      const cost = Number(p.price) || 0;
      return [
        trunc(p.sku, 80),
        trunc(p.category, 160),
        trunc(p.name, 255),
        p.description ? String(p.description) : null,
        p.icon ? trunc(p.icon, 500) : null,
        cost,
        sellPrice(cost, settings.logs_markup),
        Number.isFinite(Number(p.stock)) ? Number(p.stock) : 0,
        p.in_stock ? 1 : 0,
        Math.max(1, Number(p.min) || 1),
        Math.max(1, Number(p.max) || 1),
        1,
        now,
      ];
    });
  await bulkUpsert(
    'cf_log_products',
    ['sku', 'category', 'name', 'description', 'icon_url', 'cost', 'price', 'stock', 'in_stock', 'min_qty', 'max_qty', 'is_available', 'synced_at'],
    ['category', 'name', 'description', 'icon_url', 'cost', 'price', 'stock', 'in_stock', 'min_qty', 'max_qty', 'is_available', 'synced_at'],
    rows
  );
  // Hide products a refreshed supplier no longer lists, and every product of a supplier whose key was removed.
  // A supplier that failed this time keeps its products as they were.
  let goneRows = 0;
  for (const prefix of synced) {
    const g = await execute(
      'UPDATE cf_log_products SET is_available = 0 WHERE is_available = 1 AND sku LIKE ? AND (synced_at IS NULL OR synced_at <> ?)',
      [`${prefix}%`, now]
    );
    goneRows += g.affectedRows;
  }
  const off: string[] = [];
  if (!settings.logs_api_key) off.push("sku NOT LIKE 'svc-%'");
  if (!settings.svc_api_key) off.push("sku LIKE 'svc-%'");
  for (const cond of off) {
    const g = await execute(`UPDATE cf_log_products SET is_available = 0 WHERE is_available = 1 AND ${cond}`);
    goneRows += g.affectedRows;
  }
  const gone = { affectedRows: goneRows };
  return {
    added,
    updated,
    removed: gone.affectedRows,
    skipped: excluded,
    note: (() => {
      // products Sujan sent without a price we could read: they get ₦0 and are hidden from users
      const noPrice = products.filter((p) => !(Number(p.price) > 0));
      if (noPrice.length) console.warn('[Sync logs] no price for', noPrice.length, 'products; e.g.', noPrice[0].sku, noPrice[0].priceDebug);
      return (
        `${rows.length} products (${notes.join(', ')}), sell price = cost + ${settings.logs_markup}%` +
        (errors.length ? `. Failed: ${errors.join(' | ')}` : '') +
        (excluded ? `, ${excluded} US eSIM excluded` : '') +
        (noPrice.length ? `. ${noPrice.length} had no readable Sujan price (e.g. ${noPrice[0].priceDebug || noPrice[0].sku})` : '')
      );
    })(),
  };
}

async function syncSmm(settings: CfSettings) {
  const now = mysqlNow();
  const all: CfSmmService[] = [];
  let page = 1;
  let pages = 1;
  do {
    const d = await smmApi.getServices(settings.smm_api_key, page, 500);
    all.push(...(d.services || []));
    pages = Number(d.pages) || 1;
    page++;
  } while (page <= pages && page <= 200);

  const existing = new Set((await query<any>('SELECT sku FROM cf_smm_services')).map((r: any) => r.sku));
  let added = 0;
  let updated = 0;
  const rows = all
    .filter((s) => s && s.sku)
    .map((s) => {
      existing.has(s.sku) ? updated++ : added++;
      const cost = Number(s.price_per_1000) || 0;
      return [
        trunc(s.sku, 80),
        trunc(s.category, 160),
        trunc(s.name, 255),
        trunc(s.type || 'Default', 60),
        cost,
        sellPrice(cost, settings.smm_markup),
        Math.max(1, Number(s.min) || 1),
        Math.max(1, Number(s.max) || 1),
        s.orderable ? 1 : 0,
        1,
        now,
      ];
    });
  await bulkUpsert(
    'cf_smm_services',
    ['sku', 'category', 'name', 'type', 'cost_per_1000', 'price_per_1000', 'min_qty', 'max_qty', 'orderable', 'is_available', 'synced_at'],
    ['category', 'name', 'type', 'cost_per_1000', 'price_per_1000', 'min_qty', 'max_qty', 'orderable', 'is_available', 'synced_at'],
    rows
  );
  const gone = await execute(
    'UPDATE cf_smm_services SET is_available = 0 WHERE is_available = 1 AND (synced_at IS NULL OR synced_at <> ?)',
    [now]
  );
  const notOrderable = rows.filter((r) => r[8] === 0).length;
  return {
    added,
    updated,
    removed: gone.affectedRows,
    skipped: 0,
    note: `${rows.length} services${notOrderable ? ` (${notOrderable} not orderable via API)` : ''}`,
  };
}

/* ------------------------------------------------------------------ */
/* Orchestration                                                       */
/* ------------------------------------------------------------------ */

let running = false;

export function isSyncRunning() {
  return running;
}

export async function runCodedfoneSync(
  products: CfProduct[] = ['numbers', 'logs', 'smm'],
  trigger: 'manual' | 'cron' = 'manual'
): Promise<SyncResult[]> {
  if (running) throw new Error('A CodedFone sync is already running. Please wait for it to finish.');
  running = true;
  try {
    const settings = await getCfSettings();
    const results: SyncResult[] = [];

    for (const product of products) {
      if (!keyFor(settings, product)) {
        results.push({ product, status: 'skipped', added: 0, updated: 0, removed: 0, skipped: 0, message: 'No API key set' });
        continue;
      }
      const log = await execute('INSERT INTO cf_sync_logs (product, trigger_source, status) VALUES (?, ?, ?)', [
        product,
        trigger,
        'running',
      ]);
      try {
        const r =
          product === 'numbers' ? await syncNumbers(settings) : product === 'logs' ? await syncLogs(settings) : await syncSmm(settings);
        await execute(
          'UPDATE cf_sync_logs SET status = ?, added = ?, updated = ?, removed = ?, skipped = ?, message = ?, finished_at = NOW() WHERE id = ?',
          ['success', r.added, r.updated, r.removed, r.skipped, trunc(r.note, 500), log.insertId]
        );
        results.push({ product, status: 'success', added: r.added, updated: r.updated, removed: r.removed, skipped: r.skipped, message: r.note });
      } catch (err: any) {
        const msg = trunc(err?.code ? `${err.code}: ${err.message}` : err?.message || err, 500);
        await execute('UPDATE cf_sync_logs SET status = ?, message = ?, finished_at = NOW() WHERE id = ?', [
          'failed',
          msg,
          log.insertId,
        ]);
        results.push({ product, status: 'failed', added: 0, updated: 0, removed: 0, skipped: 0, message: msg });
      }
    }

    await execute('UPDATE cf_settings SET last_sync_at = NOW() WHERE id = 1');
    return results;
  } finally {
    running = false;
  }
}

/** Called from the master cron: syncs only when auto-sync is on and the interval has passed. */
export async function runCodedfoneAutoSyncIfDue(): Promise<{ ran: boolean; reason?: string; results?: SyncResult[] }> {
  const s = await getCfSettings();
  if (!s.auto_sync) return { ran: false, reason: 'auto-sync disabled' };
  if (!s.numbers_api_key && !s.logs_api_key && !s.svc_api_key && !s.smm_api_key) return { ran: false, reason: 'no API keys' };
  const interval = Math.max(5, s.sync_interval_minutes) * 60_000;
  if (s.last_sync_at && Date.now() - new Date(s.last_sync_at).getTime() < interval) {
    return { ran: false, reason: 'not due yet' };
  }
  if (running) return { ran: false, reason: 'already running' };
  return { ran: true, results: await runCodedfoneSync(['numbers', 'logs', 'smm'], 'cron') };
}
