import { NextRequest } from 'next/server';
import { query, queryRow, execute, withTransaction } from '@/lib/db';
import { hashPassword } from '@/lib/auth';
import { requireAuth, successResponse, errorResponse } from '@/lib/session';
import { sendMail } from '@/lib/email';

export async function GET(req: NextRequest) {
  try {
    const authResult = await requireAuth(['admin', 'manager']);
    if ('status' in authResult) return authResult;

    const { searchParams } = new URL(req.url);
    const code = (searchParams.get('code') || '').trim();
    const username = (searchParams.get('username') || '').trim();
    const idStr = (searchParams.get('id') || '').trim();
    const idNum = idStr && !isNaN(Number(idStr)) ? Number(idStr) : 0;

    const whereParts: string[] = [];
    const whereParams: any[] = [];

    if (code) {
      whereParts.push('code = ?');
      whereParams.push(code);
    }
    if (username) {
      whereParts.push('username = ?');
      whereParams.push(username);
    }
    if (idNum > 0) {
      whereParts.push('id = ?');
      whereParams.push(idNum);
    }

    // Fallback: if only code is provided, also try matching username or id if code might be one of those
    if (code && !username) {
      whereParts.push('username = ?');
      whereParams.push(code);
      if (!isNaN(Number(code))) {
        whereParts.push('id = ?');
        whereParams.push(Number(code));
      }
    }

    if (whereParts.length === 0) {
      return errorResponse('User code, username, or ID parameter is required.', 400);
    }

    // 1. Fetch user details safely with SELECT * to avoid unknown column errors
    const user = await queryRow<any>(
      `SELECT * FROM users WHERE ${whereParts.join(' OR ')} LIMIT 1`,
      whereParams
    );

    if (!user) {
      return errorResponse('User not found.', 404);
    }

    // Security: sanitize sensitive fields
    delete user.password;
    delete user.transferpin;

    const userCode = user.code || code;
    const userUsername = user.username || username;

    // 2. Fetch KYC details safely
    let kyc: any = null;
    try {
      kyc = await queryRow<any>(
        `SELECT * FROM kyc_verifications WHERE username = ? ORDER BY id DESC LIMIT 1`,
        [userUsername]
      );
    } catch (err: any) {
      console.warn('KYC verifications table query warning:', err.message);
    }

    // Merge KYC info if available
    if (kyc) {
      user.country = kyc.country || user.country || '';
      user.city = kyc.city || user.city || '';
      user.address = kyc.address || user.address || '';
      user.selfie_file_path = kyc.selfie_file_path || '';
      user.doc_file_path = kyc.doc_file_path || '';
      user.kyc_status = kyc.status || 'not_submitted';
    } else {
      user.country = user.country || user.countryname || '';
      user.city = user.city || '';
      user.address = user.address || '';
      user.selfie_file_path = '';
      user.doc_file_path = '';
      const verifiedInt = parseInt(user.verified, 10);
      user.kyc_status =
        verifiedInt === 2 || user.verified === 'approved'
          ? 'approved'
          : verifiedInt === 1 || user.verified === 'pending'
          ? 'pending'
          : verifiedInt === 3 || user.verified === 'rejected'
          ? 'rejected'
          : 'not_submitted';
    }

    // 3. Upline — who invited this user (user_referrals, filled at sign-up from ?ref=<code>)
    let upline: { code: string; username: string; name: string; joinedAt: string | null } | null = null;
    try {
      const ref = await queryRow<any>(
        `SELECT u.code, u.username, u.firstname, u.lastname, r.created_at
           FROM user_referrals r
           JOIN users u ON u.id = r.referrer_id
          WHERE r.referred_id = (SELECT id FROM users WHERE username = ? LIMIT 1)
          LIMIT 1`,
        [userUsername]
      );
      if (ref) {
        upline = {
          code: String(ref.code || ''),
          username: String(ref.username),
          name: `${ref.firstname || ''} ${ref.lastname || ''}`.trim(),
          joinedAt: ref.created_at ? new Date(ref.created_at).toISOString() : null,
        };
      }
    } catch {
      // table not created yet (no referrals so far) → "Direct"
    }

    // 5. Fetch user login sessions safely
    let userLogins: any[] = [];
    try {
      userLogins = await query<any>(
        `SELECT id, platform, ip_address, created_at, last_active_at, is_revoked 
         FROM user_sessions 
         WHERE username = ? 
         ORDER BY created_at DESC LIMIT 10`,
        [userUsername]
      );
    } catch {
      // non-fatal
    }

    return successResponse({
      user,
      kyc: kyc || null,
      upline,
      logins: userLogins
    });
  } catch (error: any) {
    console.error('[Admin User Details GET Error]:', error);
    return errorResponse(error.message || 'Internal server error fetching user profile.', 500);
  }
}

