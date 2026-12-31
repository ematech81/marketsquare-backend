// Paid promotion: who pays, what shoppers see, and what comes back when one is ended early.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const bcrypt = require('bcryptjs');
const { MongoMemoryReplSet } = require('mongodb-memory-server');

process.env.JWT_SECRET = 'test-secret';
process.env.KORAPAY_SECRET_KEY = 'sk_test_unit';
process.env.KORAPAY_PREFIX = 'SQM';

const crypto = require('crypto');
const app = require('../src/app');
const korapay = require('../src/services/korapay');
const PromotionCharge = require('../src/models/PromotionCharge');
const { recheckPromotionPayments } = require('../src/services/promotions');
const User = require('../src/models/User');
const Vendor = require('../src/models/Vendor');
const Product = require('../src/models/Product');
const Promotion = require('../src/models/Promotion');
const Category = require('../src/models/Category');
const WalletTransaction = require('../src/models/WalletTransaction');

let mongod;
let server;
let base;
let admin;
let seller;
let vendor;
let category;
let mine;
let other;

const call = async (method, path, { token, body } = {}) => {
  const res = await fetch(base + path, {
    method,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, data: await res.json() };
};
const login = async (email) => (await call('POST', '/auth/login', { body: { email, password: 'password123' } })).data.token;
const listing = (title, extra) =>
  Product.create({ title, slug: title.toLowerCase().replace(/\W+/g, '-'), description: 'A good product.', category: category._id, price: 5000, stock: 5, status: 'active', ...extra });

before(async () => {
  mongod = await MongoMemoryReplSet.create({ replSet: { count: 1 }, instanceOpts: [{ launchTimeout: 90000 }] });
  await mongoose.connect(mongod.getUri());
  await Promise.all(Object.values(mongoose.models).map((m) => m.init()));
  server = app.listen(0);
  base = `http://127.0.0.1:${server.address().port}/api`;
  const password = await bcrypt.hash('password123', 10);
  await User.create({ name: 'Boss', email: 'boss@example.com', phone: '08030000000', passwordHash: password, role: 'admin' });
  const owner = await User.create({ name: 'Sam', email: 'sam@example.com', phone: '08030000001', passwordHash: password, role: 'vendor' });
  vendor = await Vendor.create({ user: owner._id, businessName: 'Sam Stores', phone: '08030000001', status: 'approved', walletBalance: 10000, category: 'Fashion', city: 'Ikeja', state: 'Lagos', idType: 'nin', idNumber: '12345678901', bank: { bankName: 'GTBank', accountNumber: '0123456789', accountName: 'Sam Stores' } });
  category = await Category.create({ name: 'Fashion', slug: 'fashion' });
  mine = await listing('Blue Running Shoe', { vendor: vendor._id });
  other = await listing('House Leather Belt');
  admin = await login('boss@example.com');
  seller = await login('sam@example.com');
});

after(async () => {
  server.close();
  await mongoose.disconnect();
  await mongod.stop();
});

const balance = async () => (await Vendor.findById(vendor._id)).walletBalance;
const buy = (productId, days = 7) => call('POST', '/vendor/promotions', { token: seller, body: { productId, days } });

test('a vendor cannot promote what they cannot pay for, or someone else\'s product', async () => {
  assert.equal((await buy(String(mine._id), 30)).status, 409); // 30 x 500 = 15,000, more than the wallet holds
  assert.equal((await buy(String(other._id))).status, 404);
  assert.equal(await balance(), 10000);
  assert.equal(await Promotion.countDocuments(), 0);
});

test('buying takes the money from the wallet once, even when asked twice at the same moment', async () => {
  const results = await Promise.all([buy(String(mine._id)), buy(String(mine._id))]);
  assert.deepEqual(results.map((r) => r.status).sort(), [201, 409]);
  assert.equal(await balance(), 6500);
  assert.equal(await WalletTransaction.countDocuments({ vendor: vendor._id, type: 'promotion', amount: -3500 }), 1);
});

test('shoppers see it labelled Sponsored in the row, in search and as a suggestion', async () => {
  const row = (await call('GET', '/promoted')).data.products;
  assert.deepEqual(row.map((p) => [p.title, p.sponsored]), [['Blue Running Shoe', true]]);
  assert.equal((await call('GET', '/products?q=shoe')).data.sponsored.length, 1);
  assert.equal((await call('GET', '/products?q=belt')).data.sponsored.length, 0);
  const suggested = (await call('GET', `/recommended?for=${other._id}`)).data.products;
  assert.equal(suggested[0].title, 'Blue Running Shoe');
  assert.equal(suggested[0].sponsored, true);
  // Never the thing already being looked at.
  assert.ok((await call('GET', `/recommended?for=${mine._id}`)).data.products.every((p) => p.title !== 'Blue Running Shoe'));
});

test('it is not shown while out of stock or while the seller is suspended', async () => {
  await Product.updateOne({ _id: mine._id }, { stock: 0 });
  assert.equal((await call('GET', '/promoted')).data.products.length, 0);
  await Product.updateOne({ _id: mine._id }, { stock: 5 });
  await Vendor.updateOne({ _id: vendor._id }, { status: 'suspended' });
  assert.equal((await call('GET', '/promoted')).data.products.length, 0);
  await Vendor.updateOne({ _id: vendor._id }, { status: 'approved' });
});

test('ending it early gives back the unused whole days, once', async () => {
  const promotion = await Promotion.findOne({ product: mine._id });
  const res = await call('PATCH', `/admin/promotions/${promotion._id}/cancel`, { token: admin });
  assert.equal(res.status, 200);
  assert.equal(res.data.promotion.refunded, 3000); // 6 whole days of 7 were left
  assert.equal(await balance(), 9500);
  assert.equal((await call('PATCH', `/admin/promotions/${promotion._id}/cancel`, { token: admin })).status, 409);
  assert.equal(await balance(), 9500);
});

test('the admin can promote any product and record money received, and the income is counted', async () => {
  const res = await call('POST', '/admin/promotions', { token: admin, body: { productId: String(other._id), days: 10, price: 4000, note: 'Paid by transfer' } });
  assert.equal(res.status, 201);
  assert.equal((await call('POST', '/admin/promotions', { token: seller, body: { productId: String(mine._id), days: 10 } })).status, 403);
  const list = (await call('GET', '/admin/promotions', { token: admin })).data;
  assert.equal(list.earned, 4500); // 500 kept from the cancelled one, plus 4,000
  assert.equal((await call('GET', '/admin/earnings', { token: admin })).data.promotions, 4500);
});

// KoraPay's signed notification.
const paid = (reference, amount) => {
  const data = { reference, status: 'success', amount, currency: 'NGN' };
  const signature = crypto.createHmac('sha256', process.env.KORAPAY_SECRET_KEY).update(JSON.stringify(data)).digest('hex');
  return fetch(`${base}/webhooks/korapay`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-korapay-signature': signature }, body: JSON.stringify({ event: 'charge.success', data }) });
};
let asked;
const payByCard = async (productId) => {
  korapay.initializeCharge = async (request) => {
    asked = request;
    return { checkout_url: 'https://pay.example/abc' };
  };
  return call('POST', '/vendor/promotions/pay', { token: seller, body: { productId, days: 7 } });
};

test('a vendor with an empty wallet can pay through KoraPay, and it starts only once the money arrives', async () => {
  await Vendor.updateOne({ _id: vendor._id }, { walletBalance: 0 });
  await Promotion.deleteMany({});
  const res = await payByCard(String(mine._id));
  assert.equal(res.status, 201);
  assert.equal(res.data.checkoutUrl, 'https://pay.example/abc');
  assert.equal(asked.amount, 3500);
  assert.match(asked.reference, /^SQM-PRM-/);
  assert.match(asked.redirectUrl, /\/promotions\?pay=SQM-PRM-/);
  assert.equal(await Promotion.countDocuments(), 0);

  // The notification twice, and the vendor's return: one promotion.
  await paid(asked.reference, 3500);
  await paid(asked.reference, 3500);
  const back = await call('POST', '/vendor/promotions/confirm', { token: seller, body: { reference: asked.reference } });
  assert.deepEqual(back.data, { status: 'paid', outcome: 'started', placement: 'sponsored' });
  assert.equal(await Promotion.countDocuments({ source: 'card', price: 3500 }), 1);
  assert.equal(await balance(), 0);
});

test('a second payment for a product already promoted goes to the wallet instead of being lost', async () => {
  const charge = await PromotionCharge.create({ vendor: vendor._id, product: mine._id, days: 7, price: 3500, reference: 'SQM-PRM-second' });
  await paid(charge.reference, 3500);
  assert.equal((await PromotionCharge.findById(charge._id)).outcome, 'wallet');
  assert.equal(await balance(), 3500);
  assert.equal(await Promotion.countDocuments(), 1);
});

test('too little money starts nothing', async () => {
  await Promotion.deleteMany({});
  await payByCard(String(mine._id));
  await paid(asked.reference, 100);
  assert.equal((await PromotionCharge.findOne({ reference: asked.reference })).status, 'review');
  assert.equal(await Promotion.countDocuments(), 0);
});

test('a missed notification is caught by the recheck', async () => {
  await payByCard(String(mine._id));
  korapay.verifyCharge = async () => ({ status: 'success', amount: 3500, currency: 'NGN' });
  await recheckPromotionPayments(new Date(Date.now() + 11 * 60 * 1000));
  assert.equal((await PromotionCharge.findOne({ reference: asked.reference })).status, 'paid');
  assert.equal(await Promotion.countDocuments({ source: 'card' }), 1);
});

const design = { title: 'Shoe banner', image: { url: 'https://res.cloudinary.com/demo/image/upload/shoe.jpg' }, alt: 'Blue running shoe' };
const publish = (id) => call('POST', `/admin/promotions/${id}/publish`, { token: admin, body: design });
const homepage = async () => (await call('GET', '/banners')).data.banners;

test('a paid banner goes live at once with a ready-made design that follows the product', async () => {
  await Promotion.deleteMany({});
  await Product.updateOne({ _id: mine._id }, { images: [{ url: 'https://res.cloudinary.com/demo/image/upload/shoe.jpg' }] });
  await Vendor.updateOne({ _id: vendor._id }, { walletBalance: 30000 });
  const { data } = await call('POST', '/vendor/promotions', { token: seller, body: { productId: String(mine._id), days: 7, placement: 'banner' } });
  assert.ok(data.promotion.startsAt);
  const [slide] = await homepage();
  assert.deepEqual([slide.card.title, slide.card.price, slide.link, slide.image], ['Blue Running Shoe', 5000, '/products/blue-running-shoe', undefined]);
  await Product.updateOne({ _id: mine._id }, { price: 4500 });
  assert.equal((await homepage())[0].card.price, 4500);
  await Product.updateOne({ _id: mine._id }, { stock: 0 });
  assert.equal((await homepage()).length, 0);
  await Product.updateOne({ _id: mine._id }, { stock: 5, price: 5000 });

  const [row] = (await call('GET', '/admin/banners', { token: admin })).data.banners;
  assert.equal((await call('PATCH', `/admin/banners/${row._id}/theme`, { token: admin, body: { theme: 'royal' } })).status, 200);
  assert.equal((await homepage())[0].card.theme, 'royal');
  // Uploading a design replaces the ready-made one.
  await call('PUT', `/admin/banners/${row._id}`, { token: admin, body: design });
  const [own] = await homepage();
  assert.deepEqual([own.card, own.image], [undefined, design.image.url]);
});

test('with automatic publishing off, a paid banner waits, and the paid days start when it is published', async () => {
  await call('PUT', '/admin/settings', { token: admin, body: { defaultCommissionRate: 10, minPayoutAmount: 10000, bannerAutoPublish: false } });
  await Promotion.deleteMany({});
  await mongoose.model('Banner').deleteMany({});
  await Vendor.updateOne({ _id: vendor._id }, { walletBalance: 30000 });
  const bought = await call('POST', '/vendor/promotions', { token: seller, body: { productId: String(mine._id), days: 7, placement: 'banner' } });
  assert.equal(bought.status, 201);
  assert.equal(await balance(), 25000); // one week
  assert.equal(bought.data.promotion.startsAt, undefined);
  assert.equal((await homepage()).length, 0);
  // It is not also a Sponsored product.
  assert.equal((await call('GET', '/promoted')).data.products.length, 0);

  assert.equal((await call('POST', `/admin/promotions/${bought.data.promotion._id}/publish`, { token: seller, body: design })).status, 403);
  assert.equal((await publish(bought.data.promotion._id)).status, 201);
  assert.equal((await publish(bought.data.promotion._id)).status, 409);
  const [slide] = await homepage();
  assert.equal(slide.link, '/products/blue-running-shoe');
  const started = await Promotion.findById(bought.data.promotion._id);
  assert.equal(Math.round((started.endsAt - started.startsAt) / 86400000), 7);
});

test('a waiting banner can be published with a ready-made design', async () => {
  const second = await listing('Green Shoe', { vendor: vendor._id, images: [{ url: 'https://res.cloudinary.com/demo/image/upload/green.jpg' }] });
  const { data } = await call('POST', '/admin/promotions', { token: admin, body: { productId: String(second._id), days: 7, placement: 'banner' } });
  assert.equal((await call('POST', `/admin/promotions/${data.promotion._id}/publish`, { token: admin, body: { ready: true } })).status, 201);
  assert.ok((await homepage()).some((s) => s.card?.title === 'Green Shoe'));
  await call('PATCH', `/admin/promotions/${data.promotion._id}/cancel`, { token: admin });
  await Product.deleteOne({ _id: second._id });
});

test('a paid banner cannot be hidden or removed, and ending it refunds the unused days and takes it down', async () => {
  const [row] = (await call('GET', '/admin/banners', { token: admin })).data.banners;
  assert.equal((await call('PATCH', `/admin/banners/${row._id}/active`, { token: admin, body: { active: false } })).status, 409);
  assert.equal((await call('DELETE', `/admin/banners/${row._id}`, { token: admin })).status, 409);
  await call('PATCH', `/admin/promotions/${row.promotion}/cancel`, { token: admin });
  assert.equal(await balance(), 25000 + 4285); // 6 whole days of 7
  assert.equal((await homepage()).length, 0);
});

test('turning a request down before it is published gives all the money back', async () => {
  const before = await balance();
  const { data } = await call('POST', '/vendor/promotions', { token: seller, body: { productId: String(mine._id), days: 7, placement: 'banner' } });
  await call('PATCH', `/admin/promotions/${data.promotion._id}/cancel`, { token: admin });
  assert.equal(await balance(), before);
});

test('only as many banners are sold as there are slots, and a late payment goes to the wallet', async () => {
  await Promotion.deleteMany({});
  await Vendor.updateOne({ _id: vendor._id }, { walletBalance: 100000 });
  await call('PUT', '/admin/settings', { token: admin, body: { defaultCommissionRate: 10, minPayoutAmount: 10000, bannerSlots: 1 } });
  await payByCard(String(mine._id)); // a sponsored payment, not a banner
  const second = await listing('Red Shoe', { vendor: vendor._id });
  const buyBanner = (id) => call('POST', '/vendor/promotions', { token: seller, body: { productId: String(id), days: 7, placement: 'banner' } });
  const both = await Promise.all([buyBanner(mine._id), buyBanner(second._id)]);
  assert.deepEqual(both.map((r) => r.status).sort(), [201, 409]);
  assert.equal(await balance(), 95000);
  assert.equal((await call('GET', '/vendor/promotions', { token: seller })).data.bannerSlotsLeft, 0);

  const loser = both[0].status === 201 ? second : mine;
  const charge = await PromotionCharge.create({ vendor: vendor._id, product: loser._id, days: 7, price: 5000, placement: 'banner', reference: 'SQM-PRM-full' });
  await paid(charge.reference, 5000);
  assert.equal((await PromotionCharge.findById(charge._id)).outcome, 'wallet');
  assert.equal(await balance(), 100000);
});

test('a banner comes off the homepage by itself when its days end', async () => {
  const booking = await Promotion.findOne({ placement: 'banner' });
  await publish(booking._id);
  assert.equal((await homepage()).length, 1);
  await mongoose.model('Banner').updateOne({ promotion: booking._id }, { endsAt: new Date(Date.now() - 1000) });
  assert.equal((await homepage()).length, 0);
});

test('when promotions are switched off, vendors cannot buy', async () => {
  await call('PUT', '/admin/settings', { token: admin, body: { defaultCommissionRate: 10, minPayoutAmount: 10000, promotionEnabled: false } });
  assert.equal((await buy(String(mine._id))).status, 403);
});
