import { NextRequest, NextResponse } from 'next/server';
import { runRemittanceProcessor } from '@/lib/remittance';
import { getCurrentSession } from '@/lib/auth';

export async function GET(req: NextRequest) {
  return handleRemittances(req);
}

export async function POST(req: NextRequest) {
  return handleRemittances(req);
}

async function handleRemittances(req: NextRequest) {
  // Check authorization: Bearer token header, ?key= query parameter, or admin/manager session
  const authHeader = req.headers.get('authorization');
  const keyParam = req.nextUrl.searchParams.get('key');
  const cronSecret = process.env.CRON_SECRET || 'emmmar_cron_secret_token_998877';

  let isAuthorized = false;

  if (authHeader === `Bearer ${cronSecret}` || keyParam === cronSecret) {
    isAuthorized = true;
  } else {
    const session = await getCurrentSession();
    if (session && (session.role === 'admin' || session.role === 'manager')) {
      isAuthorized = true;
    }
  }

  if (!isAuthorized) {
    return NextResponse.json({ success: false, error: 'Unauthorized: Invalid cron authorization' }, { status: 401 });
  }

  try {
    const summary = await runRemittanceProcessor();
    return NextResponse.json({
      success: true,
      message: 'Remittance processing cycle completed successfully',
      summary
    });
  } catch (err: any) {
    console.error('[Remittance Cron Error]', err);
    return NextResponse.json({ success: false, error: err.message }, { status: 500 });
  }
}

