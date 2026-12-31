const crypto = require('crypto');
const Banner = require('../models/Banner');
const Product = require('../models/Product');
const Setting = require('../models/Setting');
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

const BANNER = 'banner';
const running = () => ({ placement: { $ne: BANNER }, cancelledAt: null, startsAt: { $lte: new Date() }, endsAt: { $gt: new Date() } });
// Bookings that are not over: running ones, and paid banners still waiting for their design.
const notOver = () => ({ cancelledAt: null, $or: [{ endsAt: null }, { endsAt: { $gt: new Date() } }] });
const openBanners = () => ({ placement: BANNER, ...notOver() });

const bannerSlotsLeft = async (settings) => Math.max(0, settings.bannerSlots - (await Promotion.countDocuments(openBanners())));
// Sponsored is priced per day, a banner per week.
const priceOf = (settings, placement, days) =>
  placement === BANNER ? Math.round((days / 7) * settings.bannerPricePerWeek) : days * settings.promotionPricePerDay;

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

// Is there a banner slot free? Every banner sale writes to one shared record first, so two sales at the same moment
// take turns and the last slot is not sold twice. Call inside atomically().
async function takeBannerSlot(settings) {
  await Setting.updateOne({ key: 'banner-slots' }, { $inc: { 'values.sales': 1 } }, { upsert: true });
  if ((await bannerSlotsLeft(settings)) < 1) throw new HttpError(409, 'All banner slots are taken right now. Please try again later');
}

async function checkProduct(product, placement = 'sponsored') {
  if (!product) throw new HttpError(404, 'Product not found');
  if (product.status !== 'active') throw new HttpError(400, 'Only a live product can be promoted');
  if (product.stock < 1) throw new HttpError(400, 'This product is out of stock');
  const kind = placement === BANNER ? BANNER : { $ne: BANNER };
  if (await Promotion.exists({ product: product._id, placement: kind, ...notOver() })) {
    throw new HttpError(409, placement === BANNER ? 'This product already has a banner booked' : 'This product is already being promoted');
  }
}

// A sponsored promotion starts at once. A banner waits for its design: its paid days start when it is published.
async function create(product, days, fields) {
  const startsAt = new Date();
  const dates = fields.placement === BANNER ? {} : { startsAt, endsAt: new Date(startsAt.getTime() + days * DAY) };
  const promotion = await Promotion.create({ product: product._id, vendor: product.vendor, days, ...dates, ...fields });
  if (fields.placement !== BANNER) return promotion;

  const { bannerAutoPublish } = await getStoreSettings();
  if (bannerAutoPublish) await goLive(promotion, product);
  if (fields.source !== 'admin') {
    notifyAdmins(
      bannerAutoPublish
        ? { type: 'admin_banner_live', title: 'A new paid banner is live', body: `${product.title}, for ${days} days. You can change its design or end it.`, link: '/banners' }
        : { type: 'admin_banner_request', title: 'A banner to publish', body: `${product.title}: paid for ${days} days on the homepage banner.`, link: '/promotions' }
    );
  }
  return promotion;
}

// Puts a booked banner on the homepage and starts its paid days. Without an uploaded design it gets a ready-made one.
// Call inside atomically().
async function goLive(booking, product, design) {
  const startsAt = new Date();
  booking.startsAt = startsAt;
  booking.endsAt = new Date(startsAt.getTime() + booking.days * DAY);
  await booking.save();
  const [last, drawn] = await Promise.all([Banner.findOne().sort({ order: -1 }), Banner.countDocuments({ theme: { $ne: null } })]);
  const banner = await Banner.create({
    ...(design ?? { title: product.title.slice(0, 80), alt: product.title.slice(0, 125), theme: Banner.THEMES[drawn % Banner.THEMES.length] }),
    product: product._id,
    link: `/products/${product.slug}`,
    order: (last?.order ?? -1) + 1,
    promotion: booking._id,
    endsAt: booking.endsAt,
  });
  const vendor = booking.vendor && (await Vendor.findById(booking.vendor).select('user'));
  if (vendor) {
    notifyUser(vendor.user, { type: 'banner_live', title: 'Your banner is on the homepage', body: `${product.title}, for ${booking.days} days.`, link: '/promotions' });
  }
  return banner;
}

// A vendor pays from their available wallet balance. Taking the money and starting the promotion happen together.
async function buyPromotion(vendorId, productId, days, placement = 'sponsored') {
  const settings = await getStoreSettings();
  if (!settings.promotionEnabled) throw new HttpError(403, 'Promotions are not available at the moment');
  const price = priceOf(settings, placement, days);

  return atomically(async () => {
    const product = await Product.findOne({ _id: productId, vendor: vendorId });
    // Writing to the vendor first also makes two purchases at once take turns, so one product is not sold two.
    const debited = await Vendor.findOneAndUpdate(
      { _id: vendorId, walletBalance: { $gte: price } },
      { $inc: { walletBalance: -price } },
      { new: true }
    );
    await checkProduct(product, placement);
    if (placement === BANNER) await takeBannerSlot(settings);
    if (!debited) throw new HttpError(409, `This costs ${naira(price)}, which is more than your available wallet balance`);
    const promotion = await create(product, days, { price, placement, source: 'wallet' });
    if (price > 0) {
      const what = placement === BANNER ? 'Homepage banner' : 'Promotion';
      await WalletTransaction.create({ vendor: vendorId, type: 'promotion', amount: -price, note: `${what} for ${days} days: ${product.title}` });
    }
    return promotion;
  });
}

