import { NextRequest } from 'next/server';
import { queryRow, execute } from '@/lib/db';
import { sendMail } from '@/lib/email';
import { requireAuth, successResponse, errorResponse } from '@/lib/session';

export async function GET(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const authResult = await requireAuth(['admin', 'manager', 'assistant']);
  if ('status' in authResult) return authResult;

  const { id } = await params;

  const kyc = await queryRow<any>(
    `SELECT k.*, u.email, u.phone AS user_phone, u.verified AS user_verified_status
     FROM kyc_verifications k
     JOIN users u ON CONVERT(k.username USING utf8mb4) = CONVERT(u.username USING utf8mb4)
     WHERE k.id = ? OR k.username = ? LIMIT 1`,
    [id, id]
  );

  if (!kyc) {
    return errorResponse('KYC record not found.', 404);
  }

  return successResponse({ kyc });
}

export async function POST(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const authResult = await requireAuth(['admin', 'manager', 'assistant']);
  if ('status' in authResult) return authResult;

  const { id } = await params;
  const { action, reason } = await req.json();

  if (!['approve', 'reject'].includes(action)) {
    return errorResponse('Valid action (approve or reject) is required.', 400);
  }

  const kyc = await queryRow<any>(
    `SELECT k.*, u.email FROM kyc_verifications k
     JOIN users u ON CONVERT(k.username USING utf8mb4) = CONVERT(u.username USING utf8mb4)
     WHERE k.id = ? OR k.username = ? LIMIT 1`,
    [id, id]
  );

  if (!kyc) {
    return errorResponse('KYC record not found.', 404);
  }

  const newStatus = action === 'approve' ? 'approved' : 'rejected';
  const userVerifiedVal = action === 'approve' ? 2 : 3;

  await execute(`UPDATE kyc_verifications SET status = ? WHERE id = ?`, [newStatus, kyc.id]);
  await execute(`UPDATE users SET verified = ? WHERE username = ?`, [userVerifiedVal, kyc.username]);

  // Send Notification Email
  sendMail({
    to: kyc.email,
    recipientName: kyc.firstname || kyc.username,
    subject: `KYC Verification Status: ${action === 'approve' ? 'Approved' : 'Rejected'}`,
    type: 'accountVerify',
    data: {
      status: action === 'approve' ? 'Approved' : 'Rejected',
      message: action === 'approve'
        ? 'Congratulations, your identity documents have been verified and full account privileges are now active.'
        : `Your KYC submission could not be approved. Reason: ${reason || 'Document or selfie clarity did not meet compliance requirements. Please resubmit.'}`
    }
  }).catch(() => {});

  return successResponse({}, `KYC submission marked as ${newStatus}.`);
}

export { POST as PUT };

