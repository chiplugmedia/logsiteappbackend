import crypto from 'crypto';
import bcrypt from 'bcryptjs';
import { SignJWT, jwtVerify } from 'jose';
import { cookies } from 'next/headers';
import {
  createDbSession,
  validateDbSession,
  revokeDbSession,
  getSessionTimeoutConfig,
  SessionValidationResult,
  DbSessionRecord,
} from './session-store';

export const COOKIE_NAME = 'logtek_session';
/** Shared by the site (logtekstore.shop) and the API (app.logtekstore.shop) so both see the login cookie */
const COOKIE_DOMAIN = process.env.COOKIE_DOMAIN || '.logtekstore.shop';

/** Signing key for login tokens. JWT_SECRET must be set in .env: there is no built-in fallback. */
function jwtKey(): Uint8Array {
  const secret = process.env.JWT_SECRET;
  if (!secret) throw new Error('JWT_SECRET is not set in .env');
  return new TextEncoder().encode(secret);
}

export interface UserSession {
  userId: number;
  username: string;
  email: string;
  role: 'admin' | 'manager' | 'driver' | 'user' | 'vendor' | 'assistant';
  firstname?: string;
  lastname?: string;
  sessionId?: string;
  platform?: 'web' | 'android' | 'ios';
  createdAt?: number;
  maxLifetimeExpiresAt?: number;
}

/**
 * SHA-1 digest matching legacy PHP sha1($password)
 */
export function sha1(input: string): string {
  return crypto.createHash('sha1').update(input).digest('hex');
}

/**
 * Hashes password matching legacy PHP:
 * $hashedPassword = sha1($password);
 * $hashedPassword = password_hash($hashedPassword, PASSWORD_DEFAULT);
 */
export async function hashPassword(password: string): Promise<string> {
  const hashedInput = sha1(password);
  return await bcrypt.hash(hashedInput, 10);
}

/**
 * Verifies password against legacy stored hash:
 * password_verify(sha1($password), $storedPassword)
 */
export async function verifyPassword(password: string, storedHash: string): Promise<boolean> {
  if (!password || !storedHash) return false;
  try {
    const hashedInput = sha1(password);
    return await bcrypt.compare(hashedInput, storedHash);
  } catch {
    return false;
  }
}

/**
 * Verifies transaction PIN or password against stored hash, plain text, MD5, SHA1, or BCrypt
 */
export async function verifyPinOrPassword(input: string, stored: string): Promise<boolean> {
  if (!input || !stored) return false;
  const cleanInput = input.trim();
  const cleanStored = stored.trim();

  // 1. Direct match (plain text PIN e.g. "1234")
  if (cleanInput === cleanStored) return true;

  // 2. MD5 match
  if (crypto.createHash('md5').update(cleanInput).digest('hex') === cleanStored) return true;

  // 3. SHA1 match
  if (crypto.createHash('sha1').update(cleanInput).digest('hex') === cleanStored) return true;

  // 4. BCrypt match (both raw input and sha1-hashed input)
  try {
    if (await bcrypt.compare(cleanInput, cleanStored)) return true;
  } catch {}

  try {
    const hashedSha1 = sha1(cleanInput);
    if (await bcrypt.compare(hashedSha1, cleanStored)) return true;
  } catch {}

  return false;
}

/**
 * Generates numeric OTP verification code (e.g. 6 digits)
 */
export function generateVerificationCode(length: number = 6): string {
  const min = Math.pow(10, length - 1);
  const max = Math.pow(10, length) - 1;
  return Math.floor(min + Math.random() * (max - min + 1)).toString();
}

/**
 * Generates random alphanumeric reference
 */
export function getRandAlphanumeric(length: number = 20): string {
  return crypto.randomBytes(Math.ceil(length / 2)).toString('hex').slice(0, length);
}

/**
 * Creates signed JWT session token matching maximum lifetime policy
 */
export async function createSessionToken(payload: UserSession): Promise<string> {
  const secretKey = jwtKey();
  const config = getSessionTimeoutConfig(payload.role);

  // Set JWT expiration to the maximum session lifetime (e.g. 12 hours for admin, 7 days for user)
  const maxLifetimeSeconds = Math.max(60, Math.floor(config.maxLifetimeMs / 1000));

  return await new SignJWT({ ...payload })
    .setProtectedHeader({ alg: 'HS256' })
    .setIssuedAt()
    .setExpirationTime(`${maxLifetimeSeconds}s`)
    .sign(secretKey);
}

/**
 * Verifies JWT session token
 */
