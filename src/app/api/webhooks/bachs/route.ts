import { NextRequest, NextResponse } from 'next/server';
import { sendMail } from '@/lib/email';
import { creditBachsDeposit, verifyBachsWebhook } from '@/lib/bachs';
import { handleAccountEvent, handleVirtualAccountDeposit, sweepPending } from '@/lib/bachsVirtualAccount';

export const dynamic = 'force-dynamic';

/** GET — lets an admin confirm the endpoint is reachable */
export async function GET() {
  return NextResponse.json({ status: 'active', service: 'Bachs webhook', timestamp: new Date().toISOString() });
}

/**
 * POST /api/webhooks/bachs — the source of truth for deposits.
 * collection.succeeded / checkout.completed both credit (once) the fundwallet row whose code = data.reference.
 */
export async function POST(req: NextRequest) {
  const raw = await req.text(); // raw body: needed for the signature
  if (!(await verifyBachsWebhook(raw, req.headers))) {
    console.warn('[Bachs webhook] rejected: bad or missing signature');
    return NextResponse.json({ error: 'Invalid signature' }, { status: 400 });
  }

  let event: any;
  try {
    event = JSON.parse(raw);
  } catch {
    return NextResponse.json({ error: 'Invalid JSON' }, { status: 400 });
  }
  const type = String(event?.type || '');
  const d = event?.data || {};

  try {
    // A user's connected account was verified / restricted → issue their number or record why not
    if (type === 'capability.updated' || type === 'account.updated') {
      const r = await handleAccountEvent(event);
      return NextResponse.json({ received: true, account: r });
    }

    let paid = false;
    if (type === 'collection.succeeded') paid = ['SUCCEEDED', 'OVERPAID'].includes(String(d.status || '').toUpperCase());
    else if (type === 'checkout.completed') paid = d.payment_status === 'paid';
    else return NextResponse.json({ received: true, ignored: type });

    if (!paid) return NextResponse.json({ received: true, ignored: `${type}:${d.status || d.payment_status}` });

    // Deposit into a user's personal number: no checkout → credit the account's owner (or queue it for admin review)
    if (type === 'collection.succeeded' && !d.checkout_id && !d.reference) {
      sweepPending(2).catch(() => {}); // retry older sweeps that failed
      const va = await handleVirtualAccountDeposit(event);
      if (va.credit?.status === 'credited') {
        const c = va.credit;
        sendMail({
          to: c.email,
          recipientName: c.firstname || c.username,
          subject: 'Deposit Successful',
          type: 'deposit',
          data: { amount: c.amount.toFixed(2), reference: c.reference, balanceAfter: c.balanceAfter.toFixed(2) },
        }).catch((e) => console.warn('[Bachs webhook] email failed', e));
      }
      return NextResponse.json({ received: true, virtualAccount: va.result });
    }

    const result = await creditBachsDeposit({
      reference: d.reference || null,
      checkoutId: d.checkout_id || null,
      paidAmount: d.amount,
      currency: d.currency || 'NGN',
      chargeId: d.charge_id || d.charge?.id || null,
    });

    if (result.status === 'credited') {
      sendMail({
        to: result.email,
        recipientName: result.firstname || result.username,
        subject: 'Deposit Successful',
        type: 'deposit',
        data: { amount: result.amount.toFixed(2), reference: result.reference, balanceAfter: result.balanceAfter.toFixed(2) },
      }).catch((e) => console.warn('[Bachs webhook] email failed', e));
    } else if (result.status === 'mismatch' || result.status === 'not_found') {
      console.error('[Bachs webhook]', result.status, event.id, d.reference, d.checkout_id, d.amount, d.currency);
    }
    return NextResponse.json({ received: true, result: result.status });
  } catch (err) {
    console.error('[Bachs webhook] processing failed', event?.id, err);
    return NextResponse.json({ error: 'Processing failed' }, { status: 500 }); // 5xx → Bachs retries
  }
}
