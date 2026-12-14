import { NextRequest, NextResponse } from 'next/server';
import { authenticateApiKey } from '@/lib/apiKeys';
import {
  ApiError,
  toApiError,
  apiBalance,
  apiBoostCategories,
  apiBoostServices,
  apiNumberServices,
  apiNumberCountries,
  apiAccounts,
  apiBillCatalog,
  apiBillValidate,
  apiPlaceOrder,
  apiPayBill,
  apiGetOrder,
  apiListOrders,
  apiCancelOrder,
} from '@/lib/resellerApi';

export const dynamic = 'force-dynamic';
export const maxDuration = 120;

/**
 * Trendeve reseller API v1 (JSON). Auth: `Authorization: Bearer tdv_live_…`
 *
 *   GET  /api/v1/balance
 *   GET  /api/v1/boost/categories
 *   GET  /api/v1/boost/services?category=
 *   GET  /api/v1/numbers/services
 *   GET  /api/v1/numbers/countries?service=
 *   GET  /api/v1/accounts
 *   GET  /api/v1/bills/{airtime|data|cable|electricity|exam|betting}
 *   GET  /api/v1/bills/validate?type=…
 *   POST /api/v1/bills                     pay a bill
 *   POST /api/v1/orders                    boost / number / account / bill
 *   GET  /api/v1/orders?product=&limit=
 *   GET  /api/v1/orders/{ref}
 *   POST /api/v1/orders/{ref}/cancel       numbers only
 */

type Ctx = { params: Promise<{ path?: string[] }> };

const ok = (data: any, status = 200) => NextResponse.json({ success: true, data }, { status, headers: { 'Cache-Control': 'no-store' } });
const fail = (status: number, code: string, message: string) =>
  NextResponse.json({ success: false, error: { code, message } }, { status, headers: { 'Cache-Control': 'no-store' } });

async function handle(req: NextRequest, ctx: Ctx, method: 'GET' | 'POST') {
  try {
    const body = method === 'POST' ? await req.json().catch(() => null) : null;
    if (method === 'POST' && (body === null || typeof body !== 'object')) throw new ApiError('Send a JSON body with Content-Type: application/json.', 400);
    const { username } = await authenticateApiKey(req, body?.key);
    const path = ((await ctx.params).path || []).map((s) => decodeURIComponent(s));
    const q = req.nextUrl.searchParams;
    const [a, b, c] = path;

    if (method === 'GET') {
      if (a === 'balance' && !b) return ok(await apiBalance(username));
      if (a === 'boost' && b === 'categories') return ok(await apiBoostCategories());
      if (a === 'boost' && b === 'services') return ok(await apiBoostServices(q.get('category')));
      if (a === 'numbers' && b === 'services') return ok(await apiNumberServices());
      if (a === 'numbers' && b === 'countries') return ok(await apiNumberCountries(q.get('service')));
      if (a === 'accounts' && !b) return ok(await apiAccounts());
      if (a === 'bills' && b === 'validate') return ok(await apiBillValidate(q));
      if (a === 'bills' && b && !c) return ok(await apiBillCatalog(b));
      if (a === 'orders' && !b) return ok(await apiListOrders(username, q.get('product'), q.get('limit')));
      if (a === 'orders' && b && !c) return ok(await apiGetOrder(username, b));
    } else {
      if (a === 'orders' && !b) return ok(await apiPlaceOrder(username, body), 201);
      if (a === 'bills' && !b) return ok(await apiPayBill(username, body), 201);
      if (a === 'orders' && b && c === 'cancel') return ok(await apiCancelOrder(username, b));
    }
    return fail(404, 'NOT_FOUND', `No such endpoint: ${method} /api/v1/${path.join('/')}`);
  } catch (err) {
    const e = toApiError(err);
    return fail(e.status, e.code, e.message);
  }
}

export const GET = (req: NextRequest, ctx: Ctx) => handle(req, ctx, 'GET');
export const POST = (req: NextRequest, ctx: Ctx) => handle(req, ctx, 'POST');
