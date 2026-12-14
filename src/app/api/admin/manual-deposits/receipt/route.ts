import { NextRequest, NextResponse } from 'next/server';
import { requireAuth } from '@/lib/session';
import { getReceipt } from '@/lib/manualDeposits';

export const dynamic = 'force-dynamic';

/** GET /api/admin/manual-deposits/receipt?id= — the uploaded slip (admins only) */
export async function GET(req: NextRequest) {
  const auth = await requireAuth(['admin'], req);
  if ('status' in auth) return auth;
  const r = await getReceipt(Number(req.nextUrl.searchParams.get('id'))).catch(() => null);
  if (!r) return new NextResponse('Not found', { status: 404 });
  return new NextResponse(new Uint8Array(r.data), {
    headers: {
      'Content-Type': r.mime,
      'Cache-Control': 'private, no-store',
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'",
    },
  });
}
