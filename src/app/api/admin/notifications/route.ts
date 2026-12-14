import { NextRequest } from 'next/server';
import { query, queryRow, execute } from '@/lib/db';
import { requireAuth, successResponse, errorResponse } from '@/lib/session';

export interface ActivityItem {
  id: string;
  type: 'remittance' | 'kyc' | 'registration' | 'system' | 'login';
  title: string;
  message: string;
  username?: string;
  amount?: number;
  status?: string;
  timestamp: number;
  date: string;
  link: string;
}

export async function GET(req: NextRequest) {
  try {
    const authResult = await requireAuth(['admin', 'manager']);
    if ('status' in authResult) return authResult;

    const { searchParams } = new URL(req.url);
    const category = (searchParams.get('category') || 'all').toLowerCase();
    const search = (searchParams.get('search') || '').trim().toLowerCase();
    const page = Math.max(1, parseInt(searchParams.get('page') || '1'));
    const limit = Math.min(100, Math.max(5, parseInt(searchParams.get('limit') || '20')));

    const activities: ActivityItem[] = [];

    // 1. Remittance Activities
    try {
      const remittances = await query<any>(
        `SELECT id, username, remittancetype, expectedamount, amountpaid, status, reference, date 
         FROM remittances 
         ORDER BY id DESC LIMIT 50`
      );
      for (const r of remittances) {
        const amount = parseFloat(r.amountpaid || r.expectedamount || '0');
        const status = (r.status || 'pending').toLowerCase();
        const d = r.date ? new Date(r.date) : new Date();
        const ts = isNaN(d.getTime()) ? Date.now() : d.getTime();

        let title = 'Remittance Logged';
        let msg = `@${r.username} recorded ₦${amount.toLocaleString()} on ${r.remittancetype || 'daily'} schedule`;
        if (status === 'paid') {
          title = 'Remittance Paid';
          msg = `@${r.username} successfully paid ₦${amount.toLocaleString()} remittance`;
        } else if (status === 'overdue') {
          title = 'Remittance Overdue';
          msg = `@${r.username} has an overdue remittance of ₦${amount.toLocaleString()}`;
        }

        activities.push({
          id: `rem-${r.id}`,
          type: 'remittance',
          title,
          message: msg,
          username: r.username,
          amount,
          status,
          timestamp: ts,
          date: d.toLocaleString('en-US', { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }),
          link: `/admin/remittances`
        });
      }
    } catch (e) {
      console.warn('Error querying remittances for notifications:', e);
    }

    // 2. KYC Submissions & Approvals
    try {
      const kycs = await query<any>(
        `SELECT id, username, firstname, lastname, document_type, status, created_at, approved_at 
         FROM kyc_verifications 
         ORDER BY id DESC LIMIT 50`
      );
      for (const k of kycs) {
        const st = (k.status || 'pending').toLowerCase();
        const d = k.created_at ? new Date(k.created_at) : new Date();
        const ts = isNaN(d.getTime()) ? Date.now() : d.getTime();

        let title = 'KYC Submitted';
        let msg = `@${k.username} submitted ${k.document_type || 'ID'} for KYC verification`;
        if (st === 'approved') {
          title = 'KYC Approved';
          msg = `KYC for @${k.username} (${k.firstname || ''} ${k.lastname || ''}) was approved`;
        } else if (st === 'rejected') {
          title = 'KYC Rejected';
          msg = `KYC for @${k.username} was rejected`;
        }

        activities.push({
          id: `kyc-${k.id}`,
          type: 'kyc',
          title,
          message: msg,
          username: k.username,
          status: st,
          timestamp: ts,
          date: d.toLocaleString('en-US', { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }),
          link: `/admin/kyc`
        });
      }
    } catch (e) {
      console.warn('Error querying KYC for notifications:', e);
    }

    // 3. New User / Driver Registrations
    try {
      const recentUsers = await query<any>(
        `SELECT id, username, firstname, lastname, role, code, date 
         FROM users 
         ORDER BY id DESC LIMIT 50`
      );
      for (const u of recentUsers) {
        let ts = Date.now();
        if (u.date) {
          const parsed = new Date(u.date);
          if (!isNaN(parsed.getTime())) ts = parsed.getTime();
        }

        const roleName = u.role ? u.role.charAt(0).toUpperCase() + u.role.slice(1) : 'User';
        const link = u.role === 'driver' ? `/admin/view-driver?code=${encodeURIComponent(u.code || u.username)}` : `/admin/users`;

        activities.push({
          id: `usr-${u.id}`,
          type: 'registration',
          title: `New ${roleName} Registered`,
          message: `@${u.username} (${[u.firstname, u.lastname].filter(Boolean).join(' ') || 'User'}) registered on the platform`,
          username: u.username,
          status: u.role,
          timestamp: ts,
          date: new Date(ts).toLocaleString('en-US', { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }),
          link
        });
      }
    } catch (e) {
      console.warn('Error querying users for notifications:', e);
    }

    // 5. System Announcements
    try {
      const notifs = await query<any>(
        `SELECT id, title, message, date 
         FROM notifications 
         ORDER BY id DESC LIMIT 30`
      );
      for (const n of notifs) {
        const d = n.date ? new Date(n.date) : new Date();
        const ts = isNaN(d.getTime()) ? Date.now() : d.getTime();

        activities.push({
          id: `sys-${n.id}`,
          type: 'system',
          title: n.title || 'System Announcement',
          message: (n.message || '').replace(/\r?\n/g, ' '),
          status: 'info',
          timestamp: ts,
          date: d.toLocaleString('en-US', { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }),
          link: `/admin/notifications`
        });
      }
    } catch (e) {
      console.warn('Error querying system notifications:', e);
    }

    // 6. User Logins (from user_sessions)
    try {
      const logins = await query<any>(
        `SELECT id, username, role, platform, ip_address, created_at 
         FROM user_sessions 
         ORDER BY created_at DESC LIMIT 50`
      );
      for (const log of logins) {
        const d = log.created_at ? new Date(log.created_at) : new Date();
        const ts = isNaN(d.getTime()) ? Date.now() : d.getTime();
        const platformName = log.platform === 'android' ? 'Android App' : log.platform === 'ios' ? 'iOS App' : 'Website';

        activities.push({
          id: `log-${log.id}`,
          type: 'login',
          title: 'User Logged In',
          message: `@${log.username} (${log.role || 'user'}) logged in via ${platformName} (IP: ${log.ip_address || 'Unknown'})`,
          username: log.username,
          status: log.role || 'user',
          timestamp: ts,
          date: d.toLocaleString('en-US', { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }),
          link: `/admin/users`
        });
      }
    } catch (e) {
      console.warn('Error querying user logins for notifications:', e);
    }

    // Calculate counts by type across entire collected set
    const counts = {
      all: activities.length,
      remittance: activities.filter(a => a.type === 'remittance').length,
      kyc: activities.filter(a => a.type === 'kyc').length,
      registration: activities.filter(a => a.type === 'registration').length,
      system: activities.filter(a => a.type === 'system').length,
      login: activities.filter(a => a.type === 'login').length,
    };

    // Filter by category
    let filtered = activities;
    if (category !== 'all') {
      if (category === 'payments') {
        filtered = filtered.filter(a => a.type === 'remittance');
      } else if (category === 'users') {
        filtered = filtered.filter(a => a.type === 'registration');
      } else {
        filtered = filtered.filter(a => a.type === category);
      }
    }

    // Filter by search query
    if (search) {
      filtered = filtered.filter(a =>
        a.title.toLowerCase().includes(search) ||
        a.message.toLowerCase().includes(search) ||
        (a.username && a.username.toLowerCase().includes(search))
      );
    }

    // Sort chronologically descending
    filtered.sort((a, b) => b.timestamp - a.timestamp);

    // Pagination
    const totalFiltered = filtered.length;
    const startIndex = (page - 1) * limit;
    const paginated = filtered.slice(startIndex, startIndex + limit);

    // Unread count: items within last 24 hours
    const twentyFourHoursAgo = Date.now() - 24 * 60 * 60 * 1000;
    const unreadCount = filtered.filter(a => a.timestamp >= twentyFourHoursAgo).length || Math.min(filtered.length, 5);

    const resultPayload = {
      activities: paginated,
      total: totalFiltered,
      page,
      limit,
      totalPages: Math.ceil(totalFiltered / limit) || 1,
      unreadCount,
      counts
    };

    return successResponse({
      data: resultPayload,
      ...resultPayload
    });
  } catch (error: any) {
    console.error('[Admin Notifications GET Error]:', error);
    return errorResponse(error.message || 'Failed to fetch notifications feed.', 500);
  }
}

