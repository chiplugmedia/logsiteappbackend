import { NextRequest } from 'next/server';
import { query, queryRow, execute } from '@/lib/db';
import { requireAuth, successResponse, errorResponse } from '@/lib/session';
import { revokeAllUserSessions } from '@/lib/session-store';

export const dynamic = 'force-dynamic';

/**
 * Admin → Users Management → Admins
 *  GET                         → every admin account
 *  GET ?find=<text>            → non-admin users matching username / email / phone (to promote)
 *  POST { action: 'promote', id }  → make that user an admin
 *  POST { action: 'demote',  id }  → back to a normal user
 *
 * The role lives in the login token, so the changed user's sessions are signed out:
 * the new role applies from their next login.
 */

const COLS = `id, code, username, firstname, lastname, email, phone, role, status, is_verified, date, time, image`;

export async function GET(req: NextRequest) {
  try {
    const auth = await requireAuth(['admin']);
    if ('status' in auth) return auth;

    const find = (req.nextUrl.searchParams.get('find') || '').trim();
    if (find) {
      if (find.length < 2) return successResponse({ users: [] });
      const term = `%${find}%`;
      const users = await query<any>(
        `SELECT ${COLS} FROM users
          WHERE role <> 'admin' AND (username LIKE ? OR email LIKE ? OR phone LIKE ? OR firstname LIKE ? OR lastname LIKE ?)
          ORDER BY (username = ? OR email = ?) DESC, id DESC LIMIT 10`,
        [term, term, term, term, term, find, find]
      );
      return successResponse({ users });
    }

    const admins = await query<any>(`SELECT ${COLS} FROM users WHERE role = 'admin' ORDER BY id ASC`);
    return successResponse({ admins, me: auth.session.userId });
  } catch (error: any) {
    console.error('[Admin Admins GET Error]:', error);
    return errorResponse(error.message || 'Failed to load admins.', 500);
  }
}

export async function POST(req: NextRequest) {
  try {
    const auth = await requireAuth(['admin']);
    if ('status' in auth) return auth;

    const body = await req.json().catch(() => ({}));
    const action = String(body.action || '');
    const id = Number(body.id);
    if (!Number.isInteger(id) || id <= 0) return errorResponse('Choose a user.', 400);

    const user = await queryRow<any>('SELECT id, username, role, status FROM users WHERE id = ?', [id]);
    if (!user) return errorResponse('User not found.', 404);

    if (action === 'promote') {
      if (user.role === 'admin') return errorResponse(`${user.username} is already an admin.`, 409);
      const st = String(user.status || '').toLowerCase();
      if (st === 'suspended' || st === 'banned') return errorResponse(`${user.username} is banned. Unban the account first.`, 400);
      await execute(`UPDATE users SET role = 'admin' WHERE id = ?`, [id]);
      await revokeAllUserSessions(id, 'ROLE_CHANGED');
      console.info('[Admins] promoted', user.username, 'by', auth.session.username);
      return successResponse({}, `${user.username} is now an admin. They get admin access the next time they log in.`);
    }

    if (action === 'demote') {
      if (user.role !== 'admin') return errorResponse(`${user.username} is not an admin.`, 400);
      if (id === auth.session.userId) return errorResponse('You cannot remove your own admin access.', 400);
      const left = await queryRow<any>(`SELECT COUNT(*) AS c FROM users WHERE role = 'admin' AND id <> ?`, [id]);
      if (Number(left?.c || 0) < 1) return errorResponse('There must be at least one admin.', 400);
      await execute(`UPDATE users SET role = 'user' WHERE id = ?`, [id]);
      await revokeAllUserSessions(id, 'ROLE_CHANGED');
      console.info('[Admins] demoted', user.username, 'by', auth.session.username);
      return successResponse({}, `${user.username} is no longer an admin and has been signed out.`);
    }

    return errorResponse('Unknown action.', 400);
  } catch (error: any) {
    console.error('[Admin Admins POST Error]:', error);
    return errorResponse(error.message || 'Request failed.', 500);
  }
}
