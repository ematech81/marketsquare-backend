// Returning delivered items: who can ask, what is refunded, and what comes out of the vendor's earnings.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const mongoose = require('mongoose');
const bcrypt = require('bcryptjs');
const { MongoMemoryReplSet } = require('mongodb-memory-server');

process.env.JWT_SECRET = 'test-secret';
process.env.KORAPAY_SECRET_KEY = 'sk_test_unit';
process.env.KORAPAY_PREFIX = 'SQM';
process.env.RETURN_DAYS = '7';

const app = require('../src/app');
const korapay = require('../src/services/korapay');
const { releaseDueEarnings } = require('../src/services/wallet');
const User = require('../src/models/User');
const Order = require('../src/models/Order');
const Cart = require('../src/models/Cart');
const Product = require('../src/models/Product');
const Shipment = require('../src/models/Shipment');
const Vendor = require('../src/models/Vendor');

let mongod;
let server;
let base;
let admin;
let ada;
let ben;
let vendor;
let product;

const call = async (method, path, { token, body, headers } = {}) => {
  const res = await fetch(base + path, {
    method,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}), ...headers },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, data: await res.json() };
};
const register = async (name, email) =>
  (await call('POST', '/auth/register', { body: { name, email, phone: '08031234567', password: 'password123' } })).data.token;

const address = { fullName: 'Ada Obi', phone: '08031234567', street: '12 Allen Avenue', city: 'Ikeja', state: 'Lagos' };

// Ada buys some of the vendor's product and it is delivered.
async function delivered(quantity) {
  await Cart.deleteMany({});
  await call('POST', '/cart/items', { token: ada, body: { productId: product, quantity } });
  const res = await call('POST', '/orders/checkout', { token: ada, body: { address } });
  const order = await Order.findOne({ orderNumber: res.data.orderNumber });
  const data = { reference: order.checkoutReference, status: 'success', amount: order.total, currency: 'NGN' };
  const signature = crypto.createHmac('sha256', process.env.KORAPAY_SECRET_KEY).update(JSON.stringify(data)).digest('hex');
  await call('POST', '/webhooks/korapay', { body: { event: 'charge.success', data }, headers: { 'x-korapay-signature': signature } });
  const shipment = await Shipment.findOne({ order: order._id });
  for (const status of ['confirmed', 'packed', 'shipped', 'delivered']) {
    await call('PATCH', `/admin/shipments/${shipment._id}/status`, { token: admin, body: { status } });
  }
  return { order, shipment };
}

const ask = ({ order, shipment }, items, reason = 'faulty', token = ada) =>
  call('POST', `/orders/${order.orderNumber}/shipments/${shipment._id}/returns`, { token, body: { items, reason } });
const decide = (id, decision, note) => call('POST', `/admin/returns/${id}/decision`, { token: admin, body: { decision, note } });
const receive = (id, restock = true) => call('POST', `/admin/returns/${id}/receive`, { token: admin, body: { restock } });
const openReturn = async (order) => (await call('GET', '/admin/returns', { token: admin })).data.returns.find((r) => r.orderNumber === order.orderNumber);
const wallet = async () => {
  const v = await Vendor.findById(vendor.id);
  return { pending: v.pendingBalance, available: v.walletBalance };
};
const inDays = (n) => Shipment.updateMany({ 'earning.releaseAt': { $exists: true } }, { $set: { 'earning.releaseAt': new Date(Date.now() + n * 86400000) } });

before(async () => {
  mongod = await MongoMemoryReplSet.create({ replSet: { count: 1 }, instanceOpts: [{ launchTimeout: 120000 }] });
  await mongoose.connect(mongod.getUri());
  await Promise.all(Object.values(mongoose.models).map((m) => m.init()));
  server = app.listen(0);
  base = `http://localhost:${server.address().port}/api`;
  korapay.initializeCharge = async (a) => ({ checkout_url: `https://checkout.korapay.com/${a.reference}/pay` });
  await User.create({ name: 'Admin', email: 'admin@example.com', phone: '08000000000', passwordHash: await bcrypt.hash('adminpass123', 4), role: 'admin' });
  admin = (await call('POST', '/auth/login', { body: { email: 'admin@example.com', password: 'adminpass123' } })).data.token;
  ada = await register('Ada Obi', 'ada@example.com');
  ben = await register('Ben Eze', 'ben@example.com');
  await call('PUT', '/admin/delivery-zones', { token: admin, body: { zones: [{ state: 'Lagos', fee: 2500, estimatedDays: 2 }] } });
  const category = (await call('POST', '/admin/categories', { token: admin, body: { name: 'Fashion' } })).data.category._id;
  await call('PUT', '/admin/settings', { token: admin, body: { defaultCommissionRate: 10, minPayoutAmount: 0, payoutHoldDays: 0, newVendorExtraHoldDays: 0 } });

  const token = await register('Zara Bello', 'zara@example.com');
  const apply = await call('POST', '/vendors/apply', {
    token,
    body: { businessName: 'Zara Wears', category: 'Fashion', state: 'Lagos', city: 'Ikeja', phone: '08031234567', idType: 'nin', idNumber: '12345678901', bank: { bankName: 'GTBank', accountNumber: '0123456789', accountName: 'Zara' } },
  });
  vendor = { token, id: apply.data.vendor._id };
  await call('PATCH', `/admin/vendors/${vendor.id}/status`, { token: admin, body: { status: 'approved' } });
  product = (
    await call('POST', '/vendor/products', {
      token,
      body: { title: 'Ankara shirt', description: 'A long enough description', category, price: 10000, stock: 50, images: [{ url: 'https://res.cloudinary.com/demo/image/upload/a.jpg' }], status: 'active' },
    })
  ).data.product._id;
  await call('PATCH', `/admin/products/${product}/review`, { token: admin, body: { decision: 'approve' } });
});

