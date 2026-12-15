import { NextRequest } from 'next/server';
import { query, queryRow, execute } from '@/lib/db';
import { requireAuth, successResponse, errorResponse } from '@/lib/session';
import { ensureCodedfoneTables } from '@/lib/codedfone/schema';
import { getCfSettings, keyFor, repriceAll, runCodedfoneSync, isSyncRunning } from '@/lib/codedfone/sync';
import { numbersApi, logsApi, smmApi, CfProduct } from '@/lib/codedfone/client';
import { svcApi } from '@/lib/codedfone/svc';
import { adminResolveOrder, refreshOrder, ShopError } from '@/lib/codedfone/orders';

export const dynamic = 'force-dynamic';
export const maxDuration = 300;

const PRODUCTS: CfProduct[] = ['numbers', 'logs', 'smm'];
/** keys the admin can reveal / remove: the three products plus ShopViaClone22 (second Buy Accounts supplier) */
const KEY_OWNERS = [...PRODUCTS, 'svc'] as const;
type KeyOwner = (typeof KEY_OWNERS)[number];
const rawKey = (s: Awaited<ReturnType<typeof getCfSettings>>, p: KeyOwner) =>
  p === 'svc' ? s.svc_api_key : p === 'logs' ? s.logs_api_key : keyFor(s, p);
const mask = (k: string) => (k ? `••••${k.slice(-4)}` : '');

/** GET — settings (keys masked), catalog counts, recent sync logs */
export async function GET() {
  try {
    const auth = await requireAuth(['admin']);
    if ('status' in auth) return auth;
    await ensureCodedfoneTables();

    const s = await getCfSettings();
    const count = async (sql: string) => Number((await queryRow<any>(sql))?.c || 0);

    const [countries, numbers, logs, smm, logsRows] = await Promise.all([
      queryRow<any>('SELECT COUNT(*) total, SUM(is_active AND is_available) live FROM cf_countries'),
      queryRow<any>('SELECT COUNT(*) total, SUM(is_active AND is_available) live FROM cf_number_services'),
      queryRow<any>('SELECT COUNT(*) total, SUM(is_active AND is_available AND in_stock) live FROM cf_log_products'),
      queryRow<any>('SELECT COUNT(*) total, SUM(is_active AND is_available AND orderable) live FROM cf_smm_services'),
      query<any>('SELECT * FROM cf_sync_logs ORDER BY id DESC LIMIT 15'),
    ]);
    const orders = await count('SELECT COUNT(*) c FROM cf_orders');

    const data = {
      settings: {
        numbers_api_key: mask(s.numbers_api_key),
        logs_api_key: mask(s.logs_api_key),
        smm_api_key: mask(s.smm_api_key),
        numbers_markup: s.numbers_markup,
        logs_markup: s.logs_markup,
        logs_price_field: s.logs_price_field,
        svc_api_key: mask(s.svc_api_key),
        svc_rate: s.svc_rate,
        smm_markup: s.smm_markup,
        auto_sync: s.auto_sync,
        sync_interval_minutes: s.sync_interval_minutes,
        last_sync_at: s.last_sync_at,
      },
      counts: {
        countries: { total: Number(countries?.total || 0), live: Number(countries?.live || 0) },
        numbers: { total: Number(numbers?.total || 0), live: Number(numbers?.live || 0) },
        logs: { total: Number(logs?.total || 0), live: Number(logs?.live || 0) },
        smm: { total: Number(smm?.total || 0), live: Number(smm?.live || 0) },
        orders,
      },
      syncRunning: isSyncRunning(),
      logs: logsRows,
    };
    return successResponse({ data, ...data });
  } catch (error: any) {
    console.error('[Admin CodedFone GET Error]:', error);
    return errorResponse(error.message || 'Failed to load CodedFone settings.', 500);
  }
}

