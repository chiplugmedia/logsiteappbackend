import { NextRequest } from 'next/server';
import { requireAuth, successResponse, errorResponse } from '@/lib/session';
import { getOrderForUser, cancelNumber, ShopError } from '@/lib/codedfone/orders';

export const dynamic = 'force-dynamic';

type Ctx = { params: Promise<{ id: string }> };

/** GET /api/shop/orders/:id — one order, refreshed from the provider when still open. */
export async function GET(req: NextRequest, ctx: Ctx) {
  const auth = await requireAuth(undefined, req);
  if ('status' in auth) return auth;
  try {
    const { id } = await ctx.params;
    const order = await getOrderForUser(auth.session.username, Number(id), true);
    return successResponse({ order });
  } catch (err: any) {
    if (err instanceof ShopError) return errorResponse(err.message, err.status);
    console.error('[Shop order GET]', err);
    return errorResponse('Could not load this order.', 500);
  }
}

/** POST /api/shop/orders/:id { action: 'cancel' } — cancel a number with no SMS yet (refunds). */
export async function POST(req: NextRequest, ctx: Ctx) {
  const auth = await requireAuth(undefined, req);
  if ('status' in auth) return auth;
  try {
    const { id } = await ctx.params;
    const body = await req.json().catch(() => ({}));
    if (body.action !== 'cancel') return errorResponse('Unknown action.', 400);
    const order = await cancelNumber(auth.session.username, Number(id));
    return successResponse({ order }, 'Number cancelled and refunded.');
  } catch (err: any) {
    if (err instanceof ShopError) return errorResponse(err.message, err.status);
    console.error('[Shop order POST]', err);
    return errorResponse('Could not update this order.', 500);
  }
}
