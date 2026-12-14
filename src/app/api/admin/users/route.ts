import { NextRequest } from 'next/server';
import { query, queryRow, execute, withTransaction } from '@/lib/db';
import { requireAuth, successResponse, errorResponse } from '@/lib/session';
import { hashPassword } from '@/lib/auth';

export async function GET(req: NextRequest) {
  try {
    const authResult = await requireAuth(['admin', 'manager']);
    if ('status' in authResult) return authResult;

    const searchParams = req.nextUrl.searchParams;
    const search = searchParams.get('search') || '';
    const status = searchParams.get('status') || '';
    const verified = searchParams.get('verified') || '';
    const isVerified = searchParams.get('is_verified');
    const page = Math.max(1, parseInt(searchParams.get('page') || '1', 10));
    const limit = Math.max(1, Math.min(100, parseInt(searchParams.get('limit') || '10', 10)));
    const offset = (page - 1) * limit;

    // 1. Stat Card Totals (Global, independent of table filters)
    // Non-admin, non-manager, non-driver user accounts
    const [totalRow, activeRow, bannedRow, emailUnverifiedRow, kycPendingRow] = await Promise.all([
      queryRow<{ c: number }>(
        `SELECT COUNT(*) AS c FROM users WHERE role NOT IN ('admin', 'manager', 'driver')`
      ),
      queryRow<{ c: number }>(
        `SELECT COUNT(*) AS c FROM users WHERE role NOT IN ('admin', 'manager', 'driver') AND status = 'active'`
      ),
      queryRow<{ c: number }>(
        `SELECT COUNT(*) AS c FROM users WHERE role NOT IN ('admin', 'manager', 'driver') AND (status = 'suspended' OR status = 'banned')`
      ),
      queryRow<{ c: number }>(
        `SELECT COUNT(*) AS c FROM users WHERE role NOT IN ('admin', 'manager', 'driver') AND is_verified = 0`
      ),
      queryRow<{ c: number }>(
        `SELECT COUNT(*) AS c FROM users WHERE role NOT IN ('admin', 'manager', 'driver') AND (verified = 'pending' OR verified = 1)`
      ),
    ]);

    // 2. Build Prepared Query for Filtered Table
    const whereConditions: string[] = ["role NOT IN ('admin', 'manager', 'driver')"];
    const params: any[] = [];

    // Search input: username, email, firstname, lastname
    if (search.trim()) {
      whereConditions.push(
        '(username LIKE ? OR email LIKE ? OR firstname LIKE ? OR lastname LIKE ?)'
      );
      const like = `%${search.trim()}%`;
      params.push(like, like, like, like);
    }

    // Status filter
    if (status && status !== 'all') {
      if (status === 'suspended' || status === 'banned') {
        whereConditions.push("(status = 'suspended' OR status = 'banned')");
      } else {
        whereConditions.push('status = ?');
        params.push(status);
      }
    }

    // KYC filter (verified)
    if (verified && verified !== 'all') {
      if (verified === 'pending' || verified === '1') {
        whereConditions.push("(verified = 'pending' OR verified = 1)");
      } else if (verified === 'approved' || verified === 'verified' || verified === '2') {
        whereConditions.push("(verified = 'approved' OR verified = 'verified' OR verified = 2)");
      } else if (verified === 'rejected' || verified === '3') {
        whereConditions.push("(verified = 'rejected' OR verified = 3)");
      } else if (verified === '0' || verified === 'not_submitted') {
        whereConditions.push("(verified = 0 OR verified IS NULL OR verified = '')");
      } else {
        whereConditions.push('verified = ?');
        params.push(verified);
      }
    }

    // Email verification filter (is_verified)
    if (isVerified !== null && isVerified !== '' && isVerified !== 'all') {
      whereConditions.push('is_verified = ?');
      params.push(parseInt(isVerified, 10));
    }

    const whereSql = whereConditions.join(' AND ');

    // Filtered count
    const countRow = await queryRow<{ total: number }>(
      `SELECT COUNT(*) AS total FROM users WHERE ${whereSql}`,
      params
    );
    const filteredTotal = countRow?.total || 0;

    // Paginated users
    const users = await query<any>(
      `SELECT id, code, username, firstname, lastname, email, phone, role, status,
              funds, verified, is_verified, date, time, image, nin, gender, countryname
       FROM users
       WHERE ${whereSql}
       ORDER BY id DESC
       LIMIT ? OFFSET ?`,
      [...params, limit, offset]
    );

    return successResponse({
      users: users || [],
      stats: {
        totalUsers: totalRow?.c || 0,
        activeUsers: activeRow?.c || 0,
        bannedUsers: bannedRow?.c || 0,
        emailUnverified: emailUnverifiedRow?.c || 0,
        kycPending: kycPendingRow?.c || 0,
      },
      pagination: {
        total: filteredTotal,
        page,
        limit,
        totalPages: Math.max(1, Math.ceil(filteredTotal / limit)),
      },
    });
  } catch (err: any) {
    return errorResponse(err.message || 'Failed to fetch users.', 500);
  }
}

