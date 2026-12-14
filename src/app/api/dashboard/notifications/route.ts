import { NextRequest } from 'next/server';
import { query, queryRow } from '@/lib/db';
import { requireAuth, successResponse, errorResponse } from '@/lib/session';

/**
 * Normalizes any database date string (DD-MM-YYYY, YYYY-MM-DD, timestamp, ISO)
 * into a standardized ISO-8601 string for reliable sorting and formatting.
 */
function normalizeDate(raw: any): string {
  if (!raw) return new Date().toISOString();
  if (raw instanceof Date) return raw.toISOString();

  const str = String(raw).trim();
  if (!str) return new Date().toISOString();

  // Pure unix epoch timestamp (seconds or milliseconds)
  if (/^\d+$/.test(str)) {
    const num = Number(str);
    const d = num > 1e11 ? new Date(num) : new Date(num * 1000);
    return !isNaN(d.getTime()) ? d.toISOString() : new Date().toISOString();
  }

  // DD-MM-YYYY HH:mm:ss or DD-MM-YYYY
  const ddmmyyyy = str.match(/^(\d{1,2})[-/](\d{1,2})[-/](\d{4})(?:\s+(\d{1,2}):(\d{1,2})(?::(\d{1,2}))?)?/);
  if (ddmmyyyy) {
    const day = parseInt(ddmmyyyy[1], 10);
    const month = parseInt(ddmmyyyy[2], 10) - 1;
    const year = parseInt(ddmmyyyy[3], 10);
    const hour = parseInt(ddmmyyyy[4] || '0', 10);
    const min = parseInt(ddmmyyyy[5] || '0', 10);
    const sec = parseInt(ddmmyyyy[6] || '0', 10);
    const d = new Date(year, month, day, hour, min, sec);
    if (!isNaN(d.getTime())) return d.toISOString();
  }

  // Standard YYYY-MM-DD or ISO string
  const parsed = new Date(str);
  if (!isNaN(parsed.getTime())) {
    return parsed.toISOString();
  }

  return new Date().toISOString();
}

