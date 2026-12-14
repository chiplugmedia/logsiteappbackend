import { execute, query, queryRow, withTransaction } from '@/lib/db';

/* ------------------------------------------------------------------ */
/* Referrals: each user has an invite code (users.code). A new user    */
/* who signs up with ?ref=<code> is linked to the person who invited.  */
/* ------------------------------------------------------------------ */

let ensured = false;
async function ensureTable() {
  if (ensured) return;
  await execute(`CREATE TABLE IF NOT EXISTS \`user_referrals\` (
    \`id\` INT AUTO_INCREMENT PRIMARY KEY,
    \`referrer_id\` INT NOT NULL,
    \`referred_id\` INT NOT NULL,
    \`created_at\` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    UNIQUE KEY \`uq_referred\` (\`referred_id\`),
    INDEX \`idx_referrer\` (\`referrer_id\`)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
  // one row per order → a commission can never be paid twice
  await execute(`CREATE TABLE IF NOT EXISTS \`referral_commissions\` (
    \`id\` INT AUTO_INCREMENT PRIMARY KEY,
    \`order_id\` INT UNSIGNED NOT NULL,
    \`referrer_id\` INT NOT NULL,
    \`referred_id\` INT NOT NULL,
    \`order_amount\` DECIMAL(14,2) NOT NULL,
    \`rate\` DECIMAL(5,2) NOT NULL,
    \`amount\` DECIMAL(14,2) NOT NULL,
    \`reversed\` TINYINT(1) NOT NULL DEFAULT 0,
    \`created_at\` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    UNIQUE KEY \`uq_commission_order\` (\`order_id\`),
    INDEX \`idx_commission_referrer\` (\`referrer_id\`)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
  await execute(`CREATE TABLE IF NOT EXISTS \`app_settings\` (
    \`k\` VARCHAR(60) PRIMARY KEY,
    \`v\` VARCHAR(255) NOT NULL,
    \`updated_at\` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
  ensured = true;
}

/** Called after sign-up. Never throws: a bad/unknown code must not block registration. */
export async function recordReferral(newUsername: string, refCode: unknown) {
  try {
    const code = String(refCode || '').trim().toUpperCase();
    if (!/^[A-Z0-9]{4,12}$/.test(code)) return;
    await ensureTable();
    const referrer = await queryRow<any>(`SELECT id, username FROM users WHERE UPPER(code) = ? LIMIT 1`, [code]);
    const referred = await queryRow<any>(`SELECT id FROM users WHERE username = ? LIMIT 1`, [newUsername]);
    if (!referrer || !referred || referrer.id === referred.id) return;
    await execute(`INSERT IGNORE INTO user_referrals (referrer_id, referred_id) VALUES (?, ?)`, [referrer.id, referred.id]);
  } catch (err) {
    console.error('[Referral record]', err);
  }
}

/** Mask "johndoe" → "jo•••oe" so the list never exposes full usernames */
const mask = (u: string) => (u.length <= 4 ? `${u[0] || ''}•••` : `${u.slice(0, 2)}•••${u.slice(-2)}`);

export async function referralSummary(userId: number) {
  await ensureTable();
  const me = await queryRow<any>(`SELECT code FROM users WHERE id = ? LIMIT 1`, [userId]);
  const rows = await query<any>(
    `SELECT u.username, u.firstname, u.is_verified, r.created_at,
            EXISTS(SELECT 1 FROM cf_orders o WHERE o.user_id = u.id) AS ordered
       FROM user_referrals r JOIN users u ON u.id = r.referred_id
      WHERE r.referrer_id = ?
      ORDER BY r.created_at DESC
      LIMIT 200`,
    [userId]
  ).catch(async () =>
    // cf_orders may not exist yet on a fresh install
    query<any>(
      `SELECT u.username, u.firstname, u.is_verified, r.created_at, 0 AS ordered
         FROM user_referrals r JOIN users u ON u.id = r.referred_id
        WHERE r.referrer_id = ? ORDER BY r.created_at DESC LIMIT 200`,
      [userId]
    )
  );
  const earnedBy = new Map<string, number>(
    (
      await query<any>(
        `SELECT u.username, SUM(c.amount) earned FROM referral_commissions c JOIN users u ON u.id = c.referred_id
          WHERE c.referrer_id = ? AND c.reversed = 0 GROUP BY u.username`,
        [userId]
      )
    ).map((r: any) => [String(r.username), Number(r.earned)])
  );
  const totals = await queryRow<any>(
    `SELECT COALESCE(SUM(amount), 0) earned, COUNT(*) orders FROM referral_commissions WHERE referrer_id = ? AND reversed = 0`,
    [userId]
  );
  const people = rows.map((r: any) => ({
    name: String(r.firstname || '').trim() || 'New user',
    username: mask(String(r.username || '')),
    joinedAt: new Date(r.created_at).toISOString(),
    verified: Number(r.is_verified) === 1,
    active: Number(r.ordered) === 1,
    earned: round2(earnedBy.get(String(r.username)) || 0),
  }));
  return {
    code: me?.code || null,
    total: people.length,
    verified: people.filter((p) => p.verified).length,
    active: people.filter((p) => p.active).length,
    rate: await getCommissionRate(),
    earned: round2(Number(totals?.earned || 0)),
    paidOrders: Number(totals?.orders || 0),
    people,
  };
}

/* ------------------------------------------------------------------ */
/* Commission                                                          */
/* ------------------------------------------------------------------ */

const round2 = (n: number) => Math.round(n * 100) / 100;
export const DEFAULT_COMMISSION_RATE = 1; // %
export const MAX_COMMISSION_RATE = 50; // %

/** Commission the inviter earns, as a % of each order their friend completes */
export async function getCommissionRate(): Promise<number> {
  await ensureTable();
  const row = await queryRow<any>(`SELECT v FROM app_settings WHERE k = 'referral_commission_rate'`);
  const n = Number(row?.v);
  return Number.isFinite(n) && n >= 0 && n <= MAX_COMMISSION_RATE ? n : DEFAULT_COMMISSION_RATE;
}

export async function setCommissionRate(rate: unknown): Promise<number> {
  await ensureTable();
  const n = Math.round(Number(rate) * 100) / 100;
  if (!Number.isFinite(n) || n < 0 || n > MAX_COMMISSION_RATE) {
    throw new Error(`Commission must be between 0 and ${MAX_COMMISSION_RATE}%.`);
  }
  await execute(
    `INSERT INTO app_settings (k, v) VALUES ('referral_commission_rate', ?) ON DUPLICATE KEY UPDATE v = VALUES(v)`,
    [String(n)]
  );
  return n;
}

const nowSql = () => new Date().toISOString().slice(0, 19).replace('T', ' ');
const timeStr = () => new Date().toTimeString().slice(0, 8);

/**
 * Pays the inviter their commission once an order is finished (completed or partial).
 * Based on what the friend actually paid (charge minus refunds). Safe to call many times:
 * the UNIQUE order_id row means each order pays at most once. Never throws.
 */
export async function awardReferralCommission(orderId: number) {
  try {
    await ensureTable();
    const o = await queryRow<any>(
      `SELECT o.id, o.user_id, o.status, o.charge, o.refunded, COALESCE(o.refund_amount, 0) AS refund_amount, o.item_name,
              r.referrer_id
         FROM cf_orders o JOIN user_referrals r ON r.referred_id = o.user_id
        WHERE o.id = ?`,
      [orderId]
    );
    if (!o || !['completed', 'partial'].includes(o.status)) return;
    const paid = round2(Number(o.charge) - (Number(o.refunded) ? Number(o.refund_amount) : 0));
    const rate = await getCommissionRate();
    const amount = round2((paid * rate) / 100);
    if (paid <= 0 || amount < 0.01) return;

    await withTransaction(async (conn) => {
      const [ins] = await conn.execute<any>(
        `INSERT IGNORE INTO referral_commissions (order_id, referrer_id, referred_id, order_amount, rate, amount) VALUES (?, ?, ?, ?, ?, ?)`,
        [o.id, o.referrer_id, o.user_id, paid, rate, amount]
      );
      if (!ins.affectedRows) return; // already paid
      const [urows] = await conn.execute<any[]>(`SELECT username FROM users WHERE id = ? FOR UPDATE`, [o.referrer_id]);
      const referrer = (urows as any[])[0];
      if (!referrer) return;
      await conn.execute(
        `UPDATE users SET funds = funds + ?, totalrefearnings = COALESCE(totalrefearnings, 0) + ? WHERE id = ?`,
        [amount, amount, o.referrer_id]
      );
      await conn.execute(
        'INSERT INTO userearnings (username, type, amount, description, is_read, reference, time, date) VALUES (?, ?, ?, ?, 0, ?, ?, ?)',
        [referrer.username, 'Referral', amount.toFixed(2), `Referral commission (${rate}%) · ${String(o.item_name || 'order').slice(0, 80)}`, `REF-${o.id}`, timeStr(), nowSql()]
      );
    });
  } catch (err) {
    console.error('[Referral commission]', orderId, err);
  }
}

/** If a paid order is later refunded, take the commission back (wallet never goes below 0). */
export async function reverseReferralCommission(orderId: number) {
  try {
    await ensureTable();
    await withTransaction(async (conn) => {
      const [rows] = await conn.execute<any[]>(
        `SELECT c.id, c.amount, c.referrer_id, u.username FROM referral_commissions c JOIN users u ON u.id = c.referrer_id
          WHERE c.order_id = ? AND c.reversed = 0 FOR UPDATE`,
        [orderId]
      );
      const c = (rows as any[])[0];
      if (!c) return;
      await conn.execute(`UPDATE referral_commissions SET reversed = 1 WHERE id = ?`, [c.id]);
      await conn.execute(
        `UPDATE users SET funds = GREATEST(funds - ?, 0), totalrefearnings = GREATEST(COALESCE(totalrefearnings, 0) - ?, 0) WHERE id = ?`,
        [c.amount, c.amount, c.referrer_id]
      );
      await conn.execute(
        'INSERT INTO userearnings (username, type, amount, description, is_read, reference, time, date) VALUES (?, ?, ?, ?, 0, ?, ?, ?)',
        [c.username, 'Referral reversal', (-Number(c.amount)).toFixed(2), 'Referral commission reversed (order refunded)', `REF-${orderId}`, timeStr(), nowSql()]
      );
    });
  } catch (err) {
    console.error('[Referral reversal]', orderId, err);
  }
}
