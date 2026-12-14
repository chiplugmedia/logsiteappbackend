import { NextRequest } from 'next/server';
import { clearSessionCookie, validateRequestAuth } from '@/lib/auth';
import { successResponse } from '@/lib/session';

export async function POST(req: NextRequest) {
  let sessionId: string | undefined;

  try {
    const auth = await validateRequestAuth(undefined, req);
    if (auth.authenticated && auth.session?.sessionId) {
      sessionId = auth.session.sessionId;
    }
  } catch (_) {}

  // If client also passed explicit sessionId in body
  if (!sessionId) {
    try {
      const body = await req.json().catch(() => ({}));
      if (body?.sessionId) sessionId = body.sessionId;
    } catch (_) {}
  }

  await clearSessionCookie(sessionId);
  return successResponse({}, 'Logged out successfully.');
}

