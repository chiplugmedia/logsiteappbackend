import { NextRequest } from 'next/server';
import { requireAuth, successResponse, errorResponse } from '@/lib/session';
import {
  getVtuPublicSettings,
  saveVtuSettings,
  testVtuConnection,
  adminListVtuOrders,
  adminResolveVtu,
  VtuError,
} from '@/lib/vtu';

export const dynamic = 'force-dynamic';
export const maxDuration = 60;

/** GET /api/admin/vtu?status=&type=&search=&page= — settings + bill payments */
export async function GET(req: NextRequest) {
  const auth = await requireAuth(['admin'], req);
  if ('status' in auth) return auth;
  try {
    const q = req.nextUrl.searchParams;
    const [settings, list] = await Promise.all([
      getVtuPublicSettings(),
      adminListVtuOrders({
        status: q.get('status') || undefined,
        type: q.get('type') || undefined,
        search: q.get('search') || undefined,
        page: Number(q.get('page')) || 1,
      }),
    ]);
    return successResponse({ settings, ...list });
  } catch (err: any) {
    console.error('[admin/vtu GET]', err);
    return errorResponse(err?.message || 'Could not load bill payments.', 500);
  }
}

/**
 * POST /api/admin/vtu
 *   { action: 'save', apiKey?, accountEmail?, enabled?, markups?, clearApiKey? }
 *   { action: 'test' }                         → checks the key (+ WhogoPay balance if the account email is saved)
 *   { action: 'resolve', id, resolution: 'refund' | 'complete' }
 */
export async function POST(req: NextRequest) {
  const auth = await requireAuth(['admin'], req);
  if ('status' in auth) return auth;
  try {
    const body = await req.json().catch(() => ({}));
    switch (body.action) {
      case 'test': {
        const b = await testVtuConnection();
        return successResponse(
          { balance: b },
          b.balance !== null ? `Connected to WhogoPay. Balance: ₦${b.balance.toLocaleString()}.` : 'Connected to WhogoPay. Add your WhogoPay login email to also see the balance.'
        );
      }
      case 'resolve': {
        if (body.resolution !== 'refund' && body.resolution !== 'complete') return errorResponse('Choose refund or complete.', 400);
        await adminResolveVtu(Number(body.id), body.resolution);
        return successResponse({}, body.resolution === 'refund' ? 'Refunded to the user’s wallet.' : 'Marked as completed.');
      }
      default: {
        const settings = await saveVtuSettings(body);
        return successResponse({ settings }, 'Saved.');
      }
    }
  } catch (err: any) {
    if (err instanceof VtuError) return errorResponse(err.code === 'UNAUTHORIZED' ? 'WhogoPay rejected the API key. Copy it again from WhogoPay → API Key.' : err.message, err.status >= 500 ? 502 : 400);
    console.error('[admin/vtu POST]', err);
    return errorResponse(err?.message || 'Could not save.', 500);
  }
}
