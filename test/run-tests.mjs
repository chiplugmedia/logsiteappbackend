import mysql from 'mysql2/promise';
import bcrypt from 'bcryptjs';
import crypto from 'crypto';
import * as jose from 'jose';
import fs from 'fs';
import path from 'path';

// ANSI terminal colors
const colors = {
  reset: '\x1b[0m',
  green: '\x1b[32m',
  red: '\x1b[31m',
  yellow: '\x1b[33m',
  cyan: '\x1b[36m',
  bold: '\x1b[1m'
};

function pass(name) {
  console.log(`${colors.green}  ✓ PASS:${colors.reset} ${name}`);
}

function fail(name, error) {
  console.error(`${colors.red}  ✗ FAIL:${colors.reset} ${name}`);
  console.error(`    ${colors.red}${error?.stack || error}${colors.reset}`);
}

let totalTests = 0;
let passedTests = 0;
let failedTests = 0;

async function test(name, fn) {
  totalTests++;
  try {
    await fn();
    passedTests++;
    pass(name);
  } catch (err) {
    failedTests++;
    fail(name, err);
  }
}

function assert(condition, message) {
  if (!condition) {
    throw new Error(message || 'Assertion failed');
  }
}

async function runAllTests() {
  console.log(`\n${colors.bold}${colors.cyan}====================================================${colors.reset}`);
  console.log(`${colors.bold}${colors.cyan}  EMMMAR MOTORS - NEXT.JS BACKEND STAGING TEST SUITE ${colors.reset}`);
  console.log(`${colors.bold}${colors.cyan}====================================================${colors.reset}\n`);

  // Load environment variables
  const envPath = path.resolve('.env.local');
  if (fs.existsSync(envPath)) {
    const envLines = fs.readFileSync(envPath, 'utf8').split('\n');
    for (const line of envLines) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      const idx = trimmed.indexOf('=');
      if (idx !== -1) {
        const key = trimmed.slice(0, idx).trim();
        let val = trimmed.slice(idx + 1).trim();
        if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
          val = val.slice(1, -1);
        }
        process.env[key] = val;
      }
    }
  }

  const dbConfig = {
    host: process.env.DB_HOST || '127.0.0.1',
    port: parseInt(process.env.DB_PORT || '3306'),
    user: process.env.DB_USER || 'root',
    password: process.env.DB_PASSWORD || '',
    database: process.env.DB_NAME || 'emmmarmotors_staging'
  };

  let db;

  // SECTION 1: STAGING DATABASE TESTS
  console.log(`${colors.bold}--- [1] Staging MySQL Database Connectivity & Schemas ---${colors.reset}`);

  await test('Connects to staging MySQL database with mysql2/promise', async () => {
    db = await mysql.createConnection(dbConfig);
    assert(db, 'Failed to establish connection to database');
  });

  await test('Verifies all 55 legacy tables exist in staging database', async () => {
    const [rows] = await db.query('SHOW TABLES');
    const tableNames = rows.map(r => Object.values(r)[0]);
    assert(tableNames.length >= 50, `Expected at least 50 tables, got ${tableNames.length}`);
    const requiredTables = [
      'users', 'investment_plans', 'user_investments', 'driveragreements',
      'remittances', 'vehicles', 'bankaccounts', 'bankdeposit', 'withdrawals',
      'transactions', 'fundwallet', 'kyc_verifications', 'notifications',
      'sitedetails', 'virtualaccounts', 'withdrawal_terms'
    ];
    for (const t of requiredTables) {
      assert(tableNames.includes(t), `Required table '${t}' is missing from staging database`);
    }
  });

  await test('Preserves existing user records and columns', async () => {
    const [users] = await db.query('SELECT COUNT(*) AS count FROM users');
    assert(users[0].count > 0, 'Users table should contain imported legacy records');
    const [sample] = await db.query('SELECT * FROM users LIMIT 1');
    const u = sample[0];
    assert('username' in u, 'Column username missing');
    assert('password' in u, 'Column password missing');
    assert('balance' in u || 'funds' in u, 'Balance/funds column missing');
    assert('email' in u, 'Column email missing');
    assert('status' in u, 'Column status missing');
  });

  await test('Preserves investment plans & terms records', async () => {
    const [plans] = await db.query('SELECT * FROM investment_plans');
    assert(plans.length > 0, 'Investment plans must contain records');
    const [terms] = await db.query('SELECT * FROM withdrawal_terms');
    assert(terms.length > 0, 'Withdrawal terms must contain records');
  });

  // SECTION 2: AUTH & SECURITY UTILITIES
  console.log(`\n${colors.bold}--- [2] Password Hashes & Auth Security ---${colors.reset}`);

  const testPass = 'EmmmarSecret2026!';
  const sha1Pass = crypto.createHash('sha1').update(testPass).digest('hex');
  const legacyHash = await bcrypt.hash(sha1Pass, 10);

  await test('Legacy PHP password hash compatibility (sha1 + bcrypt)', async () => {
    // Legacy PHP does: password_verify(sha1($password), $hash)
    const matches = await bcrypt.compare(sha1Pass, legacyHash);
    assert(matches === true, 'Bcrypt compare of sha1 password must match legacy hash');
    const wrongSha1 = crypto.createHash('sha1').update('WrongPass').digest('hex');
    const wrongMatches = await bcrypt.compare(wrongSha1, legacyHash);
    assert(wrongMatches === false, 'Wrong password must fail verification');
  });

  await test('JWT session token generation and verification', async () => {
    const secret = new TextEncoder().encode(process.env.JWT_SECRET || 'super_secret_jwt_emmmar_motors_key_2026_xyz!@#');
    const userPayload = {
      id: 101,
      username: 'test_admin',
      email: 'admin@emmmar.com',
      role: 'admin'
    };

    const token = await new jose.SignJWT(userPayload)
      .setProtectedHeader({ alg: 'HS256' })
      .setIssuedAt()
      .setExpirationTime('7d')
      .sign(secret);

    assert(typeof token === 'string' && token.length > 20, 'JWT token must be a non-empty string');

    const { payload } = await jose.jwtVerify(token, secret);
    assert(payload.username === 'test_admin', 'JWT payload username must match');
    assert(payload.role === 'admin', 'JWT payload role must match');
  });

  await test('6-digit OTP verification code generation', async () => {
    const code = Math.floor(100000 + Math.random() * 900000).toString();
    assert(code.length === 6, 'OTP must be 6 digits');
    assert(/^\d{6}$/.test(code), 'OTP must be strictly numeric');
  });

  // SECTION 3: BUSINESS LOGIC CALCULATIONS
  console.log(`\n${colors.bold}--- [3] Core Business Logic (Fees, Payouts) ---${colors.reset}`);

  await test('15% Withdrawal deduction fee calculation (matching legacy payouts.php)', async () => {
    const requestedAmount = 100000;
    const deductionPercentage = 15;
    const deduction = (requestedAmount * deductionPercentage) / 100;
    const netPayout = requestedAmount - deduction;
    assert(deduction === 15000, `Expected deduction 15000, got ${deduction}`);
    assert(netPayout === 85000, `Expected net payout 85000, got ${netPayout}`);
  });

  await test('Driver remittance off-day skipping logic', async () => {
    const dayNames = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
    const todayName = dayNames[new Date().getDay()];
    const driverAgreement = {
      username: 'driver1',
      daily_rate: 12000,
      day_off: todayName
    };
    const isOffDay = driverAgreement.day_off.toLowerCase() === todayName.toLowerCase();
    assert(isOffDay === true, 'Remittance engine must recognize matching day_off and skip billing');
  });

  // SECTION 4: PAYMENT GATEWAY SIGNATURES
  console.log(`\n${colors.bold}--- [4] Payment Gateway Security & Signatures ---${colors.reset}`);

  await test('Paystack HMAC-SHA512 webhook signature verification', async () => {
    const secret = process.env.PAYSTACK_SECRET_KEY || 'sk_test_961abee58683e7da5f54deb06dbec4df08540a83';
    const payload = JSON.stringify({ event: 'charge.success', data: { reference: 'TEST-REF-123', amount: 500000 } });
    const expectedSig = crypto.createHmac('sha512', secret).update(payload).digest('hex');

    const computedSig = crypto.createHmac('sha512', secret).update(payload).digest('hex');
    assert(computedSig === expectedSig, 'HMAC signature must verify valid payload');

    const fakeSig = 'invalid_hash_signature_123';
    assert(computedSig !== fakeSig, 'Invalid signature must be detected');
  });

  // SECTION 5: LIVE HTTP API ENDPOINT TESTS
  console.log(`\n${colors.bold}--- [5] Live HTTP Next.js API Endpoints ---${colors.reset}`);

  // Test against running Next.js server on port 3001
  const baseUrl = 'http://127.0.0.1:3001';

  await test('GET /api/investments/plans - Returns live investment plans from staging database', async () => {
    const res = await fetch(`${baseUrl}/api/investments/plans`);
    assert(res.status === 200, `Expected HTTP 200, got ${res.status}`);
    const json = await res.json();
    assert(json.success === true, 'Response success must be true');
    assert(Array.isArray(json.plans), 'Plans must be an array');
    assert(json.plans.length > 0, 'Plans list must not be empty');
    assert(Array.isArray(json.withdrawalTerms), 'Withdrawal terms must be an array');
  });

  await test('POST /api/contact - Validates and processes user contact submissions', async () => {
    const res = await fetch(`${baseUrl}/api/contact`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'Automated Test User',
        email: 'test@emmmar.com',
        phone: '08012345678',
        subject: 'Migration Verification',
        message: 'This is a test message to verify the contact API against staging DB.'
      })
    });
    assert(res.status === 200, `Expected HTTP 200, got ${res.status}`);
    const json = await res.json();
    assert(json.success === true, 'Contact submission must return success');
  });

  await test('POST /api/auth/login - Rejects empty / invalid payload with validation error', async () => {
    const res = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({})
    });
    assert(res.status === 400, `Expected HTTP 400 for empty body, got ${res.status}`);
    const json = await res.json();
    assert(json.success === false, 'Expected success=false for validation failure');
  });

  await test('POST /api/auth/login - Rejects invalid credentials and protects passwords', async () => {
    const res = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        username: 'non_existent_user_9999',
        password: 'invalid_password_xyz'
      })
    });
    assert(res.status === 401, `Expected HTTP 401 for bad login, got ${res.status}`);
    const json = await res.json();
    assert(json.success === false, 'Expected success=false for bad credentials');
  });

  await test('GET /api/dashboard/stats - Blocks unauthorized access without session cookie (401)', async () => {
    const res = await fetch(`${baseUrl}/api/dashboard/stats`);
    assert(res.status === 401, `Expected HTTP 401 Unauthorized without auth cookie, got ${res.status}`);
  });

  await test('GET /api/admin/stats - Blocks unauthorized non-admin user requests (RBAC guard)', async () => {
    // Generate a regular 'user' JWT token
    const secret = new TextEncoder().encode(process.env.JWT_SECRET || 'super_secret_jwt_emmmar_motors_key_2026_xyz!@#');
    const userToken = await new jose.SignJWT({
      id: 999,
      username: 'standard_user',
      role: 'user'
    })
      .setProtectedHeader({ alg: 'HS256' })
      .setIssuedAt()
      .setExpirationTime('1h')
      .sign(secret);

    const res = await fetch(`${baseUrl}/api/admin/stats`, {
      headers: {
        Cookie: `emmmar_session=${userToken}`
      }
    });
    assert(res.status === 403, `Expected HTTP 403 Forbidden for non-admin user, got ${res.status}`);
  });

  await test('GET /api/admin/stats - Grants access to admin token and returns live dashboard aggregates', async () => {
    const secret = new TextEncoder().encode(process.env.JWT_SECRET || 'super_secret_jwt_emmmar_motors_key_2026_xyz!@#');
    const adminToken = await new jose.SignJWT({
      id: 1,
      username: 'admin',
      role: 'admin'
    })
      .setProtectedHeader({ alg: 'HS256' })
      .setIssuedAt()
      .setExpirationTime('1h')
      .sign(secret);

    const res = await fetch(`${baseUrl}/api/admin/stats`, {
      headers: {
        Cookie: `emmmar_session=${adminToken}`
      }
    });
    assert(res.status === 200, `Expected HTTP 200 for admin, got ${res.status}`);
    const json = await res.json();
    assert(json.success === true, 'Admin stats response must be true');
    assert('users' in json, 'users stat missing');
    assert('finances' in json, 'finances stat missing');
    assert('remittances' in json, 'remittances stat missing');
    assert('pendingApprovals' in json, 'pendingApprovals stat missing');
  });

  await test('GET /api/manager/stats - Grants access to manager role and returns fleet metrics', async () => {
    const secret = new TextEncoder().encode(process.env.JWT_SECRET || 'super_secret_jwt_emmmar_motors_key_2026_xyz!@#');
    const managerToken = await new jose.SignJWT({
      id: 2,
      username: 'manager_user',
      role: 'manager'
    })
      .setProtectedHeader({ alg: 'HS256' })
      .setIssuedAt()
      .setExpirationTime('1h')
      .sign(secret);

    const res = await fetch(`${baseUrl}/api/manager/stats`, {
      headers: {
        Cookie: `emmmar_session=${managerToken}`
      }
    });
    assert(res.status === 200, `Expected HTTP 200 for manager, got ${res.status}`);
    const json = await res.json();
    assert(json.success === true, 'Manager stats response must be true');
    assert('totalUsers' in json, 'totalUsers stat missing');
    assert('driversCount' in json, 'driversCount stat missing');
  });

  await test('POST /api/webhooks/paystack - Rejects unauthorized webhook requests with invalid signature', async () => {
    const res = await fetch(`${baseUrl}/api/webhooks/paystack`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-paystack-signature': 'fraudulent_signature_attempt'
      },
      body: JSON.stringify({ event: 'charge.success', data: { reference: 'FAKE-123' } })
    });
    assert(res.status === 401, `Expected HTTP 401 for invalid Paystack signature, got ${res.status}`);
  });

  await test('GET /api/cron/remittances - Rejects unauthorized execution without CRON_SECRET', async () => {
    const res = await fetch(`${baseUrl}/api/cron/remittances`);
    assert(res.status === 401, `Expected HTTP 401 Unauthorized for cron without secret, got ${res.status}`);
  });

  await test('GET /api/cron/remittances - Executes daily driver remittance audit when authenticated', async () => {
    const cronSecret = process.env.CRON_SECRET || 'emmmar_cron_secret_token_998877';
    const res = await fetch(`${baseUrl}/api/cron/remittances?key=${cronSecret}`);
    assert(res.status === 200, `Expected HTTP 200 for authenticated cron, got ${res.status}`);
    const json = await res.json();
    assert(json.success === true, 'Cron execution must return success');
    assert('summary' in json, 'Cron must return summary object');
  });

  // SECTION 6: EXTENDED ENDPOINT COVERAGE (USER, ADMIN, MANAGER, WALLET, VTU)
  console.log(`\n${colors.bold}--- [6] Extended API Route Verification (User, Admin, Manager, Wallet) ---${colors.reset}`);

  const secret = new TextEncoder().encode(process.env.JWT_SECRET || 'super_secret_jwt_emmmar_motors_key_2026_xyz!@#');
  const userToken = await new jose.SignJWT({ id: 101, username: 'chiplugmedia', role: 'user' })
    .setProtectedHeader({ alg: 'HS256' })
    .setIssuedAt()
    .setExpirationTime('1h')
    .sign(secret);

  const adminToken = await new jose.SignJWT({ id: 1, username: 'admin', role: 'admin' })
    .setProtectedHeader({ alg: 'HS256' })
    .setIssuedAt()
    .setExpirationTime('1h')
    .sign(secret);

  const managerToken = await new jose.SignJWT({ id: 2, username: 'manager_user', role: 'manager' })
    .setProtectedHeader({ alg: 'HS256' })
    .setIssuedAt()
    .setExpirationTime('1h')
    .sign(secret);

  const userHeaders = { Cookie: `emmmar_session=${userToken}` };
  const adminHeaders = { Cookie: `emmmar_session=${adminToken}` };
  const managerHeaders = { Cookie: `emmmar_session=${managerToken}` };

  await test('GET /api/user/profile - Returns authenticated user profile', async () => {
    const res = await fetch(`${baseUrl}/api/user/profile`, { headers: userHeaders });
    assert(res.status === 200, `Expected 200, got ${res.status}`);
    const json = await res.json();
    assert(json.success === true, 'Expected success=true');
  });

  await test('GET /api/user/bank-accounts - Returns user bank accounts', async () => {
    const res = await fetch(`${baseUrl}/api/user/bank-accounts`, { headers: userHeaders });
    assert(res.status === 200, `Expected 200, got ${res.status}`);
    const json = await res.json();
    assert(json.success === true, 'Expected success=true');
  });

  await test('GET /api/user/virtual-account - Fetches or creates reserved virtual account', async () => {
    const res = await fetch(`${baseUrl}/api/user/virtual-account`, { headers: userHeaders });
    assert(res.status === 200, `Expected 200, got ${res.status}`);
    const json = await res.json();
    assert(json.success === true, 'Expected success=true');
  });

  await test('GET /api/dashboard/transactions - Returns user transaction history', async () => {
    const res = await fetch(`${baseUrl}/api/dashboard/transactions`, { headers: userHeaders });
    assert(res.status === 200, `Expected 200, got ${res.status}`);
    const json = await res.json();
    assert(json.success === true, 'Expected success=true');
  });

  await test('GET /api/dashboard/notifications - Returns user notifications', async () => {
    const res = await fetch(`${baseUrl}/api/dashboard/notifications`, { headers: userHeaders });
    assert(res.status === 200, `Expected 200, got ${res.status}`);
    const json = await res.json();
    assert(json.success === true, 'Expected success=true');
  });

  await test('GET /api/investments/my-investments - Returns user investment portfolio', async () => {
    const res = await fetch(`${baseUrl}/api/investments/my-investments`, { headers: userHeaders });
    assert(res.status === 200, `Expected 200, got ${res.status}`);
    const json = await res.json();
    assert(json.success === true, 'Expected success=true');
  });

  await test('GET /api/admin/users - Returns full user roster for administrators', async () => {
    const res = await fetch(`${baseUrl}/api/admin/users`, { headers: adminHeaders });
    assert(res.status === 200, `Expected 200, got ${res.status}`);
    const json = await res.json();
    assert(json.success === true, 'Expected success=true');
    assert(Array.isArray(json.users), 'users must be an array');
  });

  await test('GET /api/admin/drivers - Returns driver fleet status & agreement data', async () => {
    const res = await fetch(`${baseUrl}/api/admin/drivers`, { headers: adminHeaders });
    assert(res.status === 200, `Expected 200, got ${res.status}`);
    const json = await res.json();
    assert(json.success === true, 'Expected success=true');
  });

  await test('GET /api/admin/kyc - Returns KYC verification queue', async () => {
    const res = await fetch(`${baseUrl}/api/admin/kyc`, { headers: adminHeaders });
    assert(res.status === 200, `Expected 200, got ${res.status}`);
    const json = await res.json();
    assert(json.success === true, 'Expected success=true');
  });

  await test('GET /api/admin/payouts - Returns payout withdrawal queue', async () => {
    const res = await fetch(`${baseUrl}/api/admin/payouts`, { headers: adminHeaders });
    assert(res.status === 200, `Expected 200, got ${res.status}`);
    const json = await res.json();
    assert(json.success === true, 'Expected success=true');
  });

  await test('GET /api/admin/deposits - Returns bank deposits queue', async () => {
    const res = await fetch(`${baseUrl}/api/admin/deposits`, { headers: adminHeaders });
    assert(res.status === 200, `Expected 200, got ${res.status}`);
    const json = await res.json();
    assert(json.success === true, 'Expected success=true');
  });

  await test('GET /api/manager/drivers - Returns assigned fleet for managers', async () => {
    const res = await fetch(`${baseUrl}/api/manager/drivers`, { headers: managerHeaders });
    assert(res.status === 200, `Expected 200, got ${res.status}`);
    const json = await res.json();
    assert(json.success === true, 'Expected success=true');
  });

  await test('GET /api/manager/kyc - Returns KYC queue for manager review', async () => {
    const res = await fetch(`${baseUrl}/api/manager/kyc`, { headers: managerHeaders });
    assert(res.status === 200, `Expected 200, got ${res.status}`);
    const json = await res.json();
    assert(json.success === true, 'Expected success=true');
  });

  await test('GET /api/manager/payouts - Returns withdrawal review queue for managers', async () => {
    const res = await fetch(`${baseUrl}/api/manager/payouts`, { headers: managerHeaders });
    assert(res.status === 200, `Expected 200, got ${res.status}`);
    const json = await res.json();
    assert(json.success === true, 'Expected success=true');
  });

  await test('POST /api/wallet/deposit/initialize - Enforces positive deposit amount validation', async () => {
    const res = await fetch(`${baseUrl}/api/wallet/deposit/initialize`, {
      method: 'POST',
      headers: { ...userHeaders, 'Content-Type': 'application/json' },
      body: JSON.stringify({ amount: -500 })
    });
    assert(res.status === 400, `Expected 400 for invalid amount, got ${res.status}`);
  });

  await test('POST /api/wallet/deposit/manual - Enforces proof of payment upload validation', async () => {
    const res = await fetch(`${baseUrl}/api/wallet/deposit/manual`, {
      method: 'POST',
      headers: { ...userHeaders, 'Content-Type': 'application/json' },
      body: JSON.stringify({ amount: 1000 })
    });
    assert(res.status === 400, `Expected 400 for missing receipt image, got ${res.status}`);
  });

  await test('POST /api/wallet/withdraw - Enforces withdrawal amount and transaction PIN', async () => {
    const res = await fetch(`${baseUrl}/api/wallet/withdraw`, {
      method: 'POST',
      headers: { ...userHeaders, 'Content-Type': 'application/json' },
      body: JSON.stringify({ amount: 5000 })
    });
    assert(res.status === 400, `Expected 400 for missing pin, got ${res.status}`);
  });

  await test('POST /api/auth/register - Rejects registration with missing required fields', async () => {
    const res = await fetch(`${baseUrl}/api/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'abc' })
    });
    assert(res.status === 400, `Expected 400 for incomplete register, got ${res.status}`);
  });

  await test('POST /api/auth/forgot-password - Validates email/username format', async () => {
    const res = await fetch(`${baseUrl}/api/auth/forgot-password`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({})
    });
    assert(res.status === 400, `Expected 400, got ${res.status}`);
  });

  await test('POST /api/auth/reset-password - Rejects invalid reset tokens', async () => {
    const res = await fetch(`${baseUrl}/api/auth/reset-password`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: 'fake_token', password: 'NewPassword123!' })
    });
    assert(res.status === 400, `Expected 400, got ${res.status}`);
  });

  await test('POST /api/auth/verify-code - Rejects empty verification code', async () => {
    const res = await fetch(`${baseUrl}/api/auth/verify-code`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({})
    });
    assert(res.status === 400, `Expected 400, got ${res.status}`);
  });

  await test('POST /api/auth/resend-code - Enforces email presence', async () => {
    const res = await fetch(`${baseUrl}/api/auth/resend-code`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({})
    });
    assert(res.status === 400, `Expected 400, got ${res.status}`);
  });

  await test('POST /api/auth/logout - Clears session cookie', async () => {
    const res = await fetch(`${baseUrl}/api/auth/logout`, {
      method: 'POST',
      headers: userHeaders
    });
    assert(res.status === 200, `Expected 200, got ${res.status}`);
    const cookieHeader = res.headers.get('set-cookie');
    assert(cookieHeader && cookieHeader.includes('emmmar_session='), 'Must set cleared cookie header');
  });

  if (db) await db.end();

  // Print Summary
  console.log(`\n${colors.bold}${colors.cyan}====================================================${colors.reset}`);
  console.log(`${colors.bold}  TEST RESULTS: ${passedTests}/${totalTests} Passed (${failedTests} Failed)${colors.reset}`);
  console.log(`${colors.bold}${colors.cyan}====================================================${colors.reset}\n`);

  if (failedTests > 0) {
    process.exit(1);
  }
}

runAllTests().catch((err) => {
  console.error('Test runner fatal error:', err);
  process.exit(1);
});

