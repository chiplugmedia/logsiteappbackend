import { NextRequest } from 'next/server';
import { requireAuth, successResponse, errorResponse } from '@/lib/session';
import { getAdminAnalytics } from '@/lib/adminAnalytics';

export const dynamic = 'force-dynamic';

/** GET /api/admin/analytics?days=7|30|90|365 — sales, profit, deposits and sign-ups for the period (+ the period before, for comparison) */
export async function GET(req: NextRequest) {
  const auth = await requireAuth(['admin'], req);
  if ('status' in auth) return auth;
  try {
    const days = Number(req.nextUrl.searchParams.get('days')) || 30;
    return successResponse({ analytics: await getAdminAnalytics(days) });
  } catch (err: any) {
    console.error('[admin/analytics]', err);
    return errorResponse('Could not load analytics.', 500);
  }
}
