import { NextRequest } from 'next/server';
import { requireAuth, successResponse, errorResponse } from '@/lib/session';
import {
  getVtuPublicSettings,
  saveVtuSettings,
  testVtuConnection,
  adminListVtuOrders,
  adminResolveVtu,
  recheckVtuOrder,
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
 *   { action: 'save', apiKey?, appId?, businessName?, accountEmail?, signingSecret?, webhookKey?, enabled?, markups?, clearApiKey? }
 *   { action: 'test' }                         → gets a WhogoPay token and reads the networks list
 *   { action: 'recheck', id }                  → asks WhogoPay for the payment's latest status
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
          `Connected to WhogoPay API v2 (${b.networks} networks).` + (b.signing ? ' POST signing is on.' : ' Add the signing secret so requests keep working if WhogoPay switches signing on.')
        );
      }
      case 'recheck': {
        const r = await recheckVtuOrder(Number(body.id));
        const text: Record<string, string> = {
          completed: 'WhogoPay says it was delivered: marked completed.',
          refunded: 'WhogoPay says it failed: refunded to the user.',
          pending: 'Still processing at WhogoPay.',
          ignored: `WhogoPay status: ${r.state}. Nothing changed.`,
          success_after_refund: 'WhogoPay says it was delivered, but it was already refunded. Check it.',
        };
        return successResponse({ recheck: r }, text[r.result] || `WhogoPay status: ${r.state}.`);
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
    if (err instanceof VtuError) return errorResponse(err.code === 'UNAUTHORIZED' ? err.message || 'WhogoPay rejected the API credentials. Copy them again from WhogoPay → Developers → API Credentials.' : err.message, err.status >= 500 ? 502 : 400);
    console.error('[admin/vtu POST]', err);
    return errorResponse(err?.message || 'Could not save.', 500);
  }
}
