const crypto = require('crypto');
const User = require('../models/User');
const HttpError = require('../utils/httpError');
const { webUrl } = require('../config/env');
const emails = require('./emails');

const DAY = 24 * 60 * 60 * 1000;

// On when email can actually be sent, so nobody is locked out by a server with no mail set up.
// REQUIRE_VERIFIED_EMAIL=true or false overrides that.
function verificationRequired() {
  const setting = process.env.REQUIRE_VERIFIED_EMAIL;
  if (setting === 'true' || setting === 'false') return setting === 'true';
  return Boolean(process.env.BREVO_API_KEY || process.env.SMTP_HOST);
}

async function sendVerification(user) {
  const token = crypto.randomBytes(32).toString('hex');
  await User.updateOne({ _id: user._id }, { $set: { verifyTokenHash: crypto.createHash('sha256').update(token).digest('hex'), verifyExpires: new Date(Date.now() + DAY) } });
  emails.verifyEmail(user, `${webUrl}/verify-email?token=${token}`);
}

function assertVerifiedEmail(user, action) {
  if (verificationRequired() && !user.emailVerifiedAt) {
    throw new HttpError(403, `Please confirm your email address before you ${action}. Open My account to send the link again`);
  }
}

module.exports = { sendVerification, verificationRequired, assertVerifiedEmail, DAY };
