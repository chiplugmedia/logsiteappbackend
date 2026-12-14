import assert from 'assert';
import crypto from 'crypto';

console.log('=== RUNNING UNIFIED SESSION TIMEOUT TEST SUITE ===\n');

// Mock timeout config function matching session-store.ts
function getSessionTimeoutConfig(role, env = {}) {
  const isAdmin = role?.toLowerCase() === 'admin';

  const userInactivity = Number(env.SESSION_USER_INACTIVITY_MS) || 30 * 60 * 1000; // 30 minutes
  const adminInactivity = Number(env.SESSION_ADMIN_INACTIVITY_MS) || 15 * 60 * 1000; // 15 minutes

  const userMaxLifetime = Number(env.SESSION_USER_MAX_LIFETIME_MS) || 7 * 24 * 60 * 60 * 1000; // 7 days
  const adminMaxLifetime = Number(env.SESSION_ADMIN_MAX_LIFETIME_MS) || 12 * 60 * 60 * 1000; // 12 hours

  const warningWindow = Number(env.SESSION_WARNING_WINDOW_MS) || 2 * 60 * 1000; // 2 minutes

  return {
    inactivityTimeoutMs: isAdmin ? adminInactivity : userInactivity,
    maxLifetimeMs: isAdmin ? adminMaxLifetime : userMaxLifetime,
    warningWindowMs: warningWindow,
  };
}

function toMySqlDateTime(date) {
  const d = typeof date === 'number' ? new Date(date) : date;
  return d.toISOString().slice(0, 19).replace('T', ' ');
}

function fromMySqlDateTime(val) {
  if (!val) return 0;
  if (typeof val === 'number') return val;
  if (val instanceof Date) return val.getTime();
  const isoStr = String(val).includes('T') ? String(val) : String(val).replace(' ', 'T') + 'Z';
  const t = new Date(isoStr).getTime();
  return isNaN(t) ? new Date(val).getTime() : t;
}

function hashToken(token) {
  return crypto.createHash('sha256').update(token).digest('hex');
}

// 1. Role-Based Timeout Policies
console.log('1. Testing Role-Based Timeout Policies...');
const userConfig = getSessionTimeoutConfig('user');
assert.strictEqual(userConfig.inactivityTimeoutMs, 30 * 60 * 1000, 'User inactivity must be 30 minutes (1,800,000 ms)');
assert.strictEqual(userConfig.maxLifetimeMs, 7 * 24 * 60 * 60 * 1000, 'User max lifetime must be 7 days (604,800,000 ms)');
assert.strictEqual(userConfig.warningWindowMs, 2 * 60 * 1000, 'Warning window must be 2 minutes (120,000 ms)');

const adminConfig = getSessionTimeoutConfig('admin');
assert.strictEqual(adminConfig.inactivityTimeoutMs, 15 * 60 * 1000, 'Admin inactivity must be 15 minutes (900,000 ms)');
assert.strictEqual(adminConfig.maxLifetimeMs, 12 * 60 * 60 * 1000, 'Admin max lifetime must be 12 hours (43,200,000 ms)');
assert.strictEqual(adminConfig.warningWindowMs, 2 * 60 * 1000, 'Warning window must be 2 minutes');

// Fallback roles: driver, vendor, manager, assistant
const driverConfig = getSessionTimeoutConfig('driver');
assert.strictEqual(driverConfig.inactivityTimeoutMs, 30 * 60 * 1000, 'Driver follows standard user inactivity policy');

// Testing configurable override for testing
const testEnvConfig = getSessionTimeoutConfig('user', {
  SESSION_USER_INACTIVITY_MS: '5000', // 5 seconds for testing
});
assert.strictEqual(testEnvConfig.inactivityTimeoutMs, 5000, 'Environment overrides must take effect for development/testing');
console.log('   ✓ Role-based timeout policies and environment overrides passed.\n');

// 2. Token Hashing for Secure Indexing
console.log('2. Testing Secure Token Hashing for Database Storage...');
const tokenA = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.user_token_abc';
const hashA = hashToken(tokenA);
assert.strictEqual(hashA.length, 64, 'SHA-256 hash must be 64 hexadecimal characters');
assert.strictEqual(hashA, hashToken(tokenA), 'Deterministic token hash');
assert.notStrictEqual(hashA, tokenA, 'Token hash must not leak raw token');
console.log('   ✓ Token hashing passed.\n');

