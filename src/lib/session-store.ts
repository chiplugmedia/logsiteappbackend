import crypto from 'crypto';
import { execute, queryRow, query } from './db';

export interface SessionTimeoutConfig {
  inactivityTimeoutMs: number;
  maxLifetimeMs: number;
  warningWindowMs: number;
}

/**
 * Returns role-specific session timeout configuration.
 * Configurable via environment variables for testing/staging/production.
 */
export function getSessionTimeoutConfig(role?: string | null): SessionTimeoutConfig {
  const isAdmin = role?.toLowerCase() === 'admin';

  // Configurable values in milliseconds (with environment override options)
  const userInactivity = Number(process.env.SESSION_USER_INACTIVITY_MS) || 30 * 60 * 1000; // 30 minutes
  const adminInactivity = Number(process.env.SESSION_ADMIN_INACTIVITY_MS) || 15 * 60 * 1000; // 15 minutes

  const userMaxLifetime = Number(process.env.SESSION_USER_MAX_LIFETIME_MS) || 7 * 24 * 60 * 60 * 1000; // 7 days
  const adminMaxLifetime = Number(process.env.SESSION_ADMIN_MAX_LIFETIME_MS) || 12 * 60 * 60 * 1000; // 12 hours

  const warningWindow = Number(process.env.SESSION_WARNING_WINDOW_MS) || 2 * 60 * 1000; // 2 minutes

  return {
    inactivityTimeoutMs: isAdmin ? adminInactivity : userInactivity,
    maxLifetimeMs: isAdmin ? adminMaxLifetime : userMaxLifetime,
    warningWindowMs: warningWindow,
  };
}

export interface DbSessionRecord {
  id: string;
  user_id: number;
  username: string;
  role: string;
  token_hash: string;
  platform: 'web' | 'android' | 'ios';
  user_agent: string | null;
  ip_address: string | null;
  last_active_at: string | Date;
  created_at: string | Date;
  expires_at: string | Date;
  max_lifetime_at: string | Date;
  is_revoked: number;
  revoked_reason: string | null;
}

export type SessionValidationResult =
  | {
      valid: true;
      session: DbSessionRecord;
      inactivityExpiresAt: number;
      maxLifetimeExpiresAt: number;
      warningWindowMs: number;
      remainingInactivitySeconds: number;
      remainingLifetimeSeconds: number;
    }
  | {
      valid: false;
      code: 'SESSION_EXPIRED' | 'SESSION_REVOKED' | 'SESSION_NOT_FOUND' | 'TOKEN_MISMATCH';
      reason: 'INACTIVITY_TIMEOUT' | 'MAX_LIFETIME_EXCEEDED' | 'REVOKED' | 'INVALID';
      message: string;
    };

// Idempotent table check cache
let tableEnsured = false;

/**
 * Ensures user_sessions table exists in the database.
 * Non-destructive and idempotent.
 */
export async function ensureSessionTable(): Promise<void> {
  if (tableEnsured) return;

  const sql = `
    CREATE TABLE IF NOT EXISTS \`user_sessions\` (
      \`id\` VARCHAR(64) PRIMARY KEY,
      \`user_id\` INT NOT NULL,
      \`username\` VARCHAR(100) NOT NULL,
      \`role\` VARCHAR(32) NOT NULL,
      \`token_hash\` VARCHAR(64) NOT NULL,
      \`platform\` VARCHAR(32) NOT NULL DEFAULT 'web',
      \`user_agent\` VARCHAR(255) NULL,
      \`ip_address\` VARCHAR(64) NULL,
      \`last_active_at\` DATETIME NOT NULL,
      \`created_at\` DATETIME NOT NULL,
      \`expires_at\` DATETIME NOT NULL,
      \`max_lifetime_at\` DATETIME NOT NULL,
      \`is_revoked\` TINYINT(1) NOT NULL DEFAULT 0,
      \`revoked_reason\` VARCHAR(100) NULL,
      INDEX \`idx_sessions_user\` (\`user_id\`),
      INDEX \`idx_sessions_token_hash\` (\`token_hash\`),
      INDEX \`idx_sessions_expires\` (\`expires_at\`),
      INDEX \`idx_sessions_revoked\` (\`is_revoked\`)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
  `;

  try {
    await execute(sql);
    tableEnsured = true;
  } catch (err: any) {
    console.error('[SessionStore] Error ensuring user_sessions table:', err.message);
  }
}

/**
 * Formats Javascript Date or epoch timestamp to MySQL DATETIME string (UTC).
 */
export function toMySqlDateTime(date: Date | number): string {
  const d = typeof date === 'number' ? new Date(date) : date;
  return d.toISOString().slice(0, 19).replace('T', ' ');
}

/**
 * Converts MySQL DATETIME string or Date object to Unix epoch in milliseconds.
 */
