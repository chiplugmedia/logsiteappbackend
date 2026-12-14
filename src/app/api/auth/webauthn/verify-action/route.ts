import { NextRequest } from 'next/server';
import { generateAuthenticationOptions, verifyAuthenticationResponse } from '@simplewebauthn/server';
import { requireAuth, errorResponse, successResponse } from '@/lib/session';
import {
  getWebAuthnConfig,
  getUserPasskeys,
  getPasskeyWithUser,
  saveWebAuthnChallenge,
  consumeWebAuthnChallenge,
  updatePasskeyCounter
} from '@/lib/webauthn';

export async function GET(req: NextRequest) {
  try {
    const authResult = await requireAuth();
    if ('status' in authResult) return authResult;

    const { session } = authResult;
    const { rpID } = getWebAuthnConfig(req);

    const passkeys = await getUserPasskeys(session.userId);
    if (passkeys.length === 0) {
      return errorResponse('No biometric passkeys registered on your account.', 400);
    }

    const allowCredentials = passkeys.map((p) => ({
      id: p.credential_id,
      transports: p.transports ? JSON.parse(p.transports) : undefined
    }));

    const options = await generateAuthenticationOptions({
      rpID,
      allowCredentials,
      userVerification: 'required'
    });

    await saveWebAuthnChallenge(options.challenge, 'authentication', session.userId);

    return successResponse(options);
  } catch (err: any) {
    console.error('[WebAuthn Verify Action Options Error]:', err);
    return errorResponse(err.message || 'Failed to initialize biometric challenge.', 500);
  }
}

export async function POST(req: NextRequest) {
  try {
    const authResult = await requireAuth();
    if ('status' in authResult) return authResult;

    const { session } = authResult;
    const body = await req.json();
    const { response } = body;
    const clientDataJSON = response?.response?.clientDataJSON || response?.clientDataJSON;

    if (!response || !response.id || !clientDataJSON) {
      return errorResponse('Missing verification response data.', 400);
    }

    const { rpID, expectedOrigin } = getWebAuthnConfig(req);

    const result = await getPasskeyWithUser(response.id);
    if (!result || result.user.id !== session.userId) {
      return errorResponse('Biometric passkey does not match your active session.', 403);
    }

    const { passkey } = result;

    let clientChallenge = '';
    try {
      const clientDataStr = Buffer.from(clientDataJSON, 'base64url').toString('utf8');
      const clientData = JSON.parse(clientDataStr);
      clientChallenge = clientData.challenge;
    } catch {
      return errorResponse('Malformed clientDataJSON payload.', 400);
    }

    const validChallenge = await consumeWebAuthnChallenge(clientChallenge, 'authentication', session.userId);
    if (!validChallenge) {
      return errorResponse('Verification challenge expired or already consumed.', 400);
    }

    const publicKeyBuffer = Uint8Array.from(Buffer.from(passkey.public_key, 'base64'));

    const verification = await verifyAuthenticationResponse({
      response,
      expectedChallenge: clientChallenge,
      expectedOrigin,
      expectedRPID: rpID,
      credential: {
        id: passkey.credential_id,
        publicKey: publicKeyBuffer,
        counter: Number(passkey.counter),
        transports: passkey.transports ? JSON.parse(passkey.transports) : undefined
      },
      requireUserVerification: false
    });

    if (!verification.verified) {
      return errorResponse('Biometric verification failed.', 401);
    }

    await updatePasskeyCounter(passkey.credential_id, verification.authenticationInfo.newCounter);

    return successResponse(
      { verified: true },
      'Identity verified successfully via biometrics.'
    );
  } catch (err: any) {
    console.error('[WebAuthn Verify Action Verify Error]:', err);
    return errorResponse(err.message || 'Verification failed.', 500);
  }
}
