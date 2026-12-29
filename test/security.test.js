// Sign-in safety, what error replies reveal, and limits that stop the store being used to send spam.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const { spawnSync } = require('child_process');
const path = require('path');
const mongoose = require('mongoose');
const { MongoMemoryReplSet } = require('mongodb-memory-server');

process.env.JWT_SECRET = 'test-secret';

const app = require('../src/app');
const User = require('../src/models/User');
const Order = require('../src/models/Order');
const { assertCodMessageLimit, PER_DAY } = require('../src/services/messageLimits');

let mongod;
let server;
let base;

const call = async (method, url, { token, body, raw } = {}) => {
  const res = await fetch(base + url, {
    method,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: raw ?? (body ? JSON.stringify(body) : undefined),
  });
  return { status: res.status, data: await res.json() };
};

const account = (over = {}) => ({ name: 'Ada Obi', email: 'ada@example.com', phone: '08031234567', password: 'password123', ...over });

before(async () => {
  mongod = await MongoMemoryReplSet.create({ replSet: { count: 1 }, instanceOpts: [{ launchTimeout: 120000 }] });
  await mongoose.connect(mongod.getUri());
  await Promise.all(Object.values(mongoose.models).map((m) => m.init()));
  server = app.listen(0);
  base = `http://localhost:${server.address().port}/api`;
});

after(async () => {
  server.close();
  await mongoose.disconnect();
  await mongod.stop();
});

test('the server refuses to start without a proper login secret', () => {
  const load = (secret) =>
    spawnSync(process.execPath, ['-e', "require('./src/config/env')"], {
      cwd: path.join(__dirname, '..'),
      env: { ...process.env, NODE_ENV: 'production', JWT_SECRET: secret },
    }).status;
  assert.notEqual(load(''), 0);
  assert.notEqual(load('short'), 0);
  assert.equal(load('x'.repeat(32)), 0);
});

test('resetting a password signs out every earlier session', async () => {
  const old = (await call('POST', '/auth/register', { body: account() })).data.token;
  assert.equal((await call('GET', '/auth/me', { token: old })).status, 200);

  const token = crypto.randomBytes(32).toString('hex');
  await User.updateOne({ email: 'ada@example.com' }, { resetTokenHash: crypto.createHash('sha256').update(token).digest('hex'), resetExpires: new Date(Date.now() + 60000) });
  assert.equal((await call('POST', '/auth/reset', { body: { token, password: 'newpassword123' } })).status, 200);

  assert.equal((await call('GET', '/auth/me', { token: old })).status, 401);
  const fresh = (await call('POST', '/auth/login', { body: { email: 'ada@example.com', password: 'newpassword123' } })).data.token;
  assert.equal((await call('GET', '/auth/me', { token: fresh })).status, 200);
});

test('asking again straight away does not send another reset email', async () => {
  await call('POST', '/auth/forgot', { body: { email: 'ada@example.com' } });
  const first = (await User.findOne({ email: 'ada@example.com' }).select('+resetTokenHash')).resetTokenHash;
  await call('POST', '/auth/forgot', { body: { email: 'ada@example.com' } });
  assert.equal((await User.findOne({ email: 'ada@example.com' }).select('+resetTokenHash')).resetTokenHash, first);
});

test('names cannot carry web addresses, and long input is refused', async () => {
  for (const name of ['Win cash at http://bad.example', 'Visit www.bad.example', 'claim-prize.com now', '<b>Ada</b>', 'a'.repeat(81)]) {
    assert.equal((await call('POST', '/auth/register', { body: account({ name, email: 'x@example.com' }) })).status, 400, name);
  }
  assert.equal((await call('POST', '/auth/register', { body: account({ name: "Chidi O'Neill-Eze Jr.", email: 'chidi@example.com' }) })).status, 201);
  assert.equal((await call('POST', '/auth/register', { body: account({ email: 'y@example.com', password: 'p'.repeat(73) }) })).status, 400);
});

test('pay-on-delivery messages to one person are limited per day', async () => {
  const user = { _id: new mongoose.Types.ObjectId(), email: 'me@example.com' };
  const order = (over) => ({
    user: new mongoose.Types.ObjectId(),
    orderNumber: `SM-${crypto.randomInt(10000000, 99999999)}`,
    address: { fullName: 'Ada', phone: '+2348030000001', street: '12 Road', city: 'Ikeja', state: 'Lagos' },
    subtotal: 1,
    deliveryTotal: 0,
    total: 1,
    currency: 'NGN',
    checkoutReference: crypto.randomUUID(),
    paymentMethod: 'cod',
    ...over,
  });
  const check = (over) => assertCodMessageLimit({ user, phone: '08099999999', email: undefined, ...over });

  await Order.insertMany(Array.from({ length: PER_DAY }, () => order({ contactEmail: 'target@example.com' })));
  await check();
  await assert.rejects(check({ phone: '08030000001' }), { status: 429 }); // same phone, written another way
  await assert.rejects(check({ email: 'target@example.com' }), { status: 429 });
});

test('error replies do not describe the database', async () => {
  const bad = await call('GET', '/stores/abc');
  assert.equal(bad.status, 404);
  const login = await call('POST', '/auth/login', { raw: '{not json' });
  assert.equal(login.status, 400);
  assert.equal(login.data.message, 'The request could not be read');

  const real = User.findOne;
  User.findOne = () => {
    throw new Error('E11000 secret_collection index details');
  };
  try {
    const res = await call('POST', '/auth/forgot', { body: { email: 'ada@example.com' } });
    assert.equal(res.status, 500);
    assert.equal(res.data.message, 'Something went wrong');
  } finally {
    User.findOne = real;
  }
});
