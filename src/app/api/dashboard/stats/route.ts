import { NextRequest } from 'next/server';
import { queryRow } from '@/lib/db';
import { requireAuth, successResponse, errorResponse } from '@/lib/session';

export async function GET(req: NextRequest) {
  const authResult = await requireAuth(['user', 'vendor', 'admin', 'manager', 'driver', 'assistant'], req);
  if ('status' in authResult) return authResult;

  const { session } = authResult;
  const username = session.username;

  // 1. Fetch User Record
  const user = await queryRow<any>(
    `SELECT funds, verified, image, role, status
     FROM users WHERE username = ? LIMIT 1`,
    [username]
  );

  if (!user) {
    return errorResponse('User account not found.', 404);
  }

  // 2. Dedicated Virtual Bank Account (used for wallet funding)
  const virtualAccount = await queryRow<any>(
    `SELECT bankname, accountname, accountnumber, accountreference 
     FROM virtualaccounts 
     WHERE username = ? AND accountnumber IS NOT NULL AND TRIM(accountnumber) <> '' 
     ORDER BY id DESC LIMIT 1`,
    [username]
  );

  // 3. Total Deposited
  const totalDepositRow = await queryRow<{ total: string }>(
    `SELECT SUM(amount) AS total FROM fundwallet WHERE (status = 'success' OR status = 'successful') AND username = ?`,
    [username]
  );

  // 4. Unread Notifications Count
  const unreadRow = await queryRow<{ count: number }>(
    `SELECT COUNT(*) AS count FROM userearnings WHERE username = ? AND (is_read = 0 OR is_read IS NULL OR is_read = '0')`,
    [username]
  );

  return successResponse({
    availableBalance: parseFloat(user.funds || '0'),
    totalDeposited: parseFloat(totalDepositRow?.total || '0'),
    unreadCount: unreadRow?.count || 0,
    virtualAccount: virtualAccount || null
  });
}
