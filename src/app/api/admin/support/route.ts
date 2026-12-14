import { NextRequest } from 'next/server';
import { requireAuth, successResponse, errorResponse } from '@/lib/session';
import { adminTicketAction, getTicket, listTicketsForAdmin, TicketError } from '@/lib/support';
import { sendMail } from '@/lib/email';

export const dynamic = 'force-dynamic';

const fail = (err: any, fallback: string) => {
  if (err instanceof TicketError) return errorResponse(err.message, err.status);
  console.error('[Admin support]', err);
  return errorResponse(fallback, 500);
};

/** GET /api/admin/support?status=&search=&page=  ·  ?id= one ticket */
export async function GET(req: NextRequest) {
  const auth = await requireAuth(['admin'], req);
  if ('status' in auth) return auth;
  try {
    const sp = req.nextUrl.searchParams;
    const id = Number(sp.get('id'));
    if (id) return successResponse({ ticket: await getTicket(id) });
    return successResponse(
      await listTicketsForAdmin({
        status: sp.get('status') || undefined,
        search: (sp.get('search') || '').trim() || undefined,
        page: Number(sp.get('page')) || 1,
        limit: Number(sp.get('limit')) || 30,
      })
    );
  } catch (err) {
    return fail(err, 'Could not load tickets.');
  }
}

/** POST /api/admin/support  { id, action: 'reply'|'close'|'reopen', message? } */
export async function POST(req: NextRequest) {
  const auth = await requireAuth(['admin'], req);
  if ('status' in auth) return auth;
  try {
    const body = await req.json().catch(() => ({}));
    const action = ['reply', 'close', 'reopen'].includes(body.action) ? body.action : 'reply';
    const { ticket } = await adminTicketAction(auth.session.username, Number(body.id), action, body.message);
    if (action === 'reply' && ticket.email) {
      sendMail({
        to: ticket.email,
        recipientName: ticket.username,
        subject: `Reply to your ticket ${ticket.ref}`,
        type: 'contact',
        data: { message: `Support replied to “${ticket.subject}”:\n\n${String(body.message || '').trim()}\n\nOpen Support in your dashboard to continue.` },
      }).catch(() => {});
    }
    return successResponse({ ticket }, action === 'reply' ? 'Reply sent.' : action === 'close' ? 'Ticket closed.' : 'Ticket reopened.');
  } catch (err) {
    return fail(err, 'Could not update the ticket.');
  }
}
