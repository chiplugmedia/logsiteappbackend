/**
 * Transactional Email Service
 * One brand layout (orange #FF6300 / white, site name + logo + support contact from Admin → Settings)
 * for every email type:
 * 1. emailVerify (6-digit code)
 * 2. welcomeMail (Post-verification welcome)
 * 3. loginNotify (IP address & time alert)
 * 4. forgotPsw (Password reset token link)
 * 5. deposit (Successful deposit receipt)
 * 7. accountVerify (KYC verification approval)
 * 8. transactionPin (Transaction PIN OTP)
 * 8b. apiKeyCode (code to confirm a new API key)
 * 9. accountBlocked (Account block alert)
 * 10. messagetousers (Direct user message)
 * 11. adminMail (System broadcast)
 */

import nodemailer from 'nodemailer';
import { getSiteInfo } from '@/lib/siteInfo';

export interface EmailPayload {
  to: string;
  recipientName: string;
  subject: string;
  type: string;
  data: Record<string, any>;
}

export function formatPhpDatetime(d: Date = new Date()): string {
  const day = d.getUTCDate();
  let suffix = 'th';
  if (day === 1 || day === 21 || day === 31) suffix = 'st';
  else if (day === 2 || day === 22) suffix = 'nd';
  else if (day === 3 || day === 23) suffix = 'rd';

  const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  const month = months[d.getUTCMonth()];
  const year = d.getUTCFullYear();

  let hours = d.getUTCHours();
  const minutes = d.getUTCMinutes().toString().padStart(2, '0');
  const ampm = hours >= 12 ? 'PM' : 'AM';
  hours = hours % 12;
  hours = hours ? hours : 12;

  return `${day}${suffix} ${month}, ${year} | ${hours}:${minutes} ${ampm} UTC`;
}

/** Old brand names baked into the templates and subjects → the site name from Admin → Settings */
const OLD_BRAND = /Emmmar Motors Company Limited|Emmmar Motors|Emmmar Motor\b/g;
const escHtml = (s: string) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

