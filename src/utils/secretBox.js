const crypto = require('crypto');
const { jwtSecret } = require('../config/env');

// Encrypts values that must be read back later (such as authenticator keys), so a copy of the database is not enough
// to use them. The key comes from DATA_ENCRYPTION_KEY, or from JWT_SECRET when that is not set.
const derive = (secret) => crypto.createHash('sha256').update(`data:${secret}`).digest();
const key = () => derive(process.env.DATA_ENCRYPTION_KEY || jwtSecret);
// Reading also tries the JWT_SECRET key, so adding DATA_ENCRYPTION_KEY later does not lock away what is already stored.
const readKeys = () => [process.env.DATA_ENCRYPTION_KEY, jwtSecret].filter(Boolean).map(derive);

function seal(plain) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key(), iv);
  const data = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), data]).toString('base64');
}

function open(sealed) {
  const raw = Buffer.from(sealed, 'base64');
  let failure;
  for (const k of readKeys()) {
    try {
      const decipher = crypto.createDecipheriv('aes-256-gcm', k, raw.subarray(0, 12));
      decipher.setAuthTag(raw.subarray(12, 28));
      return Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]).toString('utf8');
    } catch (err) {
      failure = err;
    }
  }
  throw failure;
}

// For database fields. The marker tells an encrypted value from one saved before encryption was added.
const MARK = 'enc1:';
const protect = (value) => (typeof value !== 'string' || value === '' || value.startsWith(MARK) ? value : MARK + seal(value.trim()));

function reveal(value) {
  if (typeof value !== 'string' || !value.startsWith(MARK)) return value;
  try {
    return open(value.slice(MARK.length));
  } catch {
    console.error('A stored value cannot be decrypted. Check DATA_ENCRYPTION_KEY and JWT_SECRET.');
    return '(cannot be read)';
  }
}

// Schema settings for a field that is stored encrypted and read back as normal text.
const encrypted = { type: String, set: protect, get: reveal };

module.exports = { seal, open, protect, reveal, encrypted };
