import crypto from 'crypto';
import { execute, query, queryRow, withTransaction } from '@/lib/db';
import { getRandAlphanumeric } from '@/lib/auth';
import { BachsError, bachsRequest, getBachsConfig, type BachsMode } from '@/lib/bachs';

/* ------------------------------------------------------------------ */
/* Personal Bachs virtual accounts (one NGN number per user)           */
/*                                                                     */
/* Bachs only issues one number per Bachs account, so each user gets   */
/* their own Bachs *connected account* (Connect, `recipient` persona   */
/* with virtual_accounts + payouts + transfers). Bachs checks the      */
/* user's name against their BVN before the number is issued.          */
/*                                                                     */
/* Money flow:                                                         */
/*   transfer → user's number → lands in the user's Bachs balance      */
/*   → webhook collection.succeeded (event.account = acct_…)           */
/*   → we credit the user's wallet (exactly once, by charge id)        */
/*   → we move the balance to the platform (POST /v1/transfers, self)  */
/*                                                                     */
/* The BVN is sent straight to Bachs and is never stored here.         */
/* ------------------------------------------------------------------ */

export const VA_AUTO_CREDIT_MAX = 5_000_000; // NGN — Bachs holds larger deposits for its own review
const MAX_KYC_TRIES = 6;
const SYNC_EVERY_MS = 30_000; // re-check a pending account at most this often
const SWEEP_RETRY_MS = 10 * 60_000;

const K = { enabled: 'bachs_va_enabled' };

export type VaStatus = 'none' | 'pending' | 'action_required' | 'active' | 'restricted';

type AccountRow = {
  id: number;
  username: string;
  mode: BachsMode;
  account_id: string;
  person_id: string | null;
  status: VaStatus;
  note: string | null;
  first_name: string | null;
  last_name: string | null;
  account_number: string | null;
  account_name: string | null;
  bank_name: string | null;
  bank_code: string | null;
  va_id: string | null;
  kyc_tries: number;
  last_checked_ms: number | null;
  needs_sweep: number;
  last_sweep_ms: number | null;
  sweep_error: string | null;
  swept_total: string | number;
};

/* ------------------------------ tables ------------------------------ */

let ensured = false;
async function ensureTables() {
  if (ensured) return;
  await execute(`CREATE TABLE IF NOT EXISTS \`bachs_user_accounts\` (
    \`id\` INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
    \`username\` VARCHAR(191) NOT NULL,
    \`mode\` VARCHAR(10) NOT NULL,
    \`account_id\` VARCHAR(80) NOT NULL,
    \`person_id\` VARCHAR(80) NULL,
    \`status\` VARCHAR(20) NOT NULL DEFAULT 'pending',
    \`note\` VARCHAR(255) NULL,
    \`first_name\` VARCHAR(80) NULL,
    \`last_name\` VARCHAR(80) NULL,
    \`account_number\` VARCHAR(20) NULL,
    \`account_name\` VARCHAR(191) NULL,
    \`bank_name\` VARCHAR(120) NULL,
    \`bank_code\` VARCHAR(12) NULL,
    \`va_id\` VARCHAR(80) NULL,
    \`kyc_tries\` INT NOT NULL DEFAULT 0,
    \`last_checked_ms\` BIGINT NULL,
    \`needs_sweep\` TINYINT NOT NULL DEFAULT 0,
    \`last_sweep_ms\` BIGINT NULL,
    \`sweep_error\` VARCHAR(255) NULL,
    \`swept_total\` DECIMAL(16,2) NOT NULL DEFAULT 0,
    \`created_at\` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    \`updated_at\` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    UNIQUE KEY \`uq_user_mode\` (\`username\`, \`mode\`),
    UNIQUE KEY \`uq_account\` (\`account_id\`),
    KEY \`idx_sweep\` (\`needs_sweep\`)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
  await execute(`CREATE TABLE IF NOT EXISTS \`bachs_va_deposits\` (
    \`id\` INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
    \`charge_id\` VARCHAR(80) NOT NULL,
    \`event_id\` VARCHAR(80) NULL,
    \`account_id\` VARCHAR(80) NULL,
    \`mode\` VARCHAR(10) NOT NULL DEFAULT 'live',
    \`amount\` DECIMAL(14,2) NOT NULL,
    \`currency\` VARCHAR(5) NOT NULL DEFAULT 'NGN',
    \`sender_name\` VARCHAR(191) NULL,
    \`sender_bank\` VARCHAR(191) NULL,
    \`sender_account\` VARCHAR(30) NULL,
    \`narration\` VARCHAR(255) NULL,
    \`session_id\` VARCHAR(80) NULL,
    \`status\` VARCHAR(12) NOT NULL DEFAULT 'review',
    \`reason\` VARCHAR(191) NULL,
    \`username\` VARCHAR(191) NULL,
    \`fund_code\` VARCHAR(40) NULL,
    \`resolved_by\` VARCHAR(191) NULL,
    \`resolved_at\` DATETIME NULL,
    \`created_at\` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    UNIQUE KEY \`uq_charge\` (\`charge_id\`),
    KEY \`idx_status\` (\`status\`, \`created_at\`)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
  try {
    // tables created by the earlier shared-number version have no account_id
    await execute(`ALTER TABLE bachs_va_deposits ADD COLUMN \`account_id\` VARCHAR(80) NULL AFTER \`event_id\``);
  } catch {
    /* already there */
  }
  ensured = true;
}

