import { execute, query, queryRow, withTransaction } from '@/lib/db';

/* ------------------------------------------------------------------ */
/* Manual deposits: the user pays into the bank account the admin set, */
/* uploads the slip, and an admin approves (wallet credited) or        */
/* rejects it. Admin can switch the option on/off.                     */
/* ------------------------------------------------------------------ */

export const MIN_MANUAL_DEPOSIT = 500;
export const MAX_RECEIPT_BYTES = 5 * 1024 * 1024;

export interface ManualDepositSettings {
  enabled: boolean;
  bankName: string;
  accountName: string;
  accountNumber: string;
  note: string;
}

const DEFAULTS: ManualDepositSettings = { enabled: false, bankName: '', accountName: '', accountNumber: '', note: '' };

export class ManualDepositError extends Error {
  status: number;
  constructor(message: string, status = 400) {
    super(message);
    this.status = status;
  }
}

let ensured = false;
async function ensureTables() {
  if (ensured) return;
  await execute(`CREATE TABLE IF NOT EXISTS \`app_settings\` (
    \`k\` VARCHAR(60) PRIMARY KEY,
    \`v\` VARCHAR(255) NOT NULL,
    \`updated_at\` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
  await execute(`CREATE TABLE IF NOT EXISTS \`manual_deposits\` (
    \`id\` INT AUTO_INCREMENT PRIMARY KEY,
    \`ref\` VARCHAR(24) NOT NULL,
    \`user_id\` INT NOT NULL,
    \`username\` VARCHAR(100) NOT NULL,
    \`amount\` DECIMAL(14,2) NOT NULL,
    \`sender_name\` VARCHAR(150) NOT NULL,
    \`receipt\` MEDIUMBLOB NOT NULL,
    \`receipt_mime\` VARCHAR(40) NOT NULL,
    \`status\` VARCHAR(12) NOT NULL DEFAULT 'pending',
    \`credited_amount\` DECIMAL(14,2) NULL,
    \`admin_note\` VARCHAR(255) NULL,
    \`reviewed_by\` VARCHAR(100) NULL,
    \`reviewed_at\` DATETIME NULL,
    \`created_at\` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    UNIQUE KEY \`uq_manual_ref\` (\`ref\`),
    INDEX \`idx_manual_user\` (\`user_id\`),
    INDEX \`idx_manual_status\` (\`status\`)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
  ensured = true;
}

const clean = (v: unknown, max: number) => String(v ?? '').replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, max);
const round2 = (n: number) => Math.round(n * 100) / 100;
const nowSql = () => new Date().toISOString().slice(0, 19).replace('T', ' ');
const timeStr = () => new Date().toTimeString().slice(0, 8);

/* ---------------------------- settings ---------------------------- */

export async function getManualSettings(): Promise<ManualDepositSettings> {
  await ensureTables();
  const rows = await query<any>(`SELECT k, v FROM app_settings WHERE k LIKE 'manual_deposit_%'`);
  const m = new Map(rows.map((r: any) => [r.k, String(r.v)]));
  return {
    enabled: m.get('manual_deposit_enabled') === '1',
    bankName: m.get('manual_deposit_bank') ?? DEFAULTS.bankName,
    accountName: m.get('manual_deposit_account_name') ?? DEFAULTS.accountName,
    accountNumber: m.get('manual_deposit_account_number') ?? DEFAULTS.accountNumber,
    note: m.get('manual_deposit_note') ?? DEFAULTS.note,
  };
}

/** Users only see the option when it's on AND the account details are filled in */
export const isManualAvailable = (s: ManualDepositSettings) => s.enabled && !!s.bankName && !!s.accountName && !!s.accountNumber;

export async function saveManualSettings(input: Partial<Record<keyof ManualDepositSettings, unknown>>) {
  await ensureTables();
  const next: ManualDepositSettings = {
    enabled: input.enabled === true || input.enabled === 1 || input.enabled === '1' || input.enabled === 'true',
    bankName: clean(input.bankName, 80),
    accountName: clean(input.accountName, 120),
    accountNumber: clean(input.accountNumber, 20).replace(/\s+/g, ''),
    note: clean(input.note, 250),
  };
  if (next.accountNumber && !/^\d{6,20}$/.test(next.accountNumber)) throw new ManualDepositError('Account number should be digits only (e.g. 10 digits).');
  if (next.enabled && (!next.bankName || !next.accountName || !next.accountNumber)) {
    throw new ManualDepositError('Fill in the bank name, account name and account number before turning manual deposit on.');
  }
  const pairs: [string, string][] = [
    ['manual_deposit_enabled', next.enabled ? '1' : '0'],
    ['manual_deposit_bank', next.bankName],
    ['manual_deposit_account_name', next.accountName],
    ['manual_deposit_account_number', next.accountNumber],
    ['manual_deposit_note', next.note],
  ];
  for (const [k, v] of pairs) {
    await execute(`INSERT INTO app_settings (k, v) VALUES (?, ?) ON DUPLICATE KEY UPDATE v = VALUES(v)`, [k, v]);
  }
  return next;
}

/* ------------------------------ user ------------------------------ */

const SIGNATURES: { mime: string; test: (b: Buffer) => boolean }[] = [
  { mime: 'image/png', test: (b) => b.length > 8 && b[0] === 0x89 && b.toString('ascii', 1, 4) === 'PNG' },
  { mime: 'image/jpeg', test: (b) => b.length > 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff },
  { mime: 'image/webp', test: (b) => b.length > 12 && b.toString('ascii', 0, 4) === 'RIFF' && b.toString('ascii', 8, 12) === 'WEBP' },
  { mime: 'application/pdf', test: (b) => b.length > 5 && b.toString('ascii', 0, 5) === '%PDF-' },
];

export async function submitManualDeposit(user: { userId: number; username: string }, input: { amount?: unknown; senderName?: unknown; receipt?: unknown }) {
  await ensureTables();
  const settings = await getManualSettings();
  if (!isManualAvailable(settings)) throw new ManualDepositError('Manual deposit is not available right now.', 403);

  const amount = round2(Number(input.amount));
  if (!Number.isFinite(amount) || amount < MIN_MANUAL_DEPOSIT) throw new ManualDepositError(`Minimum manual deposit is ₦${MIN_MANUAL_DEPOSIT}.`);
  if (amount > 50_000_000) throw new ManualDepositError('Amount is too large.');
  const senderName = clean(input.senderName, 150);
  if (senderName.length < 2) throw new ManualDepositError("Enter the name on the sender's bank account.");

  const m = /^data:[\w/+.-]+;base64,([A-Za-z0-9+/=\s]+)$/.exec(String(input.receipt || ''));
  if (!m) throw new ManualDepositError('Upload your payment receipt (JPG, PNG, WEBP or PDF).');
  const buf = Buffer.from(m[1], 'base64');
  if (!buf.length) throw new ManualDepositError('The receipt file is empty.');
  if (buf.length > MAX_RECEIPT_BYTES) throw new ManualDepositError('The receipt is too large (max 5 MB).');
  const sig = SIGNATURES.find((s) => s.test(buf));
  if (!sig) throw new ManualDepositError('Receipt must be a JPG, PNG, WEBP or PDF file.');

  const pending = await queryRow<any>(`SELECT COUNT(*) n FROM manual_deposits WHERE user_id = ? AND status = 'pending'`, [user.userId]);
  if (Number(pending?.n) >= 3) throw new ManualDepositError('You already have 3 slips waiting for review. Please wait for them to be checked.', 429);

  const ref = `MDP-${Date.now().toString(36).toUpperCase()}${Math.random().toString(36).slice(2, 5).toUpperCase()}`;
  await execute(
    `INSERT INTO manual_deposits (ref, user_id, username, amount, sender_name, receipt, receipt_mime) VALUES (?, ?, ?, ?, ?, ?, ?)`,
    [ref, user.userId, user.username, amount, senderName, buf, sig.mime]
  );
  return { ref, amount };
}

const toRow = (r: any) => ({
  id: Number(r.id),
  ref: r.ref,
  username: r.username,
  email: r.email ?? undefined,
  amount: Number(r.amount),
  creditedAmount: r.credited_amount !== null && r.credited_amount !== undefined ? Number(r.credited_amount) : null,
  senderName: r.sender_name,
  receiptMime: r.receipt_mime,
  status: r.status as 'pending' | 'approved' | 'rejected',
  adminNote: r.admin_note || null,
  reviewedBy: r.reviewed_by || null,
  reviewedAt: r.reviewed_at ? new Date(r.reviewed_at).toISOString() : null,
  createdAt: new Date(r.created_at).toISOString(),
});

export async function recentManualDeposits(userId: number) {
  await ensureTables();
  const rows = await query<any>(
    `SELECT id, ref, username, amount, credited_amount, sender_name, receipt_mime, status, admin_note, reviewed_at, created_at, NULL AS reviewed_by
       FROM manual_deposits WHERE user_id = ? ORDER BY id DESC LIMIT 10`,
    [userId]
  );
  return rows.map((r: any) => ({ ...toRow(r), reviewedBy: null }));
}

/* ------------------------------ admin ----------------------------- */

export async function listManualDeposits(opts: { status?: string; search?: string; page?: number; limit?: number }) {
  await ensureTables();
  const where: string[] = [];
  const params: any[] = [];
  if (opts.status && ['pending', 'approved', 'rejected'].includes(opts.status)) {
    where.push('d.status = ?');
    params.push(opts.status);
  }
  if (opts.search) {
    const like = `%${opts.search}%`;
    where.push('(d.ref LIKE ? OR d.username LIKE ? OR d.sender_name LIKE ? OR u.email LIKE ?)');
    params.push(like, like, like, like);
  }
  const w = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const limit = Math.min(100, Math.max(5, opts.limit || 25));
  const offset = (Math.max(1, opts.page || 1) - 1) * limit;
  const rows = await query<any>(
    `SELECT d.id, d.ref, d.username, d.amount, d.credited_amount, d.sender_name, d.receipt_mime, d.status, d.admin_note,
            d.reviewed_by, d.reviewed_at, d.created_at, u.email
       FROM manual_deposits d LEFT JOIN users u ON u.id = d.user_id ${w}
      ORDER BY FIELD(d.status, 'pending', 'approved', 'rejected'), d.id DESC
      LIMIT ${limit} OFFSET ${offset}`,
    params
  );
  const total = await queryRow<any>(`SELECT COUNT(*) n FROM manual_deposits d LEFT JOIN users u ON u.id = d.user_id ${w}`, params);
  const counts = await query<any>(`SELECT status, COUNT(*) n, COALESCE(SUM(COALESCE(credited_amount, amount)), 0) s FROM manual_deposits GROUP BY status`);
  const stats = { pending: 0, approved: 0, rejected: 0, approvedAmount: 0, pendingAmount: 0 };
  for (const c of counts) {
    if (c.status in stats) (stats as any)[c.status] = Number(c.n);
    if (c.status === 'approved') stats.approvedAmount = Number(c.s);
    if (c.status === 'pending') stats.pendingAmount = Number(c.s);
  }
  return { deposits: rows.map(toRow), total: Number(total?.n || 0), stats };
}

export async function getReceipt(id: number) {
  await ensureTables();
  const r = await queryRow<any>(`SELECT receipt, receipt_mime FROM manual_deposits WHERE id = ?`, [id]);
  return r ? { mime: String(r.receipt_mime), data: Buffer.from(r.receipt) } : null;
}

/**
 * Approve (credit the wallet) or reject a pending slip. The status change is the lock:
 * only a row still 'pending' can be decided, so a slip can never be credited twice.
 */
export async function reviewManualDeposit(adminName: string, id: number, action: 'approve' | 'reject', opts: { amount?: unknown; note?: unknown }) {
  await ensureTables();
  const note = clean(opts.note, 255) || null;
  if (action === 'reject') {
    if (!note) throw new ManualDepositError('Add a short reason so the user knows why it was rejected.');
    const res = await execute(
      `UPDATE manual_deposits SET status = 'rejected', admin_note = ?, reviewed_by = ?, reviewed_at = NOW() WHERE id = ? AND status = 'pending'`,
      [note, adminName, id]
    );
    if (!res.affectedRows) throw new ManualDepositError('This slip was already reviewed.', 409);
    return;
  }

  return withTransaction(async (conn) => {
    const [rows] = await conn.execute<any[]>(`SELECT * FROM manual_deposits WHERE id = ? FOR UPDATE`, [id]);
    const d = (rows as any[])[0];
    if (!d) throw new ManualDepositError('Slip not found.', 404);
    if (d.status !== 'pending') throw new ManualDepositError('This slip was already reviewed.', 409);

    // admin may correct the amount to what actually arrived in the bank
    const credit = opts.amount !== undefined && opts.amount !== '' && opts.amount !== null ? round2(Number(opts.amount)) : Number(d.amount);
    if (!Number.isFinite(credit) || credit <= 0 || credit > 50_000_000) throw new ManualDepositError('Enter a valid amount to credit.');

    const [urows] = await conn.execute<any[]>(`SELECT id, username, email, funds FROM users WHERE id = ? FOR UPDATE`, [d.user_id]);
    const u = (urows as any[])[0];
    if (!u) throw new ManualDepositError('The user account no longer exists.', 404);
    const before = Number(u.funds || 0);
    const after = round2(before + credit);

    await conn.execute(
      `UPDATE manual_deposits SET status = 'approved', credited_amount = ?, admin_note = ?, reviewed_by = ?, reviewed_at = NOW() WHERE id = ?`,
      [credit, note, adminName, id]
    );
    await conn.execute(`UPDATE users SET funds = funds + ? WHERE id = ?`, [credit, u.id]);
    // keep the wallet history and the Deposits page in step with other deposit types
    await conn.execute(
      `INSERT INTO fundwallet (code, username, email, amount, fee, channel, status, trxid, initiatedfrom, message, currency, balancebefore, balanceafter, date)
       VALUES (?, ?, ?, ?, '0', 'Manual', 'successful', ?, 'manual_slip', ?, 'NGN', ?, ?, ?)`,
      [d.ref, u.username, u.email || '', credit.toFixed(2), d.ref, `Manual bank deposit approved by admin`, before.toFixed(2), after.toFixed(2), nowSql()]
    );
    await conn.execute(
      'INSERT INTO userearnings (username, type, amount, description, is_read, reference, time, date) VALUES (?, ?, ?, ?, 0, ?, ?, ?)',
      [u.username, 'Deposit', credit.toFixed(2), `Manual bank deposit (${d.ref})`, d.ref, timeStr(), nowSql()]
    );
    return { credit, username: u.username };
  });
}
