import { NextRequest } from 'next/server';
import { requireAuth, successResponse, errorResponse } from '@/lib/session';
import {
  getManualSettings,
  isManualAvailable,
  recentManualDeposits,
  submitManualDeposit,
  ManualDepositError,
  MIN_MANUAL_DEPOSIT,
} from '@/lib/manualDeposits';

export const dynamic = 'force-dynamic';

/** GET /api/wallet/deposit/manual — is it on, where to pay, and my recent slips */
export async function GET(req: NextRequest) {
  const auth = await requireAuth(undefined, req);
  if ('status' in auth) return auth;
  try {
    const s = await getManualSettings();
    const enabled = isManualAvailable(s);
    return successResponse({
      enabled,
      min: MIN_MANUAL_DEPOSIT,
      account: enabled ? { bankName: s.bankName, accountName: s.accountName, accountNumber: s.accountNumber, note: s.note } : null,
      recent: enabled ? await recentManualDeposits(auth.session.userId) : [],
    });
  } catch (err) {
    console.error('[Manual deposit GET]', err);
    return successResponse({ enabled: false, account: null, recent: [] });
  }
}

/** POST /api/wallet/deposit/manual { amount, senderName, receipt: data URL } */
export async function POST(req: NextRequest) {
  const auth = await requireAuth(undefined, req);
  if ('status' in auth) return auth;
  try {
    const body = await req.json().catch(() => ({}));
    const r = await submitManualDeposit(
      { userId: auth.session.userId, username: auth.session.username },
      { amount: body.amount, senderName: body.senderName, receipt: body.receipt ?? body.receiptImageUrl }
    );
    return successResponse(r, `Slip ${r.ref} submitted. Your wallet will be credited once it's verified.`, 201);
  } catch (err: any) {
    if (err instanceof ManualDepositError) return errorResponse(err.message, err.status);
    console.error('[Manual deposit POST]', err);
    return errorResponse('Could not submit your deposit slip. Please try again.', 500);
  }
}
