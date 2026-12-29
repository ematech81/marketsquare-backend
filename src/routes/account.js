// The signed-in person's own account: details, password, email confirmation and the second sign-in step.
const router = require('express').Router();
const bcrypt = require('bcryptjs');
const crypto = require('crypto');
const { z } = require('zod');
const User = require('../models/User');
const validate = require('../middleware/validate');
const { protect } = require('../middleware/auth');
const { authLimiter } = require('../middleware/rateLimit');
const HttpError = require('../utils/httpError');
const fields = require('../utils/fields');
const { signToken } = require('../utils/token');
const { seal, open } = require('../utils/secretBox');
const { newSecret, matchStep } = require('../utils/totp');
const { checkSecondFactor, newBackupCodes, TURN_OFF } = require('../services/twoFactor');
const { sendVerification, DAY } = require('../services/verification');
const { record } = require('../services/audit');
const emails = require('../services/emails');

const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');
const code = z.string().trim().min(6, 'Enter the code').max(20);

async function assertPassword(userId, password) {
  const user = await User.findById(userId).select('+passwordHash');
  if (!(await bcrypt.compare(password, user.passwordHash))) throw new HttpError(403, 'Your current password is not right');
  return user;
}

// The link may be opened on a device that is not signed in, so this needs no session.
router.post('/verify', authLimiter, validate(z.object({ token: z.string().min(20) })), async (req, res) => {
  const user = await User.findOneAndUpdate(
    { verifyTokenHash: sha256(req.body.token), verifyExpires: { $gt: new Date() } },
    { $set: { emailVerifiedAt: new Date() }, $unset: { verifyTokenHash: 1, verifyExpires: 1 } }
  );
  if (!user) throw new HttpError(400, 'This link is not valid or has expired. Sign in and send a new one from My account');
  res.json({ message: 'Your email address is confirmed.' });
});

router.post('/verify/resend', authLimiter, protect, async (req, res) => {
  if (req.user.emailVerifiedAt) return res.json({ message: 'Your email address is already confirmed.' });
  // One link every 5 minutes, so an inbox cannot be flooded.
  const justSent = await User.exists({ _id: req.user._id, verifyExpires: { $gt: new Date(Date.now() + DAY - 5 * 60 * 1000) } });
  if (justSent) throw new HttpError(429, 'We sent you a link a moment ago. Check your inbox, or try again in a few minutes');
  await sendVerification(req.user);
  res.json({ message: `We have sent a link to ${req.user.email}.` });
});

router.patch('/me', protect, validate(z.object({ name: fields.name('Enter your name'), phone: z.string().trim().regex(/^(\+234|0)\d{10}$/, 'Enter a valid Nigerian phone number') })), async (req, res) => {
  req.user.set(req.body);
  await req.user.save();
  res.json({ user: req.user.toPublic() });
});

const passwordSchema = z.object({
  currentPassword: z.string().min(1, 'Enter your current password'),
  newPassword: z
    .string()
    .min(8, 'Password must be at least 8 characters')
    .refine((p) => Buffer.byteLength(p) <= 72, 'Keep the password under 72 characters'),
});

// Signs out every other device; this one gets a fresh sign-in.
router.post('/password', authLimiter, protect, validate(passwordSchema), async (req, res) => {
  const user = await assertPassword(req.user._id, req.body.currentPassword);
  user.passwordHash = await bcrypt.hash(req.body.newPassword, 12);
  user.sessionVersion = (user.sessionVersion ?? 0) + 1;
  user.resetTokenHash = undefined;
  user.resetExpires = undefined;
  await user.save();
  emails.securityNotice(user, 'Your password was changed');
  if (user.role === 'admin') await record(req, user, 'Changed their password');
  res.json({ token: signToken(user) });
});

// Step 1 of turning on the second sign-in step: a new key for the authenticator app. Nothing changes until step 2.
router.post('/2fa/setup', authLimiter, protect, validate(z.object({ password: z.string().min(1, 'Enter your password') })), async (req, res) => {
  const user = await assertPassword(req.user._id, req.body.password);
  if (user.totpEnabled) throw new HttpError(409, 'Two-step sign-in is already on');
  const secret = newSecret();
  await User.updateOne({ _id: user._id }, { $set: { totpSecret: seal(secret) } });
  const label = encodeURIComponent(`Square Market:${user.email}`);
  res.json({ secret, url: `otpauth://totp/${label}?secret=${secret}&issuer=${encodeURIComponent('Square Market')}` });
});

// Step 2: a code from the app proves it was set up correctly.
router.post('/2fa/enable', authLimiter, protect, validate(z.object({ code })), async (req, res) => {
  const user = await User.findById(req.user._id).select('+totpSecret');
  if (user.totpEnabled) throw new HttpError(409, 'Two-step sign-in is already on');
  if (!user.totpSecret) throw new HttpError(409, 'Start again from the beginning');
  const step = /^\d{6}$/.test(req.body.code) ? matchStep(open(user.totpSecret), req.body.code) : null;
  if (step === null) throw new HttpError(400, 'That code is not right. Check the time on your phone and try the newest code');

  const backup = newBackupCodes();
  const updated = await User.findByIdAndUpdate(
    user._id,
    { $set: { totpEnabled: true, totpLastStep: step, totpFails: 0, backupCodes: backup.hashes }, $inc: { sessionVersion: 1 } },
    { new: true }
  );
  emails.securityNotice(updated, 'Two-step sign-in was turned on');
  if (updated.role === 'admin') await record(req, updated, 'Turned on two-step sign-in');
  res.json({ token: signToken(updated), backupCodes: backup.codes });
});

router.post('/2fa/disable', authLimiter, protect, validate(z.object({ password: z.string().min(1, 'Enter your password'), code })), async (req, res) => {
  const user = await assertPassword(req.user._id, req.body.password);
  if (!user.totpEnabled) throw new HttpError(409, 'Two-step sign-in is already off');
  await checkSecondFactor(user._id, req.body.code);
  const updated = await User.findByIdAndUpdate(user._id, { ...TURN_OFF, $inc: { sessionVersion: 1 } }, { new: true });
  emails.securityNotice(updated, 'Two-step sign-in was turned off');
  if (updated.role === 'admin') await record(req, updated, 'Turned off two-step sign-in');
  res.json({ token: signToken(updated) });
});

module.exports = router;
