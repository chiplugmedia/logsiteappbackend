import { NextRequest, NextResponse } from 'next/server';
import { sendMail } from '@/lib/email';
import { handleDsocioPayment, noteDsocioWebhook, verifyDsocioWebhook } from '@/lib/dsociopay';

export const dynamic = 'force-dynamic';

/** GET: lets an admin confirm the endpoint is reachable */
export async function GET() {
  return NextResponse.json({ status: 'active', service: 'DsocioPay webhook', timestamp: new Date().toISOString() });
}

/**
 * POST /api/webhooks/dsociopay: the only thing that credits a DsocioPay deposit.
 * Signed with header dSociopay-Signature (hex HMAC-SHA256 of the raw body).
 */
export async function POST(req: NextRequest) {
  const raw = await req.text(); // raw body: needed for the signature
  if (!req.headers.get('dsociopay-signature')) return NextResponse.json({ error: 'Missing signature' }, { status: 400 });
  if (!(await verifyDsocioWebhook(raw, req.headers))) {
    console.warn('[DsocioPay webhook] rejected: bad signature');
    return NextResponse.json({ error: 'Invalid signature' }, { status: 403 });
  }

  let event: any;
  try {
    event = JSON.parse(raw);
  } catch {
    return NextResponse.json({ error: 'Invalid JSON' }, { status: 400 });
  }
  await noteDsocioWebhook();

  const type = String(event?.event || '');
  if (type !== 'payment_received') return NextResponse.json({ status: 'success', ignored: type });

  try {
    const r = await handleDsocioPayment(event?.data || {}, raw);
    if (r.status === 'credited') {
      sendMail({
        to: r.email,
        recipientName: r.firstname || r.username,
        subject: 'Deposit Successful',
        type: 'deposit',
        data: { amount: r.amount.toFixed(2), reference: r.reference, balanceAfter: r.balanceAfter.toFixed(2) },
      }).catch((e) => console.warn('[DsocioPay webhook] email failed', e));
    } else if (r.status !== 'duplicate') {
      console.error('[DsocioPay webhook]', r.status, event?.data?.transaction_id, event?.data?.amount, event?.data?.currency);
    }
    return NextResponse.json({ status: 'success', result: r.status });
  } catch (err) {
    console.error('[DsocioPay webhook] processing failed', event?.data?.transaction_id, err);
    return NextResponse.json({ error: 'Processing failed' }, { status: 500 }); // 5xx → retried
  }
}
