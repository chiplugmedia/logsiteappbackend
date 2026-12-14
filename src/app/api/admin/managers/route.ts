import { NextRequest } from 'next/server';
import { query, queryRow, execute, withTransaction } from '@/lib/db';
import { hashPassword } from '@/lib/auth';
import { requireAuth, successResponse, errorResponse } from '@/lib/session';

export async function GET(req: NextRequest) {
  try {
    const authResult = await requireAuth(['admin']);
    if ('status' in authResult) return authResult;

    const { searchParams } = new URL(req.url);
    const search = (searchParams.get('search') || '').trim();
    const status = (searchParams.get('status') || '').trim().toLowerCase();
    const state = (searchParams.get('state') || '').trim();

    // 1. Stat Card Totals (Global for role = 'manager')
    const [totalRow, activeRow, bannedRow] = await Promise.all([
      queryRow<{ c: number }>("SELECT COUNT(*) AS c FROM users WHERE role = 'manager'"),
      queryRow<{ c: number }>("SELECT COUNT(*) AS c FROM users WHERE role = 'manager' AND status = 'active'"),
      queryRow<{ c: number }>("SELECT COUNT(*) AS c FROM users WHERE role = 'manager' AND status = 'suspended'")
    ]);

    const stats = {
      totalManagers: Number(totalRow?.c || 0),
      activeManagers: Number(activeRow?.c || 0),
      bannedManagers: Number(bannedRow?.c || 0)
    };

    // 2. Filter Conditions
    const whereConditions: string[] = ["role = 'manager'"];
    const params: any[] = [];

    if (search) {
      const term = `%${search}%`;
      whereConditions.push('(username LIKE ? OR email LIKE ? OR firstname LIKE ? OR lastname LIKE ? OR phone LIKE ?)');
      params.push(term, term, term, term, term);
    }

    if (status && status !== 'all') {
      if (status === 'suspended' || status === 'banned') {
        whereConditions.push("(status = 'suspended' OR status = 'banned')");
      } else {
        whereConditions.push('status = ?');
        params.push(status);
      }
    }

    if (state && state !== 'all') {
      whereConditions.push('plantype = ?');
      params.push(state);
    }

    const whereSql = whereConditions.join(' AND ');

    const managers = await query<any>(
      `SELECT id, code, username, firstname, lastname, email, phone, role, status,
              plantype AS state, is_verified, date, time, image, countryname
       FROM users
       WHERE ${whereSql}
       ORDER BY id DESC`,
      params
    );

    return successResponse({
      stats,
      managers
    });
  } catch (error: any) {
    console.error('[Admin Managers GET Error]:', error);
    return errorResponse(error.message || 'Failed to fetch managers list.', 500);
  }
}

