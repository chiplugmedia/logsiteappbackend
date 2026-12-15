import { randomUUID } from 'crypto';
import type { PoolConnection } from 'mysql2/promise';
import { query, queryRow, execute, withTransaction } from '@/lib/db';
import { ensureCodedfoneTables } from './schema';
import { getCfSettings, keyFor, logsSupplierFor } from './sync';
import { numbersApi, smmApi, CodedfoneError } from './client';
import { awardReferralCommission, reverseReferralCommission } from '@/lib/referrals';
import { ALL_ORDERS, ensureAllOrderTables } from '@/lib/allOrders';

/**
 * User purchases of CodedFone products, paid from the user's wallet (users.funds).
 *
 * Money safety:
 *  1. The wallet is debited and the order row written in ONE transaction (row lock on the user),
 *     before the provider is called — so a user can never spend the same balance twice.
 *  2. If the provider definitely rejected the order, the charge is refunded immediately.
 *  3. If the outcome is unknown (network error/timeout), the order goes to `review`
 *     (no automatic refund) so an admin can check it on CodedFone and refund if needed.
 *  4. Refunds are idempotent: guarded by `refunded = 0` in the UPDATE.
 */

export type CfOrderProduct = 'number' | 'log' | 'smm';
export type CfOrderStatus =
  | 'processing' // wallet charged, provider call in flight
  | 'waiting' // number bought, waiting for SMS
  | 'pending' // provider accepted, not started
  | 'in_progress'
  | 'completed'
  | 'partial'
  | 'refunded'
  | 'failed'
  | 'review';

export const OPEN_STATUSES: CfOrderStatus[] = ['processing', 'waiting', 'pending', 'in_progress'];
const NUMBER_LIFETIME_MIN = 20;

export class ShopError extends Error {
  status: number;
  constructor(message: string, status = 400) {
    super(message);
    this.status = status;
  }
}

const round2 = (n: number) => Math.round(n * 100) / 100;
const nowSql = () => new Date().toISOString().slice(0, 19).replace('T', ' ');
const timeStr = () => new Date().toTimeString().slice(0, 8);

const EARNING_TYPE: Record<CfOrderProduct, string> = {
  number: 'Number Purchase',
  log: 'Account Purchase',
  smm: 'Boost Order',
};
const REF_PREFIX: Record<CfOrderProduct, string> = { number: 'NUM', log: 'ACC', smm: 'BST' };
export const orderRef = (o: { id: number; product: CfOrderProduct }) => `${REF_PREFIX[o.product]}-${String(o.id).padStart(6, '0')}`;

/** Provider errors that mean "nothing was bought, nothing was charged" → safe to refund. */
const DEFINITE_FAILURES = new Set([
  'TRY_AGAIN',
  'NO_API_NUMBER',
  'NO_BALANCE',
  'BAD_SERVICE',
  'BAD_COUNTRY',
  'BAD_OPTION',
  'BAD_KEY',
  'NO_KEY',
  'ACCOUNT_BLOCKED',
  'OUT_OF_STOCK',
  'BAD_QUANTITY',
  'BAD_SKU',
  'METHOD_NOT_ALLOWED',
  'NO_WALLET',
  'BAD_LINK',
  'BELOW_MIN',
  'ABOVE_MAX',
  'UNSUPPORTED_TYPE',
  'PROVIDER_REJECTED',
]);

/** User-facing wording for provider errors (provider balance/key problems are not the user's fault). */
function friendlyError(code: string): string {
  switch (code) {
    case 'NO_API_NUMBER':
    case 'OUT_OF_STOCK':
      return 'This item just sold out. You have not been charged — please pick another option.';
    case 'TRY_AGAIN':
      return 'The provider is busy right now. You have not been charged — please try again in a moment.';
    case 'BAD_LINK':
      return 'That link was rejected. Check that it is a correct, public link.';
    case 'BELOW_MIN':
    case 'ABOVE_MAX':
    case 'BAD_QUANTITY':
      return 'That quantity is not allowed for this service.';
    default:
      return 'This service is temporarily unavailable. You have not been charged.';
  }
}

