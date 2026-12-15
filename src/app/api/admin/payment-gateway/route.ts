import { NextRequest } from 'next/server';
import { requireAuth, successResponse, errorResponse } from '@/lib/session';
import { BachsError, getBachsPublicSettings, saveBachsSettings, testBachsConnection } from '@/lib/bachs';
import { getDsocioPublicSettings, saveDsocioSettings } from '@/lib/dsociopay';
import { getAdminVirtualAccountOverview, setVirtualAccountEnabled, sweepPending } from '@/lib/bachsVirtualAccount';

export const dynamic = 'force-dynamic';

/** GET /api/admin/payment-gateway — Bachs settings (secrets only as hints) + personal accounts overview */
export async function GET(req: NextRequest) {
  const auth = await requireAuth(['admin'], req);
  if ('status' in auth) return auth;
  try {
    return successResponse({
      gateway: await getBachsPublicSettings(),
      dsociopay: await getDsocioPublicSettings(),
      virtualAccount: await getAdminVirtualAccountOverview(),
    });
  } catch (err: any) {
    console.error('[Payment gateway GET]', err);
    return errorResponse(err?.message || 'Could not load payment settings.', 500);
  }
}

/**
 * POST /api/admin/payment-gateway
 *   { enabled?, mode?, methods?, secretKey?, webhookSecret?, clearSecretKey?, clearWebhookSecret? }  → save
 *   { action: 'test' }                  → test the API key
 *   { action: 'dsociopay', enabled?, privateKey?, webhookSecret?, clearPrivateKey?, clearWebhookSecret? } → DsocioPay settings
 *   { action: 'va_enable', enabled }    → offer / stop offering personal accounts to users
 *   { action: 'va_sweep' }              → move money still sitting in users' Bachs balances to the platform
 */
export async function POST(req: NextRequest) {
  const auth = await requireAuth(['admin'], req);
  if ('status' in auth) return auth;
  const body = await req.json().catch(() => ({}));

  if (body.action === 'test') {
    try {
      const r = await testBachsConnection();
      return successResponse({ ok: true }, `Connected to Bachs (${r.mode}). The API key works.`);
    } catch (err: any) {
      return errorResponse(err instanceof BachsError ? err.message : 'Could not reach Bachs.', 400);
    }
  }

  if (body.action === 'dsociopay') {
    try {
      const dsociopay = await saveDsocioSettings(body);
      return successResponse({ dsociopay }, 'DsocioPay settings saved.');
    } catch (err: any) {
      return errorResponse(err?.message || 'Could not save.', 400);
    }
  }

  if (body.action === 'va_enable' || body.action === 'va_sweep') {
    try {
      let msg: string;
      if (body.action === 'va_enable') {
        await setVirtualAccountEnabled(!!body.enabled);
        msg = body.enabled ? 'Users can now get a personal account number.' : 'Personal accounts hidden from users.';
      } else {
        const r = await sweepPending(50, true);
        msg = !r.checked
          ? 'Nothing to move.'
          : `Checked ${r.checked} account(s), moved ₦${r.moved.toLocaleString('en-NG', { minimumFractionDigits: 2 })}${r.failed ? `, ${r.failed} failed` : ''}.`;
      }
      return successResponse({ virtualAccount: await getAdminVirtualAccountOverview() }, msg);
    } catch (err: any) {
      return errorResponse(err?.message || 'Could not update personal accounts.', 400);
    }
  }

  try {
    const gateway = await saveBachsSettings(body);
    return successResponse({ gateway }, 'Payment gateway settings saved.');
  } catch (err: any) {
    return errorResponse(err?.message || 'Could not save.', 400);
  }
}
