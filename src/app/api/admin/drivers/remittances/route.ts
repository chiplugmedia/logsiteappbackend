import { NextRequest } from 'next/server';
import { query, queryRow, execute } from '@/lib/db';
import { requireAuth, successResponse, errorResponse } from '@/lib/session';

export async function GET(req: NextRequest) {
  try {
    const authResult = await requireAuth(['admin', 'manager']);
    if ('status' in authResult) return authResult;

    const searchParams = req.nextUrl.searchParams;
    const status = (searchParams.get('status') || '').trim().toLowerCase();
    const username = (searchParams.get('username') || '').trim().toLowerCase();
    const search = (searchParams.get('search') || '').trim().toLowerCase();
    const managerParam = (searchParams.get('manager') || (authResult.session?.role === 'manager' ? authResult.session?.username : '') || '').trim().toLowerCase();

    // 1. Fetch wallet and equity metrics
    let mainWallet = 0;
    let equityBorrowed = 0;
    try {
      const userFundsRow = await queryRow<any>(`SELECT SUM(COALESCE(funds, 0)) AS total_funds FROM users WHERE role = 'driver'`);
      const vehicleEquityRow = await queryRow<any>(`SELECT SUM(COALESCE(totalamount, 0)) AS total_equity FROM vehicles`);
      mainWallet = parseFloat(userFundsRow?.total_funds || '0');
      equityBorrowed = parseFloat(vehicleEquityRow?.total_equity || '0');
    } catch (e) {
      console.warn('Error fetching wallet/equity totals:', e);
    }

    // 2. Fetch Remittance Stats
    const remStats = await queryRow<any>(`
      SELECT 
        SUM(CASE WHEN LOWER(status) = 'paid' THEN CAST(amountpaid AS DECIMAL(20,2)) ELSE 0 END) AS total_paid,
        SUM(CASE WHEN LOWER(status) = 'pending' THEN CAST(expectedamount AS DECIMAL(20,2)) ELSE 0 END) AS total_pending,
        SUM(CASE WHEN LOWER(status) = 'overdue' THEN CAST(expectedamount AS DECIMAL(20,2)) ELSE 0 END) AS total_overdue,
        COUNT(DISTINCT CASE WHEN LOWER(status) = 'paid' THEN username END) AS count_paid_users,
        COUNT(DISTINCT CASE WHEN LOWER(status) = 'pending' THEN username END) AS count_pending_users,
        COUNT(DISTINCT CASE WHEN LOWER(status) = 'overdue' THEN username END) AS count_overdue_users,
        COUNT(DISTINCT username) AS total_drivers,
        COUNT(*) AS total_count
      FROM remittances
    `);

    // 3. Fetch Vehicles map (username -> vehicle & manager)
    const vehicles = await query<any>(`SELECT username, manager, vehicleassigned, vehicleregnumber, totalamount FROM vehicles WHERE username IS NOT NULL`);
    const vehicleMap = new Map<string, any>();
    for (const v of vehicles) {
      if (v.username) {
        vehicleMap.set(v.username.trim().toLowerCase(), v);
      }
    }

    // 4. Fetch Users map (username -> code, firstname, lastname, phone)
    const users = await query<any>(`SELECT username, code, firstname, lastname, phone, image, status FROM users WHERE username IS NOT NULL`);
    const userMap = new Map<string, any>();
    for (const u of users) {
      if (u.username) {
        userMap.set(u.username.trim().toLowerCase(), u);
      }
    }

    // 5. Fetch all remittances directly without cross-table collation join
    const remittances = await query<any>(`
      SELECT id, username, remittancetype, expectedamount, amountpaid, status, date
      FROM remittances
      ORDER BY id DESC
    `);

    // 6. Enrich remittances in-memory with user code, manager, and vehicle data
    let enriched = remittances.map((r: any) => {
      const uKey = (r.username || '').trim().toLowerCase();
      const vInfo = vehicleMap.get(uKey);
      const uInfo = userMap.get(uKey);

      return {
        id: r.id,
        username: r.username,
        code: uInfo?.code || '',
        driverName: `${uInfo?.firstname || ''} ${uInfo?.lastname || ''}`.trim() || r.username,
        driverStatus: uInfo?.status || 'active',
        manager: vInfo?.manager || 'Unassigned',
        vehicleAssigned: vInfo?.vehicleassigned || '',
        vehicleRegNumber: vInfo?.vehicleregnumber || '',
        remittancetype: r.remittancetype || 'daily',
        expectedamount: parseFloat(r.expectedamount || '0'),
        amountpaid: parseFloat(r.amountpaid || '0'),
        status: (r.status || 'pending').toLowerCase(),
        date: r.date
      };
    });

    // 7. If managerParam is present, restrict fleet to this manager
    let assignedFleetDrivers: string[] = [];
    if (managerParam) {
      for (const [u, v] of vehicleMap.entries()) {
        if ((v.manager || '').trim().toLowerCase() === managerParam) {
          assignedFleetDrivers.push(u);
        }
      }
      enriched = enriched.filter((item: any) =>
        assignedFleetDrivers.includes(item.username.toLowerCase()) ||
        item.manager.toLowerCase() === managerParam
      );
    }

    // 8. Compute stats (scoped if managerParam, global otherwise)
    const paidList = enriched.filter((r: any) => r.status === 'paid');
    const pendingList = enriched.filter((r: any) => r.status === 'pending');
    const overdueList = enriched.filter((r: any) => r.status === 'overdue');

    const totalPaid = paidList.reduce((acc: number, curr: any) => acc + (curr.amountpaid || 0), 0);
    const totalPending = pendingList.reduce((acc: number, curr: any) => acc + (curr.expectedamount || 0), 0);
    const totalOverdue = overdueList.reduce((acc: number, curr: any) => acc + (curr.expectedamount || 0), 0);

    const paidUsersCount = new Set(paidList.map((r: any) => r.username.toLowerCase())).size;
    const pendingUsersCount = new Set(pendingList.map((r: any) => r.username.toLowerCase())).size;
    const overdueUsersCount = new Set(overdueList.map((r: any) => r.username.toLowerCase())).size;

    // 9. Apply optional query filters if requested from API
    if (status && status !== 'all') {
      enriched = enriched.filter((item: any) => item.status === status);
    }

    if (username) {
      enriched = enriched.filter((item: any) => item.username.toLowerCase().includes(username));
    }

    if (search) {
      enriched = enriched.filter((item: any) =>
        item.username.toLowerCase().includes(search) ||
        item.manager.toLowerCase().includes(search) ||
        item.remittancetype.toLowerCase().includes(search) ||
        item.status.toLowerCase().includes(search)
      );
    }

    const userSummary = {
      main_wallet: mainWallet,
      equity_borrowed: equityBorrowed,
      total_paid: managerParam ? totalPaid : parseFloat(remStats?.total_paid || '0'),
      total_pending: managerParam ? totalPending : parseFloat(remStats?.total_pending || '0'),
      total_overdue: managerParam ? totalOverdue : parseFloat(remStats?.total_overdue || '0'),
      paid_users_count: managerParam ? paidUsersCount : parseInt(remStats?.count_paid_users || '0', 10),
      pending_users_count: managerParam ? pendingUsersCount : parseInt(remStats?.count_pending_users || '0', 10),
      overdue_users_count: managerParam ? overdueUsersCount : parseInt(remStats?.count_overdue_users || '0', 10),
      count_paid_users: managerParam ? paidUsersCount : parseInt(remStats?.count_paid_users || '0', 10),
      count_pending_users: managerParam ? pendingUsersCount : parseInt(remStats?.count_pending_users || '0', 10),
      count_overdue_users: managerParam ? overdueUsersCount : parseInt(remStats?.count_overdue_users || '0', 10),
      total_assigned_drivers: managerParam ? assignedFleetDrivers.length : parseInt(remStats?.total_drivers || '0', 10),
      total_drivers: managerParam ? assignedFleetDrivers.length : parseInt(remStats?.total_drivers || '0', 10),
      total_count: enriched.length
    };

    const payload = {
      summary: userSummary,
      remittances: enriched
    };

    return successResponse({
      data: payload,
      ...payload
    });
  } catch (error: any) {
    console.error('[Admin Remittances GET Error]:', error);
    return errorResponse(error.message || 'Failed to fetch remittances ledger.', 500);
  }
}

