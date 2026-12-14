import { NextRequest } from 'next/server';
import { requireAuth, successResponse, errorResponse } from '@/lib/session';
import { getVtuCatalog, VtuError, VTU_TYPES, type VtuType } from '@/lib/vtu';

export const dynamic = 'force-dynamic';

/** GET /api/vtu/catalog?type=airtime|data|cable|electricity|exam — networks, plans, DISCOs, bouquets, exams (prices include the markup) */
export async function GET(req: NextRequest) {
  const auth = await requireAuth(undefined, req);
  if ('status' in auth) return auth;
  const type = String(req.nextUrl.searchParams.get('type') || 'airtime') as VtuType;
  if (!VTU_TYPES.includes(type)) return errorResponse('Unknown bill type.', 400);
  try {
    return successResponse({ catalog: await getVtuCatalog(type) });
  } catch (err: any) {
    if (err instanceof VtuError) return errorResponse(err.status >= 500 || err.status === 401 ? 'Bill payments are unavailable right now. Please try again shortly.' : err.message, err.status >= 500 || err.status === 401 ? 503 : err.status);
    console.error('[VTU catalog]', err);
    return errorResponse('Could not load this service.', 500);
  }
}
