import { NextRequest } from 'next/server';
import { requireAuth, successResponse, errorResponse } from '@/lib/session';
import { purchaseVtu, listVtuOrdersForUser, VtuError } from '@/lib/vtu';

export const dynamic = 'force-dynamic';
export const maxDuration = 120;

/** GET /api/vtu/orders — the user's recent bill payments */
export async function GET(req: NextRequest) {
  const auth = await requireAuth(undefined, req);
  if ('status' in auth) return auth;
  try {
    return successResponse({ orders: await listVtuOrdersForUser(auth.session.username, Number(req.nextUrl.searchParams.get('limit')) || 20) });
  } catch (err: any) {
    if (err instanceof VtuError) return errorResponse(err.message, err.status);
    console.error('[VTU orders GET]', err);
    return errorResponse('Could not load your payments.', 500);
  }
}

/**
 * POST /api/vtu/orders — pay a bill from the wallet. The price is worked out on the server.
 *   { type: 'airtime', network, phone, amount }
 *   { type: 'data', network, phone, planId }
 *   { type: 'cable', cable: 'DSTV'|'GOTV'|'STARTIMES', iuc, planId }
 *   { type: 'electricity', disco: 'IKEDC', meterNumber, meterType, amount, phone?, customerName? }
 *   { type: 'exam', examId: 'WAEC', quantity }
 *   { type: 'betting', bookmaker, customerId, amount }
 */
export async function POST(req: NextRequest) {
  const auth = await requireAuth(undefined, req);
  if ('status' in auth) return auth;
  try {
    const body = await req.json().catch(() => ({}));
    const order = await purchaseVtu(auth.session.username, body);
    return successResponse({ order }, order.status === 'pending' ? 'Payment is processing.' : 'Payment successful.', 201);
  } catch (err: any) {
    if (err instanceof VtuError) return errorResponse(err.message, err.status, { code: err.code });
    console.error('[VTU orders POST]', err);
    return errorResponse('Could not complete the payment. You have not been charged.', 500);
  }
}
