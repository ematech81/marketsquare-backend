// The person's own account: password, details, email confirmation, two-step sign-in and the admin activity log.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const bcrypt = require('bcryptjs');
const { MongoMemoryReplSet } = require('mongodb-memory-server');

process.env.JWT_SECRET = 'test-secret';

const app = require('../src/app');
const mailer = require('../src/services/mailer');
const User = require('../src/models/User');
const AuditLog = require('../src/models/AuditLog');
const { codeAt, stepNow } = require('../src/utils/totp');

let mongod;
let server;
let base;
const sent = [];

const call = async (method, path, { token, body } = {}) => {
  const res = await fetch(base + path, {
    method,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, data: await res.json() };
};
const login = (email, password, code) => call('POST', '/auth/login', { body: { email, password, code } });
const register = async (email) => (await call('POST', '/auth/register', { body: { name: 'Ada Obi', email, phone: '08031234567', password: 'password123' } })).data.token;

before(async () => {
  mongod = await MongoMemoryReplSet.create({ replSet: { count: 1 }, instanceOpts: [{ launchTimeout: 120000 }] });
  await mongoose.connect(mongod.getUri());
  await Promise.all(Object.values(mongoose.models).map((m) => m.init()));
  mailer.setTransport({ sendMail: async (m) => sent.push(m) });
  server = app.listen(0);
  base = `http://localhost:${server.address().port}/api`;
});

after(async () => {
  server.close();
  await mongoose.disconnect();
  await mongod.stop();
});

test('the authenticator codes match the published examples', () => {
  // RFC 6238 test key "12345678901234567890" in base32, at 59 seconds and at 1111111109.
  const secret = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ';
  assert.equal(codeAt(secret, 1), '287082');
  assert.equal(codeAt(secret, Math.floor(1111111109 / 30)), '081804');
});

test('changing the password needs the old one and signs out other devices', async () => {
  const first = await register('pw@example.com');
  const second = (await login('pw@example.com', 'password123')).data.token;
  assert.equal((await call('POST', '/auth/password', { token: first, body: { currentPassword: 'wrong-pass', newPassword: 'newpassword1' } })).status, 403);
  const changed = await call('POST', '/auth/password', { token: first, body: { currentPassword: 'password123', newPassword: 'newpassword1' } });
  assert.equal(changed.status, 200);
  assert.equal((await call('GET', '/auth/me', { token: second })).status, 401);
  assert.equal((await call('GET', '/auth/me', { token: changed.data.token })).status, 200);
  assert.equal((await login('pw@example.com', 'newpassword1')).status, 200);

  const edited = await call('PATCH', '/auth/me', { token: changed.data.token, body: { name: 'Ada N. Obi', phone: '08039998877', role: 'admin' } });
  assert.equal(edited.data.user.name, 'Ada N. Obi');
  assert.equal(edited.data.user.role, 'customer');
});

test('the emailed link confirms the address, once', async () => {
  const token = await register('verify@example.com');
  await mailer.idle();
  const mail = sent.find((m) => m.to === 'verify@example.com');
  const link = /verify-email\?token=([a-f\d]+)/.exec(mail.text)[1];

  process.env.REQUIRE_VERIFIED_EMAIL = 'true';
  const application = { businessName: 'Ada Wears', category: 'Fashion', state: 'Lagos', city: 'Ikeja', phone: '08031234567', idType: 'nin', idNumber: '12345678901', bank: { bankName: 'GTBank', accountNumber: '0123456789', accountName: 'Ada' } };
  assert.equal((await call('POST', '/vendors/apply', { token, body: application })).status, 403);
  assert.equal((await call('POST', '/auth/verify/resend', { token })).status, 429); // one was just sent
  assert.equal((await call('POST', '/auth/verify', { body: { token: link } })).status, 200);
  assert.equal((await call('POST', '/auth/verify', { body: { token: link } })).status, 400);
  assert.equal((await call('GET', '/auth/me', { token })).data.user.emailVerified, true);
  assert.equal((await call('POST', '/vendors/apply', { token, body: application })).status, 201);
  delete process.env.REQUIRE_VERIFIED_EMAIL;
});

test('two-step sign-in: codes work once, backup codes work once, guessing locks', async () => {
  const token = await register('two@example.com');
  assert.equal((await call('POST', '/auth/2fa/setup', { token, body: { password: 'nope' } })).status, 403);
  const { secret } = (await call('POST', '/auth/2fa/setup', { token, body: { password: 'password123' } })).data;
  assert.ok(!(await User.findOne({ email: 'two@example.com' }).select('+totpSecret')).totpSecret.includes(secret)); // stored encrypted
  assert.equal((await call('POST', '/auth/2fa/enable', { token, body: { code: '000000' } })).status, 400);
  const on = await call('POST', '/auth/2fa/enable', { token, body: { code: codeAt(secret, stepNow() - 1) } });
  assert.equal(on.status, 200);
  assert.equal(on.data.backupCodes.length, 10);
  assert.equal((await call('GET', '/auth/me', { token })).status, 401); // other sessions ended

  const asked = await login('two@example.com', 'password123');
  assert.equal(asked.data.twoFactorRequired, true);
  assert.equal(asked.data.token, undefined);
  const code = codeAt(secret, stepNow());
  assert.equal((await login('two@example.com', 'password123', code)).status, 200);
  assert.equal((await login('two@example.com', 'password123', code)).status, 401); // used
  const [backup] = on.data.backupCodes;
  assert.equal((await login('two@example.com', 'password123', backup)).status, 200);
  assert.equal((await login('two@example.com', 'password123', backup)).status, 401);

  const guesses = await Promise.all(Array.from({ length: 8 }, () => login('two@example.com', 'password123', '111111')));
  assert.ok(guesses.filter((r) => r.status === 401).length <= 5);
  assert.equal((await login('two@example.com', 'password123', on.data.backupCodes[1])).status, 429);
});

test('admin sign-ins and changes are logged without secrets, and only admins can read the log', async () => {
  await User.create({ name: 'Admin', email: 'admin@example.com', phone: '08000000000', passwordHash: await bcrypt.hash('adminpass123', 4), role: 'admin' });
  const admin = (await login('admin@example.com', 'adminpass123')).data.token;
  await call('POST', '/admin/categories', { token: admin, body: { name: 'Shoes' } });
  await call('POST', '/admin/categories', { token: admin, body: {} }); // refused, so not logged
  const customer = await register('nosy@example.com');
  assert.equal((await call('GET', '/admin/activity', { token: customer })).status, 403);

  for (let i = 0; i < 40 && (await AuditLog.countDocuments()) < 2; i += 1) await new Promise((r) => setTimeout(r, 50));
  const { entries } = (await call('GET', '/admin/activity', { token: admin })).data;
  assert.deepEqual(entries.map((e) => e.action), ['Added a category', 'Signed in']);
  assert.match(entries[0].details, /Shoes/);
  assert.ok(!JSON.stringify(entries).includes('adminpass123'));
});
