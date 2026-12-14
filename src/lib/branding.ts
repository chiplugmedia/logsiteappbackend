import { execute, queryRow, query } from '@/lib/db';

/* Site logo (light + dark) and the square icon mark (light + dark),
   uploaded by an admin and stored in the database. */

export type LogoMode = 'light' | 'dark' | 'icon_light' | 'icon_dark';
export const LOGO_MODES: LogoMode[] = ['light', 'dark', 'icon_light', 'icon_dark'];
export const MAX_LOGO_BYTES = 1024 * 1024; // 1 MB
export const MAX_ICON_BYTES = 3 * 1024 * 1024; // 3 MB — icons may be animated PNG/GIF
export const maxBytesFor = (mode: LogoMode) => (mode.startsWith('icon_') ? MAX_ICON_BYTES : MAX_LOGO_BYTES);

/** Only raster formats — SVG can carry scripts, so it is not accepted. */
const SIGNATURES: { mime: string; test: (b: Buffer) => boolean }[] = [
  { mime: 'image/gif', test: (b) => b.length > 6 && (b.toString('ascii', 0, 6) === 'GIF89a' || b.toString('ascii', 0, 6) === 'GIF87a') },
  { mime: 'image/png', test: (b) => b.length > 8 && b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) },
  { mime: 'image/jpeg', test: (b) => b.length > 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff },
  { mime: 'image/webp', test: (b) => b.length > 12 && b.toString('ascii', 0, 4) === 'RIFF' && b.toString('ascii', 8, 12) === 'WEBP' },
];

let ensured = false;
async function ensureTable() {
  if (ensured) return;
  await execute(`CREATE TABLE IF NOT EXISTS \`site_assets\` (
    \`name\` VARCHAR(40) PRIMARY KEY,
    \`mime\` VARCHAR(40) NOT NULL,
    \`data\` MEDIUMBLOB NOT NULL,
    \`updated_at\` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
  ensured = true;
}

export const isLogoMode = (m: unknown): m is LogoMode => LOGO_MODES.includes(m as LogoMode);

/** Versions (timestamps) of the uploaded logos/icons; null = not uploaded */
export async function logoVersions(): Promise<Record<LogoMode, number | null>> {
  await ensureTable();
  const rows = await query<any>(
    `SELECT name, updated_at FROM site_assets WHERE name IN (${LOGO_MODES.map(() => '?').join(',')})`,
    LOGO_MODES.map((m) => `logo_${m}`)
  );
  const out = Object.fromEntries(LOGO_MODES.map((m) => [m, null])) as Record<LogoMode, number | null>;
  for (const r of rows) {
    const mode = String(r.name).slice(5) as LogoMode;
    if (isLogoMode(mode)) out[mode] = new Date(r.updated_at).getTime();
  }
  return out;
}

export async function getLogo(mode: LogoMode): Promise<{ mime: string; data: Buffer } | null> {
  await ensureTable();
  const row = await queryRow<any>(`SELECT mime, data FROM site_assets WHERE name = ?`, [`logo_${mode}`]);
  return row ? { mime: row.mime, data: Buffer.from(row.data) } : null;
}

/** Accepts a base64 data URL; checks the real file type from its bytes. */
export async function saveLogo(mode: LogoMode, dataUrl: unknown) {
  await ensureTable();
  const m = /^data:[\w/+.-]+;base64,([A-Za-z0-9+/=\s]+)$/.exec(String(dataUrl || ''));
  if (!m) throw new Error('Upload a PNG, JPG, WEBP or GIF image.');
  const buf = Buffer.from(m[1], 'base64');
  if (!buf.length) throw new Error('The image is empty.');
  const max = maxBytesFor(mode);
  if (buf.length > max) throw new Error(`The image is too large (max ${max / 1024 / 1024} MB).`);
  const sig = SIGNATURES.find((s) => s.test(buf));
  if (!sig) throw new Error('Only PNG, JPG, WEBP or GIF images are allowed.');
  if (sig.mime === 'image/gif' && !mode.startsWith('icon_')) throw new Error('Use a PNG, JPG or WEBP image for the logo.');
  await execute(
    `INSERT INTO site_assets (name, mime, data) VALUES (?, ?, ?)
       ON DUPLICATE KEY UPDATE mime = VALUES(mime), data = VALUES(data), updated_at = CURRENT_TIMESTAMP`,
    [`logo_${mode}`, sig.mime, buf]
  );
}

export async function removeLogo(mode: LogoMode) {
  await ensureTable();
  await execute(`DELETE FROM site_assets WHERE name = ?`, [`logo_${mode}`]);
}
