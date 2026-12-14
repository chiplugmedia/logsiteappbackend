import { getSmtpConfig } from '@/lib/smtpSettings';
import { NextRequest } from 'next/server';
import { execute } from '@/lib/db';
import { sendMail } from '@/lib/email';
import { ContactSchema } from '@/lib/validation';
import { successResponse, errorResponse } from '@/lib/session';

export async function POST(req: NextRequest) {
  try {
    const body = await req.json();
    const parseResult = ContactSchema.safeParse(body);

    if (!parseResult.success) {
      return errorResponse(parseResult.error.errors[0].message, 400);
    }

    const { name, email, phone, subject, message } = parseResult.data;
    const now = new Date().toISOString().slice(0, 19).replace('T', ' ');

    await execute(
      `INSERT INTO contactmessages (username, email, phone, subject, message, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
      [name, email, phone, subject, message, now]
    );

    // Notify Support
    sendMail({
      to: (await getSmtpConfig()).fromEmail, // support inbox = Admin → Settings → Email
      recipientName: 'Support Team',
      subject: `New Contact Inquiry: ${subject}`,
      type: 'contact',
      data: {
        message: `From: ${name} (${email}, ${phone})\nSubject: ${subject}\n\n${message}`
      }
    }).catch(() => {});

    return successResponse({}, 'Your message has been sent successfully. We will get back to you shortly.');
  } catch (err: any) {
    console.error('Contact error:', err);
    return errorResponse(err.message || 'Failed to submit contact message.', 500);
  }
}

