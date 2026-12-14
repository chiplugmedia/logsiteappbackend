import { query, queryRow } from '@/lib/db';
import { ALL_ORDERS, ensureAllOrderTables } from '@/lib/allOrders';

/* ------------------------------------------------------------------ */
/* Admin → Analytics: sales, profit, deposits and sign-ups by period.   */
/*                                                                     */
/* Sources                                                             */
/*   cf_orders + vtu_orders (ALL_ORDERS) — every purchase (boost = smm, */
/*                 accounts = log, numbers, bills = vtu). Revenue = charge minus refunds; cost is   */
/*                 what the provider charged, scaled down by the same   */
/*                 refunded share, so profit is an estimate.            */
/*   fundwallet  — wallet deposits (successful only).                  */
/*   users       — sign-ups (staff roles excluded).                    */
/* `users.date` / `fundwallet.date` hold mixed text formats, so they   */
/* are parsed with ANYDATE().                                          */
/* ------------------------------------------------------------------ */

const round2 = (n: number) => Math.round(n * 100) / 100;

/** Parse the legacy text dates (Y-m-d or d-m-Y, with or without time) */
const ANYDATE = (col: string) => `COALESCE(
  STR_TO_DATE(NULLIF(${col}, ''), '%Y-%m-%d %H:%i:%s'),
  STR_TO_DATE(NULLIF(${col}, ''), '%d-%m-%Y %H:%i:%s'),
  STR_TO_DATE(NULLIF(${col}, ''), '%Y-%m-%d'),
  STR_TO_DATE(NULLIF(${col}, ''), '%d-%m-%Y')
)`;

const SPENT = `(o.charge - CASE WHEN o.refunded = 1 THEN COALESCE(o.refund_amount, 0) ELSE 0 END)`;
/** provider cost, reduced by the share that was refunded to the user */
const COST = `(CASE WHEN o.charge > 0 THEN o.cost * GREATEST(${SPENT}, 0) / o.charge ELSE o.cost END)`;
const STAFF = `('admin', 'manager', 'driver', 'assistant')`;
const PAID_DEPOSIT = `LOWER(f.status) IN ('successful', 'success')`;

const PRODUCT_LABEL: Record<string, string> = { smm: 'Boost', log: 'Accounts', number: 'Numbers', vtu: 'Bill Payments' };

export type AnalyticsDay = { day: string; revenue: number; profit: number; orders: number; deposits: number; signups: number };

