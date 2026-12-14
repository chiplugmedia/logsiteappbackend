import crypto from 'crypto';
import { execute, query, withTransaction } from '@/lib/db';
import { getRandAlphanumeric } from '@/lib/auth';

/* ------------------------------------------------------------------ */
/* Bachs payment gateway (https://docs.bachs.io)                       */
/*                                                                     */
/* Settings live in app_settings and are edited in Admin → Settings.   */
/* The API key and webhook secret are encrypted at rest (AES-256-GCM,  */
/* key derived from JWT_SECRET) and never sent back to the browser.    */
/*                                                                     */
/* Wallet top-ups use a hosted checkout with a raw NGN amount. The     */
/* fundwallet row is the order: its `code` is sent as the checkout     */
/* `reference`, and the checkout id is stored in `trxid`.              */
/* ------------------------------------------------------------------ */

export type BachsMode = 'sandbox' | 'live';
export type BachsMethod = 'card' | 'bank_transfer';

export const BACHS_BASE: Record<BachsMode, string> = {
  sandbox: 'https://sandbox-api.bachs.io',
  live: 'https://api.bachs.io',
};
const CORRIDOR: Record<BachsMethod, string> = { card: 'NGN_CARD', bank_transfer: 'NGN_BANK_TRANSFER' };
export const BACHS_MIN_NGN = 100; // Bachs minimum for an NGN checkout

const K = {
  enabled: 'bachs_enabled',
  mode: 'bachs_mode',
  secretKey: 'bachs_secret_key',
  webhookSecret: 'bachs_webhook_secret',
  methods: 'bachs_methods',
} as const;

/* ------------------------------ storage ----------------------------- */

let ensured = false;
async function ensureTable() {
  if (ensured) return;
  // v is TEXT here: encrypted keys are longer than 255 chars
  await execute(`CREATE TABLE IF NOT EXISTS \`app_settings\` (
    \`k\` VARCHAR(60) PRIMARY KEY,
    \`v\` TEXT NOT NULL,
    \`updated_at\` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
  try {
    await execute(`ALTER TABLE app_settings MODIFY \`v\` TEXT NOT NULL`);
  } catch {
    /* already TEXT */
  }
  ensured = true;
}

const encKey = () => {
  const secret = process.env.JWT_SECRET || '';
  if (secret.length < 16) throw new Error('JWT_SECRET must be set on the server to store payment keys securely.');
  return crypto.createHash('sha256').update(`bachs-settings:${secret}`).digest();
};

function seal(plain: string): string {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', encKey(), iv);
  const body = Buffer.concat([c.update(plain, 'utf8'), c.final()]);
  return `v1:${iv.toString('base64')}:${c.getAuthTag().toString('base64')}:${body.toString('base64')}`;
}

function unseal(stored: string): string {
  if (!stored) return '';
  const [v, iv, tag, body] = stored.split(':');
  if (v !== 'v1' || !iv || !tag || !body) return '';
  try {
    const d = crypto.createDecipheriv('aes-256-gcm', encKey(), Buffer.from(iv, 'base64'));
    d.setAuthTag(Buffer.from(tag, 'base64'));
    return Buffer.concat([d.update(Buffer.from(body, 'base64')), d.final()]).toString('utf8');
  } catch {
    console.error('[Bachs] Could not decrypt a stored key (was JWT_SECRET changed?). Re-enter it in Admin → Settings.');
    return '';
  }
}

export type BachsConfig = {
  enabled: boolean;
  mode: BachsMode;
  secretKey: string;
  webhookSecret: string;
  methods: BachsMethod[];
};

export async function getBachsConfig(): Promise<BachsConfig> {
  await ensureTable();
  const rows = await query<any>(`SELECT k, v FROM app_settings WHERE k LIKE 'bachs\\_%'`);
  const m = new Map(rows.map((r: any) => [String(r.k), String(r.v)]));
  const methods = (m.get(K.methods) ?? 'card,bank_transfer')
    .split(',')
    .map((s) => s.trim())
    .filter((s): s is BachsMethod => s === 'card' || s === 'bank_transfer');
  return {
    enabled: m.get(K.enabled) === '1',
    mode: m.get(K.mode) === 'live' ? 'live' : 'sandbox',
    secretKey: unseal(m.get(K.secretKey) || ''),
    webhookSecret: unseal(m.get(K.webhookSecret) || ''),
    methods: methods.length ? methods : ['card'],
  };
}

const hint = (s: string) => (s ? `${s.startsWith('sk_live_') ? 'sk_live_' : 'sk_sandbox_'}…${s.slice(-4)}` : null);

