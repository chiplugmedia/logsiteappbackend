import { NextRequest } from 'next/server';
import { query, queryRow, execute } from './db';

export interface PasskeyRecord {
  id: number;
  user_id: number;
  credential_id: string;
  public_key: string; // Base64 encoded
  counter: number;
  device_name: string;
  transports: string | null;
  aaguid: string | null;
  created_at: string;
  last_used_at: string | null;
}

/**
 * Resolves RP Name, RP ID, and expected origin dynamically from request headers or environment.
 */
export function getWebAuthnConfig(req: NextRequest) {
  const rpName = process.env.WEBAUTHN_RP_NAME || 'Emmmar Motors';
  
  // 1. Determine origin
  const originHeader = req.headers.get('origin');
  const refererHeader = req.headers.get('referer');
  const hostHeader = req.headers.get('x-forwarded-host') || req.headers.get('host') || 'localhost:3000';
  
  let expectedOrigin = originHeader;
  if (!expectedOrigin && refererHeader) {
    try {
      const u = new URL(refererHeader);
      expectedOrigin = u.origin;
    } catch {
      // Ignore URL parse error
    }
  }

  if (!expectedOrigin) {
    expectedOrigin = process.env.NEXT_PUBLIC_APP_URL || (hostHeader.startsWith('localhost') ? `http://${hostHeader}` : `https://${hostHeader}`);
  }

  // Normalize origin (remove trailing slash)
  expectedOrigin = expectedOrigin.replace(/\/+$/, '');

  // 2. Determine rpID
  let rpID = process.env.WEBAUTHN_RP_ID;
  if (!rpID) {
    try {
      const parsedUrl = new URL(expectedOrigin);
      rpID = parsedUrl.hostname; // e.g., "localhost" or "emmmarmotors.com"
    } catch {
      rpID = 'localhost';
    }
  }

  return {
    rpName,
    rpID,
    expectedOrigin
  };
}

/**
 * Stores a cryptographically secure single-use challenge with a 5-minute expiry.
 */
export async function saveWebAuthnChallenge(
  challenge: string,
  type: 'registration' | 'authentication',
  userId?: number
) {
  // Purge any expired challenges first
  await execute('DELETE FROM webauthn_challenges WHERE expires_at < NOW()').catch(() => {});

  const expiresAt = new Date(Date.now() + 5 * 60 * 1000).toISOString().slice(0, 19).replace('T', ' ');
  await execute(
    'INSERT INTO webauthn_challenges (challenge, user_id, type, expires_at) VALUES (?, ?, ?, ?)',
    [challenge, userId || null, type, expiresAt]
  );
}

/**
 * Atomically verifies and consumes (deletes) a challenge so it cannot be replayed.
 */
export async function consumeWebAuthnChallenge(
  challenge: string,
  type: 'registration' | 'authentication',
  userId?: number
): Promise<boolean> {
  let sql = 'SELECT * FROM webauthn_challenges WHERE challenge = ? AND type = ? AND expires_at >= NOW()';
  const params: any[] = [challenge, type];

  if (userId) {
    sql += ' AND user_id = ?';
    params.push(userId);
  }

  sql += ' LIMIT 1';

  const record = await queryRow<any>(sql, params);
  if (!record) return false;

  // Single-use: delete immediately to prevent replay attacks
  await execute('DELETE FROM webauthn_challenges WHERE id = ?', [record.id]);
  return true;
}

/**
 * Retrieves all registered passkeys for a given user.
 */
export async function getUserPasskeys(userId: number): Promise<PasskeyRecord[]> {
  return await query<PasskeyRecord>(
    'SELECT * FROM user_passkeys WHERE user_id = ? ORDER BY id DESC',
    [userId]
  );
}

/**
 * Retrieves a single passkey along with associated user profile.
 */
export async function getPasskeyWithUser(credentialId: string): Promise<{ passkey: PasskeyRecord; user: any } | null> {
  const row = await queryRow<any>(
    `SELECT p.*, u.id as u_id, u.username, u.email, u.role, u.firstname, u.lastname, u.status, u.lock_until
     FROM user_passkeys p
     JOIN users u ON p.user_id = u.id
     WHERE p.credential_id = ?
     LIMIT 1`,
    [credentialId]
  );

  if (!row) return null;

  const passkey: PasskeyRecord = {
    id: row.id,
    user_id: row.user_id,
    credential_id: row.credential_id,
    public_key: row.public_key,
    counter: Number(row.counter || 0),
    device_name: row.device_name,
    transports: row.transports,
    aaguid: row.aaguid,
    created_at: row.created_at,
    last_used_at: row.last_used_at
  };

  const user = {
    id: row.u_id,
    username: row.username,
    email: row.email,
    role: row.role || 'user',
    firstname: row.firstname,
    lastname: row.lastname,
    status: row.status,
    lock_until: row.lock_until
  };

  return { passkey, user };
}

/**
 * Saves a verified passkey into the database.
 */
export async function savePasskey(data: {
  userId: number;
  credentialId: string;
  publicKey: Uint8Array;
  counter: number;
  deviceName?: string;
  transports?: string[];
  aaguid?: string;
}) {
  const publicKeyBase64 = Buffer.from(data.publicKey).toString('base64');
  const transportsStr = data.transports && data.transports.length > 0 ? JSON.stringify(data.transports) : null;
  const deviceName = data.deviceName || 'Biometric Passkey Device';

  await execute(
    `INSERT INTO user_passkeys (user_id, credential_id, public_key, counter, device_name, transports, aaguid, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, NOW())`,
    [
      data.userId,
      data.credentialId,
      publicKeyBase64,
      data.counter || 0,
      deviceName,
      transportsStr,
      data.aaguid || null
    ]
  );
}

/**
 * Updates the signature counter and last-used timestamp upon successful authentication.
 */
export async function updatePasskeyCounter(credentialId: string, newCounter: number) {
  await execute(
    'UPDATE user_passkeys SET counter = ?, last_used_at = NOW() WHERE credential_id = ?',
    [newCounter, credentialId]
  );
}

/**
 * Removes a registered device belonging to a user.
 */
export async function removeUserPasskey(passkeyId: number, userId: number): Promise<boolean> {
  const result = await execute(
    'DELETE FROM user_passkeys WHERE id = ? AND user_id = ?',
    [passkeyId, userId]
  );
  return (result as any)?.affectedRows > 0;
}