/* ------------------------------------------------------------------ */
/* Wallet                                                              */
/* ------------------------------------------------------------------ */

async function lockUser(conn: PoolConnection, username: string) {
  const [rows] = await conn.execute<any[]>('SELECT id, username, funds, status FROM users WHERE username = ? LIMIT 1 FOR UPDATE', [
    username,
  ]);
  const u = (rows as any[])[0];
  if (!u) throw new ShopError('Account not found.', 404);
  return u;
}

async function addEarning(conn: PoolConnection, username: string, type: string, amount: number, description: string, reference: string) {
  await conn.execute(
    'INSERT INTO userearnings (username, type, amount, description, is_read, reference, time, date) VALUES (?, ?, ?, ?, 0, ?, ?, ?)',
    [username, type, amount.toFixed(2), description, reference, timeStr(), nowSql()]
  );
}

/** Credits `amount` back once. Returns false if the order was already refunded. */
async function refundOrder(orderId: number, amount: number, status: CfOrderStatus, reason: string): Promise<boolean> {
  return withTransaction(async (conn) => {
    const [res] = await conn.execute<any>(
      'UPDATE cf_orders SET refunded = 1, refund_amount = ?, status = ?, error = COALESCE(error, ?) WHERE id = ? AND refunded = 0',
      [round2(amount), status, reason.slice(0, 255), orderId]
    );
    if (!res.affectedRows) return false;
    const [rows] = await conn.execute<any[]>(
      'SELECT o.id, o.product, o.item_name, u.username FROM cf_orders o JOIN users u ON u.id = o.user_id WHERE o.id = ?',
      [orderId]
    );
    const o = (rows as any[])[0];
    if (amount > 0) {
      await conn.execute('UPDATE users SET funds = funds + ? WHERE username = ?', [round2(amount), o.username]);
      await addEarning(conn, o.username, 'Refund', round2(amount), `Refund · ${o.item_name} (${reason})`, orderRef(o));
    }
    return true;
  });
}

/* ------------------------------------------------------------------ */
/* Placing orders                                                      */
/* ------------------------------------------------------------------ */

export interface PlaceOrderInput {
  product: CfOrderProduct;
  // number
  service?: string;
  country?: number;
  // log / smm
  sku?: string;
  quantity?: number;
  link?: string;
}

interface Quote {
  itemName: string;
  sku: string;
  countryId: number | null;
  quantity: number;
  link: string | null;
  charge: number;
  cost: number;
}

