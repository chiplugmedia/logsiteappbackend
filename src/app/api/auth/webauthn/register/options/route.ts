import { NextRequest } from 'next/server';
import { generateRegistrationOptions } from '@simplewebauthn/server';
import { queryRow, execute } from '@/lib/db';
import { verifyPassword, hashPassword } from '@/lib/auth';
import { requireAuth, errorResponse, successResponse } from '@/lib/session';
import {
  getWebAuthnConfig,
  getUserPasskeys,
  saveWebAuthnChallenge
} from '@/lib/webauthn';

export async function POST(req: NextRequest) {
  try {
    const authResult = await requireAuth();
    if ('status' in authResult) return authResult;

    const { session } = authResult;

    let body: any = {};
    try {
      body = await req.json();
    } catch {}

    const { password } = body;

    // Validate Account Password
    const user = await queryRow<any>(
      `SELECT id, username, password FROM users WHERE id = ? LIMIT 1`,
      [session.userId]
    );

    if (!user) return errorResponse('User account not found.', 404);

    if (!password || typeof password !== 'string' || password.trim() === '') {
      return errorResponse('Your account password is required to authorize biometrics.', 400);
    }

    const isPasswordValid = await verifyPassword(password, user.password);
    if (!isPasswordValid) {
      return errorResponse('Incorrect account password. Please try again.', 401);
    }

    const { rpName, rpID } = getWebAuthnConfig(req);

    // Fetch existing credentials to exclude re-registration on same device
    const existingPasskeys = await getUserPasskeys(session.userId);
    const excludeCredentials = existingPasskeys.map((p) => ({
      id: p.credential_id,
      transports: p.transports ? JSON.parse(p.transports) : undefined
    }));

    // Convert numeric userId to Uint8Array buffer
    const userID = Uint8Array.from(Buffer.from(String(session.userId)));
    const userName = session.username || session.email;
    const userDisplayName = [session.firstname, session.lastname].filter(Boolean).join(' ') || session.username;

    const options = await generateRegistrationOptions({
      rpName,
      rpID,
      userID,
      userName,
      userDisplayName,
      attestationType: 'none',
      excludeCredentials,
      authenticatorSelection: {
        residentKey: 'preferred',
        userVerification: 'preferred'
      }
    });

    // Save challenge
    await saveWebAuthnChallenge(options.challenge, 'registration', session.userId);

    return successResponse(options);
  } catch (err: any) {
    console.error('[WebAuthn Register Options Error]:', err);
    return errorResponse(err.message || 'Failed to generate registration options.', 500);
  }
}

export async function GET(req: NextRequest) {
  return POST(req);
}
