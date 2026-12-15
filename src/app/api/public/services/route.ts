import { NextRequest } from 'next/server';
import { query } from '@/lib/db';
import { successResponse } from '@/lib/session';
import { accountProducts, detectPlatform, numberServices } from '@/lib/codedfone/catalog';
import { getCfSettings } from '@/lib/codedfone/sync';
import { getVtuPublicCatalog } from '@/lib/vtu';

export const dynamic = 'force-dynamic';

/**
 * GET /api/public/services?type=boost|accounts|numbers|bills — public (no login) price lists for the website.
 * Returns an empty list when that product's CodedFone key is not connected, so the page shows
 * "No service available". Only sell prices are exposed — never provider costs.
 */
export async function GET(req: NextRequest) {
  const type = req.nextUrl.searchParams.get('type') || 'boost';
  try {
    if (type === 'bills') {
      // WhogoPay bill payments: airtime, data plans, DISCOs, TV, WAEC, betting
      return successResponse(await getVtuPublicCatalog());
    }

    const settings = await getCfSettings();

    if (type === 'accounts') {
      if (!settings.logs_api_key && !settings.svc_api_key) return successResponse({ connected: false, items: [] });
      // same shape the dashboard's Buy Account uses, so the public cards look identical
      const items = await accountProducts();
      return successResponse({ connected: true, items });
    }

    if (type === 'numbers') {
      if (!settings.numbers_api_key) return successResponse({ connected: false, countries: [], items: [] });
      const LIVE = `s.is_active = 1 AND s.is_available = 1 AND s.stock > 0 AND c.is_active = 1 AND c.is_available = 1`;

      // countries that have at least one service in stock (most services first)
      const countries = (
        await query<any>(
          `SELECT c.id, c.name, COUNT(*) AS services
             FROM cf_number_services s JOIN cf_countries c ON c.id = s.country_id
            WHERE ${LIVE}
            GROUP BY c.id, c.name
            ORDER BY services DESC, c.name ASC`
        )
      ).map((r: any) => ({ id: Number(r.id), name: r.name, services: Number(r.services) }));

      const countryId = Number(req.nextUrl.searchParams.get('country')) || 0;
      let items;
      if (countryId) {
        // one country: its own price and stock per service
        const rows = await query<any>(
          `SELECT s.service_code AS code, s.name, COALESCE(s.custom_price, s.price) AS price, s.stock
             FROM cf_number_services s JOIN cf_countries c ON c.id = s.country_id
            WHERE s.country_id = ? AND ${LIVE}
            ORDER BY s.name ASC`,
          [countryId]
        );
        items = rows.map((r: any) => ({
          id: r.code,
          name: r.name,
          price: Number(r.price),
          stock: Number(r.stock),
          countries: 1,
          platform: detectPlatform(r.name),
        }));
      } else {
        // all countries: lowest price per service
        items = (await numberServices()).map((s) => ({
          id: s.code,
          name: s.name,
          price: s.fromPrice,
          stock: s.stock,
          countries: s.countries,
          platform: s.platform,
        }));
      }
      return successResponse({ connected: true, countries, items });
    }

    // boost (default)
    if (!settings.smm_api_key) return successResponse({ connected: false, items: [] });
    const rows = await query<any>(
      `SELECT sku, category, name, COALESCE(custom_price_per_1000, price_per_1000) AS rate, min_qty, max_qty
         FROM cf_smm_services
        WHERE is_active = 1 AND is_available = 1 AND orderable = 1
          AND COALESCE(custom_price_per_1000, price_per_1000) > 0
        ORDER BY category ASC, rate ASC, name ASC`
    );
    const items = rows.map((r: any) => ({
      id: r.sku,
      category: r.category,
      name: r.name,
      rate: Number(r.rate),
      min: Number(r.min_qty) || 1,
      max: Number(r.max_qty) || 1,
      platform: detectPlatform(r.category, r.name),
    }));
    return successResponse({ connected: true, items });
  } catch (err) {
    console.error('[Public services]', type, err);
    // Anything wrong (DB down, tables missing) → the page simply shows "No service available"
    return successResponse({ connected: false, items: [] });
  }
}
