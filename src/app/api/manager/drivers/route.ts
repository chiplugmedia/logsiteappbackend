import { query } from '@/lib/db';
import { requireAuth, successResponse } from '@/lib/session';

export async function GET() {
  const authResult = await requireAuth(['manager', 'assistant', 'admin']);
  if ('status' in authResult) return authResult;

  const drivers = await query<any>(`
    SELECT u.id, u.username, u.firstname, u.lastname, u.email, u.phone, u.status,
           v.vehicleassigned, v.vehicleregnumber,
           da.remittance, da.day_off, da.status AS agreement_status
    FROM users u
    LEFT JOIN vehicles v ON CONVERT(u.username USING utf8mb4) = CONVERT(v.username USING utf8mb4)
    LEFT JOIN driveragreements da ON CONVERT(u.username USING utf8mb4) = CONVERT(da.username USING utf8mb4)
    WHERE u.role = 'driver'
    ORDER BY u.id DESC
  `);

  return successResponse({ drivers });
}

