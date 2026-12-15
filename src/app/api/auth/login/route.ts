import { NextRequest } from 'next/server';
import { queryRow, execute } from '@/lib/db';
import { verifyPassword, issueUserSession, generateVerificationCode } from '@/lib/auth';
import { isEmailVerificationRequired } from '@/lib/authSettings';
import { sendMail, formatPhpDatetime } from '@/lib/email';
import { LoginSchema } from '@/lib/validation';
import { errorResponse, successResponse } from '@/lib/session';

export async function POST(req: NextRequest) {
  try {
    let body = await req.json();
    if (typeof body === 'string') {
      try {
        body = JSON.parse(body);
      } catch {
        // Keep as is
      }
    }
    const parseResult = LoginSchema.safeParse(body);

    if (!parseResult.success) {
      return errorResponse(parseResult.error.errors[0].message, 400);
    }

    const { username: identifier, password } = parseResult.data;

    // Fetch user by username or email
    const user = await queryRow<any>(
      `SELECT * FROM users WHERE username = ? OR email = ? LIMIT 1`,
      [identifier, identifier]
    );

    if (!user) {
      return errorResponse('Incorrect username or email address.', 401);
    }

    // 1. Account Blocked
    if (user.status === 'block') {
      return errorResponse('Invalid email or password.', 403);
    }

    // 2. Account Locked
    if (user.lock_until) {
      const lockTime = new Date(user.lock_until).getTime();
      if (lockTime > Date.now()) {
        const remainingMinutes = Math.ceil((lockTime - Date.now()) / (1000 * 60));
        return errorResponse(`Too many attempts. Account locked. Try again in ${remainingMinutes} minutes.`, 429);
      }
    }

    // 3. Password Verification (sha1 + bcrypt)
    const isPasswordValid = await verifyPassword(password, user.password);

    if (!isPasswordValid) {
      const failedAttempts = (user.failed_attempts || 0) + 1;

      if (failedAttempts >= 6) {
        const lockUntil = new Date(Date.now() + 30 * 60 * 1000).toISOString().slice(0, 19).replace('T', ' ');
        await execute(
          `UPDATE users SET failed_attempts = ?, lock_until = ? WHERE username = ?`,
          [failedAttempts, lockUntil, user.username]
        );
        return errorResponse('Too many attempts. Try again in 30 minutes.', 429);
      } else {
        await execute(
          `UPDATE users SET failed_attempts = ? WHERE username = ?`,
          [failedAttempts, user.username]
        );
        const remaining = 6 - failedAttempts;
        return errorResponse(`Incorrect password. ${remaining} attempt(s) remaining.`, 401);
      }
    }

    // 4. Suspended Account
    if (user.status === 'suspended') {
      return errorResponse('Your account has been suspended.', 403);
    }

    // 5. Email Not Verified (is_verified == 0)
    if ((user.is_verified === 0 || user.is_verified === '0') && (await isEmailVerificationRequired())) {
      const verificationCode = generateVerificationCode(6);
      const expiresAt = new Date(Date.now() + 15 * 60 * 1000).toISOString().slice(0, 19).replace('T', ' ');

      // Expire older unused codes
      await execute(`UPDATE email_verifications SET used = 1 WHERE email = ? AND used = 0`, [user.email]);

      // Insert new code
      await execute(
        `INSERT INTO email_verifications (username, email, code, expires_at, used) VALUES (?, ?, ?, ?, 0)`,
        [user.username, user.email, verificationCode, expiresAt]
      );

      // Dispatch verification email
      const mail = await sendMail({
        to: user.email,
        recipientName: user.firstname || user.username,
        subject: 'Verify Your Email Address - Logtek',
        type: 'emailVerify',
        data: { verifyToken: verificationCode }
      });

      if (!mail.success) console.error('[Login] verification email could not be sent to', user.username);
      return errorResponse(
        mail.success
          ? 'Please verify your email before logging in. A new 6-digit code has been sent.'
          : 'Please verify your email before logging in. We could not send the code just now: tap Resend on the next page.',
        403,
        { requiresVerification: true, email: user.email, username: user.username, codeSent: !!mail.success }
      );
    }

    // 6. Reset failed attempts & record last login
    await execute(
      `UPDATE users SET failed_attempts = 0, lock_until = NULL WHERE username = ?`,
      [user.username]
    );
    try {
      await execute(
        `UPDATE users SET last_login = NOW() WHERE username = ?`,
        [user.username]
      );
    } catch {
      // safe fallback if column doesn't exist yet
    }

    // 7. Issue Unified Session (Recorded in DB with inactivity & max lifetime limits)
    const issued = await issueUserSession(
      {
        id: user.id,
        username: user.username,
        email: user.email,
        role: user.role || 'user',
        firstname: user.firstname,
        lastname: user.lastname,
      },
      req
    );

    // 8. Dispatch Login Notification Email (identically to PHP)
    const forwarded = req.headers.get('x-forwarded-for');
    const ip = forwarded ? forwarded.split(',')[0].trim() : req.headers.get('x-real-ip') || '127.0.0.1';
    try {
      await sendMail({
        to: user.email,
        recipientName: user.firstname || user.username,
        subject: 'Login Notification - Logtek',
        type: 'loginNotify',
        data: {
          ip,
          datetime: formatPhpDatetime()
        }
      });
    } catch (mailErr: any) {
      console.warn('[Login Mail Dispatch Warning]:', mailErr?.message);
    }

    return successResponse(
      {
        token: issued.token,
        sessionId: issued.sessionId,
        inactivityExpiresAt: issued.inactivityExpiresAt,
        maxLifetimeExpiresAt: issued.maxLifetimeExpiresAt,
        warningWindowMs: issued.warningWindowMs,
        user: {
          id: user.id,
          username: user.username,
          email: user.email,
          role: (user.role || 'user').toLowerCase().trim(),
          firstname: user.firstname,
          lastname: user.lastname
        }
      },
      'Login successfully'
    );
  } catch (err: any) {
    console.error('Login error:', err);
    return errorResponse(err.message || 'An error occurred during login.', 500);
  }
}