/** What the admin page may see — secrets are only hinted, never returned */
export async function getBachsPublicSettings() {
  const c = await getBachsConfig();
  return {
    enabled: c.enabled,
    mode: c.mode,
    methods: c.methods,
    hasSecretKey: !!c.secretKey,
    secretKeyHint: hint(c.secretKey),
    hasWebhookSecret: !!c.webhookSecret,
    webhookSecretHint: c.webhookSecret ? `…${c.webhookSecret.slice(-4)}` : null,
    webhookUrl: `${(process.env.NEXT_PUBLIC_API_URL || '').replace(/\/+$/, '')}/api/webhooks/bachs`,
    ready: c.enabled && !!c.secretKey && !!c.webhookSecret,
  };
}

/**
 * Save settings. Secret fields: a non-empty string replaces the stored value,
 * an omitted/empty one keeps it; pass clearSecretKey / clearWebhookSecret to remove.
 */
export async function saveBachsSettings(input: any) {
  await ensureTable();
  const cur = await getBachsConfig();

  const mode: BachsMode = input.mode === 'live' ? 'live' : input.mode === 'sandbox' ? 'sandbox' : cur.mode;
  const methods: BachsMethod[] = Array.isArray(input.methods)
    ? input.methods.filter((x: any): x is BachsMethod => x === 'card' || x === 'bank_transfer')
    : cur.methods;
  if (!methods.length) throw new Error('Turn on at least one payment method (card or bank transfer).');

  let secretKey = cur.secretKey;
  if (input.clearSecretKey) secretKey = '';
  const newKey = typeof input.secretKey === 'string' ? input.secretKey.trim() : '';
  if (newKey) {
    if (!/^sk_(sandbox|live)_[A-Za-z0-9_-]{8,}$/.test(newKey)) throw new Error('That does not look like a Bachs secret key (it starts with sk_sandbox_ or sk_live_).');
    secretKey = newKey;
  }
  if (secretKey) {
    const keyMode = secretKey.startsWith('sk_live_') ? 'live' : 'sandbox';
    if (keyMode !== mode) throw new Error(`The secret key is a ${keyMode} key but the mode is set to ${mode}. Use a matching key, or switch the mode.`);
  }

  let webhookSecret = cur.webhookSecret;
  if (input.clearWebhookSecret) webhookSecret = '';
  const newWh = typeof input.webhookSecret === 'string' ? input.webhookSecret.trim() : '';
  if (newWh) {
    if (newWh.length < 16 || /\s/.test(newWh)) throw new Error('That webhook signing secret looks too short. Copy it from Bachs → Developer Portal → Webhooks.');
    webhookSecret = newWh;
  }

  const enabled = typeof input.enabled === 'boolean' ? input.enabled : cur.enabled;
  if (enabled && (!secretKey || !webhookSecret)) {
    throw new Error('Add the secret key and the webhook signing secret before turning Bachs on.');
  }

  const rows: [string, string][] = [
    [K.enabled, enabled ? '1' : '0'],
    [K.mode, mode],
    [K.methods, methods.join(',')],
    [K.secretKey, secretKey ? seal(secretKey) : ''],
    [K.webhookSecret, webhookSecret ? seal(webhookSecret) : ''],
  ];
  for (const [k, v] of rows) {
    await execute(`INSERT INTO app_settings (k, v) VALUES (?, ?) ON DUPLICATE KEY UPDATE v = VALUES(v)`, [k, v]);
  }
  return getBachsPublicSettings();
}

/* ------------------------------ API calls ---------------------------- */

export class BachsError extends Error {
  /** upstream = the HTTP status Bachs returned, when the error came from Bachs */
  /** parsed Bachs error body, when there was one */
  body?: any;
  constructor(message: string, public status = 400, public upstream?: number, public code?: string) {
    super(message);
  }
}

