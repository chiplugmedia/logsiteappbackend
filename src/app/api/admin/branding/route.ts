import { NextRequest } from 'next/server';
import { requireAuth, successResponse, errorResponse } from '@/lib/session';
import { isLogoMode, logoVersions, removeLogo, saveLogo } from '@/lib/branding';

export const dynamic = 'force-dynamic';

/** POST /api/admin/branding  { mode: 'light'|'dark', image: 'data:image/png;base64,…' } */
export async function POST(req: NextRequest) {
  const auth = await requireAuth(['admin'], req);
  if ('status' in auth) return auth;
  try {
    const body = await req.json().catch(() => ({}));
    if (!isLogoMode(body.mode)) return errorResponse('Choose which logo or icon to upload.');
    await saveLogo(body.mode, body.image);
    const what = body.mode.startsWith('icon_') ? 'icon' : 'logo';
    return successResponse({ logo: await logoVersions() }, `${body.mode.endsWith('dark') ? 'Dark' : 'Light'} mode ${what} updated.`);
  } catch (err: any) {
    console.error('[Admin branding]', err);
    return errorResponse(err?.message || 'Could not save the logo.', 400);
  }
}

/** DELETE /api/admin/branding?mode=light|dark — go back to the default logo */
export async function DELETE(req: NextRequest) {
  const auth = await requireAuth(['admin'], req);
  if ('status' in auth) return auth;
  const mode = req.nextUrl.searchParams.get('mode');
  if (!isLogoMode(mode)) return errorResponse('Choose which logo or icon to remove.');
  try {
    await removeLogo(mode);
    return successResponse({ logo: await logoVersions() }, 'Logo removed — the default is shown again.');
  } catch (err: any) {
    console.error('[Admin branding DELETE]', err);
    return errorResponse('Could not remove the logo.', 500);
  }
}
