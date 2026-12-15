import { NextRequest } from 'next/server';
import { queryRow } from '@/lib/db';
import { requireAuth, successResponse, errorResponse } from '@/lib/session';
import { createDsocioAccount, createDsocioWallet, DsocioError, dsocioMethodsOn, getDsocioConfig, getUserDsocio } from '@/lib/dsociopay';

export const dynamic = 'force-dynamic';

/** GET /api/user/dsociopay: which DsocioPay options are on, and the user's account number / USDT address if made */
export async function GET(req: NextRequest) {
  const auth = await requireAuth(undefined, req);
  if ('status' in auth) return auth;
  try {
    const cfg = await getDsocioConfig();
    const methods = dsocioMethodsOn(cfg);
    const mine = await getUserDsocio(auth.session.username);
    return successResponse({
      methods,
      usdtRate: methods.includes('wallet') ? cfg.usdtRate : 0,
      account: methods.includes('account') ? mine.account : null,
      wallet: methods.includes('wallet') ? mine.wallet : null,
    });
  } catch (err) {
    console.error('[User DsocioPay GET]', err);
    return successResponse({ methods: [], usdtRate: 0, account: null, wallet: null });
  }
}

/** POST /api/user/dsociopay { type: 'account' | 'wallet' }: make the user's account number or USDT address (once) */
export async function POST(req: NextRequest) {
  const auth = await requireAuth(undefined, req);
  if ('status' in auth) return auth;
  const body = await req.json().catch(() => ({}));
  const type = body?.type === 'wallet' ? 'wallet' : body?.type === 'account' ? 'account' : null;
  if (!type) return errorResponse('Choose an account number or a USDT wallet.', 400);

  const user = await queryRow<any>(`SELECT username, email, phone FROM users WHERE username = ? LIMIT 1`, [auth.session.username]);
  const email = String(user?.email || '').trim();
  if (!email.includes('@')) return errorResponse('Add a valid email address to your profile first.', 400);

  try {
    if (type === 'account') {
      const account = await createDsocioAccount({ username: auth.session.username, email, phone: String(user?.phone || '').replace(/\D/g, '').slice(0, 15) || undefined });
      return successResponse({ account }, 'Your account number is ready.');
    }
    const wallet = await createDsocioWallet({ username: auth.session.username, email });
    return successResponse({ wallet }, 'Your USDT address is ready.');
  } catch (err: any) {
    if (err instanceof DsocioError) return errorResponse(err.message, err.status);
    console.error('[User DsocioPay POST]', err);
    return errorResponse('Could not create it right now. Please try again.', 500);
  }
}
