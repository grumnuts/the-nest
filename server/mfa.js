const crypto = require('crypto');

// Everything here is derived from JWT_SECRET, so changing it makes existing authenticator
// codes stop working. Recovery codes are plain hashes and keep working.
const deriveKey = (purpose) => Buffer.from(crypto.hkdfSync('sha256', process.env.JWT_SECRET, '', `the-nest ${purpose}`, 32));
const encryptionKey = deriveKey('mfa secret');
// Signs the token between the password and code steps. Because it is a separate key,
// that token can never pass as a session, nor a session as that token.
const CHALLENGE_KEY = deriveKey('mfa challenge');

const BASE32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
const STEP_SECONDS = 30;

// Lengths used here are always a multiple of 5 bytes, so no padding is needed
const base32 = (buffer) => {
  const bits = [...buffer].map(byte => byte.toString(2).padStart(8, '0')).join('');
  return bits.match(/.{5}/g).map(chunk => BASE32[parseInt(chunk, 2)]).join('');
};

// RFC 6238 code (SHA-1, 6 digits, 30 seconds — what authenticator apps support)
const totp = (secret, step) => {
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(step));
  const hmac = crypto.createHmac('sha1', secret).update(counter).digest();
  const offset = hmac[hmac.length - 1] & 0xf;
  return String((hmac.readUInt32BE(offset) & 0x7fffffff) % 1000000).padStart(6, '0');
};

const currentStep = () => Math.floor(Date.now() / 1000 / STEP_SECONDS);

// Returns the time step the code belongs to (one step either side is allowed), or null
const matchingStep = (secret, code) => {
  const now = currentStep();
  return [now, now - 1, now + 1].find(step =>
    crypto.timingSafeEqual(Buffer.from(totp(secret, step)), Buffer.from(code))) ?? null;
};

// The user id is authenticated too, so an encrypted secret can't be moved to another user
const encryptSecret = (secret, userId) => {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', encryptionKey, iv).setAAD(Buffer.from(String(userId)));
  const encrypted = Buffer.concat([cipher.update(secret), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), encrypted]).toString('base64');
};

const decryptSecret = (stored, userId) => {
  const data = Buffer.from(stored, 'base64');
  const decipher = crypto.createDecipheriv('aes-256-gcm', encryptionKey, data.subarray(0, 12), { authTagLength: 16 })
    .setAAD(Buffer.from(String(userId)))
    .setAuthTag(data.subarray(12, 28));
  return Buffer.concat([decipher.update(data.subarray(28)), decipher.final()]);
};

// 80 random bits each, so a fast hash is enough
const generateRecoveryCodes = () => Array.from({ length: 10 }, () =>
  base32(crypto.randomBytes(10)).match(/.{4}/g).join('-'));

const hashRecoveryCode = (code) =>
  crypto.createHash('sha256').update(code.toUpperCase().replace(/[^A-Z2-7]/g, '')).digest('hex');

// Check a code from an authenticator app or a recovery code, and use it up so it can't be used again.
// Calls back with 'totp', 'recovery' or null.
const useCode = (db, user, code, callback) => {
  if (!user.mfa_enabled || typeof code !== 'string' || code.length > 40) {
    return callback(null, null);
  }

  const digits = code.replace(/\s/g, '');
  if (!/^\d{6}$/.test(digits)) {
    return db.useMfaRecoveryCode(user.id, hashRecoveryCode(code), (err, changes) => callback(err, changes ? 'recovery' : null));
  }

  let secret;
  try {
    secret = decryptSecret(user.mfa_secret, user.id);
  } catch {
    console.error(`MFA secret for user ${user.id} cannot be decrypted. Was JWT_SECRET changed? A recovery code still works.`);
    return callback(null, null);
  }

  const step = matchingStep(secret, digits);
  if (step === null) {
    return callback(null, null);
  }
  db.useMfaStep(user.id, step, (err, changes) => callback(err, changes ? 'totp' : null));
};

module.exports = {
  CHALLENGE_KEY,
  base32,
  totp,
  currentStep,
  matchingStep,
  encryptSecret,
  decryptSecret,
  generateRecoveryCodes,
  hashRecoveryCode,
  useCode
};
