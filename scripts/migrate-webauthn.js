const fs = require('fs');
const path = require('path');
const mysql = require('../node_modules/mysql2/promise');

// Load .env manually if exists
const envPath = path.resolve(__dirname, '../.env');
if (fs.existsSync(envPath)) {
  const envContent = fs.readFileSync(envPath, 'utf8');
  for (const line of envContent.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eqIdx = trimmed.indexOf('=');
    if (eqIdx !== -1) {
      const key = trimmed.slice(0, eqIdx).trim();
      let val = trimmed.slice(eqIdx + 1).trim();
      if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
        val = val.slice(1, -1);
      }
      process.env[key] = val;
    }
  }
}

async function migrate() {
  const conn = await mysql.createConnection({
    host: process.env.DB_HOST || 'localhost',
    port: parseInt(process.env.DB_PORT || '3306'),
    user: process.env.DB_USER || 'chiplug_emmarmotors',
    password: process.env.DB_PASSWORD || 'chiplug_emmarmotors',
    database: process.env.DB_NAME || 'chiplug_emmarmotors'
  });

  console.log('Connected to database. Creating passkey tables...');

  await conn.query(`
    CREATE TABLE IF NOT EXISTS user_passkeys (
      id INT(10) UNSIGNED AUTO_INCREMENT PRIMARY KEY,
      user_id INT(10) UNSIGNED NOT NULL,
      credential_id VARCHAR(255) NOT NULL UNIQUE,
      public_key TEXT NOT NULL,
      counter BIGINT UNSIGNED NOT NULL DEFAULT 0,
      device_name VARCHAR(255) NOT NULL DEFAULT 'Passkey Device',
      transports VARCHAR(255) NULL,
      aaguid VARCHAR(64) NULL,
      created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      last_used_at DATETIME NULL,
      INDEX idx_user_id (user_id),
      INDEX idx_credential_id (credential_id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
  `);

  console.log('Created user_passkeys table.');

  await conn.query(`
    CREATE TABLE IF NOT EXISTS webauthn_challenges (
      id INT(10) UNSIGNED AUTO_INCREMENT PRIMARY KEY,
      challenge VARCHAR(255) NOT NULL UNIQUE,
      user_id INT(10) UNSIGNED NULL,
      type ENUM('registration', 'authentication') NOT NULL,
      expires_at DATETIME NOT NULL,
      created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      INDEX idx_challenge (challenge),
      INDEX idx_expires (expires_at)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
  `);

  console.log('Created webauthn_challenges table.');

  await conn.end();
  console.log('Migration complete!');
}

migrate().catch((err) => {
  console.error('Migration failed:', err);
  process.exit(1);
});
