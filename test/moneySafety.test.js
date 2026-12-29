// Ways money could be lost or a vendor could cheat: delivery codes, refunds, suspended vendors, late payments and
// changes to live listings.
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
const User = require('../src/models/User');
const Order = require('../src/models/Order');
const Cart = require('../src/models/Cart');
const Product = require('../src/models/Product');
const Shipment = require('../src/models/Shipment');
const Vendor = require('../src/models/Vendor');
const WalletTransaction = require('../src/models/WalletTransaction');

let mongod;
let server;
let base;
let admin;
let ada; // the customer
let rider; // a vendor who delivers their own orders
let store; // a vendor Square Market delivers for
let other; // a second such vendor
let category;

const call = async (method, path, { token, body, headers } = {}) => {
  const res = await fetch(base + path, {
    method,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}), ...headers },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, data: await res.json() };
};

const register = async (email) =>
  (await call('POST', '/auth/register', { body: { name: 'Test User', email, phone: '08031234567', password: 'password123' } })).data.token;

async function makeVendor(email) {
  const token = await register(email);
  const apply = await call('POST', '/vendors/apply', {
    token,
    body: { businessName: `Shop of ${email.split('@')[0]}`, category: 'Fashion', state: 'Lagos', city: 'Ikeja', phone: '08031234567', idType: 'nin', idNumber: '12345678901', bank: { bankName: 'GTBank', accountNumber: '0123456789', accountName: 'Test User' } },
  });
  const id = apply.data.vendor._id;
  await call('PATCH', `/admin/vendors/${id}/status`, { token: admin, body: { status: 'approved' } });
  return { token, id };
}

const productBody = (title, extra = {}) => ({
  title,
  description: 'A long enough description',
  category,
  price: 5000,
  stock: 100,
  images: [{ url: 'https://res.cloudinary.com/demo/image/upload/a.jpg' }],
  status: 'active',
  ...extra,
});

async function makeProduct(vendor, title) {
  const id = (await call('POST', '/vendor/products', { token: vendor.token, body: productBody(title) })).data.product._id;
  await call('PATCH', `/admin/products/${id}/review`, { token: admin, body: { decision: 'approve' } });
  return id;
}

const address = { fullName: 'Ada Obi', phone: '08031234567', street: '12 Allen Avenue', city: 'Ikeja', state: 'Lagos' };

// Fills an empty cart with one of each product and checks out.
async function checkout(productIds, paymentMethod = 'online') {
  await Cart.deleteMany({});
  for (const productId of productIds) await call('POST', '/cart/items', { token: ada, body: { productId, quantity: 1 } });
  return call('POST', '/orders/checkout', { token: ada, body: { address, paymentMethod } });
}

async function payWebhook(data) {
  const signature = crypto.createHmac('sha256', process.env.KORAPAY_SECRET_KEY).update(JSON.stringify(data)).digest('hex');
  return call('POST', '/webhooks/korapay', { body: { event: 'charge.success', data }, headers: { 'x-korapay-signature': signature } });
}

const paymentFor = (order) => ({ reference: order.checkoutReference, status: 'success', amount: order.total, currency: 'NGN' });
const findOrder = (res) => Order.findOne({ orderNumber: res.data.orderNumber });

async function paidOrder(productIds) {
  const order = await findOrder(await checkout(productIds));
  await payWebhook(paymentFor(order));
  return order;
}

const shipmentOf = (order, vendor) => Shipment.findOne({ order: order._id, vendor: vendor.id });
const vendorStep = (vendor, shipment, body) => call('PATCH', `/vendor/shipments/${shipment._id}/status`, { token: vendor.token, body });
const adminStep = (shipment, status) => call('PATCH', `/admin/shipments/${shipment._id}/status`, { token: admin, body: { status } });
const report = (order, shipment) =>
  call('POST', `/orders/${order.orderNumber}/shipments/${shipment._id}/report`, { token: ada, body: { reason: 'It never arrived at all' } });
const decide = (shipment, resolution) => call('POST', `/admin/shipments/${shipment._id}/dispute`, { token: admin, body: { resolution } });

// Takes the self-delivering vendor's package as far as "on its way".
async function shipByRider(order) {
  const shipment = await shipmentOf(order, rider);
  await vendorStep(rider, shipment, { status: 'confirmed' });
  await vendorStep(rider, shipment, { status: 'packed' });
  const response = await vendorStep(rider, shipment, { status: 'shipped', courierName: 'Musa' });
  return { shipment: await shipmentOf(order, rider), response };
}

let riderProduct;
let storeProduct;
let otherProduct;

