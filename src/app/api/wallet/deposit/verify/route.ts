import { NextRequest } from 'next/server';
import { queryRow } from '@/lib/db';
import { sendMail } from '@/lib/email';
import { requireAuth, successResponse, errorResponse } from '@/lib/session';
import { BachsError, creditBachsDeposit, getCheckoutSession } from '@/lib/bachs';
import { getDsocioDepositStatus } from '@/lib/dsociopay';

/**
 * POST /api/wallet/deposit/verify { checkoutId } (or { reference })
 * Called when the customer lands back on the site. Asks Bachs directly (server to server)
 * whether the checkout was paid; the webhook does the same, and whichever comes first credits once.
 */
export async function POST(req: NextRequest) {
  const authResult = await requireAuth(undefined, req);
  if ('status' in authResult) return authResult;
  const { session } = authResult;

  const body = await req.json().catch(() => ({}));
  const checkoutId = String(body.checkoutId || body.checkout_id || '').trim();
  const reference = String(body.reference || '').trim();
  if (!checkoutId && !reference) return errorResponse('Missing payment reference.', 400);

  // DsocioPay has no lookup API: its signed webhook credits the deposit, so just report where it stands
  if (!checkoutId && reference.startsWith('DSP_')) {
    const d = await getDsocioDepositStatus(session.username, reference);
    if (!d) return errorResponse('We could not find this payment.', 404);
    const s = String(d.status || '').toLowerCase();
    if (s === 'successful' || s === 'success') {
      return successResponse(
        { status: 'credited', amount: Number(d.amount), balanceAfter: d.balanceafter != null ? Number(d.balanceafter) : undefined, reference: d.code },
        'Your wallet has been credited!'
      );
    }
    if (s === 'pending') return successResponse({ status: 'pending', reference: d.code }, 'We are still waiting for your payment to be confirmed.');
    return successResponse({ status: 'failed', reference: d.code }, 'This payment was not completed.');
  }

  // Only the owner of the deposit can check it
  const row = await queryRow<any>(
    `SELECT code, trxid, amount, status FROM fundwallet
      WHERE username = ? AND initiatedfrom = 'Bachs' AND ${checkoutId ? 'trxid = ?' : 'code = ?'} LIMIT 1`,
    [session.username, checkoutId || reference]
  );
  if (!row) return errorResponse('We could not find this payment.', 404);

  const st = String(row.status || '').toLowerCase();
  if (st === 'successful' || st === 'success') {
    return successResponse({ status: 'credited', amount: Number(row.amount), reference: row.code, alreadyProcessed: true }, 'This payment is already in your wallet.');
  }
  if (st !== 'pending' || !row.trxid) return successResponse({ status: 'failed', reference: row.code }, 'This payment was not completed.');

  try {
    const chk = await getCheckoutSession(String(row.trxid));
    const paid = chk?.status === 'completed' && (chk?.payment_status === 'succeeded' || chk?.charge?.status === 'succeeded');
    if (!paid) {
      const open = chk?.status === 'open';
      return successResponse(
        { status: open ? 'pending' : 'failed', reference: row.code },
        open ? 'We are still waiting for your payment to be confirmed.' : 'This payment was not completed.'
      );
    }
    if (chk.reference && chk.reference !== row.code) return errorResponse('Payment reference mismatch.', 400);

    const result = await creditBachsDeposit({
      reference: row.code,
      paidAmount: chk.amount,
      currency: chk.currency || 'NGN',
      chargeId: chk.charge?.id || chk.charge?.charge_id || null,
    });

    if (result.status === 'credited') {
      sendMail({
        to: result.email,
        recipientName: result.firstname || session.username,
        subject: 'Deposit Successful',
        type: 'deposit',
        data: { amount: result.amount.toFixed(2), reference: result.reference, balanceAfter: result.balanceAfter.toFixed(2) },
      }).catch((e) => console.warn('[Deposit verify] email failed', e));
      return successResponse({ status: 'credited', amount: result.amount, balanceAfter: result.balanceAfter, reference: result.reference }, 'Your wallet has been credited!');
    }
    if (result.status === 'already') return successResponse({ status: 'credited', amount: result.amount, reference: result.reference, alreadyProcessed: true }, 'This payment is already in your wallet.');
    if (result.status === 'mismatch') return errorResponse('The amount paid does not match this deposit. Please contact support with your reference.', 400);
    return successResponse({ status: 'failed', reference: row.code }, 'This payment was not completed.');
  } catch (err: any) {
    if (err instanceof BachsError) return errorResponse(err.message, err.status);
    console.error('[Deposit verify]', err);
    return errorResponse('Could not confirm the payment right now. If you paid, your wallet will be credited automatically.', 500);
  }
}