export async function sendMail(payload: EmailPayload): Promise<{ success: boolean; messageId?: string }> {
  const { to, recipientName, type, data } = payload;
  const site = await getSiteInfo();
  const siteName = site.name;
  const subject = payload.subject.replace(OLD_BRAND, siteName);

  // Format datetime if not already in PHP style
  if (!data.datetime || typeof data.datetime !== 'string' || data.datetime.includes('GMT') || data.datetime.includes('T')) {
    data.datetime = formatPhpDatetime();
  }

  const smtpHost = process.env.SMTP_HOST || 'smtp.hostinger.com';
  const smtpPort = parseInt(process.env.SMTP_PORT || '587', 10);
  const smtpUser = process.env.SMTP_USER || 'support@emmmar.com';
  const smtpPass = process.env.SMTP_PASS || '8R?EJ5JzQ$y';
  const envFrom = (process.env.SMTP_FROM_NAME || '').trim();
  const fromName = envFrom && !OLD_BRAND.test(envFrom) ? envFrom : siteName;
  OLD_BRAND.lastIndex = 0;
  const fromEmail = process.env.SMTP_FROM_EMAIL || smtpUser;

  // Support contact shown in every email: Admin → Settings → Customer Support 1 / 2
  const supportEmail = EMAIL_RE.test(site.tagline) ? site.tagline : process.env.SUPPORT_EMAIL || fromEmail;
  const brand: Brand = {
    name: siteName,
    supportEmail,
    supportPhone: site.phone && !EMAIL_RE.test(site.phone) ? site.phone : '',
    logoUrl: await emailLogoUrl(siteName),
  };

  const html = renderEmailTemplate(type, recipientName, data, subject, brand).replace(OLD_BRAND, escHtml(siteName));
  const plainText = stripHtml(html);

  // 1. Try sending directly via Nodemailer SMTP
  try {
    const isSecure = smtpPort === 465 || process.env.SMTP_SECURE === 'true';
    const transporter = nodemailer.createTransport({
      host: smtpHost,
      port: smtpPort,
      secure: isSecure,
      auth: {
        user: smtpUser,
        pass: smtpPass,
      },
      tls: {
        rejectUnauthorized: false
      }
    });

    const info = await transporter.sendMail({
      from: `"${fromName}" <${fromEmail}>`,
      to,
      subject,
      html,
      text: plainText,
      replyTo: supportEmail
    });

    console.log(`[Email Dispatcher - Nodemailer] Sent '${type}' to ${to} (ID: ${info.messageId})`);
    return { success: true, messageId: info.messageId };
  } catch (smtpErr: any) {
    console.warn(`[Email Dispatcher - SMTP Failed]: ${smtpErr.message}. Attempting PHP mailer bridge...`);
  }

  // 2. Fallback: PHP Mailer Bridge on Hostinger (executes includes/sendmail.php directly)
  try {
    const bridgeUrl = process.env.PHP_MAILER_URL || 'https://app.emmmar.com/includes/api-mailer.php';
    const cronSecret = process.env.CRON_SECRET || 'emmmar_cron_secret_token_998877';

    const res = await fetch(bridgeUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${cronSecret}`
      },
      body: JSON.stringify({
        secret: cronSecret,
        to,
        firstname: recipientName,
        subject,
        type,
        message: data
      })
    });

    if (res.ok) {
      const bridgeData = await res.json();
      console.log(`[Email Dispatcher - PHP Bridge] Dispatched '${type}' to ${to}`, bridgeData);
      return { success: true, messageId: `php_${Date.now()}` };
    } else {
      const errText = await res.text();
      console.error(`[Email Dispatcher - PHP Bridge Error]: ${res.status} ${errText}`);
    }
  } catch (bridgeErr: any) {
    console.error(`[Email Dispatcher - PHP Bridge Exception]:`, bridgeErr.message);
  }

  return { success: false };
}

function stripHtml(html: string): string {
  return html
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|tr|h1|h2)>/gi, '\n')
    .replace(/<[^>]*>?/gm, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&mdash;/g, '—')
    .replace(/&copy;/g, '©')
    .replace(/[ \t]+/g, ' ')
    .replace(/\s*\n\s*/g, '\n')
    .trim();
}


/* ------------------------------------------------------------------ */
/* Brand email layout — orange #FF6300 + white, same as the website.  */
/* Orange header band (logo, label, title) over a white card.          */
/* Table layout + inline styles so Gmail, Outlook and Apple Mail agree. */
/* ------------------------------------------------------------------ */

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

type Brand = { name: string; supportEmail: string; supportPhone: string; logoUrl: string | null };

const C = {
  brand: '#FF6300',
  brandDark: '#E55800',
  brandDeep: '#BF4700', // orange text on white (readable at small sizes)
  brandSoft: '#FFF4EC',
  brandTint: '#FFE6D4',
  brandLine: '#FFD9BF',
  ink: '#18181B',
  text: '#3F3F46',
  muted: '#71717A',
  line: '#F0E6DE',
  page: '#FFF8F3',
  white: '#FFFFFF',
  green: '#15803D',
  greenBg: '#F0FDF4',
  amber: '#B45309',
  amberBg: '#FFFBEB',
  red: '#B91C1C',
  redBg: '#FEF2F2',
};
const FONT = `-apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif`;
const MONO = `'SFMono-Regular', Menlo, Consolas, 'Courier New', monospace`;

const appUrl = () => (process.env.NEXT_PUBLIC_APP_URL || 'https://logtek.site').replace(/\/+$/, '');

/** The uploaded dark-mode logo (Admin → Settings → Branding) when there is one, else the built-in Trendeve logo. */
async function emailLogoUrl(siteName: string): Promise<string | null> {
  try {
    const api = (process.env.NEXT_PUBLIC_API_URL || '').replace(/\/+$/, '');
    if (api) {
      const { logoVersions } = await import('@/lib/branding');
      const v: any = await logoVersions();
      if (v?.dark) return `${api}/api/public/branding/logo/dark?v=${v.dark}`;
    }
  } catch {
    /* fall through to the default */
  }
  // The built-in image says "Trendeve" — don't show it if the site has been renamed
  return siteName.toLowerCase() === 'trendeve' ? `${appUrl()}/brand/trendeve-logo-dark.png` : null;
}

/** User text → safe HTML (keeps line breaks) */
const textToHtml = (s: any) => escHtml(String(s ?? '')).replace(/\r?\n/g, '<br>');
/** Admin-written message: keep it if it is already HTML, otherwise treat as text */
const adminHtml = (s: any) => (/<\/?[a-z][\s\S]*>/i.test(String(s ?? '')) ? String(s) : textToHtml(s));
const naira = (n: any) => `&#8358;${Number(n || 0).toLocaleString('en-NG', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

const hello = (name: string) =>
  `<p style="margin:0 0 16px;font-family:${FONT};font-size:16px;line-height:1.5;font-weight:700;color:${C.ink};">Hi ${escHtml(name || 'there')},</p>`;
const para = (t: string) => `<p style="margin:0 0 14px;font-family:${FONT};font-size:15px;line-height:1.7;color:${C.text};">${t}</p>`;
const small = (t: string) => `<p style="margin:16px 0 0;font-family:${FONT};font-size:13px;line-height:1.6;color:${C.muted};">${t}</p>`;

/** Bulletproof orange button (VML fallback keeps the shape in Outlook) */
const button = (href: string, label: string) => `
  <table role="presentation" cellpadding="0" cellspacing="0" border="0" style="margin:26px 0 6px;">
    <tr><td align="center" bgcolor="${C.brand}" style="border-radius:999px;background:${C.brand};box-shadow:0 8px 20px -8px rgba(255,99,0,0.55);">
      <!--[if mso]><v:roundrect xmlns:v="urn:schemas-microsoft-com:vml" href="${href}" style="height:48px;v-text-anchor:middle;width:240px;" arcsize="50%" stroke="f" fillcolor="${C.brand}"><center style="color:${C.white};font-family:Arial,sans-serif;font-size:15px;font-weight:bold;">${label}</center></v:roundrect><![endif]-->
      <!--[if !mso]><!-- --><a href="${href}" target="_blank" style="display:inline-block;padding:15px 32px;font-family:${FONT};font-size:15px;line-height:18px;font-weight:700;color:${C.white};text-decoration:none;border-radius:999px;">${label}&nbsp;&nbsp;&rarr;</a><!--<![endif]-->
    </td></tr>
  </table>`;

/** Big one-time code: each digit in its own white tile on a soft orange panel */
const codeBox = (label: string, code: any) => {
  const chars = escHtml(String(code ?? '')).split('');
  const tiles = chars
    .map(
      (ch) =>
        `<td style="padding:0 3px;"><div style="width:40px;height:52px;line-height:52px;text-align:center;background:${C.white};border:1px solid ${C.brandLine};border-radius:10px;font-family:${MONO};font-size:26px;font-weight:800;color:${C.ink};">${ch}</div></td>`
    )
    .join('');
  return `
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin:22px 0;">
    <tr><td align="center" style="background:${C.brandSoft};border:1px dashed ${C.brand};border-radius:18px;padding:22px 10px;">
      <div style="font-family:${FONT};font-size:11px;font-weight:800;letter-spacing:1.6px;text-transform:uppercase;color:${C.brandDeep};margin-bottom:14px;">${label}</div>
      ${
        chars.length && chars.length <= 8
          ? `<table role="presentation" cellpadding="0" cellspacing="0" border="0"><tr>${tiles}</tr></table>`
          : `<div style="font-family:${MONO};font-size:30px;line-height:1.2;font-weight:800;letter-spacing:6px;color:${C.ink};word-break:break-all;">${chars.join('')}</div>`
      }
    </td></tr>
  </table>`;
};

/** Label / value rows (receipt style) */
const detailRows = (rows: [string, string][]) => `
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin:20px 0;border:1px solid ${C.line};border-radius:16px;border-collapse:separate;overflow:hidden;">
    ${rows
      .map(
        ([k, v], i) => `
    <tr>
      <td style="padding:14px 18px;${i ? `border-top:1px solid ${C.line};` : ''}background:${i % 2 ? C.white : C.page};font-family:${FONT};font-size:13px;color:${C.muted};white-space:nowrap;vertical-align:top;">${k}</td>
      <td align="right" style="padding:14px 18px;${i ? `border-top:1px solid ${C.line};` : ''}background:${i % 2 ? C.white : C.page};font-family:${FONT};font-size:14px;font-weight:700;color:${C.ink};">${v}</td>
    </tr>`
      )
      .join('')}
  </table>`;

/** Numbered steps: orange circle, title, caption */
const steps = (items: [string, string][]) => `
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin:22px 0;">
    ${items
      .map(
        ([title, sub], i) => `
    <tr>
      <td width="40" style="padding:0 0 ${i < items.length - 1 ? '16px' : '0'};vertical-align:top;">
        <div style="width:30px;height:30px;line-height:30px;border-radius:999px;background:${C.brand};color:${C.white};text-align:center;font-family:${FONT};font-size:13px;font-weight:800;">${i + 1}</div>
      </td>
      <td style="padding:3px 0 ${i < items.length - 1 ? '16px' : '0'} 8px;font-family:${FONT};vertical-align:top;">
        <div style="font-size:15px;font-weight:700;color:${C.ink};">${title}</div>
        <div style="font-size:13px;line-height:1.5;color:${C.muted};margin-top:2px;">${sub}</div>
      </td>
    </tr>`
      )
      .join('')}
  </table>`;

/** Coloured note — tone: info (orange), success (green), warn (amber), danger (red) */
const note = (html: string, tone: 'info' | 'success' | 'warn' | 'danger' = 'info') => {
  const t = {
    info: [C.brandSoft, C.brand, C.text],
    success: [C.greenBg, C.green, C.green],
    warn: [C.amberBg, C.amber, C.amber],
    danger: [C.redBg, C.red, C.red],
  }[tone];
  return `
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin:18px 0;">
    <tr><td style="background:${t[0]};border-left:4px solid ${t[1]};border-radius:12px;padding:15px 18px;font-family:${FONT};font-size:14px;line-height:1.6;color:${t[2]};">${html}</td></tr>
  </table>`;
};

/** Big amount card for money emails */
const amountHero = (label: string, amount: any) => `
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin:4px 0 6px;">
    <tr><td align="center" style="padding:26px 14px;background:${C.brandSoft};border:1px solid ${C.brandLine};border-radius:18px;">
      <div style="display:inline-block;font-family:${FONT};font-size:11px;font-weight:800;letter-spacing:1.4px;text-transform:uppercase;color:${C.green};background:${C.greenBg};border-radius:999px;padding:6px 14px;margin-bottom:12px;">&#10003;&nbsp; ${label}</div>
      <div style="font-family:${FONT};font-size:38px;line-height:1.1;font-weight:800;letter-spacing:-0.8px;color:${C.ink};">${naira(amount)}</div>
    </td></tr>
  </table>`;

type Email = { eyebrow: string; title: string; preheader: string; body: string };

function renderEmailTemplate(type: string, name: string, data: Record<string, any>, subject: string, brand: Brand): string {
  const site = appUrl();
  const datetime = escHtml(String(data.datetime || formatPhpDatetime()));
  const brandName = escHtml(brand.name);
  let e: Email;

  switch (type) {
    case 'emailVerify':
      e = {
        eyebrow: 'Verify your email',
        title: `Welcome to ${brandName}`,
        preheader: `Your ${brand.name} verification code is ${data.verifyToken || data.code}`,
        body: `
          ${hello(name)}
          ${para('Thanks for signing up! Enter this code to activate your account:')}
          ${codeBox('Verification code', data.verifyToken || data.code)}
          ${small('This code expires in 15 minutes. If you didn’t create an account, you can ignore this email.')}`,
      };
      break;

    case 'welcomeMail':
      e = {
        eyebrow: 'Account ready',
        title: `You’re in, welcome to ${brandName}`,
        preheader: `Your ${brand.name} account is ready.`,
        body: `
          ${hello(name)}
          ${para(`Your account <strong style="color:${C.brandDeep};">@${escHtml(String(data.username || ''))}</strong> is verified and ready to go. Here’s how to get started:`)}
          ${steps([
            ['Fund your wallet', 'Card, bank transfer or your own account number'],
            ['Boost your socials', 'Followers, likes &amp; views'],
            ['Buy accounts &amp; numbers', 'Delivered instantly'],
          ])}
          ${button(`${site}/login`, 'Open my dashboard')}`,
      };
      break;

    case 'loginNotify': {
      const rows: [string, string][] = [
        ['Date &amp; time', datetime],
        ['IP address', escHtml(String(data.ip || 'Unknown'))],
      ];
      if (data.device) rows.push(['Device', escHtml(String(data.device))]);
      e = {
        eyebrow: 'Security alert',
        title: 'New sign-in to your account',
        preheader: `New sign-in to your ${brand.name} account.`,
        body: `
          ${hello(name)}
          ${para(`Your ${brandName} account was just signed in to. If this was you, there’s nothing to do.`)}
          ${detailRows(rows)}
          ${note(`<strong>Wasn’t you?</strong> Change your password right away and contact support so we can secure your account.`, 'warn')}
          ${button(`${site}/dashboard/change-password`, 'Change password')}`,
      };
      break;
    }

    case 'forgotPsw':
      e = {
        eyebrow: 'Password reset',
        title: 'Reset your password',
        preheader: `Reset your ${brand.name} password.`,
        body: `
          ${hello(name)}
          ${para('We received a request to reset your password. Tap the button below to choose a new one.')}
          ${button(`${site}/reset-password?token=${encodeURIComponent(String(data.pswToken || ''))}`, 'Reset password')}
          ${small('If you didn’t ask for this, ignore this email — your password stays the same.')}`,
      };
      break;

    case 'transactionPin':
      e = {
        eyebrow: 'Security',
        title: 'Your transaction PIN code',
        preheader: `Your transaction PIN code is ${data.otp || data.pinToken || data.code}`,
        body: `
          ${hello(name)}
          ${para('Use this one-time code to set or reset your transaction PIN.')}
          ${codeBox('One-time code', data.otp || data.pinToken || data.code)}
          ${note('<strong>Keep it private.</strong> The code expires in 15 minutes. We will never ask for your PIN or this code — not even support.', 'warn')}
          ${small('Didn’t request this? Secure your account and contact support right away.')}`,
      };
      break;

    case 'apiKeyCode':
      e = {
        eyebrow: 'API access',
        title: 'Confirm your new API key',
        preheader: `Your ${brand.name} API key code is ${data.code}`,
        body: `
          ${hello(name)}
          ${para('Someone asked to create a new API key for your account. Enter this code to confirm it:')}
          ${codeBox('One-time code', data.code)}
          ${note('<strong>Creating a new key stops your old key from working.</strong> The code expires in 10 minutes. Never share it — anyone with your API key can spend your wallet.', 'warn')}
          ${small('Didn’t request this? Change your password and contact support right away.')}`,
      };
      break;

    case 'deposit':
      e = {
        eyebrow: 'Wallet',
        title: 'Your wallet has been funded',
        preheader: `${String(naira(data.amount)).replace('&#8358;', '₦')} has been added to your wallet.`,
        body: `
          ${hello(name)}
          ${para('Your deposit was successful and your wallet has been credited.')}
          ${amountHero('Credited', data.amount)}
          ${detailRows([
            ['Reference', `<span style="font-family:${MONO};font-size:13px;">${escHtml(String(data.reference || '—'))}</span>`],
            ['New balance', naira(data.balanceAfter)],
            ['Date', datetime],
          ])}
          ${button(`${site}/dashboard`, 'Start ordering')}`,
      };
      break;

    case 'accountVerify': {
      const ok = String(data.status || '').toLowerCase().startsWith('approv');
      e = {
        eyebrow: ok ? 'Verification' : 'Action needed',
        title: ok ? 'You’re verified' : 'Verification not approved',
        preheader: ok ? 'Your identity has been verified.' : 'Your verification needs attention.',
        body: `
          ${hello(name)}
          ${note(textToHtml(data.message || (ok ? 'Your documents have been approved.' : 'Please resubmit your documents.')), ok ? 'success' : 'danger')}
          ${button(`${site}/dashboard`, ok ? 'Go to dashboard' : 'Resubmit documents')}`,
      };
      break;
    }

    case 'accountBlocked':
      e = {
        eyebrow: 'Account notice',
        title: 'Your account has been restricted',
        preheader: `Your ${brand.name} account has been restricted.`,
        body: `
          ${hello(name)}
          ${note(textToHtml(data.message || 'Your account has been temporarily restricted.'), 'danger')}
          ${para('If you think this is a mistake, reply to this email and our team will review it.')}`,
      };
      break;

    case 'contact':
      // Support inbox / ticket replies — user-written text, always escaped
      e = {
        eyebrow: 'Support',
        title: escHtml(subject || 'New message'),
        preheader: String(subject || 'New message'),
        body: `
          ${hello(name)}
          ${note(textToHtml(data.message), 'info')}`,
      };
      break;

    default:
      // adminMail (broadcast), messagetousers, admin → user email
      e = {
        eyebrow: `Message from ${brandName}`,
        title: escHtml(subject || 'A message from us'),
        preheader: String(subject || `Message from ${brand.name}`),
        body: `
          ${hello(name)}
          <div style="font-family:${FONT};font-size:15px;line-height:1.7;color:${C.text};">${adminHtml(data.message)}</div>`,
      };
  }

  return emailLayout(e, brand);
}

function emailLayout({ eyebrow, title, preheader, body }: Email, brand: Brand): string {
  const year = new Date().getFullYear();
  const site = appUrl();
  const nameEsc = escHtml(brand.name);
  // Wordmark fallback: "Trend" white + "eve" light orange tint, on the orange header
  const sp = brand.name.indexOf(' ');
  const [a, b] = sp > 0 ? [brand.name.slice(0, sp), brand.name.slice(sp)] : brand.name.length > 4 ? [brand.name.slice(0, -3), brand.name.slice(-3)] : [brand.name, ''];
  const logo = brand.logoUrl
    ? `<img src="${brand.logoUrl}" alt="${nameEsc}" height="32" style="display:block;height:32px;width:auto;max-width:190px;border:0;outline:none;">`
    : `<span style="font-family:${FONT};font-size:24px;font-weight:800;letter-spacing:-0.5px;color:${C.white};">${escHtml(a)}<span style="color:${C.brandTint};">${escHtml(b)}</span></span>`;

  const contact = [
    `<a href="mailto:${escHtml(brand.supportEmail)}" style="color:${C.brandDeep};font-weight:700;text-decoration:none;">${escHtml(brand.supportEmail)}</a>`,
    brand.supportPhone ? `<a href="tel:${escHtml(brand.supportPhone.replace(/[^\d+]/g, ''))}" style="color:${C.brandDeep};font-weight:700;text-decoration:none;">${escHtml(brand.supportPhone)}</a>` : '',
  ]
    .filter(Boolean)
    .join(`&nbsp;&nbsp;<span style="color:${C.brandLine};">&middot;</span>&nbsp;&nbsp;`);

  return `<!DOCTYPE html>
<html lang="en" xmlns="http://www.w3.org/1999/xhtml" xmlns:v="urn:schemas-microsoft-com:vml" xmlns:o="urn:schemas-microsoft-com:office:office">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="x-apple-disable-message-reformatting">
  <meta name="color-scheme" content="light only">
  <meta name="supported-color-schemes" content="light only">
  <title>${nameEsc}</title>
  <style>
    @media only screen and (max-width: 600px) {
      .card-pad { padding: 28px 22px !important; }
      .side-pad { padding-left: 22px !important; padding-right: 22px !important; }
      .outer-pad { padding: 14px 8px !important; }
      .hero-title { font-size: 24px !important; }
    }
  </style>
</head>
<body style="margin:0;padding:0;background:${C.page};-webkit-text-size-adjust:100%;">
  <div style="display:none;max-height:0;overflow:hidden;opacity:0;color:transparent;">${escHtml(preheader)}&#8203;&nbsp;&#8203;&nbsp;&#8203;&nbsp;</div>
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background:${C.page};">
    <tr><td align="center" class="outer-pad" style="padding:36px 16px;">
      <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="max-width:580px;">

        <!-- card -->
        <tr><td style="background:${C.white};border:1px solid ${C.brandTint};border-radius:24px;overflow:hidden;box-shadow:0 18px 40px -24px rgba(255,99,0,0.35);">
          <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">

            <!-- orange header: logo, label, title -->
            <tr><td class="side-pad" bgcolor="${C.brand}" style="background:${C.brand};background-image:linear-gradient(135deg,${C.brand} 0%,#FF8333 100%);border-radius:23px 23px 0 0;padding:28px 36px 34px;">
              <a href="${site}" target="_blank" style="text-decoration:none;">${logo}</a>
              <div style="margin-top:30px;">
                <span style="display:inline-block;font-family:${FONT};font-size:11px;font-weight:800;letter-spacing:1.6px;text-transform:uppercase;color:${C.brand};background:${C.white};border-radius:999px;padding:6px 12px;">${eyebrow}</span>
              </div>
              <h1 class="hero-title" style="margin:14px 0 0;font-family:${FONT};font-size:28px;line-height:1.25;font-weight:800;letter-spacing:-0.5px;color:${C.white};">${title}</h1>
            </td></tr>

            <!-- body -->
            <tr><td class="card-pad" style="padding:34px 36px 30px;">
              ${body}
            </td></tr>

            <!-- help -->
            <tr><td class="side-pad" style="padding:0 36px 34px;">
              <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">
                <tr><td style="background:${C.brandSoft};border-radius:16px;padding:18px 20px;font-family:${FONT};font-size:13px;line-height:1.7;color:${C.text};">
                  <strong style="color:${C.ink};font-size:14px;">Need help?</strong><br>
                  Reply to this email or reach us at ${contact}
                </td></tr>
              </table>
            </td></tr>

          </table>
        </td></tr>

        <!-- footer -->
        <tr><td align="center" class="side-pad" style="padding:24px 36px 8px;font-family:${FONT};font-size:12px;line-height:1.8;color:${C.muted};">
          <span style="color:${C.ink};font-weight:700;">&#128274; Never share your password, PIN or codes.</span><br>
          ${nameEsc} staff will never ask for them.<br>
          <span style="display:inline-block;margin-top:8px;">
            <a href="${site}" style="color:${C.brandDeep};font-weight:700;text-decoration:none;">Website</a>
            &nbsp;&middot;&nbsp;
            <a href="${site}/privacy" style="color:${C.muted};text-decoration:underline;">Privacy</a>
            &nbsp;&middot;&nbsp;
            <a href="${site}/terms" style="color:${C.muted};text-decoration:underline;">Terms</a>
          </span><br>
          &copy; ${year} ${nameEsc}. All rights reserved.
        </td></tr>

      </table>
    </td></tr>
  </table>
</body>
</html>`;
}
