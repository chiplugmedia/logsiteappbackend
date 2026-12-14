import { NextRequest } from 'next/server';
import { query, queryRow, execute, withTransaction } from '@/lib/db';
import { hashPassword, getRandAlphanumeric } from '@/lib/auth';
import { requireAuth, successResponse, errorResponse } from '@/lib/session';

export async function GET(req: NextRequest) {
  try {
    const authResult = await requireAuth(['admin', 'manager', 'assistant']);
    if ('status' in authResult) return authResult;

    const callerRole = (authResult as any).user?.role;
    const callerUsername = ((authResult as any).user?.username || '').toLowerCase().trim();

    const { searchParams } = new URL(req.url);
    const search = (searchParams.get('search') || '').trim().toLowerCase();
    const status = (searchParams.get('status') || '').trim().toLowerCase();
    const driverState = (searchParams.get('driver_state') || 'all').trim().toLowerCase();

    // Fetch users (role not admin/user/manager or role is driver), vehicles, agreements
    const [allDriverUsers, allVehicles, allAgreements] = await Promise.all([
      query<any>(
        `SELECT id, code, username, firstname, lastname, email, phone, gender, plantype AS state,
                status, funds, date, image, role
         FROM users
         WHERE role NOT IN ('admin', 'user', 'manager') OR role = 'driver'
         ORDER BY id DESC`
      ),
      query<any>(
        `SELECT username, manager, license, reference, vehicleassigned, vehicleregnumber, passport, nin_doc, town_lga, address
         FROM vehicles
         WHERE username IS NOT NULL AND username != ''`
      ),
      query<any>(
        `SELECT id, username, startdate, enddate, remittance, day_off, amount, status
         FROM driveragreements
         ORDER BY id DESC`
      )
    ]);

    // Build Maps for fast in-memory joins (immune to collation mix issues)
    const vehicleMap = new Map<string, any>();
    const managersSet = new Set<string>();
    for (const v of allVehicles) {
      if (v.username) {
        const uKey = v.username.toLowerCase().trim();
        vehicleMap.set(uKey, v);
        if (v.manager && v.manager.trim()) {
          managersSet.add(v.manager.toLowerCase().trim());
        }
      }
    }

    // Latest agreement per username
    const todayStr = new Date().toISOString().slice(0, 10);
    const agreementMap = new Map<string, any>();
    for (const ag of allAgreements) {
      if (ag.username) {
        const uKey = ag.username.toLowerCase().trim();
        if (!agreementMap.has(uKey)) {
          // If agreement has passed enddate, mark status as completed
          if (ag.enddate && ag.status === 'active') {
            const endObj = new Date(ag.enddate);
            if (!isNaN(endObj.getTime()) && todayStr > endObj.toISOString().slice(0, 10)) {
              ag.status = 'completed';
            }
          }
          agreementMap.set(uKey, ag);
        }
      }
    }

    // If caller is a manager, restrict drivers to those assigned to this manager
    let targetDriverUsers = allDriverUsers;
    if (callerRole === 'manager') {
      targetDriverUsers = allDriverUsers.filter((u) => {
        const uKey = (u.username || '').toLowerCase().trim();
        const v = vehicleMap.get(uKey);
        return v && (v.manager || '').toLowerCase().trim() === callerUsername;
      });
    }

    // Compute Global Stats (Independent of filters)
    let dailyDriversCount = 0;
    let weeklyDriversCount = 0;
    let inactiveDriversCount = 0;
    let activeDriversCount = 0;
    const totalDriversCount = targetDriverUsers.length;
    const totalManagersCount = managersSet.size;

    for (const u of targetDriverUsers) {
      const uKey = (u.username || '').toLowerCase().trim();
      const ag = agreementMap.get(uKey);
      if (ag) {
        const agStatus = (ag.status || '').toLowerCase().trim();
        const remit = (ag.remittance || '').toLowerCase().trim();
        if (agStatus === 'active') {
          activeDriversCount++;
          if (remit === 'daily') dailyDriversCount++;
          else if (remit === 'weekly') weeklyDriversCount++;
        } else {
          inactiveDriversCount++;
        }
      } else {
        inactiveDriversCount++;
      }
    }

    const stats = {
      totalDrivers: totalDriversCount,
      dailyDrivers: dailyDriversCount,
      weeklyDrivers: weeklyDriversCount,
      inactiveDrivers: inactiveDriversCount,
      activeDrivers: activeDriversCount,
      totalManagers: totalManagersCount
    };

    // Combine and apply filters
    let drivers = targetDriverUsers.map((u) => {
      const uKey = (u.username || '').toLowerCase().trim();
      const v = vehicleMap.get(uKey);
      const ag = agreementMap.get(uKey);

      return {
        id: u.id,
        code: u.code,
        username: u.username,
        firstname: u.firstname,
        lastname: u.lastname,
        email: u.email,
        phone: u.phone,
        gender: u.gender,
        state: u.state,
        status: u.status,
        funds: u.funds,
        date: u.date,
        image: u.image,
        vehicleassigned: v?.vehicleassigned || '',
        vehicleregnumber: v?.vehicleregnumber || '',
        reference: v?.reference || '',
        license: v?.license || '',
        passport: v?.passport || '',
        nin_doc: v?.nin_doc || '',
        town_lga: v?.town_lga || '',
        address: v?.address || '',
        manager: v?.manager || 'N/A',
        agreement: ag
          ? {
              id: ag.id,
              startdate: ag.startdate,
              enddate: ag.enddate,
              remittance: ag.remittance,
              day_off: ag.day_off,
              amount: ag.amount,
              status: ag.status
            }
          : null
      };
    });

    // 1. Search Filter
    if (search) {
      drivers = drivers.filter((d) => {
        const u = (d.username || '').toLowerCase();
        const em = (d.email || '').toLowerCase();
        const f = (d.firstname || '').toLowerCase();
        const l = (d.lastname || '').toLowerCase();
        const p = (d.phone || '').toLowerCase();
        const ref = (d.reference || '').toLowerCase();
        return (
          u.includes(search) ||
          em.includes(search) ||
          f.includes(search) ||
          l.includes(search) ||
          p.includes(search) ||
          ref.includes(search)
        );
      });
    }

    // 2. Status Filter
    if (status && status !== 'all') {
      if (status === 'suspended' || status === 'banned') {
        drivers = drivers.filter(
          (d) =>
            (d.status || '').toLowerCase() === 'suspended' ||
            (d.status || '').toLowerCase() === 'banned'
        );
      } else {
        drivers = drivers.filter((d) => (d.status || '').toLowerCase() === status);
      }
    }

    // 3. Driver State Filter
    if (driverState && driverState !== 'all') {
      drivers = drivers.filter((d) => {
        const ag = d.agreement;
        const agStatus = (ag?.status || '').toLowerCase().trim();
        const remit = (ag?.remittance || '').toLowerCase().trim();

        if (driverState === 'daily') return agStatus === 'active' && remit === 'daily';
        if (driverState === 'weekly') return agStatus === 'active' && remit === 'weekly';
        if (driverState === 'active') return agStatus === 'active';
        if (driverState === 'inactive') return agStatus !== 'active';
        if (driverState === 'managers') return d.manager && d.manager !== 'N/A';
        return true;
      });
    }

    return successResponse({
      stats,
      drivers
    });
  } catch (error: any) {
    console.error('[Admin Drivers GET Error]:', error);
    return errorResponse(error.message || 'Failed to fetch driver roster.', 500);
  }
}