export async function bachsRequest<T = any>(
  cfg: BachsConfig,
  path: string,
  init: { method?: string; body?: any; idempotencyKey?: string; /** act as this connected account (X-Account-Id) */ accountId?: string } = {}
): Promise<T> {
  if (!cfg.secretKey) throw new BachsError('Online payments are not set up yet.', 503);
  const res = await fetch(`${BACHS_BASE[cfg.mode]}${path}`, {
    method: init.method || 'GET',
    headers: {
      Authorization: `Bearer ${cfg.secretKey}`,
      'Content-Type': 'application/json',
      Accept: 'application/json',
      ...(init.idempotencyKey ? { 'Idempotency-Key': init.idempotencyKey } : {}),
      ...(init.accountId ? { 'X-Account-Id': init.accountId } : {}),
    },
    ...(init.body ? { body: JSON.stringify(init.body) } : {}),
    signal: AbortSignal.timeout(20_000),
  });
  const text = await res.text();
  let json: any = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    /* non-JSON error page */
  }
  if (!res.ok) {
    // Bachs errors are flat: { detail, error_code, doc_url?, errors?: [{ field, message, type|code }] }
    const fieldErrs: any[] = Array.isArray(json?.errors) ? json.errors : [];
    const firstField = fieldErrs[0] ? `${fieldErrs[0].field ? `${fieldErrs[0].field}: ` : ''}${fieldErrs[0].message || fieldErrs[0].code || ''}` : '';
    const base = json?.detail || json?.message || json?.error?.message || (typeof json?.error === 'string' ? json.error : '');
    const msg = base ? (firstField && !String(base).includes(firstField) ? `${base} (${firstField})` : base) : firstField || `Payment gateway error (${res.status}).`;
    const code = String(json?.error_code || json?.code || json?.error?.code || '');
    console.error('[Bachs]', init.method || 'GET', path, res.status, code, typeof msg === 'string' ? msg : JSON.stringify(msg), text.slice(0, 800));
    if (res.status === 401) throw new BachsError('The payment gateway rejected our API key. Ask an admin to check the Bachs settings.', 502, 401, code);
    if (res.status === 403) {
      const why = path.startsWith('/v1/virtual-accounts')
        ? 'Bachs refused: the API key needs the virtual_accounts:read and virtual_accounts:write scopes, and the account needs an active virtual_accounts capability.'
        : path.startsWith('/v1/accounts')
          ? 'Bachs refused: the API key needs the connected_accounts:read and connected_accounts:write scopes, and your Bachs account needs Connect turned on.'
          : path.startsWith('/v1/transfers') || path.startsWith('/v1/balances')
            ? 'Bachs refused: the API key needs the transfers:write and balance:read scopes, and the account needs an active transfers capability.'
            : 'The Bachs API key is missing a permission (payments:write / payments:read).';
      throw new BachsError(why, 502, 403, code);
    }
    const e = new BachsError(typeof msg === 'string' ? msg : 'Payment gateway error.', res.status >= 500 ? 502 : 400, res.status, code);
    e.body = json;
    throw e;
  }
  return json as T;
}

/** Admin "Test connection": a cheap authenticated read */
export async function testBachsConnection() {
  const cfg = await getBachsConfig();
  await bachsRequest(cfg, '/v1/checkout-sessions?limit=1');
  return { ok: true, mode: cfg.mode };
}

const money = (n: number) => (Math.round(n * 100) / 100).toFixed(2);

export async function createDepositCheckout(opts: {
  reference: string;
  amount: number;
  method: BachsMethod;
  email: string;
  name: string;
  username: string;
  successUrl: string;
  cancelUrl: string;
}) {
  const cfg = await getBachsConfig();
  if (!cfg.enabled || !cfg.secretKey) throw new BachsError('Online payments are turned off right now. Please use another deposit method.', 503);
  if (!cfg.methods.includes(opts.method)) throw new BachsError('That payment method is not available right now.', 400);

  const out = await bachsRequest<{ checkout_id: string; checkout_url: string; status: string; expires_at: string }>(cfg, '/v1/checkout-sessions', {
    method: 'POST',
    idempotencyKey: `deposit-${opts.reference}`,
    body: {
      pricing: { currency: 'NGN', amount: money(opts.amount), price_type: 'fixed' },
      customer: { email: opts.email, ...(opts.name ? { name: opts.name } : {}) },
      payment_method_types: [CORRIDOR[opts.method]],
      reference: opts.reference,
      metadata: { purpose: 'wallet_deposit', username: opts.username, reference: opts.reference },
      success_url: opts.successUrl,
      cancel_url: opts.cancelUrl,
      expires_in_minutes: 60,
    },
  });
  if (!out?.checkout_id || !out?.checkout_url) throw new BachsError('The payment gateway did not return a checkout link.', 502);
  return out;
}

export async function getCheckoutSession(checkoutId: string) {
  if (!/^chk_[A-Za-z0-9]+$/.test(checkoutId)) throw new BachsError('Invalid checkout id.', 400);
  const cfg = await getBachsConfig();
  return bachsRequest<any>(cfg, `/v1/checkout-sessions/${encodeURIComponent(checkoutId)}`);
}

/* ------------------------------ webhooks ----------------------------- */

const safeEq = (a: string, b: string) => {
  const x = Buffer.from(a, 'utf8');
  const y = Buffer.from(b, 'utf8');
  return x.length === y.length && crypto.timingSafeEqual(x, y);
};

/**
 * Verifies X-Bachs-Signature-V2 ("t=<ts>,v1=<sig>[,v1=<sig>]") or, failing that,
 * X-Bachs-Timestamp + X-Bachs-Signature. Signature = hex HMAC-SHA256 of "<ts>.<raw body>".
 */