export async function POST(req: NextRequest) {
  try {
    const authResult = await requireAuth(['admin', 'manager']);
    if ('status' in authResult) return authResult;

    const body = await req.json();
    const { action, bulk_action, username, usernames, id, ids } = body;

    // ----------------------------------------------------
    // BULK ACTIONS
    // ----------------------------------------------------
    const targetBulkAction = bulk_action || (action === 'bulk' ? body.bulkType : null);
    if (targetBulkAction) {
      const rawUsernames = Array.isArray(usernames)
        ? usernames
        : Array.isArray(ids)
        ? ids
        : [];

      const targetList = rawUsernames.map((u: any) => String(u).trim()).filter(Boolean);

      if (targetList.length === 0) {
        return errorResponse('No users selected for bulk action.', 400);
      }

      // Bulk Delete
      if (targetBulkAction === 'delete') {
        await withTransaction(async (conn) => {
          for (const u of targetList) {
            const isNumeric = !isNaN(Number(u)) && Number(u) > 0;
            const userCond = isNumeric ? 'id = ? OR username = ?' : 'username = ?';
            const userParams = isNumeric ? [Number(u), u] : [u];

            // Resolve target username if numeric
            let targetUsername = u;
            if (isNumeric) {
              const [userRows]: any = await conn.execute(
                `SELECT username FROM users WHERE id = ? LIMIT 1`,
                [Number(u)]
              );
              if (userRows && userRows.length > 0) {
                targetUsername = userRows[0].username;
              }
            }

            // Delete associated data
            await conn.execute(`DELETE FROM userearnings WHERE username = ?`, [targetUsername]);
            await conn.execute(`DELETE FROM referrals WHERE username = ?`, [targetUsername]);
            await conn.execute(`DELETE FROM fundwallet WHERE username = ?`, [targetUsername]);
            await conn.execute(`DELETE FROM virtualaccounts WHERE username = ?`, [targetUsername]);
            await conn.execute(`DELETE FROM users WHERE ${userCond}`, userParams);
          }
        });

        return successResponse(
          { count: targetList.length },
          `Successfully deleted ${targetList.length} user(s) and all associated records.`
        );
      }

      // Bulk Suspend
      if (targetBulkAction === 'suspendUser' || targetBulkAction === 'suspend') {
        for (const u of targetList) {
          const isNumeric = !isNaN(Number(u)) && Number(u) > 0;
          await execute(
            `UPDATE users SET status = 'suspended' WHERE ${isNumeric ? 'id = ? OR username = ?' : 'username = ?'}`,
            isNumeric ? [Number(u), u] : [u]
          );
        }
        return successResponse(
          { count: targetList.length },
          `Successfully suspended ${targetList.length} user(s).`
        );
      }

      // Bulk Activate
      if (targetBulkAction === 'activate') {
        for (const u of targetList) {
          const isNumeric = !isNaN(Number(u)) && Number(u) > 0;
          await execute(
            `UPDATE users SET status = 'active' WHERE ${isNumeric ? 'id = ? OR username = ?' : 'username = ?'}`,
            isNumeric ? [Number(u), u] : [u]
          );
        }
        return successResponse(
          { count: targetList.length },
          `Successfully activated ${targetList.length} user(s).`
        );
      }

      // Bulk Verify Email
      if (targetBulkAction === 'vendor' || targetBulkAction === 'verify') {
        for (const u of targetList) {
          const isNumeric = !isNaN(Number(u)) && Number(u) > 0;
          await execute(
            `UPDATE users SET is_verified = 1 WHERE ${isNumeric ? 'id = ? OR username = ?' : 'username = ?'}`,
            isNumeric ? [Number(u), u] : [u]
          );
        }
        return successResponse(
          { count: targetList.length },
          `Successfully verified email for ${targetList.length} user(s).`
        );
      }

      return errorResponse('Invalid bulk action specified.', 400);
    }

    // ----------------------------------------------------
    // SINGLE USER ACTIONS
    // ----------------------------------------------------
    const targetUser = username || id || body.user_id;
    if (!targetUser) {
      return errorResponse('Username or User ID is required.', 400);
    }

    const isNumeric = !isNaN(Number(targetUser)) && Number(targetUser) > 0;
    const userWhere = isNumeric ? 'id = ? OR username = ?' : 'username = ?';
    const userParams = isNumeric ? [Number(targetUser), String(targetUser)] : [String(targetUser)];

    // 1. Verify User Email (action: vendor or verify)
    if (action === 'vendor' || action === 'verify') {
      await execute(`UPDATE users SET is_verified = 1 WHERE ${userWhere}`, userParams);
      return successResponse(
        { username: targetUser },
        `User ${targetUser} email verified successfully.`
      );
    }

    // 2. Unverify Email
    if (action === 'unverify') {
      await execute(`UPDATE users SET is_verified = 0 WHERE ${userWhere}`, userParams);
      return successResponse(
        { username: targetUser },
        `User ${targetUser} email set to unverified.`
      );
    }

    // 3. Suspend User (action: suspendUser or suspend)
    if (action === 'suspendUser' || action === 'suspend') {
      await execute(`UPDATE users SET status = 'suspended' WHERE ${userWhere}`, userParams);
      return successResponse(
        { username: targetUser },
        `User ${targetUser} has been suspended immediately.`
      );
    }

    // 4. Activate User (action: activate)
    if (action === 'activate') {
      await execute(`UPDATE users SET status = 'active' WHERE ${userWhere}`, userParams);
      return successResponse(
        { username: targetUser },
        `User ${targetUser} has been activated successfully.`
      );
    }

    // 5. Delete User (action: delete or deleteUser)
    if (action === 'delete' || action === 'deleteUser') {
      let resolvedUsername = String(targetUser);

      // Fetch username if numeric
      if (isNumeric) {
        const uRow = await queryRow<{ username: string }>(
          `SELECT username FROM users WHERE id = ? LIMIT 1`,
          [Number(targetUser)]
        );
        if (uRow?.username) resolvedUsername = uRow.username;
      }

      await withTransaction(async (conn) => {
        await conn.execute(`DELETE FROM userearnings WHERE username = ?`, [resolvedUsername]);
        await conn.execute(`DELETE FROM referrals WHERE username = ?`, [resolvedUsername]);
        await conn.execute(`DELETE FROM fundwallet WHERE username = ?`, [resolvedUsername]);
        await conn.execute(`DELETE FROM virtualaccounts WHERE username = ?`, [resolvedUsername]);
        await conn.execute(`DELETE FROM users WHERE ${userWhere}`, userParams);
      });

      return successResponse(
        { username: resolvedUsername },
        `User ${resolvedUsername} and all associated records permanently deleted.`
      );
    }

    // 6. Update User Profile & Balances (action: edit or update)
    if (action === 'edit' || action === 'update') {
      const {
        firstname,
        lastname,
        email,
        phone,
        status: newStatus,
        funds,
        verified: kycVerified,
        is_verified: emailVerified,
        password,
      } = body;

      const fields: string[] = [];
      const updateParams: any[] = [];

      if (firstname !== undefined) {
        fields.push('firstname = ?');
        updateParams.push(firstname);
      }
      if (lastname !== undefined) {
        fields.push('lastname = ?');
        updateParams.push(lastname);
      }
      if (email !== undefined) {
        fields.push('email = ?');
        updateParams.push(email);
      }
      if (phone !== undefined) {
        fields.push('phone = ?');
        updateParams.push(phone);
      }
      if (newStatus !== undefined) {
        fields.push('status = ?');
        updateParams.push(newStatus);
      }
      if (funds !== undefined) {
        fields.push('funds = ?');
        updateParams.push(String(funds));
      }
      if (kycVerified !== undefined) {
        fields.push('verified = ?');
        updateParams.push(Number(kycVerified));
      }
      if (emailVerified !== undefined) {
        fields.push('is_verified = ?');
        updateParams.push(Number(emailVerified));
      }
      if (password && String(password).trim().length >= 6) {
        const hashed = await hashPassword(String(password).trim());
        fields.push('password = ?');
        updateParams.push(hashed);
      }

      if (fields.length === 0) {
        return errorResponse('No update fields provided.', 400);
      }

      await execute(
        `UPDATE users SET ${fields.join(', ')} WHERE ${userWhere}`,
        [...updateParams, ...userParams]
      );

      return successResponse(
        { username: targetUser },
        `User ${targetUser} profile updated successfully.`
      );
    }

    return errorResponse('Unsupported action.', 400);
  } catch (err: any) {
    return errorResponse(err.message || 'Failed to process user action.', 500);
  }
}