export async function POST(req: NextRequest) {
  try {
    const authResult = await requireAuth(['admin']);
    if ('status' in authResult) return authResult;

    const body = await req.json();
    const { action, code, username, id } = body;

    const searchCode = (code || '').trim();
    const searchUser = (username || '').trim();
    const searchId = id && !isNaN(Number(id)) ? Number(id) : 0;

    const findParts: string[] = [];
    const findParams: any[] = [];

    if (searchCode) {
      findParts.push('code = ?');
      findParams.push(searchCode);
    }
    if (searchUser) {
      findParts.push('username = ?');
      findParams.push(searchUser);
    }
    if (searchId > 0) {
      findParts.push('id = ?');
      findParams.push(searchId);
    }
    if (searchCode && !searchUser) {
      findParts.push('username = ?');
      findParams.push(searchCode);
    }

    if (findParts.length === 0) {
      return errorResponse('User identifier is required.', 400);
    }

    // Locate the target user
    const user = await queryRow<any>(
      `SELECT * FROM users WHERE ${findParts.join(' OR ')} LIMIT 1`,
      findParams
    );

    if (!user) {
      return errorResponse('User not found.', 404);
    }

    const targetUsername = user.username;

    // Handle Action 1: Credit / Debit adjustment
    if (action === 'credit_debit') {
      const { type, amount, description } = body;
      const adjustAmount = parseFloat(amount);

      if (!type || !['credit', 'debit'].includes(type)) {
        return errorResponse('Invalid adjustment type. Must be "credit" or "debit".', 400);
      }
      if (isNaN(adjustAmount) || adjustAmount <= 0) {
        return errorResponse('Please enter a valid amount greater than 0.', 400);
      }

      const currentFunds = parseFloat(user.funds || 0);
      const newFunds = type === 'credit' ? currentFunds + adjustAmount : currentFunds - adjustAmount;

      if (type === 'debit' && newFunds < 0) {
        return errorResponse("Debit amount exceeds the user's current balance.", 400);
      }

      await withTransaction(async (conn) => {
        await conn.execute('UPDATE users SET funds = ? WHERE username = ?', [newFunds, targetUsername]);

        const now = new Date();
        const timeStr = now.toLocaleTimeString('en-US', { hour12: true });

        try {
          await conn.execute(
            `INSERT INTO userearnings (username, type, amount, description, time, date)
             VALUES (?, ?, ?, ?, ?, NOW())`,
            [targetUsername, type, adjustAmount, description || `${type.toUpperCase()} adjustment by admin`, timeStr]
          );
        } catch (logErr: any) {
          console.warn('userearnings insert warning:', logErr.message);
        }
      });

      return successResponse({
        message: `${type.toUpperCase()} of ₦${adjustAmount.toLocaleString(undefined, { minimumFractionDigits: 2 })} completed successfully.`,
        newBalance: newFunds
      });
    }

    // Handle Action 2: Suspend / Ban
    if (action === 'suspendUser' || action === 'suspend') {
      await execute("UPDATE users SET status = 'suspended' WHERE username = ?", [targetUsername]);
      return successResponse({ message: `User ${targetUsername} has been suspended.` });
    }

    // Handle Action 3: Activate
    if (action === 'activate') {
      await execute("UPDATE users SET status = 'active' WHERE username = ?", [targetUsername]);
      return successResponse({ message: `User ${targetUsername} has been activated.` });
    }

    // Handle Action 4: Send Email
    if (action === 'send_email') {
      const { subject, message } = body;
      if (!subject || !subject.trim()) {
        return errorResponse('Please provide an email subject.', 400);
      }
      if (!message || !message.trim()) {
        return errorResponse('Please provide an email message.', 400);
      }

      const recipientName = [user.firstname, user.lastname].filter(Boolean).join(' ') || targetUsername;

      await sendMail({
        to: user.email,
        recipientName,
        subject: subject.trim(),
        type: 'default',
        data: { message: message.trim() }
      });

      return successResponse({ message: `Email successfully dispatched to ${user.email}.` });
    }

    // Handle Action 5: Review KYC
    if (action === 'review_kyc') {
      const { kyc_action, reason } = body;

      if (kyc_action === 'approve') {
        await withTransaction(async (conn) => {
          await conn.execute('UPDATE users SET verified = 2 WHERE username = ?', [targetUsername]);
          try {
            await conn.execute(
              "UPDATE kyc_verifications SET status = 'approved', approved_at = NOW() WHERE username = ?",
              [targetUsername]
            );
          } catch (e: any) {
            console.warn('kyc_verifications update warning:', e.message);
          }
        });
        return successResponse({ message: 'KYC approved successfully.' });
      } else if (kyc_action === 'reject') {
        if (!reason || !reason.trim()) {
          return errorResponse('Please provide a rejection reason.', 400);
        }
        await withTransaction(async (conn) => {
          await conn.execute('UPDATE users SET verified = 3 WHERE username = ?', [targetUsername]);
          try {
            await conn.execute(
              "UPDATE kyc_verifications SET status = 'rejected', rejectionreason = ?, reject_at = NOW() WHERE username = ?",
              [reason.trim(), targetUsername]
            );
          } catch (e: any) {
            console.warn('kyc_verifications update warning:', e.message);
          }
        });
        return successResponse({ message: 'KYC rejected successfully.' });
      }
      return errorResponse('Invalid KYC action.', 400);
    }

    // Handle Action 6: Update Full Profile (Save to database)
    if (action === 'update_profile' || action === 'edit') {
      const {
        firstname,
        lastname,
        email,
        phone,
        country,
        city,
        address,
        funds,
        status,
        verified,
        is_verified,
        password
      } = body;

      const updateFields: string[] = [];
      const updateParams: any[] = [];

      if (firstname !== undefined) {
        updateFields.push('firstname = ?');
        updateParams.push(firstname);
      }
      if (lastname !== undefined) {
        updateFields.push('lastname = ?');
        updateParams.push(lastname);
      }
      if (email !== undefined) {
        updateFields.push('email = ?');
        updateParams.push(email);
      }
      if (phone !== undefined) {
        updateFields.push('phone = ?');
        updateParams.push(phone);
      }
      if (funds !== undefined) {
        updateFields.push('funds = ?');
        updateParams.push(parseFloat(funds) || 0);
      }
      if (status !== undefined) {
        updateFields.push('status = ?');
        updateParams.push(status);
      }
      if (verified !== undefined) {
        updateFields.push('verified = ?');
        updateParams.push(parseInt(verified, 10));
      }
      if (is_verified !== undefined) {
        updateFields.push('is_verified = ?');
        updateParams.push(parseInt(is_verified, 10));
      }
      if (password && password.trim().length >= 6) {
        const hashed = await hashPassword(password.trim());
        updateFields.push('password = ?');
        updateParams.push(hashed);
      }

      if (updateFields.length > 0) {
        updateParams.push(targetUsername);
        await execute(
          `UPDATE users SET ${updateFields.join(', ')} WHERE username = ?`,
          updateParams
        );
      }

      // Also update KYC record address / city / country if provided
      if (country !== undefined || city !== undefined || address !== undefined) {
        try {
          const kycUpdates: string[] = [];
          const kycParams: any[] = [];
          if (country !== undefined) {
            kycUpdates.push('country = ?');
            kycParams.push(country);
          }
          if (city !== undefined) {
            kycUpdates.push('city = ?');
            kycParams.push(city);
          }
          if (address !== undefined) {
            kycUpdates.push('address = ?');
            kycParams.push(address);
          }
          if (kycUpdates.length > 0) {
            kycParams.push(targetUsername);
            await execute(
              `UPDATE kyc_verifications SET ${kycUpdates.join(', ')} WHERE username = ?`,
              kycParams
            );
          }
        } catch (kycErr: any) {
          console.warn('kyc_verifications profile update warning:', kycErr.message);
        }
      }

      return successResponse({ message: `User profile for ${targetUsername} updated successfully!` });
    }

    // Handle Action 7: Delete User
    if (action === 'delete') {
      await withTransaction(async (conn) => {
        try { await conn.execute('DELETE FROM userearnings WHERE username = ?', [targetUsername]); } catch (_) {}
        try { await conn.execute('DELETE FROM referrals WHERE code = ? OR refcode = ?', [user.code || '', user.code || '']); } catch (_) {}
        try { await conn.execute('DELETE FROM fundwallet WHERE username = ?', [targetUsername]); } catch (_) {}
        try { await conn.execute('DELETE FROM virtualaccounts WHERE username = ?', [targetUsername]); } catch (_) {}
        try { await conn.execute('DELETE FROM kyc_verifications WHERE username = ?', [targetUsername]); } catch (_) {}
        await conn.execute('DELETE FROM users WHERE username = ?', [targetUsername]);
      });
      return successResponse({ message: `User ${targetUsername} permanently deleted.` });
    }

    return errorResponse('Invalid action specified.', 400);
  } catch (error: any) {
    console.error('[Admin User Details POST Error]:', error);
    return errorResponse(error.message || 'Internal server error processing user action.', 500);
  }
}
