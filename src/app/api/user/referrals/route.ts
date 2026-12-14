import { NextRequest } from 'next/server';
import { requireAuth, successResponse, errorResponse } from '@/lib/session';
import { referralSummary } from '@/lib/referrals';

export const dynamic = 'force-dynamic';

/** GET /api/user/referrals — my invite code and the people who joined with it */
export async function GET(req: NextRequest) {
  const auth = await requireAuth(undefined, req);
  if ('status' in auth) return auth;
  try {
    return successResponse({ referrals: await referralSummary(auth.session.userId) });
  } catch (err) {
    console.error('[Referrals]', err);
    return errorResponse('Could not load your referrals.', 500);
  }
}
