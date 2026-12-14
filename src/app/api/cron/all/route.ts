import { NextRequest, NextResponse } from 'next/server';
import { runRemittanceProcessor } from '@/lib/remittance';
import { getCurrentSession } from '@/lib/auth';
import { runCodedfoneAutoSyncIfDue } from '@/lib/codedfone/sync';
import { refreshOpenOrders } from '@/lib/codedfone/orders';

export const maxDuration = 300;

export async function GET(req: NextRequest) {
  return handleMasterCron(req);
}

export async function POST(req: NextRequest) {
  return handleMasterCron(req);
}

async function handleMasterCron(req: NextRequest) {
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
    return NextResponse.json(
      { success: false, error: 'Unauthorized: Invalid or missing cron key' },
      { status: 401 }
    );
  }

  try {
    const remittancesSummary = await runRemittanceProcessor();

    // CodedFone catalog auto-import (runs only when enabled and the interval has passed)
    let codedfoneSummary: any;
    try {
      codedfoneSummary = await runCodedfoneAutoSyncIfDue();
    } catch (cfErr: any) {
      console.error('[Master Cron] CodedFone sync error', cfErr);
      codedfoneSummary = { ran: false, error: cfErr?.message || 'CodedFone sync failed' };
    }

    // CodedFone orders: deliver codes/credentials and apply refunds for open orders
    let codedfoneOrders: any;
    try {
      codedfoneOrders = await refreshOpenOrders();
    } catch (cfErr: any) {
      console.error('[Master Cron] CodedFone orders error', cfErr);
      codedfoneOrders = { error: cfErr?.message || 'CodedFone order refresh failed' };
    }

    return NextResponse.json({
      success: true,
      message: 'All system cron automations executed successfully',
      data: {
        remittances: remittancesSummary,
        codedfone: codedfoneSummary,
        codedfoneOrders
      },
      timestamp: new Date().toISOString()
    });
  } catch (err: any) {
    console.error('[Master Cron Error]', err);
    return NextResponse.json(
      { success: false, error: err.message || 'Error executing master cron automations' },
      { status: 500 }
    );
  }
}
