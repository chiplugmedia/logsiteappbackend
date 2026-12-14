import { NextRequest } from 'next/server';
import { verifyAuthenticationResponse } from '@simplewebauthn/server';
import { issueUserSession } from '@/lib/auth';
import { execute } from '@/lib/db';
import { sendMail, formatPhpDatetime } from '@/lib/email';
import { errorResponse, successResponse } from '@/lib/session';
import {
  getWebAuthnConfig,
  getPasskeyWithUser,
  consumeWebAuthnChallenge,
  updatePasskeyCounter
} from '@/lib/webauthn';

export async function POST(req: NextRequest) {
  try {
    const body = await req.json();
    const { response } = body;
    const clientDataJSON = response?.response?.clientDataJSON || response?.clientDataJSON;

    if (!response || !response.id || !clientDataJSON) {
      return errorResponse('Missing biometric authentication data from client.', 400);
    }

    const { rpID, expectedOrigin } = getWebAuthnConfig(req);

    // Look up the credential and its associated user
    const result = await getPasskeyWithUser(response.id);
    if (!result) {
      return errorResponse('Biometric passkey not found or not registered on this account.', 404);
    }

    const { passkey, user } = result;

    // Check account status
    if (user.status === 'block' || user.status === 'suspended') {
      return errorResponse('Your account has been deactivated or suspended.', 403);
    }

    if (user.lock_until) {
      const lockTime = new Date(user.lock_until).getTime();
      if (lockTime > Date.now()) {
        const remainingMinutes = Math.ceil((lockTime - Date.now()) / (1000 * 60));
        return errorResponse(`Account is temporarily locked. Try again in ${remainingMinutes} minutes.`, 429);
      }
    }

    // Parse challenge from clientDataJSON
    let clientChallenge = '';
    try {
      const clientDataStr = Buffer.from(clientDataJSON, 'base64url').toString('utf8');
      const clientData = JSON.parse(clientDataStr);
      clientChallenge = clientData.challenge;
    } catch {
      return errorResponse('Malformed clientDataJSON payload.', 400);
    }

    // Single-use challenge validation
    const validChallenge = await consumeWebAuthnChallenge(clientChallenge, 'authentication');
    if (!validChallenge) {
      return errorResponse('Authentication session expired or challenge was already used. Please try again.', 400);
    }

    // Convert stored public key base64 to Uint8Array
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
      return errorResponse('Biometric verification failed. Please try again or use your password.', 401);
    }

    // Update counter and last used timestamp
    await updatePasskeyCounter(passkey.credential_id, verification.authenticationInfo.newCounter);

    // Reset any failed attempts
    await execute('UPDATE users SET failed_attempts = 0, lock_until = NULL WHERE id = ?', [user.id]);

    // Issue Unified Session (Recorded in DB with inactivity & max lifetime limits)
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

    // Dispatch login alert email (identically to PHP)
    const forwarded = req.headers.get('x-forwarded-for');
    const ip = forwarded ? forwarded.split(',')[0].trim() : req.headers.get('x-real-ip') || '127.0.0.1';
    try {
      await sendMail({
        to: user.email,
        recipientName: user.firstname || user.username,
        subject: 'Login Notification - Emmmar Motors',
        type: 'loginNotify',
        data: {
          ip,
          datetime: formatPhpDatetime(),
          device: passkey.device_name
        }
      });
    } catch (mailErr: any) {
      console.warn('[WebAuthn Login Mail Dispatch Warning]:', mailErr?.message);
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
          role: user.role,
          firstname: user.firstname,
          lastname: user.lastname
        },
        device: passkey.device_name
      },
      'Login successfully'
    );
  } catch (err: any) {
    console.error('[WebAuthn Login Verify Error]:', err);
    return errorResponse(err.message || 'Biometric verification failed.', 500);
  }
}
