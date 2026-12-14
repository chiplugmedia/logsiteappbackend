import { NextRequest } from 'next/server';
import { queryRow, execute } from '@/lib/db';
import { DepositInitializeSchema } from '@/lib/validation';
import { requireAuth, successResponse, errorResponse } from '@/lib/session';
import { BachsError, BACHS_MIN_NGN, createDepositCheckout, getBachsConfig, type BachsMethod } from '@/lib/bachs';

/** Where the customer returns after paying — always our own site (never taken from the request body) */
const siteUrl = () => (process.env.NEXT_PUBLIC_APP_URL || 'https://logtekstore.shop').replace(/\/+$/, '');

/** GET /api/wallet/deposit/initialize — is online payment on, and which methods (no secrets) */
export async function GET(req: NextRequest) {
  const authResult = await requireAuth(undefined, req);
  if ('status' in authResult) return authResult;
  try {
    const c = await getBachsConfig();
    const ready = c.enabled && !!c.secretKey && !!c.webhookSecret;
    return successResponse({ enabled: ready, methods: ready ? c.methods : [], min: BACHS_MIN_NGN, sandbox: c.mode === 'sandbox' });
  } catch {
    return successResponse({ enabled: false, methods: [], min: BACHS_MIN_NGN, sandbox: false });
  }
}

/**
 * POST /api/wallet/deposit/initialize { amount, method?: 'card' | 'bank_transfer' }
 * Creates a pending fundwallet row and a Bachs hosted checkout; returns the checkout URL.
 */
export async function POST(req: NextRequest) {
  const authResult = await requireAuth(undefined, req);
  if ('status' in authResult) return authResult;
  const { session } = authResult;

  const body = await req.json().catch(() => ({}));
  const parsed = DepositInitializeSchema.safeParse(body);
  if (!parsed.success) return errorResponse(parsed.error.errors[0].message, 400);

  const amount = Math.round(Number(parsed.data.amount) * 100) / 100;
  if (!(amount >= BACHS_MIN_NGN)) return errorResponse(`The minimum online deposit is ₦${BACHS_MIN_NGN}.`, 400);
  const method: BachsMethod = (body as any).method === 'bank_transfer' ? 'bank_transfer' : 'card';

  const user = await queryRow<{ email: string; firstname?: string; lastname?: string }>(
    `SELECT email, firstname, lastname FROM users WHERE username = ? LIMIT 1`,
    [session.username]
  );
  const email = String(user?.email || '').trim();
  if (!email.includes('@')) return errorResponse('Add a valid email address to your profile before paying online.', 400);
  const name = `${user?.firstname || ''} ${user?.lastname || ''}`.trim();

  const reference = `DEP_${Date.now()}${Math.floor(1000 + Math.random() * 9000)}`;
  const now = new Date().toISOString().slice(0, 19).replace('T', ' ');

  await execute(
    `INSERT INTO fundwallet (username, email, amount, code, status, initiatedfrom, channel, currency, date)
     VALUES (?, ?, ?, ?, 'Pending', 'Bachs', ?, 'NGN', ?)`,
    [session.username, email, amount, reference, method === 'card' ? 'Card' : 'Bank Transfer', now]
  );

  try {
    const checkout = await createDepositCheckout({
      reference,
      amount,
      method,
      email,
      name,
      username: session.username,
      successUrl: `${siteUrl()}/dashboard/deposit`, // Bachs appends ?checkout_id=chk_…
      cancelUrl: `${siteUrl()}/dashboard/deposit?cancelled=1`,
    });
    await execute(`UPDATE fundwallet SET trxid = ? WHERE code = ? AND status = 'Pending'`, [checkout.checkout_id, reference]);

    return successResponse({
      checkoutUrl: checkout.checkout_url,
      checkoutId: checkout.checkout_id,
      reference,
      expiresAt: checkout.expires_at,
    });
  } catch (err: any) {
    await execute(`UPDATE fundwallet SET status = 'Failed', message = ? WHERE code = ? AND status = 'Pending'`, [
      String(err?.message || 'Checkout not created').slice(0, 250),
      reference,
    ]).catch(() => {});
    const status = err instanceof BachsError ? err.status : 500;
    if (!(err instanceof BachsError)) console.error('[Deposit initialize]', err);
    return errorResponse(err instanceof BachsError ? err.message : 'Could not start the payment. Please try again.', status);
  }
}
