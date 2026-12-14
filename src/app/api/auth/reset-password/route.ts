import { NextRequest } from 'next/server';
import { queryRow, execute } from '@/lib/db';
import { hashPassword } from '@/lib/auth';
import { ResetPasswordSchema } from '@/lib/validation';
import { errorResponse, successResponse } from '@/lib/session';

export async function POST(req: NextRequest) {
  try {
    const body = await req.json();
    const parseResult = ResetPasswordSchema.safeParse(body);

    if (!parseResult.success) {
      return errorResponse(parseResult.error.errors[0].message, 400);
    }

    const { token, password } = parseResult.data;

    const otpRecord = await queryRow<{ email: string }>(
      `SELECT email FROM otp WHERE otp = ? LIMIT 1`,
      [token]
    );

    if (!otpRecord) {
      return errorResponse('Invalid or expired password reset link.', 400);
    }

    const email = otpRecord.email;
    const hashedPassword = await hashPassword(password);

    await execute(`UPDATE users SET password = ? WHERE email = ?`, [hashedPassword, email]);
    await execute(`DELETE FROM otp WHERE email = ?`, [email]);

    return successResponse({}, 'Password has been successfully updated. You may now log in.');
  } catch (err: any) {
    console.error('Reset password error:', err);
    return errorResponse(err.message || 'Failed to reset password.', 500);
  }
}

