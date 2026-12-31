const { z } = require('zod');
const express = require('express');
const Product = require('../models/Product');
const Promotion = require('../models/Promotion');
const PromotionCharge = require('../models/PromotionCharge');
const Vendor = require('../models/Vendor');
const validate = require('../middleware/validate');
const { protect, requireRole } = require('../middleware/auth');
const { requireVendor } = require('../middleware/vendor');
const { getStoreSettings } = require('../services/storeSettings');
const { buyPromotion, grantPromotion, cancelPromotion, listPromotions, startCardPayment, checkCharge, bannerSlotsLeft } = require('../services/promotions');
const { checkoutLimiter } = require('../middleware/rateLimit');
const { clientUrl } = require('../config/env');
const HttpError = require('../utils/httpError');
const { releaseDueEarnings } = require('../services/wallet');
const { notifyUser } = require('../services/notifications');

const DURATIONS = [7, 14, 30];
const BANNER_DURATIONS = [7, 14, 28]; // whole weeks
const productId = z.string().regex(/^[a-f0-9]{24}$/i, 'Choose a product');
const days = z.number().int().min(1, 'Choose at least 1 day').max(90, 'At most 90 days');
const placement = z.enum(['sponsored', 'banner']).default('sponsored');
const eligible = (filter) => Product.find({ ...filter, status: 'active', stock: { $gt: 0 } }).select('title price').sort({ title: 1 }).limit(500);
const options = (products) => products.map((p) => ({ id: p._id, title: p.title, price: p.price }));

// ---------- The vendor ----------
const vendorRouter = express.Router();
const vendorOnly = [protect, requireVendor];

vendorRouter.get('/promotions', vendorOnly, async (req, res) => {
  await releaseDueEarnings({ vendorId: req.vendor._id });
  const [settings, vendor, promotions, products] = await Promise.all([
    getStoreSettings(),
    Vendor.findById(req.vendor._id).select('walletBalance'),
    listPromotions({ vendor: req.vendor._id }),
    eligible({ vendor: req.vendor._id }),
  ]);
  res.json({
    enabled: settings.promotionEnabled,
    pricePerDay: settings.promotionPricePerDay,
    bannerPricePerWeek: settings.bannerPricePerWeek,
    bannerSlotsLeft: await bannerSlotsLeft(settings),
    durations: DURATIONS,
    bannerDurations: BANNER_DURATIONS,
    balance: vendor.walletBalance,
    products: options(products),
    promotions,
  });
});

const purchase = validate(
  z
    .object({ productId, placement, days })
    .refine((b) => (b.placement === 'banner' ? BANNER_DURATIONS : DURATIONS).includes(b.days), {
      path: ['days'],
      message: 'Choose 7, 14 or 30 days, or 1, 2 or 4 weeks for a banner',
    })
);

// Where KoraPay sends the vendor back to: the dashboard they are using, if it is one of ours.
const dashboardUrl = (req) => {
  const known = clientUrl.split(',').map((o) => o.trim());
  const origin = known.includes(req.headers.origin) ? req.headers.origin : process.env.DASHBOARD_URL || 'http://localhost:3001';
  return `${origin}/promotions`;
};

// Paying by card or bank transfer: returns KoraPay's payment page.
vendorRouter.post('/promotions/pay', vendorOnly, checkoutLimiter, purchase, async (req, res) => {
  const payment = await startCardPayment({
    vendorId: req.vendor._id,
    customer: { name: req.user.name, email: req.user.email },
    productId: req.body.productId,
    days: req.body.days,
    placement: req.body.placement,
    returnUrl: dashboardUrl(req),
  });
  res.status(201).json(payment);
});

// The vendor is back from KoraPay: find out what happened.
vendorRouter.post('/promotions/confirm', vendorOnly, validate(z.object({ reference: z.string().max(100) })), async (req, res) => {
  const charge = await PromotionCharge.findOne({ reference: req.body.reference, vendor: req.vendor._id });
  if (!charge) throw new HttpError(404, 'Payment not found');
  const after = await checkCharge(charge);
  res.json({ status: after.status, outcome: after.outcome, placement: after.placement });
});

// Paying from the wallet.
vendorRouter.post(
  '/promotions',
  vendorOnly,
  purchase,
  async (req, res) => {
    const promotion = await buyPromotion(req.vendor._id, req.body.productId, req.body.days, req.body.placement);
    res.status(201).json({ promotion });
  }
);

// ---------- The admin ----------
const adminRouter = express.Router();
const adminOnly = [protect, requireRole('admin')];

adminRouter.get('/promotions', adminOnly, async (req, res) => {
  const [settings, promotions, products, totals] = await Promise.all([
    getStoreSettings(),
    listPromotions(),
    eligible({}),
    Promotion.aggregate([{ $group: { _id: null, earned: { $sum: { $subtract: ['$price', '$refunded'] } } } }]),
  ]);
  res.json({
    enabled: settings.promotionEnabled,
    pricePerDay: settings.promotionPricePerDay,
    bannerPricePerWeek: settings.bannerPricePerWeek,
    bannerSlotsLeft: await bannerSlotsLeft(settings),
    earned: totals[0]?.earned ?? 0,
    products: options(products),
    promotions,
  });
});

const grantSchema = z.object({
  productId,
  placement,
  days,
  price: z.number().int('Use a whole number of Naira').min(0).optional(),
  note: z.string().trim().max(200).optional(),
});

adminRouter.post('/promotions', adminOnly, validate(grantSchema), async (req, res) => {
  const promotion = await grantPromotion(req.body);
  res.status(201).json({ promotion });
});

adminRouter.patch('/promotions/:id/cancel', adminOnly, async (req, res) => {
  const promotion = await cancelPromotion(req.params.id);
  const vendor = promotion.vendor && (await Vendor.findById(promotion.vendor).select('user'));
  if (vendor) {
    notifyUser(vendor.user, {
      type: 'promotion_cancelled',
      title: 'Your promotion was ended',
      body: promotion.refunded ? `₦${promotion.refunded.toLocaleString('en-NG')} is back in your wallet.` : 'Contact Square Market if you have a question.',
      link: '/promotions',
    });
  }
  res.json({ promotion });
});

module.exports = { vendorRouter, adminRouter };