/* ------------------------------ helpers ----------------------------- */

const sqlNow = () => new Date().toISOString().slice(0, 19).replace('T', ' ');
const money = (n: number) => (Math.round(n * 100) / 100).toFixed(2);

async function setSetting(k: string, v: string) {
  await execute(`INSERT INTO app_settings (k, v) VALUES (?, ?) ON DUPLICATE KEY UPDATE v = VALUES(v)`, [k, v]);
}

/** The feature switch + whether Bachs is set up enough to run it */
export async function getVirtualAccountSettings() {
  const cfg = await getBachsConfig(); // also makes sure app_settings exists
  const row = await queryRow<{ v: string }>(`SELECT v FROM app_settings WHERE k = ?`, [K.enabled]);
  const enabled = row?.v === '1';
  return { enabled, mode: cfg.mode, live: enabled && !!cfg.secretKey && !!cfg.webhookSecret };
}

export async function setVirtualAccountEnabled(on: boolean) {
  const cfg = await getBachsConfig();
  if (on && (!cfg.secretKey || !cfg.webhookSecret)) throw new Error('Save the Bachs secret key and webhook secret first.');
  await setSetting(K.enabled, on ? '1' : '0');
}

async function rowByUser(username: string, mode: BachsMode) {
  await ensureTables();
  return queryRow<AccountRow>(`SELECT * FROM bachs_user_accounts WHERE username = ? AND mode = ? LIMIT 1`, [username, mode]);
}
async function rowByAccount(accountId: string) {
  await ensureTables();
  return queryRow<AccountRow>(`SELECT * FROM bachs_user_accounts WHERE account_id = ? LIMIT 1`, [accountId]);
}
async function patchRow(id: number, fields: Record<string, any>) {
  const keys = Object.keys(fields);
  if (!keys.length) return;
  await execute(`UPDATE bachs_user_accounts SET ${keys.map((k) => `\`${k}\` = ?`).join(', ')} WHERE id = ?`, [...keys.map((k) => fields[k]), id]);
}

/** Find a person id anywhere Bachs may put it in an account/update response */
function findPersonId(obj: any): string | null {
  const lists = [obj?.persons, obj?.fields?.persons, obj?.requirements?.persons, obj?.data?.persons];
  for (const l of lists) {
    const list = Array.isArray(l) ? l : Array.isArray(l?.items) ? l.items : null;
    const p = list?.find((x: any) => x?.id && (x?.relationship?.representative ?? true));
    if (p?.id) return String(p.id);
  }
  return null;
}

/** Human message for rejected identity fields (BVN / name / DOB), if any */
function identityProblem(obj: any): string | null {
  const errs: any[] = [...(obj?.requirements?.errors || []), ...(obj?.errors || []), ...(obj?.body?.errors || [])];
  const mine = errs.filter((e) => /person|bvn|first_name|last_name|dob|phone|address|id_number/i.test(String(e?.field || '')));
  if (!mine.length) return null;
  const e = mine[0];
  const f = String(e.field || '');
  const what = /bvn|id_number/i.test(f) ? 'BVN' : /first_name|last_name/i.test(f) ? 'name' : /dob/i.test(f) ? 'date of birth' : /phone/i.test(f) ? 'phone number' : /address/i.test(f) ? 'address' : 'details';
  const reason = String(e.reason || e.message || e.code || '').trim();
  return `Bachs could not verify your ${what}${reason ? `: ${reason}` : '.'} Check that your name and date of birth are exactly as on your BVN.`;
}

const restrictionNote = (cap: any) => {
  const d = Array.isArray(cap?.status_details) ? cap.status_details[0] : null;
  return d ? String(d.message || d.resolution || d.code || '').slice(0, 250) : 'Bachs restricted this account.';
};

/** Mirror an issued number into the `virtualaccounts` table so Admin → Virtual Accounts lists it (sandbox ones show bank "Sandbox Test Bank") */
async function mirrorToAdminList(row: AccountRow, email: string) {
  if (!row.account_number) return;
  try {
    const exists = await queryRow<{ id: number }>(`SELECT id FROM virtualaccounts WHERE accountreference = ? LIMIT 1`, [row.account_id]);
    if (exists) return;
    await execute(
      `INSERT INTO virtualaccounts (username, email, accountreference, reservationreference, accountnumber, accountname, bankname, date)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [row.username, email || null, row.account_id, row.va_id || null, row.account_number, row.account_name || row.username, row.bank_name || 'Bachs', sqlNow()]
    );
  } catch (e) {
    console.warn('[Bachs VA] could not add to the admin list', e);
  }
}

