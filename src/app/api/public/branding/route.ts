import { successResponse } from '@/lib/session';
import { logoVersions } from '@/lib/branding';
import { getSiteInfo } from '@/lib/siteInfo';

export const dynamic = 'force-dynamic';

/** GET /api/public/branding — which logos exist (+ version for cache busting) and the public site name */
export async function GET() {
  const site = await getSiteInfo();
  try {
    const v = await logoVersions();
    return successResponse({ logo: v, site });
  } catch (err) {
    console.error('[Branding]', err);
    return successResponse({ logo: { light: null, dark: null }, site });
  }
}
