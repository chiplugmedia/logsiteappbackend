import { NextRequest } from 'next/server';
import { queryRow, execute } from '@/lib/db';
import { getRandAlphanumeric } from '@/lib/auth';
import { sendMail } from '@/lib/email';
import { ForgotPasswordSchema } from '@/lib/validation';
import { errorResponse, successResponse } from '@/lib/session';

export async function POST(req: NextRequest) {
  try {
    const body = await req.json();
    const parseResult = ForgotPasswordSchema.safeParse(body);

    if (!parseResult.success) {
      return errorResponse(parseResult.error.errors[0].message, 400);
    }

    const { email } = parseResult.data;

    const user = await queryRow<any>(
      `SELECT firstname, email FROM users WHERE email = ? LIMIT 1`,
      [email]
    );

    if (!user) {
      // Return success to avoid email enumeration
      return successResponse({}, 'If that email is registered, a password reset link has been sent.');
    }

    const token = getRandAlphanumeric(20);
    const dateTime = new Date().toISOString().slice(0, 19).replace('T', ' ');

    await execute(`DELETE FROM otp WHERE email = ?`, [email]);
    await execute(`INSERT INTO otp (email, otp, date) VALUES (?, ?, ?)`, [email, token, dateTime]);

    await sendMail({
      to: email,
      recipientName: user.firstname || 'Member',
      subject: 'Password Reset Request - Emmmar Motors',
      type: 'forgotPsw',
      data: { pswToken: token }
    });

    return successResponse({}, 'Password reset link sent successfully. Please check your email inbox.');
  } catch (err: any) {
    console.error('Forgot password error:', err);
    return errorResponse(err.message || 'Failed to process request.', 500);
  }
}

