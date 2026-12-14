import { NextRequest } from 'next/server';
import { requireAuth, successResponse, errorResponse } from '@/lib/session';
import { getUserVirtualAccountView, requestUserVirtualAccount } from '@/lib/bachsVirtualAccount';

export const dynamic = 'force-dynamic';

/*
 * The user's personal Bachs account number. Bachs issues it after checking the
 * user's name and date of birth against their BVN. Old personal (Paystack) numbers
 * are deliberately NOT shown: money sent to them would no longer be credited.
 */
export async function GET(req: NextRequest) {
  const authResult = await requireAuth(undefined, req);
  if ('status' in authResult) return authResult;
  try {
    return successResponse(await getUserVirtualAccountView(authResult.session.username));
  } catch (err) {
    console.error('[user/virtual-account]', err);
    return successResponse({ enabled: false });
  }
}

/** POST { firstName, lastName, dob, phone, bvn, address, city, state } — request a personal number. The BVN goes to Bachs only. */
export async function POST(req: NextRequest) {
  const authResult = await requireAuth(undefined, req);
  if ('status' in authResult) return authResult;
  const body = await req.json().catch(() => ({}));
  try {
    const view = await requestUserVirtualAccount(authResult.session.username, body);
    const msg = view.enabled && view.status === 'active' ? 'Your personal account is ready.' : 'Details sent. Bachs is verifying them — your account number will appear here shortly.';
    return successResponse(view, msg);
  } catch (err: any) {
    return errorResponse(err?.message || 'Could not set up your account.', 400);
  }
}