export async function DELETE(req: NextRequest) {
  try {
    const authResult = await requireAuth(['admin', 'manager']);
    if ('status' in authResult) return authResult;

    const searchParams = req.nextUrl.searchParams;
    let target = searchParams.get('username') || searchParams.get('id');

    // Also support reading from body if present
    try {
      const body = await req.json();
      if (body) {
        if (body.username) target = String(body.username);
        else if (body.id) target = String(body.id);
      }
    } catch {
      // Body is optional
    }

    if (!target) {
      return errorResponse('Username or User ID is required.', 400);
    }

    const isNumeric = !isNaN(Number(target)) && Number(target) > 0;
    const userWhere = isNumeric ? 'id = ? OR username = ?' : 'username = ?';
    const userParams = isNumeric ? [Number(target), String(target)] : [String(target)];

    let resolvedUsername = String(target);
    if (isNumeric) {
      const uRow = await queryRow<{ username: string }>(
        `SELECT username FROM users WHERE id = ? LIMIT 1`,
        [Number(target)]
      );
      if (uRow?.username) resolvedUsername = uRow.username;
    }

    await withTransaction(async (conn) => {
      await conn.execute(`DELETE FROM userearnings WHERE username = ?`, [resolvedUsername]);
      await conn.execute(`DELETE FROM referrals WHERE username = ?`, [resolvedUsername]);
      await conn.execute(`DELETE FROM fundwallet WHERE username = ?`, [resolvedUsername]);
      await conn.execute(`DELETE FROM virtualaccounts WHERE username = ?`, [resolvedUsername]);
      await conn.execute(`DELETE FROM users WHERE ${userWhere}`, userParams);
    });

    return successResponse(
      { username: resolvedUsername },
      `User ${resolvedUsername} deleted successfully.`
    );
  } catch (err: any) {
    return errorResponse(err.message || 'Failed to delete user.', 500);
  }
}
