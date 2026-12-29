// All-or-nothing saving, stock held during payment, rechecking unfinished payments, and long lists.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const mongoose = require('mongoose');
const bcrypt = require('bcryptjs');
const { MongoMemoryReplSet } = require('mongodb-memory-server');

process.env.JWT_SECRET = 'test-secret';
process.env.KORAPAY_SECRET_KEY = 'sk_test_unit';
process.env.KORAPAY_PREFIX = 'SQM';

const app = require('../src/app');
const korapay = require('../src/services/korapay');
const { recheckPendingPayments } = require('../src/services/payments');
const User = require('../src/models/User');
const Order = require('../src/models/Order');
const Cart = require('../src/models/Cart');
const Product = require('../src/models/Product');
const Shipment = require('../src/models/Shipment');

let mongod;
let server;
let base;
let admin;
let ada;
let ben;
let category;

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

const makeProduct = async (title, stock, extra = {}) =>
  (
    await call('POST', '/admin/products', {
      token: admin,
      body: { title, description: 'A long enough description', category, price: 5000, stock, images: [{ url: 'https://res.cloudinary.com/demo/image/upload/a.jpg' }], status: 'active', ...extra },
    })
  ).data.product._id;

const stockOf = async (id) => (await Product.findById(id)).stock;
const address = { fullName: 'Ada Obi', phone: '08031234567', street: '12 Allen Avenue', city: 'Ikeja', state: 'Lagos' };

async function checkout(token, productId, quantity = 1) {
  await Cart.deleteMany({ user: (await call('GET', '/auth/me', { token })).data.user.id });
  await call('POST', '/cart/items', { token, body: { productId, quantity } });
  return call('POST', '/orders/checkout', { token, body: { address } });
}

const orderFrom = (res) => Order.findOne({ orderNumber: res.data.orderNumber });

async function pay(order, currency = 'NGN') {
  const data = { reference: order.checkoutReference, status: 'success', amount: order.total, currency };
  const signature = crypto.createHmac('sha256', process.env.KORAPAY_SECRET_KEY).update(JSON.stringify(data)).digest('hex');
  return call('POST', '/webhooks/korapay', { body: { event: 'charge.success', data }, headers: { 'x-korapay-signature': signature } });
}

const later = (minutes) => new Date(Date.now() + minutes * 60 * 1000);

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
  category = (await call('POST', '/admin/categories', { token: admin, body: { name: 'Fashion' } })).data.category._id;
});

after(async () => {
  server.close();
  await mongoose.disconnect();
  await mongod.stop();
});

test('if something fails halfway through a payment, none of it is saved', async () => {
  const product = await makeProduct('All or nothing', 5);
  const order = await orderFrom(await checkout(ada, product));
  const real = Shipment.updateOne;
  Shipment.updateOne = () => {
    throw new Error('the server stopped here');
  };
  try {
    assert.equal((await pay(order)).status, 500);
  } finally {
    Shipment.updateOne = real;
  }
  assert.equal((await Order.findById(order._id)).paymentStatus, 'pending');
  // KoraPay sends it again, and this time it goes through.
  await pay(order);
  assert.equal((await Order.findById(order._id)).paymentStatus, 'paid');
  assert.equal(await Shipment.countDocuments({ order: order._id }), 1);
});

test('the last item is held for whoever checks out first', async () => {
  const product = await makeProduct('Last one', 1);
  await Cart.deleteMany({});
  await call('POST', '/cart/items', { token: ada, body: { productId: product, quantity: 1 } });
  await call('POST', '/cart/items', { token: ben, body: { productId: product, quantity: 1 } });
  const both = await Promise.all([ada, ben].map((token) => call('POST', '/orders/checkout', { token, body: { address } })));
  assert.deepEqual(both.map((r) => r.status).sort(), [201, 409]);
  assert.equal(await stockOf(product), 0);
  const winner = both[0].status === 201 ? ada : ben;

  // Their own hold does not make it look sold out to them, and they can start the payment again.
  assert.equal((await call('GET', '/cart', { token: winner })).data.items[0].issue, null);
  assert.equal((await call('POST', '/orders/checkout', { token: winner, body: { address } })).status, 201);
  assert.equal(await stockOf(product), 0);
});

