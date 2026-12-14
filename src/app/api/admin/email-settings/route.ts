import { NextRequest } from 'next/server';
import { requireAuth, successResponse, errorResponse } from '@/lib/session';
import { getSmtpPublicSettings, saveSmtpSettings, sendSmtpTest } from '@/lib/smtpSettings';
import { getSiteInfo } from '@/lib/siteInfo';

export const dynamic = 'force-dynamic';

/** GET /api/admin/email-settings — SMTP settings (password never returned) */
export async function GET(req: NextRequest) {
  const auth = await requireAuth(['admin'], req);
  if ('status' in auth) return auth;
  try {
    return successResponse({ smtp: await getSmtpPublicSettings(), adminEmail: auth.session.email || '' });
  } catch (err: any) {
    console.error('[Email settings GET]', err);
    return errorResponse(err?.message || 'Could not load email settings.', 500);
  }
}

/**
 * POST /api/admin/email-settings
 *   { host, port, user, password?, clearPassword?, fromName, fromEmail } → save
 *   { action: 'test', to }                                           → send a test email
 */
export async function POST(req: NextRequest) {
  const auth = await requireAuth(['admin'], req);
  if ('status' in auth) return auth;
  const body = await req.json().catch(() => ({}));

  if (body.action === 'test') {
    try {
      const site = await getSiteInfo();
      const to = String(body.to || auth.session.email || '').trim();
      const r = await sendSmtpTest(to, site.name);
      return successResponse({ ok: true }, `Test email sent to ${r.to}. Check the inbox (and spam folder).`);
    } catch (err: any) {
      return errorResponse(err?.message || 'Could not send the test email.', 400);
    }
  }

  try {
    const smtp = await saveSmtpSettings(body);
    return successResponse({ smtp }, 'Email settings saved. All emails now use this mail server.');
  } catch (err: any) {
    return errorResponse(err?.message || 'Could not save.', 400);
  }
}
