import { NextRequest } from 'next/server';
import { queryRow, execute } from '@/lib/db';
import { hashPassword, generateVerificationCode } from '@/lib/auth';
import { sendMail } from '@/lib/email';
import { requireAuth, successResponse, errorResponse } from '@/lib/session';

export async function POST(req: NextRequest) {
  // Pass req so Bearer token is verified for mobile/cross-origin requests
  const authResult = await requireAuth(undefined, req);
  if ('status' in authResult) return authResult;

  const { session } = authResult;
  let body: any = {};
  try {
    body = await req.json();
    if (typeof body === 'string') {
      body = JSON.parse(body);
    }
  } catch {
    body = {};
  }

  // Fetch full user record
  const user = await queryRow<{ id: number; username: string; email: string; firstname?: string; lastname?: string }>(
    `SELECT id, username, email, firstname, lastname FROM users WHERE username = ? LIMIT 1`,
    [session.username]
  );

  if (!user || !user.email) {
    return errorResponse('User account or email not found.', 404);
  }

  const action = body.action || '';

  // ==========================================
  // STEP 1: REQUEST OTP (Send Code to Email)
  // Matches PHP: dashboard/actions/password.php -> updatepin / resendcode
  // ==========================================
  if (action === 'request_otp' || action === 'resend_otp') {
    // If PIN is provided in Step 1, optionally pre-validate 4 digits
    if (body.pin && !/^\d{4}$/.test(String(body.pin).trim())) {
      return errorResponse('Transaction PIN must be exactly 4 digits.', 400);
    }

    const verificationCode = generateVerificationCode(6);
    const recipientName = user.firstname || session.username;

    // 1. Invalidate previous unused codes in email_verifications table
    try {
      await execute(
        `UPDATE email_verifications SET used = 1 WHERE email = ? AND used = 0`,
        [user.email]
      );
    } catch (e: any) {
      console.warn('email_verifications invalidate warning:', e?.message);
    }

    // 2. Insert new code into email_verifications (expires in 15 minutes)
    try {
      await execute(
        `INSERT INTO email_verifications (username, email, code, expires_at, used) 
         VALUES (?, ?, ?, DATE_ADD(NOW(), INTERVAL 15 MINUTE), 0)`,
        [session.username, user.email, verificationCode]
      );
    } catch (e: any) {
      console.warn('email_verifications insert warning:', e?.message);
    }

    // 3. Also synchronize into otp table for legacy PHP compatibility
    try {
      await execute(`DELETE FROM otp WHERE email = ?`, [user.email]);
      await execute(
        `INSERT INTO otp (email, otp, date) VALUES (?, ?, NOW())`,
        [user.email, verificationCode]
      );
    } catch (e: any) {
      console.warn('otp table sync warning:', e?.message);
    }

    // 4. Dispatch Email with exact PHP template & subject
    const subject = 'Verify your Transaction Pin - Emmmar Motors';
    try {
      await sendMail({
        to: user.email,
        recipientName,
        subject,
        type: 'transactionPin',
        data: {
          firstname: recipientName,
          otp: verificationCode,
          code: verificationCode,
          pinToken: verificationCode
        }
      });
    } catch (mailErr: any) {
      console.error('[Transaction PIN Mail Dispatch Error]:', mailErr?.message);
    }

    return successResponse(
      { email: user.email },
      'A verification code has been sent to your email'
    );
  }

  // ==========================================
  // STEP 2: VERIFY CODE & SAVE PIN
  // Matches PHP: dashboard/actions/password.php -> confirmcode
  // ==========================================
  const rawPin = String(body.pin || body.newpin || '').trim();
  const rawCode = String(body.otpCode || body.verifyCode || body.verifycode || body.code || '').trim();

  if (!rawPin || !/^\d{4}$/.test(rawPin)) {
    return errorResponse('Transaction PIN must be exactly 4 numeric digits.', 400);
  }

  if (!rawCode || rawCode.length < 6) {
    return errorResponse('Please enter the 6-digit verification code sent to your email.', 400);
  }

  // Verify code from email_verifications table first
  let codeValid = false;
  let verificationId: number | null = null;

  try {
    const verificationRow = await queryRow<{ id: number }>(
      `SELECT id FROM email_verifications 
       WHERE email = ? AND code = ? AND used = 0 AND expires_at >= NOW() 
       ORDER BY id DESC LIMIT 1`,
      [user.email, rawCode]
    );

    if (verificationRow && verificationRow.id) {
      codeValid = true;
      verificationId = verificationRow.id;
    }
  } catch (err: any) {
    console.warn('email_verifications lookup warning:', err?.message);
  }

  // Fallback check against otp table
  if (!codeValid) {
    try {
      const otpRow = await queryRow<{ id: number }>(
        `SELECT id FROM otp WHERE email = ? AND otp = ? LIMIT 1`,
        [user.email, rawCode]
      );
      if (otpRow && otpRow.id) {
        codeValid = true;
      }
    } catch (err: any) {
      console.warn('otp lookup warning:', err?.message);
    }
  }

  if (!codeValid) {
    return errorResponse('Invalid or expired verification code. Please request a new code.', 400);
  }

  // Mark code as used
  if (verificationId) {
    try {
      await execute(`UPDATE email_verifications SET used = 1 WHERE id = ?`, [verificationId]);
    } catch {}
  }
  try {
    await execute(`DELETE FROM otp WHERE email = ?`, [user.email]);
  } catch {}

  // Hash PIN with bcrypt (compatible with PHP password_hash)
  const hashedPin = await hashPassword(rawPin);

  // Update transferpin on users table
  await execute(
    `UPDATE users SET transferpin = ? WHERE username = ?`,
    [hashedPin, session.username]
  );

  return successResponse(
    {},
    'Transaction pin has been updated'
  );
}
