import crypto from 'crypto';
import { execute, query, queryRow, withTransaction } from '@/lib/db';
import { getRandAlphanumeric } from '@/lib/auth';

/* ------------------------------------------------------------------ */
/* DsocioPay payment gateway (https://dsociopa.readme.io)              */
/* A second online-payment option next to Bachs.                       */
/*                                                                     */
/*  - POST https://dsociopay.com/api/create/link/  (header private-Key) */
/*    → a hosted checkout link (card, transfer, USSD…).                 */
/*  - POST /api/create/account/ → a permanent bank account per user.   */
/*  - POST /api/create/wallet/  → a USDT (TRC20) address per user.      */
/*    The admin switches each of the three on or off.                   */
/*  - DsocioPay has no "check payment" endpoint: a deposit is credited  */
/*    only by the signed `payment_received` webhook                     */
/*    (header dSociopay-Signature = hex HMAC-SHA256 of the raw body).   */
/*                                                                     */
/* Keys are encrypted at rest (AES-256-GCM, key derived from           */
/* JWT_SECRET) and never sent back to the browser.                     */
/* ------------------------------------------------------------------ */

export const DSOCIOPAY_BASE = (process.env.DSOCIOPAY_BASE_URL || 'https://dsociopay.com').replace(/\/+$/, '');
export const DSOCIOPAY_MIN_NGN = 100;
export const DSOCIOPAY_SOURCE = 'DsocioPay'; // fundwallet.initiatedfrom

export type DsocioMethod = 'link' | 'account' | 'wallet';
const ALL_METHODS: DsocioMethod[] = ['link', 'account', 'wallet'];

const K = {
  enabled: 'dsociopay_enabled',
  methods: 'dsociopay_methods',
  usdtRate: 'dsociopay_usdt_rate',
  privateKey: 'dsociopay_private_key',
  webhookSecret: 'dsociopay_webhook_secret',
  lastWebhook: 'dsociopay_last_webhook',
} as const;

/* ------------------------------ storage ----------------------------- */