export async function verifyBachsWebhook(rawBody: string, headers: Headers): Promise<boolean> {
  const { webhookSecret } = await getBachsConfig();
  if (!webhookSecret) return false;

  let ts = '';
  let sigs: string[] = [];
  const v2 = headers.get('x-bachs-signature-v2') || '';
  if (v2) {
    for (const part of v2.split(',')) {
      const [k, ...rest] = part.trim().split('=');
      const val = rest.join('=');
      if (k === 't') ts = val;
      else if (k === 'v1' && val) sigs.push(val);
    }
  } else {
    ts = headers.get('x-bachs-timestamp') || '';
    const s = headers.get('x-bachs-signature') || '';
    if (s) sigs = [s];
  }
  if (!/^\d{9,11}$/.test(ts) || !sigs.length) return false;
  if (Math.abs(Date.now() / 1000 - Number(ts)) > 300) return false; // replay window

  const expected = crypto.createHmac('sha256', webhookSecret).update(`${ts}.${rawBody}`, 'utf8').digest('hex');
  return sigs.some((s) => safeEq(s.toLowerCase(), expected));
}

/* ------------------------------ crediting ---------------------------- */

const sqlNow = () => new Date().toISOString().slice(0, 19).replace('T', ' ');
const toKobo = (v: unknown) => Math.round(Number(v) * 100);

export type CreditResult =
  | { status: 'credited'; username: string; email: string; firstname: string; amount: number; balanceAfter: number; reference: string }
  | { status: 'already'; amount: number; reference: string }
  | { status: 'not_found' | 'mismatch' | 'not_pending'; reference: string };

/**
 * Credit a Bachs deposit exactly once. Safe to call from both the webhook and the
 * return-page check at the same moment: the fundwallet row is locked and only a
 * row still 'Pending' is moved to 'successful'.
 */
export async function creditBachsDeposit(p: { reference?: string | null; checkoutId?: string | null; paidAmount: string | number; currency: string; chargeId?: string | null }): Promise<CreditResult> {
  const ref = String(p.reference || '');
  return withTransaction(async (conn) => {
    const [rows]: any = await conn.execute(
      `SELECT id, username, email, amount, status, code FROM fundwallet
        WHERE ${ref ? 'code = ?' : 'trxid = ?'} AND initiatedfrom = 'Bachs' LIMIT 1 FOR UPDATE`,
      [ref || p.checkoutId || '']
    );
    const row = rows?.[0];
    if (!row) return { status: 'not_found', reference: ref };
    const reference = String(row.code);
    const st = String(row.status || '').toLowerCase();
    if (st === 'successful' || st === 'success') return { status: 'already', amount: Number(row.amount), reference };
    if (st !== 'pending') return { status: 'not_pending', reference };

    // amount must match what this deposit was created for (Bachs may report OVERPAID — still credit the order amount only)
    if (String(p.currency).toUpperCase() !== 'NGN' || toKobo(p.paidAmount) < toKobo(row.amount)) {
      await conn.execute(`UPDATE fundwallet SET message = ? WHERE id = ?`, [`Bachs amount/currency mismatch: paid ${p.paidAmount} ${p.currency}`, row.id]);
      return { status: 'mismatch', reference };
    }
    const amount = Number(row.amount);

    const [urows]: any = await conn.execute(`SELECT username, email, firstname, funds FROM users WHERE username = ? LIMIT 1 FOR UPDATE`, [row.username]);
    const user = urows?.[0];
    if (!user) return { status: 'not_found', reference };
    const before = Number(user.funds || 0);
    const after = before + amount;
    const now = sqlNow();

    const [upd]: any = await conn.execute(
      `UPDATE fundwallet SET status = 'successful', settlement = ?, fee = 0, channel = 'Bachs', message = 'Wallet funding successful',
              balancebefore = ?, balanceafter = ?, responseCode = ?, date = ?
        WHERE id = ? AND status = 'Pending'`,
      [amount, before, after, String(p.chargeId || '').slice(0, 100), now, row.id]
    );
    if (!upd?.affectedRows) return { status: 'already', amount, reference };

    await conn.execute(`UPDATE users SET funds = funds + ? WHERE username = ?`, [amount, row.username]);
    await conn.execute(
      `INSERT INTO userearnings (username, type, amount, description, is_read, reference, time, date)
       VALUES (?, 'Deposit', ?, 'Wallet deposit via online payment', 0, ?, ?, ?)`,
      [row.username, String(amount), getRandAlphanumeric(30), new Date().toTimeString().slice(0, 8), now]
    );
    return { status: 'credited', username: String(row.username), email: String(user.email || row.email || ''), firstname: String(user.firstname || ''), amount, balanceAfter: after, reference };
  });
}
