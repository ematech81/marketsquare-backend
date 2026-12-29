const crypto = require('crypto');
const { jwtSecret } = require('../config/env');

// Encrypts values that must be read back later (such as authenticator keys), so a copy of the database is not enough
// to use them. The key comes from DATA_ENCRYPTION_KEY, or from JWT_SECRET when that is not set.
const key = () => crypto.createHash('sha256').update(`data:${process.env.DATA_ENCRYPTION_KEY || jwtSecret}`).digest();

function seal(plain) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key(), iv);
  const data = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), data]).toString('base64');
}

function open(sealed) {
  const raw = Buffer.from(sealed, 'base64');
  const decipher = crypto.createDecipheriv('aes-256-gcm', key(), raw.subarray(0, 12));
  decipher.setAuthTag(raw.subarray(12, 28));
  return Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]).toString('utf8');
}

module.exports = { seal, open };
