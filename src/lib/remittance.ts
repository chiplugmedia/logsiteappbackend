import { query, queryRow, execute, withTransaction } from './db';
import { getRandAlphanumeric } from './auth';

export interface RemittanceProcessingSummary {
  overdueMarkedCount: number;
  autoDeductedCount: number;
  newRemittancesCreated: number;
  skippedDayOffCount: number;
  expiredAgreementsCount: number;
}

/**
 * Executes the daily driver fleet remittance processor
 * Replicates the core business logic of includes/remittances.php
 */
export async function runRemittanceProcessor(targetUsername?: string): Promise<RemittanceProcessingSummary> {
  const now = new Date();
  const currentDate = now.toISOString().slice(0, 10);
  const currentDateTime = now.toISOString().slice(0, 19).replace('T', ' ');
  const daysOfWeek = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
  const currentDayName = daysOfWeek[now.getDay()];

  let overdueMarkedCount = 0;
  let autoDeductedCount = 0;
  let newRemittancesCreated = 0;
  let skippedDayOffCount = 0;
  let expiredAgreementsCount = 0;

  // 1. AUTO-EXPIRE AGREEMENTS WHOSE END DATE HAS PASSED OR VEHICLE TARGET REACHED
  try {
    const expireRes = await execute(
      `UPDATE driveragreements 
       SET status = 'completed' 
       WHERE status = 'active' 
         AND enddate IS NOT NULL 
         AND enddate != '' 
         AND DATE(enddate) < ?`,
      [currentDate]
    );
    expiredAgreementsCount = expireRes?.affectedRows || 0;

    // Check if any active agreement's assigned vehicle target is fully settled
    await execute(
      `UPDATE driveragreements da
       JOIN vehicles v ON da.username = v.username
       SET da.status = 'completed'
       WHERE da.status = 'active'
         AND CAST(v.paidamount AS DECIMAL(20,2)) >= CAST(v.totalamount AS DECIMAL(20,2))
         AND CAST(v.totalamount AS DECIMAL(20,2)) > 0`
    ).catch(() => {});
  } catch (err: any) {
    console.warn('[Remittance Processor] Error expiring past agreements:', err.message);
  }

  // 2. AUTO-MARK PAST PENDING AS OVERDUE & UPDATE OVERDUE DAYS
  const overdueUpdateSql = `
    UPDATE remittances
    SET status = 'overdue',
        overduedays = DATEDIFF(?, DATE(date))
    WHERE (status = 'pending' OR status = 'overdue')
      AND date < ?
  `;
  const overdueRes = await execute(overdueUpdateSql, [currentDate, `${currentDate} 00:00:00`]);
  overdueMarkedCount = overdueRes.affectedRows || 0;

  // 3. FETCH ACTIVE DRIVER AGREEMENTS
  let agreementQuery = `
    SELECT da.id, da.username, da.remittance, da.day_off, da.startdate, da.enddate, u.funds
    FROM driveragreements da
    JOIN users u ON da.username = u.username
    WHERE da.status = 'active'
  `;
  const queryParams: any[] = [];

  if (targetUsername) {
    agreementQuery += ` AND da.username = ?`;
    queryParams.push(targetUsername);
  }

  const activeAgreements = await query<any>(agreementQuery, queryParams);

  for (const agreement of activeAgreements) {
    const { id: agreementId, username, remittance: expectedAmountStr, day_off: dayOff, startdate, enddate, funds: currentFundsStr } = agreement;
    const expectedAmount = parseFloat(expectedAmountStr) || 0;
    const currentFunds = parseFloat(currentFundsStr) || 0;

    // Strict expiration check: If agreement end date has passed, stop and mark completed
    if (enddate) {
      const endDateObj = new Date(enddate);
      if (!isNaN(endDateObj.getTime())) {
        const endDayStr = endDateObj.toISOString().slice(0, 10);
        if (currentDate > endDayStr) {
          await execute(`UPDATE driveragreements SET status = 'completed' WHERE id = ?`, [agreementId]);
          continue; // STOP: No further remittances created
        }
      }
    }

    // Future start date check: If agreement has not started yet, skip
    if (startdate) {
      const startDateObj = new Date(startdate);
      if (!isNaN(startDateObj.getTime())) {
        const startDayStr = startDateObj.toISOString().slice(0, 10);
        if (currentDate < startDayStr) {
          continue; // Not yet active
        }
      }
    }

    // Check if today is driver's day off
    if (dayOff && dayOff.trim().toLowerCase() === currentDayName.toLowerCase()) {
      skippedDayOffCount++;
      continue;
    }

    // Check if a remittance already exists for today
    const existingToday = await queryRow<any>(
      `SELECT id, status, amountpaid FROM remittances 
       WHERE agreementid = ? AND username = ? AND DATE(date) = ? LIMIT 1`,
      [agreementId, username, currentDate]
    );

    if (existingToday) {
      // If already paid, skip
      if (existingToday.status === 'paid') continue;

      // If pending/overdue and user now has enough funds, attempt auto-deduction
      if (currentFunds >= expectedAmount && expectedAmount > 0) {
        await withTransaction(async (conn) => {
          // Deduct from driver wallet
          await conn.execute(`UPDATE users SET funds = funds - ? WHERE username = ?`, [expectedAmount, username]);

          // Update remittance status
          const ref = `REM_${getRandAlphanumeric(12)}`;
          await conn.execute(
            `UPDATE remittances SET amountpaid = ?, status = 'paid', overduedays = 0, reference = ?, date = ? WHERE id = ?`,
            [expectedAmount, ref, currentDateTime, existingToday.id]
          );

          // Update vehicle equity
          await conn.execute(
            `UPDATE vehicles SET paidamount = paidamount + ?, totalamount = totalamount + ? WHERE username = ?`,
            [expectedAmount, expectedAmount, username]
          );
        });
        autoDeductedCount++;
      }
      continue;
    }

    // No remittance record exists for today, create one
    if (currentFunds >= expectedAmount && expectedAmount > 0) {
      // Direct deduction
      await withTransaction(async (conn) => {
        await conn.execute(`UPDATE users SET funds = funds - ? WHERE username = ?`, [expectedAmount, username]);

        const ref = `REM_${getRandAlphanumeric(12)}`;
        await conn.execute(
          `INSERT INTO remittances (agreementid, username, remittancetype, expectedamount, amountpaid, status, overduedays, reference, date)
           VALUES (?, ?, 'daily', ?, ?, 'paid', 0, ?, ?)`,
          [agreementId, username, expectedAmount, expectedAmount, ref, currentDateTime]
        );

        await conn.execute(
          `UPDATE vehicles SET paidamount = paidamount + ?, totalamount = totalamount + ? WHERE username = ?`,
          [expectedAmount, expectedAmount, username]
        );
      });
      autoDeductedCount++;
      newRemittancesCreated++;
    } else {
      // Mark as pending
      await execute(
        `INSERT INTO remittances (agreementid, username, remittancetype, expectedamount, amountpaid, status, overduedays, date)
         VALUES (?, ?, 'daily', ?, 0, 'pending', 0, ?)`,
        [agreementId, username, expectedAmount, currentDateTime]
      );
      newRemittancesCreated++;
    }
  }

  return {
    overdueMarkedCount,
    autoDeductedCount,
    newRemittancesCreated,
    skippedDayOffCount,
    expiredAgreementsCount
  };
}

