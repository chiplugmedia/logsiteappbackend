import { NextRequest } from 'next/server';
import { queryRow, execute } from '@/lib/db';
import { clearSessionCookie } from '@/lib/auth';
import { requireAuth, successResponse, errorResponse } from '@/lib/session';

export async function GET(req: NextRequest) {
  const authResult = await requireAuth(undefined, req);
  if ('status' in authResult) return authResult;

  const { session } = authResult;
  const user = await queryRow<any>(
    `SELECT id, code, username, firstname, lastname, email, phone, gender,
            role, status, funds, image, countryname, verified, is_verified, date
     FROM users WHERE username = ? LIMIT 1`,
    [session.username]
  );

  if (user) {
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
  }

  return successResponse({ user });
}

export async function PUT(req: NextRequest) {
  const authResult = await requireAuth(undefined, req);
  if ('status' in authResult) return authResult;

  const { session } = authResult;
  const { firstname, lastname, phone, image } = await req.json();

  if (phone !== undefined && String(phone).trim() === '') {
    return errorResponse('Enter phone number', 400);
  }

  await execute(
    `UPDATE users SET firstname = COALESCE(?, firstname), lastname = COALESCE(?, lastname),
                      phone = COALESCE(?, phone), image = COALESCE(?, image)
     WHERE username = ?`,
    [
      firstname ?? null,
      lastname ?? null,
      phone !== undefined ? String(phone).trim() : null,
      image ?? null,
      session.username,
    ]
  );

  return successResponse({}, 'Details have been saved');
}

export async function DELETE(req: NextRequest) {
  const authResult = await requireAuth(undefined, req);
  if ('status' in authResult) return authResult;

  const { session } = authResult;

  await execute(
    `UPDATE users SET status = 'block' WHERE username = ?`,
    [session.username]
  );

  await clearSessionCookie();

  return successResponse({}, 'Account has been deactivated.');
}
