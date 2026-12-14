import { ensureCodedfoneTables } from '@/lib/codedfone/schema';
import { ensureVtuTables } from '@/lib/vtu';

/**
 * Every purchase on the site in one shape, for analytics:
 * CodedFone shop orders (product smm | log | number) + bill payments (product 'vtu').
 * Text columns are forced to one collation so the UNION never fails on mixed table collations.
 */
const T = (col: string) => `CONVERT(${col} USING utf8mb4) COLLATE utf8mb4_unicode_ci`;

export const ALL_ORDERS = `(
  SELECT id, user_id, ${T('product')} AS product, ${T('item_name')} AS item_name, charge, cost, refunded, refund_amount, ${T('status')} AS status, created_at FROM cf_orders
  UNION ALL
  SELECT id, user_id, ${T("'vtu'")} AS product, ${T('item_name')} AS item_name, charge, cost, refunded, refund_amount, ${T('status')} AS status, created_at FROM vtu_orders
)`;

export async function ensureAllOrderTables() {
  await ensureCodedfoneTables();
  await ensureVtuTables();
}