before(async () => {
  mongod = await MongoMemoryReplSet.create({ replSet: { count: 1 }, instanceOpts: [{ launchTimeout: 120000 }] });
  await mongoose.connect(mongod.getUri());
  await Promise.all(Object.values(mongoose.models).map((m) => m.init()));
  server = app.listen(0);
  base = `http://localhost:${server.address().port}/api`;
  korapay.initializeCharge = async (a) => ({ checkout_url: `https://checkout.korapay.com/${a.reference}/pay` });

  await User.create({ name: 'Admin', email: 'admin@example.com', phone: '08000000000', passwordHash: await bcrypt.hash('adminpass123', 4), role: 'admin' });
  admin = (await call('POST', '/auth/login', { body: { email: 'admin@example.com', password: 'adminpass123' } })).data.token;
  ada = await register('ada@example.com');
  await call('PUT', '/admin/delivery-zones', { token: admin, body: { zones: [{ state: 'Lagos', fee: 2500, estimatedDays: 2 }] } });
  category = (await call('POST', '/admin/categories', { token: admin, body: { name: 'Fashion' } })).data.category._id;
  rider = await makeVendor('rider@example.com');
  store = await makeVendor('store@example.com');
  other = await makeVendor('other@example.com');
  await call('PUT', '/vendor/delivery', { token: rider.token, body: { mode: 'self', rates: [{ state: 'Lagos', fee: 1000 }] } });
  riderProduct = await makeProduct(rider, 'Rider item');
  storeProduct = await makeProduct(store, 'Store item');
  otherProduct = await makeProduct(other, 'Other item');
});

after(async () => {
  server.close();
  await mongoose.disconnect();
  await mongod.stop();
});

test('the delivery code is never sent back to the vendor', async () => {
  const order = await paidOrder([riderProduct]);
  const { shipment, response } = await shipByRider(order);
  assert.equal(response.status, 200);
  assert.match(shipment.deliveryCode, /^\d{6}$/);
  assert.equal(JSON.stringify(response.data).includes('deliveryCode'), false);
  // The customer and the admin still see it.
  const mine = await call('GET', `/orders/${order.orderNumber}`, { token: ada });
  assert.equal(mine.data.order.shipments[0].deliveryCode, shipment.deliveryCode);
  const theirs = await call('GET', `/admin/orders/${order.orderNumber}`, { token: admin });
  assert.equal(theirs.data.order.shipments[0].deliveryCode, shipment.deliveryCode);
});

test('guessing the code many times at once still only gets 5 tries', async () => {
  const order = await paidOrder([riderProduct]);
  const { shipment } = await shipByRider(order);
  const guesses = Array.from({ length: 41 }, (_, i) => String(i).padStart(6, '0'))
    .filter((c) => c !== shipment.deliveryCode)
    .slice(0, 40);
  const results = await Promise.all(guesses.map((code) => vendorStep(rider, shipment, { status: 'delivered', code })));
  assert.equal(results.filter((r) => r.status === 400).length, 5);
  assert.equal(results.filter((r) => r.status === 429).length, 35);
  assert.equal((await vendorStep(rider, shipment, { status: 'delivered', code: shipment.deliveryCode })).status, 429);
});

test('a vendor cancelling a paid package records a refund, which grows with each further package', async () => {
  const order = await paidOrder([storeProduct, otherProduct]);
  const first = await shipmentOf(order, store);
  assert.equal((await vendorStep(store, first, { status: 'cancelled' })).status, 200);
  let fresh = await Order.findById(order._id);
  assert.equal(fresh.refund.status, 'due');
  assert.equal(fresh.refund.amount, 7500);

  // Sent, then the other package is cancelled: only the new amount is owed.
  assert.equal((await call('POST', `/admin/orders/${order.orderNumber}/refund`, { token: admin })).status, 200);
  await vendorStep(other, await shipmentOf(order, other), { status: 'cancelled' });
  fresh = await Order.findById(order._id);
  assert.equal(fresh.refund.status, 'due');
  assert.equal(fresh.refund.amount, 7500);
  assert.equal(fresh.refund.refunded, 7500);
});

test('two cancellations of one package at once return the stock and record the refund only once', async () => {
  const order = await paidOrder([storeProduct]);
  const shipment = await shipmentOf(order, store);
  const before = (await Product.findById(storeProduct)).stock;
  const both = await Promise.all([vendorStep(store, shipment, { status: 'cancelled' }), adminStep(shipment, 'cancelled')]);
  assert.deepEqual(both.map((r) => r.status).sort(), [200, 409]);
  assert.equal((await Product.findById(storeProduct)).stock, before + 1);
  assert.equal((await Order.findById(order._id)).refund.amount, order.total);
});

test('cancelling the rest of a partly cancelled order does not refund the first package twice', async () => {
  const order = await paidOrder([storeProduct, otherProduct]);
  await vendorStep(store, await shipmentOf(order, store), { status: 'cancelled' });
  await call('POST', `/admin/orders/${order.orderNumber}/cancel`, { token: admin, body: { reason: 'Out of stock' } });
  assert.equal((await Order.findById(order._id)).refund.amount, order.total);
});

