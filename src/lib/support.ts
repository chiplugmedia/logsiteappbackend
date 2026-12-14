import { execute, query, queryRow } from '@/lib/db';

/* ------------------------------------------------------------------ */
/* Support tickets: users open them from the dashboard, admins reply.  */
/* Conversation is kept as messages (user ↔ support).                  */
/* ------------------------------------------------------------------ */

export const TICKET_CATEGORIES = ['order', 'deposit', 'account', 'number', 'boost', 'other'] as const;
export const TICKET_PRIORITIES = ['low', 'normal', 'high'] as const;
export const TICKET_STATUSES = ['open', 'answered', 'closed'] as const;

export type TicketCategory = (typeof TICKET_CATEGORIES)[number];
export type TicketPriority = (typeof TICKET_PRIORITIES)[number];
export type TicketStatus = (typeof TICKET_STATUSES)[number];

/** Most open tickets one user can have at the same time (stops spam) */
export const MAX_OPEN_TICKETS = 5;

export class TicketError extends Error {
  status: number;
  constructor(message: string, status = 400) {
    super(message);
    this.status = status;
  }
}

let ensured = false;
export async function ensureSupportTables(): Promise<void> {
  if (ensured) return;
  await execute(`CREATE TABLE IF NOT EXISTS \`support_tickets\` (
    \`id\` INT AUTO_INCREMENT PRIMARY KEY,
    \`ref\` VARCHAR(20) NOT NULL,
    \`user_id\` INT NOT NULL,
    \`username\` VARCHAR(100) NOT NULL,
    \`subject\` VARCHAR(150) NOT NULL,
    \`category\` VARCHAR(20) NOT NULL DEFAULT 'other',
    \`priority\` VARCHAR(10) NOT NULL DEFAULT 'normal',
    \`order_ref\` VARCHAR(60) NULL,
    \`status\` VARCHAR(20) NOT NULL DEFAULT 'open',
    \`created_at\` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    \`updated_at\` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    UNIQUE KEY \`uq_support_ref\` (\`ref\`),
    INDEX \`idx_support_user\` (\`user_id\`),
    INDEX \`idx_support_status\` (\`status\`)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
  await execute(`CREATE TABLE IF NOT EXISTS \`support_messages\` (
    \`id\` INT AUTO_INCREMENT PRIMARY KEY,
    \`ticket_id\` INT NOT NULL,
    \`sender\` VARCHAR(10) NOT NULL,
    \`author\` VARCHAR(100) NOT NULL,
    \`body\` TEXT NOT NULL,
    \`created_at\` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    INDEX \`idx_support_msg_ticket\` (\`ticket_id\`)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
  ensured = true;
}

const clean = (v: unknown, max: number) => String(v ?? '').replace(/\u0000/g, '').trim().slice(0, max);

const newRef = () => `TCK-${Date.now().toString(36).toUpperCase().slice(-5)}${Math.random().toString(36).slice(2, 5).toUpperCase()}`;

const toTicket = (r: any) => ({
  id: Number(r.id),
  ref: r.ref,
  subject: r.subject,
  category: r.category as TicketCategory,
  priority: r.priority as TicketPriority,
  orderRef: r.order_ref || null,
  status: r.status as TicketStatus,
  createdAt: new Date(r.created_at).toISOString(),
  updatedAt: new Date(r.updated_at).toISOString(),
  messages: r.messages !== undefined ? Number(r.messages) : undefined,
  username: r.username,
  email: r.email,
});

const toMessage = (m: any) => ({
  id: Number(m.id),
  sender: m.sender as 'user' | 'support',
  author: m.sender === 'support' ? 'Support' : m.author,
  body: m.body,
  createdAt: new Date(m.created_at).toISOString(),
});

/* ------------------------------ user ------------------------------ */

export async function createTicket(
  user: { userId: number; username: string },
  input: { subject?: unknown; category?: unknown; priority?: unknown; orderRef?: unknown; message?: unknown }
) {
  await ensureSupportTables();
  const subject = clean(input.subject, 150);
  const message = clean(input.message, 5000);
  const category = (TICKET_CATEGORIES as readonly string[]).includes(String(input.category)) ? String(input.category) : 'other';
  const priority = (TICKET_PRIORITIES as readonly string[]).includes(String(input.priority)) ? String(input.priority) : 'normal';
  const orderRef = clean(input.orderRef, 60) || null;

  if (subject.length < 4) throw new TicketError('Please enter a subject (at least 4 characters).');
  if (message.length < 10) throw new TicketError('Please describe the problem (at least 10 characters).');

  const open = await queryRow<any>(`SELECT COUNT(*) AS n FROM support_tickets WHERE user_id = ? AND status <> 'closed'`, [user.userId]);
  if (Number(open?.n) >= MAX_OPEN_TICKETS) {
    throw new TicketError(`You already have ${MAX_OPEN_TICKETS} open tickets. Please wait for a reply or close one first.`, 429);
  }

  const ref = newRef();
  const res = await execute(
    `INSERT INTO support_tickets (ref, user_id, username, subject, category, priority, order_ref) VALUES (?, ?, ?, ?, ?, ?, ?)`,
    [ref, user.userId, user.username, subject, category, priority, orderRef]
  );
  await execute(`INSERT INTO support_messages (ticket_id, sender, author, body) VALUES (?, 'user', ?, ?)`, [res.insertId, user.username, message]);
  return getTicket(res.insertId, user.userId);
}

export async function listTicketsForUser(userId: number) {
  await ensureSupportTables();
  const rows = await query<any>(
    `SELECT t.*, (SELECT COUNT(*) FROM support_messages m WHERE m.ticket_id = t.id) AS messages
       FROM support_tickets t WHERE t.user_id = ? ORDER BY t.updated_at DESC LIMIT 100`,
    [userId]
  );
  return rows.map(toTicket);
}

/** One ticket with its messages. Pass userId to make sure it belongs to that user. */
export async function getTicket(id: number, userId?: number) {
  await ensureSupportTables();
  const t = await queryRow<any>(
    `SELECT t.*, u.email FROM support_tickets t LEFT JOIN users u ON u.id = t.user_id WHERE t.id = ?${userId ? ' AND t.user_id = ?' : ''}`,
    userId ? [id, userId] : [id]
  );
  if (!t) throw new TicketError('Ticket not found.', 404);
  const messages = await query<any>(`SELECT * FROM support_messages WHERE ticket_id = ? ORDER BY id ASC`, [id]);
  return { ...toTicket(t), messages: messages.map(toMessage) };
}

/** User adds a reply (re-opens an answered ticket) or closes it */
export async function userTicketAction(userId: number, username: string, id: number, action: 'reply' | 'close', body?: unknown) {
  const t = await getTicket(id, userId);
  if (action === 'close') {
    await execute(`UPDATE support_tickets SET status = 'closed' WHERE id = ?`, [id]);
    return getTicket(id, userId);
  }
  if (t.status === 'closed') throw new TicketError('This ticket is closed. Please open a new one.');
  const text = clean(body, 5000);
  if (text.length < 2) throw new TicketError('Please write a message.');
  await execute(`INSERT INTO support_messages (ticket_id, sender, author, body) VALUES (?, 'user', ?, ?)`, [id, username, text]);
  await execute(`UPDATE support_tickets SET status = 'open' WHERE id = ?`, [id]);
  return getTicket(id, userId);
}

/* ------------------------------ admin ----------------------------- */

export async function listTicketsForAdmin(opts: { status?: string; search?: string; page?: number; limit?: number }) {
  await ensureSupportTables();
  const where: string[] = [];
  const params: any[] = [];
  if (opts.status && (TICKET_STATUSES as readonly string[]).includes(opts.status)) {
    where.push('t.status = ?');
    params.push(opts.status);
  }
  if (opts.search) {
    const like = `%${opts.search}%`;
    where.push('(t.ref LIKE ? OR t.subject LIKE ? OR t.username LIKE ? OR t.order_ref LIKE ? OR u.email LIKE ?)');
    params.push(like, like, like, like, like);
  }
  const w = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const limit = Math.min(100, Math.max(5, opts.limit || 30));
  const offset = (Math.max(1, opts.page || 1) - 1) * limit;
  const rows = await query<any>(
    `SELECT t.*, u.email, (SELECT COUNT(*) FROM support_messages m WHERE m.ticket_id = t.id) AS messages
       FROM support_tickets t LEFT JOIN users u ON u.id = t.user_id ${w}
      ORDER BY FIELD(t.status,'open','answered','closed'), t.updated_at DESC
      LIMIT ${limit} OFFSET ${offset}`,
    params
  );
  const total = await queryRow<any>(`SELECT COUNT(*) AS n FROM support_tickets t LEFT JOIN users u ON u.id = t.user_id ${w}`, params);
  const counts = await query<any>(`SELECT status, COUNT(*) AS n FROM support_tickets GROUP BY status`);
  const stats = { open: 0, answered: 0, closed: 0 } as Record<string, number>;
  for (const c of counts) stats[c.status] = Number(c.n);
  return { tickets: rows.map(toTicket), total: Number(total?.n) || 0, stats };
}

export async function adminTicketAction(adminName: string, id: number, action: 'reply' | 'close' | 'reopen', body?: unknown) {
  const t = await getTicket(id);
  if (action === 'close' || action === 'reopen') {
    await execute(`UPDATE support_tickets SET status = ? WHERE id = ?`, [action === 'close' ? 'closed' : 'open', id]);
    return { ticket: await getTicket(id), before: t };
  }
  const text = clean(body, 5000);
  if (text.length < 2) throw new TicketError('Please write a reply.');
  await execute(`INSERT INTO support_messages (ticket_id, sender, author, body) VALUES (?, 'support', ?, ?)`, [id, adminName, text]);
  await execute(`UPDATE support_tickets SET status = 'answered' WHERE id = ?`, [id]);
  return { ticket: await getTicket(id), before: t };
}