export async function POST(req: NextRequest) {
  try {
    const authResult = await requireAuth(['admin', 'manager']);
    if ('status' in authResult) return authResult;

    const body = await req.json();
    const { action, bulk_action } = body;

    // A. Handle Driver Registration (Matches admin/driver.php)
    if (action === 'addDriver' || action === 'create') {
      const {
        firstname,
        lastname,
        username,
        email,
        phone,
        gender,
        address,
        town_lga,
        state,
        vehicleassigned,
        vehicleregnumber,
        startdate,
        enddate,
        remittance,
        day_off,
        amount,
        password,
        confirmpassword,
        driver_passport,
        license,
        nin_doc,
        guarantors
      } = body;

      const fName = (firstname || '').trim();
      const lName = (lastname || '').trim();
      const uName = (username || '').trim();
      const uEmail = (email || '').trim();
      const uPhone = (phone || '').trim();
      const uGender = (gender || 'male').toLowerCase().trim();
      const uAddress = (address || '').trim();
      const uTownLga = (town_lga || '').trim();
      const uState = (state || '').trim();
      const vAssigned = (vehicleassigned || '').trim();
      const vRegNumber = (vehicleregnumber || '').toUpperCase().trim();
      const agStart = (startdate || '').trim();
      const agEnd = (enddate || '').trim();
      const agRemittance = (remittance || 'daily').toLowerCase().trim();
      const agDayOff = agRemittance === 'daily' ? (day_off || 'Sunday').trim() : '';
      const agAmount = parseFloat(amount) || 0;
      const pWord = password || '';
      const cWord = confirmpassword || '';

      // Validations matching driver.php
      if (!fName || !lName) return errorResponse('First name and last name are required.', 400);
      if (!uName) return errorResponse('Enter a username.', 400);
      if (!/^[A-Za-z0-9_]{3,30}$/.test(uName)) {
        return errorResponse(
          'Username must be 3-30 characters and may only contain letters, numbers and underscores.',
          400
        );
      }
      if (!uEmail || !/^\S+@\S+\.\S+$/.test(uEmail)) {
        return errorResponse('Enter a valid email address.', 400);
      }
      if (!uPhone) return errorResponse('Enter a valid phone number.', 400);
      if (!['male', 'female', 'other'].includes(uGender)) {
        return errorResponse('Select a valid gender.', 400);
      }
      if (!uAddress) return errorResponse('Residential address is required.', 400);
      if (!uState) return errorResponse('Select a state.', 400);
      if (pWord.length < 8) return errorResponse('Password must be at least 8 characters.', 400);
      if (pWord !== cWord) return errorResponse('Passwords do not match.', 400);
      if (!vAssigned || !vRegNumber) return errorResponse('Vehicle details are required.', 400);
      if (!agStart || !agEnd) return errorResponse('Agreement start and end dates are required.', 400);
      if (new Date(agEnd) <= new Date(agStart)) {
        return errorResponse('Agreement end date must be after start date.', 400);
      }
      if (agAmount <= 0) return errorResponse('Enter a valid remittance amount.', 400);

      // Check duplicates in users
      const existing = await queryRow<any>(
        'SELECT username, email, phone FROM users WHERE username = ? OR email = ? OR phone = ? LIMIT 1',
        [uName, uEmail, uPhone]
      );
      if (existing) {
        if (existing.username?.toLowerCase() === uName.toLowerCase()) {
          return errorResponse('Username already exists.', 409);
        }
        if (existing.email?.toLowerCase() === uEmail.toLowerCase()) {
          return errorResponse('Email already exists.', 409);
        }
        return errorResponse('Phone number already exists.', 409);
      }

      // Check vehicle registration duplicate
      const existingVeh = await queryRow<any>(
        'SELECT id FROM vehicles WHERE vehicleregnumber = ? LIMIT 1',
        [vRegNumber]
      );
      if (existingVeh) {
        return errorResponse(`Vehicle registration number ${vRegNumber} is already registered.`, 409);
      }

      const hashedPassword = await hashPassword(pWord);
      const randomCode = getRandAlphanumeric(6).toUpperCase();
      const reference = 'DRIV-' + getRandAlphanumeric(7).toUpperCase();
      const now = new Date();
      const dateTime = now.toISOString().slice(0, 19).replace('T', ' ');
      const timeStr = now.toTimeString().slice(0, 8);
      const managerName = (authResult as any).user?.username || null;

      // Atomic Transaction Insertion
      await withTransaction(async (conn) => {
        // 1. Insert into users
        await conn.execute(
          `INSERT INTO users (
             code, firstname, lastname, username, phone, gender,
             email, password, plantype, countryname, role, status, date
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'Nigeria', 'driver', 'active', ?)`,
          [
            randomCode,
            fName,
            lName,
            uName,
            uPhone,
            uGender,
            uEmail,
            hashedPassword,
            uState,
            dateTime
          ]
        );

        // 2. Insert into vehicles
        await conn.execute(
          `INSERT INTO vehicles (
             username, vehicleassigned, vehicleregnumber, reference,
             license, address, passport, nin_doc, town_lga, date, time, manager
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            uName,
            vAssigned,
            vRegNumber,
            reference,
            license || '',
            uAddress,
            driver_passport || '',
            nin_doc || '',
            uTownLga,
            dateTime,
            timeStr,
            managerName
          ]
        );

        // 3. Insert into driveragreements
        await conn.execute(
          `INSERT INTO driveragreements (
             username, startdate, enddate, remittance, day_off, amount, status, date, time
           ) VALUES (?, ?, ?, ?, ?, ?, 'active', ?, ?)`,
          [
            uName,
            agStart,
            agEnd,
            agRemittance,
            agDayOff,
            agAmount,
            dateTime,
            timeStr
          ]
        );

        // 4. Insert into guarantors
        const gList: any[] = Array.isArray(guarantors) ? guarantors : [];
        for (const g of gList) {
          if (g && (g.guarantor_name || g.guarantor_phone)) {
            const guarRef = 'GUAR-' + getRandAlphanumeric(8).toUpperCase();
            await conn.execute(
              `INSERT INTO guarantors (
                 username, reference, guarantor_name, guarantor_phone, guarantor_address,
                 guarantor_occupation, employer_address, relationship, passport_image, proof_address_doc, created_at
               ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
              [
                uName,
                guarRef,
                g.guarantor_name || '',
                g.guarantor_phone || '',
                g.guarantor_address || '',
                g.guarantor_occupation || '',
                g.employer_address || '',
                g.relationship || '',
                g.passport_image || '',
                g.proof_address_doc || '',
                dateTime
              ]
            );
          }
        }
      });

      return successResponse(
        { username: uName, code: randomCode, reference },
        'Driver and guarantor(s) registered successfully!'
      );
    }

    // B. Handle Add / Edit Agreement
    if (action === 'save_agreement') {
      const { id, username, startdate, enddate, remittance, amount } = body;
      if (!username) return errorResponse('Driver username is required.', 400);
      if (!startdate || !enddate) return errorResponse('Start date and end date are required.', 400);

      const parsedAmount = parseFloat(amount) || 0;
      const parsedRemit = (remittance || 'daily').toLowerCase().trim();
      const now = new Date();
      const dateTime = now.toISOString().slice(0, 19).replace('T', ' ');
      const timeStr = now.toTimeString().slice(0, 8);

      if (id) {
        // Update existing agreement
        await execute(
          `UPDATE driveragreements 
           SET startdate = ?, enddate = ?, remittance = ?, amount = ?
           WHERE id = ? AND username = ?`,
          [startdate, enddate, parsedRemit, parsedAmount, id, username]
        );
        return successResponse({ id, username }, 'Driver agreement updated successfully.');
      } else {
        // Create new agreement
        await execute(
          `INSERT INTO driveragreements (
             username, startdate, enddate, remittance, amount, status, date, time
           ) VALUES (?, ?, ?, ?, ?, 'active', ?, ?)`,
          [username, startdate, enddate, parsedRemit, parsedAmount, dateTime, timeStr]
        );
        return successResponse({ username }, 'New driver agreement created successfully.');
      }
    }

    // C. Single Actions (Suspend, Activate, Delete)
    if (action === 'suspendUser' || action === 'suspend') {
      const target = body.username;
      if (!target) return errorResponse('Username is required.', 400);

      await execute("UPDATE users SET status = 'suspended' WHERE username = ?", [target]);
      return successResponse({ username: target }, `Driver ${target} suspended successfully.`);
    }

    if (action === 'activate') {
      const target = body.username;
      if (!target) return errorResponse('Username is required.', 400);

      await execute("UPDATE users SET status = 'active' WHERE username = ?", [target]);
      return successResponse({ username: target }, `Driver ${target} activated successfully.`);
    }

    if (action === 'delete') {
      const target = body.username;
      if (!target) return errorResponse('Username is required.', 400);

      await withTransaction(async (conn) => {
        try { await conn.execute('DELETE FROM guarantors WHERE username = ?', [target]); } catch (_) {}
        try { await conn.execute('DELETE FROM driveragreements WHERE username = ?', [target]); } catch (_) {}
        try { await conn.execute('DELETE FROM vehicles WHERE username = ?', [target]); } catch (_) {}
        try { await conn.execute('DELETE FROM remittances WHERE username = ?', [target]); } catch (_) {}
        await conn.execute('DELETE FROM users WHERE username = ?', [target]);
      });

      return successResponse({ username: target }, `Driver ${target} deleted successfully.`);
    }

    // D. Bulk Actions
    if (bulk_action) {
      const usernames: string[] = Array.isArray(body.usernames) ? body.usernames : [];
      if (usernames.length === 0) {
        return errorResponse('No drivers selected for bulk action.', 400);
      }

      const placeholders = usernames.map(() => '?').join(',');

      if (bulk_action === 'delete') {
        await withTransaction(async (conn) => {
          try { await conn.execute(`DELETE FROM guarantors WHERE username IN (${placeholders})`, usernames); } catch (_) {}
          try { await conn.execute(`DELETE FROM driveragreements WHERE username IN (${placeholders})`, usernames); } catch (_) {}
          try { await conn.execute(`DELETE FROM vehicles WHERE username IN (${placeholders})`, usernames); } catch (_) {}
          try { await conn.execute(`DELETE FROM remittances WHERE username IN (${placeholders})`, usernames); } catch (_) {}
          await conn.execute(`DELETE FROM users WHERE username IN (${placeholders})`, usernames);
        });
        return successResponse({ count: usernames.length }, `${usernames.length} drivers deleted.`);
      }

      if (bulk_action === 'suspendUser' || bulk_action === 'suspend') {
        await execute(
          `UPDATE users SET status = 'suspended' WHERE username IN (${placeholders})`,
          usernames
        );
        return successResponse({ count: usernames.length }, `${usernames.length} drivers suspended.`);
      }

      if (bulk_action === 'activate') {
        await execute(
          `UPDATE users SET status = 'active' WHERE username IN (${placeholders})`,
          usernames
        );
        return successResponse({ count: usernames.length }, `${usernames.length} drivers activated.`);
      }
    }

    return errorResponse('Invalid action specified.', 400);
  } catch (error: any) {
    console.error('[Admin Drivers POST Error]:', error);
    return errorResponse(error.message || 'Failed to process driver action.', 500);
  }
}
