import { NextResponse } from 'next/server';
import { validateRequestAuth, UserSession } from './auth';

export type UserRole = 'admin' | 'manager' | 'driver' | 'user' | 'vendor' | 'assistant';

/**
 * Validates request authentication, enforces server-side session expiration,
 * and checks role permissions.
 */
export async function requireAuth(
  allowedRoles?: UserRole[],
  req?: Request | { headers: Headers }
): Promise<
  | { session: UserSession; validation: any; token: string }
  | NextResponse
> {
  let headerToken: string | undefined;
  if (req && 'headers' in req) {
    headerToken = req.headers.get('authorization') || req.headers.get('Authorization') || undefined;
  }
  const authResult = await validateRequestAuth(headerToken, req);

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

  const { session, validation, token } = authResult;

  if (allowedRoles && allowedRoles.length > 0) {
    if (!allowedRoles.includes(session.role)) {
      return NextResponse.json(
        {
          success: false,
          error: 'Access denied: Insufficient role permissions.',
          code: 'FORBIDDEN',
        },
        { status: 403 }
      );
    }
  }

  return { session, validation, token };
}

/**
 * Standard API JSON error response formatter
 */
export function errorResponse(message: string, status: number = 400, details?: any) {
  return NextResponse.json(
    {
      success: false,
      error: message,
      ...(details ? { details } : {})
    },
    { status }
  );
}

/**
 * Standard API JSON success response formatter
 */
export function successResponse(data: any = {}, message?: string, status: number = 200) {
  return NextResponse.json(
    {
      success: true,
      ...(message ? { message } : {}),
      ...(typeof data === 'object' && !Array.isArray(data) ? data : { data })
    },
    { status }
  );
}

