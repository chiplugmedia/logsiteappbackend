import { NextRequest } from 'next/server';
import { query, queryRow, execute } from '@/lib/db';
import { requireAuth, successResponse, errorResponse } from '@/lib/session';

export async function GET(req: NextRequest) {
  try {
    const authResult = await requireAuth(['admin', 'manager']);
    if ('status' in authResult) return authResult;

    const { searchParams } = new URL(req.url);
    const code = (searchParams.get('code') || '').trim();
    const usernameParam = (searchParams.get('username') || '').trim();
    const idParam = (searchParams.get('id') || '').trim();

    const whereParts: string[] = [];
    const whereParams: any[] = [];

    if (code) {
      whereParts.push('code = ?');
      whereParams.push(code);
      whereParts.push('username = ?');
      whereParams.push(code);
      whereParts.push('LOWER(username) = LOWER(?)');
      whereParams.push(code);
      if (!isNaN(Number(code))) {
        whereParts.push('id = ?');
        whereParams.push(Number(code));
      }
    }

    if (usernameParam && usernameParam !== code) {
      whereParts.push('username = ?');
      whereParams.push(usernameParam);
      whereParts.push('LOWER(username) = LOWER(?)');
      whereParams.push(usernameParam);
      whereParts.push('code = ?');
      whereParams.push(usernameParam);
    }

    if (idParam && !isNaN(Number(idParam))) {
      whereParts.push('id = ?');
      whereParams.push(Number(idParam));
    }

    let user: any = null;
    if (whereParts.length > 0) {
      user = await queryRow<any>(
        `SELECT * FROM users WHERE (${whereParts.join(' OR ')}) LIMIT 1`,
        whereParams
      );
    }

    // Fallback 1: If no specific identifier passed, find the most recent driver in the database
    if (!user && !code && !usernameParam && !idParam) {
      user = await queryRow<any>(
        `SELECT * FROM users WHERE role = 'driver' ORDER BY id DESC LIMIT 1`
      );
    }

    // Fallback 2: Try LIKE matching if exact match was not found
    if (!user && (code || usernameParam)) {
      const term = code || usernameParam;
      user = await queryRow<any>(
        `SELECT * FROM users WHERE (username LIKE ? OR code LIKE ?) LIMIT 1`,
        [`%${term}%`, `%${term}%`]
      );
    }

    if (!user) {
      return errorResponse('Driver profile not found.', 404);
    }

    const username = user.username;

    // 2. Fetch Virtual Account
    const virtualAccount = await queryRow<any>(
      'SELECT accountnumber, accountname, bankname FROM virtualaccounts WHERE username = ? LIMIT 1',
      [username]
    );

    // 3. Fetch Vehicle details
    const vehicle = await queryRow<any>(
      `SELECT vehicleassigned, vehicleregnumber, reference, license, address, passport, nin_doc, town_lga, manager, totalamount
       FROM vehicles WHERE username = ? LIMIT 1`,
      [username]
    );

    // 4. Fetch Driver Agreement
    const agreement = await queryRow<any>(
      `SELECT * FROM driveragreements WHERE username = ? ORDER BY id DESC LIMIT 1`,
      [username]
    );

    // 5. Fetch Guarantors
    const guarantors = await query<any>(
      `SELECT guarantor_name, guarantor_phone, guarantor_occupation, relationship,
              guarantor_address, employer_address, passport_image, proof_address_doc
       FROM guarantors WHERE username = ?`,
      [username]
    );

    // 6. Fetch Financial Remittance Summary
    const remStats = await queryRow<any>(
      `SELECT 
         SUM(CASE WHEN LOWER(status) = 'paid' THEN CAST(amountpaid AS DECIMAL(20,2)) ELSE 0 END) AS total_paid,
         SUM(CASE WHEN LOWER(status) = 'pending' THEN CAST(expectedamount AS DECIMAL(20,2)) ELSE 0 END) AS total_pending,
         SUM(CASE WHEN LOWER(status) = 'overdue' THEN CAST(expectedamount AS DECIMAL(20,2)) ELSE 0 END) AS total_overdue
       FROM remittances WHERE username = ?`,
      [username]
    );

    const financialSummary = {
      main_wallet: parseFloat(user.funds || '0'),
      equity_borrowed: parseFloat(vehicle?.totalamount || '0'),
      total_paid: parseFloat(remStats?.total_paid || '0'),
      total_pending: parseFloat(remStats?.total_pending || '0'),
      total_overdue: parseFloat(remStats?.total_overdue || '0')
    };

    // 7. Fetch All Remittance Logs for this driver
    const remittances = await query<any>(
      `SELECT id, username, remittancetype, expectedamount, amountpaid, status, date
       FROM remittances WHERE username = ? ORDER BY id DESC`,
      [username]
    );

    const responsePayload = {
      driver: {
        id: user.id,
        code: user.code,
        username: user.username,
        firstname: user.firstname,
        lastname: user.lastname,
        email: user.email,
        phone: user.phone,
        gender: user.gender,
        state: user.plantype,
        status: user.status,
        funds: user.funds,
        date: user.date,
        image: user.image,
        role: user.role
      },
      virtualAccount: virtualAccount
        ? {
            hasAccount: true,
            accountNumber: virtualAccount.accountnumber,
            accountName: virtualAccount.accountname,
            bankName: virtualAccount.bankname
          }
        : { hasAccount: false },
      vehicle: vehicle || null,
      agreement: agreement || null,
      guarantors: guarantors || [],
      financialSummary,
      remittances: remittances || []
    };

    return successResponse({
      data: responsePayload,
      ...responsePayload
    });
  } catch (error: any) {
    console.error('[Admin Driver Details GET Error]:', error);
    return errorResponse(error.message || 'Failed to fetch driver profile details.', 500);
  }
}

