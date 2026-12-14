import crypto from 'crypto';
import nodemailer from 'nodemailer';
import { execute, query } from '@/lib/db';

/* ------------------------------------------------------------------ */
/* Outgoing email (SMTP) settings — edited in Admin → Settings → Email */
/*                                                                     */
/* Stored in app_settings. The password is encrypted at rest           */
/* (AES-256-GCM, key derived from JWT_SECRET) and never sent back to   */
/* the browser. Any field not set in the dashboard falls back to the   */
/* SMTP_* variables in .env, so existing installs keep working.        */
/* ------------------------------------------------------------------ */

const K = {
  host: 'smtp_host',
  port: 'smtp_port',
  user: 'smtp_user',
  pass: 'smtp_pass',
  fromName: 'smtp_from_name',
  fromEmail: 'smtp_from_email',
} as const;

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const HOST_RE = /^[A-Za-z0-9.-]+$/;
const esc = (v: string) => v.replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch]!);

let ensured = false;
async function ensureTable() {
  if (ensured) return;
  await execute(`CREATE TABLE IF NOT EXISTS \`app_settings\` (
    \`k\` VARCHAR(60) PRIMARY KEY,
    \`v\` TEXT NOT NULL,
    \`updated_at\` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
  try {
    await execute(`ALTER TABLE app_settings MODIFY \`v\` TEXT NOT NULL`);
  } catch {
    /* already TEXT */
  }
  ensured = true;
}

const encKey = () => {
  const secret = process.env.JWT_SECRET || '';
  if (secret.length < 16) throw new Error('JWT_SECRET must be set on the server to store the email password securely.');
  return crypto.createHash('sha256').update(`smtp-settings:${secret}`).digest();
};

function seal(plain: string): string {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', encKey(), iv);
  const body = Buffer.concat([c.update(plain, 'utf8'), c.final()]);
  return `v1:${iv.toString('base64')}:${c.getAuthTag().toString('base64')}:${body.toString('base64')}`;
}

function unseal(stored: string): string {
  if (!stored) return '';
  const [v, iv, tag, body] = stored.split(':');
  if (v !== 'v1' || !iv || !tag || !body) return '';
  try {
    const d = crypto.createDecipheriv('aes-256-gcm', encKey(), Buffer.from(iv, 'base64'));
    d.setAuthTag(Buffer.from(tag, 'base64'));
    return Buffer.concat([d.update(Buffer.from(body, 'base64')), d.final()]).toString('utf8');
  } catch {
    console.error('[SMTP] Could not decrypt the stored password (was JWT_SECRET changed?). Re-enter it in Admin → Settings → Email.');
    return '';
  }
}

export type SmtpConfig = {
  host: string;
  port: number;
  user: string;
  pass: string;
  fromName: string;
  fromEmail: string;
  /** true when every value comes from .env (nothing saved in the dashboard yet) */
  fromEnv: boolean;
  /** where the password comes from */
  passSource: 'dashboard' | 'env' | 'none';
};

async function readStored(): Promise<Record<string, string>> {
  await ensureTable();
  const rows = await query<any>(`SELECT k, v FROM app_settings WHERE k LIKE 'smtp\\_%'`);
  return Object.fromEntries(rows.map((r: any) => [r.k, String(r.v ?? '')]));
}

/** Settings used to send mail: dashboard values first, then .env */
export async function getSmtpConfig(): Promise<SmtpConfig> {
  let s: Record<string, string> = {};
  try {
    s = await readStored();
  } catch (err) {
    console.error('[SMTP] Could not read settings, using .env', err);
  }
  const pick = (k: string, env?: string) => (s[k] ? s[k] : (env || '').trim());
  const user = pick(K.user, process.env.SMTP_USER);
  const pass = s[K.pass] ? unseal(s[K.pass]) : process.env.SMTP_PASS || '';
  return {
    host: pick(K.host, process.env.SMTP_HOST),
    port: Number(pick(K.port, process.env.SMTP_PORT)) || 587,
    user,
    pass,
    fromName: pick(K.fromName, process.env.SMTP_FROM_NAME),
    fromEmail: pick(K.fromEmail, process.env.SMTP_FROM_EMAIL) || user,
    fromEnv: !Object.values(K).some((k) => s[k]),
    passSource: s[K.pass] ? 'dashboard' : process.env.SMTP_PASS ? 'env' : 'none',
  };
}

