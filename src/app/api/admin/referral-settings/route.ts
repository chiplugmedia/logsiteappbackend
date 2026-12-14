import { NextRequest } from 'next/server';
import { queryRow } from '@/lib/db';
import { requireAuth, successResponse, errorResponse } from '@/lib/session';
import { getCommissionRate, setCommissionRate, MAX_COMMISSION_RATE } from '@/lib/referrals';

export const dynamic = 'force-dynamic';

const stats = async () => {
  const r = await queryRow<any>(
    `SELECT COALESCE(SUM(CASE WHEN reversed = 0 THEN amount ELSE 0 END), 0) paid, COUNT(DISTINCT referrer_id) earners FROM referral_commissions`
  );
  const j = await queryRow<any>(`SELECT COUNT(*) n FROM user_referrals`);
  return { paid: Number(r?.paid || 0), earners: Number(r?.earners || 0), referred: Number(j?.n || 0) };
};

/** GET /api/admin/referral-settings — current commission % and totals */
export async function GET(req: NextRequest) {
  const auth = await requireAuth(['admin'], req);
  if ('status' in auth) return auth;
  try {
    const rate = await getCommissionRate();
    return successResponse({ rate, max: MAX_COMMISSION_RATE, stats: await stats() });
  } catch (err) {
    console.error('[Referral settings GET]', err);
    return errorResponse('Could not load referral settings.', 500);
  }
}

/** POST /api/admin/referral-settings { rate } — applies to orders completed from now on */
export async function POST(req: NextRequest) {
  const auth = await requireAuth(['admin'], req);
  if ('status' in auth) return auth;
  try {
    const body = await req.json().catch(() => ({}));
    const rate = await setCommissionRate(body.rate);
    return successResponse({ rate, max: MAX_COMMISSION_RATE, stats: await stats() }, `Referral commission set to ${rate}%.`);
  } catch (err: any) {
    return errorResponse(err?.message || 'Could not save.', 400);
  }
}
