import { NextResponse } from 'next/server';
import type { NextRequest } from 'next/server';

/** The website (frontend) — set NEXT_PUBLIC_APP_URL in .env to change it */
const FRONTEND_URL = (process.env.NEXT_PUBLIC_APP_URL || 'https://logtekstore.shop').replace(/\/+$/, '');
/** This API's own address (same-origin calls from admin tools etc.) */
const API_URL = (process.env.NEXT_PUBLIC_API_URL || 'https://app.logtekstore.shop').replace(/\/+$/, '');

/** Only these sites may call the API from a browser with the user's login */
const ALLOWED_ORIGINS = new Set([
  FRONTEND_URL,
  'https://logtekstore.shop',
  'https://www.logtekstore.shop',
  'https://app.logtekstore.shop',
  API_URL,
  // local development
  'http://localhost:3000',
  'http://127.0.0.1:3000',
  'http://localhost:5173',
  'http://127.0.0.1:5173',
  'http://localhost:3001',
  'http://127.0.0.1:3001',
  // mobile app (Capacitor)
  'capacitor://localhost',
  'http://localhost',
  'https://localhost',
]);

export function middleware(req: NextRequest) {
  const origin = req.headers.get('origin') || '';
  const isAllowed = !!origin && ALLOWED_ORIGINS.has(origin);
  // Unknown sites get the frontend's address back, so the browser blocks them
  const allowOrigin = isAllowed ? origin : FRONTEND_URL;

  // Preflight OPTIONS requests
  if (req.method === 'OPTIONS') {
    return new NextResponse(null, {
      status: 204,
      headers: {
        'Access-Control-Allow-Origin': allowOrigin,
        'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS, PATCH',
        'Access-Control-Allow-Headers':
          'Content-Type, Authorization, X-Requested-With, Cookie, Accept, X-CSRF-Token, X-Client-Platform, *',
        'Access-Control-Allow-Credentials': 'true',
        'Access-Control-Max-Age': '86400',
      },
    });
  }

  const response = NextResponse.next();

  if (origin) {
    response.headers.set('Access-Control-Allow-Origin', allowOrigin);
    response.headers.set('Access-Control-Allow-Credentials', 'true');
    response.headers.set(
      'Access-Control-Allow-Methods',
      'GET, POST, PUT, DELETE, OPTIONS, PATCH'
    );
    response.headers.set(
      'Access-Control-Allow-Headers',
      'Content-Type, Authorization, X-Requested-With, Cookie, Accept, X-CSRF-Token, X-Client-Platform, *'
    );
  }

  return response;
}

export const config = {
  matcher: '/api/:path*',
};

