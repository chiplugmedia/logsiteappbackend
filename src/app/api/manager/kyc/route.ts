import { query } from '@/lib/db';
import { requireAuth, successResponse } from '@/lib/session';

export async function GET() {
  const authResult = await requireAuth(['manager', 'assistant', 'admin']);
  if ('status' in authResult) return authResult;

  const kycList = await query<any>(`
    SELECT k.id, k.username, k.firstname, k.lastname, k.document_type, k.status, k.created_at, u.email
    FROM kyc_verifications k
    JOIN users u ON CONVERT(k.username USING utf8mb4) = CONVERT(u.username USING utf8mb4)
    WHERE k.status = 'pending'
    ORDER BY k.id DESC
  `);

  return successResponse({ kycList });
}

