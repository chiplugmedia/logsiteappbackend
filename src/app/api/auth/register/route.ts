import { NextRequest } from 'next/server';
import { queryRow, execute, withTransaction } from '@/lib/db';
import { hashPassword, generateVerificationCode, getRandAlphanumeric } from '@/lib/auth';
import { sendMail } from '@/lib/email';
import { RegisterSchema } from '@/lib/validation';
import { errorResponse, successResponse } from '@/lib/session';
import { recordReferral } from '@/lib/referrals';
import { isEmailVerificationRequired } from '@/lib/authSettings';

export async function POST(req: NextRequest) {
  try {
    const body = await req.json();
    const parseResult = RegisterSchema.safeParse(body);

    if (!parseResult.success) {
      return errorResponse(parseResult.error.errors[0].message, 400);
    }

    const {
      firstname,
      lastname,
      username,
      email,
      phone,
      phonenumber,
      gender,
      password
    } = parseResult.data;

    const finalPhone = (phone || phonenumber || '').trim();
    const finalGender = (gender || 'male').toLowerCase();

    // 1. Check Duplicates
    const existingUser = await queryRow<{ id: number }>(
      `SELECT id FROM users WHERE username = ? LIMIT 1`,
      [username]
    );
    if (existingUser) {
      return errorResponse('Username already exists.', 409);
    }

    const existingEmail = await queryRow<{ id: number }>(
      `SELECT id FROM users WHERE email = ? LIMIT 1`,
      [email]
    );
    if (existingEmail) {
      return errorResponse('Email address is already registered.', 409);
    }

    const existingPhone = await queryRow<{ id: number }>(
      `SELECT id FROM users WHERE phone = ? LIMIT 1`,
      [finalPhone]
    );
    if (existingPhone) {
      return errorResponse('Phone number is already in use.', 409);
    }

    // 2. Generate Random User Code (6 chars uppercase alphanumeric)
    const randomCode = getRandAlphanumeric(6).toUpperCase();
    const hashedPassword = await hashPassword(password);
    const now = new Date();
    const dateTime = now.toISOString().slice(0, 19).replace('T', ' ');
    const time = now.toTimeString().slice(0, 8);

    // Admin → Settings can switch email verification off
    const mustVerify = await isEmailVerificationRequired();

    // 4. Insert User Record (is_verified = 0 when a code is required, else 1)
    await execute(
      `INSERT INTO users (
        code, firstname, lastname, username, email, phone, gender,
        countryname, password, is_verified, role, status, date, time
      ) VALUES (?, ?, ?, ?, ?, ?, ?, 'Nigeria', ?, ?, 'user', 'active', ?, ?)`,
      [
        randomCode,
        firstname,
        lastname,
        username,
        email,
        finalPhone,
        finalGender,
        hashedPassword,
        mustVerify ? 0 : 1,
        dateTime,
        time
      ]
    );

    // 4b. Link to whoever invited them (?ref=<code>) — never blocks sign-up
    await recordReferral(username, body.ref);

    if (!mustVerify) {
      return successResponse({ email, username, requiresVerification: false }, 'Account created! You can log in now.');
    }

    // 5. Generate 6-Digit Email Verification Code
    const verificationCode = generateVerificationCode(6);
    const expiresAt = new Date(Date.now() + 15 * 60 * 1000).toISOString().slice(0, 19).replace('T', ' ');

    await execute(`UPDATE email_verifications SET used = 1 WHERE email = ? AND used = 0`, [email]);

    await execute(
      `INSERT INTO email_verifications (username, email, code, expires_at, used) VALUES (?, ?, ?, ?, 0)`,
      [username, email, verificationCode, expiresAt]
    );

    // 6. Send Email
    await sendMail({
      to: email,
      recipientName: firstname,
      subject: 'Verify Your Email Address - Emmmar Motors Company Limited',
      type: 'emailVerify',
      data: { verifyToken: verificationCode }
    });

    return successResponse(
      {
        email,
        username,
        requiresVerification: true
      },
      "Account created! We've sent a 6-digit verification code to your email."
    );
  } catch (err: any) {
    console.error('Registration error:', err);
    return errorResponse(err.message || 'Failed to create account.', 500);
  }
}

