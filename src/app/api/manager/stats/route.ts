import { queryRow } from '@/lib/db';
import { requireAuth, successResponse } from '@/lib/session';

export async function GET() {
  const authResult = await requireAuth(['manager', 'assistant', 'admin']);
  if ('status' in authResult) return authResult;

  const totalUsers = await queryRow<{ count: number }>(
    `SELECT COUNT(*) AS count FROM users WHERE role NOT IN ('admin', 'manager', 'assistant')`
  );

  const pendingKyc = await queryRow<{ count: number }>(
    `SELECT COUNT(*) AS count FROM users WHERE verified = 1`
  );

  const remStats = await queryRow<any>(`
    SELECT 
      SUM(CASE WHEN status = 'paid' THEN amountpaid ELSE 0 END) AS total_paid,
      SUM(CASE WHEN status = 'overdue' THEN expectedamount ELSE 0 END) AS total_overdue,
      COUNT(DISTINCT username) AS total_drivers
    FROM remittances
  `);

  return successResponse({
    totalUsers: totalUsers?.count || 0,
    pendingKyc: pendingKyc?.count || 0,
    driversCount: remStats?.total_drivers || 0,
    remittancesPaid: parseFloat(remStats?.total_paid || '0'),
    remittancesOverdue: parseFloat(remStats?.total_overdue || '0')
  });
}

