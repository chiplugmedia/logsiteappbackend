import { NextRequest } from 'next/server';
import { query, queryRow, execute, withTransaction } from '@/lib/db';
import { requireAuth, successResponse, errorResponse } from '@/lib/session';
import { sendMail } from '@/lib/email';

export async function GET(req: NextRequest) {
  try {
    const authResult = await requireAuth(['admin', 'manager', 'assistant']);
    if ('status' in authResult) return authResult;

    const { searchParams } = new URL(req.url);
    const status = (searchParams.get('status') || '').trim().toLowerCase();
    const search = (searchParams.get('search') || '').trim();

    // 1. Global Stat Totals (always global, independent of filters)
    const [totalRow, approvedRow, pendingRow, rejectedRow] = await Promise.all([
      queryRow<{ c: number }>('SELECT COUNT(*) AS c FROM kyc_verifications'),
      queryRow<{ c: number }>("SELECT COUNT(*) AS c FROM kyc_verifications WHERE LOWER(status) = 'approved'"),
      queryRow<{ c: number }>("SELECT COUNT(*) AS c FROM kyc_verifications WHERE LOWER(status) = 'pending'"),
      queryRow<{ c: number }>("SELECT COUNT(*) AS c FROM kyc_verifications WHERE LOWER(status) = 'rejected'")
    ]);

    const stats = {
      totalSubmissions: Number(totalRow?.c || 0),
      approved: Number(approvedRow?.c || 0),
      pending: Number(pendingRow?.c || 0),
      rejected: Number(rejectedRow?.c || 0)
    };

    // 2. Build Filtered Query
    const whereConditions: string[] = [];
    const params: any[] = [];

    if (status && status !== 'all') {
      whereConditions.push('LOWER(k.status) = ?');
      params.push(status);
    }

    if (search) {
      const term = `%${search}%`;
      whereConditions.push('(k.username LIKE ? OR k.document_type LIKE ? OR u.email LIKE ? OR u.firstname LIKE ? OR u.lastname LIKE ?)');
      params.push(term, term, term, term, term);
    }

    const whereSql = whereConditions.length > 0 ? `WHERE ${whereConditions.join(' AND ')}` : '';

    const kycList = await query<any>(
      `SELECT k.*, u.email, u.firstname, u.lastname, u.image AS profile_image, u.phone AS user_phone, u.code AS user_code, u.verified AS user_verified_status
       FROM kyc_verifications k
       LEFT JOIN users u ON CONVERT(k.username USING utf8mb4) = CONVERT(u.username USING utf8mb4)
       ${whereSql}
       ORDER BY k.id DESC`,
      params
    );

    return successResponse({
      stats,
      kycList
    });
  } catch (error: any) {
    console.error('[Admin KYC GET Error]:', error);
    return errorResponse(error.message || 'Failed to fetch KYC records.', 500);
  }
}

export async function DELETE(req: NextRequest) {
  try {
    const authResult = await requireAuth(['admin']);
    if ('status' in authResult) return authResult;

    const { searchParams } = new URL(req.url);
    let id = searchParams.get('id');

    if (!id) {
      try {
        const body = await req.json();
        id = body?.id;
      } catch (_) {}
    }

    if (!id) {
      return errorResponse('KYC Record ID is required for deletion.', 400);
    }

    const recordId = Number(id);

    // Locate the record first
    const kyc = await queryRow<{ id: number; username: string }>(
      'SELECT id, username FROM kyc_verifications WHERE id = ? LIMIT 1',
      [recordId]
    );

    if (!kyc) {
      return errorResponse('KYC record not found.', 404);
    }

    await withTransaction(async (conn) => {
      // 1. Delete from kyc_verifications
      await conn.execute('DELETE FROM kyc_verifications WHERE id = ?', [recordId]);

      // 2. Reset user's verification state to 0 (Not Submitted)
      await conn.execute('UPDATE users SET verified = 0 WHERE username = ?', [kyc.username]);
    });

    return successResponse({ id: recordId }, `KYC submission for ${kyc.username} deleted successfully.`);
  } catch (error: any) {
    console.error('[Admin KYC DELETE Error]:', error);
    return errorResponse(error.message || 'Failed to delete KYC record.', 500);
  }
}

export async function POST(req: NextRequest) {
  try {
    const authResult = await requireAuth(['admin', 'manager', 'assistant']);
    if ('status' in authResult) return authResult;

    const body = await req.json();
    const { id, action, reason } = body;

    if (!id || !action || !['approve', 'reject'].includes(action)) {
      return errorResponse('Valid record ID and action (approve or reject) are required.', 400);
    }

    const recordId = Number(id);

    const kyc = await queryRow<any>(
      `SELECT k.*, u.email, u.firstname FROM kyc_verifications k
       JOIN users u ON CONVERT(k.username USING utf8mb4) = CONVERT(u.username USING utf8mb4)
       WHERE k.id = ? LIMIT 1`,
      [recordId]
    );

    if (!kyc) {
      return errorResponse('KYC record not found.', 404);
    }

    const newStatus = action === 'approve' ? 'approved' : 'rejected';
    const userVerifiedVal = action === 'approve' ? 2 : 3;

    await withTransaction(async (conn) => {
      if (action === 'approve') {
        await conn.execute(
          "UPDATE kyc_verifications SET status = 'approved', approved_at = NOW(), processed_by = 'ADMIN' WHERE id = ?",
          [recordId]
        );
      } else {
        await conn.execute(
          "UPDATE kyc_verifications SET status = 'rejected', rejectionreason = ?, reject_at = NOW(), processed_by = 'ADMIN' WHERE id = ?",
          [reason || 'Verification rejected by administrator', recordId]
        );
      }

      await conn.execute('UPDATE users SET verified = ? WHERE username = ?', [userVerifiedVal, kyc.username]);
    });

    // Send email notification safely
    sendMail({
      to: kyc.email,
      recipientName: kyc.firstname || kyc.username,
      subject: `KYC Verification Status: ${action === 'approve' ? 'Approved' : 'Rejected'}`,
      type: 'accountVerify',
      data: {
        status: action === 'approve' ? 'Approved' : 'Rejected',
        message: action === 'approve'
          ? 'Congratulations, your identity documents have been verified and full account privileges are now active.'
          : `Your KYC submission could not be approved. Reason: ${reason || 'Document clarity or information mismatch.'}`
      }
    }).catch(() => {});

    return successResponse({ id: recordId, status: newStatus }, `KYC submission marked as ${newStatus}.`);
  } catch (error: any) {
    console.error('[Admin KYC POST Error]:', error);
    return errorResponse(error.message || 'Failed to process KYC review.', 500);
  }
}
