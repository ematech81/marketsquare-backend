// Health check and error alerts.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const { MongoMemoryReplSet } = require('mongodb-memory-server');

const app = require('../src/app');
const mailer = require('../src/services/mailer');
const { reportError } = require('../src/services/monitor');

let mongod;
let server;
let base;

before(async () => {
  mongod = await MongoMemoryReplSet.create({ replSet: { count: 1 }, instanceOpts: [{ launchTimeout: 120000 }] });
  server = app.listen(0);
  base = `http://localhost:${server.address().port}/api`;
});

after(async () => {
  server.close();
  await mongoose.disconnect();
  await mongod.stop();
});

test('the health check fails until the database answers', async () => {
  const down = await fetch(`${base}/health`);
  assert.equal(down.status, 503);
  assert.equal((await down.json()).database, false);
  await mongoose.connect(mongod.getUri());
  const up = await fetch(`${base}/health`);
  assert.equal(up.status, 200);
  assert.equal((await up.json()).status, 'ok');
});

test('the admin is emailed about an error once, not every time it happens', async () => {
  const sent = [];
  mailer.setTransport({ sendMail: async (m) => sent.push(m) });
  process.env.ADMIN_ALERT_EMAIL = 'owner@example.com';
  for (let i = 0; i < 5; i += 1) await reportError(new Error('Disk is full'), `POST /api/orders/${'a'.repeat(23)}${i}`);
  assert.equal(sent.length, 1);
  assert.match(sent[0].text, /Disk is full/);
  for (let i = 0; i < 30; i += 1) await reportError(new Error(`Different problem ${i}`), 'Rechecking payments');
  assert.equal(sent.length, 10);
  delete process.env.ADMIN_ALERT_EMAIL;
});
