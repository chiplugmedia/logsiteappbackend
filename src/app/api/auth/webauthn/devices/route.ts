import { NextRequest } from 'next/server';
import { requireAuth, errorResponse, successResponse } from '@/lib/session';
import { getUserPasskeys, removeUserPasskey } from '@/lib/webauthn';

export async function GET() {
  try {
    const authResult = await requireAuth();
    if ('status' in authResult) return authResult;

    const { session } = authResult;
    const passkeys = await getUserPasskeys(session.userId);

    const devices = passkeys.map((p) => ({
      id: p.id,
      deviceName: p.device_name,
      createdAt: p.created_at,
      lastUsedAt: p.last_used_at,
      transports: p.transports ? JSON.parse(p.transports) : []
    }));

    return successResponse({ devices });
  } catch (err: any) {
    console.error('[WebAuthn Devices GET Error]:', err);
    return errorResponse(err.message || 'Failed to retrieve registered devices.', 500);
  }
}

export async function DELETE(req: NextRequest) {
  try {
    const authResult = await requireAuth();
    if ('status' in authResult) return authResult;

    const { session } = authResult;
    const { searchParams } = new URL(req.url);
    const id = parseInt(searchParams.get('id') || '0');

    if (!id) {
      return errorResponse('Device ID is required.', 400);
    }

    const removed = await removeUserPasskey(id, session.userId);
    if (!removed) {
      return errorResponse('Device not found or not owned by your account.', 404);
    }

    return successResponse({}, 'Registered biometric device removed successfully.');
  } catch (err: any) {
    console.error('[WebAuthn Devices DELETE Error]:', err);
    return errorResponse(err.message || 'Failed to remove device.', 500);
  }
}

export async function POST(req: NextRequest) {
  try {
    const authResult = await requireAuth();
    if ('status' in authResult) return authResult;

    const { session } = authResult;
    const body = await req.json();
    const action = body.action || '';
    const id = parseInt(body.id || '0');

    if (action === 'delete' || action === 'remove') {
      if (!id) return errorResponse('Device ID is required.', 400);

      const removed = await removeUserPasskey(id, session.userId);
      if (!removed) {
        return errorResponse('Device not found or not owned by your account.', 404);
      }

      return successResponse({}, 'Registered biometric device removed successfully.');
    }

    return errorResponse('Invalid action specified.', 400);
  } catch (err: any) {
    console.error('[WebAuthn Devices POST Error]:', err);
    return errorResponse(err.message || 'Failed to process request.', 500);
  }
}
