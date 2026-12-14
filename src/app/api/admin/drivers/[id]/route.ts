import { NextRequest } from 'next/server';
import { query, queryRow, execute } from '@/lib/db';
import { requireAuth, successResponse, errorResponse } from '@/lib/session';

export async function GET(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const authResult = await requireAuth(['admin', 'manager']);
  if ('status' in authResult) return authResult;

  const { id } = await params;

  const driver = await queryRow<any>(
    `SELECT id, username, firstname, lastname, email, phone, gender, role, status, funds, date
     FROM users WHERE (id = ? OR username = ?) AND role = 'driver' LIMIT 1`,
    [id, id]
  );

  if (!driver) {
    return errorResponse('Driver record not found.', 404);
  }

  const username = driver.username;

  const vehicle = await queryRow<any>(
    `SELECT * FROM vehicles WHERE username = ? LIMIT 1`,
    [username]
  );

  const agreement = await queryRow<any>(
    `SELECT * FROM driveragreements WHERE username = ? ORDER BY id DESC LIMIT 1`,
    [username]
  );

  const guarantors = await query<any>(
    `SELECT * FROM guarantors WHERE username = ?`,
    [username]
  );

  const remittances = await query<any>(
    `SELECT * FROM remittances WHERE username = ? ORDER BY id DESC LIMIT 50`,
    [username]
  );

  return successResponse({
    driver,
    vehicle: vehicle || null,
    agreement: agreement || null,
    guarantors,
    remittances
  });
}

export async function PUT(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const authResult = await requireAuth(['admin']);
  if ('status' in authResult) return authResult;

  const { id } = await params;
  const body = await req.json();

  const driver = await queryRow<any>(
    `SELECT username FROM users WHERE (id = ? OR username = ?) AND role = 'driver' LIMIT 1`,
    [id, id]
  );

  if (!driver) {
    return errorResponse('Driver record not found.', 404);
  }

  const { remittance, day_off, status, startdate, enddate } = body;

  let fields: string[] = [];
  let updateParams: any[] = [];

  if (remittance !== undefined) {
    fields.push('remittance = ?');
    updateParams.push(parseFloat(remittance) || 0);
  }
  if (day_off !== undefined) {
    fields.push('day_off = ?');
    updateParams.push(day_off);
  }
  if (status !== undefined) {
    fields.push('status = ?');
    updateParams.push(status);
  }
  if (startdate !== undefined) {
    fields.push('startdate = ?');
    updateParams.push(startdate);
  }
  if (enddate !== undefined) {
    fields.push('enddate = ?');
    updateParams.push(enddate);
  }

  if (fields.length === 0) {
    return errorResponse('No update fields provided.', 400);
  }

  updateParams.push(driver.username);
  await execute(
    `UPDATE driveragreements SET ${fields.join(', ')} WHERE username = ?`,
    updateParams
  );

  return successResponse({}, 'Driver agreement updated successfully.');
}

