import { NextRequest } from 'next/server';
import { query, queryRow, execute, withTransaction } from '@/lib/db';
import { getRandAlphanumeric } from '@/lib/auth';
import { requireAuth, successResponse, errorResponse } from '@/lib/session';

export async function GET(req: NextRequest) {
  try {
    const authResult = await requireAuth(['admin', 'manager']);
    if ('status' in authResult) return authResult;

    const { searchParams } = new URL(req.url);
    const search = searchParams.get('search') || '';
    const status = searchParams.get('status') || '';
    const channel = searchParams.get('channel') || '';
    const dateFrom = searchParams.get('date_from') || '';
    const dateTo = searchParams.get('date_to') || '';
    const page = Math.max(1, parseInt(searchParams.get('page') || '1', 10));
    const limit = Math.max(1, Math.min(100, parseInt(searchParams.get('limit') || '10', 10)));
    const offset = (page - 1) * limit;

    // 1. Overall Global Stats (independent of table filters)
    const [totRow, succRow, pendRow, failRow, amtRow] = await Promise.all([
      queryRow<{ c: number }>(`SELECT COUNT(*) AS c FROM fundwallet`),
      queryRow<{ c: number }>(`SELECT COUNT(*) AS c FROM fundwallet WHERE LOWER(status) IN ('successful', 'success')`),
      queryRow<{ c: number }>(`SELECT COUNT(*) AS c FROM fundwallet WHERE LOWER(status) = 'pending'`),
      queryRow<{ c: number }>(`SELECT COUNT(*) AS c FROM fundwallet WHERE LOWER(status) IN ('failed', 'declined', 'rejected')`),
      queryRow<{ s: string }>(`SELECT SUM(CAST(amount AS DECIMAL(20,2))) AS s FROM fundwallet WHERE LOWER(status) IN ('successful', 'success')`),
    ]);

    // 2. Chart 1 — Daily deposit totals for the last 14 days (successful only)
    const dailyRows = await query<any>(`
      SELECT DATE(date) AS d, SUM(CAST(amount AS DECIMAL(20,2))) AS total, COUNT(*) AS cnt
      FROM fundwallet
      WHERE LOWER(status) IN ('successful', 'success')
        AND date >= DATE_SUB(CURDATE(), INTERVAL 13 DAY)
      GROUP BY DATE(date)
    `);
    const dailyMap: Record<string, number> = {};
    if (Array.isArray(dailyRows)) {
      dailyRows.forEach((r: any) => {
        if (r.d) {
          const dStr = new Date(r.d).toISOString().split('T')[0];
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
        total: dailyMap[iso] || 0,
      });
    }

    // 3. Chart 2 — Deposit totals by channel (all-time, for horizontal bar chart)
    const channelRows = await query<any>(`
      SELECT COALESCE(NULLIF(channel, ''), 'Unknown') AS channel, SUM(CAST(amount AS DECIMAL(20,2))) AS total
      FROM fundwallet
      GROUP BY COALESCE(NULLIF(channel, ''), 'Unknown')
      ORDER BY total DESC
    `);
    const byChannel = Array.isArray(channelRows)
      ? channelRows.map((r: any) => ({
          channel: r.channel,
          total: parseFloat(r.total || '0'),
        }))
      : [];

    const channelsList = byChannel.map((c) => c.channel);

    // 4. Build Filtered Query
    const whereConditions: string[] = ['1=1'];
    const params: any[] = [];

    if (search.trim()) {
      whereConditions.push(
        '(fw.username LIKE ? OR fw.code LIKE ? OR fw.trxid LIKE ? OR fw.email LIKE ?)'
      );
      const like = `%${search.trim()}%`;
      params.push(like, like, like, like);
    }

    if (status && status !== 'all') {
      const st = status.toLowerCase().trim();
      if (st === 'successful' || st === 'success' || st === 'approved') {
        whereConditions.push("LOWER(fw.status) IN ('successful', 'success', 'approved')");
      } else if (st === 'failed' || st === 'declined' || st === 'rejected') {
        whereConditions.push("LOWER(fw.status) IN ('failed', 'declined', 'rejected')");
      } else {
        whereConditions.push('LOWER(fw.status) = ?');
        params.push(st);
      }
    }

    if (channel && channel !== 'all') {
      whereConditions.push('fw.channel = ?');
      params.push(channel);
    }

    if (dateFrom) {
      whereConditions.push('fw.date >= ?');
      params.push(`${dateFrom} 00:00:00`);
    }

    if (dateTo) {
      whereConditions.push('fw.date <= ?');
      params.push(`${dateTo} 23:59:59`);
    }

    const whereSql = whereConditions.join(' AND ');

    // Filtered count
    const countRow = await queryRow<{ total: number }>(
      `SELECT COUNT(*) AS total FROM fundwallet fw WHERE ${whereSql}`,
      params
    );
    const filteredTotal = countRow?.total || 0;

    // Paginated records joined with users
    const deposits = await query<any>(
      `SELECT fw.*, u.image AS user_image
       FROM fundwallet fw
       LEFT JOIN users u ON CONVERT(u.username USING utf8mb4) = CONVERT(fw.username USING utf8mb4)
       WHERE ${whereSql}
       ORDER BY fw.id DESC
       LIMIT ? OFFSET ?`,
      [...params, limit, offset]
    );

    return successResponse({
      deposits: deposits || [],
      stats: {
        totalDeposits: totRow?.c || 0,
        successfulDeps: succRow?.c || 0,
        pendingDeps: pendRow?.c || 0,
        failedDeps: failRow?.c || 0,
        totalAmount: parseFloat(amtRow?.s || '0'),
      },
      charts: {
        daily: dailyChart,
        byChannel,
      },
      channelsList,
      pagination: {
        total: filteredTotal,
        page,
        limit,
        totalPages: Math.max(1, Math.ceil(filteredTotal / limit)),
      },
    });
  } catch (err: any) {
    return errorResponse(err.message || 'Failed to fetch deposits.', 500);
  }
}

export async function POST(req: NextRequest) {
  try {
    const authResult = await requireAuth(['admin', 'manager']);
    if ('status' in authResult) return authResult;

    const body = await req.json();
    const { action, id, ids, bulkAction } = body;

    // 1. Single Delete
    if (action === 'delete') {
      const targetId = parseInt(id, 10);
      if (!targetId) return errorResponse('Valid deposit ID is required.', 400);

      await execute(`DELETE FROM fundwallet WHERE id = ?`, [targetId]);
      return successResponse({}, 'Deposit record deleted permanently from database.');
    }

    // 2. Single Approve
    if (action === 'approve') {
      const targetId = parseInt(id, 10);
      if (!targetId) return errorResponse('Valid deposit ID is required.', 400);

      const dep = await queryRow<any>(`SELECT * FROM fundwallet WHERE id = ? LIMIT 1`, [targetId]);
      if (!dep) return errorResponse('Deposit not found.', 404);

      const currentStatus = String(dep.status || '').toLowerCase().trim();
      if (currentStatus === 'successful' || currentStatus === 'success') {
        return errorResponse('Deposit is already successful.', 400);
      }

      const numAmount = parseFloat(dep.amount || '0');
      const now = new Date().toISOString().slice(0, 19).replace('T', ' ');

      await withTransaction(async (conn) => {
        // Fetch current user balance
        const [uRows] = await conn.execute(`SELECT funds FROM users WHERE username = ? LIMIT 1`, [dep.username]);
        const userRow = (uRows as any[])[0];
        const balanceBefore = parseFloat(userRow?.funds || '0');
        const balanceAfter = balanceBefore + numAmount;

        // Credit user wallet
        await conn.execute(`UPDATE users SET funds = funds + ? WHERE username = ?`, [numAmount, dep.username]);

        // Update fundwallet status & balance trail
        await conn.execute(
          `UPDATE fundwallet SET status = 'successful', message = 'Transaction approved by Admin', balancebefore = ?, balanceafter = ? WHERE id = ?`,
          [balanceBefore.toString(), balanceAfter.toString(), targetId]
        );

        // Record in userearnings
        const ref = dep.code || dep.trxid || getRandAlphanumeric(24);
        await conn.execute(
          `INSERT INTO userearnings (username, type, amount, reference, time, date) VALUES (?, 'Deposit', ?, ?, ?, ?)`,
          [dep.username, numAmount, ref, now, now]
        );
      });

      return successResponse({}, `Deposit of ₦${numAmount.toLocaleString()} approved and credited to user.`);
    }

    // 3. Single Decline / Reject
    if (action === 'decline' || action === 'reject') {
      const targetId = parseInt(id, 10);
      if (!targetId) return errorResponse('Valid deposit ID is required.', 400);

      await execute(
        `UPDATE fundwallet SET status = 'failed', message = 'Transaction declined by Admin' WHERE id = ?`,
        [targetId]
      );
      return successResponse({}, 'Deposit marked as failed.');
    }

    // 4. Bulk Actions
    if (action === 'bulk') {
      const targetIds = Array.isArray(ids) ? ids.map((i: any) => parseInt(i, 10)).filter(Boolean) : [];
      if (targetIds.length === 0) {
        return errorResponse('Valid array of deposit IDs is required.', 400);
      }

      if (bulkAction === 'delete') {
        for (const tId of targetIds) {
          await execute(`DELETE FROM fundwallet WHERE id = ?`, [tId]);
        }
        return successResponse({}, `${targetIds.length} deposit(s) permanently deleted from database.`);
      }

      if (bulkAction === 'decline' || bulkAction === 'reject') {
        for (const tId of targetIds) {
          await execute(
            `UPDATE fundwallet SET status = 'failed', message = 'Transaction declined by Admin' WHERE id = ?`,
            [tId]
          );
        }
        return successResponse({}, `${targetIds.length} deposit(s) marked as failed.`);
      }

      if (bulkAction === 'approve') {
        let approvedCount = 0;
        const now = new Date().toISOString().slice(0, 19).replace('T', ' ');

        for (const tId of targetIds) {
          const dep = await queryRow<any>(`SELECT * FROM fundwallet WHERE id = ? LIMIT 1`, [tId]);
          if (!dep) continue;
          const currentStatus = String(dep.status || '').toLowerCase().trim();
          if (currentStatus === 'successful' || currentStatus === 'success') continue;

          const numAmount = parseFloat(dep.amount || '0');

          await withTransaction(async (conn) => {
            const [uRows] = await conn.execute(`SELECT funds FROM users WHERE username = ? LIMIT 1`, [dep.username]);
            const userRow = (uRows as any[])[0];
            const balanceBefore = parseFloat(userRow?.funds || '0');
            const balanceAfter = balanceBefore + numAmount;

            await conn.execute(`UPDATE users SET funds = funds + ? WHERE username = ?`, [numAmount, dep.username]);
            await conn.execute(
              `UPDATE fundwallet SET status = 'successful', message = 'Transaction approved by Admin', balancebefore = ?, balanceafter = ? WHERE id = ?`,
              [balanceBefore.toString(), balanceAfter.toString(), tId]
            );

            const ref = dep.code || dep.trxid || getRandAlphanumeric(24);
            await conn.execute(
              `INSERT INTO userearnings (username, type, amount, reference, time, date) VALUES (?, 'Deposit', ?, ?, ?, ?)`,
              [dep.username, numAmount, ref, now, now]
            );
          });
          approvedCount++;
        }

        return successResponse({}, `${approvedCount} deposit(s) approved and credited successfully.`);
      }

      return errorResponse('Invalid bulk action specified.', 400);
    }

    return errorResponse('Invalid action specified.', 400);
  } catch (err: any) {
    return errorResponse(err.message || 'Failed to process deposit.', 500);
  }
}

export async function DELETE(req: NextRequest) {
  try {
    const authResult = await requireAuth(['admin', 'manager']);
    if ('status' in authResult) return authResult;

    const body = await req.json();
    const targetId = parseInt(body.id, 10);
    if (!targetId) return errorResponse('Valid deposit ID is required.', 400);

    await execute(`DELETE FROM fundwallet WHERE id = ?`, [targetId]);
    return successResponse({}, 'Deposit record deleted successfully from database.');
  } catch (err: any) {
    return errorResponse(err.message || 'Failed to delete deposit.', 500);
  }
}
