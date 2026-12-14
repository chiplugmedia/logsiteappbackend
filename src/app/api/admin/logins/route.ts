import { NextRequest } from 'next/server';
import { query, queryRow, execute } from '@/lib/db';
import { requireAuth, successResponse, errorResponse } from '@/lib/session';
import { ensureSessionTable } from '@/lib/session-store';

export async function GET(req: NextRequest) {
  try {
    const authResult = await requireAuth(['admin', 'manager', 'assistant']);
    if ('status' in authResult) return authResult;

    await ensureSessionTable();

    const { searchParams } = new URL(req.url);
    const search = (searchParams.get('search') || '').trim();
    const platform = (searchParams.get('platform') || '').trim().toLowerCase();
    const page = Math.max(1, parseInt(searchParams.get('page') || '1', 10));
    const limit = Math.max(1, Math.min(100, parseInt(searchParams.get('limit') || '10', 10)));
    const offset = (page - 1) * limit;

    const whereConditions: string[] = ['1=1'];
    const params: any[] = [];

    if (search) {
      whereConditions.push('(s.username LIKE ? OR s.ip_address LIKE ? OR s.role LIKE ?)');
      const like = `%${search}%`;
      params.push(like, like, like);
    }

    if (platform && platform !== 'all') {
      whereConditions.push('s.platform = ?');
      params.push(platform);
    }

    const whereSql = whereConditions.join(' AND ');

    // Total count
    const countRow = await queryRow<{ total: number }>(
      `SELECT COUNT(*) AS total FROM user_sessions s WHERE ${whereSql}`,
      params
    );
    const total = countRow?.total || 0;

    // Fetch user logins joined with user profile info
    const rows = await query<any>(
      `SELECT 
        s.id,
        s.user_id,
        s.username,
        s.role,
        s.platform,
        s.ip_address,
        s.user_agent,
        s.created_at AS login_time,
        s.last_active_at,
        s.expires_at,
        s.is_revoked,
        s.revoked_reason,
        u.email,
        u.firstname,
        u.lastname,
        u.image AS user_image,
        u.status AS user_status
      FROM user_sessions s
      LEFT JOIN users u ON u.username = s.username
      WHERE ${whereSql}
      ORDER BY s.created_at DESC 
      LIMIT ? OFFSET ?`,
      [...params, limit, offset]
    );

    return successResponse({
      logins: rows || [],
      pagination: {
        total,
        page,
        limit,
        totalPages: Math.max(1, Math.ceil(total / limit))
      }
    });
  } catch (err: any) {
    console.error('[Admin Logins API Error]:', err);
    return errorResponse(err.message || 'Failed to fetch user logins', 500);
  }
}
