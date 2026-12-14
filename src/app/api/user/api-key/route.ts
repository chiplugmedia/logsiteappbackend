import { NextRequest } from 'next/server';
import { requireAuth, successResponse, errorResponse } from '@/lib/session';
import { getApiKeyInfo, createApiKey, revokeApiKey, sendApiKeyCode, ApiKeyError } from '@/lib/apiKeys';

export const dynamic = 'force-dynamic';

/** GET /api/user/api-key — is there a key, when was it last used (never the key itself) */
export async function GET(req: NextRequest) {
  const auth = await requireAuth(undefined, req);
  if ('status' in auth) return auth;
  try {
    return successResponse({ apiKey: await getApiKeyInfo(auth.session.username) });
  } catch (err) {
    console.error('[API key GET]', err);
    return errorResponse('Could not load your API key.', 500);
  }
}

/**
 * POST /api/user/api-key
 *   { action: 'send_code' }          → emails a 6-digit code
 *   { action: 'generate', code }     → checks the code, returns the full key once
 *   { action: 'revoke' }
 */
export async function POST(req: NextRequest) {
  const auth = await requireAuth(undefined, req);
  if ('status' in auth) return auth;
  try {
    const body = await req.json().catch(() => ({}));
    if (body.action === 'revoke') {
      await revokeApiKey(auth.session.username);
      return successResponse({ apiKey: { hasKey: false } }, 'API key deleted.');
    }
    if (body.action === 'send_code') {
      const r = await sendApiKeyCode(auth.session.username);
      return successResponse(r, `We sent a code to ${r.sentTo}.`);
    }
    if (body.action === 'generate') {
      const { key, ...info } = await createApiKey(auth.session.username, body.code);
      return successResponse({ key, apiKey: info }, 'New API key created. Copy it now — it will not be shown again.', 201);
    }
    return errorResponse('Unknown action.', 400);
  } catch (err) {
    if (err instanceof ApiKeyError) return errorResponse(err.message, err.status, { code: err.code });
    console.error('[API key POST]', err);
    return errorResponse('Could not update your API key.', 500);
  }
}
