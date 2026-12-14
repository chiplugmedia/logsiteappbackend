import { NextRequest } from 'next/server';
import { generateAuthenticationOptions } from '@simplewebauthn/server';
import { queryRow } from '@/lib/db';
import { errorResponse, successResponse } from '@/lib/session';
import {
  getWebAuthnConfig,
  getUserPasskeys,
  saveWebAuthnChallenge
} from '@/lib/webauthn';

export async function POST(req: NextRequest) {
  try {
    let body: any = {};
    try {
      body = await req.json();
    } catch {
      // Body is optional
    }

    const { identifier } = body; // Optional username or email
    const { rpID } = getWebAuthnConfig(req);

    let allowCredentials: any[] | undefined = undefined;
    let userId: number | undefined = undefined;

    if (identifier && typeof identifier === 'string' && identifier.trim()) {
      const user = await queryRow<any>(
        'SELECT id, username, email FROM users WHERE username = ? OR email = ? LIMIT 1',
        [identifier.trim(), identifier.trim()]
      );

      if (!user) {
        return errorResponse('No account found with this username or email.', 404);
      }

      userId = user.id;
      const passkeys = await getUserPasskeys(user.id);
      if (passkeys.length === 0) {
        return errorResponse(
          'No biometric passkey registered for this account yet. Please log in with your password and register your device in Settings.',
          400
        );
      }

      allowCredentials = passkeys.map((p) => ({
        id: p.credential_id,
        transports: p.transports ? JSON.parse(p.transports) : undefined
      }));
    }

    const options = await generateAuthenticationOptions({
      rpID,
      allowCredentials,
      userVerification: 'preferred'
    });

    // Save challenge with optional user constraint
    await saveWebAuthnChallenge(options.challenge, 'authentication', userId);

    return successResponse(options);
  } catch (err: any) {
    console.error('[WebAuthn Login Options Error]:', err);
    return errorResponse(err.message || 'Failed to generate authentication challenge.', 500);
  }
}

export async function GET(req: NextRequest) {
  return POST(req);
}
