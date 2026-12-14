import { NextRequest } from 'next/server';
import { queryRow, execute } from '@/lib/db';
import { verifyPassword, hashPassword } from '@/lib/auth';
import { ChangePasswordSchema } from '@/lib/validation';
import { requireAuth, successResponse, errorResponse } from '@/lib/session';

export async function POST(req: NextRequest) {
  const authResult = await requireAuth();
  if ('status' in authResult) return authResult;

  const { session } = authResult;
  const body = await req.json();
  const parseResult = ChangePasswordSchema.safeParse(body);

  if (!parseResult.success) {
    return errorResponse(parseResult.error.errors[0].message, 400);
  }

  const { currentPassword, newPassword } = parseResult.data;

  const user = await queryRow<{ password: string }>(
    `SELECT password FROM users WHERE username = ? LIMIT 1`,
    [session.username]
  );

  if (!user) {
    return errorResponse('User not found.', 404);
  }

  const isValid = await verifyPassword(currentPassword, user.password);
  if (!isValid) {
    return errorResponse('Current password is incorrect.', 400);
  }

  const newHash = await hashPassword(newPassword);
  await execute(`UPDATE users SET password = ? WHERE username = ?`, [newHash, session.username]);

  return successResponse({}, 'Password successfully updated.');
}