export function fromMySqlDateTime(val: string | Date | number): number {
  if (!val) return 0;
  if (typeof val === 'number') return val;
  if (val instanceof Date) return val.getTime();
  // Handle 'YYYY-MM-DD HH:MM:SS'
  const isoStr = String(val).includes('T') ? String(val) : String(val).replace(' ', 'T') + 'Z';
  const t = new Date(isoStr).getTime();
  return isNaN(t) ? new Date(val).getTime() : t;
}

/**
 * Computes SHA-256 hash of a session token for secure DB indexing.
 */
export function hashToken(token: string): string {
  return crypto.createHash('sha256').update(token).digest('hex');
}

/**
 * Creates and stores a new authenticated session record in MySQL.
 */
export async function createDbSession(params: {
  userId: number;
  username: string;
  role: string;
  token: string;
  platform?: 'web' | 'android' | 'ios' | string;
  userAgent?: string | null;
  ipAddress?: string | null;
}): Promise<{
  sessionId: string;
  inactivityExpiresAt: number;
  maxLifetimeExpiresAt: number;
  warningWindowMs: number;
}> {
  await ensureSessionTable();

  const sessionId = 'sess_' + crypto.randomBytes(20).toString('hex');
  const tokenHash = hashToken(params.token);

  const cleanRole = params.role || 'user';
  const config = getSessionTimeoutConfig(cleanRole);

  const nowMs = Date.now();
  const inactivityExpiresAt = nowMs + config.inactivityTimeoutMs;
  const maxLifetimeExpiresAt = nowMs + config.maxLifetimeMs;

  const validPlatform =
    params.platform === 'android' || params.platform === 'ios' ? params.platform : 'web';

  const sql = `
    INSERT INTO \`user_sessions\` (
      \`id\`, \`user_id\`, \`username\`, \`role\`, \`token_hash\`,
      \`platform\`, \`user_agent\`, \`ip_address\`,
      \`last_active_at\`, \`created_at\`, \`expires_at\`, \`max_lifetime_at\`,
      \`is_revoked\`
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0)
  `;

  await execute(sql, [
    sessionId,
    params.userId,
    params.username,
    cleanRole,
    tokenHash,
    validPlatform,
    (params.userAgent || '').slice(0, 255),
    (params.ipAddress || '').slice(0, 64),
    toMySqlDateTime(nowMs),
    toMySqlDateTime(nowMs),
    toMySqlDateTime(inactivityExpiresAt),
    toMySqlDateTime(maxLifetimeExpiresAt),
  ]);

  return {
    sessionId,
    inactivityExpiresAt,
    maxLifetimeExpiresAt,
    warningWindowMs: config.warningWindowMs,
  };
}

/**
 * Validates a session against server-side inactivity timeout and maximum lifetime policies.
 * Automatically throttles updates to last_active_at and extends expires_at if still active.
 */
export async function validateDbSession(
  sessionId: string,
  token?: string
): Promise<SessionValidationResult> {
  await ensureSessionTable();

  if (!sessionId) {
    return {
      valid: false,
      code: 'SESSION_NOT_FOUND',
      reason: 'INVALID',
      message: 'Session identifier missing.',
    };
  }

  const session = await queryRow<DbSessionRecord>(
    `SELECT * FROM \`user_sessions\` WHERE \`id\` = ? LIMIT 1`,
    [sessionId]
  );

  if (!session) {
    return {
      valid: false,
      code: 'SESSION_NOT_FOUND',
      reason: 'INVALID',
      message: 'Session not found. Please log in again.',
    };
  }

  // Verify token hash if token is provided
  if (token) {
    const expectedHash = hashToken(token);
    if (session.token_hash !== expectedHash) {
      return {
        valid: false,
        code: 'TOKEN_MISMATCH',
        reason: 'INVALID',
        message: 'Invalid session token signature.',
      };
    }
  }

  // 1. Check if session was explicitly revoked / logged out
  if (session.is_revoked) {
    return {
      valid: false,
      code: 'SESSION_REVOKED',
      reason: 'REVOKED',
      message: session.revoked_reason || 'This session has been signed out. Please log in again.',
    };
  }

  const nowMs = Date.now();
  const maxLifetimeMs = fromMySqlDateTime(session.max_lifetime_at);
  const expiresAtMs = fromMySqlDateTime(session.expires_at);
  const lastActiveMs = fromMySqlDateTime(session.last_active_at);

  const config = getSessionTimeoutConfig(session.role);

  // 2. Check maximum session lifetime (e.g. 7 days user, 12 hours admin)
  if (nowMs >= maxLifetimeMs) {
    // Automatically mark revoked in DB
    await execute(
      `UPDATE \`user_sessions\` SET \`is_revoked\` = 1, \`revoked_reason\` = 'MAX_LIFETIME_EXCEEDED' WHERE \`id\` = ?`,
      [sessionId]
    );

    return {
      valid: false,
      code: 'SESSION_EXPIRED',
      reason: 'MAX_LIFETIME_EXCEEDED',
      message: 'Maximum session duration reached. Please log in again to continue.',
    };
  }

  // 3. Check inactivity timeout (e.g. 30 mins user, 15 mins admin)
  if (nowMs >= expiresAtMs) {
    await execute(
      `UPDATE \`user_sessions\` SET \`is_revoked\` = 1, \`revoked_reason\` = 'INACTIVITY_TIMEOUT' WHERE \`id\` = ?`,
      [sessionId]
    );

    return {
      valid: false,
      code: 'SESSION_EXPIRED',
      reason: 'INACTIVITY_TIMEOUT',
      message: 'Your session has expired due to inactivity. Please log in again.',
    };
  }

  // 4. Session is valid!
  // Throttle database writes: only bump activity if last_active_at was more than 20 seconds ago
  const activityGap = nowMs - lastActiveMs;
  let nextExpiresAtMs = expiresAtMs;

  if (activityGap > 20 * 1000) {
    // Extend inactivity expiration, capped strictly by max_lifetime_at
    nextExpiresAtMs = Math.min(nowMs + config.inactivityTimeoutMs, maxLifetimeMs);

    await execute(
      `UPDATE \`user_sessions\` SET \`last_active_at\` = ?, \`expires_at\` = ? WHERE \`id\` = ?`,
      [toMySqlDateTime(nowMs), toMySqlDateTime(nextExpiresAtMs), sessionId]
    );
  }

  const remainingInactivitySeconds = Math.max(0, Math.floor((nextExpiresAtMs - nowMs) / 1000));
  const remainingLifetimeSeconds = Math.max(0, Math.floor((maxLifetimeMs - nowMs) / 1000));

  return {
    valid: true,
    session,
    inactivityExpiresAt: nextExpiresAtMs,
    maxLifetimeExpiresAt: maxLifetimeMs,
    warningWindowMs: config.warningWindowMs,
    remainingInactivitySeconds,
    remainingLifetimeSeconds,
  };
}

