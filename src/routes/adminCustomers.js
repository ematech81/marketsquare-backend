const router = require('express').Router();
const Order = require('../models/Order');
const User = require('../models/User');
const { protect, requireRole } = require('../middleware/auth');
const { z } = require('zod');
const validate = require('../middleware/validate');
const HttpError = require('../utils/httpError');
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
        status: u.status,
        joinedAt: u.createdAt,
        orders: t?.orders ?? 0,
        spent: t?.spent ?? 0,
        lastOrderAt: t?.last ?? null,
      };
    }),
  });
});

// A suspended account cannot sign in or do anything until it is reinstated.
router.patch('/customers/:id/status', validate(z.object({ status: z.enum(['active', 'suspended']) })), async (req, res) => {
  const user = await User.findById(req.params.id);
  if (!user || user.role === 'admin') throw new HttpError(404, 'Customer not found');
  // Their products would stay on sale: the vendor is suspended first, which hides them.
  if (user.role === 'vendor' && req.body.status === 'suspended') throw new HttpError(409, 'This person sells on Square Market. Suspend them on the Vendors page first');
  user.status = req.body.status;
  // Ends every sign-in, so reinstating the account does not bring old ones back.
  user.sessionVersion = (user.sessionVersion ?? 0) + 1;
  await user.save();
  res.json({ status: user.status });
});

module.exports = router;