export async function getAdminAnalytics(daysIn: number) {
  await ensureAllOrderTables();
  const span = [7, 30, 90, 365].includes(daysIn) ? daysIn : 30;

  // current window: the last `span` days including today; previous: the `span` days before it
  const CUR = (expr: string) => `${expr} >= CURDATE() - INTERVAL ${span - 1} DAY`;
  const PREV = (expr: string) => `${expr} >= CURDATE() - INTERVAL ${2 * span - 1} DAY AND ${expr} < CURDATE() - INTERVAL ${span - 1} DAY`;
  const UDATE = ANYDATE('u.date');
  const FDATE = ANYDATE('f.date');

  const ordersFor = (where: string) =>
    queryRow<any>(
      `SELECT COUNT(*) orders, COALESCE(SUM(${SPENT}), 0) revenue, COALESCE(SUM(${SPENT} - ${COST}), 0) profit, COUNT(DISTINCT o.user_id) buyers
         FROM ${ALL_ORDERS} o WHERE ${where}`
    );
  const depositsFor = (where: string) =>
    queryRow<any>(`SELECT COUNT(*) n, COALESCE(SUM(CAST(f.amount AS DECIMAL(20,2))), 0) total FROM fundwallet f WHERE ${PAID_DEPOSIT} AND ${where}`);
  const signupsFor = (where: string) => queryRow<any>(`SELECT COUNT(*) n FROM users u WHERE (u.role IS NULL OR u.role NOT IN ${STAFF}) AND ${where}`);

  const [oCur, oPrev, dCur, dPrev, sCur, sPrev] = await Promise.all([
    ordersFor(CUR('o.created_at')),
    ordersFor(PREV('o.created_at')),
    depositsFor(CUR(FDATE)),
    depositsFor(PREV(FDATE)),
    signupsFor(CUR(UDATE)),
    signupsFor(PREV(UDATE)),
  ]);

  const [dailyOrders, dailyDeposits, dailySignups, byProduct, byChannel, byStatus, topServices, topCustomers, snapshot, today] = await Promise.all([
    query<any>(
      `SELECT DATE_FORMAT(o.created_at, '%Y-%m-%d') day, COUNT(*) orders, COALESCE(SUM(${SPENT}), 0) revenue, COALESCE(SUM(${SPENT} - ${COST}), 0) profit
         FROM ${ALL_ORDERS} o WHERE ${CUR('o.created_at')} GROUP BY day`
    ),
    query<any>(
      `SELECT DATE_FORMAT(${FDATE}, '%Y-%m-%d') day, COALESCE(SUM(CAST(f.amount AS DECIMAL(20,2))), 0) total
         FROM fundwallet f WHERE ${PAID_DEPOSIT} AND ${CUR(FDATE)} GROUP BY day`
    ),
    query<any>(
      `SELECT DATE_FORMAT(${UDATE}, '%Y-%m-%d') day, COUNT(*) n
         FROM users u WHERE (u.role IS NULL OR u.role NOT IN ${STAFF}) AND ${CUR(UDATE)} GROUP BY day`
    ),
    query<any>(
      `SELECT o.product, COUNT(*) orders, COALESCE(SUM(${SPENT}), 0) revenue, COALESCE(SUM(${SPENT} - ${COST}), 0) profit
         FROM ${ALL_ORDERS} o WHERE ${CUR('o.created_at')} GROUP BY o.product`
    ),
    query<any>(
      `SELECT COALESCE(NULLIF(TRIM(f.channel), ''), 'Other') channel, COUNT(*) n, COALESCE(SUM(CAST(f.amount AS DECIMAL(20,2))), 0) total
         FROM fundwallet f WHERE ${PAID_DEPOSIT} AND ${CUR(FDATE)} GROUP BY channel ORDER BY total DESC LIMIT 8`
    ),
    query<any>(`SELECT o.status, COUNT(*) n FROM ${ALL_ORDERS} o WHERE ${CUR('o.created_at')} GROUP BY o.status ORDER BY n DESC`),
    query<any>(
      `SELECT o.product, o.item_name, COUNT(*) orders, COALESCE(SUM(${SPENT}), 0) revenue, COALESCE(SUM(${SPENT} - ${COST}), 0) profit
         FROM ${ALL_ORDERS} o WHERE ${CUR('o.created_at')} GROUP BY o.product, o.item_name ORDER BY revenue DESC LIMIT 8`
    ),
    query<any>(
      `SELECT u.username, COUNT(*) orders, COALESCE(SUM(${SPENT}), 0) spent
         FROM ${ALL_ORDERS} o JOIN users u ON u.id = o.user_id
        WHERE ${CUR('o.created_at')} GROUP BY u.username ORDER BY spent DESC LIMIT 6`
    ),
    queryRow<any>(
      `SELECT COALESCE(SUM(CAST(NULLIF(u.funds, '') AS DECIMAL(20,2))), 0) wallets, COUNT(*) users
         FROM users u WHERE (u.role IS NULL OR u.role NOT IN ${STAFF})`
    ),
    queryRow<any>(`SELECT DATE_FORMAT(CURDATE(), '%Y-%m-%d') d`),
  ]);

  // one entry per day, oldest first (days with nothing included)
  const om = new Map(dailyOrders.map((r: any) => [r.day, r]));
  const dm = new Map(dailyDeposits.map((r: any) => [r.day, Number(r.total)]));
  const sm = new Map(dailySignups.map((r: any) => [r.day, Number(r.n)]));
  const end = new Date(`${today?.d}T00:00:00Z`);
  const series: AnalyticsDay[] = Array.from({ length: span }, (_, i) => {
    const d = new Date(end);
    d.setUTCDate(end.getUTCDate() - (span - 1 - i));
    const key = d.toISOString().slice(0, 10);
    const o: any = om.get(key);
    return {
      day: key,
      revenue: round2(Number(o?.revenue || 0)),
      profit: round2(Number(o?.profit || 0)),
      orders: Number(o?.orders || 0),
      deposits: round2(Number(dm.get(key) || 0)),
      signups: Number(sm.get(key) || 0),
    };
  });

  const kpi = (cur: number, prev: number) => ({ value: round2(cur), previous: round2(prev) });
  const revenue = Number(oCur?.revenue || 0);
  const orders = Number(oCur?.orders || 0);

  return {
    days: span,
    kpis: {
      revenue: kpi(revenue, Number(oPrev?.revenue || 0)),
      profit: kpi(Number(oCur?.profit || 0), Number(oPrev?.profit || 0)),
      orders: kpi(orders, Number(oPrev?.orders || 0)),
      avgOrder: kpi(orders ? revenue / orders : 0, Number(oPrev?.orders || 0) ? Number(oPrev?.revenue || 0) / Number(oPrev?.orders) : 0),
      deposits: kpi(Number(dCur?.total || 0), Number(dPrev?.total || 0)),
      signups: kpi(Number(sCur?.n || 0), Number(sPrev?.n || 0)),
      buyers: kpi(Number(oCur?.buyers || 0), Number(oPrev?.buyers || 0)),
    },
    snapshot: { walletBalances: round2(Number(snapshot?.wallets || 0)), users: Number(snapshot?.users || 0) },
    series,
    byProduct: ['smm', 'log', 'number', 'vtu'].map((p) => {
      const r = byProduct.find((x: any) => x.product === p);
      return { key: p, label: PRODUCT_LABEL[p], orders: Number(r?.orders || 0), revenue: round2(Number(r?.revenue || 0)), profit: round2(Number(r?.profit || 0)) };
    }),
    byChannel: byChannel.map((r: any) => ({ label: String(r.channel), count: Number(r.n), total: round2(Number(r.total)) })),
    byStatus: byStatus.map((r: any) => ({ status: String(r.status), count: Number(r.n) })),
    topServices: topServices.map((r: any) => ({
      product: PRODUCT_LABEL[r.product] || r.product,
      name: String(r.item_name || '—'),
      orders: Number(r.orders),
      revenue: round2(Number(r.revenue)),
      profit: round2(Number(r.profit)),
    })),
    topCustomers: topCustomers.map((r: any) => ({ username: String(r.username), orders: Number(r.orders), spent: round2(Number(r.spent)) })),
  };
}
