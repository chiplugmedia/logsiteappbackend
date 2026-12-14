import { NextRequest } from 'next/server';
import { verifyRegistrationResponse } from '@simplewebauthn/server';
import { queryRow } from '@/lib/db';
import { verifyPassword } from '@/lib/auth';
import { requireAuth, errorResponse, successResponse } from '@/lib/session';
import {
  getWebAuthnConfig,
  consumeWebAuthnChallenge,
  savePasskey
} from '@/lib/webauthn';

export async function POST(req: NextRequest) {
  try {
    const authResult = await requireAuth();
    if ('status' in authResult) return authResult;

    const { session } = authResult;
    const body = await req.json();
    const { response, deviceName, password } = body;

    // Check if this is a native mobile app biometric registration
    const isNative = body.isNative || response?.id?.startsWith('native_');

    if (isNative) {
      if (password) {
        const user = await queryRow<any>(
          `SELECT password FROM users WHERE id = ? LIMIT 1`,
          [session.userId]
        );
        if (user?.password) {
          const isPasswordValid = await verifyPassword(String(password), user.password);
          if (!isPasswordValid) {
            return errorResponse('Invalid account password.', 401);
          }
        }
      }

      const credId = response?.id || `native_${Date.now()}`;
      const finalDeviceName = deviceName || 'Mobile App (Fingerprint / Face)';
      await savePasskey({
        userId: session.userId,
        credentialId: credId,
        publicKey: Buffer.from(credId),
        counter: 0,
        deviceName: finalDeviceName,
        transports: ['internal'],
      });

      return successResponse(
        {
          credentialId: credId,
          deviceName: finalDeviceName
        },
        'Biometric mobile device enrolled successfully! You can now log in with fingerprint or Face ID.'
      );
    }

    const clientDataJSON = response?.response?.clientDataJSON || response?.clientDataJSON;

    if (!response || !clientDataJSON) {
      return errorResponse('Invalid registration response received from client.', 400);
    }

    // Verify Password if provided
    if (password) {
      const user = await queryRow<any>(
        `SELECT password FROM users WHERE id = ? LIMIT 1`,
        [session.userId]
      );
      if (user?.password) {
        const isPasswordValid = await verifyPassword(String(password), user.password);
        if (!isPasswordValid) {
          return errorResponse('Invalid account password.', 401);
        }
      }
    }

    const { rpID, expectedOrigin } = getWebAuthnConfig(req);

    // Parse challenge from clientDataJSON to look up and consume
    let clientChallenge = '';
    try {
      const clientDataStr = Buffer.from(clientDataJSON, 'base64url').toString('utf8');
      const clientData = JSON.parse(clientDataStr);
      clientChallenge = clientData.challenge;
    } catch {
      return errorResponse('Malformed clientDataJSON payload.', 400);
    }

    // Single-use challenge validation
    const validChallenge = await consumeWebAuthnChallenge(clientChallenge, 'registration', session.userId);
    if (!validChallenge) {
      return errorResponse('Registration challenge has expired or was already used. Please try again.', 400);
    }

    // Verify registration response with server library
    const verification = await verifyRegistrationResponse({
      response,
      expectedChallenge: clientChallenge,
      expectedOrigin,
      expectedRPID: rpID,
      requireUserVerification: false
    });

    if (!verification.verified || !verification.registrationInfo) {
      return errorResponse('Biometric registration could not be verified by the device.', 400);
    }

    const { credential, aaguid } = verification.registrationInfo;

    // Determine friendly device name if not provided
    const userAgent = req.headers.get('user-agent') || '';
    let autoDeviceName = deviceName;
    if (!autoDeviceName) {
      if (/iPhone|iPad|iPod/i.test(userAgent)) autoDeviceName = 'Apple iOS Device (Touch/Face ID)';
      else if (/Macintosh/i.test(userAgent)) autoDeviceName = 'MacBook (Touch ID)';
      else if (/Android/i.test(userAgent)) autoDeviceName = 'Android Device (Biometrics)';
      else if (/Windows/i.test(userAgent)) autoDeviceName = 'Windows PC (Windows Hello)';
      else autoDeviceName = 'Passkey Device';
    }

    // Save to database
    await savePasskey({
      userId: session.userId,
      credentialId: credential.id,
      publicKey: credential.publicKey,
      counter: credential.counter,
      deviceName: autoDeviceName,
      transports: (credential as any).transports || response.response?.transports || [],
      aaguid
    });

    return successResponse(
      {
        credentialId: credential.id,
        deviceName: autoDeviceName
      },
      'Biometric passkey registered successfully! You can now log in with fingerprint or Face ID.'
    );
  } catch (err: any) {
    console.error('[WebAuthn Register Verify Error]:', err);
    return errorResponse(err.message || 'Verification failed. Please ensure biometric prompt is accepted.', 500);
  }
}
