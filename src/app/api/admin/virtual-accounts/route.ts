import { NextRequest } from 'next/server';
import { query, queryRow, execute } from '@/lib/db';
import { requireAuth, successResponse, errorResponse } from '@/lib/session';
import { syncVirtualAccountsToAdminList } from '@/lib/bachsVirtualAccount';

export async function GET(req: NextRequest) {
  try {
    const authResult = await requireAuth(['admin', 'manager']);
    if ('status' in authResult) return authResult;

    // personal Bachs numbers users created themselves → make sure they're in the list
    await syncVirtualAccountsToAdminList().catch((e) => console.warn('[admin/virtual-accounts] Bachs sync failed', e?.message));

    const searchParams = req.nextUrl.searchParams;
    const search = searchParams.get('search') || '';
    const bank = searchParams.get('bank') || '';
    const dateFrom = searchParams.get('date_from') || '';
    const dateTo = searchParams.get('date_to') || '';
    const page = Math.max(1, parseInt(searchParams.get('page') || '1', 10));
    const limit = Math.max(1, Math.min(100, parseInt(searchParams.get('limit') || '10', 10)));
    const offset = (page - 1) * limit;

    // 1. Stat Card Totals (Global, independent of table filters)
    const [totalRow, usersRow, banksRow] = await Promise.all([
      queryRow<{ c: number }>(`SELECT COUNT(*) AS c FROM virtualaccounts`),
      queryRow<{ c: number }>(`SELECT COUNT(DISTINCT username) AS c FROM virtualaccounts`),
      queryRow<{ c: number }>(
        `SELECT COUNT(DISTINCT bankname) AS c FROM virtualaccounts WHERE bankname <> ''`
      ),
    ]);

    // 2. Chart 1 — Daily Virtual Accounts Created (Last 14 Days)
    const dailyRows = await query<any>(`
      SELECT DATE(COALESCE(
        STR_TO_DATE(NULLIF(date,''), '%d-%m-%Y %H:%i:%s'),
        STR_TO_DATE(NULLIF(date,''), '%Y-%m-%d %H:%i:%s')
      )) AS d, COUNT(*) AS cnt
      FROM virtualaccounts
      WHERE date <> '' AND COALESCE(
        STR_TO_DATE(NULLIF(date,''), '%d-%m-%Y %H:%i:%s'),
        STR_TO_DATE(NULLIF(date,''), '%Y-%m-%d %H:%i:%s')
      ) >= DATE_SUB(CURDATE(), INTERVAL 13 DAY)
      GROUP BY d
    `);

    const dailyMap: Record<string, number> = {};
    if (Array.isArray(dailyRows)) {
      dailyRows.forEach((r: any) => {
        if (r.d) {
          const dStr = new Date(r.d).toISOString().split('T')[0];
          dailyMap[dStr] = parseInt(r.cnt || '0', 10);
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

    // 3. Chart 2 — Virtual Accounts by Bank (All-time, for horizontal bar chart)
    const bankRows = await query<any>(`
      SELECT COALESCE(NULLIF(bankname,''),'Unknown') AS bankname, COUNT(*) AS cnt
      FROM virtualaccounts
      GROUP BY COALESCE(NULLIF(bankname,''),'Unknown')
      ORDER BY cnt DESC
    `);

    const byBank = Array.isArray(bankRows)
      ? bankRows.map((r: any) => ({
          bankname: r.bankname,
          count: parseInt(r.cnt || '0', 10),
        }))
      : [];

    const banksList = byBank
      .map((b) => b.bankname)
      .filter((b) => b !== 'Unknown');

    // 4. Build Filtered Query
    const whereConditions: string[] = ['1=1'];
    const params: any[] = [];

    if (search.trim()) {
      whereConditions.push(
        '(va.username LIKE ? OR va.accountname LIKE ? OR va.accountnumber LIKE ? OR va.email LIKE ?)'
      );
      const like = `%${search.trim()}%`;
      params.push(like, like, like, like);
    }

    if (bank && bank !== 'all') {
      whereConditions.push('va.bankname = ?');
      params.push(bank);
    }

    if (dateFrom) {
      whereConditions.push(`
        COALESCE(
          STR_TO_DATE(NULLIF(va.date,''), '%d-%m-%Y %H:%i:%s'),
          STR_TO_DATE(NULLIF(va.date,''), '%Y-%m-%d %H:%i:%s')
        ) >= ?
      `);
      params.push(`${dateFrom} 00:00:00`);
    }

    if (dateTo) {
      whereConditions.push(`
        COALESCE(
          STR_TO_DATE(NULLIF(va.date,''), '%d-%m-%Y %H:%i:%s'),
          STR_TO_DATE(NULLIF(va.date,''), '%Y-%m-%d %H:%i:%s')
        ) <= ?
      `);
      params.push(`${dateTo} 23:59:59`);
    }

    const whereSql = whereConditions.join(' AND ');

    // Filtered Count
    const countRow = await queryRow<{ total: number }>(
      `SELECT COUNT(*) AS total FROM virtualaccounts va WHERE ${whereSql}`,
      params
    );
    const filteredTotal = countRow?.total || 0;

    // Paginated Records
    const accounts = await query<any>(
      `SELECT va.*, u.image AS user_image
       FROM virtualaccounts va
       LEFT JOIN users u ON CONVERT(u.username USING utf8mb4) = CONVERT(va.username USING utf8mb4)
       WHERE ${whereSql}
       ORDER BY va.id DESC
       LIMIT ? OFFSET ?`,
      [...params, limit, offset]
    );

    return successResponse({
      accounts: accounts || [],
      stats: {
        totalVAs: totalRow?.c || 0,
        uniqueUsers: usersRow?.c || 0,
        uniqueBanks: banksRow?.c || 0,
      },
      charts: {
        daily: dailyChart,
        byBank,
      },
      banksList,
      pagination: {
        total: filteredTotal,
        page,
        limit,
        totalPages: Math.max(1, Math.ceil(filteredTotal / limit)),
      },
    });
  } catch (err: any) {
    return errorResponse(err.message || 'Failed to fetch virtual accounts.', 500);
  }
}

export async function POST(req: NextRequest) {
  try {
    const authResult = await requireAuth(['admin', 'manager']);
    if ('status' in authResult) return authResult;

    const body = await req.json();
    const { action, bulk_action, id, ids, username, email, accountnumber, accountname, bankname } = body;

    // Bulk Delete
    if (bulk_action === 'delete' || action === 'bulk_delete' || action === 'bulk') {
      const rawList = Array.isArray(ids)
        ? ids
        : Array.isArray(body.references)
        ? body.references
        : Array.isArray(body.targetIds)
        ? body.targetIds
        : [];

      const targetList = rawList.map((n: any) => String(n).trim()).filter(Boolean);

      if (targetList.length === 0) {
        return errorResponse('No valid IDs provided for bulk deletion.', 400);
      }

      for (const item of targetList) {
        await execute(
          `DELETE FROM virtualaccounts WHERE id = ? OR accountreference = ?`,
          [Number(item) || 0, item]
        );
      }

      return successResponse(
        { count: targetList.length },
        `Successfully deleted ${targetList.length} virtual account(s) from database.`
      );
    }

    // Single Delete
    if (action === 'delete') {
      const targetId = id ?? body.account_id ?? body.va_id ?? body.reference;
      if (!targetId) return errorResponse('ID is required.', 400);
      await execute(
        `DELETE FROM virtualaccounts WHERE id = ? OR accountreference = ?`,
        [Number(targetId) || 0, String(targetId)]
      );
      return successResponse({ id: targetId }, `Virtual account #${targetId} deleted successfully.`);
    }

    // Optional Create
    if (action === 'create') {
      if (!username || !accountnumber || !bankname) {
        return errorResponse('Username, account number, and bank name are required.', 400);
      }
      const ref = `VA${Date.now()}`;
      const todayStr = new Date().toISOString().slice(0, 19).replace('T', ' ');

      const res = await execute(
        `INSERT INTO virtualaccounts (username, email, accountreference, accountnumber, accountname, bankname, date)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
        [username, email || null, ref, accountnumber, accountname || username, bankname, todayStr]
      );

      return successResponse({ id: res.insertId }, 'Virtual account created successfully in database.');
    }

    return errorResponse('Unsupported action.', 400);
  } catch (err: any) {
    return errorResponse(err.message || 'Failed to process virtual account action.', 500);
  }
}

export async function DELETE(req: NextRequest) {
  try {
    const authResult = await requireAuth(['admin', 'manager']);
    if ('status' in authResult) return authResult;

    const searchParams = req.nextUrl.searchParams;
    let id: string | null = searchParams.get('id');
    let ids: any[] = [];

    // Also parse JSON body if supplied
    try {
      const body = await req.json();
      if (body) {
        if (body.id) id = String(body.id);
        if (Array.isArray(body.ids)) ids = body.ids;
      }
    } catch {
      // Body is optional on DELETE
    }

    if (ids.length > 0) {
      for (const tId of ids) {
        await execute(
          `DELETE FROM virtualaccounts WHERE id = ? OR accountreference = ?`,
          [Number(tId) || 0, String(tId)]
        );
      }
      return successResponse(
        { count: ids.length },
        `Successfully deleted ${ids.length} virtual account(s) permanently from database.`
      );
    }

    if (!id) return errorResponse('Virtual account ID is required.', 400);

    await execute(
      `DELETE FROM virtualaccounts WHERE id = ? OR accountreference = ?`,
      [Number(id) || 0, String(id)]
    );

    return successResponse(
      { id },
      `Virtual account record #${id} deleted permanently from database.`
    );
  } catch (err: any) {
    return errorResponse(err.message || 'Failed to delete virtual account record.', 500);
  }
}
