import { NextRequest } from 'next/server';
import { query, queryRow } from '@/lib/db';
import { requireAuth, successResponse, errorResponse } from '@/lib/session';
import { ensureCodedfoneTables } from '@/lib/codedfone/schema';

export const dynamic = 'force-dynamic';

/**
 * GET /api/admin/codedfone/catalog?type=countries|numbers|logs|smm
 *   &search= &status=all|active|inactive|unavailable &country= &category= &page= &limit=
 */
export async function GET(req: NextRequest) {
  try {
    const auth = await requireAuth(['admin']);
    if ('status' in auth) return auth;
    await ensureCodedfoneTables();

    const sp = req.nextUrl.searchParams;
    const type = sp.get('type') || 'numbers';
    const search = (sp.get('search') || '').trim();
    const status = sp.get('status') || 'all';
    const page = Math.max(1, Number(sp.get('page')) || 1);
    const limit = Math.min(200, Math.max(5, Number(sp.get('limit')) || 50));
    const offset = (page - 1) * limit;

    const where: string[] = [];
    const params: any[] = [];
    const alias = type === 'numbers' ? 's.' : '';

    if (type === 'orders') {
      // status filter for orders: all | open | review | completed | refunded | failed
      const ow: string[] = [];
      const op: any[] = [];
      if (status === 'open') ow.push(`o.status IN ('processing','waiting','pending','in_progress')`);
      else if (['review', 'completed', 'refunded', 'failed', 'partial'].includes(status)) {
        ow.push('o.status = ?');
        op.push(status);
      }
      const product = sp.get('product');
      if (product === 'number' || product === 'log' || product === 'smm') {
        ow.push('o.product = ?');
        op.push(product);
      }
      if (search) {
        ow.push('(o.item_name LIKE ? OR u.username LIKE ? OR u.email LIKE ? OR o.phone LIKE ? OR o.link LIKE ? OR o.provider_order_id LIKE ? OR o.id = ?)');
        op.push(`%${search}%`, `%${search}%`, `%${search}%`, `%${search}%`, `%${search}%`, `%${search}%`, Number(search.replace(/\D/g, '')) || 0);
      }
      const ws = ow.length ? `WHERE ${ow.join(' AND ')}` : '';
      const from = 'cf_orders o LEFT JOIN users u ON u.id = o.user_id';
      const total = Number((await queryRow<any>(`SELECT COUNT(*) c FROM ${from} ${ws}`, op))?.c || 0);
      const items = await query<any>(
        `SELECT o.id, o.product, o.sku, o.item_name, o.quantity, o.link, o.phone, o.code, o.credentials, o.cost, o.charge, o.status,
                o.refunded, o.refund_amount, o.error, o.provider_order_id, o.start_count, o.remains, o.expires_at,
                o.created_at, o.updated_at, u.username, u.email
           FROM ${from} ${ws} ORDER BY o.id DESC LIMIT ${limit} OFFSET ${offset}`,
        op
      );
      // Headline figures across ALL orders (not just this page/filter)
      const s = await queryRow<any>(
        `SELECT COUNT(*) total,
                SUM(status IN ('processing','waiting','pending','in_progress')) open_count,
                SUM(status = 'review') review_count,
                SUM(status IN ('completed','partial')) done_count,
                SUM(status IN ('refunded','failed')) refunded_count,
                COALESCE(SUM(CASE WHEN status IN ('completed','partial') THEN charge - refund_amount ELSE 0 END), 0) revenue,
                COALESCE(SUM(CASE WHEN status IN ('completed','partial') THEN cost ELSE 0 END), 0) cost
           FROM cf_orders`
      );
      const stats = {
        total: Number(s?.total || 0),
        open: Number(s?.open_count || 0),
        review: Number(s?.review_count || 0),
        completed: Number(s?.done_count || 0),
        refunded: Number(s?.refunded_count || 0),
        revenue: Number(s?.revenue || 0),
        profit: Number(s?.revenue || 0) - Number(s?.cost || 0),
      };
      const data = { items, total, page, limit, pages: Math.max(1, Math.ceil(total / limit)), categories: [], stats };
      return successResponse({ data, ...data });
    }

    if (status === 'active') where.push(`${alias}is_active = 1 AND ${alias}is_available = 1`);
    if (status === 'inactive') where.push(`${alias}is_active = 0`);
    if (status === 'unavailable') where.push(`${alias}is_available = 0`);

    let from = '';
    let select = '';
    let order = '';
    let categories: string[] = [];

    if (type === 'countries') {
      from = 'cf_countries';
      select = 'id, name, is_active, is_available, synced_at, (SELECT COUNT(*) FROM cf_number_services n WHERE n.country_id = cf_countries.id AND n.is_available = 1) AS services';
      order = 'name ASC';
      if (search) {
        where.push('name LIKE ?');
        params.push(`%${search}%`);
      }
    } else if (type === 'numbers') {
      from = 'cf_number_services s JOIN cf_countries c ON c.id = s.country_id';
      select = 's.id, s.country_id, c.name AS country, c.is_active AS country_active, s.service_code, s.name, s.cost, s.price, s.custom_price, s.stock, s.is_active, s.is_available, s.synced_at';
      order = 'c.name ASC, s.name ASC';
      const country = sp.get('country');
      if (country) {
        where.push('s.country_id = ?');
        params.push(Number(country));
      }
      if (search) {
        where.push('(s.name LIKE ? OR s.service_code LIKE ? OR c.name LIKE ?)');
        params.push(`%${search}%`, `%${search}%`, `%${search}%`);
      }
    } else if (type === 'logs' || type === 'smm') {
      from = type === 'logs' ? 'cf_log_products' : 'cf_smm_services';
      select = '*';
      order = 'category ASC, name ASC';
      const category = sp.get('category');
      if (category) {
        where.push('category = ?');
        params.push(category);
      }
      if (search) {
        where.push('(name LIKE ? OR category LIKE ? OR sku LIKE ?)');
        params.push(`%${search}%`, `%${search}%`, `%${search}%`);
      }
      categories = (await query<any>(`SELECT DISTINCT category FROM ${from} ORDER BY category ASC`)).map((r: any) => r.category);
    } else {
      return errorResponse('Unknown catalog type.', 400);
    }

    const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
    const total = Number((await queryRow<any>(`SELECT COUNT(*) c FROM ${from} ${whereSql}`, params))?.c || 0);
    // LIMIT/OFFSET are integers we computed — safe to inline (mysql2 execute dislikes bound LIMIT params)
    const items = await query<any>(`SELECT ${select} FROM ${from} ${whereSql} ORDER BY ${order} LIMIT ${limit} OFFSET ${offset}`, params);

    const data = { items, total, page, limit, pages: Math.max(1, Math.ceil(total / limit)), categories };
    return successResponse({ data, ...data });
  } catch (error: any) {
    console.error('[Admin CodedFone Catalog Error]:', error);
    return errorResponse(error.message || 'Failed to load catalog.', 500);
  }
}