/** Add any issued personal numbers missing from the admin list (run when Admin → Virtual Accounts loads) */
export async function syncVirtualAccountsToAdminList() {
  await ensureTables();
  const missing = await query<AccountRow & { email: string | null }>(
    `SELECT b.*, u.email FROM bachs_user_accounts b
       LEFT JOIN users u ON CONVERT(u.username USING utf8mb4) = CONVERT(b.username USING utf8mb4)
      WHERE b.status = 'active' AND b.account_number IS NOT NULL AND b.account_number <> ''
        AND NOT EXISTS (SELECT 1 FROM virtualaccounts va WHERE CONVERT(va.accountreference USING utf8mb4) = CONVERT(b.account_id USING utf8mb4))
      LIMIT 200`
  );
  for (const r of missing) await mirrorToAdminList(r, r.email || '');
  return missing.length;
}

/* --------------------------- issuing numbers ------------------------ */

/** Ask Bachs for the account's number (idempotent: returns the same one every time) */
async function issueNumber(row: AccountRow): Promise<AccountRow> {
  const cfg = await getBachsConfig();
  const v = await bachsRequest<any>(cfg, '/v1/virtual-accounts', {
    method: 'POST',
    accountId: row.account_id,
    idempotencyKey: `va-${cfg.mode}-${row.account_id}`,
    body: { currency: 'NGN' },
  });
  if (!v?.account_number) throw new BachsError('Bachs did not return an account number.', 502);
  const fields = {
    status: 'active',
    note: null,
    account_number: String(v.account_number).slice(0, 20),
    account_name: String(v.account_name || '').slice(0, 191),
    bank_name: String(v.bank_name || '').slice(0, 120),
    bank_code: String(v.bank_code || '').slice(0, 12),
    va_id: String(v.id || '').slice(0, 80) || null,
    last_checked_ms: Date.now(),
  };
  await patchRow(row.id, fields);
  const next = { ...row, ...fields } as AccountRow;
  const u = await queryRow<{ email: string }>(`SELECT email FROM users WHERE username = ? LIMIT 1`, [row.username]);
  await mirrorToAdminList(next, u?.email || '');
  return next;
}

/** Re-read the connected account at Bachs and move our row forward */
async function syncAccount(row: AccountRow): Promise<AccountRow> {
  const cfg = await getBachsConfig();
  await patchRow(row.id, { last_checked_ms: Date.now() });
  const acct = await bachsRequest<any>(cfg, `/v1/accounts/${encodeURIComponent(row.account_id)}`);
  const cap = acct?.capabilities?.virtual_accounts;
  const capStatus = String(cap?.status || '');

  if (capStatus === 'active') {
    try {
      return await issueNumber(row);
    } catch (e: any) {
      console.warn('[Bachs VA] issue failed', row.account_id, e?.message);
      return row;
    }
  }
  const problem = identityProblem(acct);
  if (problem) {
    await patchRow(row.id, { status: 'action_required', note: problem.slice(0, 255) });
    return { ...row, status: 'action_required', note: problem };
  }
  if (capStatus === 'restricted' || capStatus === 'unsupported') {
    const note = restrictionNote(cap);
    await patchRow(row.id, { status: 'restricted', note });
    return { ...row, status: 'restricted', note };
  }
  return row;
}

/* ------------------------------ users ------------------------------- */