export async function POST(req: NextRequest) {
  try {
    const authResult = await requireAuth(['admin', 'manager']);
    if ('status' in authResult) return authResult;

    const body = await req.json();
    const { action } = body;

    // 1. Record manual remittance payment
    if (action === 'record_payment' || action === 'add') {
      const { username, remittancetype, expectedamount, amountpaid, status, date } = body;

      if (!username) {
        return errorResponse('Driver username is required.', 400);
      }

      const expected = parseFloat(expectedamount || '0');
      const paid = parseFloat(amountpaid || '0');
      const remStatus = status || (paid >= expected ? 'paid' : 'pending');
      const recDate = date ? new Date(date) : new Date();

      await execute(
        `INSERT INTO remittances (username, remittancetype, expectedamount, amountpaid, status, date)
         VALUES (?, ?, ?, ?, ?, ?)`,
        [username.trim(), remittancetype || 'daily', expected, paid, remStatus, recDate]
      );

      return successResponse({}, 'Remittance payment recorded successfully into database.');
    }

    // 2. Update status of an existing remittance
    if (action === 'update_status') {
      const { id, status, amountpaid } = body;
      if (!id) {
        return errorResponse('Remittance ID is required.', 400);
      }

      if (amountpaid !== undefined) {
        await execute(
          `UPDATE remittances SET status = ?, amountpaid = ? WHERE id = ?`,
          [status, parseFloat(amountpaid || '0'), id]
        );
      } else {
        await execute(
          `UPDATE remittances SET status = ? WHERE id = ?`,
          [status, id]
        );
      }

      return successResponse({}, `Remittance #${id} updated to status "${status}".`);
    }

    // 3. Delete remittance
    if (action === 'delete') {
      const { id } = body;
      if (!id) {
        return errorResponse('Remittance ID is required.', 400);
      }

      await execute(`DELETE FROM remittances WHERE id = ?`, [id]);
      return successResponse({}, `Remittance #${id} deleted successfully.`);
    }

    return errorResponse('Invalid action specified.', 400);
  } catch (error: any) {
    console.error('[Admin Remittances POST Error]:', error);
    return errorResponse(error.message || 'Failed to save remittance transaction.', 500);
  }
}