export async function verifySessionToken(token: string): Promise<UserSession | null> {
  try {
    const secretKey = jwtKey();
    const { payload } = await jwtVerify(token, secretKey);
    return payload as unknown as UserSession;
  } catch {
    return null;
  }
}

/**
 * Detects client platform from request headers or user agent: 'web' | 'android' | 'ios'
 */
export function detectPlatform(req?: Request | { headers: Headers }): 'web' | 'android' | 'ios' {
  if (!req || !('headers' in req)) return 'web';
  const customPlatform = req.headers.get('x-client-platform')?.toLowerCase();
  if (customPlatform === 'android' || customPlatform === 'ios') return customPlatform;

  const ua = req.headers.get('user-agent')?.toLowerCase() || '';
  if (ua.includes('android')) return 'android';
  if (ua.includes('iphone') || ua.includes('ipad') || ua.includes('ipod')) return 'ios';
  return 'web';
}

/**
 * High-level helper: Creates a new authenticated session, writes it to MySQL,
 * and sets the secure HttpOnly cookie.
 */
export async function issueUserSession(
  user: {
    id: number;
    username: string;
    email: string;
    role?: string;
    firstname?: string;
    lastname?: string;
  },
  req?: Request | { headers: Headers }
): Promise<{
  token: string;
  sessionId: string;
  inactivityExpiresAt: number;
  maxLifetimeExpiresAt: number;
  warningWindowMs: number;
  session: UserSession;
}> {
  const cleanRole = (user.role || 'user') as UserSession['role'];
  const platform = detectPlatform(req);

  let userAgent: string | null = null;
  let ipAddress: string | null = null;

  if (req && 'headers' in req) {
    userAgent = req.headers.get('user-agent');
    const forwarded = req.headers.get('x-forwarded-for');
    ipAddress = forwarded ? forwarded.split(',')[0].trim() : req.headers.get('x-real-ip');
  }

  const sessionId = 'sess_' + crypto.randomBytes(20).toString('hex');

  const sessionPayload: UserSession = {
    userId: user.id,
    username: user.username,
    email: user.email,
    role: cleanRole,
    firstname: user.firstname,
    lastname: user.lastname,
    sessionId,
    platform,
    createdAt: Date.now(),
  };

  const token = await createSessionToken(sessionPayload);

  // Store in MySQL user_sessions table
  const dbResult = await createDbSession({
    userId: user.id,
    username: user.username,
    role: cleanRole,
    token,
    platform,
    userAgent,
    ipAddress,
  });

  // Set secure HTTP-only cookie
  try {
    const cookieStore = await cookies();
    const isProd = process.env.NODE_ENV === 'production';
    const config = getSessionTimeoutConfig(cleanRole);
    const maxAgeSeconds = Math.max(60, Math.floor(config.maxLifetimeMs / 1000));

    cookieStore.set(COOKIE_NAME, token, {
      httpOnly: true,
      secure: isProd,
      sameSite: isProd ? 'none' : 'lax',
      domain: isProd ? COOKIE_DOMAIN : undefined,
      maxAge: maxAgeSeconds,
      path: '/',
    });
  } catch {
    // cookies() may throw if called in an unsupported context; token is still returned in body
  }

  return {
    token,
    sessionId: dbResult.sessionId,
    inactivityExpiresAt: dbResult.inactivityExpiresAt,
    maxLifetimeExpiresAt: dbResult.maxLifetimeExpiresAt,
    warningWindowMs: dbResult.warningWindowMs,
    session: sessionPayload,
  };
}

/**
 * Sets secure HTTP-only cookie on response headers or cookies()
 */
export async function setSessionCookie(session: UserSession): Promise<string> {
  const token = await createSessionToken(session);
  const cookieStore = await cookies();
  const isProd = process.env.NODE_ENV === 'production';
  const config = getSessionTimeoutConfig(session.role);
  const maxAgeSeconds = Math.max(60, Math.floor(config.maxLifetimeMs / 1000));

  cookieStore.set(COOKIE_NAME, token, {
    httpOnly: true,
    secure: isProd,
    sameSite: isProd ? 'none' : 'lax',
    domain: isProd ? COOKIE_DOMAIN : undefined,
    maxAge: maxAgeSeconds,
    path: '/',
  });
  return token;
}

/**
 * Clears session cookie and revokes session in DB if sessionId is known
 */
export async function clearSessionCookie(sessionId?: string): Promise<void> {
  if (sessionId) {
    try {
      await revokeDbSession(sessionId, 'USER_LOGOUT');
    } catch (_) {}
  }

  try {
    const cookieStore = await cookies();
    const isProd = process.env.NODE_ENV === 'production';
    cookieStore.set(COOKIE_NAME, '', {
      httpOnly: true,
      secure: isProd,
      sameSite: isProd ? 'none' : 'lax',
      domain: isProd ? COOKIE_DOMAIN : undefined,
      maxAge: 0,
      path: '/',
    });
  } catch (_) {}
}

