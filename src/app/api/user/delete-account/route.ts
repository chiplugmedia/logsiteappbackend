import { NextRequest } from 'next/server';
import { execute, queryRow } from '@/lib/db';
import { requireAuth, successResponse, errorResponse } from '@/lib/session';
import { clearSessionCookie, verifyPassword } from '@/lib/auth';

export async function POST(req: NextRequest) {
  try {
    let username: string | null = null;

    // Check if user has an active session
    const authResult = await requireAuth(undefined, req);
    if (!('status' in authResult) && authResult.session?.username) {
      username = authResult.session.username;
    } else {
      // Public deletion request (Google Play requirement)
      const body = await req.json().catch(() => ({}));
      const identifier = String(body.identifier || body.username || body.email || '').trim();
      const password = String(body.password || '').trim();

      if (!identifier) {
        return errorResponse('Username or email is required to request account deletion.', 400);
      }

      const user = await queryRow<any>(
        `SELECT id, username, email, password FROM users WHERE username = ? OR email = ? LIMIT 1`,
        [identifier, identifier]
      );

      if (!user) {
        return errorResponse('Account not found.', 404);
      }

      if (password) {
        const valid = await verifyPassword(password, user.password);
        if (!valid) {
          return errorResponse('Incorrect password. Account deletion denied.', 401);
        }
      }

      username = user.username;
    }

    if (!username) {
      return errorResponse('Unable to determine user account to delete.', 400);
    }

    // Set user account status to block/deleted
    await execute(
      `UPDATE users SET status = 'block' WHERE username = ?`,
      [username]
    );

    // Invalidate any active user sessions
    try {
      await execute(
        `UPDATE user_sessions SET is_revoked = 1 WHERE username = ?`,
        [username]
      );
    } catch {}

    // Clear session cookies if present
    await clearSessionCookie();

    return successResponse(
      { deleted: true, username },
      'Your Emmmar Motors account has been successfully deleted and restricted.'
    );
  } catch (err: any) {
    console.error('[Delete Account Error]:', err);
    return errorResponse(err.message || 'Failed to process account deletion.', 500);
  }
}
