import { getSmtpConfig } from '@/lib/smtpSettings';
import { NextRequest } from 'next/server';
import { requireAuth, successResponse, errorResponse } from '@/lib/session';
import { createTicket, getTicket, listTicketsForUser, userTicketAction, TicketError } from '@/lib/support';
import { sendMail } from '@/lib/email';

export const dynamic = 'force-dynamic';

const fail = (err: any, fallback: string) => {
  if (err instanceof TicketError) return errorResponse(err.message, err.status);
  console.error('[Support]', err);
  return errorResponse(fallback, 500);
};

/** GET /api/user/support — my tickets;  ?id= — one ticket with its messages */
export async function GET(req: NextRequest) {
  const auth = await requireAuth(undefined, req);
  if ('status' in auth) return auth;
  try {
    const id = Number(req.nextUrl.searchParams.get('id'));
    if (id) return successResponse({ ticket: await getTicket(id, auth.session.userId) });
    return successResponse({ tickets: await listTicketsForUser(auth.session.userId) });
  } catch (err) {
    return fail(err, 'Could not load your tickets.');
  }
}

/**
 * POST /api/user/support
 *   { subject, category, priority, orderRef?, message }  → open a ticket
 *   { id, action: 'reply', message } | { id, action: 'close' }
 */
export async function POST(req: NextRequest) {
  const auth = await requireAuth(undefined, req);
  if ('status' in auth) return auth;
  const { userId, username } = auth.session;
  try {
    const body = await req.json().catch(() => ({}));
    if (body.id) {
      const action = body.action === 'close' ? 'close' : 'reply';
      const ticket = await userTicketAction(userId, username, Number(body.id), action, body.message);
      return successResponse({ ticket }, action === 'close' ? 'Ticket closed.' : 'Reply sent.');
    }
    const ticket = await createTicket({ userId, username }, body);
    // let the support inbox know (never blocks the user)
    sendMail({
      to: (await getSmtpConfig()).fromEmail, // support inbox = Admin → Settings → Email
      recipientName: 'Support Team',
      subject: `New ticket ${ticket.ref}: ${ticket.subject}`,
      type: 'contact',
      data: { message: `From: ${username}\nCategory: ${ticket.category} · Priority: ${ticket.priority}${ticket.orderRef ? `\nOrder: ${ticket.orderRef}` : ''}\n\n${ticket.messages[0]?.body || ''}` },
    }).catch(() => {});
    return successResponse({ ticket }, `Ticket ${ticket.ref} submitted. We’ll reply here soon.`, 201);
  } catch (err) {
    return fail(err, 'Could not submit your ticket. Please try again.');
  }
}
