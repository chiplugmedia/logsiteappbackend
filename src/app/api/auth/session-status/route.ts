import { NextRequest, NextResponse } from 'next/server';
import { validateRequestAuth } from '@/lib/auth';
import { successResponse } from '@/lib/session';

export async function GET(req: NextRequest) {
  try {
    const authResult = await validateRequestAuth(undefined, req);

    if (!authResult.authenticated) {
      return NextResponse.json(
        {
          success: false,
          active: false,
          error: authResult.message,
          code: authResult.code,
          reason: authResult.reason,
        },
        { status: 401 }
      );
    }

    const { session, validation } = authResult;

    return successResponse({
      active: true,
      userId: session.userId,
      username: session.username,
      role: session.role,
      sessionId: session.sessionId,
      inactivityExpiresAt: validation.inactivityExpiresAt,
      maxLifetimeExpiresAt: validation.maxLifetimeExpiresAt,
      warningWindowMs: validation.warningWindowMs,
      remainingInactivitySeconds: validation.remainingInactivitySeconds,
      remainingLifetimeSeconds: validation.remainingLifetimeSeconds,
    });
  } catch (err: any) {
    console.error('Session status error:', err);
    return NextResponse.json(
      {
        success: false,
        active: false,
        error: err.message || 'Session verification failed.',
        code: 'SESSION_VERIFY_ERROR',
      },
      { status: 500 }
    );
  }
}
