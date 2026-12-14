import { NextRequest } from 'next/server';
import { queryRow, execute } from '@/lib/db';
import { generateVerificationCode } from '@/lib/auth';
import { sendMail } from '@/lib/email';
import { errorResponse, successResponse } from '@/lib/session';

export async function POST(req: NextRequest) {
  try {
    const { email } = await req.json();

    if (!email) {
      return errorResponse('Email address is required.', 400);
    }

    const user = await queryRow<any>(
      `SELECT firstname, username, is_verified FROM users WHERE email = ? LIMIT 1`,
      [email]
    );

    if (!user) {
      return errorResponse('User account not found.', 404);
    }

    if (user.is_verified === 1 || user.is_verified === '1') {
      return errorResponse('Account is already verified.', 400);
    }

    const verificationCode = generateVerificationCode(6);
    const expiresAt = new Date(Date.now() + 15 * 60 * 1000).toISOString().slice(0, 19).replace('T', ' ');

    await execute(`UPDATE email_verifications SET used = 1 WHERE email = ? AND used = 0`, [email]);

    await execute(
      `INSERT INTO email_verifications (username, email, code, expires_at, used) VALUES (?, ?, ?, ?, 0)`,
      [user.username, email, verificationCode, expiresAt]
    );

    await sendMail({
      to: email,
      recipientName: user.firstname || user.username,
      subject: 'Verify Your Email Address - Emmmar Motors Company Limited',
      type: 'emailVerify',
      data: { verifyToken: verificationCode }
    });

    return successResponse({}, 'A fresh verification code has been sent to your email.');
  } catch (err: any) {
    console.error('Resend code error:', err);
    return errorResponse(err.message || 'Failed to resend code.', 500);
  }
}

