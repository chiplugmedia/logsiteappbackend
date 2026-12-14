import { NextRequest } from 'next/server';
import { query, execute } from '@/lib/db';
import { requireAuth, successResponse } from '@/lib/session';

const POSITIVE_TYPES = new Set([
  'deposit',
  'first weekly roi',
  'weekly roi',
  'credit',
  'daily income',
  'refund',
]);

export async function GET(req: NextRequest) {
  const authResult = await requireAuth(undefined, req);
  if ('status' in authResult) return authResult;

  const { session } = authResult;
  const username = session.username;

  const searchParams = req.nextUrl.searchParams;
  const markRead = searchParams.get('mark_read');

  if (markRead === '1') {
    await execute(
      `UPDATE userearnings SET is_read = 1 WHERE username = ? AND (is_read = 0 OR is_read IS NULL OR is_read = '0')`,
      [username]
    );
  }

  const [earnings, deposits, chartRows, typeRows] = await Promise.all([
    query<any>(
      `SELECT id, type, amount, reference, time, date, is_read, description
       FROM userearnings WHERE username = ? ORDER BY id DESC LIMIT 200`,
      [username]
    ),
    query<any>(
      `SELECT id, code, amount, channel, status, date, trxid, message
       FROM fundwallet WHERE username = ? ORDER BY id DESC LIMIT 50`,
      [username]
    ),
    query<{ day_num: number; type: string; total_amount: string }>(
      `SELECT WEEKDAY(date) AS day_num, type, SUM(amount) AS total_amount
       FROM userearnings
       WHERE username = ?
       GROUP BY day_num, type
       ORDER BY day_num ASC`,
      [username]
    ),
    query<{ type: string }>(
      `SELECT DISTINCT type FROM userearnings WHERE username = ? ORDER BY type ASC`,
      [username]
    ),
  ]);

  const credits = Array(7).fill(0);
  const debits = Array(7).fill(0);

  for (const row of chartRows || []) {
    const dayIndex = Number(row.day_num);
    if (dayIndex < 0 || dayIndex > 6) continue;
    const typeLower = String(row.type || '').toLowerCase();
    const amount = parseFloat(row.total_amount || '0');
    if (POSITIVE_TYPES.has(typeLower)) {
      credits[dayIndex] += amount;
    } else {
      debits[dayIndex] += amount;
    }
  }

  const distinctTypes = (typeRows || [])
    .map((r) => r.type)
    .filter((t) => Boolean(t));

  return successResponse({
    earnings,
    deposits,
    weeklyAnalytics: { credits, debits },
    distinctTypes,
  });
}
