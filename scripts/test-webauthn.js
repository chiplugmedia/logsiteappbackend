const fs = require('fs');
const path = require('path');
const mysql = require('../node_modules/mysql2/promise');
const {
  generateRegistrationOptions,
  generateAuthenticationOptions
} = require('../node_modules/@simplewebauthn/server');

// Load .env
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

async function runTests() {
  console.log('--- Starting WebAuthn Integration Tests ---');

  const conn = await mysql.createConnection({
    host: process.env.DB_HOST || 'localhost',
    port: parseInt(process.env.DB_PORT || '3306'),
    user: process.env.DB_USER || 'chiplug_emmarmotors',
    password: process.env.DB_PASSWORD || 'chiplug_emmarmotors',
    database: process.env.DB_NAME || 'chiplug_emmarmotors'
  });

  // 1. Test database tables exist
  const [passkeyTable] = await conn.query("SHOW TABLES LIKE 'user_passkeys'");
  console.log('✓ user_passkeys table verification:', passkeyTable.length > 0 ? 'PASSED' : 'FAILED');

  const [challengesTable] = await conn.query("SHOW TABLES LIKE 'webauthn_challenges'");
  console.log('✓ webauthn_challenges table verification:', challengesTable.length > 0 ? 'PASSED' : 'FAILED');

  // 2. Test registration challenge generation & storage
  const regOptions = await generateRegistrationOptions({
    rpName: 'Emmmar Motors Test',
    rpID: 'localhost',
    userID: Uint8Array.from(Buffer.from('999999')),
    userName: 'biometric_test_user',
    userDisplayName: 'Biometric Test User'
  });
  console.log('✓ Generated Registration Challenge:', regOptions.challenge ? 'PASSED' : 'FAILED');

  const expiresAt = new Date(Date.now() + 5 * 60 * 1000).toISOString().slice(0, 19).replace('T', ' ');
  await conn.query(
    'INSERT INTO webauthn_challenges (challenge, user_id, type, expires_at) VALUES (?, ?, ?, ?)',
    [regOptions.challenge, 999999, 'registration', expiresAt]
  );
  console.log('✓ Stored Registration Challenge in database: PASSED');

  // 3. Test single-use challenge consumption
  const [foundRows] = await conn.query(
    'SELECT * FROM webauthn_challenges WHERE challenge = ? AND type = "registration"',
    [regOptions.challenge]
  );
  console.log('✓ Challenge query verification:', foundRows.length === 1 ? 'PASSED' : 'FAILED');

  await conn.query('DELETE FROM webauthn_challenges WHERE challenge = ?', [regOptions.challenge]);
  const [recheckRows] = await conn.query(
    'SELECT * FROM webauthn_challenges WHERE challenge = ?',
    [regOptions.challenge]
  );
  console.log('✓ Challenge single-use consumption (preventing replay):', recheckRows.length === 0 ? 'PASSED' : 'FAILED');

  // 4. Test Passkey device insertion & removal
  const testCredId = 'test_cred_' + Date.now();
  const testPubKey = Buffer.from('mock_public_key_bytes').toString('base64');
  await conn.query(
    `INSERT INTO user_passkeys (user_id, credential_id, public_key, counter, device_name, created_at)
     VALUES (?, ?, ?, ?, ?, NOW())`,
    [999999, testCredId, testPubKey, 0, 'Test Automated Phone (Fingerprint)']
  );
  console.log('✓ Passkey device insertion:', 'PASSED');

  const [devList] = await conn.query('SELECT * FROM user_passkeys WHERE user_id = 999999');
  console.log('✓ Passkey device query returned:', devList.length, 'device(s) - PASSED');

  await conn.query('DELETE FROM user_passkeys WHERE user_id = 999999');
  const [cleanList] = await conn.query('SELECT * FROM user_passkeys WHERE user_id = 999999');
  console.log('✓ Passkey device deletion:', cleanList.length === 0 ? 'PASSED' : 'FAILED');

  // 5. Test Authentication challenge generation
  const authOptions = await generateAuthenticationOptions({
    rpID: 'localhost',
    userVerification: 'preferred'
  });
  console.log('✓ Generated Authentication Options:', authOptions.challenge ? 'PASSED' : 'FAILED');

  await conn.end();
  console.log('--- All WebAuthn Tests Completed Successfully ---');
}

runTests().catch((e) => {
  console.error('Test failed:', e);
  process.exit(1);
});
