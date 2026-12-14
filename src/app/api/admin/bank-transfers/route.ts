import { NextRequest } from 'next/server';
import { requireAuth, successResponse, errorResponse } from '@/lib/session';
import { sendMail } from '@/lib/email';
import { assignVirtualAccountDeposit, ignoreVirtualAccountDeposit, listVirtualAccountDeposits } from '@/lib/bachsVirtualAccount';

export const dynamic = 'force-dynamic';

/** GET /api/admin/bank-transfers?status=review|credited|ignored|all&search=&page= — deposits into the Bachs virtual account */
export async function GET(req: NextRequest) {
  const auth = await requireAuth(['admin'], req);
  if ('status' in auth) return auth;
  const sp = req.nextUrl.searchParams;
  try {
    return successResponse(
      await listVirtualAccountDeposits({
        status: sp.get('status') || 'review',
        search: (sp.get('search') || '').trim().slice(0, 80),
        page: Number(sp.get('page')) || 1,
        limit: Number(sp.get('limit')) || 20,
      })
    );
  } catch (err: any) {
    console.error('[bank-transfers GET]', err);
    return errorResponse('Could not load bank transfers.', 500);
  }
}

/**
 * POST /api/admin/bank-transfers
 *   { action: 'assign', id, username }           → credit the deposit to that user
 *   { action: 'ignore', id, note? }                → not a wallet deposit
 */
export async function POST(req: NextRequest) {
  const auth = await requireAuth(['admin'], req);
  if ('status' in auth) return auth;
  const admin = auth.session.username;
  const body = await req.json().catch(() => ({}));
  const id = Number(body.id);
  if (!Number.isInteger(id) || id <= 0) return errorResponse('Missing deposit id.', 400);

  try {
    if (body.action === 'assign') {
      const username = String(body.username || '').trim().replace(/^@/, '');
      if (!username) return errorResponse('Enter the username to credit.', 400);
      const c = await assignVirtualAccountDeposit(id, username, admin);
      if (c.status === 'credited') {
        sendMail({
          to: c.email,
          recipientName: c.firstname || c.username,
          subject: 'Deposit Successful',
          type: 'deposit',
          data: { amount: c.amount.toFixed(2), reference: c.reference, balanceAfter: c.balanceAfter.toFixed(2) },
        }).catch(() => {});
        return successResponse({ ok: true }, `₦${c.amount.toLocaleString('en-NG', { minimumFractionDigits: 2 })} credited to @${c.username}.`);
      }
      return errorResponse('Could not credit this deposit.', 400);
    }
    if (body.action === 'ignore') {
      await ignoreVirtualAccountDeposit(id, admin, String(body.note || '').trim());
      return successResponse({ ok: true }, 'Marked as not a wallet deposit.');
    }
    return errorResponse('Unknown action.', 400);
  } catch (err: any) {
    return errorResponse(err?.message || 'Could not update this deposit.', 400);
  }
}
