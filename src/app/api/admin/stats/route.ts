import { query, queryRow } from '@/lib/db';
import { requireAuth, successResponse, errorResponse } from '@/lib/session';

export async function GET() {
  try {
    const authResult = await requireAuth(['admin', 'manager']);
    if ('status' in authResult) return authResult;

    // 1. Users Telemetry
    const totalUsersRow = await queryRow<{ count: number }>(
      `SELECT COUNT(*) AS count FROM users WHERE role NOT IN ('admin', 'manager', 'driver')`
    );
    const activeUsersRow = await queryRow<{ count: number }>(
      `SELECT COUNT(*) AS count FROM users WHERE role NOT IN ('admin', 'manager', 'driver') AND status = 'active'`
    );
    const suspendedUsersRow = await queryRow<{ count: number }>(
      `SELECT COUNT(*) AS count FROM users WHERE role NOT IN ('admin', 'manager', 'driver') AND status IN ('suspended', 'block')`
    );
    const todayUsersRow = await queryRow<{ count: number }>(
      `SELECT COUNT(*) AS count FROM users WHERE role NOT IN ('admin', 'manager', 'driver') AND (DATE(date) = CURDATE() OR date LIKE CONCAT(DATE_FORMAT(CURDATE(), '%d-%m-%Y'), '%'))`
    );
    const emailVerifiedRow = await queryRow<{ count: number }>(
      `SELECT COUNT(*) AS count FROM users WHERE role NOT IN ('admin', 'manager', 'driver') AND is_verified = 1`
    );
    const emailPendingRow = await queryRow<{ count: number }>(
      `SELECT COUNT(*) AS count FROM users WHERE role NOT IN ('admin', 'manager', 'driver') AND (is_verified = 0 OR is_verified IS NULL)`
    );
    const kycVerifiedRow = await queryRow<{ count: number }>(
      `SELECT COUNT(*) AS count FROM users WHERE role NOT IN ('admin', 'manager', 'driver') AND verified = 2`
    );
    const kycPendingRow = await queryRow<{ count: number }>(
      `SELECT COUNT(*) AS count FROM users WHERE role NOT IN ('admin', 'manager', 'driver') AND verified = 1`
    );

    // 2. Financial Metrics & System Equity
    const userFundsRow = await queryRow<{ total: string }>(
      `SELECT SUM(CAST(funds AS DECIMAL(20,2))) AS total FROM users WHERE role = 'user' AND funds != '0' AND funds IS NOT NULL`
    );
    
    // Deposit breakdown (fundwallet)
    const depPaidRow = await queryRow<{ total: string }>(
      `SELECT SUM(CAST(amount AS DECIMAL(20,2))) AS total FROM fundwallet WHERE LOWER(status) IN ('successful', 'success')`
    );
    const depPendingRow = await queryRow<{ total: string }>(
      `SELECT SUM(CAST(amount AS DECIMAL(20,2))) AS total FROM fundwallet WHERE LOWER(status) = 'pending'`
    );
    const depRejectedRow = await queryRow<{ total: string }>(
      `SELECT SUM(CAST(amount AS DECIMAL(20,2))) AS total FROM fundwallet WHERE LOWER(status) = 'rejected'`
    );

    // 4. Gateway balance: Bachs has no balance call wired here — see the Bachs dashboard
    const paystackBalance = 0;

    // 5. Activity Telemetry (userearnings)
    const actTotalRow = await queryRow<{ count: number; total: string }>(
      `SELECT COUNT(*) AS count, SUM(CAST(amount AS DECIMAL(20,2))) AS total FROM userearnings`
    );
    const actTodayRow = await queryRow<{ count: number; total: string }>(
      `SELECT COUNT(*) AS count, SUM(CAST(amount AS DECIMAL(20,2))) AS total FROM userearnings WHERE DATE(date) = CURDATE()`
    );
    const actTypesRow = await queryRow<{ count: number }>(
      `SELECT COUNT(DISTINCT type) AS count FROM userearnings`
    );

    // 6. Last 14 days chart
    const dailyRows = await query<any>(`
      SELECT DATE(date) as day, SUM(CAST(amount AS DECIMAL(20,2))) as total
      FROM userearnings
      WHERE date >= DATE_SUB(CURDATE(), INTERVAL 13 DAY)
      GROUP BY DATE(date)
    `);
    const dailyMap: Record<string, number> = {};
    if (Array.isArray(dailyRows)) {
      dailyRows.forEach((r: any) => {
        if (r.day) {
          const dStr = new Date(r.day).toISOString().split('T')[0];
          dailyMap[dStr] = parseFloat(r.total || '0');
        }
      });
    }

    const dailyChart: { label: string; total: number }[] = [];
    for (let i = 13; i >= 0; i--) {
      const d = new Date();
      d.setDate(d.getDate() - i);
      const iso = d.toISOString().split('T')[0];
      const lbl = d.toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
      dailyChart.push({
        label: lbl,
        total: dailyMap[iso] || 0
      });
    }

    // 7. Types Breakdown Chart
    const typeBreakdownRows = await query<any>(`
      SELECT 
        COALESCE(NULLIF(type, ''), 'Unknown') AS type,
        COUNT(*) AS count,
        SUM(CAST(amount AS DECIMAL(20,2))) AS total
      FROM userearnings
      GROUP BY COALESCE(NULLIF(type, ''), 'Unknown')
      ORDER BY total DESC
    `);

    return successResponse({
      users: {
        total: totalUsersRow?.count || 0,
        active: activeUsersRow?.count || 0,
        suspended: suspendedUsersRow?.count || 0,
        today: todayUsersRow?.count || 0,
        emailVerified: emailVerifiedRow?.count || 0,
        emailPending: emailPendingRow?.count || 0,
        kycVerified: kycVerifiedRow?.count || 0,
        kycPending: kycPendingRow?.count || 0
      },
      systemEquity: {
        totalUserFunds: parseFloat(userFundsRow?.total || '0'),
        deposits: {
          paid: parseFloat(depPaidRow?.total || '0'),
          pending: parseFloat(depPendingRow?.total || '0'),
          rejected: parseFloat(depRejectedRow?.total || '0')
        }
      },
      platform: {
        normalClicks: 0,
        paystackBalance
      },
      activitiesSummary: {
        totalActivities: actTotalRow?.count || 0,
        totalAmount: parseFloat(actTotalRow?.total || '0'),
        todayActivities: actTodayRow?.count || 0,
        todayAmount: parseFloat(actTodayRow?.total || '0'),
        distinctTypes: actTypesRow?.count || 0
      },
      charts: {
        daily: dailyChart,
        byType: Array.isArray(typeBreakdownRows)
          ? typeBreakdownRows.map((r: any) => ({
              type: r.type,
              count: Number(r.count),
              total: parseFloat(r.total || '0')
            }))
          : []
      }
    });
  } catch (error: any) {
    return errorResponse(error.message || 'Failed to fetch admin telemetry', 500);
  }
}