async function quote(input: PlaceOrderInput): Promise<Quote> {
  if (input.product === 'number') {
    const service = String(input.service || '').trim();
    const country = Number(input.country);
    if (!service || !Number.isFinite(country)) throw new ShopError('Choose a service and a country.');
    const row = await queryRow<any>(
      `SELECT s.name, s.cost, COALESCE(s.custom_price, s.price) AS sell, s.stock, c.name AS country
         FROM cf_number_services s JOIN cf_countries c ON c.id = s.country_id
        WHERE s.service_code = ? AND s.country_id = ? AND s.is_active = 1 AND s.is_available = 1
          AND c.is_active = 1 AND c.is_available = 1 LIMIT 1`,
      [service, country]
    );
    if (!row || !(Number(row.sell) > 0)) throw new ShopError('This number is not available right now.', 404);
    if (Number(row.stock) <= 0) throw new ShopError('This country is out of stock for that service.', 409);
    return {
      itemName: `${row.name} number · ${row.country}`,
      sku: service,
      countryId: country,
      quantity: 1,
      link: null,
      charge: round2(Number(row.sell)),
      cost: round2(Number(row.cost) || 0),
    };
  }

  if (input.product === 'log') {
    const sku = String(input.sku || '').trim();
    const qty = Math.floor(Number(input.quantity) || 1);
    const row = await queryRow<any>(
      `SELECT name, cost, COALESCE(custom_price, price) AS sell, stock, in_stock, min_qty, max_qty
         FROM cf_log_products WHERE sku = ? AND is_active = 1 AND is_available = 1 LIMIT 1`,
      [sku]
    );
    if (!row) throw new ShopError('This account is no longer available.', 404);
    if (!Number(row.in_stock)) throw new ShopError('This account is sold out.', 409);
    const min = Math.max(1, Number(row.min_qty) || 1);
    const max = Math.max(min, Number(row.max_qty) || min);
    const stock = Number(row.stock);
    if (qty < min || qty > max) throw new ShopError(`Quantity must be between ${min} and ${max}.`);
    if (stock >= 0 && qty > stock) throw new ShopError(`Only ${stock} left in stock.`, 409);
    return {
      itemName: row.name,
      sku,
      countryId: null,
      quantity: qty,
      link: null,
      charge: round2(Number(row.sell) * qty),
      cost: round2(Number(row.cost) * qty),
    };
  }

  if (input.product === 'smm') {
    const sku = String(input.sku || '').trim();
    const qty = Math.floor(Number(input.quantity) || 0);
    const link = String(input.link || '').trim();
    const row = await queryRow<any>(
      `SELECT name, cost_per_1000, COALESCE(custom_price_per_1000, price_per_1000) AS rate, min_qty, max_qty, orderable
         FROM cf_smm_services WHERE sku = ? AND is_active = 1 AND is_available = 1 LIMIT 1`,
      [sku]
    );
    if (!row || !Number(row.orderable)) throw new ShopError('This service is not available right now.', 404);
    if (qty < Number(row.min_qty) || qty > Number(row.max_qty)) {
      throw new ShopError(`Quantity must be between ${Number(row.min_qty).toLocaleString()} and ${Number(row.max_qty).toLocaleString()}.`);
    }
    if (!/^(https?:\/\/)?[^\s/$.?#][^\s]*\.[^\s]{2,}$/i.test(link) || link.length > 500) {
      throw new ShopError('Enter a valid link to your profile or post.');
    }
    const charge = Math.ceil((Number(row.rate) * qty) / 1000);
    if (!(charge > 0)) throw new ShopError('This service is not available right now.', 404);
    return {
      itemName: row.name,
      sku,
      countryId: null,
      quantity: qty,
      link: /^https?:\/\//i.test(link) ? link : `https://${link}`,
      charge,
      cost: Math.ceil((Number(row.cost_per_1000) * qty) / 1000),
    };
  }

  throw new ShopError('Unknown product.');
}

export async function placeOrder(username: string, input: PlaceOrderInput) {
  await ensureCodedfoneTables();
  const settings = await getCfSettings();
  const product = input.product;
  let providerKey = keyFor(settings, product === 'number' ? 'numbers' : product === 'log' ? 'logs' : 'smm');
  if (!providerKey) throw new ShopError('This service is not available yet.', 503);

  const q = await quote(input);
  // Buy Accounts: Sujan or ShopViaClone22, by the product's sku
  const supplier = logsSupplierFor(settings, q.sku);
  if (product === 'log') {
    providerKey = supplier.key;
    if (!providerKey) throw new ShopError('This account is not available right now.', 503);
  }
  const requestId = randomUUID();

  // Buy Accounts: confirm live stock with the provider before charging the wallet
  if (product === 'log') {
    let live = -1;
    try {
      live = await supplier.getStock(providerKey, q.sku);
    } catch {
      /* stock check is best-effort; the order call itself still rejects sold-out items */
    }
    if (live >= 0 && live < q.quantity) {
      await execute('UPDATE cf_log_products SET stock = ?, in_stock = ? WHERE sku = ?', [live, live > 0 ? 1 : 0, q.sku]);
      throw new ShopError(live === 0 ? 'This account is sold out.' : `Only ${live} left in stock.`, 409);
    }
  }

  // 1. Charge wallet + create order atomically
  const orderId = await withTransaction(async (conn) => {
    const user = await lockUser(conn, username);
    if (String(user.status || '').toLowerCase() === 'suspended' || String(user.status || '').toLowerCase() === 'banned') {
      throw new ShopError('Your account cannot make purchases right now. Contact support.', 403);
    }
    const funds = parseFloat(user.funds || '0') || 0;
    if (funds + 1e-9 < q.charge) throw new ShopError('Insufficient wallet balance. Please fund your wallet.', 402);

    await conn.execute('UPDATE users SET funds = funds - ? WHERE id = ?', [q.charge, user.id]);
    const [ins] = await conn.execute<any>(
      `INSERT INTO cf_orders (user_id, product, request_id, sku, country_id, item_name, quantity, link, cost, charge, status)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'processing')`,
      [user.id, product, requestId, q.sku, q.countryId, q.itemName.slice(0, 255), q.quantity, q.link, q.cost, q.charge]
    );
    const id = Number(ins.insertId);
    await addEarning(conn, username, EARNING_TYPE[product], q.charge, q.itemName, orderRef({ id, product }));
    return id;
  });

  // 2. Call the provider
  try {
    if (product === 'number') {
      const r = await numbersApi.getNumber(providerKey, q.sku, q.countryId!);
      await execute(
        `UPDATE cf_orders SET provider_order_id = ?, phone = ?, status = 'waiting', checked_at = NOW(),
                expires_at = DATE_ADD(NOW(), INTERVAL ${NUMBER_LIFETIME_MIN} MINUTE) WHERE id = ?`,
        [r.id, r.phone, orderId]
      );
    } else if (product === 'log') {
      // Sujan Department delivers the credentials in the order response itself
      const r = await supplier.buyLogs(providerKey, q.sku, q.quantity);
      const o = r.order;
      if (o.credentials.length) {
        await execute(
          `UPDATE cf_orders SET provider_order_id = ?, cost = COALESCE(?, cost), credentials = ?, status = 'completed', checked_at = NOW() WHERE id = ?`,
          [o.order_id, o.charge ?? null, JSON.stringify(o.credentials), orderId]
        );
        try {
          await awardReferralCommission(orderId);
        } catch (e) {
          console.error('[Referral commission failed]', orderId, e);
        }
      } else if (/CANCEL|FAIL|REFUND/.test(o.status)) {
        // handled by the catch below: refund + "sold out" message
        throw new CodedfoneError('OUT_OF_STOCK', 'Provider could not fill the order');
      } else {
        // Accepted but nothing delivered yet: keep it open and re-check once
        await execute(`UPDATE cf_orders SET provider_order_id = ?, cost = COALESCE(?, cost), status = 'pending', checked_at = NOW() WHERE id = ?`, [
          o.order_id,
          o.charge ?? null,
          orderId,
        ]);
        try {
          await refreshOrder(orderId, true);
        } catch {}
      }
    } else {
      let r: any;
      try {
        r = await smmApi.placeOrder(providerKey, q.sku, q.link!, q.quantity, requestId);
      } catch (e: any) {
        // Idempotent retry on transport errors: same request_id returns the original order
        if (e instanceof CodedfoneError && (e.code === 'NETWORK' || e.code === 'TIMEOUT')) {
          r = await smmApi.placeOrder(providerKey, q.sku, q.link!, q.quantity, requestId);
        } else throw e;
      }
      const o = r.order || {};
      await execute(
        `UPDATE cf_orders SET provider_order_id = ?, cost = COALESCE(?, cost), start_count = ?, remains = ?, status = 'pending', checked_at = NOW() WHERE id = ?`,
        [
          String(o.order_id || ''),
          o.charge !== undefined ? Number(o.charge) : null,
          o.start_count ?? null,
          o.remains ?? null,
          orderId,
        ]
      );
    }
  } catch (err: any) {
    const code = err instanceof CodedfoneError ? err.code : 'ERROR';
    if (DEFINITE_FAILURES.has(code)) {
      await refundOrder(orderId, q.charge, 'failed', code);
      throw new ShopError(friendlyError(code), code === 'NO_API_NUMBER' || code === 'OUT_OF_STOCK' ? 409 : 503);
    }
    // Unknown outcome — keep the charge, flag for admin review
    await execute(`UPDATE cf_orders SET status = 'review', error = ? WHERE id = ?`, [String(err?.message || code).slice(0, 255), orderId]);
    console.error('[CodedFone order needs review]', orderId, err);
    throw new ShopError(
      'We could not confirm your order with the provider. It is under review in My Orders — if it did not go through you will be refunded.',
      502
    );
  }

  return getOrderForUser(username, orderId);
}

/* ------------------------------------------------------------------ */
/* Status refresh                                                      */
/* ------------------------------------------------------------------ */

const SMM_STATUS: Record<string, CfOrderStatus> = {
  pending: 'pending',
  processing: 'in_progress',
  'in progress': 'in_progress',
  completed: 'completed',
  partial: 'partial',
  canceled: 'refunded',
  cancelled: 'refunded',
};

/** Polls the provider for one open order and applies the result (code, credentials, refunds). */
/** Refresh an order from the provider, then pay any referral commission it now qualifies for. */
export async function refreshOrder(orderId: number, force = false): Promise<void> {
  await refreshOrderStatus(orderId, force);
  const now = await queryRow<any>('SELECT status FROM cf_orders WHERE id = ?', [orderId]);
  if (now && (now.status === 'completed' || now.status === 'partial')) await awardReferralCommission(orderId);
}

async function refreshOrderStatus(orderId: number, force = false): Promise<void> {
  const o = await queryRow<any>('SELECT *, TIMESTAMPDIFF(SECOND, checked_at, NOW()) AS since FROM cf_orders WHERE id = ?', [orderId]);
  if (!o || !OPEN_STATUSES.includes(o.status) || !o.provider_order_id) return;

  // Throttle provider calls: numbers every 4s, others every 20s
  const minGap = o.product === 'number' ? 4 : 20;
  if (!force && o.since !== null && Number(o.since) < minGap) return;
  await execute('UPDATE cf_orders SET checked_at = NOW() WHERE id = ?', [orderId]);

  const settings = await getCfSettings();

  if (o.product === 'number') {
    const r = await numbersApi.getStatus(settings.numbers_api_key, o.provider_order_id);
    if (r.status === 'ok') {
      await execute(`UPDATE cf_orders SET code = ?, status = 'completed' WHERE id = ? AND status = 'waiting'`, [r.code, orderId]);
    } else if (r.status === 'cancelled') {
      await refundOrder(orderId, Number(o.charge), 'refunded', 'No SMS received');
    }
    return;
  }

  if (o.product === 'log') {
    let r;
    try {
      const sup = logsSupplierFor(settings, o.sku);
      r = await sup.getOrder(sup.key, o.provider_order_id);
    } catch (e: any) {
      // No order-lookup endpoint on this provider: hand undelivered orders to an admin instead of polling forever
      if (e instanceof CodedfoneError && (e.code === 'BAD_SKU' || e.code === 'ERROR')) {
        await execute(`UPDATE cf_orders SET status = 'review', error = ? WHERE id = ?`, ['Paid, but no credentials received from provider', orderId]);
        return;
      }
      throw e;
    }
    const p = r.order;
    const st = p.status;
    if (st === 'COMPLETED' && p.credentials.length) {
      await execute(`UPDATE cf_orders SET credentials = ?, status = 'completed' WHERE id = ?`, [JSON.stringify(p.credentials), orderId]);
    } else if (st === 'CANCELLED' || st === 'CANCELED') {
      await refundOrder(orderId, Number(o.charge), 'refunded', 'Provider could not fill the order');
    }
    return;
  }

  // smm
  const r = await smmApi.getOrder(settings.smm_api_key, o.provider_order_id);
  const p = r.order || {};
  const mapped = SMM_STATUS[String(p.status || '').toLowerCase()] || (o.status as CfOrderStatus);
  const remains = p.remains !== undefined && p.remains !== null ? Number(p.remains) : null;
  await execute('UPDATE cf_orders SET start_count = COALESCE(?, start_count), remains = COALESCE(?, remains) WHERE id = ?', [
    p.start_count ?? null,
    remains,
    orderId,
  ]);
  if (mapped === 'refunded') {
    await refundOrder(orderId, Number(o.charge), 'refunded', 'Order cancelled by provider');
  } else if (mapped === 'partial') {
    const qty = Number(o.quantity) || 0;
    const left = Math.max(0, Math.min(qty, remains ?? 0));
    const amount = qty > 0 ? round2((Number(o.charge) * left) / qty) : 0;
    if (amount > 0) await refundOrder(orderId, amount, 'partial', `${left.toLocaleString()} not delivered`);
    else await execute(`UPDATE cf_orders SET status = 'partial' WHERE id = ?`, [orderId]);
  } else if (mapped !== o.status) {
    await execute('UPDATE cf_orders SET status = ? WHERE id = ? AND refunded = 0', [mapped, orderId]);
  }
}

/** Cancel a number that has not received an SMS (refunds the user). */
export async function cancelNumber(username: string, orderId: number) {
  const o = await ownOrder(username, orderId);
  if (o.product !== 'number') throw new ShopError('Only numbers can be cancelled.');
  if (o.status !== 'waiting') throw new ShopError('This number can no longer be cancelled.');
  const settings = await getCfSettings();
  try {
    await numbersApi.setStatus(settings.numbers_api_key, o.provider_order_id, 8);
  } catch (err: any) {
    const code = err instanceof CodedfoneError ? err.code : '';
    if (code === 'EARLY_CANCEL_DENIED') throw new ShopError('You can cancel 2 minutes after buying the number.', 429);
    if (code === 'BAD_STATUS') {
      await refreshOrder(orderId, true); // SMS already arrived
      throw new ShopError('Your code has already arrived, so this number cannot be cancelled.', 409);
    }
    throw new ShopError('Could not cancel right now. Please try again.', 502);
  }
  await refundOrder(orderId, Number(o.charge), 'refunded', 'Cancelled by you');
  return getOrderForUser(username, orderId);
}

/** Cron: refresh open orders and expire stuck ones. */
export async function refreshOpenOrders(limit = 100) {
  await ensureCodedfoneTables();
  const rows = await query<any>(
    `SELECT id FROM cf_orders WHERE status IN ('waiting','pending','in_progress') AND provider_order_id IS NOT NULL
      ORDER BY checked_at IS NULL DESC, checked_at ASC LIMIT ${Math.max(1, Math.min(500, limit))}`
  );
  let checked = 0;
  let errors = 0;
  for (const r of rows) {
    try {
      await refreshOrder(Number(r.id));
      checked++;
    } catch {
      errors++;
    }
  }
  // Charged but never confirmed with the provider (e.g. server crashed mid-request)
  const stuck = await execute(
    `UPDATE cf_orders SET status = 'review', error = 'Provider call did not finish' WHERE status = 'processing' AND created_at < DATE_SUB(NOW(), INTERVAL 10 MINUTE)`
  );
  return { checked, errors, flaggedForReview: stuck.affectedRows };
}

/* ------------------------------------------------------------------ */
/* Reads                                                               */
/* ------------------------------------------------------------------ */

async function userIdOf(username: string): Promise<number> {
  const u = await queryRow<any>('SELECT id FROM users WHERE username = ? LIMIT 1', [username]);
  if (!u) throw new ShopError('Account not found.', 404);
  return Number(u.id);
}

async function ownOrder(username: string, orderId: number) {
  const uid = await userIdOf(username);
  const o = await queryRow<any>('SELECT * FROM cf_orders WHERE id = ? AND user_id = ?', [orderId, uid]);
  if (!o) throw new ShopError('Order not found.', 404);
  return o;
}

/** Shape sent to the browser — never includes provider ids, cost or request ids. */
export function publicOrder(o: any) {
  let credentials: string[] = [];
  try {
    credentials = o.credentials ? JSON.parse(o.credentials) : [];
  } catch {
    credentials = o.credentials ? [String(o.credentials)] : [];
  }
  const qty = Number(o.quantity) || 0;
  const remains = o.remains === null || o.remains === undefined ? null : Number(o.remains);
  return {
    id: Number(o.id),
    ref: orderRef(o),
    product: o.product as CfOrderProduct,
    title: o.item_name,
    service: o.sku,
    quantity: qty,
    link: o.link,
    phone: o.phone,
    code: o.code,
    credentials,
    startCount: o.start_count === null ? null : Number(o.start_count),
    remains,
    delivered: o.product === 'smm' ? (remains === null ? (o.status === 'completed' ? qty : 0) : Math.max(0, qty - remains)) : null,
    amount: Number(o.charge),
    refundAmount: Number(o.refund_amount || 0),
    refunded: !!Number(o.refunded),
    status: o.status as CfOrderStatus,
    createdAt: new Date(o.created_at).toISOString(),
    expiresAt: o.expires_at ? new Date(o.expires_at).toISOString() : null,
    serverNow: new Date().toISOString(),
  };
}

export async function getOrderForUser(username: string, orderId: number, refresh = false) {
  const o = await ownOrder(username, orderId);
  if (refresh && OPEN_STATUSES.includes(o.status)) {
    try {
      await refreshOrder(orderId);
    } catch (e) {
      console.warn('[CodedFone refresh]', orderId, (e as any)?.message);
    }
    return publicOrder(await queryRow<any>('SELECT * FROM cf_orders WHERE id = ?', [orderId]));
  }
  return publicOrder(o);
}

export async function listOrdersForUser(username: string, product?: string, limit = 100) {
  await ensureCodedfoneTables();
  const uid = await userIdOf(username);
  const params: any[] = [uid];
  let where = 'user_id = ?';
  if (product === 'number' || product === 'log' || product === 'smm') {
    where += ' AND product = ?';
    params.push(product);
  }
  const rows = await query<any>(
    `SELECT * FROM cf_orders WHERE ${where} ORDER BY id DESC LIMIT ${Math.max(1, Math.min(300, limit))}`,
    params
  );
  // Refresh a handful of open orders so the list is current
  const open = rows.filter((r: any) => OPEN_STATUSES.includes(r.status)).slice(0, 5);
  if (open.length) {
    await Promise.all(open.map((r: any) => refreshOrder(Number(r.id)).catch(() => {})));
    const fresh = await query<any>(`SELECT * FROM cf_orders WHERE id IN (${open.map(() => '?').join(',')})`, open.map((r: any) => r.id));
    const byId = new Map(fresh.map((r: any) => [r.id, r]));
    return rows.map((r: any) => publicOrder(byId.get(r.id) || r));
  }
  return rows.map(publicOrder);
}

/** Counts for the dashboard: all orders, still-pending orders, and accounts actually delivered. */
export async function orderSummaryForUser(username: string) {
  await ensureCodedfoneTables();
  const uid = await userIdOf(username);
  const pendingList = [...OPEN_STATUSES, 'review'];
  const row = await queryRow<any>(
    `SELECT COUNT(*) total,
            SUM(status IN (${pendingList.map(() => '?').join(',')})) pending,
            COALESCE(SUM(CASE WHEN product = 'log' AND status = 'completed' THEN quantity ELSE 0 END), 0) accounts
       FROM cf_orders WHERE user_id = ?`,
    [...pendingList, uid]
  );
  return {
    total: Number(row?.total || 0),
    pending: Number(row?.pending || 0),
    accounts: Number(row?.accounts || 0),
  };
}

/* ------------------------------------------------------------------ */
/* Admin                                                               */
/* ------------------------------------------------------------------ */

/** Admin resolves a `review` order: refund it, or mark it completed after checking CodedFone. */
export async function adminResolveOrder(orderId: number, resolution: 'refund' | 'complete') {
  const o = await queryRow<any>('SELECT * FROM cf_orders WHERE id = ?', [orderId]);
  if (!o) throw new ShopError('Order not found.', 404);
  if (resolution === 'refund') {
    const remaining = round2(Number(o.charge) - Number(o.refund_amount || 0));
    if (Number(o.refunded) || remaining <= 0) throw new ShopError('This order was already refunded.');
    await refundOrder(orderId, remaining, 'refunded', 'Refunded by admin');
    await reverseReferralCommission(orderId);
    return;
  }
  await execute(`UPDATE cf_orders SET status = 'completed' WHERE id = ? AND refunded = 0`, [orderId]);
  await awardReferralCommission(orderId);
}

/* ------------------------------------------------------------------ */
/* Analytics (user dashboard)                                          */
/* ------------------------------------------------------------------ */

/**
 * Spending and orders for the last `days` days. "Spent" is what the user actually paid:
 * charge minus anything refunded.
 */
export async function analyticsForUser(username: string, days: number) {
  await ensureAllOrderTables(); // shop orders + bill payments
  const uid = await userIdOf(username);
  const span = [7, 30, 90].includes(days) ? days : 30;
  const SPENT = `(charge - CASE WHEN refunded = 1 THEN COALESCE(refund_amount, 0) ELSE 0 END)`;
  const SINCE = `created_at >= CURDATE() - INTERVAL ${span - 1} DAY`;

  const totals = await queryRow<any>(
    `SELECT COUNT(*) orders, COALESCE(SUM(${SPENT}), 0) spent, COUNT(DISTINCT DATE(created_at)) activeDays
       FROM ${ALL_ORDERS} a WHERE user_id = ? AND ${SINCE}`,
    [uid]
  );
  const byProduct = await query<any>(
    `SELECT product, COUNT(*) orders, COALESCE(SUM(${SPENT}), 0) spent
       FROM ${ALL_ORDERS} a WHERE user_id = ? AND ${SINCE} GROUP BY product`,
    [uid]
  );
  const daily = await query<any>(
    `SELECT DATE_FORMAT(created_at, '%Y-%m-%d') day, COUNT(*) orders, COALESCE(SUM(${SPENT}), 0) spent
       FROM ${ALL_ORDERS} a WHERE user_id = ? AND ${SINCE} GROUP BY day`,
    [uid]
  );
  const open = await queryRow<any>(
    `SELECT COUNT(*) n FROM ${ALL_ORDERS} a WHERE user_id = ? AND status IN (${OPEN_STATUSES.map(() => '?').join(',')}, 'review')`,
    [uid, ...OPEN_STATUSES]
  );
  const today = await queryRow<any>(`SELECT DATE_FORMAT(CURDATE(), '%Y-%m-%d') d`);

  // one entry per day (including days with nothing), oldest first
  const map = new Map(daily.map((d: any) => [d.day, d]));
  const end = new Date(`${today?.d}T00:00:00Z`);
  const series = Array.from({ length: span }, (_, i) => {
    const d = new Date(end);
    d.setUTCDate(end.getUTCDate() - (span - 1 - i));
    const key = d.toISOString().slice(0, 10);
    const row: any = map.get(key);
    return { day: key, orders: Number(row?.orders || 0), spent: round2(Number(row?.spent || 0)) };
  });

  const products = {
    smm: { orders: 0, spent: 0 },
    log: { orders: 0, spent: 0 },
    number: { orders: 0, spent: 0 },
    vtu: { orders: 0, spent: 0 }, // bill payments
  } as Record<CfOrderProduct | 'vtu', { orders: number; spent: number }>;
  for (const p of byProduct) {
    if (p.product in products) products[p.product as CfOrderProduct | 'vtu'] = { orders: Number(p.orders), spent: round2(Number(p.spent)) };
  }

  const orders = Number(totals?.orders || 0);
  const spent = round2(Number(totals?.spent || 0));
  return {
    days: span,
    totals: { spent, orders, avg: orders ? round2(spent / orders) : 0, activeDays: Number(totals?.activeDays || 0), open: Number(open?.n || 0) },
    products,
    series,
  };
}