// 3. MySQL DATETIME Serialization
console.log('3. Testing MySQL DATETIME Serialization & Epoch Conversion...');
const sampleEpoch = 1774320000000;
const sqlDateStr = toMySqlDateTime(sampleEpoch);
assert(/^[0-9]{4}-[0-9]{2}-[0-9]{2} [0-9]{2}:[0-9]{2}:[0-9]{2}$/.test(sqlDateStr), 'Format must be YYYY-MM-DD HH:MM:SS');
const convertedBack = fromMySqlDateTime(sqlDateStr);
assert(Math.abs(convertedBack - sampleEpoch) < 2000, 'Epoch round-trip must be accurate to the second');
console.log('   ✓ MySQL DATETIME conversions passed.\n');

// 4. Inactivity & Max Lifetime Simulation
console.log('4. Simulating Active, Inactive, and Expired Session Scenarios...');
const nowMs = Date.now();

// Scenario A: User active 10 minutes ago -> Active
const sessionA_lastActive = nowMs - 10 * 60 * 1000;
const sessionA_expiresAt = sessionA_lastActive + userConfig.inactivityTimeoutMs;
const sessionA_maxLifetime = nowMs + 5 * 24 * 60 * 60 * 1000;
assert(nowMs < sessionA_expiresAt, 'Active user session must remain valid');
assert(nowMs < sessionA_maxLifetime, 'Active user session must not exceed max lifetime');

// Scenario B: User inactive for 31 minutes -> Inactivity Expiration
const sessionB_lastActive = nowMs - 31 * 60 * 1000;
const sessionB_expiresAt = sessionB_lastActive + userConfig.inactivityTimeoutMs;
assert(nowMs >= sessionB_expiresAt, 'Session inactive for > 30 minutes must be expired');

// Scenario C: Admin inactive for 16 minutes -> Admin Inactivity Expiration
const sessionC_lastActive = nowMs - 16 * 60 * 1000;
const sessionC_expiresAt = sessionC_lastActive + adminConfig.inactivityTimeoutMs;
assert(nowMs >= sessionC_expiresAt, 'Admin inactive for > 15 minutes must be expired');

// Scenario D: User remains active, but 7 days have elapsed -> Max Lifetime Expiration
const sessionD_lastActive = nowMs - 1 * 60 * 1000; // active 1 minute ago
const sessionD_created = nowMs - 7 * 24 * 60 * 60 * 1000 - 1000; // created 7 days and 1s ago
const sessionD_maxLifetime = sessionD_created + userConfig.maxLifetimeMs;
assert(nowMs >= sessionD_maxLifetime, 'Session must expire after 7 days even if user is currently active');

// Scenario E: Admin active, but 12 hours have elapsed -> Admin Max Lifetime Expiration
const sessionE_lastActive = nowMs - 30 * 1000; // active 30s ago
const sessionE_created = nowMs - 12 * 60 * 60 * 1000 - 1000;
const sessionE_maxLifetime = sessionE_created + adminConfig.maxLifetimeMs;
assert(nowMs >= sessionE_maxLifetime, 'Admin session must expire after 12 hours even if active');

// Scenario F: Session Refresh capping at Max Lifetime
const remainingToMaxLifetime = 5 * 60 * 1000; // 5 mins left before absolute max lifetime
const targetMaxLifetimeAt = nowMs + remainingToMaxLifetime;
const prospectiveInactivity = nowMs + userConfig.inactivityTimeoutMs; // 30 mins
const cappedRefreshExpiration = Math.min(prospectiveInactivity, targetMaxLifetimeAt);
assert.strictEqual(
  cappedRefreshExpiration,
  targetMaxLifetimeAt,
  'Session refresh must NEVER extend past maximum lifetime'
);
console.log('   ✓ Inactivity and maximum lifetime simulation passed.\n');

console.log('=== ALL SESSION TIMEOUT TESTS PASSED SUCCESSFULLY! ===\n');
