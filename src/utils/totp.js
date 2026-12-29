// Six-digit codes from an authenticator app (RFC 6238: HMAC-SHA1, 30-second steps), as used by Google Authenticator,
// Microsoft Authenticator, Authy and others.
const crypto = require('crypto');

const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

function base32(buffer) {
  const bits = [...buffer].map((b) => b.toString(2).padStart(8, '0')).join('');
  return bits.match(/.{1,5}/g).map((c) => ALPHABET[parseInt(c.padEnd(5, '0'), 2)]).join('');
}

function fromBase32(text) {
  const bits = [...text].map((c) => ALPHABET.indexOf(c).toString(2).padStart(5, '0')).join('');
  return Buffer.from((bits.match(/.{8}/g) ?? []).map((b) => parseInt(b, 2)));
}

const newSecret = () => base32(crypto.randomBytes(20));

function codeAt(secret, step) {
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(step));
  const hmac = crypto.createHmac('sha1', fromBase32(secret)).update(counter).digest();
  const offset = hmac[hmac.length - 1] & 0xf;
  return String((hmac.readUInt32BE(offset) & 0x7fffffff) % 1000000).padStart(6, '0');
}

const stepNow = () => Math.floor(Date.now() / 30000);

// The time step the code belongs to, allowing for a phone clock that is up to 30 seconds out; null when it is wrong.
function matchStep(secret, code) {
  const now = stepNow();
  return [now, now - 1, now + 1].find((step) => crypto.timingSafeEqual(Buffer.from(codeAt(secret, step)), Buffer.from(code))) ?? null;
}

module.exports = { newSecret, codeAt, stepNow, matchStep };
