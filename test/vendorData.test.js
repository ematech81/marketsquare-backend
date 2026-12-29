// Vendors' identity and bank details, ID photos, commission rates and suspending accounts.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const bcrypt = require('bcryptjs');
const { MongoMemoryReplSet } = require('mongodb-memory-server');

process.env.JWT_SECRET = 'test-secret';

const app = require('../src/app');
const User = require('../src/models/User');
const Vendor = require('../src/models/Vendor');
const PayoutRequest = require('../src/models/PayoutRequest');
const AuditLog = require('../src/models/AuditLog');
const { encryptStoredData } = require('../src/scripts/encryptData');

let mongod;
let server;
let base;
let admin;

const call = async (method, path, { token, body } = {}) => {
  const res = await fetch(base + path, {
    method,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, data: await res.json() };
};
const register = async (email) => {
  const res = await call('POST', '/auth/register', { body: { name: 'Ada Obi', email, phone: '08031234567', password: 'password123' } });
  return { token: res.data.token, id: res.data.user.id };
};
const application = { businessName: 'Ada Wears', category: 'Fashion', state: 'Lagos', city: 'Ikeja', phone: '08031234567', idType: 'nin', idNumber: '12345678901', bank: { bankName: 'GTBank', accountNumber: '0123456789', accountName: 'Ada' } };
const raw = async (id) => Vendor.collection.findOne({ _id: new mongoose.Types.ObjectId(id) });

before(async () => {
  mongod = await MongoMemoryReplSet.create({ replSet: { count: 1 }, instanceOpts: [{ launchTimeout: 120000 }] });
  await mongoose.connect(mongod.getUri());
  await Promise.all(Object.values(mongoose.models).map((m) => m.init()));
  server = app.listen(0);
  base = `http://localhost:${server.address().port}/api`;
  await User.create({ name: 'Admin', email: 'admin@example.com', phone: '08000000000', passwordHash: await bcrypt.hash('adminpass123', 4), role: 'admin' });
  admin = (await call('POST', '/auth/login', { body: { email: 'admin@example.com', password: 'adminpass123' } })).data.token;
});

after(async () => {
  server.close();
  await mongoose.disconnect();
  await mongod.stop();
});

test('ID and account numbers are stored encrypted but read back normally', async () => {
  const ada = await register('ada@example.com');
  const made = await call('POST', '/vendors/apply', { token: ada.token, body: application });
  assert.equal(made.data.vendor.idNumber, '12345678901');
  assert.equal(made.data.vendor.bank.accountNumber, '0123456789');
  const stored = await raw(made.data.vendor._id);
  assert.match(stored.idNumber, /^enc1:/);
  assert.match(stored.bank.accountNumber, /^enc1:/);
  const listed = (await call('GET', '/admin/vendors', { token: admin })).data.vendors[0];
  assert.equal(listed.bank.accountNumber, '0123456789');

  // The commission button.
  const rate = await call('PATCH', `/admin/vendors/${listed._id}/commission`, { token: admin, body: { commissionRate: 7 } });
  assert.equal(rate.data.vendor.commissionRate, 7);
  assert.equal((await raw(listed._id)).bank.accountNumber, stored.bank.accountNumber); // untouched

  await PayoutRequest.create({ vendor: listed._id, amount: 500, bank: { bankName: 'GTBank', accountNumber: '0123456789', accountName: 'Ada' } });
  assert.match((await PayoutRequest.collection.findOne({})).bank.accountNumber, /^enc1:/);
});

test('records saved before encryption are converted once', async () => {
  const id = (await Vendor.findOne())._id;
  await Vendor.collection.updateOne({ _id: id }, { $set: { idNumber: '99999999999', 'bank.accountNumber': '1111111111' } });
  assert.equal((await Vendor.findById(id)).idNumber, '99999999999'); // still readable
  const first = await encryptStoredData();
  assert.deepEqual([first.idNumbers, first.vendorAccounts], [1, 1]);
  assert.equal((await encryptStoredData()).idNumbers, 0);
  assert.equal((await Vendor.findById(id)).bank.accountNumber, '1111111111');
});

test('the ID photo must be your own, stays private, and viewing it is logged', async () => {
  Object.assign(process.env, { CLOUDINARY_CLOUD_NAME: 'demo', CLOUDINARY_API_KEY: 'key', CLOUDINARY_API_SECRET: 'shh' });
  const ben = await register('ben@example.com');
  const signed = (await call('POST', '/vendors/id-upload/sign', { token: ben.token })).data;
  assert.equal(signed.type, 'authenticated');
  assert.equal(signed.folder, `squaremarket/ids/${ben.id}`);

  assert.equal((await call('POST', '/vendors/apply', { token: ben.token, body: application })).status, 400);
  const theirs = { ...application, idPhoto: { publicId: 'squaremarket/ids/someoneelse/x', format: 'jpg' } };
  assert.equal((await call('POST', '/vendors/apply', { token: ben.token, body: theirs })).status, 400);
  const mine = { ...application, idPhoto: { publicId: `${signed.folder}/x`, format: 'jpg' } };
  const made = await call('POST', '/vendors/apply', { token: ben.token, body: mine });
  assert.equal(made.status, 201);
  assert.equal(made.data.vendor.hasIdPhoto, true);
  assert.equal(made.data.vendor.idPhoto, undefined);

  const path = `/admin/vendors/${made.data.vendor._id}/id-photo`;
  assert.equal((await call('GET', path, { token: ben.token })).status, 403);
  const url = new URL((await call('GET', path, { token: admin })).data.url);
  assert.ok(Number(url.searchParams.get('expires_at')) * 1000 < Date.now() + 6 * 60 * 1000);
  assert.equal(await AuditLog.countDocuments({ action: 'Viewed a vendor’s ID photo' }), 1);
  delete process.env.CLOUDINARY_CLOUD_NAME;
});

test('a suspended account is shut out until reinstated; admins and vendors are not suspended this way', async () => {
  const cara = await register('cara@example.com');
  const set = (id, status) => call('PATCH', `/admin/customers/${id}/status`, { token: admin, body: { status } });
  assert.equal((await set(cara.id, 'suspended')).status, 200);
  assert.notEqual((await call('GET', '/auth/me', { token: cara.token })).status, 200);
  assert.equal((await call('POST', '/auth/login', { body: { email: 'cara@example.com', password: 'password123' } })).status, 403);
  await set(cara.id, 'active');
  assert.equal((await call('POST', '/auth/login', { body: { email: 'cara@example.com', password: 'password123' } })).status, 200);
  assert.equal((await call('GET', '/auth/me', { token: cara.token })).status, 401);

  assert.equal((await set((await User.findOne({ role: 'admin' }))._id, 'suspended')).status, 404);
  await User.updateOne({ _id: cara.id }, { role: 'vendor' });
  assert.equal((await set(cara.id, 'suspended')).status, 409);
});
