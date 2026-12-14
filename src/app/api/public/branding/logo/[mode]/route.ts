import { NextRequest, NextResponse } from 'next/server';
import { getLogo, isLogoMode } from '@/lib/branding';

export const dynamic = 'force-dynamic';

/** GET /api/public/branding/logo/light|dark — the image itself */
export async function GET(req: NextRequest, ctx: { params: Promise<{ mode: string }> }) {
  const { mode } = await ctx.params;
  if (!isLogoMode(mode)) return new NextResponse('Not found', { status: 404 });
  try {
    const logo = await getLogo(mode);
    if (!logo) return new NextResponse('Not found', { status: 404 });
    // URLs carry ?v=<updated time>, so a long cache is safe
    const versioned = req.nextUrl.searchParams.has('v');
    return new NextResponse(new Uint8Array(logo.data), {
      headers: {
        'Content-Type': logo.mime,
        'Content-Length': String(logo.data.length),
        'Cache-Control': versioned ? 'public, max-age=31536000, immutable' : 'public, max-age=300',
        'X-Content-Type-Options': 'nosniff',
        'Content-Security-Policy': "default-src 'none'",
        'Cross-Origin-Resource-Policy': 'cross-origin',
      },
    });
  } catch (err) {
    console.error('[Branding logo]', err);
    return new NextResponse('Error', { status: 500 });
  }
}
