const Product = require('../models/Product');
const Promotion = require('../models/Promotion');
const Shipment = require('../models/Shipment');
const Vendor = require('../models/Vendor');
const WalletTransaction = require('../models/WalletTransaction');
const HttpError = require('../utils/httpError');
const { atomically } = require('../utils/atomic');
const { getStoreSettings } = require('./storeSettings');
const { blockedVendorIds } = require('./sellers');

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
    const refund = promotion.source === 'wallet' ? Math.floor((promotion.price * unused) / promotion.days) : 0;
    if (refund > 0) {
      await Vendor.updateOne({ _id: promotion.vendor }, { $inc: { walletBalance: refund } });
      await WalletTransaction.create({ vendor: promotion.vendor, type: 'promotion_refund', amount: refund, note: `Promotion ended early, ${unused} unused days` });
      promotion.refunded = refund;
      await promotion.save();
    }
    return promotion;
  });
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

module.exports = { promotedProducts, buyPromotion, grantPromotion, cancelPromotion, listPromotions };
