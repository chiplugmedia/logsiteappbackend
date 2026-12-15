import { NextRequest } from 'next/server';
import { query, queryRow, execute } from '@/lib/db';
import { requireAuth, successResponse, errorResponse } from '@/lib/session';
import { clearSiteInfoCache, telegramLink } from '@/lib/siteInfo';

export async function GET() {
  try {
    const authResult = await requireAuth(['admin']);
    if ('status' in authResult) return authResult;

    const sessionUser = authResult.session;
    let userRecord = null;
    if (sessionUser?.username) {
      userRecord = await queryRow<any>(
        'SELECT id, username, firstname, lastname, email, phone, role FROM users WHERE username = ? LIMIT 1',
        [sessionUser.username]
      );
    }

    if (!userRecord) {
      // Fallback: pick the first admin record
      userRecord = await queryRow<any>(
        "SELECT id, username, firstname, lastname, email, phone, role FROM users WHERE role = 'admin' ORDER BY id ASC LIMIT 1"
      );
    }

    const settings = await queryRow<any>('SELECT * FROM sitedetails ORDER BY id DESC LIMIT 1');

    const resultPayload = {
      user: userRecord || {
        firstname: '',
        lastname: '',
        email: '',
        phone: ''
      },
      settings: settings || {
        sitename: 'Logtek',
        sitedesc: '',
        sitetag: '',
        flwsecretkey: '',
        flwpublickey: '',
        paymentaccount: '',
        spinwheel: 0
      }
    };

    return successResponse({
      data: resultPayload,
      ...resultPayload
    });
  } catch (error: any) {
    console.error('[Admin Settings GET Error]:', error);
    return errorResponse(error.message || 'Failed to fetch settings.', 500);
  }
}

export async function PUT(req: NextRequest) {
  return handleSave(req);
}

export async function POST(req: NextRequest) {
  return handleSave(req);
}

async function handleSave(req: NextRequest) {
  try {
    const authResult = await requireAuth(['admin']);
    if ('status' in authResult) return authResult;

    const sessionUser = authResult.session;
    const body = await req.json();
    const action = body.action || '';

    // Action 1: Save Personal Details (Column 1)
    if (action === 'saveDetails' || action === 'personal') {
      const firstname = (body.firstname || '').trim();
      const lastname = (body.lastname || '').trim();
      const email = (body.email || '').trim();
      const phone = (body.phone || '').trim();

      if (!firstname) return errorResponse('Enter your first name.', 400);
      if (!lastname) return errorResponse('Enter your last name.', 400);
      if (!email) return errorResponse('Enter your email address.', 400);
      if (!phone) return errorResponse('Enter your phone number.', 400);

      const username = sessionUser?.username;
      if (username) {
        await execute(
          'UPDATE users SET firstname = ?, lastname = ?, email = ?, phone = ? WHERE username = ?',
          [firstname, lastname, email, phone, username]
        );
      } else {
        await execute(
          "UPDATE users SET firstname = ?, lastname = ?, email = ?, phone = ? WHERE role = 'admin' LIMIT 1",
          [firstname, lastname, email, phone]
        );
      }

      return successResponse({}, 'Personal details updated successfully.');
    }

    // Action 2: Save Flutterwave / API Keys (Column 2)
    if (action === 'saveFlutterwave' || action === 'apikeys') {
      const flwSecretKey = (body.flwSecretKey || body.flwsecretkey || '').trim();
      const flwPublicKey = (body.flwPublicKey || body.flwpublickey || '').trim();
      const paymentAccount = (body.paymentaccount || body.paymentAccount || '').trim();

      const existing = await queryRow<any>('SELECT id FROM sitedetails ORDER BY id DESC LIMIT 1');

      if (!existing) {
        await execute(
          'INSERT INTO sitedetails (flwsecretkey, flwpublickey, paymentaccount) VALUES (?, ?, ?)',
          [flwSecretKey, flwPublicKey, paymentAccount]
        );
      } else {
        await execute(
          'UPDATE sitedetails SET flwsecretkey = ?, flwpublickey = ?, paymentaccount = ? WHERE id = ?',
          [flwSecretKey, flwPublicKey, paymentAccount, existing.id]
        );
      }

      return successResponse({}, 'API Keys updated successfully.');
    }

    // Action 3: Save Site Settings (Column 3)
    if (action === 'siteDetails' || action === 'site') {
      const sitename = (body.sitename || '').trim();
      const sitetag = (body.sitetag || '').trim();
      const siteDesc = (body.siteDesc || body.sitedesc || '').trim();
      const spinWheel = body.spinWheel === 1 || body.spinWheel === true || body.spinWheel === '1' ? 1 : 0;

      if (!sitename) return errorResponse('Enter site name.', 400);
      // Customer Support 1 is the Telegram support link (floating Telegram button on the site)
      if (sitetag && !telegramLink(sitetag)) {
        return errorResponse('Customer Support 1 must be a Telegram link, e.g. https://t.me/yoursupport or @yoursupport.', 400);
      }

      const existing = await queryRow<any>('SELECT id FROM sitedetails ORDER BY id DESC LIMIT 1');

      if (!existing) {
        await execute(
          'INSERT INTO sitedetails (sitename, sitetag, sitedesc, spinwheel) VALUES (?, ?, ?, ?)',
          [sitename, sitetag, siteDesc, spinWheel]
        );
      } else {
        await execute(
          'UPDATE sitedetails SET sitename = ?, sitetag = ?, sitedesc = ?, spinwheel = ? WHERE id = ?',
          [sitename, sitetag, siteDesc, spinWheel, existing.id]
        );
      }

      clearSiteInfoCache();
      return successResponse({}, 'Site settings updated successfully.');
    }

    // Fallback: General full update
    const {
      sitename,
      sitedesc,
      sitetag,
      flwsecretkey,
      flwpublickey,
      paymentaccount,
      spinwheel
    } = body;

    const existing = await queryRow<any>('SELECT id FROM sitedetails ORDER BY id DESC LIMIT 1');
    if (existing) {
      await execute(
        `UPDATE sitedetails SET
          sitename = COALESCE(?, sitename),
          sitedesc = COALESCE(?, sitedesc),
          sitetag = COALESCE(?, sitetag),
          flwsecretkey = COALESCE(?, flwsecretkey),
          flwpublickey = COALESCE(?, flwpublickey),
          paymentaccount = COALESCE(?, paymentaccount),
          spinwheel = COALESCE(?, spinwheel)
         WHERE id = ?`,
        [
          sitename ?? null,
          sitedesc ?? null,
          sitetag ?? null,
          flwsecretkey ?? null,
          flwpublickey ?? null,
          paymentaccount ?? null,
          spinwheel ?? null,
          existing.id
        ]
      );
    }

    clearSiteInfoCache();
    return successResponse({}, 'Settings saved successfully.');
  } catch (error: any) {
    console.error('[Admin Settings SAVE Error]:', error);
    return errorResponse(error.message || 'Failed to save settings.', 500);
  }
}
