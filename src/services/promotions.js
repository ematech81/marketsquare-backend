const crypto = require('crypto');
const Product = require('../models/Product');
const PromotionCharge = require('../models/PromotionCharge');
const Promotion = require('../models/Promotion');
const Shipment = require('../models/Shipment');
const Vendor = require('../models/Vendor');
const WalletTransaction = require('../models/WalletTransaction');
const HttpError = require('../utils/httpError');
const { atomically } = require('../utils/atomic');
const { getStoreSettings } = require('./storeSettings');
const { blockedVendorIds } = require('./sellers');
const korapay = require('./korapay');
const { notifyAdmins, notifyUser } = require('./notifications');

const DAY = 86400000;
const naira = (n) => `₦${Number(n).toLocaleString('en-NG')}`;

const running = () => ({ cancelledAt: null, startsAt: { $lte: new Date() }, endsAt: { $gt: new Date() } });

// The ids of products being promoted right now, in a new random order each time, so every advertiser gets a turn.
async function promotedIds() {
  const rows = await Promotion.find(running()).select('product');
  const ids = rows.map((r) => r.product);
  for (let i = ids.length - 1; i > 0; i -= 1) {
    const j = Math.floor(Math.random() * (i + 1));
    [ids[i], ids[j]] = [ids[j], ids[i]];
  }
  return ids;
}

// Of those, the ones a shopper can actually buy, keeping the random order. "extra" narrows them further.
async function promotedProducts({ limit = 48, extra = {} } = {}) {
  const ids = await promotedIds();
  if (ids.length === 0) return [];
  const products = await Product.find({
    $and: [{ _id: { $in: ids } }, { status: 'active', stock: { $gt: 0 } }, { vendor: { $nin: await blockedVendorIds() } }, extra],
  })
    .populate('category', 'name slug')
    .populate('vendor', 'businessName');
  const place = new Map(ids.map((id, i) => [String(id), i]));
  return products.sort((a, b) => place.get(String(a._id)) - place.get(String(b._id))).slice(0, limit);
}

async function checkProduct(product) {
  if (!product) throw new HttpError(404, 'Product not found');
  if (product.status !== 'active') throw new HttpError(400, 'Only a live product can be promoted');
  if (product.stock < 1) throw new HttpError(400, 'This product is out of stock');
  if (await Promotion.exists({ product: product._id, cancelledAt: null, endsAt: { $gt: new Date() } })) {
    throw new HttpError(409, 'This product is already being promoted');
  }
}

const create = (product, days, fields) => {
  const startsAt = new Date();
  return Promotion.create({ product: product._id, vendor: product.vendor, days, startsAt, endsAt: new Date(startsAt.getTime() + days * DAY), ...fields });
};

// A vendor pays from their available wallet balance. Taking the money and starting the promotion happen together.
async function buyPromotion(vendorId, productId, days) {
  const settings = await getStoreSettings();
  if (!settings.promotionEnabled) throw new HttpError(403, 'Promotions are not available at the moment');
  const price = days * settings.promotionPricePerDay;

  return atomically(async () => {
    const product = await Product.findOne({ _id: productId, vendor: vendorId });
    // Writing to the vendor first also makes two purchases at once take turns, so one product is not sold two.
    const debited = await Vendor.findOneAndUpdate(
      { _id: vendorId, walletBalance: { $gte: price } },
      { $inc: { walletBalance: -price } },
      { new: true }
    );
    await checkProduct(product);
    if (!debited) throw new HttpError(409, `This costs ${naira(price)}, which is more than your available wallet balance`);
    const promotion = await create(product, days, { price, source: 'wallet' });
    if (price > 0) {
      await WalletTransaction.create({ vendor: vendorId, type: 'promotion', amount: -price, note: `Promotion for ${days} days: ${product.title}` });
    }
    return promotion;
  });
}

