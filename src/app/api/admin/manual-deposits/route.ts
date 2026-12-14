import { NextRequest } from 'next/server';
import { requireAuth, successResponse, errorResponse } from '@/lib/session';
import { listManualDeposits, reviewManualDeposit, ManualDepositError } from '@/lib/manualDeposits';

export const dynamic = 'force-dynamic';

/** GET /api/admin/manual-deposits?status=&search=&page= */
export async function GET(req: NextRequest) {
  const auth = await requireAuth(['admin'], req);
  if ('status' in auth) return auth;
  try {
    const sp = req.nextUrl.searchParams;
    return successResponse(
      await listManualDeposits({
        status: sp.get('status') || undefined,
        search: (sp.get('search') || '').trim() || undefined,
        page: Number(sp.get('page')) || 1,
      })
    );
  } catch (err) {
    console.error('[Admin manual deposits GET]', err);
    return errorResponse('Could not load manual deposits.', 500);
  }
}

/** POST /api/admin/manual-deposits { id, action: 'approve'|'reject', amount?, note? } */
export async function POST(req: NextRequest) {
  const auth = await requireAuth(['admin'], req);
  if ('status' in auth) return auth;
  try {
    const body = await req.json().catch(() => ({}));
    const action = body.action === 'reject' ? 'reject' : body.action === 'approve' ? 'approve' : null;
    if (!action) return errorResponse('Choose approve or reject.');
    const r = await reviewManualDeposit(auth.session.username, Number(body.id), action, { amount: body.amount, note: body.note });
    return successResponse(
      {},
      action === 'approve' ? `Approved — ₦${Number(r?.credit || 0).toLocaleString('en-NG', { minimumFractionDigits: 2 })} credited to @${r?.username}.` : 'Slip rejected.'
    );
  } catch (err: any) {
    if (err instanceof ManualDepositError) return errorResponse(err.message, err.status);
    console.error('[Admin manual deposits POST]', err);
    return errorResponse('Could not update this slip.', 500);
  }
}