/** What the admin page may see — the password is never returned */
export async function getSmtpPublicSettings() {
  const c = await getSmtpConfig();
  return {
    host: c.host,
    port: c.port,
    user: c.user,
    fromName: c.fromName,
    fromEmail: c.fromEmail,
    passwordSet: !!c.pass,
    passwordInDashboard: c.passSource === 'dashboard',
    fromEnv: c.fromEnv,
    ready: !!(c.host && c.user && c.pass),
  };
}

/**
 * Save settings. `password`: a non-empty string replaces the stored one, empty keeps it,
 * `clearPassword: true` removes it (then .env SMTP_PASS is used, if any).
 */
export async function saveSmtpSettings(input: any) {
  await ensureTable();
  const str = (v: any) => (typeof v === 'string' ? v.trim() : '');

  const host = str(input.host).toLowerCase();
  if (!host || !HOST_RE.test(host)) throw new Error('Enter the SMTP server, e.g. smtp.hostinger.com.');

  const port = Number(input.port);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Enter a valid port (usually 587 or 465).');

  const user = str(input.user);
  if (!user) throw new Error('Enter the SMTP username (usually your full email address).');

  const fromEmail = str(input.fromEmail) || user;
  if (!EMAIL_RE.test(fromEmail)) throw new Error('Enter a valid “From” email address.');

  const fromName = str(input.fromName).slice(0, 80);

  const rows: [string, string][] = [
    [K.host, host],
    [K.port, String(port)],
    [K.user, user],
    [K.fromName, fromName],
    [K.fromEmail, fromEmail],
  ];
  const newPass = typeof input.password === 'string' ? input.password : '';
  if (input.clearPassword) rows.push([K.pass, '']);
  else if (newPass) rows.push([K.pass, seal(newPass)]);

  for (const [k, v] of rows) {
    await execute(`INSERT INTO app_settings (k, v) VALUES (?, ?) ON DUPLICATE KEY UPDATE v = VALUES(v)`, [k, v]);
  }
  return getSmtpPublicSettings();
}

/** Nodemailer transport for the current settings (SSL on 465, STARTTLS otherwise) */
export function smtpTransport(c: SmtpConfig) {
  return nodemailer.createTransport({
    host: c.host,
    port: c.port,
    secure: c.port === 465 || process.env.SMTP_SECURE === 'true',
    auth: { user: c.user, pass: c.pass },
    connectionTimeout: 15_000,
    greetingTimeout: 15_000,
    socketTimeout: 30_000,
  });
}

/** Log in to the mail server and send a short test message to `to`. */
export async function sendSmtpTest(to: string, siteName: string) {
  if (!EMAIL_RE.test(to)) throw new Error('Enter a valid email address to send the test to.');
  const c = await getSmtpConfig();
  if (!c.host || !c.user || !c.pass) throw new Error('Fill in the server, username and password first, then save.');
  const t = smtpTransport(c);
  try {
    await t.verify();
  } catch (err: any) {
    throw new Error(`Could not log in to ${c.host}:${c.port} — ${err?.response || err?.message || 'connection failed'}`);
  }
  const from = `"${(c.fromName || siteName).replace(/"/g, '')}" <${c.fromEmail}>`;
  await t.sendMail({
    from,
    to,
    subject: `Test email from ${siteName}`,
    text: `Your email settings work. This test was sent from ${c.host}:${c.port} as ${c.fromEmail}.`,
    html: `<p style="font-family:Arial,sans-serif;font-size:15px;color:#18181B;">Your email settings work ✅</p>
           <p style="font-family:Arial,sans-serif;font-size:13px;color:#71717A;">Sent from <b>${esc(c.host)}:${c.port}</b> as <b>${esc(c.fromEmail)}</b>.</p>`,
  });
  return { from, to };
}
