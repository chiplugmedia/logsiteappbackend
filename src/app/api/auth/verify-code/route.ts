import { NextRequest } from 'next/server';
import { queryRow, execute } from '@/lib/db';
import { sendMail } from '@/lib/email';
import { VerifyCodeSchema } from '@/lib/validation';
import { errorResponse, successResponse } from '@/lib/session';

export async function POST(req: NextRequest) {
  try {
    const body = await req.json();
    const parseResult = VerifyCodeSchema.safeParse(body);

    if (!parseResult.success) {
      return errorResponse(parseResult.error.errors[0].message, 400);
    }

    const { email, code } = parseResult.data;

    let verificationRecord: any = null;

    if (email) {
      verificationRecord = await queryRow<any>(
        `SELECT id, username, email, expires_at FROM email_verifications
         WHERE email = ? AND code = ? AND used = 0
         ORDER BY id DESC LIMIT 1`,
        [email, code]
      );
    } else {
      verificationRecord = await queryRow<any>(
        `SELECT id, username, email, expires_at FROM email_verifications
         WHERE code = ? AND used = 0
         ORDER BY id DESC LIMIT 1`,
        [code]
      );
    }

    if (!verificationRecord) {
      return errorResponse('Invalid verification code.', 400);
    }

    // Check expiration
    const expiryTime = new Date(verificationRecord.expires_at).getTime();
    if (expiryTime < Date.now()) {
      return errorResponse('This verification code has expired. Please request a new one.', 400);
    }

    const targetEmail = verificationRecord.email;

    // Mark user verified
    await execute(`UPDATE users SET is_verified = 1 WHERE email = ?`, [targetEmail]);

    // Mark verification codes as used
    await execute(`UPDATE email_verifications SET used = 1 WHERE email = ? AND used = 0`, [targetEmail]);

    // Fetch user details for welcome email
    const user = await queryRow<any>(
      `SELECT firstname, username FROM users WHERE email = ? LIMIT 1`,
      [targetEmail]
    );

    if (user) {
      sendMail({
        to: targetEmail,
        recipientName: user.firstname || user.username,
        subject: 'Welcome to Emmmar Motors!',
        type: 'welcomeMail',
        data: { username: user.username }
      }).catch(() => {});
    }

    return successResponse({}, 'Email successfully verified! You can now log in.');
  } catch (err: any) {
    console.error('Verify code error:', err);
    return errorResponse(err.message || 'Verification failed.', 500);
  }
}

