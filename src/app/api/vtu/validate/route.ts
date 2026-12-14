import { NextRequest } from 'next/server';
import { requireAuth, successResponse, errorResponse } from '@/lib/session';
import { validateMeter, validateIuc, validateBetting, VtuError } from '@/lib/vtu';

export const dynamic = 'force-dynamic';
export const maxDuration = 45;

/**
 * GET /api/vtu/validate?type=electricity&disco=1&meterNumber=…&meterType=prepaid
 * GET /api/vtu/validate?type=cable&cable=DSTV&iuc=…        (also returns the bouquets for that card)
 * GET /api/vtu/validate?type=betting&bookmaker=sportybet&customerId=…
 * Returns the customer name so the user can confirm it before paying.
 */
export async function GET(req: NextRequest) {
  const auth = await requireAuth(undefined, req);
  if ('status' in auth) return auth;
  const q = req.nextUrl.searchParams;
  try {
    if (q.get('type') === 'electricity') {
      return successResponse({ customer: await validateMeter({ disco: q.get('disco'), meterNumber: q.get('meterNumber'), meterType: q.get('meterType') }) });
    }
    if (q.get('type') === 'cable') {
      return successResponse({ customer: await validateIuc({ cable: q.get('cable'), iuc: q.get('iuc') }) });
    }
    if (q.get('type') === 'betting') {
      return successResponse({ customer: await validateBetting({ bookmaker: q.get('bookmaker'), customerId: q.get('customerId') }) });
    }
    return errorResponse('Unknown check.', 400);
  } catch (err: any) {
    if (err instanceof VtuError) {
      // provider-side problems are not the user's fault — keep the message generic
      if (err.status >= 500 || err.code === 'UNAUTHORIZED' || err.code === 'RATE_LIMITED') {
        return errorResponse('We could not check this number right now. Please try again.', 503);
      }
      return errorResponse(err.message || 'We could not find that account.', err.status === 404 ? 404 : 400);
    }
    console.error('[VTU validate]', err);
    return errorResponse('We could not check this number right now.', 500);
  }
}