let ensured = false;
async function ensureTables() {
  if (ensured) return;
  await execute(`CREATE TABLE IF NOT EXISTS \`app_settings\` (
    \`k\` VARCHAR(60) PRIMARY KEY,
    \`v\` TEXT NOT NULL,
    \`updated_at\` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
  // Every webhook we accept: stops double-crediting and lists payments we could not match
  await execute(`CREATE TABLE IF NOT EXISTS \`dsociopay_events\` (
    \`id\` INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
    \`transaction_id\` VARCHAR(120) NOT NULL,
    \`amount\` DECIMAL(14,2) NOT NULL DEFAULT 0,
    \`currency\` VARCHAR(8) NOT NULL DEFAULT 'NGN',
    \`email\` VARCHAR(190) NULL,
    \`result\` VARCHAR(30) NOT NULL,
    \`reference\` VARCHAR(60) NULL,
    \`payload\` TEXT NULL,
    \`created_at\` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    UNIQUE KEY \`uniq_txn\` (\`transaction_id\`)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
  // One permanent bank account and one USDT address per user
  await execute(`CREATE TABLE IF NOT EXISTS \`dsociopay_accounts\` (
    \`id\` INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
    \`username\` VARCHAR(100) NOT NULL,
    \`email\` VARCHAR(190) NOT NULL,
    \`account_number\` VARCHAR(30) NOT NULL,
    \`account_name\` VARCHAR(190) NULL,
    \`bank_name\` VARCHAR(100) NULL,
    \`created_at\` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    UNIQUE KEY \`uniq_user\` (\`username\`),
    UNIQUE KEY \`uniq_acct\` (\`account_number\`)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
  await execute(`CREATE TABLE IF NOT EXISTS \`dsociopay_wallets\` (
    \`id\` INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
    \`username\` VARCHAR(100) NOT NULL,
    \`email\` VARCHAR(190) NOT NULL,
    \`address\` VARCHAR(120) NOT NULL,
    \`currency\` VARCHAR(16) NOT NULL DEFAULT 'USDT',
    \`network\` VARCHAR(60) NULL,
    \`created_at\` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    UNIQUE KEY \`uniq_user\` (\`username\`),
    UNIQUE KEY \`uniq_addr\` (\`address\`)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
  ensured = true;
}

const encKey = () => {
  const secret = process.env.JWT_SECRET || '';
  if (secret.length < 16) throw new Error('JWT_SECRET must be set on the server to store payment keys securely.');
  return crypto.createHash('sha256').update(`dsociopay-settings:${secret}`).digest();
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
    console.error('[DsocioPay] Could not decrypt a stored key (was JWT_SECRET changed?). Re-enter it in Admin → Settings → Payment.');
    return '';
  }
}

export type DsocioConfig = {
  enabled: boolean;
  /** which of the three options users see */
  methods: DsocioMethod[];
  /** naira credited per 1 USDT received (0 = not set) */
  usdtRate: number;
  privateKey: string;
  webhookSecret: string;
  lastWebhook: string;
};

const parseMethods = (v: string | undefined): DsocioMethod[] =>
  (v ?? 'link').split(',').map((x) => x.trim()).filter((x): x is DsocioMethod => (ALL_METHODS as string[]).includes(x));

export async function getDsocioConfig(): Promise<DsocioConfig> {
  await ensureTables();
  const rows = await query<any>(`SELECT k, v FROM app_settings WHERE k LIKE 'dsociopay\\_%'`);
  const m = new Map(rows.map((r: any) => [String(r.k), String(r.v)]));
  return {
    enabled: m.get(K.enabled) === '1',
    methods: parseMethods(m.get(K.methods)),
    usdtRate: Math.max(0, Number(m.get(K.usdtRate) || 0)) || 0,
    privateKey: unseal(m.get(K.privateKey) || ''),
    webhookSecret: unseal(m.get(K.webhookSecret) || ''),
    lastWebhook: m.get(K.lastWebhook) || '',
  };
}

/** The secret webhooks are signed with: the separate one if saved, else the private key */
const signingSecret = (c: DsocioConfig) => c.webhookSecret || c.privateKey;
export const dsocioReady = (c: DsocioConfig) => c.enabled && !!c.privateKey && c.methods.length > 0;
/** The options users can actually use right now (USDT needs a naira rate) */
export const dsocioMethodsOn = (c: DsocioConfig): DsocioMethod[] =>
  dsocioReady(c) ? c.methods.filter((m) => m !== 'wallet' || c.usdtRate > 0) : [];

/** What the admin page may see: secrets only as hints */
export async function getDsocioPublicSettings() {
  const c = await getDsocioConfig();
  await ensureTables();
  const unmatched = await query<any>(
    `SELECT transaction_id, amount, currency, email, result, created_at FROM dsociopay_events
      WHERE result IN ('unmatched','mismatch','ambiguous') ORDER BY id DESC LIMIT 10`
  );
  return {
    enabled: c.enabled,
    methods: c.methods,
    usdtRate: c.usdtRate,
    hasPrivateKey: !!c.privateKey,
    privateKeyHint: c.privateKey ? `…${c.privateKey.slice(-4)}` : null,
    hasWebhookSecret: !!c.webhookSecret,
    webhookSecretHint: c.webhookSecret ? `…${c.webhookSecret.slice(-4)}` : null,
    webhookUrl: `${(process.env.NEXT_PUBLIC_API_URL || '').replace(/\/+$/, '')}/api/webhooks/dsociopay`,
    lastWebhookAt: c.lastWebhook || null,
    unmatched: unmatched.map((r: any) => ({
      transactionId: String(r.transaction_id),
      amount: Number(r.amount),
      currency: String(r.currency),
      email: r.email ? String(r.email) : null,
      result: String(r.result),
      at: r.created_at,
    })),
    ready: dsocioReady(c),
  };
}

/**
 * Save settings. A non-empty secret replaces the stored one, an empty one keeps it;
 * clearPrivateKey / clearWebhookSecret remove them.
 */
export async function saveDsocioSettings(input: any) {
  await ensureTables();
  const cur = await getDsocioConfig();

  let privateKey = cur.privateKey;
  if (input.clearPrivateKey) privateKey = '';
  const newKey = typeof input.privateKey === 'string' ? input.privateKey.trim() : '';
  if (newKey) {
    if (newKey.length < 12 || /\s/.test(newKey)) throw new Error('That does not look like a DsocioPay private key. Copy it from your DsocioPay dashboard.');
    privateKey = newKey;
  }

  let webhookSecret = cur.webhookSecret;
  if (input.clearWebhookSecret) webhookSecret = '';
  const newWh = typeof input.webhookSecret === 'string' ? input.webhookSecret.trim() : '';
  if (newWh) {
    if (newWh.length < 8 || /\s/.test(newWh)) throw new Error('That webhook security key looks too short.');
    webhookSecret = newWh;
  }

  const methods: DsocioMethod[] = Array.isArray(input.methods)
    ? ALL_METHODS.filter((m) => input.methods.includes(m))
    : cur.methods;
  let usdtRate = cur.usdtRate;
  if (input.usdtRate !== undefined && input.usdtRate !== '') {
    const r = Number(input.usdtRate);
    if (!Number.isFinite(r) || r < 0 || r > 100_000) throw new Error('Enter the USDT rate in naira, e.g. 1500.');
    usdtRate = Math.round(r * 100) / 100;
  }
  if (methods.includes('wallet') && !(usdtRate > 0)) throw new Error('Set the USDT → naira rate before turning on USDT deposits.');

  const enabled = typeof input.enabled === 'boolean' ? input.enabled : cur.enabled;
  if (enabled && !privateKey) throw new Error('Add the DsocioPay private key before turning it on.');
  if (enabled && !methods.length) throw new Error('Turn on at least one DsocioPay option.');

  const rows: [string, string][] = [
    [K.enabled, enabled && privateKey ? '1' : '0'],
    [K.methods, methods.join(',')],
    [K.usdtRate, String(usdtRate)],
    [K.privateKey, privateKey ? seal(privateKey) : ''],
    [K.webhookSecret, webhookSecret ? seal(webhookSecret) : ''],
  ];
  for (const [k, v] of rows) {
    await execute(`INSERT INTO app_settings (k, v) VALUES (?, ?) ON DUPLICATE KEY UPDATE v = VALUES(v)`, [k, v]);
  }
  return getDsocioPublicSettings();
}

/* ------------------------------ API calls ---------------------------- */

export class DsocioError extends Error {
  constructor(message: string, public status = 400) {
    super(message);
  }
}

/** POST to DsocioPay with the private key; returns the parsed JSON (status: "success") or throws DsocioError */
async function dsocioPost(cfg: DsocioConfig, path: string, body: Record<string, unknown>, what: string): Promise<any> {
  let res: Response;
  try {
    res = await fetch(`${DSOCIOPAY_BASE}${path}`, {
      method: 'POST',
      headers: { 'private-Key': cfg.privateKey, 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(25_000),
    });
  } catch (e: any) {
    console.error(`[DsocioPay] ${what}: network error`, e?.message);
    throw new DsocioError('Could not reach the payment gateway. Please try again.', 502);
  }
  const text = await res.text();
  let json: any = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    /* non-JSON error page */
  }
  if (res.status === 401 || /invalid private key/i.test(String(json?.error || ''))) {
    console.error(`[DsocioPay] ${what}: key rejected`, res.status);
    throw new DsocioError('The payment gateway rejected our key. Ask an admin to check the DsocioPay settings.', 502);
  }
  if (!res.ok || json?.status !== 'success') {
    console.error(`[DsocioPay] ${what} failed`, res.status, text.slice(0, 500));
    throw new DsocioError(String(json?.error || json?.message || `The payment gateway could not complete this (${what}).`).slice(0, 200), 502);
  }
  return json;
}

async function readyConfig(method: DsocioMethod) {
  const cfg = await getDsocioConfig();
  if (!dsocioMethodsOn(cfg).includes(method)) throw new DsocioError('This payment option is turned off right now. Please use another deposit method.', 503);
  return cfg;
}

/** Create a hosted payment link. Amount is in naira. */
export async function createDsocioLink(opts: { email: string; amount: number; redirectUrl: string }) {
  const cfg = await readyConfig('link');
  const json = await dsocioPost(cfg, '/api/create/link/', { email: opts.email, amount: opts.amount, 'redirect-link': opts.redirectUrl }, 'create link');
  const link = String(json?.payment_link || '');
  if (!/^https:\/\//i.test(link)) throw new DsocioError('The payment gateway did not return a payment link.', 502);
  return { paymentLink: link, id: json?.id != null ? String(json.id) : '' };
}

export type DsocioAccount = { accountNumber: string; accountName: string; bankName: string };
export type DsocioWallet = { address: string; currency: string; network: string };

/** The user's saved DsocioPay account number and USDT address (either may be null) */
export async function getUserDsocio(username: string): Promise<{ account: DsocioAccount | null; wallet: DsocioWallet | null }> {
  await ensureTables();
  const a = await queryRow<any>(`SELECT account_number, account_name, bank_name FROM dsociopay_accounts WHERE username = ? LIMIT 1`, [username]);
  const w = await queryRow<any>(`SELECT address, currency, network FROM dsociopay_wallets WHERE username = ? LIMIT 1`, [username]);
  return {
    account: a ? { accountNumber: String(a.account_number), accountName: String(a.account_name || ''), bankName: String(a.bank_name || '') } : null,
    wallet: w ? { address: String(w.address), currency: String(w.currency || 'USDT'), network: String(w.network || '') } : null,
  };
}

/** Give the user a permanent bank account number (once; later calls return the saved one) */
export async function createDsocioAccount(u: { username: string; email: string; phone?: string }): Promise<DsocioAccount> {
  const existing = (await getUserDsocio(u.username)).account;
  if (existing) return existing;
  const cfg = await readyConfig('account');
  const json = await dsocioPost(
    cfg,
    '/api/create/account/',
    { email: u.email, username: u.username, ...(u.phone ? { phone_number: u.phone } : {}), bank: 'paga' },
    'create account'
  );
  const accountNumber = String(json?.account_number || '').trim();
  if (!/^\d{6,20}$/.test(accountNumber)) throw new DsocioError('The payment gateway did not return an account number.', 502);
  const acct: DsocioAccount = { accountNumber, accountName: String(json?.account_name || '').slice(0, 190), bankName: String(json?.bank_name || '').slice(0, 100) };
  await execute(
    `INSERT INTO dsociopay_accounts (username, email, account_number, account_name, bank_name) VALUES (?, ?, ?, ?, ?)
     ON DUPLICATE KEY UPDATE account_number = VALUES(account_number), account_name = VALUES(account_name), bank_name = VALUES(bank_name), email = VALUES(email)`,
    [u.username, u.email.toLowerCase(), acct.accountNumber, acct.accountName, acct.bankName]
  );
  return acct;
}

/** Give the user a permanent USDT (TRC20) deposit address (once) */
export async function createDsocioWallet(u: { username: string; email: string }): Promise<DsocioWallet> {
  const existing = (await getUserDsocio(u.username)).wallet;
  if (existing) return existing;
  const cfg = await readyConfig('wallet');
  const json = await dsocioPost(cfg, '/api/create/wallet/', { email: u.email, username: u.username }, 'create wallet');
  const address = String(json?.address || '').trim();
  if (!/^[A-Za-z0-9]{20,120}$/.test(address)) throw new DsocioError('The payment gateway did not return a wallet address.', 502);
  const w: DsocioWallet = { address, currency: String(json?.currency || 'USDT').slice(0, 16), network: String(json?.network || 'TRON (TRC20)').slice(0, 60) };
  await execute(
    `INSERT INTO dsociopay_wallets (username, email, address, currency, network) VALUES (?, ?, ?, ?, ?)
     ON DUPLICATE KEY UPDATE address = VALUES(address), currency = VALUES(currency), network = VALUES(network), email = VALUES(email)`,
    [u.username, u.email.toLowerCase(), w.address, w.currency, w.network]
  );
  return w;
}

/* ------------------------------ webhooks ----------------------------- */

/** dSociopay-Signature = hex HMAC-SHA256 of the raw body */
export async function verifyDsocioWebhook(rawBody: string, headers: Headers): Promise<boolean> {
  const cfg = await getDsocioConfig();
  const secret = signingSecret(cfg);
  const sig = (headers.get('dsociopay-signature') || '').trim().toLowerCase();
  if (!secret || !/^[0-9a-f]{64}$/.test(sig)) return false;
  const expected = crypto.createHmac('sha256', secret).update(rawBody, 'utf8').digest('hex');
  return crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expected));
}

const sqlNow = () => new Date().toISOString().slice(0, 19).replace('T', ' ');
const toKobo = (v: unknown) => Math.round(Number(v) * 100);

export type DsocioCredit =
  | { status: 'credited'; username: string; email: string; firstname: string; amount: number; balanceAfter: number; reference: string }
  | { status: 'duplicate' | 'unmatched' | 'ambiguous' | 'mismatch'; reference?: string };

/**
 * Handle a `payment_received` webhook, in this order:
 *  1. a payment link we created (fundwallet.trxid = transaction_id);
 *  2. NGN into a user's DsocioPay account number (customer.account_number);
 *  3. USDT into a user's DsocioPay wallet (matched by the email the wallet was made with),
 *     credited at the admin's USDT → naira rate;
 *  4. an open payment link with the same email and the exact amount (only if exactly one fits).
 * Anything else is logged for the admin to check by hand: money is never credited on a guess.
 */
export async function handleDsocioPayment(data: any, rawBody: string): Promise<DsocioCredit> {
  await ensureTables();
  const txn = String(data?.transaction_id || '').trim().slice(0, 120);
  const paid = Number(data?.amount);
  const currency = String(data?.currency || 'NGN').toUpperCase();
  const email = String(data?.customer?.email || '').trim().toLowerCase().slice(0, 190);
  if (!txn || !(paid > 0)) return { status: 'unmatched' };

  return withTransaction(async (conn) => {
    // one row per transaction: a repeat delivery stops here
    const [ins]: any = await conn.execute(
      `INSERT IGNORE INTO dsociopay_events (transaction_id, amount, currency, email, result, payload) VALUES (?, ?, ?, ?, 'processing', ?)`,
      [txn, paid, currency, email || null, rawBody.slice(0, 4000)]
    );
    if (!ins?.affectedRows) return { status: 'duplicate' as const };
    const mark = (result: string, reference?: string) =>
      conn.execute(`UPDATE dsociopay_events SET result = ?, reference = ? WHERE transaction_id = ?`, [result, reference || null, txn]);

    let [rows]: any = await conn.execute(
      `SELECT id, username, email, amount, status, code FROM fundwallet
        WHERE initiatedfrom = ? AND trxid = ? LIMIT 1 FOR UPDATE`,
      [DSOCIOPAY_SOURCE, txn]
    );
    let row = rows?.[0];

    // 2 + 3. Deposits into a user's own account number / USDT address: a new, already-paid deposit
    if (!row) {
      const acctNo = String(data?.customer?.account_number || '').replace(/\D/g, '');
      let owner: { username: string; via: string } | null = null;
      let credit = 0;
      if (currency === 'NGN' && acctNo) {
        const [a]: any = await conn.execute(`SELECT username FROM dsociopay_accounts WHERE account_number = ? LIMIT 1`, [acctNo]);
        if (a?.[0]) {
          owner = { username: String(a[0].username), via: `DsocioPay account ${acctNo}` };
          credit = Math.round(paid * 100) / 100;
        }
      } else if (currency === 'USDT' && email) {
        const [w]: any = await conn.execute(`SELECT username, address FROM dsociopay_wallets WHERE email = ? LIMIT 2`, [email]);
        const cfg = await getDsocioConfig();
        if (w?.length === 1 && cfg.usdtRate > 0) {
          // the network fee (first deposit: 1 USDT + 2 TRX) comes out of the deposit: credit what settles
          const settled = Number(data?.settlement);
          const usdt = settled > 0 && settled <= paid ? settled : paid;
          owner = { username: String(w[0].username), via: `USDT ${usdt} @ ₦${cfg.usdtRate}` };
          credit = Math.floor(usdt * cfg.usdtRate * 100) / 100;
        }
      }
      if (owner) {
        if (!(credit > 0)) {
          await mark('mismatch');
          return { status: 'mismatch' as const };
        }
        const [urows]: any = await conn.execute(`SELECT username, email, firstname, funds FROM users WHERE username = ? LIMIT 1 FOR UPDATE`, [owner.username]);
        const user = urows?.[0];
        if (!user) {
          await mark('unmatched');
          return { status: 'unmatched' as const };
        }
        const before = Number(user.funds || 0);
        const after = before + credit;
        const now = sqlNow();
        const reference = `DSP${currency === 'USDT' ? 'W' : 'A'}_${Date.now()}${Math.floor(100 + Math.random() * 900)}`;
        const fee = Number(data?.fee);
        await conn.execute(
          `INSERT INTO fundwallet (code, username, email, amount, fee, settlement, responseCode, channel, status, trxid, initiatedfrom, message, currency, balancebefore, balanceafter, date)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'successful', ?, ?, ?, 'NGN', ?, ?, ?)`,
          [
            reference,
            user.username,
            user.email || '',
            String(credit),
            String(Number.isFinite(fee) ? fee : 0),
            String(credit),
            txn.slice(0, 100),
            currency === 'USDT' ? 'DsocioPay USDT' : 'DsocioPay Account',
            txn.slice(0, 100),
            DSOCIOPAY_SOURCE,
            `Wallet funding successful (${owner.via})`.slice(0, 300),
            String(before),
            String(after),
            now,
          ]
        );
        await conn.execute(`UPDATE users SET funds = funds + ? WHERE username = ?`, [credit, user.username]);
        await conn.execute(
          `INSERT INTO userearnings (username, type, amount, description, is_read, reference, time, date)
           VALUES (?, 'Deposit', ?, ?, 0, ?, ?, ?)`,
          [user.username, String(credit), currency === 'USDT' ? 'Wallet deposit via USDT' : 'Wallet deposit via bank transfer', getRandAlphanumeric(30), new Date().toTimeString().slice(0, 8), now]
        );
        await mark('credited', reference);
        return {
          status: 'credited' as const,
          username: String(user.username),
          email: String(user.email || ''),
          firstname: String(user.firstname || ''),
          amount: credit,
          balanceAfter: after,
          reference,
        };
      }
    }

    // 4. An open payment link: same email and the exact amount
    if (!row && email && currency === 'NGN') {
      [rows] = await conn.execute(
        `SELECT id, username, email, amount, status, code FROM fundwallet
          WHERE initiatedfrom = ? AND status = 'Pending' AND LOWER(email) = ? AND ROUND(amount * 100) = ?
            AND date >= (NOW() - INTERVAL 2 DAY)
          LIMIT 2 FOR UPDATE`,
        [DSOCIOPAY_SOURCE, email, toKobo(paid)]
      );
      if (rows?.length > 1) {
        await mark('ambiguous');
        return { status: 'ambiguous' as const };
      }
      row = rows?.[0];
    }
    if (!row) {
      await mark('unmatched');
      return { status: 'unmatched' as const };
    }
    const reference = String(row.code);
    const st = String(row.status || '').toLowerCase();
    if (st === 'successful' || st === 'success') {
      await mark('already', reference);
      return { status: 'duplicate' as const, reference };
    }
    if (st !== 'pending') {
      await mark('not_pending', reference);
      return { status: 'unmatched' as const, reference };
    }
    if (currency !== 'NGN' || toKobo(paid) < toKobo(row.amount)) {
      await conn.execute(`UPDATE fundwallet SET message = ? WHERE id = ?`, [`DsocioPay amount/currency mismatch: paid ${paid} ${currency}`, row.id]);
      await mark('mismatch', reference);
      return { status: 'mismatch' as const, reference };
    }

    const amount = Number(row.amount);
    const [urows]: any = await conn.execute(`SELECT username, email, firstname, funds FROM users WHERE username = ? LIMIT 1 FOR UPDATE`, [row.username]);
    const user = urows?.[0];
    if (!user) {
      await mark('unmatched', reference);
      return { status: 'unmatched' as const, reference };
    }
    const before = Number(user.funds || 0);
    const after = before + amount;
    const now = sqlNow();
    const fee = Number(data?.fee);

    const [upd]: any = await conn.execute(
      `UPDATE fundwallet SET status = 'successful', settlement = ?, fee = ?, channel = 'DsocioPay', message = 'Wallet funding successful',
              balancebefore = ?, balanceafter = ?, responseCode = ?, date = ?
        WHERE id = ? AND status = 'Pending'`,
      [amount, Number.isFinite(fee) ? fee : 0, before, after, txn.slice(0, 100), now, row.id]
    );
    if (!upd?.affectedRows) {
      await mark('already', reference);
      return { status: 'duplicate' as const, reference };
    }
    await conn.execute(`UPDATE users SET funds = funds + ? WHERE username = ?`, [amount, row.username]);
    await conn.execute(
      `INSERT INTO userearnings (username, type, amount, description, is_read, reference, time, date)
       VALUES (?, 'Deposit', ?, 'Wallet deposit via DsocioPay', 0, ?, ?, ?)`,
      [row.username, String(amount), getRandAlphanumeric(30), new Date().toTimeString().slice(0, 8), now]
    );
    await mark('credited', reference);
    return {
      status: 'credited' as const,
      username: String(row.username),
      email: String(user.email || row.email || ''),
      firstname: String(user.firstname || ''),
      amount,
      balanceAfter: after,
      reference,
    };
  });
}

/** Remember when the last valid webhook arrived (shown in the admin card) */
export async function noteDsocioWebhook() {
  await execute(`INSERT INTO app_settings (k, v) VALUES (?, ?) ON DUPLICATE KEY UPDATE v = VALUES(v)`, [K.lastWebhook, new Date().toISOString()]).catch(() => {});
}

/** Status of one of the user's DsocioPay deposits (there is no gateway lookup: the webhook decides) */
export async function getDsocioDepositStatus(username: string, reference: string) {
  return queryRow<any>(`SELECT code, amount, status, balanceafter FROM fundwallet WHERE username = ? AND initiatedfrom = ? AND code = ? LIMIT 1`, [
    username,
    DSOCIOPAY_SOURCE,
    reference,
  ]);
}
