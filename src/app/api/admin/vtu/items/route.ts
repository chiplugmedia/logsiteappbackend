import { NextRequest } from 'next/server';
import { requireAuth, successResponse, errorResponse } from '@/lib/session';
import {
  adminListItems,
  adminSaveItem,
  adminDeleteItem,
  adminBulkItems,
  syncVtuItems,
  importCablePlans,
  ITEM_KINDS,
  VtuError,
  type ItemKind,
} from '@/lib/vtu';

export const dynamic = 'force-dynamic';
export const maxDuration = 120;

/** GET /api/admin/vtu/items?kind=airtime|data|cable|cable_plan|electricity|exam|betting&parent= — the bills price list */
export async function GET(req: NextRequest) {
  const auth = await requireAuth(['admin'], req);
  if ('status' in auth) return auth;
  try {
    const kind = (req.nextUrl.searchParams.get('kind') || 'airtime') as ItemKind;
    if (!ITEM_KINDS.includes(kind)) return errorResponse('Unknown list.', 400);
    return successResponse({ items: await adminListItems(kind, req.nextUrl.searchParams.get('parent') || undefined) });
  } catch (err: any) {
    if (err instanceof VtuError) return errorResponse(err.message, err.status >= 500 ? 502 : err.status);
    console.error('[admin/vtu/items GET]', err);
    return errorResponse('Could not load the price list.', 500);
  }
}

/**
 * POST /api/admin/vtu/items
 *   { action: 'save', id?, kind, parent?, code?, name, price?, cost?, discountPct?, costPct?, fee?, min?, max?, validity?, planType?, period?, enabled? }
 *   { action: 'toggle', id, enabled }
 *   { action: 'delete', id }
 *   { action: 'bulk', kind, parent?, discountPct?, costPct?, fee?, profit?, enabled? }
 *   { action: 'sync', kind? }                → import / refresh from WhogoPay (keeps your prices)
 *   { action: 'import_cable', cable, iuc }   → read bouquets with a working smartcard
 */
export async function POST(req: NextRequest) {
  const auth = await requireAuth(['admin'], req);
  if ('status' in auth) return auth;
  try {
    const b = await req.json().catch(() => ({}));
    switch (b.action) {
      case 'save':
        return successResponse({ item: await adminSaveItem(b) }, b.id ? 'Saved.' : 'Added.');
      case 'toggle':
        return successResponse({ item: await adminSaveItem({ id: b.id, enabled: !!b.enabled }) }, b.enabled ? 'Switched on.' : 'Switched off.');
      case 'delete':
        await adminDeleteItem(Number(b.id));
        return successResponse({}, 'Deleted.');
      case 'bulk': {
        const r = await adminBulkItems(b.kind, b);
        return successResponse(r, `Updated ${r.changed} item${r.changed === 1 ? '' : 's'}.`);
      }
      case 'sync': {
        const result = await syncVtuItems(b.kind && ITEM_KINDS.includes(b.kind) ? b.kind : undefined);
        const added = Object.values(result).reduce((n, r) => n + r.added, 0);
        const failed = Object.entries(result).filter(([, r]) => r.error).map(([k]) => k);
        return successResponse({ result }, `Imported from WhogoPay: ${added} new.${failed.length ? ` Could not load: ${failed.join(', ')}.` : ''}`);
      }
      case 'import_cable': {
        const r = await importCablePlans(b.cable, b.iuc);
        return successResponse(r, `Found ${r.total} bouquets: ${r.added} new, ${r.updated} updated.`);
      }
      default:
        return errorResponse('Unknown action.', 400);
    }
  } catch (err: any) {
    if (err instanceof VtuError) {
      const msg = err.code === 'UNAUTHORIZED' ? 'WhogoPay rejected the API key.' : err.message;
      return errorResponse(msg, err.status >= 500 ? 502 : err.status);
    }
    console.error('[admin/vtu/items POST]', err);
    return errorResponse('Could not save.', 500);
  }
}