// The admin starts one directly. "price" records money received outside the wallet (0 for a free one).
async function grantPromotion({ productId, days, price = 0, note }) {
  const product = await Product.findById(productId);
  await checkProduct(product);
  return create(product, days, { price, note, source: 'admin' });
}

// Ending one early gives back the whole days not yet used, to the wallet it came from.
async function cancelPromotion(id) {
  return atomically(async () => {
    const promotion = await Promotion.findOneAndUpdate(
      { _id: id, cancelledAt: null, endsAt: { $gt: new Date() } },
      { cancelledAt: new Date() },
      { new: true }
    );
    if (!promotion) throw new HttpError(409, 'This promotion has already ended');
    const unused = Math.min(promotion.days, Math.floor((promotion.endsAt - Date.now()) / DAY));
    // Money a vendor paid, from their wallet or through KoraPay, goes back to their wallet.
    const refund = promotion.source !== 'admin' ? Math.floor((promotion.price * unused) / promotion.days) : 0;
    if (refund > 0) {
      await Vendor.updateOne({ _id: promotion.vendor }, { $inc: { walletBalance: refund } });
      await WalletTransaction.create({ vendor: promotion.vendor, type: 'promotion_refund', amount: refund, note: `Promotion ended early, ${unused} unused days` });
      promotion.refunded = refund;
      await promotion.save();
    }
    return promotion;
  });
}

// ---------- Paying through KoraPay ----------

const DEAD = ['failed', 'cancelled', 'canceled', 'expired'];

// Opens KoraPay's payment page for a promotion. The reference starts with our prefix, so the shared router sends
// KoraPay's notification back here.
async function startCardPayment({ vendorId, customer, productId, days, returnUrl }) {
  const settings = await getStoreSettings();
  if (!settings.promotionEnabled) throw new HttpError(403, 'Promotions are not available at the moment');
  const price = days * settings.promotionPricePerDay;
  if (price < 1) throw new HttpError(400, 'Promotion is free right now. Use the wallet option');
  const prefix = process.env.KORAPAY_PREFIX;
  if (!prefix || !/^[A-Z]{3,4}$/.test(prefix)) throw new HttpError(503, 'Payments are not set up yet');
  const product = await Product.findOne({ _id: productId, vendor: vendorId });
  await checkProduct(product);

  const charge = await PromotionCharge.create({ vendor: vendorId, product: product._id, days, price, reference: `${prefix}-PRM-${crypto.randomUUID()}` });
  try {
    const started = await korapay.initializeCharge({
      amount: price,
      currency: process.env.KORAPAY_CURRENCY || 'NGN',
      reference: charge.reference,
      customer,
      redirectUrl: `${returnUrl}?pay=${charge.reference}`,
    });
    return { checkoutUrl: started.checkout_url, reference: charge.reference };
  } catch (err) {
    await PromotionCharge.updateOne({ _id: charge._id }, { status: 'failed' });
    throw err;
  }
}

// KoraPay says the money arrived. Safe to call any number of times: only the first call does anything. A payment that
// arrives after we gave up on it is still honoured.
async function confirmCharge(reference, amount, currency) {
  return atomically(async () => {
    const expected = process.env.KORAPAY_CURRENCY || 'NGN';
    const open = await PromotionCharge.findOne({ reference, status: { $in: ['pending', 'failed'] } });
    if (!open) return PromotionCharge.findOne({ reference });

    if (Number(amount) < open.price || (currency && currency !== expected)) {
      open.status = 'review';
      await open.save();
      notifyAdmins({ type: 'admin_payment_review', title: 'Promotion payment to check', body: `${reference}: KoraPay reports ${currency ?? ''} ${amount}, expected ${open.price}.`, link: '/promotions' });
      return open;
    }

    open.status = 'paid';
    open.paidAt = new Date();
    // The product may have sold out, been taken down or been promoted while they were paying. Then the money is kept
    // for them in their wallet rather than lost.
    const product = await Product.findOne({ _id: open.product, vendor: open.vendor });
    const vendor = await Vendor.findOneAndUpdate({ _id: open.vendor }, { $inc: { walletBalance: 0 } }, { new: true });
    let blocked = false;
    try {
      await checkProduct(product);
    } catch (err) {
      if (!(err instanceof HttpError)) throw err;
      blocked = true;
    }
    if (blocked) {
      open.outcome = 'wallet';
      await Vendor.updateOne({ _id: open.vendor }, { $inc: { walletBalance: open.price } });
      await WalletTransaction.create({ vendor: open.vendor, type: 'promotion_refund', amount: open.price, note: 'Your payment arrived, but the product could not be promoted' });
    } else {
      open.outcome = 'started';
      await create(product, open.days, { price: open.price, source: 'card', note: reference });
    }
    await open.save();
    notifyUser(vendor?.user, {
      type: 'promotion_paid',
      title: blocked ? 'Promotion money is in your wallet' : 'Your promotion has started',
      body: blocked ? 'We received your payment, but that product could not be promoted.' : product.title,
      link: '/promotions',
    });
    return open;
  });
}

