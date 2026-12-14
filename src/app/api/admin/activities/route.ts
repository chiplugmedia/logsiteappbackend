import { query, queryRow } from '@/lib/db';
import { requireAuth, successResponse, errorResponse } from '@/lib/session';
import { NextRequest } from 'next/server';

export async function GET(req: NextRequest) {
  try {
    const authResult = await requireAuth(['admin', 'manager']);
    if ('status' in authResult) return authResult;

    const { searchParams } = new URL(req.url);
    const search = searchParams.get('search') || '';
    const type = searchParams.get('type') || '';
    const dateFrom = searchParams.get('date_from') || '';
    const dateTo = searchParams.get('date_to') || '';
    const page = Math.max(1, parseInt(searchParams.get('page') || '1'));
    const limit = Math.max(1, Math.min(100, parseInt(searchParams.get('limit') || '10')));
    const offset = (page - 1) * limit;

    const whereConditions: string[] = ['1=1'];
    const params: any[] = [];

    if (search.trim()) {
      whereConditions.push('(u.username LIKE ? OR u.reference LIKE ? OR u.type LIKE ?)');
      const like = `%${search.trim()}%`;
      params.push(like, like, like);
    }

    if (type && type !== 'all') {
      whereConditions.push('u.type = ?');
      params.push(type);
    }

    if (dateFrom) {
      whereConditions.push('u.date >= ?');
      params.push(`${dateFrom} 00:00:00`);
    }

    if (dateTo) {
      whereConditions.push('u.date <= ?');
      params.push(`${dateTo} 23:59:59`);
    }

    const whereSql = whereConditions.join(' AND ');

    // Count filtered records
    const countRow = await queryRow<{ total: number }>(
      `SELECT COUNT(*) AS total FROM userearnings u WHERE ${whereSql}`,
      params
    );
    const total = countRow?.total || 0;

    // Fetch paginated activities with user image
    const rows = await query<any>(
      `SELECT 
        u.id, 
        u.username, 
        u.type, 
        u.amount, 
        u.reference, 
        u.time, 
        u.date,
        (
          SELECT usr.image 
          FROM users usr 
          WHERE usr.username = u.username 
          ORDER BY usr.id DESC 
          LIMIT 1
        ) AS user_image
      FROM userearnings u 
      WHERE ${whereSql}
      ORDER BY u.id DESC 
      LIMIT ? OFFSET ?`,
      [...params, limit, offset]
    );

    // Get distinct types for filter dropdown
    const typeRows = await query<any>(
      `SELECT DISTINCT COALESCE(NULLIF(type, ''), 'Unknown') AS type FROM userearnings ORDER BY type ASC`
    );
    const availableTypes = Array.isArray(typeRows) ? typeRows.map((r: any) => r.type) : [];

    return successResponse({
      activities: rows || [],
      pagination: {
        total,
        page,
        limit,
        totalPages: Math.max(1, Math.ceil(total / limit))
      },
      types: availableTypes
    });
  } catch (error: any) {
    return errorResponse(error.message || 'Failed to fetch activities', 500);
  }
}

export async function DELETE(req: NextRequest) {
  try {
    const authResult = await requireAuth(['admin', 'manager']);
    if ('status' in authResult) return authResult;

    const body = await req.json();
    const ids: number[] = Array.isArray(body.ids)
      ? body.ids.map((x: any) => parseInt(x)).filter(Boolean)
      : body.id
      ? [parseInt(body.id)]
      : [];

    if (ids.length === 0) {
      return errorResponse('No activity IDs provided for deletion.', 400);
    }

    const placeholders = ids.map(() => '?').join(',');
    await query(`DELETE FROM userearnings WHERE id IN (${placeholders})`, ids);

    return successResponse({
      message: `${ids.length} activity record(s) deleted successfully.`,
      deletedCount: ids.length
    });
  } catch (error: any) {
    return errorResponse(error.message || 'Failed to delete activity records', 500);
  }
}