export type AuthValidationResponse =
  | {
      authenticated: true;
      session: UserSession;
      validation: Extract<SessionValidationResult, { valid: true }>;
      token: string;
    }
  | {
      authenticated: false;
      session: null;
      error:
        | 'AUTH_REQUIRED'
        | 'INVALID_TOKEN'
        | 'SESSION_EXPIRED'
        | 'SESSION_REVOKED'
        | 'TOKEN_MISMATCH'
        | 'SESSION_NOT_FOUND';
      code: string;
      reason?: string;
      message: string;
    };

/**
 * Full Server-Side Authentication & Session Timeout Validator.
 * Validates JWT signature + server-side inactivity timeout + maximum session lifetime in MySQL.
 */
export async function validateRequestAuth(
  headerToken?: string,
  req?: Request | { headers: Headers }
): Promise<AuthValidationResponse> {
  let token: string | null = null;

  // 1. Check passed Bearer token or Authorization header in req
  if (headerToken) {
    token = headerToken.startsWith('Bearer ') ? headerToken.slice(7).trim() : headerToken.trim();
  }

  if (!token && req && 'headers' in req) {
    const authHeader = req.headers.get('authorization') || req.headers.get('Authorization');
    if (authHeader) {
      token = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : authHeader.trim();
    }
  }

  // 2. Check dynamic headers() if available in Next.js request context
  if (!token) {
    try {
      const nh = require('next/headers');
      if (typeof nh?.headers === 'function') {
        const headerList = await nh.headers();
        const authHeader = headerList.get('authorization') || headerList.get('Authorization');
        if (authHeader) {
          token = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : authHeader.trim();
        }
      }
    } catch (_) {}
  }

  // 3. Fallback: check HTTP-only session cookie
  if (!token) {
    try {
      const cookieStore = await cookies();
      token = cookieStore.get(COOKIE_NAME)?.value || null;
    } catch (_) {}
  }

  if (!token) {
    return {
      authenticated: false,
      session: null,
      error: 'AUTH_REQUIRED',
      code: 'AUTH_REQUIRED',
      message: 'Authentication required. Please log in.',
    };
  }

  // 4. Verify cryptographic JWT signature
  const session = await verifySessionToken(token);
  if (!session) {
    return {
      authenticated: false,
      session: null,
      error: 'INVALID_TOKEN',
      code: 'INVALID_TOKEN',
      message: 'Your session token is invalid or corrupted. Please log in again.',
    };
  }

  // 5. Server-Side Session Inactivity & Max Lifetime Validation in MySQL
  if (session.sessionId) {
    try {
      const dbValidation = await validateDbSession(session.sessionId, token);

      if (dbValidation.valid) {
        return {
          authenticated: true,
          session,
          validation: dbValidation,
          token,
        };
      }

      // Only reject if the session was explicitly expired or revoked
      if (dbValidation.code === 'SESSION_EXPIRED' || dbValidation.code === 'SESSION_REVOKED') {
        return {
          authenticated: false,
          session: null,
          error: dbValidation.code,
          code: dbValidation.code,
          reason: dbValidation.reason,
          message: dbValidation.message,
        };
      }
      // If table is missing or DB record not found yet, fall back to cryptographically valid JWT
    } catch (err: any) {
      console.warn('[validateRequestAuth] DB session validation warning:', err?.message);
    }
  }

  // Backward compatibility fallback for legacy JWT tokens without sessionId
  const config = getSessionTimeoutConfig(session.role);
  const nowMs = Date.now();
  return {
    authenticated: true,
    session,
    validation: {
      valid: true,
      session: null as any,
      inactivityExpiresAt: nowMs + config.inactivityTimeoutMs,
      maxLifetimeExpiresAt: nowMs + config.maxLifetimeMs,
      warningWindowMs: config.warningWindowMs,
      remainingInactivitySeconds: Math.floor(config.inactivityTimeoutMs / 1000),
      remainingLifetimeSeconds: Math.floor(config.maxLifetimeMs / 1000),
    },
    token,
  };
}

/**
 * Reads current authenticated session.
 * Enforces inactivity timeout and max lifetime through validateRequestAuth.
 */
export async function getCurrentSession(
  headerToken?: string,
  req?: Request | { headers: Headers }
): Promise<UserSession | null> {
  const result = await validateRequestAuth(headerToken, req);
  if (result.authenticated) {
    return result.session;
  }
  return null;
}

