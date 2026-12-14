import { NextRequest } from 'next/server';
import { requireAuth, successResponse, errorResponse } from '@/lib/session';
import { analyticsForUser } from '@/lib/codedfone/orders';

export const dynamic = 'force-dynamic';

/** GET /api/shop/analytics?days=7|30|90 — the user's own spending and orders */
export async function GET(req: NextRequest) {
  const auth = await requireAuth(undefined, req);
  if ('status' in auth) return auth;
  try {
    const days = Number(req.nextUrl.searchParams.get('days')) || 30;
    return successResponse({ analytics: await analyticsForUser(auth.session.username, days) });
  } catch (err) {
    console.error('[Analytics]', err);
    return errorResponse('Could not load your analytics.', 500);
  }
}