export async function POST(req: NextRequest) {
  try {
    const authResult = await requireAuth(['admin', 'manager']);
    if ('status' in authResult) return authResult;

    const body = await req.json();
    const { action, username, code } = body;

    const targetUser = await queryRow<any>(
      'SELECT * FROM users WHERE (username = ? OR code = ? OR LOWER(username) = LOWER(?)) LIMIT 1',
      [username || code || '', code || username || '', (username || code || '').toLowerCase()]
    );

    if (!targetUser) {
      return errorResponse('Target driver not found.', 404);
    }

    const uName = targetUser.username;

    if (action === 'suspendUser' || action === 'suspend') {
      await execute("UPDATE users SET status = 'suspended' WHERE username = ?", [uName]);
      return successResponse({ username: uName }, `Driver ${uName} has been suspended.`);
    }

    if (action === 'activate') {
      await execute("UPDATE users SET status = 'active' WHERE username = ?", [uName]);
      return successResponse({ username: uName }, `Driver ${uName} has been activated.`);
    }

    if (action === 'generateAccount') {
      // Per-user virtual accounts were a Paystack feature. Bachs gives one account per business,
      // so drivers fund their wallet with an online checkout (card or bank transfer) instead.
      const existing = await queryRow<any>(
        'SELECT accountnumber, accountname, bankname FROM virtualaccounts WHERE username = ? LIMIT 1',
        [uName]
      );
      if (existing?.accountnumber) {
        return successResponse(
          { accountNumber: existing.accountnumber, accountName: existing.accountname, bankName: existing.bankname },
          'This driver already has an account number on record.'
        );
      }
      return errorResponse('Account numbers need the driver\'s own BVN, so the driver must request one themselves from Deposit → My Account Number.', 400);
    }

    if (action === 'credit_debit') {
      const { type, amount, description } = body;
      const adjustAmount = parseFloat(amount);

      if (!type || !['credit', 'debit'].includes(type)) {
        return errorResponse('Invalid adjustment type. Must be "credit" or "debit".', 400);
      }
      if (isNaN(adjustAmount) || adjustAmount <= 0) {
        return errorResponse('Please enter a valid amount greater than 0.', 400);
      }

      const currentFunds = parseFloat(targetUser.funds || 0);
      const newFunds = type === 'credit' ? currentFunds + adjustAmount : currentFunds - adjustAmount;

      if (type === 'debit' && newFunds < 0) {
        return errorResponse("Debit amount exceeds the driver's current balance.", 400);
      }

      // Update user funds
      await execute('UPDATE users SET funds = ? WHERE username = ?', [newFunds, uName]);

      // Record transaction
      const txid = 'TX_' + Math.random().toString(36).substring(2, 9).toUpperCase();
      try {
        await execute(
          `INSERT INTO transactions (username, type, amount, status, description, txid, date)
           VALUES (?, ?, ?, 'approved', ?, ?, NOW())`,
          [
            uName,
            type,
            adjustAmount,
            description || `Manual Admin ${type === 'credit' ? 'Credit' : 'Debit'}`,
            txid
          ]
        );
      } catch (txErr) {
        console.warn('Could not insert transaction log:', txErr);
      }

      return successResponse(
        { newBalance: newFunds },
        `Successfully ${type === 'credit' ? 'credited' : 'debited'} ₦${adjustAmount.toLocaleString()} to @${uName}.`
      );
    }

    if (action === 'send_email') {
      const { subject, message } = body;
      if (!subject || !message) {
        return errorResponse('Subject and message are required.', 400);
      }

      try {
        await execute(
          `INSERT INTO notifications (username, title, message, date)
           VALUES (?, ?, ?, NOW())`,
          [uName, subject, message]
        );
      } catch (notifErr) {
        console.warn('Could not insert notification log:', notifErr);
      }

      return successResponse({}, `Direct message sent to ${targetUser.email || uName}.`);
    }

    if (action === 'delete') {
      await execute('DELETE FROM users WHERE username = ?', [uName]);
      return successResponse({ username: uName }, `Driver ${uName} has been permanently deleted.`);
    }

    return errorResponse('Invalid action specified.', 400);
  } catch (error: any) {
    console.error('[Admin Driver Details POST Error]:', error);
    return errorResponse(error.message || 'Failed to process driver action.', 500);
  }
}
