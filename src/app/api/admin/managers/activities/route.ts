import { NextRequest } from 'next/server';
import { query, queryRow, execute } from '@/lib/db';
import { requireAuth, successResponse, errorResponse } from '@/lib/session';

export async function GET(req: NextRequest) {
  try {
    const authResult = await requireAuth(['admin', 'manager']);
    if ('status' in authResult) return authResult;

    const { searchParams } = new URL(req.url);
    const status = (searchParams.get('status') || '').trim().toLowerCase();
    const search = (searchParams.get('search') || '').trim().toLowerCase();
    const manager = (searchParams.get('manager') || '').trim().toLowerCase();

    // 1. Fetch Global Summary Metrics directly from remittances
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

    const summary = {
      total_paid: parseFloat(remStats?.total_paid || '0'),
      total_pending: parseFloat(remStats?.total_pending || '0'),
      total_overdue: parseFloat(remStats?.total_overdue || '0'),
      count_paid_users: Number(remStats?.count_paid_users || 0),
      count_pending_users: Number(remStats?.count_pending_users || 0),
      count_overdue_users: Number(remStats?.count_overdue_users || 0),
      total_drivers: Number(remStats?.total_drivers || 0),
      total_count: Number(remStats?.total_count || 0)
    };

    // 2. Fetch Remittances with Collation-Resilient In-Memory Mapping
    // In legacy MySQL databases, remittances, vehicles, and users have different collations
    // (utf8mb4_general_ci vs utf8mb4_unicode_ci) which causes "Illegal mix of collations" when joined.
    // Querying independent tables and mapping in Node.js is 100% immune to collation mismatch.
    const [allRemittances, allVehicles, allUsers] = await Promise.all([
      query<any>(`SELECT id, username, remittancetype, expectedamount, amountpaid, status, date FROM remittances ORDER BY id DESC`),
      query<any>(`SELECT username, manager, vehicleassigned, vehicleregnumber FROM vehicles WHERE username IS NOT NULL`),
      query<any>(`SELECT username, code, firstname, lastname, email, image, role, plantype FROM users`)
    ]);

    // Build lookup maps
    const vehicleMap = new Map<string, any>();
    for (const v of allVehicles) {
      if (v.username) {
        vehicleMap.set(v.username.toLowerCase().trim(), v);
      }
    }

    const userMap = new Map<string, any>();
    const managerUsersList: any[] = [];
    for (const u of allUsers) {
      if (u.username) {
        const uKey = u.username.toLowerCase().trim();
        userMap.set(uKey, u);
        if (u.role && u.role.toLowerCase().includes('manager')) {
          managerUsersList.push(u);
        }
      }
    }

    // Process and filter remittances
    let remittances = allRemittances.map((r) => {
      const uKey = (r.username || '').toLowerCase().trim();
      const v = vehicleMap.get(uKey);
      const u = userMap.get(uKey);

      return {
        id: r.id,
        username: r.username,
        remittancetype: r.remittancetype,
        expectedamount: r.expectedamount,
        amountpaid: r.amountpaid,
        status: r.status,
        date: r.date,
        manager: v?.manager || null,
        vehicleassigned: v?.vehicleassigned || null,
        vehicleregnumber: v?.vehicleregnumber || null,
        user_code: u?.code || null,
        firstname: u?.firstname || null,
        lastname: u?.lastname || null,
        email: u?.email || null,
        user_image: u?.image || null
      };
    });

    // Apply filters in-memory
    if (status && status !== 'all') {
      remittances = remittances.filter((r) => (r.status || '').toLowerCase() === status);
    }

    if (manager && manager !== 'all') {
      remittances = remittances.filter(
        (r) => (r.manager || '').toLowerCase().trim() === manager
      );
    }

    if (search) {
      remittances = remittances.filter((r) => {
        const uName = (r.username || '').toLowerCase();
        const mgr = (r.manager || '').toLowerCase();
        const fName = (r.firstname || '').toLowerCase();
        const lName = (r.lastname || '').toLowerCase();
        const em = (r.email || '').toLowerCase();
        const plan = (r.remittancetype || '').toLowerCase();

        return (
          uName.includes(search) ||
          mgr.includes(search) ||
          fName.includes(search) ||
          lName.includes(search) ||
          em.includes(search) ||
          plan.includes(search)
        );
      });
    }

    // 3. Compute Managers Overview Portfolio Aggregates (Matches admin/manoverview.php)
    const managerDriverMap = new Map<string, string[]>();
    for (const v of allVehicles) {
      if (v.manager && v.username) {
        const mgrKey = v.manager.toLowerCase().trim();
        if (!managerDriverMap.has(mgrKey)) {
          managerDriverMap.set(mgrKey, []);
        }
        managerDriverMap.get(mgrKey)!.push(v.username);
      }
    }

    const managersOverview = managerUsersList.map((m) => {
      const mgrKey = m.username.toLowerCase().trim();
      const assignedDrivers = managerDriverMap.get(mgrKey) || [];

      // Calculate totals for drivers assigned to this manager
      let totalPaid = 0;
      let totalPending = 0;
      let totalOverdue = 0;

      for (const r of allRemittances) {
        const driverKey = (r.username || '').toLowerCase().trim();
        if (assignedDrivers.includes(driverKey)) {
          const st = (r.status || '').toLowerCase().trim();
          if (st === 'paid') {
            totalPaid += parseFloat(r.amountpaid || '0');
          } else if (st === 'pending') {
            totalPending += parseFloat(r.expectedamount || '0');
          } else if (st === 'overdue') {
            totalOverdue += parseFloat(r.expectedamount || '0');
          }
        }
      }

      return {
        manager: m.username,
        firstname: m.firstname,
        lastname: m.lastname,
        email: m.email,
        state: m.plantype,
        image: m.image,
        assigned_drivers: assignedDrivers.length,
        manager_total_paid: totalPaid,
        manager_total_pending: totalPending,
        manager_total_overdue: totalOverdue,
        drivers: assignedDrivers
      };
    });

    return successResponse({
      telemetry: summary,
      remittances,
      manager_summaries: managersOverview
    });
  } catch (error: any) {
    console.error('[Admin Manager Activities GET Error]:', error);
    return errorResponse(error.message || 'Failed to fetch manager activities.', 500);
  }
}

export async function POST(req: NextRequest) {
  try {
    const authResult = await requireAuth(['admin', 'manager']);
    if ('status' in authResult) return authResult;

    const body = await req.json();
    const { action, id, status, amountpaid } = body;

    if (action === 'update_status') {
      if (!id || !status) {
        return errorResponse('Remittance ID and new status are required.', 400);
      }

      const updateFields: string[] = ['status = ?'];
      const updateParams: any[] = [status.toLowerCase()];

      if (status.toLowerCase() === 'paid' && amountpaid !== undefined) {
        updateFields.push('amountpaid = ?');
        updateParams.push(amountpaid);
      }

      updateParams.push(id);

      await execute(`UPDATE remittances SET ${updateFields.join(', ')} WHERE id = ?`, updateParams);

      return successResponse({ id, status }, `Remittance status updated to ${status}.`);
    }

    if (action === 'delete') {
      if (!id) return errorResponse('Remittance ID is required.', 400);

      await execute('DELETE FROM remittances WHERE id = ?', [id]);
      return successResponse({ id }, 'Remittance log deleted.');
    }

    return errorResponse('Invalid action specified.', 400);
  } catch (error: any) {
    console.error('[Admin Manager Activities POST Error]:', error);
    return errorResponse(error.message || 'Failed to process remittance action.', 500);
  }
}
