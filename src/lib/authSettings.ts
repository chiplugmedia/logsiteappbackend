import { execute, queryRow } from '@/lib/db';

/* Sign-up settings controlled from Admin → Settings.
   email_verification_required: '1' (default) = new users must enter the
   6-digit email code; '0' = accounts are active straight away and
   existing unverified users are no longer stopped at login. */

const KEY = 'email_verification_required';

let ensured = false;
async function ensureTable() {
  if (ensured) return;
  await execute(`CREATE TABLE IF NOT EXISTS \`app_settings\` (
    \`k\` VARCHAR(60) PRIMARY KEY,
    \`v\` VARCHAR(255) NOT NULL,
    \`updated_at\` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
  ensured = true;
}

/** On by default — also if the setting can't be read, so a DB hiccup never skips verification */
export async function isEmailVerificationRequired(): Promise<boolean> {
  try {
    await ensureTable();
    const row = await queryRow<any>(`SELECT v FROM app_settings WHERE k = ?`, [KEY]);
    return row ? String(row.v) !== '0' : true;
  } catch (err) {
    console.error('[authSettings] read failed, keeping verification on', err);
    return true;
  }
}

export async function setEmailVerificationRequired(on: unknown): Promise<boolean> {
  if (typeof on !== 'boolean') throw new Error('Send true or false.');
  await ensureTable();
  await execute(`INSERT INTO app_settings (k, v) VALUES (?, ?) ON DUPLICATE KEY UPDATE v = VALUES(v)`, [KEY, on ? '1' : '0']);
  return on;
}