after(async () => {
  server.close();
  await mongoose.disconnect();
  await mongod.stop();
});

test('the vendor is not paid before the return period ends, whatever the hold setting says', async () => {
  const { shipment } = await delivered(1);
  const earning = (await Shipment.findById(shipment._id)).earning;
  assert.ok(earning.releaseAt - earning.creditedAt >= 7 * 86400000);
  assert.equal(earning.releasedAt, undefined);
});

test('only the buyer can ask, only for what they bought, and only one request at a time', async () => {
  const bought = await delivered(2);
  assert.equal((await ask(bought, [{ line: 0, quantity: 3 }])).status, 400);
  assert.equal((await ask(bought, [{ line: 4, quantity: 1 }])).status, 400);
  assert.equal((await ask(bought, [{ line: 0, quantity: 1 }], 'faulty', ben)).status, 404);
  const both = await Promise.all([ask(bought, [{ line: 0, quantity: 1 }]), ask(bought, [{ line: 0, quantity: 1 }])]);
  assert.deepEqual(both.map((r) => r.status).sort(), [201, 409]);
});

test('a return holds the money, then refunds the customer and takes the vendor share back', async () => {
  const bought = await delivered(2);
  const stock = (await Product.findById(product)).stock;
  const start = await wallet();
  const made = await ask(bought, [{ line: 0, quantity: 1 }]);
  assert.equal(made.data.order.shipments[0].returns[0].status, 'requested');
  assert.equal(made.data.order.shipments[0].canReport, false);

  await inDays(-1);
  await releaseDueEarnings();
  assert.equal((await Shipment.findById(bought.shipment._id)).earning.releasedAt, undefined); // held

  const { id } = await openReturn(bought.order);
  assert.equal((await receive(id)).status, 409); // not approved yet
  assert.equal((await decide(id, 'approve')).status, 200);
  const before = await wallet();
  const done = await receive(id);
  assert.equal(done.data.refundAmount, 10000); // one of two: the delivery fee is not refunded
  assert.equal((await receive(id)).status, 409); // only once

  const order = await Order.findById(bought.order._id);
  assert.equal(order.refund.status, 'due');
  assert.equal(order.refund.amount, 10000);
  assert.equal((await Product.findById(product)).stock, stock + 1);
  const shipment = await Shipment.findById(bought.shipment._id);
  assert.equal(shipment.earning.net, 9000);
  assert.equal(before.pending - (await wallet()).pending, 9000);
  assert.ok(start);

  await releaseDueEarnings();
  assert.ok((await Shipment.findById(bought.shipment._id)).earning.releasedAt);
});

test('a whole package returned for a fault refunds the delivery fee, and is never refunded twice', async () => {
  const bought = await delivered(1);
  await ask(bought, [{ line: 0, quantity: 1 }], 'wrong_item');
  const { id } = await openReturn(bought.order);
  await decide(id, 'approve');
  assert.equal((await receive(id, false)).data.refundAmount, 12500);

  // Taking the remaining credit back afterwards must not add the same money to the refund again.
  await call('POST', `/admin/shipments/${bought.shipment._id}/reverse-credit`, { token: admin });
  assert.equal((await Order.findById(bought.order._id)).refund.amount, 12500);
});

test('a rejected or withdrawn request releases the hold, and late requests are refused', async () => {
  const bought = await delivered(1);
  const made = await ask(bought, [{ line: 0, quantity: 1 }], 'changed_mind');
  const requestId = made.data.order.shipments[0].returns[0].id;
  assert.equal((await call('POST', `/orders/${bought.order.orderNumber}/returns/${requestId}/cancel`, { token: ada })).status, 200);
  assert.equal((await Shipment.findById(bought.shipment._id)).returnOpen, false);

  await ask(bought, [{ line: 0, quantity: 1 }]);
  const { id } = await openReturn(bought.order);
  assert.equal((await decide(id, 'reject')).status, 400); // a reason is needed
  assert.equal((await decide(id, 'reject', 'The item shows heavy use')).status, 200);
  assert.equal((await Shipment.findById(bought.shipment._id)).returnOpen, false);
  assert.equal((await ask(bought, [{ line: 0, quantity: 1 }])).status, 409);

  const old = await delivered(1);
  await Shipment.updateOne({ _id: old.shipment._id, 'timeline.status': 'delivered' }, { $set: { 'timeline.$.at': new Date(Date.now() - 8 * 86400000) } });
  assert.match((await ask(old, [{ line: 0, quantity: 1 }])).data.message, /return period has ended/);
});
