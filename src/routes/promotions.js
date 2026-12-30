const { z } = require('zod');
const express = require('express');
const Product = require('../models/Product');
const Promotion = require('../models/Promotion');
const Vendor = require('../models/Vendor');
const validate = require('../middleware/validate');
const { protect, requireRole } = require('../middleware/auth');
const { requireVendor } = require('../middleware/vendor');
const { getStoreSettings } = require('../services/storeSettings');
const { buyPromotion, grantPromotion, cancelPromotion, listPromotions } = require('../services/promotions');
const { releaseDueEarnings } = require('../services/wallet');
const { notifyUser } = require('../services/notifications');

const DURATIONS = [7, 14, 30];
const productId = z.string().regex(/^[a-f0-9]{24}$/i, 'Choose a product');
const days = z.number().int().min(1, 'Choose at least 1 day').max(90, 'At most 90 days');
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
    durations: DURATIONS,
    balance: vendor.walletBalance,
    products: options(products),
    promotions,
  });
});

vendorRouter.post(
  '/promotions',
  vendorOnly,
  validate(z.object({ productId, days: days.refine((d) => DURATIONS.includes(d), 'Choose 7, 14 or 30 days') })),
  async (req, res) => {
    const promotion = await buyPromotion(req.vendor._id, req.body.productId, req.body.days);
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
    earned: totals[0]?.earned ?? 0,
    products: options(products),
    promotions,
  });
});

const grantSchema = z.object({
  productId,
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