export async function GET(req: NextRequest) {
  try {
    const authResult = await requireAuth(undefined, req);
    if ('status' in authResult) return authResult;

    const username = authResult.session?.username;
    const userId = authResult.session?.userId;

    if (!username) {
      return errorResponse('User session not found.', 401);
    }

    const userActivities: any[] = [];

    // 1. Fetch User Record to construct Account Registration & Security milestones
    try {
      const user = await queryRow<any>(
        `SELECT id, code, username, firstname, lastname, email, phone, date, time, 
                is_verified, verified, transferpin, funds, status 
         FROM users 
         WHERE username = ? LIMIT 1`,
        [username]
      );

      if (user) {
        const regDate = normalizeDate(user.date);

        // Account Registration Notification (Right from when the account was registered)
        userActivities.push({
          id: `act-reg-${user.id}`,
          title: 'Welcome to Emmmar Motors',
          message: `Welcome aboard, ${user.firstname || user.username}! Your Emmmar Motors account was successfully created. Fund your wallet to get started.`,
          date: regDate,
          type: 'registration',
          badge: 'Account Created'
        });

        // Email Verification
        if (user.is_verified === 1 || user.is_verified === '1' || user.verified === 1 || user.verified === 2) {
          userActivities.push({
            id: `act-email-ver-${user.id}`,
            title: 'Email Address Verified',
            message: `Your account email address (${user.email}) has been verified successfully. Your account is secured.`,
            date: regDate,
            type: 'security',
            badge: 'Verified'
          });
        }

        // Transaction PIN Authorization
        if (user.transferpin && String(user.transferpin).trim().length > 0) {
          userActivities.push({
            id: `act-pin-${user.id}`,
            title: 'Transaction PIN Activated',
            message: 'Your 4-digit transaction authorization PIN is configured and active for your transactions.',
            date: regDate,
            type: 'security',
            badge: 'Security Active'
          });
        }
      }
    } catch (err) {
      console.warn('[Notifications] Error fetching user registration milestone:', err);
    }

    // 3. Fetch Online Wallet Deposits (fundwallet)
    try {
      const fundDeposits = await query<any>(
        `SELECT id, code, amount, fee, channel, status, trxid, message, date 
         FROM fundwallet 
         WHERE username = ? 
         ORDER BY id DESC LIMIT 50`,
        [username]
      );
      for (const f of fundDeposits) {
        const amt = parseFloat(f.amount || '0');
        const st = (f.status || '').toLowerCase();
        const isSuccess = st === 'success' || st === 'successful';
        userActivities.push({
          id: `fund-${f.id}`,
          title: isSuccess ? 'Wallet Deposit Confirmed' : `Wallet Deposit: ${st.toUpperCase()}`,
          message: isSuccess
            ? `Your wallet deposit of ₦${amt.toLocaleString()} via ${f.channel || 'Payment Gateway'} was successful. Trx ID: ${f.trxid || f.code}.`
            : `Deposit of ₦${amt.toLocaleString()} via ${f.channel || 'Payment Gateway'} is currently ${f.status || 'pending'}. Ref: ${f.trxid || f.code}.`,
          date: normalizeDate(f.date),
          type: 'deposit',
          badge: isSuccess ? 'SUCCESS' : (f.status || 'PENDING').toUpperCase()
        });
      }
    } catch (err) {
      console.warn('[Notifications] Error fetching fundwallet deposits:', err);
    }

    // 4. Fetch Manual Bank Deposits (bankdeposit)
    try {
      const bankDeposits = await query<any>(
        `SELECT id, username, reference, amount, sendername, method, status, date 
         FROM bankdeposit 
         WHERE username = ? 
         ORDER BY id DESC LIMIT 30`,
        [username]
      );
      for (const bd of bankDeposits) {
        const amt = parseFloat(bd.amount || '0');
        const st = (bd.status || 'pending').toLowerCase();
        const isSuccess = st === 'success' || st === 'successful';
        userActivities.push({
          id: `bkdep-${bd.id}`,
          title: isSuccess ? 'Bank Transfer Deposit Approved' : `Bank Transfer: ${st.toUpperCase()}`,
          message: isSuccess
            ? `Your bank transfer deposit of ₦${amt.toLocaleString()} (${bd.method || 'Transfer'}, Ref: ${bd.reference}) was verified and approved.`
            : `Bank transfer deposit of ₦${amt.toLocaleString()} (Sender: ${bd.sendername || 'N/A'}, Ref: ${bd.reference}) is currently ${st}.`,
          date: normalizeDate(bd.date),
          type: 'deposit',
          badge: isSuccess ? 'APPROVED' : st.toUpperCase()
        });
      }
    } catch (err) {
      console.warn('[Notifications] Error fetching bank deposits:', err);
    }

    // 6. Fetch Transactions (transactions)
    try {
      const transactions = await query<any>(
        `SELECT id, serviceid, number, reference, ownreference, amount, amountcharged, 
                type, description, status, message, date 
         FROM transactions 
         WHERE username = ? 
         ORDER BY id DESC LIMIT 50`,
        [username]
      );
      for (const t of transactions) {
        const amt = parseFloat(t.amount || t.amountcharged || '0');
        const st = (t.status || 'successful').toLowerCase();
        const typeLabel = (t.type || 'Transaction').toUpperCase();
        userActivities.push({
          id: `trx-${t.id}`,
          title: `${typeLabel} - ${st.toUpperCase()}`,
          message: `${t.description || t.type || 'Transaction'}: ₦${amt.toLocaleString()}${t.number ? ' (' + t.number + ')' : ''}. Reference: ${t.ownreference || t.reference || t.id}.`,
          date: normalizeDate(t.date),
          type: 'transaction',
          badge: st.toUpperCase()
        });
      }
    } catch (err) {
      console.warn('[Notifications] Error fetching transactions:', err);
    }

    // 7. Fetch Wallet Ledger Entries (userearnings)
    try {
      const earnings = await query<any>(
        `SELECT id, type, amount, reference, time, date, description 
         FROM userearnings 
         WHERE username = ? AND type != 'Invested Amount' 
         ORDER BY id DESC LIMIT 50`,
        [username]
      );
      for (const e of earnings) {
        const amt = parseFloat(e.amount || '0');
        userActivities.push({
          id: `earn-${e.id}`,
          title: `Return Credited: ${e.type || 'Fleet Income'}`,
          message: `₦${amt.toLocaleString()} has been added to your wallet (${e.type || 'Earnings'}${e.description ? ' - ' + e.description : ''}). Ref: ${e.reference || e.id}.`,
          date: normalizeDate(e.date || e.time),
          type: 'earning',
          badge: 'CREDITED'
        });
      }
    } catch (err) {
      console.warn('[Notifications] Error fetching userearnings:', err);
    }

    // 9. Fetch Remittances (remittances)
    try {
      const remittances = await query<any>(
        `SELECT id, remittancetype, expectedamount, amountpaid, status, date 
         FROM remittances 
         WHERE username = ? 
         ORDER BY id DESC LIMIT 30`,
        [username]
      );
      for (const r of remittances) {
        const amt = parseFloat(r.amountpaid || r.expectedamount || '0');
        const isPaid = (r.status || '').toLowerCase() === 'paid';
        userActivities.push({
          id: `rem-${r.id}`,
          title: isPaid ? 'Remittance Payment Confirmed' : `Remittance: ${(r.status || 'Scheduled').toUpperCase()}`,
          message: isPaid
            ? `Your fleet remittance of ₦${amt.toLocaleString()} has been verified and recorded.`
            : `Scheduled fleet remittance of ₦${amt.toLocaleString()} is currently ${r.status || 'pending'}.`,
          date: normalizeDate(r.date),
          type: 'remittance',
          badge: isPaid ? 'PAID' : (r.status || 'SCHEDULED').toUpperCase()
        });
      }
    } catch (err) {
      console.warn('[Notifications] Error fetching remittances:', err);
    }

    // 10. Fetch Daily Login Rewards (dailylogin)
    try {
      const dailyLogins = await query<any>(
        `SELECT id, amount, date 
         FROM dailylogin 
         WHERE username = ? 
         ORDER BY id DESC LIMIT 30`,
        [username]
      );
      for (const dl of dailyLogins) {
        const amt = parseFloat(dl.amount || '0');
        userActivities.push({
          id: `dl-${dl.id}`,
          title: 'Daily Reward Received',
          message: `Your daily bonus reward of ₦${amt.toLocaleString()} has been credited to your balance.`,
          date: normalizeDate(dl.date),
          type: 'reward',
          badge: 'BONUS'
        });
      }
    } catch (err) {
      console.warn('[Notifications] Error fetching daily logins:', err);
    }

    // 11. Fetch Passkeys / Biometrics (user_passkeys) if applicable
    if (userId) {
      try {
        const passkeys = await query<any>(
          `SELECT id, device_name, created_at FROM user_passkeys WHERE user_id = ? ORDER BY id DESC LIMIT 10`,
          [userId]
        );
        for (const pk of passkeys) {
          userActivities.push({
            id: `pk-${pk.id}`,
            title: `Biometric Passkey Enabled`,
            message: `Biometric credential for "${pk.device_name || 'Your Device'}" is active for one-touch secure sign-in.`,
            date: normalizeDate(pk.created_at),
            type: 'security',
            badge: 'Biometrics'
          });
        }
      } catch {
        // user_passkeys table might be empty or unmigrated; ignore silently
      }
    }

    // 12. Fetch System Broadcast Announcements (notifications)
    let systemNotifs: any[] = [];
    try {
      const notices = await query<any>(
        `SELECT id, title, message, date FROM notifications ORDER BY id DESC LIMIT 15`
      );
      systemNotifs = notices.map((n: any) => ({
        id: `sys-${n.id}`,
        title: n.title,
        message: n.message,
        date: normalizeDate(n.date),
        type: 'announcement',
        badge: 'ANNOUNCEMENT'
      }));
    } catch (err) {
      console.warn('[Notifications] Error fetching broadcast notifications:', err);
    }

    // Combine all user timeline events + system announcements
    const combined = [...userActivities, ...systemNotifs];

    // Sort chronologically in descending order (newest activity at the top, down to registration)
    combined.sort((a, b) => {
      const ta = new Date(a.date).getTime() || 0;
      const tb = new Date(b.date).getTime() || 0;
      return tb - ta;
    });

    const resultPayload = {
      notifications: combined,
      unreadCount: combined.length,
      totalCount: combined.length
    };

    return successResponse({
      data: resultPayload,
      ...resultPayload
    });
  } catch (error: any) {
    console.error('[Dashboard Notifications GET Error]:', error);
    return errorResponse(error.message || 'Failed to fetch notifications.', 500);
  }
}
