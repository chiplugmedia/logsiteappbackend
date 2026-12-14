import { NextRequest } from 'next/server';
import { requireAuth, successResponse, errorResponse } from '@/lib/session';
import { placeOrder, listOrdersForUser, orderSummaryForUser, ShopError } from '@/lib/codedfone/orders';
import { listVtuOrdersAsShop, vtuSummaryForUser } from '@/lib/vtu';

export const dynamic = 'force-dynamic';
export const maxDuration = 60;

/** GET /api/shop/orders?product=number|log|smm|vtu — the user's orders incl. bill payments (open ones are refreshed). */
export async function GET(req: NextRequest) {
  const auth = await requireAuth(undefined, req);
  if ('status' in auth) return auth;
  try {
    const username = auth.session.username;
    if (req.nextUrl.searchParams.get('summary')) {
      const [shop, bills] = await Promise.all([
        orderSummaryForUser(username),
        vtuSummaryForUser(username).catch(() => ({ total: 0, pending: 0 })),
      ]);
      return successResponse({ summary: { ...shop, total: shop.total + bills.total, pending: shop.pending + bills.pending, bills: bills.total } });
    }
    const product = req.nextUrl.searchParams.get('product') || undefined;
    if (product === 'vtu') return successResponse({ orders: await listVtuOrdersAsShop(username) });
    const orders: any[] = await listOrdersForUser(username, product);
    if (!product) {
      // bill payments are listed together with shop orders, newest first
      const bills = await listVtuOrdersAsShop(username).catch(() => []);
      orders.push(...bills);
      orders.sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());
    }
    return successResponse({ orders });
  } catch (err: any) {
    if (err instanceof ShopError) return errorResponse(err.message, err.status);
    console.error('[Shop orders GET]', err);
    return errorResponse('Could not load your orders.', 500);
  }
}

/**
 * POST /api/shop/orders — buy something, paid from the wallet.
 *   { product: 'number', service, country }
 *   { product: 'log', sku, quantity }
 *   { product: 'smm', sku, quantity, link }
 */
export async function POST(req: NextRequest) {
  const auth = await requireAuth(undefined, req);
  if ('status' in auth) return auth;
  try {
    const body = await req.json().catch(() => ({}));
    const order = await placeOrder(auth.session.username, {
      product: body.product,
      service: body.service,
      country: body.country !== undefined ? Number(body.country) : undefined,
      sku: body.sku,
      quantity: body.quantity !== undefined ? Number(body.quantity) : undefined,
      link: body.link,
    });
    return successResponse({ order }, 'Order placed.', 201);
  } catch (err: any) {
    if (err instanceof ShopError) return errorResponse(err.message, err.status);
    console.error('[Shop orders POST]', err);
    return errorResponse('Could not place your order. You have not been charged.', 500);
  }
}
