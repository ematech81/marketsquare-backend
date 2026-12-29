const crypto = require('crypto');
const User = require('../models/User');
const HttpError = require('../utils/httpError');
const { open } = require('../utils/secretBox');
const { matchStep } = require('../utils/totp');

const MAX_TRIES = 5;
const LOCK_MS = 15 * 60 * 1000;

const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');
const clean = (code) => String(code).replace(/[\s-]/g, '').toLowerCase();

// Ten one-time codes for the day the phone is lost. Only their hashes are kept.
function newBackupCodes() {
  const codes = Array.from({ length: 10 }, () => crypto.randomBytes(5).toString('hex'));
  return { codes: codes.map((c) => `${c.slice(0, 5)}-${c.slice(5)}`), hashes: codes.map(sha256) };
}

// Accepts the current authenticator code (once) or an unused backup code. Wrong answers are counted on the account
// before they are checked, so sending many at once does not get extra guesses.
async function checkSecondFactor(userId, code) {
  const now = new Date();
  const user = await User.findOneAndUpdate(
    { _id: userId, $or: [{ totpLockedUntil: null }, { totpLockedUntil: { $lte: now } }] },
    { $inc: { totpFails: 1 } },
    { new: true }
  ).select('+totpSecret +totpFails +backupCodes');
  if (!user) throw new HttpError(429, 'Too many wrong codes. Wait 15 minutes and try again');
  if (user.totpFails > MAX_TRIES) {
    await User.updateOne({ _id: userId }, { $set: { totpLockedUntil: new Date(Date.now() + LOCK_MS), totpFails: 0 } });
    throw new HttpError(429, 'Too many wrong codes. Wait 15 minutes and try again');
  }

  const given = clean(code);
  let ok = false;
  if (/^\d{6}$/.test(given) && user.totpSecret) {
    const step = matchStep(open(user.totpSecret), given);
    // A code that has been used cannot be used again.
    if (step !== null) ok = (await User.updateOne({ _id: userId, $or: [{ totpLastStep: null }, { totpLastStep: { $lt: step } }] }, { $set: { totpLastStep: step } })).modifiedCount === 1;
  } else if (/^[a-f\d]{10}$/.test(given)) {
    ok = (await User.updateOne({ _id: userId, backupCodes: sha256(given) }, { $pull: { backupCodes: sha256(given) } })).modifiedCount === 1;
  }
  if (!ok) throw new HttpError(401, 'That code is not right');
  await User.updateOne({ _id: userId }, { $set: { totpFails: 0 }, $unset: { totpLockedUntil: 1 } });
}

const TURN_OFF = { $set: { totpEnabled: false, totpFails: 0 }, $unset: { totpSecret: 1, totpLastStep: 1, totpLockedUntil: 1, backupCodes: 1 } };

module.exports = { checkSecondFactor, newBackupCodes, TURN_OFF };
