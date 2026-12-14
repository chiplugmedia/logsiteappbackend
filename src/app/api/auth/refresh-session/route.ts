import { NextRequest, NextResponse } from 'next/server';
import { validateRequestAuth } from '@/lib/auth';
import { refreshDbSession, getSessionTimeoutConfig } from '@/lib/session-store';
import { successResponse, errorResponse } from '@/lib/session';

export async function POST(req: NextRequest) {
  try {
    const authResult = await validateRequestAuth(undefined, req);

    if (!authResult.authenticated) {
      return NextResponse.json(
        {
          success: false,
          error: authResult.message,
          code: authResult.code,
          reason: authResult.reason,
        },
        { status: 401 }
      );
    }

    const { session, token } = authResult;

    // If session has database record
    if (session.sessionId) {
      const refreshResult = await refreshDbSession(session.sessionId, token);

      if (!refreshResult.success) {
        return NextResponse.json(
          {
            success: false,
            error: refreshResult.message,
            code: refreshResult.code,
          },
          { status: 401 }
        );
      }

      return successResponse(
        {
          sessionId: session.sessionId,
          inactivityExpiresAt: refreshResult.inactivityExpiresAt,
          maxLifetimeExpiresAt: refreshResult.maxLifetimeExpiresAt,
          warningWindowMs: refreshResult.warningWindowMs,
          remainingInactivitySeconds: refreshResult.remainingInactivitySeconds,
          remainingLifetimeSeconds: refreshResult.remainingLifetimeSeconds,
        },
        'Session successfully refreshed.'
      );
    }

    // Fallback for legacy tokens without sessionId
    const config = getSessionTimeoutConfig(session.role);
    const nowMs = Date.now();
    return successResponse(
      {
        inactivityExpiresAt: nowMs + config.inactivityTimeoutMs,
        maxLifetimeExpiresAt: nowMs + config.maxLifetimeMs,
        warningWindowMs: config.warningWindowMs,
        remainingInactivitySeconds: Math.floor(config.inactivityTimeoutMs / 1000),
        remainingLifetimeSeconds: Math.floor(config.maxLifetimeMs / 1000),
      },
      'Session successfully refreshed.'
    );
  } catch (err: any) {
    console.error('Session refresh error:', err);
    return errorResponse(err.message || 'Failed to refresh session.', 500);
  }
}
