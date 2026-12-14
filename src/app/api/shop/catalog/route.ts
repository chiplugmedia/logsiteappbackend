import { NextRequest } from 'next/server';
import { requireAuth, successResponse, errorResponse } from '@/lib/session';
import { numberServices, numberCountries, accountProducts, boostCategories, boostServices } from '@/lib/codedfone/catalog';

export const dynamic = 'force-dynamic';

/**
 * GET /api/shop/catalog?type=
 *   numbers                    → services that have stock
 *   numbers&service=wa         → countries + prices for a service
 *   accounts                   → account products
 *   boost                      → boost categories
 *   boost&category=…           → services in a category
 */
export async function GET(req: NextRequest) {
  const auth = await requireAuth(undefined, req);
  if ('status' in auth) return auth;

  try {
    const sp = req.nextUrl.searchParams;
    const type = sp.get('type');

    if (type === 'numbers') {
      const service = sp.get('service');
      if (service) return successResponse({ countries: await numberCountries(service) });
      return successResponse({ services: await numberServices() });
    }
    if (type === 'accounts') {
      return successResponse({ products: await accountProducts() });
    }
    if (type === 'boost') {
      const category = sp.get('category');
      if (category) return successResponse({ services: await boostServices(category) });
      return successResponse({ categories: await boostCategories() });
    }
    return errorResponse('Unknown catalog type.', 400);
  } catch (err: any) {
    console.error('[Shop catalog]', err);
    return errorResponse('Could not load the catalog. Please try again.', 500);
  }
}