// The admin starts one directly. "price" records money received outside the wallet (0 for a free one).
async function grantPromotion({ productId, days, price = 0, note, placement = 'sponsored' }) {
  const settings = await getStoreSettings();
  return atomically(async () => {
    const product = await Product.findById(productId);
    await checkProduct(product, placement);
    if (placement === BANNER) await takeBannerSlot(settings);
    return create(product, days, { price, note, placement, source: 'admin' });
  });
}

// The admin publishes a waiting banner, with their own design or (null) a ready-made one.
async function publishBanner(id, design) {
  return atomically(async () => {
    const booking = await Promotion.findOne({ _id: id, placement: BANNER, cancelledAt: null, startsAt: null });
    if (!booking) throw new HttpError(409, 'This banner is not waiting for a design');
    const product = await Product.findById(booking.product);
    if (!product || product.status !== 'active') {
      throw new HttpError(409, 'This product is not live, so its banner cannot be published. Turn the request down to give the money back');
    }
    return goLive(booking, product, design);
  });
}

// Ending one early gives back the whole days not yet used, to the wallet it came from. A banner that was never
// published is given back in full.
async function cancelPromotion(id) {
  return atomically(async () => {
    const promotion = await Promotion.findOneAndUpdate({ _id: id, ...notOver() }, { cancelledAt: new Date() }, { new: true });
    if (!promotion) throw new HttpError(409, 'This promotion has already ended');
    await Banner.deleteMany({ promotion: promotion._id });
    const unused = promotion.endsAt ? Math.min(promotion.days, Math.floor((promotion.endsAt - Date.now()) / DAY)) : promotion.days;
    // Money a vendor paid, from their wallet or through KoraPay, goes back to their wallet.
    const refund = promotion.source !== 'admin' ? Math.floor((promotion.price * unused) / promotion.days) : 0;
    if (refund > 0) {
      await Vendor.updateOne({ _id: promotion.vendor }, { $inc: { walletBalance: refund } });
      await WalletTransaction.create({ vendor: promotion.vendor, type: 'promotion_refund', amount: refund, note: promotion.startsAt ? `Promotion ended early, ${unused} unused days` : 'Banner request turned down' });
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
async function startCardPayment({ vendorId, customer, productId, days, returnUrl, placement = 'sponsored' }) {
  const settings = await getStoreSettings();
  if (!settings.promotionEnabled) throw new HttpError(403, 'Promotions are not available at the moment');
  const price = priceOf(settings, placement, days);
  if (price < 1) throw new HttpError(400, 'Promotion is free right now. Use the wallet option');
  const prefix = process.env.KORAPAY_PREFIX;
  if (!prefix || !/^[A-Z]{3,4}$/.test(prefix)) throw new HttpError(503, 'Payments are not set up yet');
  const product = await Product.findOne({ _id: productId, vendor: vendorId });
  await checkProduct(product, placement);
  if (placement === BANNER && (await bannerSlotsLeft(settings)) < 1) throw new HttpError(409, 'All banner slots are taken right now. Please try again later');

  const charge = await PromotionCharge.create({ vendor: vendorId, product: product._id, days, price, placement, reference: `${prefix}-PRM-${crypto.randomUUID()}` });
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
    let started;
    try {
      await checkProduct(product, open.placement);
      if (open.placement === BANNER) await takeBannerSlot(await getStoreSettings());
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
      started = await create(product, open.days, { price: open.price, placement: open.placement, source: 'card', note: reference });
    }
    await open.save();
    // A banner that went straight live has already told the vendor so.
    if (open.placement === BANNER && started?.startsAt) return open;
    notifyUser(vendor?.user, {
      type: 'promotion_paid',
      title: blocked ? 'Promotion money is in your wallet' : open.placement === BANNER ? 'Banner payment received' : 'Your promotion has started',
      body: blocked
        ? 'We received your payment, but that product could not be promoted.'
        : open.placement === BANNER
          ? `We will publish your banner for ${product.title} and tell you when it is live.`
          : product.title,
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
  const [sold] = p.product && p.startsAt
    ? await Shipment.aggregate([
        { $match: { status: { $ne: 'cancelled' }, createdAt: { $gte: p.startsAt, $lte: until } } },
        { $unwind: '$items' },
        { $match: { 'items.product': p.product._id } },
        { $group: { _id: null, units: { $sum: '$items.quantity' } } },
      ])
    : [];
  return {
    id: p._id,
    product: p.product && { id: p.product._id, title: p.product.title, slug: p.product.slug, images: p.product.images.map((i) => i.url) },
    placement: p.placement ?? 'sponsored',
    seller: p.vendor?.businessName ?? 'Square Market',
    days: p.days,
    startsAt: p.startsAt,
    endsAt: p.endsAt,
    price: p.price,
    refunded: p.refunded,
    source: p.source,
    note: p.note,
    status: p.cancelledAt ? 'cancelled' : !p.startsAt ? 'waiting' : p.endsAt > new Date() ? 'running' : 'ended',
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
  publishBanner,
  bannerSlotsLeft,
  cancelPromotion,
  listPromotions,
  startCardPayment,
  confirmCharge,
  checkCharge,
  recheckPromotionPayments,
};