test('two sizes of one product cannot together take more than is in stock', async () => {
  const product = await makeProduct('Sized', 3, { variants: [{ name: 'Size', options: ['S', 'M'] }] });
  await Cart.deleteMany({});
  for (const value of ['S', 'M']) await call('POST', '/cart/items', { token: ada, body: { productId: product, quantity: 2, options: [{ name: 'Size', value }] } });
  assert.equal((await call('POST', '/orders/checkout', { token: ada, body: { address } })).status, 409);
  assert.equal(await stockOf(product), 3);
});

test('unpaid stock goes back on sale, and a payment that arrives late is still honoured', async () => {
  const product = await makeProduct('Abandoned', 4);
  const order = await orderFrom(await checkout(ada, product, 2));
  assert.equal(await stockOf(product), 2);
  korapay.verifyCharge = async () => ({ status: 'pending' });

  await recheckPendingPayments(later(15));
  assert.equal(await stockOf(product), 2); // still within the hold
  await recheckPendingPayments(later(45));
  assert.equal(await stockOf(product), 4);
  await recheckPendingPayments(later(50));
  assert.equal(await stockOf(product), 4); // released once

  await pay(order);
  assert.equal((await Order.findById(order._id)).paymentStatus, 'paid');
  assert.equal(await stockOf(product), 2);
});

test('a missed webhook is picked up by the recheck, and dead payments are closed', async () => {
  const product = await makeProduct('Rechecked', 10);
  await Order.updateMany({ paymentStatus: 'pending' }, { paymentStatus: 'cancelled' });
  const paid = await orderFrom(await checkout(ada, product));
  const dead = await orderFrom(await checkout(ben, product));
  korapay.verifyCharge = async (ref) => (ref === paid.checkoutReference ? { status: 'success', amount: paid.total, currency: 'NGN' } : { status: 'expired' });
  await recheckPendingPayments(later(15));
  assert.equal((await Order.findById(paid._id)).paymentStatus, 'paid');
  assert.equal((await Order.findById(dead._id)).paymentStatus, 'failed');
  assert.equal(await stockOf(product), 9);
});

test('cancelling an unpaid order releases its stock', async () => {
  const product = await makeProduct('Changed my mind', 5);
  const res = await checkout(ada, product, 3);
  await call('POST', `/orders/${res.data.orderNumber}/cancel`, { token: ada, body: { reason: 'Changed my mind' } });
  assert.equal(await stockOf(product), 5);
});

test('a payment in the wrong currency is flagged, not fulfilled', async () => {
  const product = await makeProduct('Currency', 5);
  const order = await orderFrom(await checkout(ada, product));
  await pay(order, 'USD');
  const fresh = await Order.findById(order._id);
  assert.equal(fresh.paymentStatus, 'mismatch');
  assert.match(fresh.needsAttention, /USD/);
  assert.equal(await stockOf(product), 5);
});

test('long lists come in pages, and sales leave out refunds', async () => {
  const sales = async () => (await call('GET', '/admin/overview', { token: admin })).data.kpis.sales;
  const product = await makeProduct('Refunded', 5);
  const start = await sales();
  const order = await orderFrom(await checkout(ada, product));
  await pay(order);
  assert.equal(await sales(), start + order.total);
  await call('POST', `/admin/orders/${order.orderNumber}/cancel`, { token: admin, body: { reason: 'Out of stock' } });
  assert.equal(await sales(), start);
  await call('POST', `/admin/orders/${order.orderNumber}/refund`, { token: admin });
  assert.equal(await sales(), start);

  await User.insertMany(Array.from({ length: 55 }, (_, i) => ({ name: `Extra ${i}`, email: `extra${i}@example.com`, phone: '08000000000', passwordHash: 'x' })));
  const first = (await call('GET', '/admin/customers', { token: admin })).data;
  assert.equal(first.customers.length, 50);
  assert.equal(first.total, 57);
  assert.equal((await call('GET', '/admin/customers?page=2', { token: admin })).data.customers.length, 7);
  assert.equal((await call('GET', '/admin/customers?q=ben@', { token: admin })).data.total, 1);
  const orders = (await call('GET', '/admin/orders?filter=all', { token: admin })).data;
  assert.equal(orders.page, 1);
  assert.equal(orders.orders.length, orders.total);
});
