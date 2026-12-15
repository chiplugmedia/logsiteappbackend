import crypto from 'crypto';
import { execute, queryRow } from '@/lib/db';

/**
 * Reseller API keys.
 * - One key per user. Only a SHA-256 hash is stored; the full key is shown once, when it is made.
 * - Keys look like `ltk_live_<40 hex>` (older keys: `tdv_live_`); the first 13 characters are kept to show which key is active.
 * - Requests are limited per key (in-memory, per server instance).
 */

const PREFIX = 'ltk_live_';
/** Keys made before the rename still work */
const OLD_PREFIX = 'tdv_live_';
let ensured = false;

export class ApiKeyError extends Error {
  status: number;
  code: string;
  constructor(message: string, status = 401, code = 'UNAUTHORIZED') {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export async function ensureApiKeyTable() {
  if (ensured) return;
  await execute(`CREATE TABLE IF NOT EXISTS \`api_keys\` (
    \`id\` INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
    \`user_id\` INT NOT NULL,
    \`username\` VARCHAR(100) NOT NULL,
    \`key_hash\` CHAR(64) NOT NULL,
    \`key_hint\` VARCHAR(20) NOT NULL,
    \`requests\` INT UNSIGNED NOT NULL DEFAULT 0,
    \`last_used_at\` DATETIME NULL,
    \`last_ip\` VARCHAR(64) NULL,
    \`created_at\` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    UNIQUE KEY \`uniq_user\` (\`user_id\`),
    UNIQUE KEY \`uniq_hash\` (\`key_hash\`)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
  await execute(`CREATE TABLE IF NOT EXISTS \`api_key_codes\` (
    \`user_id\` INT NOT NULL PRIMARY KEY,
    \`code_hash\` CHAR(64) NOT NULL,
    \`attempts\` TINYINT UNSIGNED NOT NULL DEFAULT 0,
    \`sent_at\` DATETIME NOT NULL,
    \`expires_at\` DATETIME NOT NULL
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
  ensured = true;
}

const hash = (key: string) => crypto.createHash('sha256').update(key).digest('hex');
const iso = (d: any) => (d ? new Date(d).toISOString() : null);

export async function getApiKeyInfo(username: string) {
  await ensureApiKeyTable();
  const r = await queryRow<any>('SELECT key_hint, requests, last_used_at, created_at FROM api_keys WHERE username = ? LIMIT 1', [username]);
  if (!r) return { hasKey: false as const };
  return {
    hasKey: true as const,
    hint: `${r.key_hint}…`,
    requests: Number(r.requests) || 0,
    lastUsedAt: iso(r.last_used_at),
    createdAt: iso(r.created_at),
  };
}

/* ---------- email code required to create a key ---------- */
const CODE_TTL_MIN = 10;
const RESEND_SEC = 60;
const MAX_ATTEMPTS = 5;

async function keyOwner(username: string) {
  const u = await queryRow<any>('SELECT id, email, firstname, username, status FROM users WHERE username = ? LIMIT 1', [username]);
  if (!u) throw new ApiKeyError('Account not found.', 404, 'NOT_FOUND');
  const st = String(u.status || '').toLowerCase();
  if (st === 'suspended' || st === 'banned') throw new ApiKeyError('Your account cannot use the API.', 403, 'FORBIDDEN');
  return u;
}

const maskEmail = (e: string) => {
  const [name, domain] = String(e || '').split('@');
  if (!domain) return 'your email';
  return `${name.slice(0, 2)}${'•'.repeat(Math.max(1, name.length - 2))}@${domain}`;
};

/** Emails a 6-digit code. The code must be entered to create (or replace) the API key. */
export async function sendApiKeyCode(username: string) {
  await ensureApiKeyTable();
  const u = await keyOwner(username);
  if (!u.email) throw new ApiKeyError('Add an email address to your account first.', 400, 'NO_EMAIL');
  const last = await queryRow<any>('SELECT TIMESTAMPDIFF(SECOND, sent_at, NOW()) AS ago FROM api_key_codes WHERE user_id = ?', [u.id]);
  if (last && Number(last.ago) < RESEND_SEC) {
    throw new ApiKeyError(`Please wait ${RESEND_SEC - Number(last.ago)} seconds before asking for another code.`, 429, 'TOO_SOON');
  }
  const code = String(crypto.randomInt(0, 1_000_000)).padStart(6, '0');
  await execute(
    `INSERT INTO api_key_codes (user_id, code_hash, attempts, sent_at, expires_at) VALUES (?, ?, 0, NOW(), DATE_ADD(NOW(), INTERVAL ${CODE_TTL_MIN} MINUTE))
     ON DUPLICATE KEY UPDATE code_hash = VALUES(code_hash), attempts = 0, sent_at = NOW(), expires_at = VALUES(expires_at)`,
    [u.id, hash(`${u.id}:${code}`)]
  );
  const { sendMail } = await import('@/lib/email');
  const sent = await sendMail({
    to: u.email,
    recipientName: u.firstname || u.username,
    subject: 'Your code to create a new API key',
    type: 'apiKeyCode',
    data: { code },
  }).catch(() => ({ success: false }));
  if (!sent?.success) {
    await execute('DELETE FROM api_key_codes WHERE user_id = ?', [u.id]);
    throw new ApiKeyError('We could not send the email. Please try again shortly.', 502, 'EMAIL_FAILED');
  }
  return { sentTo: maskEmail(u.email), expiresInMinutes: CODE_TTL_MIN, resendInSeconds: RESEND_SEC };
}

async function useApiKeyCode(userId: number, codeRaw: any) {
  const code = String(codeRaw ?? '').replace(/\D/g, '');
  if (code.length !== 6) throw new ApiKeyError('Enter the 6-digit code we emailed you.', 400, 'CODE_REQUIRED');
  const row = await queryRow<any>('SELECT code_hash, attempts, expires_at < NOW() AS expired FROM api_key_codes WHERE user_id = ?', [userId]);
  if (!row) throw new ApiKeyError('Ask for a code first.', 400, 'CODE_REQUIRED');
  if (Number(row.expired)) {
    await execute('DELETE FROM api_key_codes WHERE user_id = ?', [userId]);
    throw new ApiKeyError('This code has expired. Ask for a new one.', 400, 'CODE_EXPIRED');
  }
  if (Number(row.attempts) >= MAX_ATTEMPTS) {
    await execute('DELETE FROM api_key_codes WHERE user_id = ?', [userId]);
    throw new ApiKeyError('Too many wrong codes. Ask for a new one.', 429, 'CODE_LOCKED');
  }
  const ok = crypto.timingSafeEqual(Buffer.from(row.code_hash), Buffer.from(hash(`${userId}:${code}`)));
  if (!ok) {
    await execute('UPDATE api_key_codes SET attempts = attempts + 1 WHERE user_id = ?', [userId]);
    const left = MAX_ATTEMPTS - Number(row.attempts) - 1;
    throw new ApiKeyError(left > 0 ? `Wrong code. ${left} ${left === 1 ? 'try' : 'tries'} left.` : 'Too many wrong codes. Ask for a new one.', 400, 'CODE_WRONG');
  }
  await execute('DELETE FROM api_key_codes WHERE user_id = ?', [userId]); // one use only
}

/** Makes a new key (replacing any old one) after the emailed code is checked, and returns it in full — the only time it is visible. */
export async function createApiKey(username: string, code: any) {
  await ensureApiKeyTable();
  const u = await keyOwner(username);
  await useApiKeyCode(Number(u.id), code);
  const key = PREFIX + crypto.randomBytes(20).toString('hex');
  await execute('DELETE FROM api_keys WHERE user_id = ?', [u.id]);
  await execute('INSERT INTO api_keys (user_id, username, key_hash, key_hint) VALUES (?, ?, ?, ?)', [u.id, username, hash(key), key.slice(0, 13)]);
  return { key, ...(await getApiKeyInfo(username)) };
}

export async function revokeApiKey(username: string) {
  await ensureApiKeyTable();
  await execute('DELETE FROM api_keys WHERE username = ?', [username]);
}

/* ---------- rate limit: 120 requests a minute per key ---------- */
const LIMIT = 120;
const WINDOW_MS = 60_000;
const hits = new Map<string, { n: number; reset: number }>();

function rateLimit(id: string) {
  const now = Date.now();
  const h = hits.get(id);
  if (!h || h.reset < now) {
    hits.set(id, { n: 1, reset: now + WINDOW_MS });
    if (hits.size > 5000) for (const [k, v] of hits) if (v.reset < now) hits.delete(k);
    return;
  }
  h.n++;
  if (h.n > LIMIT) throw new ApiKeyError(`Too many requests. The limit is ${LIMIT} a minute.`, 429, 'RATE_LIMITED');
}

/** Reads the key from `Authorization: Bearer …`, `X-API-Key`, or a `key` field, and returns its owner. */
export async function authenticateApiKey(req: Request, bodyKey?: string): Promise<{ userId: number; username: string }> {
  const auth = req.headers.get('authorization') || '';
  const key = (auth.toLowerCase().startsWith('bearer ') ? auth.slice(7) : '') || req.headers.get('x-api-key') || bodyKey || '';
  const k = key.trim();
  if (!k) throw new ApiKeyError('Missing API key. Send it as "Authorization: Bearer <key>".', 401, 'MISSING_KEY');
  const pre = k.startsWith(PREFIX) ? PREFIX : k.startsWith(OLD_PREFIX) ? OLD_PREFIX : '';
  if (!pre || k.length !== pre.length + 40) throw new ApiKeyError('Invalid API key.', 401, 'INVALID_KEY');

  await ensureApiKeyTable();
  const row = await queryRow<any>(
    `SELECT k.id, k.user_id, k.username, u.status FROM api_keys k JOIN users u ON u.id = k.user_id WHERE k.key_hash = ? LIMIT 1`,
    [hash(k)]
  );
  if (!row) throw new ApiKeyError('Invalid API key.', 401, 'INVALID_KEY');
  const st = String(row.status || '').toLowerCase();
  if (st === 'suspended' || st === 'banned') throw new ApiKeyError('This account cannot use the API. Contact support.', 403, 'FORBIDDEN');

  rateLimit(String(row.id));
  const ip = (req.headers.get('x-forwarded-for') || '').split(',')[0].trim().slice(0, 64) || null;
  execute('UPDATE api_keys SET requests = requests + 1, last_used_at = NOW(), last_ip = ? WHERE id = ?', [ip, row.id]).catch(() => {});
  return { userId: Number(row.user_id), username: row.username };
}
