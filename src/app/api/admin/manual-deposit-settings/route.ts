import { NextRequest } from 'next/server';
import { requireAuth, successResponse, errorResponse } from '@/lib/session';
import { getManualSettings, saveManualSettings, ManualDepositError } from '@/lib/manualDeposits';

export const dynamic = 'force-dynamic';

/** GET /api/admin/manual-deposit-settings */
export async function GET(req: NextRequest) {
  const auth = await requireAuth(['admin'], req);
  if ('status' in auth) return auth;
  try {
    return successResponse({ settings: await getManualSettings() });
  } catch (err) {
    console.error('[Manual deposit settings GET]', err);
    return errorResponse('Could not load settings.', 500);
  }
}

/** POST /api/admin/manual-deposit-settings { enabled, bankName, accountName, accountNumber, note } */
export async function POST(req: NextRequest) {
  const auth = await requireAuth(['admin'], req);
  if ('status' in auth) return auth;
  try {
    const body = await req.json().catch(() => ({}));
    const settings = await saveManualSettings(body);
    return successResponse({ settings }, settings.enabled ? 'Manual deposit is ON and visible to users.' : 'Manual deposit is OFF — users won’t see it.');
  } catch (err: any) {
    if (err instanceof ManualDepositError) return errorResponse(err.message, err.status);
    console.error('[Manual deposit settings POST]', err);
    return errorResponse('Could not save settings.', 500);
  }
}