/**
 * Explicitly refreshes an active session's inactivity timeout (e.g. from "Stay Logged In" button).
 * Validates that current session is active and has not exceeded maximum lifetime.
 */
export async function refreshDbSession(
  sessionId: string,
  token?: string
): Promise<
  | {
      success: true;
      inactivityExpiresAt: number;
      maxLifetimeExpiresAt: number;
      warningWindowMs: number;
      remainingInactivitySeconds: number;
      remainingLifetimeSeconds: number;
    }
  | {
      success: false;
      code: 'SESSION_EXPIRED' | 'SESSION_REVOKED' | 'SESSION_NOT_FOUND' | 'TOKEN_MISMATCH';
      message: string;
    }
> {
  await ensureSessionTable();

  const validation = await validateDbSession(sessionId, token);
  if (!validation.valid) {
    return {
      success: false,
      code: validation.code,
      message: validation.message,
    };
  }

  const { session, maxLifetimeExpiresAt } = validation;
  const nowMs = Date.now();
  const config = getSessionTimeoutConfig(session.role);

  // Extend inactivity expiration, capped strictly by maxLifetimeMs
  const newInactivityExpiresAt = Math.min(nowMs + config.inactivityTimeoutMs, maxLifetimeExpiresAt);

  await execute(
    `UPDATE \`user_sessions\` SET \`last_active_at\` = ?, \`expires_at\` = ? WHERE \`id\` = ?`,
    [toMySqlDateTime(nowMs), toMySqlDateTime(newInactivityExpiresAt), sessionId]
  );

  const remainingInactivitySeconds = Math.max(
    0,
    Math.floor((newInactivityExpiresAt - nowMs) / 1000)
  );
  const remainingLifetimeSeconds = Math.max(
    0,
    Math.floor((maxLifetimeExpiresAt - nowMs) / 1000)
  );

  return {
    success: true,
    inactivityExpiresAt: newInactivityExpiresAt,
    maxLifetimeExpiresAt,
    warningWindowMs: config.warningWindowMs,
    remainingInactivitySeconds,
    remainingLifetimeSeconds,
  };
}

/**
 * Revokes a session upon explicit logout.
 */
export async function revokeDbSession(
  sessionId: string,
  reason: string = 'USER_LOGOUT'
): Promise<void> {
  await ensureSessionTable();
  if (!sessionId) return;
  await execute(
    `UPDATE \`user_sessions\` SET \`is_revoked\` = 1, \`revoked_reason\` = ? WHERE \`id\` = ?`,
    [reason, sessionId]
  );
}

/**
 * Revokes all sessions for a specific user (e.g. password change or admin action).
 */
export async function revokeAllUserSessions(
  userId: number,
  reason: string = 'PASSWORD_CHANGED'
): Promise<void> {
  await ensureSessionTable();
  await execute(
    `UPDATE \`user_sessions\` SET \`is_revoked\` = 1, \`revoked_reason\` = ? WHERE \`user_id\` = ? AND \`is_revoked\` = 0`,
    [reason, userId]
  );
}
