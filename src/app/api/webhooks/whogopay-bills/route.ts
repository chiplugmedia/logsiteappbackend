import { NextRequest, NextResponse } from 'next/server';
import { handleVtuWebhook } from '@/lib/vtu';

export const dynamic = 'force-dynamic';

/** GET: lets an admin confirm the endpoint is reachable */
export async function GET() {
  return NextResponse.json({ status: 'active', service: 'WhogoPay bill payment events', timestamp: new Date().toISOString() });
}

/**
 * POST /api/webhooks/whogopay-bills: WhogoPay BILL_PAYMENT_EVENT (success / pending / failed).
 * Add it on WhogoPay → Developers → Webhooks & Callbacks with the label BILL_PAYMENT_EVENT.
 */
export async function POST(req: NextRequest) {
  const raw = await req.text(); // raw body: needed for the signature
  try {
    const r = await handleVtuWebhook(raw, req.headers);
    if (!r.ok) {
      console.warn('[WhogoPay bills webhook] rejected: bad signature or webhook key not set');
      return NextResponse.json({ error: 'Invalid signature' }, { status: 403 });
    }
    return NextResponse.json({ status: 'success', result: r.result });
  } catch (err) {
    console.error('[WhogoPay bills webhook] processing failed', err);
    return NextResponse.json({ error: 'Processing failed' }, { status: 500 }); // 5xx → retried
  }
}