export async function POST(req: NextRequest) {
  try {
    const authResult = await requireAuth(['admin']);
    if ('status' in authResult) return authResult;

    const body = await req.json();
    const { action, bulk_action } = body;

    // A. Handle Add Manager (Registration)
    if (action === 'addManager' || action === 'create') {
      const {
        firstname,
        lastname,
        username,
        email,
        phone,
        gender,
        state,
        password,
        confirmpassword
      } = body;

      const fName = (firstname || '').trim();
      const lName = (lastname || '').trim();
      const uName = (username || '').trim();
      const uEmail = (email || '').trim();
      const uPhone = (phone || '').trim();
      const uGender = (gender || 'male').trim();
      const uState = (state || '').trim();
      const pWord = password || '';
      const cWord = confirmpassword || '';

      if (!fName || !lName || !uEmail || !uState || !pWord) {
        return errorResponse('All required fields must be filled.', 400);
      }
      if (!uName) {
        return errorResponse('Enter a Username.', 400);
      }
      if (/\s/.test(uName)) {
        return errorResponse('Username should not contain spaces.', 400);
      }
      if (!/^[A-Za-z0-9_]+$/.test(uName)) {
        return errorResponse('Username may only contain letters, numbers, and underscores.', 400);
      }
      if (pWord !== cWord) {
        return errorResponse('Passwords do not match.', 400);
      }
      if (pWord.length < 6) {
        return errorResponse('Password must be at least 6 characters.', 400);
      }

      // Check existing username, email, phone
      const existingUser = await queryRow<any>(
        'SELECT username, email, phone FROM users WHERE username = ? OR email = ? OR phone = ? LIMIT 1',
        [uName, uEmail, uPhone]
      );

      if (existingUser) {
        if (existingUser.username === uName) {
          return errorResponse('Username already exists.', 409);
        }
        if (existingUser.email === uEmail) {
          return errorResponse('Email already exists.', 409);
        }
        if (existingUser.phone === uPhone) {
          return errorResponse('Phone number already exists.', 409);
        }
      }

      // Hash password
      const hashedPassword = await hashPassword(pWord);

      // Generate 6-char random alphanumeric code
      const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
      let randomCode = '';
      for (let i = 0; i < 6; i++) {
        randomCode += chars.charAt(Math.floor(Math.random() * chars.length));
      }

      await execute(
        `INSERT INTO users (
           code, firstname, lastname, username, phone, is_verified,
           gender, email, password, plantype, countryname,
           role, status, date
         ) VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?, ?, 'Nigeria', 'manager', 'active', NOW())`,
        [randomCode, fName, lName, uName, uPhone, uGender, uEmail, hashedPassword, uState]
      );

      return successResponse({ username: uName, code: randomCode }, 'Manager registered successfully!');
    }

    // B. Handle Single Status / Delete Actions
    if (action === 'suspendUser' || action === 'suspend') {
      const target = body.username;
      if (!target) return errorResponse('Username is required.', 400);

      await execute("UPDATE users SET status = 'suspended' WHERE username = ? AND role = 'manager'", [target]);
      return successResponse({ username: target }, `Manager ${target} has been suspended.`);
    }

    if (action === 'activate') {
      const target = body.username;
      if (!target) return errorResponse('Username is required.', 400);

      await execute("UPDATE users SET status = 'active' WHERE username = ? AND role = 'manager'", [target]);
      return successResponse({ username: target }, `Manager ${target} has been activated.`);
    }

    if (action === 'delete') {
      const target = body.username;
      if (!target) return errorResponse('Username is required.', 400);

      await withTransaction(async (conn) => {
        try { await conn.execute('DELETE FROM userearnings WHERE username = ?', [target]); } catch (_) {}
        try { await conn.execute('DELETE FROM fundwallet WHERE username = ?', [target]); } catch (_) {}
        // Reset vehicles assigned to this manager
        try { await conn.execute('UPDATE vehicles SET manager = NULL WHERE manager = ?', [target]); } catch (_) {}
        await conn.execute("DELETE FROM users WHERE username = ? AND role = 'manager'", [target]);
      });

      return successResponse({ username: target }, `Manager ${target} permanently deleted.`);
    }

    // C. Handle Bulk Actions
    if (bulk_action) {
      const usernames: string[] = Array.isArray(body.usernames) ? body.usernames : [];
      if (usernames.length === 0) {
        return errorResponse('No managers selected for bulk operation.', 400);
      }

      const placeholders = usernames.map(() => '?').join(',');

      if (bulk_action === 'delete') {
        await withTransaction(async (conn) => {
          try { await conn.execute(`UPDATE vehicles SET manager = NULL WHERE manager IN (${placeholders})`, usernames); } catch (_) {}
          await conn.execute(`DELETE FROM users WHERE username IN (${placeholders}) AND role = 'manager'`, usernames);
        });
        return successResponse({ count: usernames.length }, `${usernames.length} managers deleted successfully.`);
      }

      if (bulk_action === 'suspendUser' || bulk_action === 'suspend') {
        await execute(
          `UPDATE users SET status = 'suspended' WHERE username IN (${placeholders}) AND role = 'manager'`,
          usernames
        );
        return successResponse({ count: usernames.length }, `${usernames.length} managers suspended.`);
      }

      if (bulk_action === 'activate') {
        await execute(
          `UPDATE users SET status = 'active' WHERE username IN (${placeholders}) AND role = 'manager'`,
          usernames
        );
        return successResponse({ count: usernames.length }, `${usernames.length} managers activated.`);
      }
    }

    return errorResponse('Invalid action specified.', 400);
  } catch (error: any) {
    console.error('[Admin Managers POST Error]:', error);
    return errorResponse(error.message || 'Failed to process manager action.', 500);
  }
}