/** What a user sees on the Deposit page */
export async function getUserVirtualAccountView(username: string) {
  const s = await getVirtualAccountSettings();
  if (!s.live) return { enabled: false as const };
  let row = await rowByUser(username, s.mode);

  // pending → re-check Bachs now and then (the capability.updated webhook usually beats us to it)
  if (row && (row.status === 'pending' || (row.status === 'active' && !row.account_number)) && Date.now() - Number(row.last_checked_ms || 0) > SYNC_EVERY_MS) {
    row = await syncAccount(row).catch((e) => {
      console.warn('[Bachs VA] sync failed', e?.message);
      return row!;
    });
  }

  const u = await queryRow<{ firstname: string | null; lastname: string | null; phone: string | null }>(
    `SELECT firstname, lastname, phone FROM users WHERE username = ? LIMIT 1`,
    [username]
  );
  const status: VaStatus = row ? row.status : 'none';
  return {
    enabled: true as const,
    sandbox: s.mode === 'sandbox',
    status,
    note: row?.note || null,
    triesLeft: Math.max(0, MAX_KYC_TRIES - Number(row?.kyc_tries || 0)),
    account:
      row?.status === 'active' && row.account_number
        ? { accountNumber: row.account_number, accountName: row.account_name || '', bankName: row.bank_name || '' }
        : null,
    prefill: {
      firstName: row?.first_name || u?.firstname || '',
      lastName: row?.last_name || u?.lastname || '',
      phone: u?.phone || '',
    },
    maxAuto: VA_AUTO_CREDIT_MAX,
  };
}

/** Required: first name, last name, BVN. Everything else is optional ('' = not given). */
export type KycInput = {
  firstName: string;
  lastName: string;
  dob: string;
  phone: string;
  bvn: string;
  address: string;
  city: string;
  state: string;
};

