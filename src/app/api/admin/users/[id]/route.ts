import { NextRequest } from 'next/server';
import { queryRow, execute } from '@/lib/db';
import { hashPassword } from '@/lib/auth';
import { requireAuth, successResponse, errorResponse } from '@/lib/session';

export async function GET(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const authResult = await requireAuth(['admin', 'manager']);
  if ('status' in authResult) return authResult;

  const { id } = await params;

  const isNum = !isNaN(Number(id)) && Number(id) > 0;
  const user = isNum
    ? await queryRow<any>(
        `SELECT * FROM users WHERE id = ? OR username = ? OR code = ? LIMIT 1`,
        [Number(id), id, id]
      )
    : await queryRow<any>(
        `SELECT * FROM users WHERE username = ? OR code = ? LIMIT 1`,
        [id, id]
      );

  if (!user) {
    return errorResponse('User not found.', 404);
  }

  // Remove password from response
  delete user.password;
  delete user.transferpin;

  return successResponse({ user });
}

export async function PUT(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  // Only super-admin can modify balances or roles
  const authResult = await requireAuth(['admin']);
  if ('status' in authResult) return authResult;

  const { id } = await params;
  const body = await req.json();

  const isNum = !isNaN(Number(id)) && Number(id) > 0;
  const user = isNum
    ? await queryRow<any>(
        `SELECT id, username FROM users WHERE id = ? OR username = ? LIMIT 1`,
        [Number(id), id]
      )
    : await queryRow<any>(
        `SELECT id, username FROM users WHERE username = ? LIMIT 1`,
        [id]
      );

  if (!user) {
    return errorResponse('User not found.', 404);
  }

  const {
    firstname,
    lastname,
    phone,
    role,
    status,
    funds,
    verified,
    password
  } = body;

  let updateFields: string[] = [];
  let updateParams: any[] = [];

  if (firstname !== undefined) {
    updateFields.push('firstname = ?');
    updateParams.push(firstname);
  }
  if (lastname !== undefined) {
    updateFields.push('lastname = ?');
    updateParams.push(lastname);
  }
  if (phone !== undefined) {
    updateFields.push('phone = ?');
    updateParams.push(phone);
  }
  if (role !== undefined) {
    // Only known roles; admin access is granted / removed on the Admins page (it also signs the user out)
    const ROLES = ['user', 'vendor', 'driver', 'manager', 'assistant', 'admin'];
    if (!ROLES.includes(String(role))) return errorResponse('Unknown role.', 400);
    const current = await queryRow<any>('SELECT role FROM users WHERE id = ?', [user.id]);
    if ((role === 'admin') !== (current?.role === 'admin')) {
      return errorResponse('Use Users Management → Admins to add or remove an admin.', 400);
    }
    updateFields.push('role = ?');
    updateParams.push(role);
  }
  if (status !== undefined) {
    updateFields.push('status = ?');
    updateParams.push(status);
  }
  if (funds !== undefined) {
    updateFields.push('funds = ?');
    updateParams.push(parseFloat(funds) || 0);
  }
  if (verified !== undefined) {
    updateFields.push('verified = ?');
    updateParams.push(parseInt(verified));
  }
  if (password && password.trim().length >= 8) {
    const hashed = await hashPassword(password);
    updateFields.push('password = ?');
    updateParams.push(hashed);
  }

  if (updateFields.length === 0) {
    return errorResponse('No valid update fields provided.', 400);
  }

  updateParams.push(user.id);
  await execute(
    `UPDATE users SET ${updateFields.join(', ')} WHERE id = ?`,
    updateParams
  );

  return successResponse({}, 'User record updated successfully.');
}

