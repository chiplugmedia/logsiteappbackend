import { NextRequest, NextResponse } from 'next/server';
import { authenticateApiKey } from '@/lib/apiKeys';
import { apiBalance, apiBoostServices, toApiError } from '@/lib/resellerApi';
import { placeOrder, getOrderForUser } from '@/lib/codedfone/orders';

export const dynamic = 'force-dynamic';
export const maxDuration = 60;

/**
 * SMM-panel compatible API (the "API v2" format most panel scripts use), boost services only.
 * POST /api/v2 with form fields or JSON: key, action = services | add | status | balance
 */

const STATUS: Record<string, string> = {
  processing: 'Pending',
  pending: 'Pending',
  review: 'Pending',
  in_progress: 'In progress',
  completed: 'Completed',
  partial: 'Partial',
  refunded: 'Canceled',
  failed: 'Canceled',
};

const json = (data: any, status = 200) => NextResponse.json(data, { status, headers: { 'Cache-Control': 'no-store' } });

async function readBody(req: NextRequest): Promise<Record<string, any>> {
  const type = req.headers.get('content-type') || '';
  if (type.includes('application/json')) return (await req.json().catch(() => ({}))) || {};
  if (type.includes('form')) {
    const f = await req.formData().catch(() => null);
    return f ? Object.fromEntries(f.entries()) : {};
  }
  return Object.fromEntries(new URLSearchParams(await req.text().catch(() => '')).entries());
}

async function statusOf(username: string, id: number) {
  const o = await getOrderForUser(username, id, true);
  if (o.product !== 'smm') throw new Error('Incorrect order ID');
  return {
    charge: o.amount.toFixed(2),
    start_count: o.startCount === null ? '0' : String(o.startCount),
    status: STATUS[o.status] || 'Pending',
    remains: String(o.remains ?? (o.status === 'completed' ? 0 : o.quantity)),
    currency: 'NGN',
  };
}

export async function POST(req: NextRequest) {
  const body = await readBody(req);
  let username: string;
  try {
    ({ username } = await authenticateApiKey(req, String(body.key || '')));
  } catch (err) {
    const e = toApiError(err);
    return json({ error: e.message }, e.status);
  }

  try {
    switch (String(body.action || '')) {
      case 'balance': {
        const b = await apiBalance(username);
        return json({ balance: b.balance.toFixed(2), currency: b.currency });
      }
      case 'services':
        return json(
          (await apiBoostServices()).map((s) => ({
            service: s.service,
            name: s.name,
            type: 'Default',
            category: s.category,
            rate: s.ratePer1000.toFixed(2),
            min: String(s.min),
            max: String(s.max),
            refill: false,
            cancel: false,
          }))
        );
      case 'add': {
        const order = await placeOrder(username, { product: 'smm', sku: String(body.service || ''), link: String(body.link || ''), quantity: Number(body.quantity) });
        return json({ order: order.id });
      }
      case 'status': {
        if (body.orders) {
          const ids = String(body.orders).split(',').map((s) => Number(s.trim())).filter((n) => n > 0).slice(0, 100);
          const out: Record<string, any> = {};
          for (const id of ids) {
            try {
              out[id] = await statusOf(username, id);
            } catch {
              out[id] = { error: 'Incorrect order ID' };
            }
          }
          return json(out);
        }
        const id = Number(body.order);
        if (!(id > 0)) return json({ error: 'Incorrect order ID' }, 400);
        try {
          return json(await statusOf(username, id));
        } catch {
          return json({ error: 'Incorrect order ID' }, 404);
        }
      }
      default:
        return json({ error: 'Incorrect request. action must be services, add, status or balance.' }, 400);
    }
  } catch (err) {
    const e = toApiError(err);
    return json({ error: e.message }, e.status);
  }
}

export async function GET() {
  return json({ error: 'Use POST. See the API documentation.' }, 405);
}
