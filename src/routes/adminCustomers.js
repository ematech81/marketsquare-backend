const router = require('express').Router();
const Order = require('../models/Order');
const User = require('../models/User');
const { protect, requireRole } = require('../middleware/auth');
const { PAGE_SIZE, pageOf, pagesFor } = require('../utils/paging');
const { KEPT } = require('../utils/sales');

const escapeRegex = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

router.use(protect, requireRole('admin'));

// Everyone with a customer or vendor account, with what they have bought.
router.get('/customers', async (req, res) => {
  // The search looks through every account, not just the page on screen.
  const filter = { role: { $in: ['customer', 'vendor'] } };
  const q = String(req.query.q ?? '').trim().slice(0, 100);
  if (q) {
    const rx = { $regex: escapeRegex(q), $options: 'i' };
    filter.$or = [{ name: rx }, { email: rx }, { phone: rx }];
  }
  const page = pageOf(req);
  const [users, total] = await Promise.all([
    User.find(filter).sort({ createdAt: -1 }).skip((page - 1) * PAGE_SIZE).limit(PAGE_SIZE),
    User.countDocuments(filter),
  ]);
  const totals = await Order.aggregate([
    { $match: { paymentStatus: 'paid', user: { $in: users.map((u) => u._id) } } },
    { $group: { _id: '$user', orders: { $sum: 1 }, spent: { $sum: KEPT }, last: { $max: '$createdAt' } } },
  ]);
  const byUser = new Map(totals.map((t) => [String(t._id), t]));
  res.json({
    page,
    pages: pagesFor(total),
    total,
    customers: users.map((u) => {
      const t = byUser.get(String(u._id));
      return {
        id: u._id,
        name: u.name,
        email: u.email,
        phone: u.phone,
        role: u.role,
        joinedAt: u.createdAt,
        orders: t?.orders ?? 0,
        spent: t?.spent ?? 0,
        lastOrderAt: t?.last ?? null,
      };
    }),
  });
});

module.exports = router;
