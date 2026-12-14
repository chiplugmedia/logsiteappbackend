import { NextRequest } from 'next/server';
import { query } from '@/lib/db';
import { sendMail } from '@/lib/email';
import { requireAuth, successResponse, errorResponse } from '@/lib/session';

export async function POST(req: NextRequest) {
  const authResult = await requireAuth(['admin']);
  if ('status' in authResult) return authResult;

  const { subject, message, targetRole } = await req.json();

  if (!subject || !message) {
    return errorResponse('Subject and message content are required.', 400);
  }

  let usersQuery = `SELECT email, firstname, username FROM users WHERE is_verified = 1`;
  const params: any[] = [];

  if (targetRole && targetRole !== 'all') {
    usersQuery += ` AND role = ?`;
    params.push(targetRole);
  }

  const users = await query<any>(usersQuery, params);

  // Dispatch emails asynchronously
  let sentCount = 0;
  for (const user of users) {
    if (user.email) {
      sendMail({
        to: user.email,
        recipientName: user.firstname || user.username,
        subject,
        type: 'adminMail',
        data: { message }
      }).catch(() => {});
      sentCount++;
    }
  }

  return successResponse({ recipientsCount: sentCount }, `Broadcast dispatched to ${sentCount} user(s).`);
}