test('after a refund decision the package is closed: it cannot be delivered, paid for or reported again', async () => {
  const order = await paidOrder([riderProduct]);
  const { shipment } = await shipByRider(order);
  await report(order, shipment);
  const decision = await decide(shipment, 'refund');
  assert.equal(decision.status, 200);
  assert.equal(decision.data.refundDue, order.total);

  const late = await vendorStep(rider, shipment, { status: 'delivered', code: shipment.deliveryCode });
  assert.equal(late.status, 409);
  assert.equal(await WalletTransaction.countDocuments({ shipment: shipment._id }), 0);
  assert.equal((await Order.findById(order._id)).refund.amount, order.total);
  assert.equal((await report(order, shipment)).status, 409);
});

test('pay on delivery: cancelling the last package after the others arrived marks the order paid', async () => {
  const order = await findOrder(await checkout([storeProduct, otherProduct], 'cod'));
  const delivered = await shipmentOf(order, store);
  for (const status of ['confirmed', 'packed', 'shipped', 'delivered']) await adminStep(delivered, status);
  await vendorStep(other, await shipmentOf(order, other), { status: 'cancelled' });
  const fresh = await Order.findById(order._id);
  assert.equal(fresh.paymentStatus, 'paid');
  assert.equal(fresh.paidAmount, 7500);
  assert.equal(fresh.refund?.status, undefined); // the cancelled package was never paid for
});

test('cancelled pay-on-delivery orders do not count towards the limit of open ones', async () => {
  await Order.deleteMany({ paymentStatus: 'cod' });
  for (let i = 0; i < 4; i += 1) {
    const res = await checkout([storeProduct], 'cod');
    assert.equal(res.status, 201);
    const order = await findOrder(res);
    // Cancelled by the vendor on some, by the customer on others.
    if (i % 2) await vendorStep(store, await shipmentOf(order, store), { status: 'cancelled' });
    else await call('POST', `/orders/${order.orderNumber}/cancel`, { token: ada, body: { reason: 'Changed my mind' } });
    assert.ok((await Order.findById(order._id)).cancelledAt);
  }
});

test('a payment that arrives after the order was marked failed is still honoured and flagged', async () => {
  const order = await findOrder(await checkout([storeProduct]));
  await Order.updateOne({ _id: order._id }, { paymentStatus: 'failed' });
  await payWebhook(paymentFor(order));
  const fresh = await Order.findById(order._id);
  assert.equal(fresh.paymentStatus, 'paid');
  assert.match(fresh.needsAttention, /marked failed/);
  assert.ok(await shipmentOf(order, store));
});

test('a suspended vendor cannot sell, and can again once approved', async () => {
  const slug = (await Product.findById(otherProduct)).slug;
  await Cart.deleteMany({});
  await call('POST', '/cart/items', { token: ada, body: { productId: otherProduct, quantity: 1 } });
  await call('PATCH', `/admin/vendors/${other.id}/status`, { token: admin, body: { status: 'suspended' } });

  assert.equal((await call('GET', '/cart', { token: ada })).data.items.length, 0);
  assert.equal((await call('POST', '/orders/checkout', { token: ada, body: { address } })).status, 400);
  assert.equal((await call('POST', '/cart/items', { token: ada, body: { productId: otherProduct, quantity: 1 } })).status, 404);
  assert.equal((await call('GET', `/products/${slug}`)).status, 404);
  assert.equal((await call('GET', `/products/${slug}/reviews`)).status, 404);
  assert.equal((await call('GET', '/products?q=Other')).data.total, 0);

  await Vendor.updateOne({ _id: other.id }, { status: 'approved' });
  assert.equal((await call('GET', `/products/${slug}`)).status, 200);
});

test('changing anything customers can see sends a live listing back for review', async () => {
  const changes = [
    { highlights: ['Pay me directly'] },
    { brand: 'Another brand' },
    { details: [{ label: 'Weight', value: '1 kg' }] },
    { tags: ['new'] },
    { variants: [{ name: 'Size', options: ['S'] }] },
    { seoTitle: 'Another title' },
    { images: [{ url: 'https://res.cloudinary.com/demo/image/upload/a.jpg', alt: 'Another description' }] },
    { slug: 'another-address' },
  ];
  for (const [i, change] of changes.entries()) {
    const id = await makeProduct(store, `Listing ${i}`);
    const res = await call('PUT', `/vendor/products/${id}`, { token: store.token, body: productBody(`Listing ${i}`, change) });
    assert.equal(res.data.product.status, 'pending', JSON.stringify(change));
  }
  const id = await makeProduct(store, 'Price only');
  const res = await call('PUT', `/vendor/products/${id}`, { token: store.token, body: productBody('Price only', { price: 6000, stock: 3 }) });
  assert.equal(res.data.product.status, 'active');
});