/**
 * POST actions:
 *  saveSettings { numbers_api_key?, logs_api_key?, smm_api_key?, *_markup?, auto_sync?, sync_interval_minutes? }
 *  clearKey     { product }
 *  sync         { products?: ('numbers'|'logs'|'smm')[] }
 *  balance      {}
 *  toggle       { type: 'countries'|'numbers'|'logs'|'smm', id, is_active }
 *  toggleGroup  { type: 'logs'|'smm', category, is_active }
 *  setPrice     { type: 'numbers'|'logs'|'smm', id, price: number|null }
 */
export async function POST(req: NextRequest) {
  try {
    const auth = await requireAuth(['admin']);
    if ('status' in auth) return auth;
    await ensureCodedfoneTables();

    const body = await req.json().catch(() => ({}));
    const action = String(body.action || '');

    if (action === 'saveSettings') {
      const sets: string[] = [];
      const params: any[] = [];
      for (const p of PRODUCTS) {
        const v = typeof body[`${p}_api_key`] === 'string' ? body[`${p}_api_key`].trim() : '';
        // Buy Accounts runs on the Sujan Department reseller API: keys look like rs_XXXXXXXX…
        if (p === 'logs' && v && !v.includes('•') && !/^rs_[A-Za-z0-9_-]{16,}$/.test(v)) {
          return errorResponse('That is not a Sujan Department reseller key. It should start with "rs_" (copy it from sujandepartment.com → Dashboard → API).', 400);
        }
        if (v && !v.includes('•')) {
          sets.push(`${p}_api_key = ?`);
          params.push(v);
        }
        const m = body[`${p}_markup`];
        if (m !== undefined && m !== '' && m !== null) {
          const n = Number(m);
          if (!Number.isFinite(n) || n < 0 || n > 1000) return errorResponse('Markup must be between 0 and 1000%.', 400);
          sets.push(`${p}_markup = ?`);
          params.push(n);
        }
      }
      if (body.logs_price_field !== undefined) {
        const f = String(body.logs_price_field || '').trim();
        if (f && !/^[A-Za-z0-9_]+(\.[A-Za-z0-9_]+){0,3}$/.test(f)) return errorResponse('That price field name is not valid.', 400);
        sets.push('logs_price_field = ?');
        params.push(f || null);
      }
      // ShopViaClone22: its key, and how many naira one unit of its price is worth
      const svcKey = typeof body.svc_api_key === 'string' ? body.svc_api_key.trim() : '';
      const newSvcKey = !!svcKey && !svcKey.includes('•');
      if (newSvcKey) {
        if (!/^[A-Za-z0-9_\-]{8,200}$/.test(svcKey)) return errorResponse('That ShopViaClone22 API key does not look right.', 400);
        sets.push('svc_api_key = ?');
        params.push(svcKey);
      }
      if (body.svc_rate !== undefined && body.svc_rate !== '' && body.svc_rate !== null) {
        const r = Number(body.svc_rate);
        if (!Number.isFinite(r) || r < 0 || r > 1_000_000) return errorResponse('Enter a valid naira rate for ShopViaClone22.', 400);
        sets.push('svc_rate = ?');
        params.push(r);
      }
      if (body.auto_sync !== undefined) {
        sets.push('auto_sync = ?');
        params.push(body.auto_sync ? 1 : 0);
      }
      if (body.sync_interval_minutes !== undefined) {
        const n = Math.round(Number(body.sync_interval_minutes));
        if (!Number.isFinite(n) || n < 5 || n > 10080) return errorResponse('Sync interval must be 5–10080 minutes.', 400);
        sets.push('sync_interval_minutes = ?');
        params.push(n);
      }
      if (!sets.length) return errorResponse('Nothing to save.', 400);
      await execute(`UPDATE cf_settings SET ${sets.join(', ')} WHERE id = 1`, params);
      const saved = await getCfSettings();
      await repriceAll(saved);

      if (newSvcKey) {
        try {
          const balance = await svcApi.getBalance(saved.svc_api_key);
          return successResponse(
            { keyCheck: { ok: true, balance } },
            `Saved. ShopViaClone22 key connected, balance ${balance.toLocaleString('en-US', { maximumFractionDigits: 2 })} (their currency).` +
              (saved.svc_rate > 0 ? ' Run a sync for Accounts to load products.' : ' Set the naira rate, then sync Accounts.')
          );
        } catch (e: any) {
          const why = e?.code === 'BAD_KEY' ? 'ShopViaClone22 rejected the key.' : `Could not reach ShopViaClone22 (${e?.code || 'error'}): ${e?.message || ''}`.trim();
          return successResponse({ keyCheck: { ok: false, error: e?.code || 'ERROR' } }, `Key saved, but the connection test failed. ${why}`);
        }
      }

      // New Buy Accounts key: test it against Sujan right away so the admin knows it works
      const newLogsKey = typeof body.logs_api_key === 'string' && body.logs_api_key.trim() && !body.logs_api_key.includes('•');
      if (newLogsKey) {
        try {
          const balance = await logsApi.getBalance(saved.logs_api_key);
          return successResponse(
            { keyCheck: { ok: true, balance } },
            `Saved. Sujan Department key connected — reseller balance ₦${balance.toLocaleString('en-NG', { maximumFractionDigits: 2 })}. Run a sync for Accounts to load products.`
          );
        } catch (e: any) {
          const why = e?.code === 'BAD_KEY' ? 'Sujan rejected the key — check you copied all of it.' : `Could not reach Sujan (${e?.code || 'error'}): ${e?.message || ''}`.trim();
          return successResponse({ keyCheck: { ok: false, error: e?.code || 'ERROR' } }, `Key saved, but the connection test failed. ${why}`);
        }
      }
      return successResponse({}, 'Settings saved. Prices recalculated.');
    }

    if (action === 'resolveOrder') {
      const resolution = body.resolution === 'complete' ? 'complete' : 'refund';
      try {
        await adminResolveOrder(Number(body.id), resolution);
      } catch (e: any) {
        if (e instanceof ShopError) return errorResponse(e.message, e.status);
        throw e;
      }
      return successResponse({}, resolution === 'refund' ? 'Order refunded to the user.' : 'Order marked completed.');
    }

    if (action === 'refreshOrder') {
      await refreshOrder(Number(body.id), true);
      return successResponse({}, 'Order status refreshed.');
    }

    if (action === 'revealKey') {
      const p = body.product as KeyOwner;
      if (!KEY_OWNERS.includes(p)) return errorResponse('Unknown product.', 400);
      const key = rawKey(await getCfSettings(), p);
      return successResponse({ key });
    }

    if (action === 'clearKey') {
      const p = body.product as KeyOwner;
      if (!KEY_OWNERS.includes(p)) return errorResponse('Unknown product.', 400);
      await execute(`UPDATE cf_settings SET ${p}_api_key = NULL WHERE id = 1`);
      return successResponse({}, 'API key removed.');
    }

    if (action === 'sync') {
      const requested: CfProduct[] = Array.isArray(body.products)
        ? body.products.filter((p: any) => PRODUCTS.includes(p))
        : PRODUCTS;
      if (!requested.length) return errorResponse('Choose at least one product to sync.', 400);
      if (isSyncRunning()) return errorResponse('A sync is already running. Please wait for it to finish.', 409);
      // Run in the background — a full Numbers import can take several minutes.
      // The admin page polls GET /api/admin/codedfone (syncRunning + logs) for progress.
      runCodedfoneSync(requested, 'manual').catch((err) => console.error('[CodedFone sync]', err));
      return successResponse({ started: true, products: requested }, 'Import started. This can take a few minutes.', 202);
    }

    if (action === 'balance') {
      const s = await getCfSettings();
      const read = async (p: KeyOwner) => {
        const key = rawKey(s, p);
        if (!key) return { product: p, balance: null, error: 'No API key' };
        try {
          const fn = p === 'numbers' ? numbersApi.getBalance : p === 'logs' ? logsApi.getBalance : p === 'svc' ? svcApi.getBalance : smmApi.getBalance;
          return { product: p, balance: await fn(key), error: null };
        } catch (e: any) {
          return { product: p, balance: null, error: e?.code || e?.message || 'Failed' };
        }
      };
      const balances = await Promise.all(KEY_OWNERS.map(read));
      return successResponse({ data: balances, balances });
    }

    // Buy Accounts: show the first products exactly as Sujan sends them, to pick the price field
    if (action === 'previewLogs') {
      const s = await getCfSettings();
      if (body.supplier === 'svc') {
        if (!s.svc_api_key) return errorResponse('Add your ShopViaClone22 API key first.', 400);
        try {
          return successResponse({ preview: await svcApi.previewProducts(s.svc_api_key), supplier: 'svc' });
        } catch (e: any) {
          return errorResponse(e?.message || e?.code || 'Could not reach ShopViaClone22.', 502);
        }
      }
      if (!s.logs_api_key) return errorResponse('Add your Sujan Department API key first.', 400);
      try {
        const preview = await logsApi.previewProducts(s.logs_api_key);
        return successResponse({ preview, priceField: s.logs_price_field || null });
      } catch (e: any) {
        return errorResponse(e?.message || e?.code || 'Could not reach Sujan Department.', 502);
      }
    }

        if (action === 'toggle') {
      const map: Record<string, { table: string; key: string }> = {
        countries: { table: 'cf_countries', key: 'id' },
        numbers: { table: 'cf_number_services', key: 'id' },
        logs: { table: 'cf_log_products', key: 'sku' },
        smm: { table: 'cf_smm_services', key: 'sku' },
      };
      const t = map[body.type];
      if (!t || body.id === undefined) return errorResponse('Invalid toggle request.', 400);
      await execute(`UPDATE ${t.table} SET is_active = ? WHERE ${t.key} = ?`, [body.is_active ? 1 : 0, body.id]);
      return successResponse({}, body.is_active ? 'Enabled.' : 'Disabled.');
    }

    if (action === 'toggleGroup') {
      const table = body.type === 'logs' ? 'cf_log_products' : body.type === 'smm' ? 'cf_smm_services' : '';
      if (!table || typeof body.category !== 'string') return errorResponse('Invalid request.', 400);
      const r = await execute(`UPDATE ${table} SET is_active = ? WHERE category = ?`, [body.is_active ? 1 : 0, body.category]);
      return successResponse({ affected: r.affectedRows }, `${r.affectedRows} item(s) ${body.is_active ? 'enabled' : 'disabled'}.`);
    }

    if (action === 'setPrice') {
      const map: Record<string, { table: string; col: string; key: string }> = {
        numbers: { table: 'cf_number_services', col: 'custom_price', key: 'id' },
        logs: { table: 'cf_log_products', col: 'custom_price', key: 'sku' },
        smm: { table: 'cf_smm_services', col: 'custom_price_per_1000', key: 'sku' },
      };
      const t = map[body.type];
      if (!t || body.id === undefined) return errorResponse('Invalid price request.', 400);
      let price: number | null = null;
      if (body.price !== null && body.price !== '' && body.price !== undefined) {
        price = Number(body.price);
        if (!Number.isFinite(price) || price < 0) return errorResponse('Enter a valid price.', 400);
      }
      await execute(`UPDATE ${t.table} SET ${t.col} = ? WHERE ${t.key} = ?`, [price, body.id]);
      return successResponse({}, price === null ? 'Custom price removed.' : 'Custom price saved.');
    }

    return errorResponse('Unknown action.', 400);
  } catch (error: any) {
    console.error('[Admin CodedFone POST Error]:', error);
    return errorResponse(error.message || 'CodedFone request failed.', 500);
  }
}
