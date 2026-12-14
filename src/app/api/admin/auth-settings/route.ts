import { NextRequest } from 'next/server';
import { queryRow } from '@/lib/db';
import { requireAuth, successResponse, errorResponse } from '@/lib/session';
import { isEmailVerificationRequired, setEmailVerificationRequired } from '@/lib/authSettings';

export const dynamic = 'force-dynamic';

const unverifiedCount = async () => {
  const r = await queryRow<any>(`SELECT COUNT(*) n FROM users WHERE is_verified = 0 AND role = 'user'`);
  return Number(r?.n || 0);
};

/** GET /api/admin/auth-settings — is email verification on? */
export async function GET(req: NextRequest) {
  const auth = await requireAuth(['admin'], req);
  if ('status' in auth) return auth;
  try {
    return successResponse({ emailVerification: await isEmailVerificationRequired(), unverified: await unverifiedCount() });
  } catch (err) {
    console.error('[Auth settings GET]', err);
    return errorResponse('Could not load sign-up settings.', 500);
  }
}

/** POST /api/admin/auth-settings { emailVerification: boolean } */
export async function POST(req: NextRequest) {
  const auth = await requireAuth(['admin'], req);
  if ('status' in auth) return auth;
  try {
    const body = await req.json().catch(() => ({}));
    const on = await setEmailVerificationRequired(body.emailVerification);
    return successResponse(
      { emailVerification: on, unverified: await unverifiedCount() },
      on ? 'Email verification is ON — new users must confirm their email.' : 'Email verification is OFF — new accounts are active right away.'
    );
  } catch (err: any) {
    return errorResponse(err?.message || 'Could not save.', 400);
  }
}