// Asks KoraPay where a payment stands and acts on the answer.
async function checkCharge(charge) {
  if (charge.status !== 'pending') return charge;
  const answer = await korapay.verifyCharge(charge.reference);
  if (answer.status === 'success') return confirmCharge(charge.reference, answer.amount, answer.currency);
  if (DEAD.includes(answer.status)) {
    await PromotionCharge.updateOne({ _id: charge._id, status: 'pending' }, { status: 'failed' });
    return PromotionCharge.findById(charge._id);
  }
  return charge;
}

// Runs with the order payment recheck, so a missed notification never loses a vendor's payment.
async function recheckPromotionPayments(now = new Date()) {
  const open = await PromotionCharge.find({ status: 'pending', createdAt: { $lte: new Date(now.getTime() - 10 * 60 * 1000) } }).sort({ createdAt: 1 });
  for (const charge of open) {
    let after = charge;
    try {
      after = await checkCharge(charge);
    } catch (err) {
      console.error(`Could not check promotion payment ${charge.reference}:`, err.message);
    }
    if (after.status === 'pending' && charge.createdAt <= new Date(now.getTime() - 24 * 60 * 60 * 1000)) {
      await PromotionCharge.updateOne({ _id: charge._id, status: 'pending' }, { status: 'failed' });
    }
  }
}

// A promotion for the dashboard, with how many units sold while it ran (not necessarily because of it).
async function describe(p) {
  const until = p.cancelledAt ?? p.endsAt;
  const [sold] = p.product
    ? await Shipment.aggregate([
        { $match: { status: { $ne: 'cancelled' }, createdAt: { $gte: p.startsAt, $lte: until } } },
        { $unwind: '$items' },
        { $match: { 'items.product': p.product._id } },
        { $group: { _id: null, units: { $sum: '$items.quantity' } } },
      ])
    : [];
  return {
    id: p._id,
    product: p.product && { id: p.product._id, title: p.product.title, slug: p.product.slug, image: p.product.images[0]?.url ?? null },
    seller: p.vendor?.businessName ?? 'Square Market',
    days: p.days,
    startsAt: p.startsAt,
    endsAt: p.endsAt,
    price: p.price,
    refunded: p.refunded,
    source: p.source,
    note: p.note,
    status: p.cancelledAt ? 'cancelled' : p.endsAt > new Date() ? 'running' : 'ended',
    unitsSold: sold?.units ?? 0,
  };
}

async function listPromotions(filter = {}) {
  const rows = await Promotion.find(filter).sort({ createdAt: -1 }).limit(100).populate('product', 'title slug images').populate('vendor', 'businessName');
  return Promise.all(rows.map(describe));
}

module.exports = {
  promotedProducts,
  buyPromotion,
  grantPromotion,
  cancelPromotion,
  listPromotions,
  startCardPayment,
  confirmCharge,
  checkCharge,
  recheckPromotionPayments,
};