export async function POST(req: NextRequest) {
  try {
    const authResult = await requireAuth(['admin', 'manager']);
    if ('status' in authResult) return authResult;

    const body = await req.json();
    const action = body.action || '';

    // Action 1: Create Broadcast Announcement
    if (action === 'create' || action === 'broadcast') {
      const title = (body.title || '').trim();
      const message = (body.message || '').trim();

      if (!title) return errorResponse('Enter notification title.', 400);
      if (!message) return errorResponse('Enter notification message.', 400);

      const now = new Date();
      const dateStr = now.toISOString().replace('T', ' ').slice(0, 19);

      await execute(
        'INSERT INTO notifications (title, message, date) VALUES (?, ?, ?)',
        [title, message, dateStr]
      );

      return successResponse({}, 'Notification announcement published successfully.');
    }

    // Action 2: Mark Read
    if (action === 'mark_read') {
      return successResponse({}, 'All notifications marked as read.');
    }

    // Action 3: Delete Notification
    if (action === 'delete') {
      const id = body.id;
      if (id) {
        // Strip prefix if any (e.g., "sys-12")
        const numId = typeof id === 'string' ? id.replace(/^sys-/, '') : id;
        await execute('DELETE FROM notifications WHERE id = ?', [numId]);
        return successResponse({}, 'Notification deleted successfully.');
      }
    }

    return errorResponse('Invalid action specified.', 400);
  } catch (error: any) {
    console.error('[Admin Notifications POST Error]:', error);
    return errorResponse(error.message || 'Failed to process notification action.', 500);
  }
}