function cleanKyc(input: any): KycInput {
  const name = (v: any, label: string) => {
    const s = String(v || '').trim().replace(/\s+/g, ' ');
    if (!/^[A-Za-z][A-Za-z' \-]{1,49}$/.test(s)) throw new Error(`Enter your ${label} as it appears on your BVN.`);
    return s;
  };
  const firstName = name(input?.firstName, 'first name');
  const lastName = name(input?.lastName, 'last name');

  const bvn = String(input?.bvn || '').replace(/\D/g, '');
  if (!/^\d{11}$/.test(bvn)) throw new Error('Your BVN is 11 digits. Dial *565*0# to get it.');

  // optional — checked only when given
  const dob = String(input?.dob || '').trim();
  if (dob) {
    const d = /^\d{4}-\d{2}-\d{2}$/.test(dob) ? new Date(`${dob}T00:00:00Z`) : null;
    if (!d || Number.isNaN(d.getTime())) throw new Error('That date of birth is not valid.');
    const age = (Date.now() - d.getTime()) / (365.25 * 24 * 3600 * 1000);
    if (age < 18 || age > 110) throw new Error('You must be 18 or older to get a personal account.');
  }

  let phone = String(input?.phone || '').replace(/[\s\-()]/g, '');
  if (phone) {
    if (/^0\d{10}$/.test(phone)) phone = `+234${phone.slice(1)}`;
    else if (/^234\d{10}$/.test(phone)) phone = `+${phone}`;
    if (!/^\+234\d{10}$/.test(phone)) phone = ''; // optional: drop an unusable number rather than block the request
  }

  const text = (v: any) => String(v || '').trim().replace(/\s+/g, ' ').slice(0, 120);
  return { firstName, lastName, dob, phone, bvn, address: text(input?.address), city: text(input?.city), state: text(input?.state) };
}

/**
 * Create (or fix) the user's connected account with their own identity details, then try
 * to issue the number straight away. Throws an Error with a message the user can read.
 */
export async function requestUserVirtualAccount(username: string, raw: any) {
  const s = await getVirtualAccountSettings();
  if (!s.live) throw new Error('Personal accounts are not available right now.');
  const kyc = cleanKyc(raw);
  const cfg = await getBachsConfig();
  const user = await queryRow<{ email: string }>(`SELECT email FROM users WHERE username = ? LIMIT 1`, [username]);
  if (!user?.email) throw new Error('Add an email address to your profile first.');

  let row = await rowByUser(username, s.mode);
  if (row?.status === 'active' && row.account_number) throw new Error('You already have a personal account.');
  if (row && row.kyc_tries >= MAX_KYC_TRIES) throw new Error('Too many attempts. Please contact support to finish setting up your account.');

  try {
    // 1. the connected account (one per user per mode; the idempotency key makes a retry safe)
    if (!row) {
      const acct = await bachsRequest<any>(cfg, '/v1/accounts', {
        method: 'POST',
        // new key when the email changes, so a retry after fixing it isn't answered with the old (failed) response
        idempotencyKey: `acct-${cfg.mode}-${username}-${crypto.createHash('sha256').update(user.email.toLowerCase()).digest('hex').slice(0, 12)}`,
        body: {
          contact_email: user.email,
          display_name: `${kyc.firstName} ${kyc.lastName}`.slice(0, 60),
          country: 'NG',
          entity_type: 'individual',
          configuration: {
            recipient: {
              capabilities: {
                virtual_accounts: { requested: true },
                payouts: { requested: true },
                transfers: { requested: true },
              },
            },
          },
        },
      });
      const accountId = String(acct?.id || '');
      if (!/^acct_/.test(accountId)) throw new BachsError('Bachs did not return an account id.', 502);
      await execute(
        `INSERT INTO bachs_user_accounts (username, mode, account_id, status) VALUES (?, ?, ?, 'pending')
         ON DUPLICATE KEY UPDATE account_id = VALUES(account_id)`,
        [username, cfg.mode, accountId]
      );
      row = (await rowByUser(username, cfg.mode))!;
      // NGN balance for deposits (new accounts only hold USD)
      await bachsRequest(cfg, `/v1/accounts/${encodeURIComponent(accountId)}`, { method: 'POST', body: { balance_currencies: { NGN: true } } }).catch((e) =>
        console.warn('[Bachs VA] balance_currencies', accountId, e?.message)
      );
    }

    await patchRow(row.id, { kyc_tries: Number(row.kyc_tries || 0) + 1, first_name: kyc.firstName, last_name: kyc.lastName });

    // 2. the representative: the user themself, with their BVN (sent to Bachs only)
    const person = {
      ...(row.person_id ? { id: row.person_id } : {}),
      first_name: kyc.firstName,
      last_name: kyc.lastName,
      ...(kyc.dob ? { dob: kyc.dob } : {}),
      email: user.email,
      ...(kyc.phone ? { phone: kyc.phone } : {}),
      ...(kyc.address || kyc.city || kyc.state
        ? {
            address: {
              ...(kyc.address ? { line1: kyc.address } : {}),
              ...(kyc.city ? { city: kyc.city } : {}),
              ...(kyc.state ? { state: kyc.state } : {}),
              country: 'NG',
            },
          }
        : {}),
      id_numbers: [{ type: 'bvn', value: kyc.bvn, issuing_country: 'NG' }],
      relationship: { representative: true },
    };
    let updated: any;
    try {
      updated = await bachsRequest<any>(cfg, `/v1/accounts/${encodeURIComponent(row.account_id)}`, { method: 'POST', body: { fields: { persons: [person] } } });
    } catch (e: any) {
      if (e instanceof BachsError && e.upstream === 400 && e.body) {
        const msg = identityProblem(e) || identityProblem(e.body) || e.message;
        await patchRow(row.id, { status: 'action_required', note: String(msg).slice(0, 255) });
        throw new Error(msg);
      }
      throw e;
    }
    const pid = findPersonId(updated);
    await patchRow(row.id, { status: 'pending', note: null, ...(pid ? { person_id: pid } : {}) });
    row = { ...row, status: 'pending', note: null, person_id: pid || row.person_id };

    // 3. number now if Bachs already verified (sandbox: instant), else the webhook / next visit issues it
    const submitted = row;
    row = await syncAccount(submitted).catch((e) => {
      console.warn('[Bachs VA] sync after submit failed', e?.message);
      return submitted;
    });
    if (row.status === 'action_required') throw new Error(row.note || 'Bachs could not verify your details.');
    return getUserVirtualAccountView(username);
  } catch (e: any) {
    if (e instanceof BachsError) {
      console.error('[Bachs VA] request failed', username, e.upstream, e.code, e.message);
      const code = String(e.code || '').toLowerCase();
      if (e.upstream === 403) throw new Error('Personal accounts are not available right now. Please try again later.');
      if (e.upstream === 409) throw new Error('We are still saving your last attempt. Wait a few seconds and try again.');
      if (code === 'email_not_persons_own')
        throw new Error(
          'Bachs needs your own personal email address. Work/company emails, addresses with a "+" in them, and the business owner\'s email are not accepted. Change your email in Profile and try again.'
        );
      if (code === 'capability_configuration_mismatch' || code === 'unknown_capability' || code === 'invalid_configuration')
        throw new Error('Personal accounts are not set up correctly on our side yet. Please try again later.');
      throw new Error(e.status >= 500 ? 'Bachs is not responding. Please try again in a few minutes.' : e.message);
    }
    throw e;
  }
}

/* ------------------------------ webhooks ---------------------------- */

const accountOf = (event: any) => String(event?.account || event?.data?.account || '') || null;

/** capability.updated / account.updated for a connected account */
export async function handleAccountEvent(event: any): Promise<string> {
  const accountId = accountOf(event);
  if (!accountId) return 'no_account';
  const row = await rowByAccount(accountId);
  if (!row) return 'unknown_account';
  const d = event?.data || {};
  if (event?.type === 'capability.updated' && d.capability && d.capability !== 'virtual_accounts') {
    return 'ignored_capability';
  }
  if (event?.type === 'capability.updated' && d.status === 'active') {
    await issueNumber(row);
    return 'issued';
  }
  const next = await syncAccount(row);
  return next.status;
}

export type VaCreditResult =
  | { status: 'credited'; username: string; email: string; firstname: string; amount: number; balanceAfter: number; reference: string }
  | { status: 'already' | 'not_found' | 'user_not_found' };

/** Credit one stored deposit to a user, exactly once (row lock + status guard) */
async function creditDepositRow(depositId: number, username: string, reason: string, resolvedBy: string | null): Promise<VaCreditResult> {
  return withTransaction(async (conn) => {
    const [drows]: any = await conn.execute(`SELECT * FROM bachs_va_deposits WHERE id = ? FOR UPDATE`, [depositId]);
    const dep = drows?.[0];
    if (!dep) return { status: 'not_found' };
    if (dep.status === 'credited') return { status: 'already' };

    const [urows]: any = await conn.execute(`SELECT username, email, firstname, funds FROM users WHERE username = ? LIMIT 1 FOR UPDATE`, [username]);
    const user = urows?.[0];
    if (!user) return { status: 'user_not_found' };

    const amount = Number(dep.amount);
    const before = Number(user.funds || 0);
    const after = before + amount;
    const now = sqlNow();
    const code = `VA${dep.id}_${Date.now().toString(36)}`.slice(0, 40);

    await conn.execute(
      `INSERT INTO fundwallet (code, username, email, amount, fee, settlement, responseCode, channel, status, trxid, initiatedfrom, message, currency, balancebefore, balanceafter, date)
       VALUES (?, ?, ?, ?, '0', ?, ?, 'Virtual Account', 'successful', ?, 'Bachs', ?, 'NGN', ?, ?, ?)`,
      [
        code,
        user.username,
        user.email || '',
        String(amount),
        String(amount),
        String(dep.session_id || '').slice(0, 100),
        String(dep.charge_id).slice(0, 50),
        `Bank transfer${dep.sender_name ? ` from ${String(dep.sender_name).slice(0, 80)}` : ''} (${reason})`.slice(0, 300),
        String(before),
        String(after),
        now,
      ]
    );
    await conn.execute(`UPDATE users SET funds = funds + ? WHERE username = ?`, [amount, user.username]);
    await conn.execute(
      `INSERT INTO userearnings (username, type, amount, description, is_read, reference, time, date)
       VALUES (?, 'Deposit', ?, 'Wallet deposit via bank transfer', 0, ?, ?, ?)`,
      [user.username, String(amount), getRandAlphanumeric(30), new Date().toTimeString().slice(0, 8), now]
    );
    await conn.execute(
      `UPDATE bachs_va_deposits SET status = 'credited', username = ?, fund_code = ?, reason = ?, resolved_by = ?, resolved_at = ? WHERE id = ?`,
      [user.username, code, reason.slice(0, 191), resolvedBy, now, dep.id]
    );
    return { status: 'credited', username: String(user.username), email: String(user.email || ''), firstname: String(user.firstname || ''), amount, balanceAfter: after, reference: code };
  });
}

/**
 * collection.succeeded for a deposit into a user's personal number (no checkout).
 * Safe on redelivery: the charge id is unique, a repeat is ignored.
 */
export async function handleVirtualAccountDeposit(event: any): Promise<{ result: string; credit?: VaCreditResult }> {
  await ensureTables();
  const d = event?.data || {};
  const bt = d.payment_method_details?.bank_transfer || {};
  const chargeId = String(d.charge_id || d.id || '');
  if (!chargeId) return { result: 'no_charge_id' };

  const cfg = await getBachsConfig();
  const accountId = accountOf(event);
  const currency = String(d.currency || 'NGN').toUpperCase();
  const amount = Number(d.amount);

  const ins = await execute(
    `INSERT IGNORE INTO bachs_va_deposits (charge_id, event_id, account_id, mode, amount, currency, sender_name, sender_bank, sender_account, narration, session_id, status, reason)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'review', 'Waiting for a match')`,
    [
      chargeId.slice(0, 80),
      String(event?.id || '').slice(0, 80) || null,
      accountId ? accountId.slice(0, 80) : null,
      cfg.mode,
      Number.isFinite(amount) ? amount : 0,
      currency.slice(0, 5),
      bt.sender_name ? String(bt.sender_name).slice(0, 191) : null,
      bt.sender_bank ? String(bt.sender_bank).slice(0, 191) : null,
      bt.sender_account_number ? String(bt.sender_account_number).replace(/\D/g, '').slice(0, 30) || null : null,
      bt.narration ? String(bt.narration).slice(0, 255) : null,
      bt.session_id ? String(bt.session_id).slice(0, 80) : null,
    ]
  );
  if (!ins.affectedRows) return { result: 'duplicate' };
  const depositId = Number(ins.insertId);
  const flag = (reason: string) => execute(`UPDATE bachs_va_deposits SET reason = ? WHERE id = ?`, [reason, depositId]);

  const owner = accountId ? await rowByAccount(accountId) : null;
  if (owner) {
    await patchRow(owner.id, { needs_sweep: 1 });
    await execute(`UPDATE bachs_va_deposits SET username = ? WHERE id = ?`, [owner.username, depositId]);
  }

  if (!owner) {
    await flag(accountId ? `Bachs account ${accountId} is not linked to a user` : 'Deposit into the business account (no personal number)');
    return { result: 'review' };
  }
  if (currency !== 'NGN' || !(amount > 0)) {
    await flag('Not an NGN amount');
    return { result: 'review' };
  }
  if (amount > VA_AUTO_CREDIT_MAX) {
    await flag(`Over ₦${VA_AUTO_CREDIT_MAX.toLocaleString()} — check it reached the Bachs balance before crediting`);
    return { result: 'review' };
  }

  const credit = await creditDepositRow(depositId, owner.username, 'personal account', null);
  await sweepAccount(owner.account_id).catch(() => {});
  return { result: credit.status, credit };
}

/* ------------------------------ sweeping ---------------------------- */

/**
 * Move a connected account's available NGN to the platform balance.
 * Never moves more than is there (Bachs refuses below zero), so retries are harmless.
 */
export async function sweepAccount(accountId: string): Promise<{ moved: number; error?: string }> {
  const row = await rowByAccount(accountId);
  if (!row) return { moved: 0, error: 'unknown account' };
  const cfg = await getBachsConfig();
  await patchRow(row.id, { last_sweep_ms: Date.now() });
  try {
    const bal = await bachsRequest<any>(cfg, '/v1/balances', { accountId });
    const ngn = (bal?.balances || []).find((b: any) => String(b?.currency).toUpperCase() === 'NGN');
    const available = Math.floor(Number(ngn?.available_balance || 0) * 100) / 100;
    const pending = Number(ngn?.pending_balance || 0);
    let moved = 0;
    if (available > 0) {
      await bachsRequest(cfg, '/v1/transfers', {
        method: 'POST',
        accountId,
        idempotencyKey: `sweep-${accountId}-${money(available)}-${Math.floor(Date.now() / 60_000)}`,
        body: { destination: 'self', amount: money(available), currency: 'NGN', description: 'Wallet deposit sweep', metadata: { username: row.username } },
      });
      moved = available;
    }
    await execute(`UPDATE bachs_user_accounts SET needs_sweep = ?, sweep_error = NULL, swept_total = swept_total + ? WHERE id = ?`, [pending > 0 ? 1 : 0, moved, row.id]);
    return { moved };
  } catch (e: any) {
    const msg = String(e?.message || 'sweep failed').slice(0, 250);
    await patchRow(row.id, { needs_sweep: 1, sweep_error: msg });
    console.warn('[Bachs VA] sweep failed', accountId, msg);
    return { moved: 0, error: msg };
  }
}

/** Retry accounts that still hold money (called from webhooks and the admin page) */
export async function sweepPending(limit = 3, force = false) {
  await ensureTables();
  const cutoff = Date.now() - (force ? 0 : SWEEP_RETRY_MS);
  const rows = await query<{ account_id: string }>(
    `SELECT account_id FROM bachs_user_accounts WHERE needs_sweep = 1 AND (last_sweep_ms IS NULL OR last_sweep_ms < ?) ORDER BY last_sweep_ms ASC LIMIT ${Math.min(Math.max(limit, 1), 50)}`,
    [cutoff]
  );
  let moved = 0;
  let failed = 0;
  for (const r of rows) {
    const out = await sweepAccount(r.account_id);
    moved += out.moved;
    if (out.error) failed++;
  }
  return { checked: rows.length, moved, failed };
}

/* ------------------------------ admin ------------------------------- */

export async function getAdminVirtualAccountOverview() {
  const s = await getVirtualAccountSettings();
  await ensureTables();
  const counts = await query<{ status: string; n: number }>(`SELECT status, COUNT(*) AS n FROM bachs_user_accounts WHERE mode = ? GROUP BY status`, [s.mode]);
  const sweep = await queryRow<{ n: number; total: string | null }>(
    `SELECT SUM(needs_sweep = 1) AS n, SUM(swept_total) AS total FROM bachs_user_accounts WHERE mode = ?`,
    [s.mode]
  );
  const lastError = await queryRow<{ sweep_error: string }>(
    `SELECT sweep_error FROM bachs_user_accounts WHERE mode = ? AND needs_sweep = 1 AND sweep_error IS NOT NULL ORDER BY last_sweep_ms DESC LIMIT 1`,
    [s.mode]
  );
  return {
    enabled: s.enabled,
    live: s.live,
    sandbox: s.mode === 'sandbox',
    counts: Object.fromEntries(counts.map((c) => [c.status, Number(c.n)])) as Partial<Record<VaStatus, number>>,
    toReview: await countDepositsToReview(),
    unswept: Number(sweep?.n || 0),
    sweptTotal: Number(sweep?.total || 0),
    sweepError: lastError?.sweep_error || null,
  };
}

export async function listVirtualAccountDeposits(opts: { status?: string; search?: string; page?: number; limit?: number }) {
  await ensureTables();
  const limit = Math.min(Math.max(Number(opts.limit) || 20, 1), 100);
  const page = Math.max(Number(opts.page) || 1, 1);
  const where: string[] = [];
  const params: any[] = [];
  if (opts.status && opts.status !== 'all') {
    where.push('status = ?');
    params.push(opts.status);
  }
  if (opts.search) {
    where.push('(sender_name LIKE ? OR narration LIKE ? OR sender_account LIKE ? OR username LIKE ? OR charge_id LIKE ? OR account_id LIKE ?)');
    const q = `%${opts.search}%`;
    params.push(q, q, q, q, q, q);
  }
  const w = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const rows = await query<any>(
    `SELECT id, charge_id, account_id, mode, amount, currency, sender_name, sender_bank, sender_account, narration, session_id, status, reason, username, fund_code, resolved_by, resolved_at, created_at
       FROM bachs_va_deposits ${w} ORDER BY created_at DESC LIMIT ${limit} OFFSET ${(page - 1) * limit}`,
    params
  );
  const totalRow = await queryRow<{ n: number }>(`SELECT COUNT(*) AS n FROM bachs_va_deposits ${w}`, params);
  const counts = await query<{ status: string; n: number }>(`SELECT status, COUNT(*) AS n FROM bachs_va_deposits GROUP BY status`);
  return {
    deposits: rows.map((r) => ({ ...r, amount: Number(r.amount) })),
    pagination: { page, limit, total: Number(totalRow?.n || 0), totalPages: Math.max(1, Math.ceil(Number(totalRow?.n || 0) / limit)) },
    counts: Object.fromEntries(counts.map((c) => [c.status, Number(c.n)])),
  };
}

export async function countDepositsToReview() {
  await ensureTables();
  const r = await queryRow<{ n: number }>(`SELECT COUNT(*) AS n FROM bachs_va_deposits WHERE status = 'review'`);
  return Number(r?.n || 0);
}

/** Admin credits a deposit in review (defaults to the account's owner) */
export async function assignVirtualAccountDeposit(id: number, username: string, admin: string) {
  await ensureTables();
  const dep = await queryRow<any>(`SELECT id, status, account_id FROM bachs_va_deposits WHERE id = ?`, [id]);
  if (!dep) throw new Error('Deposit not found.');
  if (dep.status !== 'review') throw new Error(dep.status === 'credited' ? 'This deposit was already credited.' : 'This deposit is not waiting for review.');
  const credit = await creditDepositRow(id, username.trim(), `credited by @${admin}`, admin);
  if (credit.status === 'user_not_found') throw new Error('No user with that username.');
  if (credit.status === 'already') throw new Error('This deposit was already credited.');
  if (credit.status !== 'credited') throw new Error('Deposit not found.');
  if (dep.account_id) await sweepAccount(dep.account_id).catch(() => {});
  return credit;
}

export async function ignoreVirtualAccountDeposit(id: number, admin: string, note: string) {
  await ensureTables();
  const r = await execute(
    `UPDATE bachs_va_deposits SET status = 'ignored', reason = ?, resolved_by = ?, resolved_at = ? WHERE id = ? AND status = 'review'`,
    [(note || 'Marked as not a wallet deposit').slice(0, 191), admin, sqlNow(), id]
  );
  if (!r.affectedRows) throw new Error('This deposit is not waiting for review.');
}
