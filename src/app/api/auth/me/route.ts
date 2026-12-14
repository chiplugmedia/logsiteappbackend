import { NextRequest } from 'next/server';
import { queryRow } from '@/lib/db';
import { requireAuth, successResponse, errorResponse } from '@/lib/session';

export async function GET(req: NextRequest) {
  const authResult = await requireAuth(undefined, req);
  if ('status' in authResult) return authResult;

  const { session } = authResult;

  const user = await queryRow<any>(
    `SELECT id, code, username, firstname, lastname, email, phone, gender,
            role, status, funds, dailyincome,
            verified, is_verified, image, countryname, date
     FROM users WHERE username = ? LIMIT 1`,
    [session.username]
  );

  if (!user) {
    return errorResponse('User record not found.', 404);
  }

  // Look for KYC selfie if user profile image is empty or default
  try {
    const kyc = await queryRow<any>(
      `SELECT selfie_file_path FROM kyc_verifications WHERE username = ? AND selfie_file_path IS NOT NULL AND selfie_file_path != '' ORDER BY id DESC LIMIT 1`,
      [session.username]
    );
    if (kyc?.selfie_file_path) {
      user.kyc_selfie = kyc.selfie_file_path;
      if (!user.image || user.image === 'default.png' || user.image === 'no-avatar.png') {
        user.image = kyc.selfie_file_path;
      }
    }
  } catch (_) {}

  return successResponse({ user });
}

